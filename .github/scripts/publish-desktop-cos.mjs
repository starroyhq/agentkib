import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { multipartUpload } from "./cos-multipart-upload.mjs";

const stableVersion = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const artifactSuffixes = {
  macArm: "macos-arm64.dmg",
  macX64: "macos-x64.dmg",
  winX64: "windows-x64.exe",
  winArm: "windows-arm64.exe",
  appImage: "linux-x86_64.AppImage",
  deb: "linux-amd64.deb",
  rpm: "linux-x86_64.rpm",
  linuxArmAppImage: "linux-arm64.AppImage",
  linuxArmDeb: "linux-arm64.deb",
};
const bucket = "agentkib-download-1308799022";
const region = "ap-guangzhou";
const bucketOrigin = `https://${bucket}.cos.${region}.myqcloud.com`;
const downloadOrigin = "https://download.agentkib.starroy.com";
const latestKey = "desktop/latest.json";

function fileName(version, suffix) {
  return `AgentKib_${version}_${suffix}`;
}

function validAsset(asset) {
  return Number.isSafeInteger(asset?.size) && asset.size > 0 &&
    typeof asset.sha256 === "string" && /^[a-f0-9]{64}$/.test(asset.sha256);
}

function validateManifest(manifest) {
  if (manifest?.schemaVersion !== 1 || manifest.channel !== "release" ||
      typeof manifest.version !== "string" || !stableVersion.test(manifest.version) ||
      !Object.keys(artifactSuffixes).every((key) => validAsset(manifest.assets?.[key]))) {
    throw new Error("Invalid desktop COS manifest");
  }
}

async function checkBytes(stream, expected, name) {
  let size = 0;
  const hash = createHash("sha256");
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > expected.size) throw new Error(`File exceeds published size: ${name}`);
    hash.update(chunk);
  }
  if (size !== expected.size || hash.digest("hex") !== expected.sha256) {
    throw new Error(`File differs from the published SHA-256 or size: ${name}`);
  }
}

export function prepareManifest(tag, release) {
  const version = tag?.slice(1);
  if (!tag?.startsWith("v") || !stableVersion.test(version) || release?.tag_name !== tag ||
      release.draft !== false || release.prerelease !== false || !release.published_at || !Array.isArray(release.assets)) {
    throw new Error("Expected a published stable GitHub Release for the selected tag");
  }
  const assets = {};
  for (const [id, suffix] of Object.entries(artifactSuffixes)) {
    const name = fileName(version, suffix);
    const asset = release.assets.find((item) => item.name === name);
    const expected = { size: asset?.size, sha256: asset?.digest?.replace(/^sha256:/, "") };
    if (asset?.state !== "uploaded" || !asset.digest?.startsWith("sha256:") || !validAsset(expected)) {
      throw new Error(`Published asset or SHA-256 missing: ${name}`);
    }
    assets[id] = expected;
  }
  return { schemaVersion: 1, channel: "release", version, assets };
}

function assertCanPromote(current, manifest) {
  if (current === null) return;
  validateManifest(current);
  const existing = current.version.split(".").map(Number);
  const next = manifest.version.split(".").map(Number);
  const firstDifference = existing.findIndex((part, index) => part !== next[index]);
  if (firstDifference >= 0 && existing[firstDifference] > next[firstDifference]) {
    throw new Error(`Desktop COS already points to v${current.version}; refusing to move backward`);
  }
  if (firstDifference === -1 && !isDeepStrictEqual(current, manifest)) {
    throw new Error(`Desktop COS already has a different manifest for v${current.version}`);
  }
}

function installer(manifest, option) {
  if (!Object.hasOwn(artifactSuffixes, option)) throw new Error("Unknown desktop download option");
  const name = fileName(manifest.version, artifactSuffixes[option]);
  return { name, key: `desktop/releases/v${manifest.version}/${name}`, expected: manifest.assets[option] };
}

export async function stageDesktopInstaller(manifest, option, directory, store, signal) {
  validateManifest(manifest);
  const { name, key, expected } = installer(manifest, option);
  assertCanPromote(await store.readLatest(), manifest);
  if (!(await store.exists(key))) {
    const body = await readFile(join(directory, name), { signal });
    if (body.length !== expected.size || createHash("sha256").update(body).digest("hex") !== expected.sha256) {
      throw new Error(`Installer differs from the published SHA-256 or size: ${name}`);
    }
    await store.upload(key, body);
  }
  await store.verify(key, expected);
}

export async function promoteDesktopMirror(manifest, store) {
  validateManifest(manifest);
  const current = await store.readLatest();
  assertCanPromote(current, manifest);
  if (!isDeepStrictEqual(current, manifest)) await store.writeLatest(manifest);
  if (!isDeepStrictEqual(await store.readLatest(), manifest)) {
    throw new Error("Desktop COS latest.json readback differs from the verified manifest");
  }
}

function makeStore(client, authorize, signal) {
  const cos = { Bucket: bucket, Region: region, ServerSideEncryption: "AES256" };
  const deadline = (ms) => AbortSignal.any([signal, AbortSignal.timeout(ms)]);
  return {
    async exists(key) {
      const response = await fetch(`${bucketOrigin}/${key}`, {
        method: "HEAD", cache: "no-store", redirect: "error", signal: deadline(20_000),
      });
      if (response.status === 404) return false;
      if (!response.ok) throw new Error(`COS HEAD returned HTTP ${response.status}: ${key}`);
      return true;
    },
    async upload(key, body) {
      console.log(`Uploading ${key}`);
      try {
        await multipartUpload({
          ...cos,
          Key: key,
          Body: body,
          ContentLength: body.length,
          ContentType: "application/octet-stream",
          ContentDisposition: `attachment; filename="${key.split("/").at(-1)}"`,
          CacheControl: "public, max-age=31536000, immutable",
        }, {
          authorize,
          report: (message) => console.log(`${key}: ${message}`),
          signal,
          timeoutMs: 30 * 60_000,
        });
      } catch (error) {
        const code = /^[A-Za-z0-9_]{1,48}$/.test(error.code ?? "") ? error.code : "unknown";
        throw new Error(`COS upload failed for ${key} (${code}, HTTP ${Number(error.statusCode) || "unknown"})`);
      }
    },
    async verify(key, expected) {
      console.log(`Verifying public download ${key}`);
      const response = await fetch(`${downloadOrigin}/${key}`, {
        redirect: "error", signal: deadline(15 * 60_000),
      });
      if (response.status !== 200 || !response.body) {
        await response.body?.cancel();
        throw new Error(`Public download returned HTTP ${response.status}: ${key}`);
      }
      await checkBytes(response.body, expected, key);
      console.log(`Verified ${key} (${expected.size} bytes)`);
    },
    async readLatest() {
      const response = await fetch(`${bucketOrigin}/${latestKey}`, {
        headers: { Accept: "application/json" },
        cache: "no-store", redirect: "error", signal: deadline(20_000),
      });
      if (response.status === 404) {
        await response.body?.cancel();
        return null;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Desktop COS latest.json returned HTTP ${response.status}`);
      }
      if (response.headers.get("content-type")?.split(";")[0].trim() !== "application/json" ||
          Number(response.headers.get("content-length")) > 16 * 1024) {
        await response.body?.cancel();
        throw new Error("Desktop COS latest.json has an unexpected content type or size");
      }
      return response.json();
    },
    async writeLatest(manifest) {
      signal.throwIfAborted();
      const body = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
      try {
        await client.putObject({
          ...cos,
          Key: latestKey,
          Body: body,
          ContentLength: body.length,
          ContentType: "application/json",
          CacheControl: "no-cache, max-age=0, must-revalidate",
        });
      } catch (error) {
        throw new Error(`Could not promote desktop COS latest.json (HTTP ${Number(error.statusCode) || "unknown"})`);
      }
    },
  };
}

async function main([command, option, directory]) {
  if (command === "manifest") {
    const release = JSON.parse(await readFile(directory, "utf8"));
    console.log(JSON.stringify(prepareManifest(option, release)));
    return;
  }
  const manifest = JSON.parse(process.env.DESKTOP_MANIFEST ?? "null");
  validateManifest(manifest);
  if (command === "filename") {
    console.log(installer(manifest, option).name);
    return;
  }
  if (command !== "upload" && command !== "promote") {
    throw new Error("Expected manifest, filename, upload or promote");
  }

  const { COS_SECRET_ID: SecretId, COS_SECRET_KEY: SecretKey } = process.env;
  if (!SecretId || !SecretKey) throw new Error("Configure COS_SECRET_ID and COS_SECRET_KEY for desktop publication");
  const COS = createRequire(new URL("../cos/package.json", import.meta.url))("cos-nodejs-sdk-v5");
  const client = new COS({ SecretId, SecretKey, Timeout: 120_000 });
  const authorize = (params) => COS.getAuthorization({ ...params, SecretId, SecretKey });
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.on("SIGINT", abort);
  process.on("SIGTERM", abort);
  try {
    const store = makeStore(client, authorize, controller.signal);
    if (command === "upload") {
      await stageDesktopInstaller(manifest, option, directory, store, controller.signal);
      return;
    }
    await promoteDesktopMirror(manifest, store);
    console.log(`Desktop COS download index verified for v${manifest.version}`);
  } finally {
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

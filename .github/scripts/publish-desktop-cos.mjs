import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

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

export async function prepareManifest(tag, release, directory) {
  const version = tag.slice(1);
  if (!tag.startsWith("v") || !stableVersion.test(version) || release.tag_name !== tag ||
      release.draft !== false || release.prerelease !== false || !release.published_at) {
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
    await checkBytes(createReadStream(join(directory, name)), expected, name);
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

export async function publishDesktopMirror(manifest, directory, store) {
  validateManifest(manifest);
  assertCanPromote(await store.readLatest(), manifest);
  for (const [id, suffix] of Object.entries(artifactSuffixes)) {
    const name = fileName(manifest.version, suffix);
    const key = `desktop/releases/v${manifest.version}/${name}`;
    if (!(await store.exists(key))) await store.upload(key, join(directory, name));
    await store.verify(key, manifest.assets[id]);
  }

  const current = await store.readLatest();
  assertCanPromote(current, manifest);
  if (!isDeepStrictEqual(current, manifest)) await store.writeLatest(manifest);
  if (!isDeepStrictEqual(await store.readLatest(), manifest)) {
    throw new Error("Desktop COS latest.json readback differs from the verified manifest");
  }
}

function makeStore(client) {
  const cos = { Bucket: bucket, Region: region, ServerSideEncryption: "AES256" };
  return {
    async exists(key) {
      const response = await fetch(`${bucketOrigin}/${key}`, {
        method: "HEAD", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(20_000),
      });
      if (response.status === 404) return false;
      if (!response.ok) throw new Error(`COS HEAD returned HTTP ${response.status}: ${key}`);
      return true;
    },
    async upload(key, path) {
      console.log(`Uploading ${key}`);
      try {
        await client.uploadFile({
          ...cos,
          Key: key,
          FilePath: path,
          SliceSize: 8 * 1024 * 1024,
          ChunkSize: 16 * 1024 * 1024,
          ContentType: "application/octet-stream",
          ContentDisposition: `attachment; filename="${key.split("/").at(-1)}"`,
          CacheControl: "public, max-age=31536000, immutable",
          Headers: { "x-cos-forbid-overwrite": "true" },
        });
      } catch (error) {
        // An SDK error can include signed request details.
        throw new Error(`COS upload failed for ${key} (HTTP ${Number(error.statusCode) || "unknown"})`);
      }
    },
    async verify(key, expected) {
      const response = await fetch(`${downloadOrigin}/${key}`, {
        redirect: "error", signal: AbortSignal.timeout(15 * 60_000),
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
        cache: "no-store", redirect: "error", signal: AbortSignal.timeout(20_000),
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

async function main([tag, releasePath, directory]) {
  const { COS_SECRET_ID: SecretId, COS_SECRET_KEY: SecretKey } = process.env;
  if (!SecretId || !SecretKey) throw new Error("Configure COS_SECRET_ID and COS_SECRET_KEY for desktop publication");
  const release = JSON.parse(await readFile(releasePath, "utf8"));
  const manifest = await prepareManifest(tag, release, directory);
  const COS = createRequire(new URL("../cos/package.json", import.meta.url))("cos-nodejs-sdk-v5");
  const client = new COS({ SecretId, SecretKey, Timeout: 120_000, ChunkParallelLimit: 4 });
  await publishDesktopMirror(manifest, directory, makeStore(client));
  console.log(`Desktop COS download index verified for v${manifest.version}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

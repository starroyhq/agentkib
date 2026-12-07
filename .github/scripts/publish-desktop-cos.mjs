import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  cosRetryDelay,
  cosUploadDiagnostic,
  multipartUpload,
  retryableCosStatus,
  retryableCosTransport,
} from "./cos-multipart-upload.mjs";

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
const readAttempts = 3;
const probeTimeoutMs = 20_000;
const publicReadTimeoutMs = 15 * 60_000;

class CosReadFailure extends Error {}

function readErrorCode(error) {
  if (error instanceof CosReadFailure) return error.message;
  if (error instanceof SyntaxError) return "INVALID_JSON";
  const code = error?.cause?.code ?? error?.code;
  if (retryableCosTransport(code) || [
    "ENOTFOUND", "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID", "DEPTH_ZERO_SELF_SIGNED_CERT",
    "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  ].includes(code)) return code;
  return error instanceof TypeError && code === undefined ? "FETCH_FAILED" : "READ_FAILED";
}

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

async function checkBytes(stream, expected) {
  let size = 0;
  const hash = createHash("sha256");
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > expected.size) throw new CosReadFailure("SIZE_EXCEEDED");
    hash.update(chunk);
  }
  if (size !== expected.size || hash.digest("hex") !== expected.sha256) {
    throw new CosReadFailure("INTEGRITY_MISMATCH");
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
  assertCanPromote(await store.readLatest("preflight-latest"), manifest);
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
  const current = await store.readLatest("promote-check");
  assertCanPromote(current, manifest);
  if (!isDeepStrictEqual(current, manifest)) await store.writeLatest(manifest);
  if (!isDeepStrictEqual(await store.readLatest("promote-readback"), manifest)) {
    throw new Error("Desktop COS latest.json readback differs from the verified manifest");
  }
}

export function makeStore(client, authorize, signal, {
  fetch: request = globalThis.fetch, wait = delay, log = console.log,
} = {}) {
  const cos = { Bucket: bucket, Region: region, ServerSideEncryption: "AES256" };
  async function read(stage, origin, key, {
    method = "GET", attemptMs = probeTimeoutMs, totalMs = readAttempts * probeTimeoutMs + 1_500, ...options
  }, consume) {
    const host = new URL(origin).hostname;
    const budget = AbortSignal.timeout(totalMs);
    const overall = AbortSignal.any([signal, budget]);
    for (let attempt = 1; ; attempt++) {
      const context = `COS stage=${stage} method=${method} host=${host} attempt=${attempt}/${readAttempts}`;
      let started = performance.now();
      let timeout;
      let response;
      const diagnostic = (code) =>
        `elapsedMs=${Math.round(performance.now() - started)} status=${response?.status ?? "-"} code=${code}`;
      try {
        if (attempt > 1) await wait(cosRetryDelay(attempt - 1), undefined, { signal: overall });
        timeout = AbortSignal.timeout(attemptMs);
        const requestSignal = AbortSignal.any([overall, timeout]);
        requestSignal.throwIfAborted();
        started = performance.now();
        log(`${context} result=start`);
        response = await request(`${origin}/${key}`, { ...options, method, redirect: "manual", signal: requestSignal });
        const result = await consume(response);
        requestSignal.throwIfAborted();
        log(`${context} result=ok ${diagnostic("-")}`);
        return result;
      } catch (error) {
        const code = signal.aborted ? "ABORTED" : budget.aborted ? "DEADLINE" :
          timeout?.aborted ? "REQUEST_TIMEOUT" : readErrorCode(error);
        const retry = !overall.aborted && attempt < readAttempts && (
          code === "REQUEST_TIMEOUT" || code === "FETCH_FAILED" || retryableCosTransport(code) ||
          (code === "HTTP_STATUS" && retryableCosStatus(response?.status))
        );
        const message = `${context} result=${retry ? "retry" : "failed"} ${diagnostic(code)}`;
        if (!retry) throw new Error(message);
        log(message);
      } finally {
        await response?.body?.cancel().catch(() => {});
      }
    }
  }
  return {
    async exists(key) {
      return read("preflight-object", bucketOrigin, key, { method: "HEAD", cache: "no-store" }, (response) => {
        if (response.status === 404) return false;
        if (!response.ok) throw new CosReadFailure("HTTP_STATUS");
        return true;
      });
    },
    async upload(key, body) {
      log(`Uploading ${key}`);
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
          report: (message) => log(`${key}: ${message}`),
          signal,
          timeoutMs: 30 * 60_000,
        });
      } catch (error) {
        throw new Error(`COS upload failed for ${key} (${cosUploadDiagnostic(error)})`);
      }
    },
    async verify(key, expected) {
      log(`Verifying public download ${key}`);
      await read("public-readback", downloadOrigin, key, {
        attemptMs: publicReadTimeoutMs, totalMs: publicReadTimeoutMs,
      }, async (response) => {
        if (response.status !== 200) throw new CosReadFailure("HTTP_STATUS");
        if (!response.body) throw new CosReadFailure("MISSING_BODY");
        // Each attempt starts a fresh full download and byte/hash verification.
        await checkBytes(response.body, expected);
      });
      log(`Verified ${key} (${expected.size} bytes)`);
    },
    async readLatest(stage) {
      return read(stage, bucketOrigin, latestKey, {
        headers: { Accept: "application/json" }, cache: "no-store",
      }, (response) => {
        if (response.status === 404) return null;
        if (!response.ok) throw new CosReadFailure("HTTP_STATUS");
        if (response.headers.get("content-type")?.split(";")[0].trim() !== "application/json" ||
            Number(response.headers.get("content-length")) > 16 * 1024) {
          throw new CosReadFailure("INVALID_INDEX_RESPONSE");
        }
        return response.json();
      });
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

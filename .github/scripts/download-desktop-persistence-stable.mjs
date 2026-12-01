import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const repository = "starroyhq/agentkib";
const releaseApi = `https://api.github.com/repos/${repository}/releases/`;
const stableTag = /^v\d+\.\d+\.\d+$/;
const assetHosts = new Set([
  "release-assets.githubusercontent.com",
  "objects.githubusercontent.com",
]);
const run = promisify(execFile);
const sourceRoot = new URL("../../", import.meta.url);
const token = process.env.GITHUB_TOKEN;
delete process.env.GITHUB_TOKEN;

async function request(endpoint, { asset = false, missingRelease = false, timeout = 30_000 } = {}) {
  const signal = AbortSignal.timeout(timeout);
  const headers = {
    Accept: asset ? "application/octet-stream" : "application/vnd.github+json",
    "User-Agent": "agentkib-desktop-persistence-roundtrip",
  };
  let response = await fetch(releaseApi + endpoint, {
    headers: token ? { ...headers, Authorization: `Bearer ${token}` } : headers,
    redirect: "manual",
    signal,
  });
  if (asset && response.status === 302) {
    const location = new URL(response.headers.get("location"));
    assert(
      location.protocol === "https:" &&
        assetHosts.has(location.host) &&
        !location.username &&
        !location.password,
      "Unexpected release asset redirect",
    );
    await response.body?.cancel();
    response = await fetch(location, { headers, redirect: "error", signal });
  }
  if (missingRelease && response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  assert(response.ok, `Official release request returned HTTP ${response.status}`);
  return response;
}

function stableRelease(release) {
  return Boolean(
    !release.draft &&
    !release.prerelease &&
    release.published_at &&
    stableTag.test(release.tag_name),
  );
}

function versionNumbers(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].+)?$/.exec(version);
  assert(match, "Invalid desktop package version");
  return match.slice(1).map(Number);
}

async function previousStable(baseRevision) {
  assert.match(baseRevision, /^[a-f0-9]{40}$/, "Invalid PR base revision");
  const manifest = JSON.parse(
    await readFile(new URL("apps/desktop/package.json", sourceRoot), "utf8"),
  );
  const candidate = versionNumbers(manifest.version);
  const { stdout: tagOutput } = await command("/usr/bin/git", [
    "-C",
    fileURLToPath(sourceRoot),
    "tag",
    "--merged",
    baseRevision,
    "--sort=-version:refname",
    "--list",
    "v*",
  ]);
  for (const tag of tagOutput
    .trim()
    .split("\n")
    .filter((name) => stableTag.test(name))) {
    const previous = versionNumbers(tag.slice(1));
    const difference = previous.findIndex((part, index) => part !== candidate[index]);
    if (difference !== -1 && previous[difference] > candidate[difference]) continue;
    const response = await request(`tags/${tag}`, { missingRelease: true });
    if (!response) continue;
    const release = await response.json();
    if (release.tag_name === tag && stableRelease(release)) return release;
  }
  throw new Error(
    "No published stable release on the PR base ancestry at or below the candidate's desktop version",
  );
}

async function selectRelease(tag) {
  if (process.env.PERSISTENCE_BASE_SHA) {
    assert(!tag, "Use either the PR base or an explicitly pinned stable tag");
    return previousStable(process.env.PERSISTENCE_BASE_SHA);
  }
  const release = await (await request(tag ? `tags/${tag}` : "latest")).json();
  assert(stableRelease(release), "Expected a published stable release");
  if (tag) assert.equal(release.tag_name, tag);
  return release;
}

function releaseAsset(release, name) {
  const matches = release.assets.filter((entry) => entry.name === name);
  assert.equal(matches.length, 1, `Expected one official release asset ${name}`);
  const asset = matches[0];
  assert.equal(
    asset.browser_download_url,
    `https://github.com/${repository}/releases/download/${release.tag_name}/${name}`,
  );
  assert(Number.isSafeInteger(asset.id) && asset.id > 0, "Invalid GitHub asset ID");
  assert(Number.isSafeInteger(asset.size) && asset.size > 0, "Invalid official asset size");
  return asset;
}

async function download(release, directory, version) {
  const asset = releaseAsset(release, `AgentKib_${version}_macos-arm64.dmg`);
  const checksumAsset = releaseAsset(release, `${asset.name}.sha256`);
  assert(checksumAsset.size <= 1024, "Unexpected release checksum file size");
  const checksum = await (await request(`assets/${checksumAsset.id}`, { asset: true })).text();
  const expected = checksum.trim().split(/\s+/, 1)[0];
  assert.match(expected, /^[a-f0-9]{64}$/);
  assert.equal(asset.digest, `sha256:${expected}`, "Release and checksum file disagree");

  const file = path.join(directory, asset.name);
  const response = await request(`assets/${asset.id}`, { asset: true, timeout: 180_000 });
  assert(response.body, "Missing release asset body");
  await pipeline(Readable.fromWeb(response.body), createWriteStream(file, { flags: "wx" }));
  assert.equal((await stat(file)).size, asset.size, "Unexpected release asset size");
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  assert.equal(hash.digest("hex"), expected, "Invalid official asset SHA-256");
  return { file, sha256: expected, bytes: asset.size };
}

async function command(executable, args) {
  return run(executable, args, { timeout: 40_000, maxBuffer: 1024 ** 2 });
}

async function unpack(directory, file) {
  const mount = path.join(directory, "mount");
  const bundle = path.join(directory, "AgentKib.app");
  await mkdir(mount, { mode: 0o700 });
  await command("/usr/bin/hdiutil", [
    "attach",
    "-readonly",
    "-nobrowse",
    "-noautoopen",
    "-mountpoint",
    mount,
    file,
  ]);
  try {
    await command("/usr/bin/ditto", [path.join(mount, "AgentKib.app"), bundle]);
  } finally {
    await command("/usr/bin/hdiutil", ["detach", mount]);
  }
  return bundle;
}

async function verifyBundle(bundle, version) {
  const executable = path.join(bundle, "Contents", "MacOS", "AgentKib");
  const { stdout: architecture } = await command("/usr/bin/lipo", ["-archs", executable]);
  assert.equal(architecture.trim(), "arm64");
  const { stdout: actualVersion } = await command("/usr/libexec/PlistBuddy", [
    "-c",
    "Print :CFBundleShortVersionString",
    path.join(bundle, "Contents", "Info.plist"),
  ]);
  assert.equal(actualVersion.trim(), version);
  await command("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle]);
  const { stderr: signing } = await command("/usr/bin/codesign", ["-d", "--verbose=4", bundle]);
  assert.match(signing, /^Identifier=ai\.agentkib$/m);
  assert.match(signing, /^Authority=Developer ID Application: /m);
  const team = signing.match(/^TeamIdentifier=([A-Z0-9]+)$/m)?.[1];
  assert(team, "Missing macOS signing team");
  await command("/usr/bin/xcrun", ["stapler", "validate", bundle]);
  const { stderr: assessment } = await command("/usr/sbin/spctl", [
    "--assess",
    "--type",
    "execute",
    "-vv",
    bundle,
  ]);
  assert.match(assessment, /Notarized Developer ID/);
  return { architecture: "arm64", team, notarized: true, gatekeeper: true };
}

async function main() {
  const [output, tag, ...extra] = process.argv.slice(2);
  assert(
    output && !extra.length,
    "Usage: download-desktop-persistence-stable.mjs <new-dir> [vX.Y.Z]",
  );
  assert.equal(process.platform, "darwin", "The verified package requires macOS");
  assert.equal(process.arch, "arm64", "Run with native ARM64 Node.js");
  if (tag) assert.match(tag, stableTag);
  const release = await selectRelease(tag);
  const version = release.tag_name.slice(1);
  const directory = path.resolve(output);
  await mkdir(directory, { mode: 0o700 });
  const asset = await download(release, directory, version);
  const verification = await verifyBundle(await unpack(directory, asset.file), version);
  console.log(
    JSON.stringify(
      { tag: release.tag_name, sha256: asset.sha256, bytes: asset.bytes, ...verification },
      null,
      2,
    ),
  );
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { prepareManifest, publishDesktopMirror } from "./publish-desktop-cos.mjs";

const version = "0.37.4";
const tag = `v${version}`;
const files = {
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
const expected = { size: 1, sha256: createHash("sha256").update("x").digest("hex") };
const manifest = {
  schemaVersion: 1,
  channel: "release",
  version,
  assets: Object.fromEntries(Object.keys(files).map((id) => [id, expected])),
};

function mockStore({ current = null, failVerification = false } = {}) {
  const uploaded = new Set();
  const operations = [];
  return {
    operations,
    async readLatest() { return current; },
    async exists(key) { return uploaded.has(key); },
    async upload(key) {
      operations.push(["upload", key]);
      uploaded.add(key);
    },
    async verify(key, asset) {
      operations.push(["verify", key]);
      assert.equal(uploaded.has(key), true);
      assert.deepEqual(asset, expected);
      if (failVerification && key.endsWith(".rpm")) throw new Error("Public RPM verification failed");
    },
    async writeLatest(value) {
      operations.push(["promote", value]);
      current = value;
    },
  };
}

test("matches the nine stable GitHub asset digests before any COS publication", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "agentkib-desktop-cos-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const release = { tag_name: tag, draft: false, prerelease: false, published_at: "2026-12-02", assets: [] };
  for (const suffix of Object.values(files)) {
    const name = `AgentKib_${version}_${suffix}`;
    await writeFile(join(directory, name), "x");
    release.assets.push({ name, state: "uploaded", size: 1, digest: `sha256:${expected.sha256}` });
  }
  assert.deepEqual(await prepareManifest(tag, release, directory), manifest);
  await assert.rejects(prepareManifest(tag, { ...release, prerelease: true }, directory), /published stable/);
  await assert.rejects(prepareManifest(tag, { ...release, assets: release.assets.slice(1) }, directory), /asset or SHA-256 missing/);
  await writeFile(join(directory, release.assets[0].name), "y");
  await assert.rejects(prepareManifest(tag, release, directory), /differs from the published SHA-256/);
});

test("promotes after all public checks and reuses an already published version", async () => {
  const store = mockStore();
  await publishDesktopMirror(manifest, "/local/installers", store);
  const keys = Object.values(files).map((suffix) => `desktop/releases/${tag}/AgentKib_${version}_${suffix}`);
  assert.deepEqual(store.operations, [
    ...keys.flatMap((key) => [["upload", key], ["verify", key]]),
    ["promote", manifest],
  ]);
  store.operations.length = 0;
  await publishDesktopMirror(manifest, "/local/installers", store);
  assert.deepEqual(store.operations, keys.map((key) => ["verify", key]));
});

test("leaves the previous index in place when any public verification fails", async () => {
  const current = { ...manifest, version: "0.37.3" };
  const store = mockStore({ current, failVerification: true });
  await assert.rejects(publishDesktopMirror(manifest, "/local/installers", store), /Public RPM/);
  assert.equal(await store.readLatest(), current);
  assert.equal(store.operations.some(([action]) => action === "promote"), false);
});

test("rejects old releases and different bytes for a previously published version", async () => {
  const newer = mockStore({ current: { ...manifest, version: "0.37.10" } });
  await assert.rejects(publishDesktopMirror(manifest, "/local/installers", newer), /refusing to move backward/);
  assert.deepEqual(newer.operations, []);

  const conflict = mockStore({ current: { ...manifest, assets: { ...manifest.assets, deb: { ...expected, size: 2 } } } });
  await assert.rejects(publishDesktopMirror(manifest, "/local/installers", conflict), /different manifest/);
  assert.deepEqual(conflict.operations, []);
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { prepareManifest, promoteDesktopMirror, stageDesktopInstaller } from "./publish-desktop-cos.mjs";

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
    async upload(key, body) {
      assert.equal(body.toString(), "x");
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

async function createInstallers(t) {
  const directory = await mkdtemp(join(tmpdir(), "agentkib-desktop-cos-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  for (const suffix of Object.values(files)) {
    await writeFile(join(directory, `AgentKib_${version}_${suffix}`), "x");
  }
  return directory;
}

test("takes one immutable snapshot of the nine stable GitHub asset digests", () => {
  const assets = Object.values(files).map((suffix) => ({
    name: `AgentKib_${version}_${suffix}`, state: "uploaded", size: 1, digest: `sha256:${expected.sha256}`,
  }));
  const release = { tag_name: tag, draft: false, prerelease: false, published_at: "2026-12-02", assets };
  assert.deepEqual(prepareManifest(tag, release), manifest);
  assert.throws(() => prepareManifest(tag, { ...release, prerelease: true }), /published stable/);
  assert.throws(() => prepareManifest(tag, { ...release, assets: assets.slice(1) }), /asset or SHA-256 missing/);
});

test("validates the exact bytes in the staging job before uploading", async (t) => {
  const directory = await createInstallers(t);
  const store = mockStore();
  await writeFile(join(directory, `AgentKib_${version}_${files.macArm}`), "y");
  await assert.rejects(stageDesktopInstaller(manifest, "macArm", directory, store), /published SHA-256/);
  assert.deepEqual(store.operations, []);
});

test("staging jobs verify in parallel, and retries do not rewrite public files or the same index", async (t) => {
  const directory = await createInstallers(t);
  const store = mockStore();
  const stageAll = () => Promise.all(Object.keys(files).map((id) => stageDesktopInstaller(manifest, id, directory, store)));
  await stageAll();
  assert.equal(await store.readLatest(), null);
  const keys = Object.values(files).map((suffix) => `desktop/releases/${tag}/AgentKib_${version}_${suffix}`);
  for (const key of keys) {
    assert.deepEqual(store.operations.filter(([, target]) => target === key), [["upload", key], ["verify", key]]);
  }
  await promoteDesktopMirror(manifest, store);
  assert.deepEqual(store.operations.at(-1), ["promote", manifest]);
  store.operations.length = 0;
  await stageAll();
  await promoteDesktopMirror(manifest, store);
  assert.deepEqual(store.operations, keys.map((key) => ["verify", key]));
});

test("an unsuccessful staging job cannot change the previous index", async (t) => {
  const directory = await createInstallers(t);
  const current = { ...manifest, version: "0.37.3" };
  const store = mockStore({ current, failVerification: true });
  await assert.rejects(stageDesktopInstaller(manifest, "rpm", directory, store), /Public RPM/);
  assert.equal(await store.readLatest(), current);
  assert.equal(store.operations.some(([action]) => action === "promote"), false);
});

test("rejects old releases and different bytes for a previously published version", async () => {
  const newer = mockStore({ current: { ...manifest, version: "0.37.10" } });
  await assert.rejects(stageDesktopInstaller(manifest, "macArm", "/local/installers", newer), /refusing to move backward/);
  await assert.rejects(promoteDesktopMirror(manifest, newer), /refusing to move backward/);
  assert.deepEqual(newer.operations, []);

  const conflict = mockStore({ current: { ...manifest, assets: { ...manifest.assets, deb: { ...expected, size: 2 } } } });
  await assert.rejects(stageDesktopInstaller(manifest, "deb", "/local/installers", conflict), /different manifest/);
  await assert.rejects(promoteDesktopMirror(manifest, conflict), /different manifest/);
  assert.deepEqual(conflict.operations, []);
});

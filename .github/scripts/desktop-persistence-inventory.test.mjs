import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { verifyDesktopPersistenceInventory } from "./desktop-persistence-inventory.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "ak-persistence-inventory-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "runtime");
  const profileDir = path.join(root, "profile");
  await Promise.all([mkdir(dataDir), mkdir(profileDir)]);
  return { dataDir, profileDir };
}

async function file(root, relative) {
  const target = path.join(root, relative);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, "Deliberately invalid file content. The check only reads paths.");
}

test("accepts registered filenames, exact dynamic IDs, and fixed Chromium families", async (t) => {
  const roots = await fixture(t);
  await file(roots.dataDir, "agentkib.db-wal");
  await file(roots.dataDir, "claude-bridge/9a38bc43-ccbf-4682-91e7-dfd5702041dc.credential.json");
  await file(roots.dataDir, `claude-managed/${"a".repeat(64)}.json`);
  await file(roots.profileDir, "web/notification-policy.json");
  await file(roots.profileDir, "Local Storage/leveldb/000003.log");
  await file(roots.profileDir, "artifact-open/open-1234ab/preview.pdf");
  await file(roots.profileDir, "Code Cache/js/third-party-entry");
  assert.deepEqual(await verifyDesktopPersistenceInventory(roots), {
    runtime: { files: 3, opaqueDirectories: 0, engineEntries: 0 },
    profile: { files: 1, opaqueDirectories: 2, engineEntries: 1 },
  });
});

test("counts only known Chromium atomic-write files at the profile root", async (t) => {
  const roots = await fixture(t);
  const temporaryFiles = [
    ".ai.agentkib.Network Persistent State.X2nae4",
    ".ai.agentkib.Local State.OiKDhK",
  ];
  for (const temporary of temporaryFiles) await file(roots.profileDir, temporary);
  assert.deepEqual((await verifyDesktopPersistenceInventory(roots)).profile, {
    files: 0,
    opaqueDirectories: 0,
    engineEntries: 2,
  });
  for (const temporary of temporaryFiles) {
    const nested = "web/" + temporary;
    await file(roots.profileDir, nested);
    await assert.rejects(verifyDesktopPersistenceInventory(roots), {
      message: `Unregistered persistence entry profile/${JSON.stringify(nested)}`,
    });
    await rm(path.join(roots.profileDir, nested));
  }
  for (const temporary of temporaryFiles) {
    const link = path.join(roots.profileDir, temporary);
    await rm(link);
    await symlink(path.join(roots.profileDir, "missing"), link);
    await assert.rejects(verifyDesktopPersistenceInventory(roots), {
      message: `Unregistered persistence entry profile/${JSON.stringify(temporary)}`,
    });
    await rm(link);
  }
});

for (const name of [
  ".ai.agentkib.Local State.OiKDh",
  ".ai.agentkib.Local State.OiKDhKz",
  ".ai.agentkib.Local State.OiK-hK",
  ".ai.agentkib.Local State.OiKDhK.bak",
  ".other.app.Local State.OiKDhK",
  "Local State.OiKDhK",
  ".ai.agentkib.Local Statex.OiKDhK",
  ".ai.agentkib.Preferences.OiKDhK",
]) {
  test(`rejects the unregistered Chromium lookalike ${name}`, async (t) => {
    const roots = await fixture(t);
    await file(roots.profileDir, name);
    await assert.rejects(verifyDesktopPersistenceInventory(roots), {
      message: `Unregistered persistence entry profile/${JSON.stringify(name)}`,
    });
  });
}

test("rejects a new file in the registered profile web family", async (t) => {
  const roots = await fixture(t);
  await file(roots.profileDir, "web/new-state.json");
  await assert.rejects(verifyDesktopPersistenceInventory(roots), /web\/new-state\.json/);
});

test("rejects unknown names even in dynamic runtime file families", async (t) => {
  const roots = await fixture(t);
  await file(roots.dataDir, "claude-managed/manifest.json");
  await assert.rejects(verifyDesktopPersistenceInventory(roots), /claude-managed\/manifest\.json/);
});

test("rejects a symlink to a registered file without following its target", async (t) => {
  const roots = await fixture(t);
  await symlink(
    path.join(roots.profileDir, "missing"),
    path.join(roots.dataDir, "preferences.json"),
  );
  await assert.rejects(verifyDesktopPersistenceInventory(roots), /preferences\.json/);
});

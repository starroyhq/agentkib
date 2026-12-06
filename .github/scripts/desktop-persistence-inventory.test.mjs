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

test("counts only the Chromium network atomic-write file at the profile root", async (t) => {
  const roots = await fixture(t);
  const temporary = ".ai.agentkib.Network Persistent State.X2nae4";
  await file(roots.profileDir, temporary);
  assert.deepEqual((await verifyDesktopPersistenceInventory(roots)).profile, {
    files: 0,
    opaqueDirectories: 0,
    engineEntries: 1,
  });
  await file(roots.profileDir, "web/" + temporary);
  await assert.rejects(verifyDesktopPersistenceInventory(roots), /web\/\.ai\.agentkib/);
  await rm(path.join(roots.profileDir, "web"), { recursive: true });
  await rm(path.join(roots.profileDir, temporary));
  await symlink(path.join(roots.profileDir, "missing"), path.join(roots.profileDir, temporary));
  await assert.rejects(verifyDesktopPersistenceInventory(roots), /Network Persistent State/);
});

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

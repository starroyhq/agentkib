import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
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

test("accepts only the registered OpenCode lock and v2 files", async (t) => {
  const roots = await fixture(t);
  const operation = "9a38bc43-ccbf-4682-91e7-dfd5702041dc";
  const dir = `continuations/${"a".repeat(32)}/${operation}/import`;
  for (const path of [
    "opencode-import-authority.lock",
    `opencode-import-operation-${"b".repeat(64)}.lock`,
    `opencode-import-target-${"c".repeat(64)}.lock`,
    ...["plan", "created", "receipt"].map((kind) => `${dir}/${kind}.v2.json`),
  ]) {
    await file(roots.dataDir, path);
  }
  assert.equal((await verifyDesktopPersistenceInventory(roots)).runtime.files, 6);

  for (const name of [
    `${dir}/plan.v3.json`,
    dir.replace(/\/import$/, "/extra") + "/plan.v2.json",
  ]) {
    await file(roots.dataDir, name);
    await assert.rejects(
      verifyDesktopPersistenceInventory(roots),
      /Unregistered persistence entry/,
    );
    await rm(path.join(roots.dataDir, name));
  }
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

const coordinationFiles = [
  "guard.lock",
  "owner-9a38bc43-ccbf-4682-91e7-dfd5702041dc.lease",
  "slots-v1",
];

test("accepts only the three registered coordination objects in the runtime root", async (t) => {
  const roots = await fixture(t);
  const directory = path.join(roots.dataDir, "read-delivery");
  await mkdir(directory);
  for (const name of coordinationFiles.slice(0, 2)) {
    await writeFile(path.join(directory, name), "");
  }
  await writeFile(
    path.join(directory, "slots-v1"),
    JSON.stringify({
      version: 1,
      instance: "9a38bc43-ccbf-4682-91e7-dfd5702041dc",
      ready: true,
      slots: Array(64).fill(null),
    }),
  );
  assert.deepEqual(await verifyDesktopPersistenceInventory(roots), {
    runtime: { files: 3, opaqueDirectories: 0, engineEntries: 0 },
    profile: { files: 0, opaqueDirectories: 0, engineEntries: 0 },
  });
});

test("rejects coordination paths with wrong names, roots, or object types", async (t) => {
  const roots = await fixture(t);
  for (const name of ["owner-not-a-uuid.lease", "guard.lock.bak", "slots-v1.tmp"]) {
    const relative = `read-delivery/${name}`;
    await file(roots.dataDir, relative);
    await assert.rejects(verifyDesktopPersistenceInventory(roots), {
      message: `Unregistered persistence entry runtime/${JSON.stringify(relative)}`,
    });
    await rm(path.join(roots.dataDir, relative));
  }
  for (const name of [...coordinationFiles, "spare"]) {
    const relative = `read-delivery/${name}`;
    await mkdir(path.join(roots.dataDir, relative));
    await assert.rejects(verifyDesktopPersistenceInventory(roots), {
      message: `Unregistered persistence entry runtime/${JSON.stringify(relative)}`,
    });
    await rm(path.join(roots.dataDir, relative), { recursive: true });
  }
  await file(roots.profileDir, "read-delivery/slots-v1");
  await assert.rejects(verifyDesktopPersistenceInventory(roots), {
    message: 'Unregistered persistence entry profile/"read-delivery/slots-v1"',
  });
});

test("rejects symbolic and hard links at the registered coordination paths", async (t) => {
  const roots = await fixture(t);
  const target = path.join(roots.profileDir, "web", "notification-policy.json");
  await file(roots.profileDir, "web/notification-policy.json");
  await mkdir(path.join(roots.dataDir, "read-delivery"));
  for (const name of coordinationFiles) {
    const relative = `read-delivery/${name}`;
    const entry = path.join(roots.dataDir, relative);
    for (const createLink of [symlink, link]) {
      await createLink(target, entry);
      await assert.rejects(verifyDesktopPersistenceInventory(roots), {
        message: `Unregistered persistence entry runtime/${JSON.stringify(relative)}`,
      });
      await rm(entry);
    }
  }
  await rm(path.join(roots.dataDir, "read-delivery"), { recursive: true });
  await symlink(path.dirname(target), path.join(roots.dataDir, "read-delivery"), "dir");
  await assert.rejects(verifyDesktopPersistenceInventory(roots), {
    message: 'Unregistered persistence entry runtime/"read-delivery"',
  });
});

test("registers an AGY library lock only for an unsigned decimal device and inode", async (t) => {
  const roots = await fixture(t);
  const lock = "codex-managed/agy-library-16777234-9007199254740993.lock";
  await file(roots.dataDir, lock);
  assert.equal((await verifyDesktopPersistenceInventory(roots)).runtime.files, 1);
  for (const basename of ["-1-2", "1--2", "1-2e3", "0x1-2", "1-"]) {
    const name = `codex-managed/agy-library-${basename}.lock`;
    await file(roots.dataDir, name);
    await assert.rejects(verifyDesktopPersistenceInventory(roots), {
      message: `Unregistered persistence entry runtime/${JSON.stringify(name)}`,
    });
    await rm(path.join(roots.dataDir, name));
  }
  await rm(path.join(roots.dataDir, lock));
  await symlink(path.join(roots.dataDir, "missing"), path.join(roots.dataDir, lock));
  await assert.rejects(verifyDesktopPersistenceInventory(roots), {
    message: `Unregistered persistence entry runtime/${JSON.stringify(lock)}`,
  });
});

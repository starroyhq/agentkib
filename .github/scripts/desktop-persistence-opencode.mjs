import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const files = ["created.v2.json", "plan.v2.json", "receipt.v2.json"];

function layout(data, fixture) {
  const archive = createHash("sha256").update(fixture.registeredId).digest("hex").slice(0, 32);
  return {
    locks: [
      "opencode-import-authority.lock",
      "opencode-import-operation-" +
        createHash("sha256").update(fixture.operationId).digest("hex") +
        ".lock",
      "opencode-import-target-" +
        createHash("sha256").update("synthetic-target").digest("hex") +
        ".lock",
    ].map((name) => path.join(data, name)),
    dir: path.join(data, "continuations", archive, fixture.operationId, "import"),
  };
}

function accessRegistry(data, readOnly, operation) {
  const database = new DatabaseSync(path.join(data, "agentkib.db"), { readOnly });
  try {
    assert.equal(
      database.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get()?.value,
      "15",
    );
    return operation(database);
  } finally {
    database.close();
  }
}

export async function seedOpenCodePersistence(data) {
  const fixture = {
    registeredId: "roundtrip-opencode-" + randomUUID(),
    operationId: randomUUID(),
    epoch: randomUUID().replaceAll("-", ""),
    digest: "1".repeat(64),
  };
  accessRegistry(data, false, (database) => {
    // The candidate must have installed its table. Seed an inactive test row only after shutdown.
    database
      .prepare("INSERT INTO opencode_import_authority_v1 VALUES (?, 'database', ?, ?, 0)")
      .run(fixture.registeredId, fixture.epoch, fixture.digest);
  });
  const { dir, locks } = layout(data, fixture);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  fixture.lockIdentities = [];
  for (const lock of locks) {
    await writeFile(lock, "", { mode: 0o600, flag: "wx" });
    fixture.lockIdentities.push(await lstat(lock));
  }
  // Opaque synthetic files test installed versions' preservation. The backend suite tests decoding.
  fixture.bytes = Object.fromEntries(
    files.map((file) => [
      file,
      JSON.stringify({ schema_version: 2, operation_id: fixture.operationId, fixture: file }) +
        "\n",
    ]),
  );
  for (const [file, bytes] of Object.entries(fixture.bytes)) {
    await writeFile(path.join(dir, file), bytes, { mode: 0o600, flag: "wx" });
  }
  return fixture;
}

export async function verifyOpenCodePersistence(data, fixture) {
  accessRegistry(data, true, (database) => {
    const row = database
      .prepare(
        "SELECT target_kind, scope_epoch, scope_digest, active FROM opencode_import_authority_v1 WHERE registered_id = ?",
      )
      .get(fixture.registeredId);
    assert.equal(row?.target_kind, "database");
    assert.equal(row.scope_epoch, fixture.epoch);
    assert.equal(row.scope_digest, fixture.digest);
    assert.equal(row.active, 0);
    assert.equal(
      database
        .prepare(
          "SELECT count(*) n FROM sqlite_schema WHERE type = 'trigger' AND name GLOB 'opencode_import_authority_*workspaces_*_v1'",
        )
        .get().n,
      6,
    );
  });
  const { dir, locks } = layout(data, fixture);
  assert.deepEqual((await readdir(dir)).sort(), files);
  for (const [name, bytes] of Object.entries(fixture.bytes)) {
    assert.equal(await readFile(path.join(dir, name), "utf8"), bytes);
  }
  for (const [index, lock] of locks.entries()) {
    const st = await lstat(lock);
    assert(st.isFile());
    assert.equal(st.size, 0);
    assert.equal(st.ino, fixture.lockIdentities[index].ino);
    assert.equal(st.dev, fixture.lockIdentities[index].dev);
  }
}

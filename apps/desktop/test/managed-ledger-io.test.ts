import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, renameSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  claimManagedCommand,
  createManagedSnapshotWriter,
  dispatchManagedCommand,
  finishManagedCommand,
  listManagedRecords,
  managedSessionHasUnknownCommands,
  openManagedLedger,
  pruneManagedCommandReceipts,
  readManagedCatalogSnapshot,
  readManagedEvents,
  readManagedRecord,
  readUnknownManagedCommands,
  replayManagedCommand,
  retainManagedLedgerReaders,
  saveManagedRecord,
  withManagedLedgerReader,
} from "../../../packages/backend/src/managed-ledger";
import { readControlReceipt } from "../../../packages/backend/src/control-receipt";

const cleanups: Array<() => void> = [];
function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "agentkib-ledger-io-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, "codex-managed", "executions.sqlite") };
}
function retain(dir: string) {
  const release = retainManagedLedgerReaders(dir);
  cleanups.push(release);
  return release;
}
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

describe("managed command receipt retention", () => {
  const week = 7 * 24 * 60 * 60 * 1_000;
  const large = "x".repeat(8_192);
  const ids = Array.from({ length: 7 }, (_, i) => `00000000-0000-4000-8000-00000000000${i}`);
  const evidence = {
    operation: "send",
    executionMode: "claude-managed",
    workspaceId: "workspace-a",
    nativeMessageId: ids[0],
    input: large,
  };
  const accepted = { accepted: true, completed: false, live: { streamText: large } };
  const refused = {
    accepted: false,
    completed: false,
    controlOutcome: "not-dispatched",
    reason: "stale_state",
    live: { streamText: large },
  };

  it("compacts only old settled receipts and permanently replays their original verdict", () => {
    const { dir, file } = fixture();
    const [send, rejected, fresh, prepared, dispatched, unknown, recent] = ids;
    for (const id of ids) claimManagedCommand(dir, id, "session", "fingerprint", "dev-a", evidence);
    finishManagedCommand(dir, send, { ...accepted, requestId: send });
    finishManagedCommand(dir, rejected, { ...refused, requestId: rejected });
    finishManagedCommand(dir, fresh, { ...accepted, requestId: fresh });
    finishManagedCommand(dir, recent, { ...accepted, requestId: recent });
    dispatchManagedCommand(dir, dispatched);
    finishManagedCommand(dir, unknown, { ...refused, controlOutcome: "unknown" });
    const db = new DatabaseSync(file);
    const read = (id: string) =>
      db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(id);
    try {
      const settled = read(send)!.prune_after as number;
      db.prepare("UPDATE managed_commands SET prune_after=? WHERE request_id=?").run(
        settled + 1,
        fresh,
      );
      db.prepare("UPDATE managed_commands SET prune_after=? WHERE request_id=?").run(
        settled + 2,
        recent,
      );
      db.prepare("UPDATE managed_commands SET prune_after=? WHERE request_id=?").run(
        settled,
        rejected,
      );
      const untouched = [fresh, prepared, dispatched, unknown, recent].map(read);
      expect(pruneManagedCommandReceipts(dir, settled)).toBe(0);
      const later = settled + 1;
      db.exec("BEGIN IMMEDIATE");
      expect(() => pruneManagedCommandReceipts(dir, later)).toThrow("database is locked");
      db.exec("ROLLBACK");
      expect(pruneManagedCommandReceipts(dir, later)).toBe(2);
      expect([fresh, prepared, dispatched, unknown, recent].map(read)).toEqual(untouched);
      expect(read(send)).toMatchObject({
        device_id: "dev-a",
        fingerprint: "fingerprint",
        phase: "resolved",
      });
      expect(JSON.parse(read(send)!.evidence as string)).toEqual({
        operation: "send",
        executionMode: "claude-managed",
        workspaceId: "workspace-a",
        nativeMessageId: send,
      });
      let nativeWrites = 0;
      const repeat = (id: string) => {
        const prior = claimManagedCommand(dir, id, "session", "fingerprint", "dev-a", evidence);
        if (prior === null) nativeWrites++;
        return prior;
      };
      expect(repeat(send)).toEqual({ accepted: true, completed: false, requestId: send });
      expect(repeat(rejected)).toEqual({
        accepted: false,
        completed: false,
        requestId: rejected,
        controlOutcome: "not-dispatched",
        reason: "stale_state",
      });
      expect(replayManagedCommand(dir, send, "fingerprint")).toEqual(repeat(send));
      expect(nativeWrites).toBe(0);
      expect(() => replayManagedCommand(dir, send, "different")).toThrow(
        "request-id-reused-with-different-input",
      );
      expect(readControlReceipt(dir, { requestId: send, deviceId: "dev-a" })).toMatchObject({
        found: true,
        status: "accepted",
        sessionId: "session",
        workspaceId: "workspace-a",
        operation: "send",
      });
      expect(readControlReceipt(dir, { requestId: send, deviceId: "dev-b" })).toEqual({
        found: false,
        requestId: send,
      });
    } finally {
      db.close();
    }
  });

  it("starts a full retention period when an existing receipt has no recorded age", () => {
    const { dir, file } = fixture();
    const id = ids[0];
    claimManagedCommand(dir, id, "session", "fingerprint", "dev-a", evidence);
    finishManagedCommand(dir, id, accepted);
    const db = new DatabaseSync(file);
    try {
      db.prepare("UPDATE managed_commands SET prune_after=NULL WHERE request_id=?").run(id);
    } finally {
      db.close();
    }
    const firstSeen = 1_000;
    expect(pruneManagedCommandReceipts(dir, firstSeen)).toBe(0);
    expect(pruneManagedCommandReceipts(dir, firstSeen + week)).toBe(0);
    expect(replayManagedCommand(dir, id, "fingerprint")).toEqual(accepted);
    expect(pruneManagedCommandReceipts(dir, firstSeen + week + 1)).toBe(1);
    expect(replayManagedCommand(dir, id, "fingerprint")).toEqual({
      accepted: true,
      completed: false,
    });
  });
});

describe("managed ledger reader lifetime", () => {
  it("does not create a ledger during reads, even with a retained runtime", () => {
    const { dir, file } = fixture();
    retain(dir);
    expect(readManagedRecord(dir, "a")).toBeNull();
    expect(listManagedRecords(dir)).toEqual([]);
    expect(readManagedCatalogSnapshot(dir)).toEqual({ records: [], complete: true });
    expect(replayManagedCommand(dir, "request", "input")).toBeNull();
    expect(existsSync(file)).toBe(false);
  });

  it("reads existing records and legacy receipts without migrating or chmodding", () => {
    const { dir, file } = fixture();
    saveManagedRecord(dir, { id: "a", title: "original" });
    const legacy = new DatabaseSync(file);
    legacy.exec("DROP TABLE managed_events; DROP TABLE managed_commands");
    legacy.close();
    if (process.platform !== "win32") chmodSync(file, 0o640);
    const before = statSync(file, { bigint: true });
    retain(dir);
    expect(readManagedRecord(dir, "a")).toMatchObject({ title: "original" });
    expect(listManagedRecords(dir)).toHaveLength(1);
    expect(readManagedCatalogSnapshot(dir).complete).toBe(true);
    expect(replayManagedCommand(dir, "request", "input")).toBeNull();
    expect(managedSessionHasUnknownCommands(dir, "a")).toBe(false);
    expect(readUnknownManagedCommands(dir, "a")).toEqual([]);
    expect(readManagedEvents(dir, "a", null, 50).events).toEqual([]);
    const after = statSync(file, { bigint: true });
    expect(after.mode).toBe(before.mode);
    expect(after.ctimeNs).toBe(before.ctimeNs);
    const check = new DatabaseSync(file, { readOnly: true });
    expect(
      check.prepare("SELECT name FROM sqlite_master WHERE name='managed_commands'").get(),
    ).toBeUndefined();
    check.close();
    // Actual writes still upgrade the old schema and restrict its permissions.
    expect(
      claimManagedCommand(dir, "request", "a", "input", null, { operation: "send" }),
    ).toBeNull();
    expect(replayManagedCommand(dir, "request", "input")).toMatchObject({
      reason: "request-interrupted",
    });
    if (process.platform !== "win32") expect(Number(statSync(file).mode) & 0o777).toBe(0o600);
  });

  it("reads committed data while another connection holds the writer lock", () => {
    const { dir, file } = fixture();
    saveManagedRecord(dir, { id: "a", title: "before" });
    retain(dir);
    const writer = new DatabaseSync(file);
    try {
      writer.exec("BEGIN IMMEDIATE");
      writer
        .prepare("UPDATE managed_sessions SET record=? WHERE id='a'")
        .run(JSON.stringify({ id: "a", title: "after" }));
      expect(readManagedRecord(dir, "a")).toMatchObject({ title: "before" });
      expect(listManagedRecords(dir)).toEqual([{ id: "a", title: "before" }]);
      expect(readManagedCatalogSnapshot(dir).records).toEqual([{ id: "a", title: "before" }]);
      // Opening an up-to-date writer must not perform DDL or BEGIN IMMEDIATE.
      openManagedLedger(dir)!.close();
      writer.exec("COMMIT");
      expect(readManagedRecord(dir, "a")).toMatchObject({ title: "after" });
    } finally {
      writer.close();
    }
  });

  it.skipIf(process.platform === "win32")(
    "keeps SQLite's read lock when checking permissions of its retained connection",
    () => {
      const { dir, file } = fixture();
      saveManagedRecord(dir, { id: "a" });
      const setup = new DatabaseSync(file);
      // Rollback journal mode lets a separate process test the main file's lock directly.
      setup.exec("PRAGMA journal_mode=DELETE");
      setup.close();
      retain(dir);
      withManagedLedgerReader(dir, (database) => {
        database.exec("BEGIN");
        try {
          expect(database.prepare("SELECT id FROM managed_sessions").get()).toEqual({ id: "a" });
          expect(readManagedRecord(dir, "a")).toEqual({ id: "a" });
          const competingWriter = spawnSync(
            process.execPath,
            [
              "-e",
              `const { DatabaseSync } = require('node:sqlite');
               const db = new DatabaseSync(process.argv[1]);
               try { db.exec('BEGIN EXCLUSIVE; ROLLBACK'); process.stdout.write('acquired'); }
               catch (error) { process.stdout.write(String(error.errcode)); }
               finally { db.close(); }`,
              file,
            ],
            { encoding: "utf8", timeout: 3000 },
          );
          expect(competingWriter.error).toBeUndefined();
          expect(competingWriter.status).toBe(0);
          expect(competingWriter.stdout).toBe("5"); // SQLITE_BUSY
        } finally {
          database.exec("ROLLBACK");
        }
      });
    },
  );

  it("keeps shared readers until the final owner releases and detects replacement", () => {
    const { dir, file } = fixture();
    saveManagedRecord(dir, { id: "a", title: "before" });
    const first = retain(dir);
    const second = retain(dir);
    expect(readManagedRecord(dir, "a")).toMatchObject({ title: "before" });
    first();
    first();
    saveManagedRecord(dir, { id: "a", title: "after" });
    expect(readManagedRecord(dir, "a")).toMatchObject({ title: "after" });
    second();
    // With no retained reader there are no handles preventing a move on Windows.
    renameSync(file, `${file}.old`);
    saveManagedRecord(dir, { id: "a", title: "replacement" });
    retain(dir);
    expect(readManagedRecord(dir, "a")).toMatchObject({ title: "replacement" });
    const existing = new DatabaseSync(file);
    existing.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    existing.close();
    if (process.platform !== "win32") {
      // Unix permits atomically replacing an open file; a reader must not stick to its inode.
      const fresh = `${file}.new`;
      const replacement = new DatabaseSync(fresh);
      replacement.exec("CREATE TABLE managed_sessions(id TEXT PRIMARY KEY,record TEXT NOT NULL)");
      replacement
        .prepare("INSERT INTO managed_sessions VALUES('a',?)")
        .run(JSON.stringify({ id: "a", title: "atomic" }));
      replacement.close();
      renameSync(fresh, file);
      expect(readManagedRecord(dir, "a")).toMatchObject({ title: "atomic" });
    }
  });

  it("can cycle more than four directories and reopen evicted readers", () => {
    const dirs = Array.from({ length: 6 }, (_, i) => {
      const { dir } = fixture();
      saveManagedRecord(dir, { id: "a", title: String(i) });
      retain(dir);
      return dir;
    });
    for (let pass = 0; pass < 2; pass += 1)
      dirs.forEach((dir, i) =>
        expect(readManagedRecord(dir, "a")).toMatchObject({ title: String(i) }),
      );
  });
});

it("keeps existing history rows and their sequence unchanged when identical turns replay", () => {
  const { dir, file } = fixture();
  const record = {
    id: "session",
    workspace_id: "workspace",
    workspace: path.join(dir, "workspace"),
    home: path.join(dir, "home"),
    native_id: "native",
    snapshot: { revision: 0 },
  };
  saveManagedRecord(dir, record);
  const save = createManagedSnapshotWriter(dir, record);
  let revision = 0;
  const state = { nativeId: "native", record, snapshot: () => ({ revision: ++revision }) };
  const first = { id: "first", content: "saved reply", turn_meta: { duration_ms: 10 } };
  const second = { id: "second", content: "next reply" };
  save(state, [first, second]);

  const ledger = new DatabaseSync(file);
  try {
    ledger.exec(`
      CREATE TABLE event_writes (event_id TEXT NOT NULL);
      CREATE TRIGGER count_event_update AFTER UPDATE ON managed_events
      BEGIN INSERT INTO event_writes VALUES (new.event_id); END;
    `);
    save(state, [first, second]);
    expect(ledger.prepare("SELECT * FROM event_writes").all()).toEqual([]);
    expect(
      ledger.prepare("SELECT seq FROM sqlite_sequence WHERE name='managed_events'").get(),
    ).toMatchObject({ seq: 2 });

    save(state, [{ ...first, content: "do not overwrite", turn_meta: { duration_ms: 11 } }]);
    expect(ledger.prepare("SELECT * FROM event_writes").all()).toEqual([{ event_id: "first" }]);
    const row = ledger.prepare("SELECT event FROM managed_events WHERE event_id='first'").get();
    expect(JSON.parse(String(row?.event))).toMatchObject({
      content: "saved reply",
      turn_meta: { duration_ms: 11 },
    });
  } finally {
    ledger.close();
  }
});

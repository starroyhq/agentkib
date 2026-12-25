// @vitest-environment node
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { queryOpenCodeSnapshotOccupancy } from "../../../packages/backend/src/agents/opencode/target-snapshot-query";

import { pinnedOpenCodeStorageTables as ddl } from "./fixtures/opencode-1x-target-schema";

const suffix = "b".repeat(32);
const session = `ses_${suffix}`;
const message = `msg_${suffix}_00000000`;
const part = `prt_${suffix}_00000000_00000000`;
const absentMessage = `msg_${suffix}_00000001`;
const absentPart = `prt_${suffix}_00000000_00000001`;
const wanted = { session, messages: [absentMessage, message], parts: [part, absentPart] };
const cleanup: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) close();
});

function open(databasePath = ":memory:", readOnly = false) {
  const db = new DatabaseSync(databasePath, { readOnly, enableForeignKeyConstraints: false });
  cleanup.push(() => db.close());
  return db;
}

function populate(db: DatabaseSync, sid: string, mid: string, pid: string) {
  db.prepare(`INSERT INTO session(
    id, project_id, slug, directory, title, version, time_created, time_updated
  ) VALUES(?, 'global', 'synthetic', '/synthetic', 'Fixture', '1.18.32', 0, 0)`).run(sid);
  db.prepare("INSERT INTO message VALUES(?, ?, 0, 0, '{}')").run(mid, sid);
  db.prepare("INSERT INTO part VALUES(?, ?, ?, 0, 0, '{}')").run(pid, mid, sid);
}

it("finds the complete occupied set and ignores unrelated and temporary rows", () => {
  const db = open();
  db.exec(ddl);
  populate(db, session, message, part);
  populate(db, "another-session", "another-message", "another-part");
  db.exec("CREATE TEMP TABLE part(id TEXT PRIMARY KEY)");
  db.prepare("INSERT INTO temp.part VALUES (?)").run(absentPart);
  const before = db.prepare("SELECT total_changes() AS count").get();
  expect(queryOpenCodeSnapshotOccupancy(db, wanted)).toEqual([session, message, part]);
  expect(queryOpenCodeSnapshotOccupancy(db, { ...wanted, messages: [], parts: [] })).toEqual([
    session,
  ]);
  expect(db.prepare("SELECT total_changes() AS count").get()).toEqual(before);
  expect(db.isTransaction).toBe(false);
});

it("reads all three WAL-only IDs on the paired frozen copy and leaves source bytes intact", () => {
  const dir = mkdtempSync(join(tmpdir(), "opencode-snapshot-query-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "source.db");
  const writer = open(source);
  writer.exec(ddl);
  populate(writer, "another-session", "another-message", "another-part");
  writer.exec(
    "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)",
  );
  writer.exec("BEGIN");
  populate(writer, session, message, part);
  writer.exec("COMMIT");
  expect(readFileSync(source + "-wal").length).toBeGreaterThan(32);

  const onlyMain = join(dir, "only-main.db");
  const paired = join(dir, "paired.db");
  copyFileSync(source, onlyMain);
  copyFileSync(source, paired);
  copyFileSync(source + "-wal", paired + "-wal");
  const mainBytes = readFileSync(source);
  const walBytes = readFileSync(source + "-wal");
  expect(queryOpenCodeSnapshotOccupancy(open(onlyMain, true), wanted)).toEqual([]);
  expect(queryOpenCodeSnapshotOccupancy(open(paired, true), wanted)).toEqual([
    session,
    message,
    part,
  ]);
  expect(readFileSync(source).equals(mainBytes)).toBe(true);
  expect(readFileSync(source + "-wal").equals(walBytes)).toBe(true);
  expect(readFileSync(paired).equals(mainBytes)).toBe(true);
  expect(readFileSync(paired + "-wal").equals(walBytes)).toBe(true);
});

it.each([
  ["missing table", "DROP TABLE part"],
  ["view instead of table", "DROP TABLE part; CREATE VIEW part AS SELECT '' AS id"],
  ["old column layout", "ALTER TABLE session DROP COLUMN metadata"],
  ["unrecognized column layout", "ALTER TABLE message ADD COLUMN extra TEXT"],
])("rejects a snapshot with %s", (_label, mutation) => {
  const db = open();
  db.exec(ddl);
  db.exec(mutation);
  expect(() => queryOpenCodeSnapshotOccupancy(db, wanted)).toThrow("physical-target-unverified");
});

it.each([
  ["missing primary key", '"id" text'],
  ["unexpected primary-key collation", '"id" text COLLATE NOCASE PRIMARY KEY'],
])("rejects a snapshot with %s", (_label, replacement) => {
  const db = open();
  db.exec(ddl.replace('"id" text PRIMARY KEY', replacement));
  expect(() => queryOpenCodeSnapshotOccupancy(db, wanted)).toThrow("physical-target-unverified");
});

it.each([
  ["another operation", () => ({ ...wanted, messages: [`msg_${"a".repeat(32)}_00000000`] })],
  ["duplicate IDs", () => ({ ...wanted, parts: [part, part] })],
  [
    "too many IDs",
    () => ({
      ...wanted,
      messages: Array.from(
        { length: 50_001 },
        (_, index) => `msg_${suffix}_${index.toString(16).padStart(8, "0")}`,
      ),
    }),
  ],
])("rejects a query with %s before observing the copy", (_label, input) => {
  const db = open();
  const prepare = vi.spyOn(db, "prepare");
  expect(() => queryOpenCodeSnapshotOccupancy(db, input())).toThrow("physical-target-unverified");
  expect(prepare).not.toHaveBeenCalled();
});

it("refuses the entire observation if a later table lookup fails", () => {
  const db = open();
  db.exec(ddl);
  populate(db, session, message, part);
  const prepare = db.prepare.bind(db);
  const spy = vi.spyOn(db, "prepare").mockImplementation((sql) => {
    if (sql.startsWith("SELECT 1 FROM main.part")) throw new Error("synthetic unreadable page");
    return prepare(sql);
  });
  expect(() => queryOpenCodeSnapshotOccupancy(db, wanted)).toThrow("physical-target-unverified");
  expect(spy.mock.calls.map(([sql]) => sql)).toContain("SELECT 1 FROM main.message WHERE id = ?");
});

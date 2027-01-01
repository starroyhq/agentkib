// @vitest-environment node
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  deleteManagedSessionRecord,
  initializeManagedAffiliationEpochs,
  persistManagedSnapshot,
  saveManagedRecord,
  withManagedLedgerReader,
} from "../../../packages/backend/src/managed-ledger";
import { registerUnownedManagedRecord } from "../../../packages/backend/src/managed/managed-ledger-registration";
import { readCodexManagedAffiliation } from "../../../packages/backend/src/sessions/managed-affiliation-epoch";
import { managedLedgerPath } from "../../../packages/backend/src/sessions/read-delivery-database";

function fixture() {
  const data = realpathSync(mkdtempSync(join(tmpdir(), "ak-managed-affiliation-")));
  onTestFinished(() => rmSync(data, { recursive: true, force: true }));
  const record = {
    id: "codex-lead",
    native_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    workspace_id: "workspace",
    workspace: data,
    home: data,
    title: "Fixture Lead",
    created_at: "2026-11-20T00:00:00Z",
    adopted: false,
    released: false,
    snapshot: { revision: 1 },
  };
  saveManagedRecord(data, record);
  const read = (id = record.id) =>
    withManagedLedgerReader(
      data,
      (database) => {
        database.exec("BEGIN");
        try {
          return readCodexManagedAffiliation(database, id);
        } finally {
          database.exec("ROLLBACK");
        }
      },
      "no-wait",
    );
  const ready = () => initializeManagedAffiliationEpochs(data);
  return { data, record, read, ready };
}

it("backfills an old ledger at trusted startup and never during proof reads", () => {
  const { data, record, read, ready } = fixture();
  expect(read()).toBeUndefined();
  const baselineTables = () =>
    withManagedLedgerReader(data, (db) =>
      db
        .prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'managed_affiliation_epoch_v1%'")
        .all(),
    );
  expect(baselineTables()).toEqual([]);
  initializeManagedAffiliationEpochs(data);
  const first = read();
  expect(first).toMatchObject({ kind: "managed", nativeId: record.native_id });
  expect(read("never-indexed")).toEqual({
    kind: "absent",
    ledgerEpoch: first?.ledgerEpoch,
    sessionEpoch: null,
  });
  ready();
  expect(read()).toEqual(first);
  expect(withManagedLedgerReader(data, (db) => db.prepare("PRAGMA user_version").get())).toEqual({
    user_version: 1,
  });
  const raw = new DatabaseSync(managedLedgerPath(data));
  try {
    raw.exec("DROP TRIGGER managed_affiliation_epoch_v1_delete");
    expect(read()).toBeUndefined();
    expect(ready).toThrow("managed-affiliation-schema-unverified");
    expect(read("never-indexed")).toBeUndefined();
  } finally {
    raw.close();
  }
});

it("rolls back all managed affiliation objects and rows when startup cannot finish installation", () => {
  const { data, record, read } = fixture();
  const exec = DatabaseSync.prototype.exec;
  const fail = vi
    .spyOn(DatabaseSync.prototype, "exec")
    .mockImplementation(function (this: DatabaseSync, sql) {
      if (
        sql === "COMMIT" &&
        this.prepare(
          "SELECT name FROM sqlite_schema WHERE name='managed_affiliation_epoch_v1'",
        ).get()
      ) {
        expect(this.isTransaction).toBe(true);
        expect(
          this.prepare(
            "SELECT kind, subject_id FROM managed_affiliation_epoch_v1 ORDER BY kind",
          ).all(),
        ).toEqual([
          { kind: "ledger", subject_id: "" },
          { kind: "session", subject_id: record.id },
        ]);
        throw new Error("fixture managed startup interrupted");
      }
      exec.call(this, sql);
    });
  try {
    expect(() => initializeManagedAffiliationEpochs(data)).toThrow(
      "fixture managed startup interrupted",
    );
  } finally {
    fail.mockRestore();
  }
  expect(read()).toBeUndefined();
  expect(
    withManagedLedgerReader(data, (db) =>
      db
        .prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'managed_affiliation_epoch_v1%'")
        .all(),
    ),
  ).toEqual([]);
  initializeManagedAffiliationEpochs(data);
  expect(read()).toMatchObject({ kind: "managed", nativeId: record.native_id });
});

it("keeps the original binding on an ordinary snapshot, casing, and unrelated records", () => {
  const { data, record, read, ready } = fixture();
  ready();
  const first = read();
  const upper = record.native_id.toUpperCase();
  saveManagedRecord(data, { ...record, title: "Refreshed", archived: false, native_id: upper });
  expect(persistFixtureSnapshot(record, data, upper, upper)).toBe(2);
  saveManagedRecord(data, {
    ...record,
    id: "other",
    native_id: "ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  });
  deleteManagedSessionRecord(data, "other");
  expect(read()).toEqual(first);
});

function persistFixtureSnapshot(
  record: ReturnType<typeof fixture>["record"],
  data: string,
  nativeId: string,
  nextNativeId: string,
  archived?: boolean,
) {
  return persistManagedSnapshot(
    data,
    {
      id: record.id,
      workspaceId: record.workspace_id,
      workspace: record.workspace,
      home: record.home,
      nativeId,
      ledgerRevision: 1,
    },
    { revision: 2, status: "idle", inputTokens: 123 },
    { nativeId: nextNativeId, tokenUsage: null, goal: null, nativeSettings: null, archived },
  );
}

it("retires native changes, release, archive, deletion and same-ID adoption", () => {
  const { data, record, read, ready } = fixture();
  ready();
  const first = read();
  expect(first?.kind).toBe("managed");
  const rebound = "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  expect(persistFixtureSnapshot(record, data, record.native_id, rebound)).toBe(2);
  expect(read()).toMatchObject({ kind: "managed", nativeId: rebound });
  saveManagedRecord(data, record);
  const restored = read();
  expect(restored?.sessionEpoch).not.toBe(first?.sessionEpoch);
  saveManagedRecord(data, { ...record, released: true });
  expect(read()).toBeUndefined();
  saveManagedRecord(data, record);
  const afterRelease = read();
  expect(afterRelease?.sessionEpoch).not.toBe(restored?.sessionEpoch);
  expect(persistFixtureSnapshot(record, data, record.native_id, record.native_id, true)).toBe(2);
  expect(read()).toBeUndefined();
  saveManagedRecord(data, record);
  const beforeDelete = read();
  expect(beforeDelete?.sessionEpoch).not.toBe(afterRelease?.sessionEpoch);
  deleteManagedSessionRecord(data, record.id);
  const absent = read();
  expect(absent).toMatchObject({ kind: "absent", sessionEpoch: expect.any(String) });
  expect(absent?.sessionEpoch).not.toBe(beforeDelete?.sessionEpoch);
  registerUnownedManagedRecord(data, { ...record, adopted: true }, () => {});
  expect(read()).toMatchObject({ kind: "managed", nativeId: record.native_id });
  expect(read()?.sessionEpoch).not.toBe(beforeDelete?.sessionEpoch);
});

it("retires an existing native owner's proof when a case-equivalent owner comes and goes", () => {
  const { data, record, read, ready } = fixture();
  ready();
  const first = read();
  const alias = { ...record, id: "other-owner", native_id: record.native_id.toUpperCase() };
  saveManagedRecord(data, alias);
  expect(read()).toBeUndefined();
  expect(read(alias.id)).toBeUndefined();
  deleteManagedSessionRecord(data, alias.id);
  const recovered = read();
  expect(recovered).toMatchObject({ kind: "managed", nativeId: record.native_id });
  expect(recovered?.sessionEpoch).not.toBe(first?.sessionEpoch);
  const other = { ...alias, native_id: "ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee" };
  saveManagedRecord(data, other);
  saveManagedRecord(data, alias);
  expect(read()).toBeUndefined();
  saveManagedRecord(data, other);
  expect(read()?.sessionEpoch).not.toBe(recovered?.sessionEpoch);
});

it("rolls back both the managed binding and the change of affiliation", () => {
  const { data, record, read, ready } = fixture();
  ready();
  const first = read();
  const raw = new DatabaseSync(managedLedgerPath(data));
  try {
    raw.exec("BEGIN IMMEDIATE");
    raw
      .prepare("UPDATE managed_sessions SET record=? WHERE id=?")
      .run(JSON.stringify({ ...record, workspace_id: "moved" }), record.id);
    expect(readCodexManagedAffiliation(raw, record.id)).toMatchObject({
      kind: "managed",
      workspaceId: "moved",
    });
    expect(read()).toEqual(first);
    raw.exec("ROLLBACK");
    expect(read()).toEqual(first);
  } finally {
    raw.close();
  }
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import {
  claimManagedCommand,
  createManagedSnapshotWriter,
  deleteManagedSessionRecord,
  deleteManagedSessions,
  openManagedLedger,
  persistManagedGoal,
  readManagedRecord,
  saveManagedRecord,
  saveManagedSettingsReceipt,
} from "../../../packages/backend/src/managed-ledger";
import { observeCodexAttribution } from "../../../packages/backend/src/scope-versions";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture() {
  const dataDir = mkdtempSync(path.join(tmpdir(), "agentkib-codex-attribution-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const record = {
    id: "managed",
    native_id: "native",
    workspace_id: "registered",
    workspace: path.join(dataDir, "workspace"),
    home: path.join(dataDir, "codex"),
    released: false,
    adopted: true,
    snapshot: { revision: 0 },
  };
  const observe = (change: () => void = vi.fn()) => {
    cleanups.push(observeCodexAttribution(dataDir, change));
    return change;
  };
  return { dataDir, record, observe };
}

it("publishes creation, release, and resumed ownership after the UPSERT commits", () => {
  const { dataDir, record, observe } = fixture();
  const released = vi.fn(() => readManagedRecord(dataDir, record.id)?.released);
  observe(released);
  saveManagedRecord(dataDir, record);
  saveManagedRecord(dataDir, { ...record, released: true });
  saveManagedRecord(dataDir, record);
  expect(released.mock.results.map(({ value }) => value)).toEqual([false, true, false]);
});

it.each([
  ["workspace_id", "another-workspace"],
  ["workspace", "/another/workspace"],
  ["cwd", "/another/workspace/directory"],
  ["home", "/another/codex"],
  ["native_id", "another-native"],
  ["adopted", false],
])("publishes attribution changes to %s", (key, value) => {
  const { dataDir, record, observe } = fixture();
  saveManagedRecord(dataDir, record);
  const changed = observe();
  saveManagedRecord(dataDir, { ...record, [key]: value });
  expect(changed).toHaveBeenCalledOnce();
});

it("keeps title, snapshot, and archive-only writes neutral for attribution", () => {
  const { dataDir, record, observe } = fixture();
  saveManagedRecord(dataDir, record);
  const changed = observe();
  saveManagedRecord(dataDir, {
    ...record,
    title: "Renamed",
    archived: true,
    snapshot: { revision: 12, status: "archived" },
  });
  expect(changed).not.toHaveBeenCalled();
});

it("publishes one change when a first attachment is rolled back", () => {
  const { dataDir, record, observe } = fixture();
  saveManagedRecord(dataDir, record);
  const absent = vi.fn(() => readManagedRecord(dataDir, record.id) === null);
  observe(absent);
  deleteManagedSessionRecord(dataDir, record.id);
  deleteManagedSessionRecord(dataDir, record.id);
  expect(absent.mock.results.map(({ value }) => value)).toEqual([true]);
});

it("publishes one committed deletion for a managed session and its aliases", () => {
  const { dataDir, record, observe } = fixture();
  const ids = [record.id, "alias"];
  for (const id of ids) saveManagedRecord(dataDir, { ...record, id });
  const remaining = vi.fn(() => ids.filter((id) => readManagedRecord(dataDir, id)));
  observe(remaining);
  const database = openManagedLedger(dataDir)!;
  try {
    database.exec(`CREATE TRIGGER refuse_managed_delete BEFORE DELETE ON managed_sessions
      WHEN old.id='alias' BEGIN SELECT RAISE(ABORT, 'unavailable'); END`);
    expect(() => deleteManagedSessions(dataDir, ids)).toThrow("unavailable");
    expect(remaining).not.toHaveBeenCalled();
    for (const id of ids) expect(readManagedRecord(dataDir, id)?.id).toBe(id);
    database.exec("DROP TRIGGER refuse_managed_delete");
  } finally {
    database.close();
  }
  deleteManagedSessions(dataDir, [...ids, record.id]);
  deleteManagedSessions(dataDir, ids);
  expect(remaining.mock.results.map(({ value }) => value)).toEqual([[]]);
});

it("publishes staged settings only when the receipt transaction creates or rebinds a record", () => {
  const { dataDir, record, observe } = fixture();
  const committed = vi.fn(() => readManagedRecord(dataDir, record.id));
  observe(committed);
  const apply = (requestId: string, changes: Record<string, unknown>) => {
    expect(
      claimManagedCommand(dataDir, requestId, record.id, "settings", null, {
        operation: "settings",
      }),
    ).toBeNull();
    saveManagedSettingsReceipt(dataDir, { ...record, ...changes }, requestId, { accepted: true });
  };
  apply("first", { released: true, model: "first" });
  apply("second", { released: true, model: "second" });
  const cwd = path.join(record.workspace, "nested");
  apply("reprove-directory", { released: true, model: "second", cwd });
  expect(committed.mock.results.map(({ value }) => value)).toMatchObject([
    { id: record.id, model: "first", released: true },
    { id: record.id, model: "second", released: true, cwd },
  ]);
  expect(() =>
    saveManagedSettingsReceipt(dataDir, record, "never-prepared", { accepted: true }),
  ).toThrow("control-ledger-not-prepared");
  expect(committed).toHaveBeenCalledTimes(2);
  expect(readManagedRecord(dataDir, record.id)?.cwd).toBe(cwd);
});

it.each(["delete", "settings"])(
  "publishes committed %s even when closing the SQLite handle throws",
  (operation) => {
    const { dataDir, record, observe } = fixture();
    saveManagedRecord(dataDir, record);
    if (operation === "settings")
      claimManagedCommand(dataDir, "settings", record.id, "settings", null, { operation });
    const changed = observe();
    const close = DatabaseSync.prototype.close;
    const failure = vi
      .spyOn(DatabaseSync.prototype, "close")
      .mockImplementation(function (this: DatabaseSync) {
        close.call(this);
        throw new Error("injected SQLite close failure");
      });
    try {
      expect(() => {
        if (operation === "delete") deleteManagedSessions(dataDir, [record.id]);
        else saveManagedSettingsReceipt(dataDir, { ...record, released: true }, "settings", {});
      }).toThrow("injected SQLite close failure");
    } finally {
      failure.mockRestore();
    }
    expect(changed).toHaveBeenCalledOnce();
    expect(readManagedRecord(dataDir, record.id)?.released).toBe(
      operation === "delete" ? undefined : true,
    );
  },
);

it("publishes native IDs assigned by runner persistence and skips later unchanged IDs", () => {
  const { dataDir, record: source, observe } = fixture();
  const record = { ...source, native_id: null };
  saveManagedRecord(dataDir, record);
  const persisted = vi.fn(() => readManagedRecord(dataDir, record.id)?.native_id);
  observe(persisted);
  const save = createManagedSnapshotWriter(dataDir, record);
  let revision = 0;
  const state = { nativeId: "first-native", record, snapshot: () => ({ revision: ++revision }) };
  save(state);
  save(state);
  save({ ...state, nativeId: "replacement-native" });
  expect(persisted.mock.results.map(({ value }) => value)).toEqual([
    "first-native",
    "replacement-native",
  ]);
});

it("keeps goal mutations neutral for attribution", () => {
  const { dataDir, record, observe } = fixture();
  saveManagedRecord(dataDir, record);
  const changed = observe();
  expect(
    persistManagedGoal(
      dataDir,
      {
        id: record.id,
        workspaceId: record.workspace_id,
        workspace: record.workspace,
        home: record.home,
        nativeId: record.native_id,
        goal: null,
      },
      { objective: "Continue work" },
    ),
  ).toBe(1);
  expect(changed).not.toHaveBeenCalled();
});

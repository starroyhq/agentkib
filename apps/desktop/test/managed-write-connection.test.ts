// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import { ClaudeHostStateStore } from "../../../packages/backend/src/agents/claude/claude-host-state";
import {
  beginManagedLedgerWrite,
  openManagedLedger,
} from "../../../packages/backend/src/managed-ledger";
import {
  LeadRegistry,
  defaultLeadScope,
} from "../../../packages/backend/src/orchestration-registry";
import { beginSqliteWrite } from "../../../packages/backend/src/sqlite-lock-timing";
import { managedLedgerPath } from "../../../packages/backend/src/sessions/read-delivery-database";

const cases = [
  ["native begin", (database) => database.exec("BEGIN IMMEDIATE")],
  ["timed begin", (database) => beginSqliteWrite(database, "managed-ledger")],
  ["prepared begin", (database) => database.prepare("BEGIN IMMEDIATE").run()],
  ["outer savepoint", (database) => database.exec("SAVEPOINT outer_scope")],
  ["deferred begin", (database) => database.exec("BEGIN /* IMMEDIATE is a comment */ DEFERRED")],
  ["prepared savepoint", (database) => [...database.prepare("SAVEPOINT outer_scope").iterate()]],
  ["managed begin", (database) => beginManagedLedgerWrite(database)],
  ["exec transaction batch", undefined],
  ["native autocommit", undefined],
  ["prepared autocommit", undefined],
  ["prepared RETURNING iterator", undefined],
] as const satisfies readonly [
  string,
  ((database: NonNullable<ReturnType<typeof openManagedLedger>>) => unknown) | undefined,
][];

it.each(cases)("guards both optional ledgers for an early connection through %s", (kind, begin) => {
  const root = mkdtempSync(join(tmpdir(), "ak-managed-writer-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const early = openManagedLedger(root, true)!;
  const serial = "serial-session-queue:session:workspace:native";
  const guards = () =>
    early
      .prepare(`SELECT count(*) AS count FROM temp.sqlite_schema
    WHERE type='trigger' AND tbl_name IN ('orchestration_leads','claude_host_states')`)
      .get()?.count;
  try {
    expect(guards()).toBe(0);
    new LeadRegistry(root, "boot").create({
      sessionId: "lead",
      deviceId: "device",
      createdAt: "2026-12-04T12:00:00.000Z",
      scope: defaultLeadScope(["workspace"]),
      paused: false,
      reason: null,
    });
    new ClaudeHostStateStore(root, "boot").update(serial, () => {});
    const sql = [
      "UPDATE orchestration_leads SET record='{}' WHERE session_id='lead'",
      `UPDATE claude_host_states SET record='{}' WHERE session_id='${serial}'`,
    ];
    const contents = () => [
      early.prepare("SELECT record FROM orchestration_leads WHERE session_id='lead'").get(),
      early.prepare("SELECT record FROM claude_host_states WHERE session_id=?").get(serial),
    ];
    if (begin) {
      begin(early);
      if (!["deferred begin", "outer savepoint", "prepared savepoint"].includes(kind))
        expect(guards()).toBe(6);
    }
    for (const write of sql) {
      expect(() => {
        if (kind === "exec transaction batch") early.exec(`BEGIN IMMEDIATE; ${write}; COMMIT`);
        else if (kind === "native autocommit") early.exec(write);
        else if (kind === "prepared RETURNING iterator") {
          for (const _ of early.prepare(`${write} RETURNING record`).iterate()) break;
        } else early.prepare(write).run();
      }).toThrow("managed-record-permit-required");
      if (!begin && early.isTransaction) early.exec("ROLLBACK");
    }
    if (begin) early.exec("COMMIT");
    expect(contents().every((row) => typeof row?.record === "string" && row.record !== "{}")).toBe(
      true,
    );
  } finally {
    early.close();
  }
  const reopened = openManagedLedger(root)!;
  try {
    expect(
      reopened.prepare("SELECT record FROM orchestration_leads WHERE session_id='lead'").get()
        ?.record,
    ).not.toBe("{}");
    expect(
      reopened.prepare("SELECT record FROM claude_host_states WHERE session_id=?").get(serial)
        ?.record,
    ).not.toBe("{}");
  } finally {
    reopened.close();
  }
});

it("refreshes after write-lock acquisition when a peer publishes the table during schema sampling", () => {
  const root = mkdtempSync(join(tmpdir(), "ak-managed-writer-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const originalPrepare = DatabaseSync.prototype.prepare;
  openManagedLedger(root, true)!.close();
  const peer = new DatabaseSync(managedLedgerPath(root));
  let published = false;
  let sampleCount = 0;
  const publish = () => {
    peer.exec(`CREATE TABLE orchestration_leads(session_id TEXT PRIMARY KEY, record TEXT NOT NULL);
      INSERT INTO orchestration_leads VALUES ('lead','retained');`);
    published = true;
  };
  // Capture the managed connection's native prepare method during open. A peer
  // commits between the last pre-lock schema lookup and BEGIN IMMEDIATE.
  const nativePrepare = function (this: DatabaseSync, sql: string) {
    const prepared = originalPrepare.call(this, sql);
    if (sql.includes("FROM main.sqlite_schema WHERE type='table' AND name=?")) {
      const get = prepared.get.bind(prepared);
      prepared.get = ((name: string) => {
        const result = get(name);
        sampleCount++;
        if (sampleCount === sampleAt + 2 && !published) publish();
        return result;
      }) as typeof get;
    }
    return prepared;
  };
  let sampleAt = Infinity;
  const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(nativePrepare);
  let early: InstanceType<typeof DatabaseSync> | null = null;
  try {
    early = openManagedLedger(root)!;
    sampleAt = sampleCount;
    early.exec("BEGIN IMMEDIATE");
    expect(published).toBe(true);
    expect(
      early
        .prepare(
          "SELECT count(*) AS count FROM temp.sqlite_schema WHERE tbl_name='orchestration_leads'",
        )
        .get()?.count,
    ).toBe(3);
    expect(() => early!.prepare("UPDATE orchestration_leads SET record='{}'").run()).toThrow(
      "managed-record-permit-required",
    );
    early.exec("COMMIT");
    expect(peer.prepare("SELECT record FROM orchestration_leads").get()?.record).toBe("retained");
  } finally {
    spy.mockRestore();
    early?.close();
    peer.close();
  }
});

it("uses one SQLite schema snapshot for implicit guard refresh and the prepared write", () => {
  const root = mkdtempSync(join(tmpdir(), "ak-managed-writer-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  openManagedLedger(root, true)!.close();
  const peer = new DatabaseSync(managedLedgerPath(root));
  const create = `CREATE TABLE orchestration_leads(session_id TEXT PRIMARY KEY, record TEXT NOT NULL);
    INSERT INTO orchestration_leads VALUES ('lead','retained');`;
  peer.exec("CREATE TABLE trigger_target(n INTEGER)");
  const originalPrepare = DatabaseSync.prototype.prepare;
  const earlyPrepare = function (this: DatabaseSync, sql: string) {
    const prepared = originalPrepare.call(this, sql);
    if (sql.includes("FROM main.sqlite_schema WHERE type='table' AND name=?")) {
      const get = prepared.get.bind(prepared);
      prepared.get = ((name: string) => {
        const result = get(name);
        if (
          sample &&
          this.isTransaction &&
          name === "orchestration_leads" &&
          !result &&
          !published
        ) {
          peer.exec(create);
          published = true;
        }
        return result;
      }) as typeof get;
    }
    return prepared;
  };
  let published = false;
  let sample = false;
  const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(earlyPrepare);
  const writer = openManagedLedger(root)!;
  try {
    sample = true;
    expect(() => writer.prepare("INSERT INTO trigger_target VALUES (1)").run()).toThrow(
      "database is locked",
    );
    expect(published).toBe(true);
    expect(peer.prepare("SELECT count(*) AS count FROM trigger_target").get()?.count).toBe(0);
    expect(peer.prepare("SELECT record FROM main.orchestration_leads").get()?.record).toBe(
      "retained",
    );
  } finally {
    writer.close();
    spy.mockRestore();
    peer.close();
  }
});

it.each(["commit", "rollback"] as const)(
  "refreshes a cold connection again after a guarded write's savepoint is closed by %s",
  (firstEnd) => {
    const root = mkdtempSync(join(tmpdir(), "ak-managed-writer-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const early = openManagedLedger(root, true)!;
    try {
      early.exec("BEGIN DEFERRED; SAVEPOINT first_attempt");
      const serial = "serial-session-queue:session:workspace:native";
      new ClaudeHostStateStore(root, "boot").update(serial, () => {});
      const select = "SELECT record FROM claude_host_states WHERE session_id=?";
      const update = "UPDATE claude_host_states SET record='{}' WHERE session_id=?";
      const guards = early.prepare(
        "SELECT count(*) AS count FROM temp.sqlite_schema WHERE tbl_name='claude_host_states'",
      );
      expect(guards.get()?.count).toBe(0);
      const original = early.prepare(select).get(serial);
      expect(original?.record).toBeTypeOf("string");
      expect(() => early.prepare(update).run(serial)).toThrow("managed-record-permit-required");
      expect(guards.get()?.count).toBe(3);
      if (firstEnd === "rollback") {
        early.exec("ROLLBACK TO first_attempt; RELEASE first_attempt");
        expect(guards.get()?.count).toBe(0);
      } else {
        early.exec("RELEASE first_attempt; COMMIT; BEGIN DEFERRED");
        expect(guards.get()?.count).toBe(3);
      }
      expect(() => early.prepare(update).run(serial)).toThrow("managed-record-permit-required");
      expect(guards.get()?.count).toBe(3);
      early.exec("COMMIT");
      expect(early.prepare(select).get(serial)).toEqual(original);
    } finally {
      early.close();
    }
  },
);

import type { DatabaseSync } from "node:sqlite";
import { beginSqliteWrite } from "../sqlite-lock-timing";
import { installManagedWriteEpoch } from "./managed-write-epoch";
import { assertManagedLedgerVersionSupported } from "./managed-ledger-schema";

export function beginManagedLedgerWrite(database: DatabaseSync): void {
  guardLedgerWrites(database);
  beginSqliteWrite(database, "managed-ledger");
}

export function guardLedgerWrites(database: DatabaseSync): void {
  assertManagedLedgerVersionSupported(database);
  installManagedWriteEpoch(database, () => registerManagedRecordGuard(database));
}

type ManagedRecordTable = "orchestration_leads" | "claude_host_states";
type ConsumeTicket = (
  ticket: object,
  database: DatabaseSync,
  id: string,
  before: string | null,
  after: string | null,
) => boolean;

type Pending = {
  table: ManagedRecordTable;
  id: string;
  before: string | null;
  after: string | null;
  ticket: object;
};

type WriteGuard = { tables: Set<ManagedRecordTable>; pending?: Pending };

const guardedTables = ["orchestration_leads", "claude_host_states"] as const;
const rowWrites = {
  orchestration_leads: {
    insert: "INSERT INTO orchestration_leads(session_id,record) VALUES(?,?)",
    update: "UPDATE orchestration_leads SET record=? WHERE session_id=? AND record=?",
    delete: "DELETE FROM orchestration_leads WHERE session_id=? AND record=?",
  },
  claude_host_states: {
    insert: "INSERT INTO claude_host_states(session_id,record) VALUES(?,?)",
    update: "UPDATE claude_host_states SET record=? WHERE session_id=? AND record=?",
    delete: "DELETE FROM claude_host_states WHERE session_id=? AND record=?",
  },
} satisfies Record<ManagedRecordTable, Record<"insert" | "update" | "delete", string>>;
const guards = new WeakMap<DatabaseSync, WriteGuard>();
const owners = new Map<ManagedRecordTable, ConsumeTicket>();

/** Each domain registers exactly one local owner and receives a writer for its table. */
export function registerManagedCommitter(table: ManagedRecordTable, consume: ConsumeTicket) {
  if (owners.has(table)) throw new Error("managed-record-committer-already-registered");
  owners.set(table, consume);
  return (
    database: DatabaseSync,
    id: string,
    before: string | null,
    after: string | null,
    ticket: object,
  ): void => commitManagedRecord(database, table, id, before, after, ticket);
}

/** Connection-local guards keep the on-disk schema readable by older versions. */
export function registerManagedRecordGuard(database: DatabaseSync): boolean {
  let guard = guards.get(database);
  if (!guard) {
    const installed: WriteGuard = { tables: new Set() };
    database.function("consume_managed_record_write", (table, oldId, newId, before, after) => {
      const pending = installed.pending;
      const id = oldId ?? newId;
      if (oldId !== null && newId !== null && oldId !== newId) return 0;
      if (
        !database.isTransaction ||
        !pending ||
        pending.table !== table ||
        pending.id !== id ||
        pending.before !== before ||
        pending.after !== after
      )
        return 0;
      if (
        !owners.get(pending.table)?.(
          pending.ticket,
          database,
          pending.id,
          pending.before,
          pending.after,
        )
      )
        return 0;
      installed.pending = undefined;
      return 1;
    });
    database.function("managed_record_write_pending", (table, oldId, newId, before, after) => {
      const pending = installed.pending;
      const id = oldId ?? newId;
      return pending?.table === table &&
        pending.id === id &&
        pending.before === (before ?? null) &&
        pending.after === (after ?? null)
        ? 1
        : 0;
    });
    guards.set(database, (guard = installed));
  }
  const exists = database.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?");
  for (const table of guardedTables) {
    if (guard.tables.has(table) || !exists.get(table)) continue;
    for (const [operation, oldId, newId, before, after] of [
      ["INSERT", "NULL", "NEW.session_id", "NULL", "NEW.record"],
      ["UPDATE", "OLD.session_id", "NEW.session_id", "OLD.record", "NEW.record"],
      ["DELETE", "OLD.session_id", "NULL", "OLD.record", "NULL"],
    ]) {
      const protectedRow =
        table === "orchestration_leads"
          ? "1"
          : `(coalesce(${oldId}, '') GLOB 'serial-session-queue:*' OR coalesce(${newId}, '') GLOB 'serial-session-queue:*' OR managed_record_write_pending('${table}',${oldId},${newId},${before},${after})=1)`;
      database.exec(`
        CREATE TEMP TRIGGER IF NOT EXISTS managed_${table}_${operation}
        BEFORE ${operation} ON main.${table}
        WHEN ${protectedRow}
        BEGIN
          SELECT CASE WHEN consume_managed_record_write('${table}',${oldId},${newId},${before},${after}) != 1
            THEN RAISE(ABORT,'managed-record-permit-required') END;
        END
      `);
    }
    // Temporary DDL rolls back together with the main write. Promote it to the
    // connection's fast path only after observing it outside a transaction.
    if (!database.isTransaction) guard.tables.add(table);
  }
  return guard.tables.size === guardedTables.length;
}

/** Consume at the actual SQLite row transition, with one exact image on either side. */
function commitManagedRecord(
  database: DatabaseSync,
  table: ManagedRecordTable,
  id: string,
  before: string | null,
  after: string | null,
  ticket: object,
): void {
  if (!database.isTransaction || before === after)
    throw new Error("managed-record-permit-required");
  registerManagedRecordGuard(database);
  const guard = guards.get(database)!;
  if (guard.pending) throw new Error("managed-record-permit-required");
  guard.pending = { table, id, before, after, ticket };
  try {
    const sql = rowWrites[table];
    const result =
      after === null
        ? database.prepare(sql.delete).run(id, before)
        : before === null
          ? database.prepare(sql.insert).run(id, after)
          : database.prepare(sql.update).run(after, id, before);
    if (result.changes !== 1 || guard.pending) throw new Error("control-outcome-unconfirmed");
  } finally {
    guard.pending = undefined;
  }
}

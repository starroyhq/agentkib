import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { otherManagedNativeOwner } from "../managed/managed-ledger-reader";
import { managedRecordSchema } from "../managed/managed-record-schema";

const table = "managed_affiliation_epoch_v1";
const randomEpoch = "lower(hex(randomblob(16)))";
const epochPattern = /^[a-f0-9]{32}$/u;

const jsonValue = (row: string, field: string) =>
  `CASE WHEN json_valid(${row}.record) THEN json_extract(${row}.record, '$.${field}') END`;
const jsonType = (row: string, field: string) =>
  `CASE WHEN json_valid(${row}.record) THEN json_type(${row}.record, '$.${field}') END`;
const native = (row: string) => `lower(${jsonValue(row, "native_id")})`;
// Match otherManagedNativeOwner: a released adoption no longer owns its old CLI thread.
const nativeOwner = (row: string) =>
  `CASE WHEN ${jsonValue(row, "released")} IS NOT 1
    OR ${jsonValue(row, "adopted")} IS NOT 1 THEN ${native(row)} END`;
const archive = (row: string) => `coalesce(${jsonType(row, "archived")}, 'false')`;
const rows = (ids: string) => `INSERT INTO ${table}(kind, subject_id, epoch)
  SELECT 'session', id, ${randomEpoch} FROM (${ids}) WHERE id IS NOT NULL
  ON CONFLICT(kind, subject_id) DO UPDATE SET epoch=excluded.epoch;`;
const peers = (identity: string) =>
  `SELECT peer.id FROM managed_sessions AS peer WHERE ${nativeOwner("peer")} = ${identity}`;
const affected = (row: "OLD" | "NEW") => `SELECT ${row}.id AS id UNION ${peers(nativeOwner(row))}`;
const ownerMoved = `OLD.id IS NOT NEW.id OR ${nativeOwner("OLD")} IS NOT ${nativeOwner("NEW")}`;
const identityChanged = (field: string) =>
  `${jsonValue("OLD", field)} IS NOT ${jsonValue("NEW", field)}`;
const typeChanged = (field: string) => `${jsonType("OLD", field)} IS NOT ${jsonType("NEW", field)}`;
const recordMoved = [
  "OLD.id IS NOT NEW.id",
  identityChanged("id"),
  identityChanged("workspace_id"),
  identityChanged("workspace"),
  identityChanged("home"),
  identityChanged("created_at"),
  typeChanged("released"),
  typeChanged("adopted"),
  `${native("OLD")} IS NOT ${native("NEW")}`,
  `${archive("OLD")} IS NOT ${archive("NEW")}`,
].join("\n  OR ");
const eventSuffix = { INSERT: "insert", UPDATE: "update", DELETE: "delete" } as const;
const triggerName = (event: keyof typeof eventSuffix) => `${table}_${eventSuffix[event]}`;
const trigger = (event: keyof typeof eventSuffix, operation: string, when: string) =>
  Object.freeze({
    name: triggerName(event),
    sql: `CREATE TRIGGER ${triggerName(event)}
AFTER ${event} ON managed_sessions${when}
BEGIN
  ${operation}
END`,
  });
const schema = Object.freeze([
  Object.freeze({
    name: table,
    sql: `CREATE TABLE ${table} (
  kind TEXT NOT NULL CHECK(kind IN ('ledger', 'session')),
  subject_id TEXT NOT NULL,
  epoch TEXT NOT NULL CHECK(length(epoch) = 32),
  PRIMARY KEY(kind, subject_id)
) STRICT`,
  }),
  trigger("INSERT", rows(affected("NEW")), ""),
  // Deletion leaves a tombstone. Another row may stop competing with older, still-active owners.
  trigger("DELETE", rows(affected("OLD")), ""),
  trigger(
    "UPDATE",
    rows(`SELECT OLD.id AS id UNION SELECT NEW.id
    UNION ${peers(nativeOwner("OLD"))} AND (${ownerMoved})
    UNION ${peers(nativeOwner("NEW"))} AND (${ownerMoved})`),
    `\nWHEN ${recordMoved}`,
  ),
]);
const schemaSql = new Map(schema.map(({ name, sql }) => [name, sql]));
const schemaNames = JSON.stringify([...schemaSql.keys()]);

function installedSchema(database: DatabaseSync) {
  return database
    .prepare("SELECT name, sql FROM sqlite_schema WHERE name IN (SELECT value FROM json_each(?))")
    .all(schemaNames);
}

function matchesSchema(installed: ReturnType<typeof installedSchema>) {
  return (
    installed.length === schemaSql.size &&
    installed.every(({ name, sql }) => typeof name === "string" && schemaSql.get(name) === sql)
  );
}

function readEpoch(database: DatabaseSync, kind: "ledger" | "session", subjectId: string) {
  return database
    .prepare(`SELECT epoch FROM ${table} WHERE kind=? AND subject_id=?`)
    .get(kind, subjectId)?.epoch;
}

function epoch(value: unknown): value is string {
  return typeof value === "string" && epochPattern.test(value);
}

/** Install only from a trusted writable startup, once, under its ledger writer transaction. */
// Compatibility: Establish the managed affiliation baseline on trusted startup.
/* write-port: managed-affiliation-install */
export function installManagedAffiliationEpochs(database: DatabaseSync): void {
  if (!database.isTransaction) throw new Error("managed-affiliation-write-required");
  const installed = installedSchema(database);
  if (installed.length === 0) {
    for (const statement of schema) database.exec(statement.sql);
    database.exec(`INSERT INTO ${table} VALUES ('ledger', '', ${randomEpoch});
      INSERT INTO ${table} SELECT 'session', id, ${randomEpoch} FROM managed_sessions;`);
  } else if (!matchesSchema(installed) || !epoch(readEpoch(database, "ledger", ""))) {
    // Rebuilding a partial schema could certify writes made while invalidation was missing.
    throw new Error("managed-affiliation-schema-unverified");
  }
}

export type CodexManagedAffiliation =
  | {
      kind: "managed";
      workspaceId: string;
      workspace: string;
      nativeId: string;
      ledgerEpoch: string;
      sessionEpoch: string;
    }
  | { kind: "absent"; ledgerEpoch: string; sessionEpoch: string | null };

/** Both binding and native-owner uniqueness come from the original ledger transaction. */
export function readCodexManagedAffiliation(
  database: DatabaseSync,
  sessionId: string,
): CodexManagedAffiliation | undefined {
  if (!database.isTransaction) return;
  try {
    if (!matchesSchema(installedSchema(database))) return;
    const ledgerEpoch = readEpoch(database, "ledger", "");
    const sessionEpoch = readEpoch(database, "session", sessionId);
    if (!epoch(ledgerEpoch) || (sessionEpoch !== undefined && !epoch(sessionEpoch))) return;
    const row = database.prepare("SELECT record FROM managed_sessions WHERE id=?").get(sessionId);
    if (!row) return { kind: "absent", ledgerEpoch, sessionEpoch: sessionEpoch ?? null };
    if (typeof row.record !== "string" || !sessionEpoch) return;
    const parsed = managedRecordSchema.safeParse(JSON.parse(row.record));
    if (!parsed.success) return;
    const record = parsed.data;
    if (
      record.id !== sessionId ||
      !record.workspace_id ||
      !path.isAbsolute(record.workspace) ||
      !path.isAbsolute(record.home) ||
      !record.native_id ||
      record.archived ||
      record.released ||
      otherManagedNativeOwner(database, sessionId, record.native_id)
    )
      return;
    return {
      kind: "managed",
      workspaceId: record.workspace_id,
      workspace: record.workspace,
      nativeId: record.native_id.toLowerCase(),
      ledgerEpoch,
      sessionEpoch,
    };
  } catch {
    return;
  }
}

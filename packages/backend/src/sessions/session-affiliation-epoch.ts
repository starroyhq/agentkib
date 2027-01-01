import type { DatabaseSync } from "node:sqlite";

const table = "session_affiliation_epoch_v1";
const instance = "instance";
const epochPattern = /^[a-f0-9]{32}$/;
const randomEpoch = "lower(hex(randomblob(16)))";

function updateEpochs(kind: "session" | "workspace", subjects: string) {
  return `INSERT INTO ${table}(kind, subject_id, epoch)
  SELECT '${kind}', subject_id, ${randomEpoch} FROM (${subjects})
  WHERE subject_id IS NOT NULL AND subject_id <> ''
  ON CONFLICT(kind, subject_id) DO UPDATE SET epoch=excluded.epoch;`;
}

const eventSuffix = { INSERT: "insert", UPDATE: "update", DELETE: "delete" } as const;
const triggerName = (source: string, event: keyof typeof eventSuffix) =>
  `${table}_${source}_${eventSuffix[event]}`;
const trigger = (
  source: string,
  event: "INSERT" | "UPDATE" | "DELETE",
  write: string,
  changed: string,
) =>
  Object.freeze({
    name: triggerName(source, event),
    sql: `CREATE TRIGGER ${triggerName(source, event)} AFTER ${event} ON ${source}${changed ? `\nWHEN ${changed}` : ""}
BEGIN
  ${write}
END`,
  });

const externalAlias = (row: "OLD" | "NEW") =>
  `NULLIF(NULLIF(${row}.manifest_workspace_id, ''), ${row}.id)`;
const registrationChanged = "OLD.id IS NOT NEW.id OR OLD.canonical_path IS NOT NEW.canonical_path";
const sessionChanged =
  "OLD.id IS NOT NEW.id OR OLD.workspace_id IS NOT NEW.workspace_id OR OLD.agent IS NOT NEW.agent";

// A foreign alias can make an exact registration ambiguous without writing the target row.
const affectedRegistration = (row: "OLD" | "NEW") =>
  `SELECT ${row}.id AS subject_id WHERE 1 UNION SELECT id FROM workspaces WHERE id IN (${externalAlias(row)})`;
const affectedRegistrationUpdate = `SELECT OLD.id AS subject_id WHERE ${registrationChanged} UNION SELECT NEW.id AS subject_id WHERE ${registrationChanged} UNION SELECT id FROM workspaces WHERE id IN (${externalAlias("OLD")}, ${externalAlias("NEW")})`;

const registrationsAt = (paths: string) =>
  `SELECT id AS subject_id FROM workspaces WHERE canonical_path IN (${paths})`;

const schema = Object.freeze([
  Object.freeze({
    name: table,
    sql: `CREATE TABLE ${table} (
  kind TEXT NOT NULL CHECK (kind IN ('library', 'session', 'workspace')),
  subject_id TEXT NOT NULL CHECK (length(subject_id) > 0),
  epoch TEXT NOT NULL CHECK (length(epoch) = 32),
  PRIMARY KEY (kind, subject_id)
) STRICT`,
  }),
  trigger(
    "conversation_sessions",
    "INSERT",
    updateEpochs("session", "SELECT NEW.id AS subject_id"),
    "",
  ),
  trigger(
    "conversation_sessions",
    "DELETE",
    updateEpochs("session", "SELECT OLD.id AS subject_id"),
    "",
  ),
  trigger(
    "conversation_sessions",
    "UPDATE",
    updateEpochs("session", "SELECT OLD.id AS subject_id UNION SELECT NEW.id"),
    sessionChanged,
  ),
  trigger(
    "conversation_collection_sessions",
    "INSERT",
    updateEpochs("session", "SELECT NEW.id AS subject_id"),
    "",
  ),
  trigger(
    "conversation_collection_sessions",
    "DELETE",
    updateEpochs("session", "SELECT OLD.id AS subject_id"),
    "",
  ),
  trigger(
    "conversation_collection_sessions",
    "UPDATE",
    updateEpochs("session", "SELECT OLD.id AS subject_id UNION SELECT NEW.id"),
    sessionChanged,
  ),
  trigger("workspaces", "INSERT", updateEpochs("workspace", affectedRegistration("NEW")), ""),
  trigger("workspaces", "DELETE", updateEpochs("workspace", affectedRegistration("OLD")), ""),
  trigger(
    "workspaces",
    "UPDATE",
    updateEpochs("workspace", affectedRegistrationUpdate),
    `${registrationChanged} OR ${externalAlias("OLD")} IS NOT ${externalAlias("NEW")}`,
  ),
  trigger(
    "excluded_workspaces",
    "INSERT",
    updateEpochs("workspace", registrationsAt("NEW.canonical_path")),
    "",
  ),
  trigger(
    "excluded_workspaces",
    "DELETE",
    updateEpochs("workspace", registrationsAt("OLD.canonical_path")),
    "",
  ),
  trigger(
    "excluded_workspaces",
    "UPDATE",
    updateEpochs("workspace", registrationsAt("OLD.canonical_path, NEW.canonical_path")),
    "OLD.canonical_path IS NOT NEW.canonical_path",
  ),
]);

const schemaNames = JSON.stringify(schema.map(({ name }) => name));

function readSchema(database: DatabaseSync) {
  return database
    .prepare("SELECT name, sql FROM sqlite_schema WHERE name IN (SELECT value FROM json_each(?))")
    .all(schemaNames);
}

function validEpoch(value: unknown): value is string {
  return typeof value === "string" && epochPattern.test(value);
}

function installationEpoch(database: DatabaseSync): unknown {
  return database.prepare("SELECT value FROM schema_meta WHERE key=?").get(table)?.value;
}

/** First installation is part of the authoritative runtime's schema-15 write transaction. */
// Compatibility: Establish the catalog affiliation baseline on trusted startup.
/* write-port: catalog-affiliation-install */
export function installSessionAffiliationEpochs(database: DatabaseSync): void {
  if (!database.isTransaction)
    throw new Error("session affiliation initialization requires a transaction");
  // The marker carries the same library epoch and detects a wholly missing installation.
  // State reads and ordinary opens cannot reconstruct a damaged generation timeline.
  if (installationEpoch(database) !== undefined || readSchema(database).length) return;
  for (const statement of schema) database.exec(statement.sql);
  database.exec(`INSERT INTO ${table}(kind, subject_id, epoch)
    VALUES ('library', '${instance}', ${randomEpoch});
    INSERT INTO ${table}(kind, subject_id, epoch)
    SELECT 'session', id, ${randomEpoch} FROM (
      SELECT id FROM conversation_sessions UNION SELECT id FROM conversation_collection_sessions
    ) WHERE id <> '';
    INSERT INTO ${table}(kind, subject_id, epoch)
    SELECT 'workspace', id, ${randomEpoch} FROM workspaces WHERE id <> '';`);
  database
    .prepare(`INSERT INTO schema_meta(key, value)
      SELECT ?, epoch FROM ${table} WHERE kind='library' AND subject_id=?`)
    .run(table, instance);
  if (!readSessionAffiliationIndex(database))
    throw new Error("invalid session affiliation installation");
}

export type SessionAffiliation =
  | { kind: "indexed"; agent: string; workspaceId: string; epoch: string }
  | { kind: "absent"; epoch: string | null };

export type SessionAffiliationIndex = {
  readonly epoch: string;
  session(id: string): SessionAffiliation | undefined;
  workspace(id: string): { canonicalPath: string; epoch: string } | undefined;
};

/** Read a witness from the caller's directory snapshot or reserved writer transaction. */
export function readSessionAffiliationIndex(
  database: DatabaseSync,
): SessionAffiliationIndex | undefined {
  if (!database.isTransaction) return;
  const marker = installationEpoch(database);
  if (!validEpoch(marker)) return;
  const definitions = new Map(readSchema(database).map(({ name, sql }) => [name, sql]));
  if (!schema.every(({ name, sql }) => definitions.get(name) === sql)) return;
  const readEpoch = database.prepare(`SELECT epoch FROM ${table} WHERE kind=? AND subject_id=?`);
  if (readEpoch.get("library", instance)?.epoch !== marker) return;
  const readSessions = database.prepare(`SELECT workspace_id, agent, 0 AS collection
    FROM conversation_sessions WHERE id=?
    UNION ALL SELECT workspace_id, agent, 1 FROM conversation_collection_sessions WHERE id=?`);
  const readWorkspace = database.prepare(`SELECT canonical_path FROM workspaces AS registered
    WHERE id=? AND NOT EXISTS (
      SELECT 1 FROM workspaces AS alias
      WHERE alias.manifest_workspace_id=registered.id AND alias.id<>registered.id
    ) AND NOT EXISTS (
      SELECT 1 FROM excluded_workspaces AS excluded WHERE excluded.canonical_path=registered.canonical_path
    )`);
  return {
    epoch: marker,
    session(id) {
      if (!database.isTransaction || !id) return;
      const rows = readSessions.all(id, id);
      const [row] = rows;
      const epoch = readEpoch.get("session", id)?.epoch;
      if (rows.length > 1 || row?.collection === 1) return;
      if (!row && epoch === undefined) return { kind: "absent", epoch: null };
      if (!validEpoch(epoch)) return;
      if (!row) return { kind: "absent", epoch };
      if (
        typeof row.agent !== "string" ||
        !row.agent ||
        typeof row.workspace_id !== "string" ||
        !row.workspace_id
      )
        return;
      return { kind: "indexed", agent: row.agent, workspaceId: row.workspace_id, epoch };
    },
    workspace(id) {
      if (!database.isTransaction || !id) return;
      const path = readWorkspace.get(id)?.canonical_path;
      const epoch = readEpoch.get("workspace", id)?.epoch;
      if (typeof path === "string" && path && validEpoch(epoch))
        return { canonicalPath: path, epoch };
    },
  };
}

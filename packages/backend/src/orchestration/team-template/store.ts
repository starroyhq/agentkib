import type { DatabaseSync } from "node:sqlite";
import {
  REMOTE_ERROR_CODES as codes,
  REMOTE_PROJECT_AGENT_TEAM_TEMPLATE_CONTRACT as contract,
  type ProjectAgentTeamTemplate,
} from "@agentkib/runtime-protocol";
import { withManagedLedgerReader } from "../../managed-ledger";
import { SOFTWARE_DEVELOPMENT, SOFTWARE_DEVELOPMENT_TEMPLATE } from "./builtins";
import { readTeamInput, teamTemplateSchema } from "./schema";

const schema = {
  orchestration_team_templates: `CREATE TABLE orchestration_team_templates (
    workspace_id TEXT NOT NULL, template_id TEXT NOT NULL, definition TEXT NOT NULL,
    PRIMARY KEY(workspace_id, template_id)
  )`,
  orchestration_team_bindings: `CREATE TABLE orchestration_team_bindings (
    workspace_id TEXT PRIMARY KEY, template_id TEXT, revision INTEGER NOT NULL
  )`,
};
const tableNames = Object.keys(schema);
const maxCustomTemplates = 15;

type Binding = { templateId: string | null; revision: number };
export type TeamWorkspace = Binding & { template: ProjectAgentTeamTemplate | null };
const free: TeamWorkspace = { templateId: null, revision: 0, template: null };

function invalid(): never {
  throw new Error(codes.invalidLeadRequest);
}

function requireWorkspace(workspaceId: string) {
  if (typeof workspaceId !== "string" || !workspaceId.trim() || workspaceId.includes("\0"))
    invalid();
}

function validTemplateId(templateId: unknown): templateId is string {
  return typeof templateId === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(templateId);
}

function normalizeDDL(sql: string) {
  return sql
    .toLowerCase()
    .trim()
    .replace(/\s+/g, " ")
    .replace(/\s*([(),])\s*/g, "$1");
}

function hasTables(db: DatabaseSync) {
  const objects = db
    .prepare(
      `SELECT name,type,sql FROM main.sqlite_schema
     WHERE name COLLATE NOCASE IN (?,?)
       OR (tbl_name COLLATE NOCASE IN (?,?) AND sql IS NOT NULL)`,
    )
    .all(...tableNames, ...tableNames);
  // Compatibility: A ledger without team tables starts in free mode.
  if (!objects.length) return false;
  if (
    objects.length !== tableNames.length ||
    !Object.entries(schema).every(([name, ddl]) =>
      objects.some(
        (object) =>
          object.type === "table" &&
          object.name === name &&
          typeof object.sql === "string" &&
          normalizeDDL(object.sql) === normalizeDDL(ddl),
      ),
    )
  )
    invalid();
  return true;
}

function readSnapshot<T>(db: DatabaseSync, read: () => T): T {
  if (db.isTransaction) return read();
  db.exec("BEGIN");
  try {
    const value = read();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function decodeTemplate(row: Record<string, unknown>): ProjectAgentTeamTemplate {
  if (
    !validTemplateId(row.templateId) ||
    row.templateId === SOFTWARE_DEVELOPMENT ||
    typeof row.definition !== "string"
  )
    invalid();
  let definition: unknown;
  try {
    definition = JSON.parse(row.definition);
  } catch {
    invalid();
  }
  const template = readTeamInput(teamTemplateSchema, definition);
  if (template.templateId !== row.templateId) invalid();
  return template;
}

// Do not load arbitrarily large persisted definitions into the host.
const templateColumns = `template_id AS templateId,
  CASE WHEN length(CAST(definition AS BLOB)) <= ? THEN definition END AS definition`;

function lookupTemplate(
  db: DatabaseSync,
  workspaceId: string,
  templateId: string,
  present: boolean,
): ProjectAgentTeamTemplate | undefined {
  const row = present
    ? db
        .prepare(
          `SELECT ${templateColumns} FROM main.orchestration_team_templates
         WHERE workspace_id=? AND template_id=?`,
        )
        .get(contract.limits.maxTemplateBytes, workspaceId, templateId)
    : undefined;
  if (row) return decodeTemplate(row);
  if (templateId === SOFTWARE_DEVELOPMENT) return structuredClone(SOFTWARE_DEVELOPMENT_TEMPLATE);
}

function lookupWorkspace(db: DatabaseSync, workspaceId: string, present: boolean): TeamWorkspace {
  if (!present) return { ...free };
  const select = db.prepare(
    "SELECT template_id AS templateId, revision FROM main.orchestration_team_bindings WHERE workspace_id=?",
  );
  select.setReadBigInts(true);
  const row = select.get(workspaceId);
  if (!row) return { ...free };
  const revision = typeof row.revision === "bigint" ? Number(row.revision) : NaN;
  if (!Number.isSafeInteger(revision) || revision < 0) invalid();
  const { templateId } = row;
  if (templateId === null) return { templateId, revision, template: null };
  if (!validTemplateId(templateId)) invalid();
  const template = lookupTemplate(db, workspaceId, templateId, present);
  if (!template) invalid();
  return { templateId, revision, template };
}

export function teamTemplate(db: DatabaseSync, workspaceId: string, templateId: string) {
  requireWorkspace(workspaceId);
  if (!validTemplateId(templateId)) invalid();
  return readSnapshot(db, () => lookupTemplate(db, workspaceId, templateId, hasTables(db)));
}

export function teamWorkspace(db: DatabaseSync, workspaceId: string): TeamWorkspace {
  requireWorkspace(workspaceId);
  return readSnapshot(db, () => lookupWorkspace(db, workspaceId, hasTables(db)));
}

export function readTeamWorkspace(dataDir: string, workspaceId: string) {
  requireWorkspace(workspaceId);
  return withManagedLedgerReader(dataDir, (db) => teamWorkspace(db, workspaceId)) ?? { ...free };
}

export function readTeamCatalog(dataDir: string, workspaceId: string) {
  requireWorkspace(workspaceId);
  const builtins = [structuredClone(SOFTWARE_DEVELOPMENT_TEMPLATE)];
  return (
    withManagedLedgerReader(dataDir, (db) =>
      readSnapshot(db, () => {
        if (!hasTables(db)) return builtins;
        lookupWorkspace(db, workspaceId, true);
        const rows = db
          .prepare(
            `SELECT ${templateColumns} FROM main.orchestration_team_templates
           WHERE workspace_id=? ORDER BY template_id LIMIT ?`,
          )
          .all(contract.limits.maxTemplateBytes, workspaceId, maxCustomTemplates + 1);
        if (rows.length > maxCustomTemplates) invalid();
        return [...builtins, ...rows.map(decodeTemplate)];
      }),
    ) ?? builtins
  );
}

/** The caller owns the managed-ledger write transaction, including its rollback. */
export function ensureTeamTables(db: DatabaseSync) {
  if (!db.isTransaction) invalid();
  if (!hasTables(db)) db.exec(Object.values(schema).join(";"));
}

function requireTeamWrite(db: DatabaseSync, workspaceId: string) {
  requireWorkspace(workspaceId);
  if (!db.isTransaction || !hasTables(db)) invalid();
  lookupWorkspace(db, workspaceId, true);
}

export function putTeamTemplate(
  db: DatabaseSync,
  workspaceId: string,
  template: ProjectAgentTeamTemplate,
) {
  requireTeamWrite(db, workspaceId);
  const parsed = readTeamInput(teamTemplateSchema, template);
  if (parsed.templateId === SOFTWARE_DEVELOPMENT) invalid();
  if (!lookupTemplate(db, workspaceId, parsed.templateId, true)) {
    const count = db
      .prepare(
        "SELECT COUNT(*) AS count FROM main.orchestration_team_templates WHERE workspace_id=?",
      )
      .get(workspaceId)?.count;
    if (typeof count !== "number" || count >= maxCustomTemplates) invalid();
  }
  db.prepare(
    `INSERT INTO main.orchestration_team_templates (workspace_id, template_id, definition) VALUES (?, ?, ?)
     ON CONFLICT(workspace_id, template_id) DO UPDATE SET definition=excluded.definition`,
  ).run(workspaceId, parsed.templateId, JSON.stringify(parsed));
}

export function putTeamBinding(db: DatabaseSync, workspaceId: string, binding: Binding) {
  requireTeamWrite(db, workspaceId);
  const { templateId, revision } = binding;
  if (
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    (templateId !== null &&
      (!validTemplateId(templateId) || !lookupTemplate(db, workspaceId, templateId, true)))
  )
    invalid();
  db.prepare(
    `INSERT INTO main.orchestration_team_bindings (workspace_id, template_id, revision) VALUES (?, ?, ?)
     ON CONFLICT(workspace_id) DO UPDATE SET template_id=excluded.template_id, revision=excluded.revision`,
  ).run(workspaceId, templateId, revision);
}

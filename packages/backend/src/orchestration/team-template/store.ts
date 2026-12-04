import type { DatabaseSync } from "node:sqlite";
import {
  REMOTE_ERROR_CODES as codes,
  type ProjectAgentTeamTemplate,
} from "@agentkib/runtime-protocol";
import { withManagedLedgerReader } from "../../managed-ledger";
import { SOFTWARE_DEVELOPMENT, SOFTWARE_DEVELOPMENT_TEMPLATE } from "./builtins";
import { teamTemplateSchema } from "./schema";

const tables = `
  CREATE TABLE IF NOT EXISTS orchestration_team_templates (
    workspace_id TEXT NOT NULL, template_id TEXT NOT NULL, definition TEXT NOT NULL,
    PRIMARY KEY(workspace_id, template_id)
  );
  CREATE TABLE IF NOT EXISTS orchestration_team_bindings (
    workspace_id TEXT PRIMARY KEY, template_id TEXT, revision INTEGER NOT NULL
  );
`;

type Binding = { templateId: string | null; revision: number };
export type TeamWorkspace = Binding & { template: ProjectAgentTeamTemplate | null };
const free: Binding = { templateId: null, revision: 0 };

function hasTables(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='orchestration_team_bindings'").get();
}

function loadTemplate(row: { definition: string }): ProjectAgentTeamTemplate {
  return teamTemplateSchema.parse(JSON.parse(row.definition));
}

export function teamTemplate(db: DatabaseSync, workspaceId: string, templateId: string) {
  if (templateId === SOFTWARE_DEVELOPMENT) return SOFTWARE_DEVELOPMENT_TEMPLATE;
  const row = db
    .prepare(
      "SELECT definition FROM orchestration_team_templates WHERE workspace_id=? AND template_id=?",
    )
    .get(workspaceId, templateId) as { definition: string } | undefined;
  return row && loadTemplate(row);
}

export function teamWorkspace(db: DatabaseSync, workspaceId: string): TeamWorkspace {
  // Compatibility: A ledger without team tables starts in free mode.
  if (!hasTables(db)) return { ...free, template: null };
  const binding = db
    .prepare(
      "SELECT template_id AS templateId, revision FROM orchestration_team_bindings WHERE workspace_id=?",
    )
    .get(workspaceId) as Binding | undefined;
  if (!binding) return { ...free, template: null };
  const template =
    binding.templateId === null ? null : teamTemplate(db, workspaceId, binding.templateId);
  if (template === undefined) throw new Error(codes.invalidLeadRequest);
  return { ...binding, template };
}

export function readTeamWorkspace(dataDir: string, workspaceId: string) {
  return (
    withManagedLedgerReader(dataDir, (db) => teamWorkspace(db, workspaceId)) ?? {
      ...free,
      template: null,
    }
  );
}

export function readTeamCatalog(dataDir: string, workspaceId: string) {
  return (
    withManagedLedgerReader(dataDir, (db) => {
      if (!hasTables(db)) return [SOFTWARE_DEVELOPMENT_TEMPLATE];
      const rows = db
        .prepare(
          "SELECT definition FROM orchestration_team_templates WHERE workspace_id=? ORDER BY template_id",
        )
        .all(workspaceId) as Array<{ definition: string }>;
      return [SOFTWARE_DEVELOPMENT_TEMPLATE, ...rows.map(loadTemplate)];
    }) ?? [SOFTWARE_DEVELOPMENT_TEMPLATE]
  );
}

export function ensureTeamTables(db: DatabaseSync) {
  db.exec(tables);
}

export function putTeamTemplate(
  db: DatabaseSync,
  workspaceId: string,
  template: ProjectAgentTeamTemplate,
) {
  if (template.templateId === SOFTWARE_DEVELOPMENT) throw new Error(codes.invalidLeadRequest);
  if (!teamTemplate(db, workspaceId, template.templateId)) {
    const { count } = db
      .prepare("SELECT COUNT(*) AS count FROM orchestration_team_templates WHERE workspace_id=?")
      .get(workspaceId) as { count: number };
    if (count >= 15) throw new Error(codes.invalidLeadRequest);
  }
  db.prepare(
    `INSERT INTO orchestration_team_templates (workspace_id, template_id, definition) VALUES (?, ?, ?)
    ON CONFLICT(workspace_id, template_id) DO UPDATE SET definition=excluded.definition`,
  ).run(workspaceId, template.templateId, JSON.stringify(template));
}

export function putTeamBinding(db: DatabaseSync, workspaceId: string, binding: Binding) {
  db.prepare(
    `INSERT INTO orchestration_team_bindings (workspace_id, template_id, revision) VALUES (?, ?, ?)
    ON CONFLICT(workspace_id) DO UPDATE SET template_id=excluded.template_id, revision=excluded.revision`,
  ).run(workspaceId, binding.templateId, binding.revision);
}

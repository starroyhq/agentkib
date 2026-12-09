import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { withinIdentity } from "../files";
import { lexicalPathIdentity } from "../paths";
import { beginSqliteWrite } from "../sqlite-lock-timing";
import { compareUtf8 } from "../workspaces";

export const explicitWorkspacePrefillKey = "explicit_workspace_prefill";
const days30 = 30 * 24 * 60 * 60 * 1_000;

export interface ExplicitWorkspacePrefillOptions {
  mode: "upgrade" | "fresh";
  now: Date;
  authorizedWorkspaceIds?: readonly string[];
  restrictedWorkspaceIds?: readonly string[];
  todoWorkspaceIds?: readonly string[];
  activeWorkspaceIds?: readonly string[];
  nonWorkspacePaths?: readonly string[];
}

interface WorkspaceEvidence {
  id: string;
  canonical_path: string;
  manual: number;
  has_sessions: number;
  session_at: number | null;
  workspace_at: number | null;
  discovered_at: number | null;
}

function workspaceEvidence(database: DatabaseSync) {
  return database
    .prepare(`
    WITH sources AS (
      SELECT workspace_id,
        MAX(evidence = 'manual') AS manual,
        MAX(evidence <> 'manual' AND session_count > 0) AS has_sessions,
        MAX(CASE WHEN evidence <> 'manual' AND session_count > 0
          THEN unixepoch(last_active_at, 'subsec') * 1000 END) AS session_at
      FROM workspace_sources GROUP BY workspace_id
    ),
    sessions AS (
      SELECT workspace_id,
        MAX(unixepoch(COALESCE(updated_at, created_at), 'subsec') * 1000) AS session_at
      FROM conversation_sessions GROUP BY workspace_id
    )
    SELECT workspaces.id, canonical_path, COALESCE(sources.manual, 0) AS manual,
      COALESCE(sources.has_sessions, 0) OR sessions.workspace_id IS NOT NULL AS has_sessions,
      CASE WHEN sources.session_at >= sessions.session_at THEN sources.session_at
        ELSE COALESCE(sessions.session_at, sources.session_at) END AS session_at,
      unixepoch(last_active_at, 'subsec') * 1000 AS workspace_at,
      unixepoch(last_discovered_at, 'subsec') * 1000 AS discovered_at
    FROM workspaces
    LEFT JOIN sources ON sources.workspace_id = workspaces.id
    LEFT JOIN sessions ON sessions.workspace_id = workspaces.id
  `)
    .all() as unknown as WorkspaceEvidence[];
}

function compareDescending(left: number | null, right: number | null): number {
  if (left === right) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return right - left;
}

function selectedWorkspaces(database: DatabaseSync, options: ExplicitWorkspacePrefillOptions) {
  const excluded = new Set((options.nonWorkspacePaths ?? []).map(lexicalPathIdentity));
  for (const row of database.prepare("SELECT canonical_path FROM excluded_workspaces").all()) {
    if (typeof row.canonical_path === "string")
      excluded.add(lexicalPathIdentity(row.canonical_path));
  }
  const candidates = workspaceEvidence(database)
    .filter(({ canonical_path }) => path.isAbsolute(canonical_path))
    .map((row) => ({ ...row, identity: lexicalPathIdentity(row.canonical_path) }))
    .filter(({ identity }) => identity !== path.parse(identity).root && !excluded.has(identity));
  const now = options.now.getTime();
  if (!Number.isFinite(now)) throw new Error("Invalid workspace prefill time");
  const isRecent = ({ session_at }: WorkspaceEvidence) =>
    session_at !== null && session_at >= now - days30 && session_at <= now;

  if (options.mode === "fresh") {
    const projects = candidates
      .filter((row) => row.has_sessions && (row.session_at === null || row.session_at <= now))
      .sort((a, b) => compareDescending(a.session_at, b.session_at) || compareUtf8(a.id, b.id));
    const recent = projects.filter(isRecent);
    return recent.length ? recent.slice(0, 5) : projects.slice(0, 3);
  }

  const restrictedIds = new Set(options.restrictedWorkspaceIds);
  const keepIds = new Set([
    ...(options.authorizedWorkspaceIds ?? []),
    ...restrictedIds,
    ...(options.todoWorkspaceIds ?? []),
    ...(options.activeWorkspaceIds ?? []),
  ]);
  const restrictedRoots = candidates
    .filter(({ id }) => restrictedIds.has(id))
    .map(({ identity }) => identity);
  const matched = candidates.filter(
    (row) =>
      row.manual ||
      keepIds.has(row.id) ||
      isRecent(row) ||
      (row.has_sessions && restrictedRoots.some((root) => withinIdentity(row.identity, root))),
  );
  if (matched.length) return matched;
  return candidates
    .sort(
      (a, b) =>
        compareDescending(a.session_at ?? a.workspace_at, b.session_at ?? b.workspace_at) ||
        compareDescending(a.discovered_at, b.discovered_at) ||
        compareUtf8(a.id, b.id),
    )
    .slice(0, 3);
}

/** Install the approved single completion marker with its manual source rows. */
export function prefillExplicitWorkspaces(
  database: DatabaseSync,
  options: ExplicitWorkspacePrefillOptions,
): boolean {
  const nested = database.isTransaction;
  if (nested) database.exec("SAVEPOINT explicit_workspace_prefill");
  else beginSqliteWrite(database, "shared-store");
  try {
    const complete =
      database.prepare("SELECT value FROM schema_meta WHERE key=?").get(explicitWorkspacePrefillKey)
        ?.value === "complete";
    if (!complete) {
      const add = database.prepare(`
        INSERT INTO workspace_sources (workspace_id, agent, evidence)
        VALUES (?, '', 'manual') ON CONFLICT(workspace_id, agent, evidence) DO NOTHING
      `);
      for (const { id, manual } of selectedWorkspaces(database, options)) {
        if (!manual) add.run(id);
      }
      database
        .prepare(`
        INSERT INTO schema_meta (key, value) VALUES (?, 'complete')
        ON CONFLICT(key) DO UPDATE SET value=excluded.value
      `)
        .run(explicitWorkspacePrefillKey);
    }
    database.exec(nested ? "RELEASE explicit_workspace_prefill" : "COMMIT");
    return !complete;
  } catch (error) {
    if (database.isTransaction) {
      database.exec(
        nested
          ? "ROLLBACK TO explicit_workspace_prefill; RELEASE explicit_workspace_prefill"
          : "ROLLBACK",
      );
    }
    throw error;
  }
}

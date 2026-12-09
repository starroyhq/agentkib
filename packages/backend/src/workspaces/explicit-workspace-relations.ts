import type { DatabaseSync } from "node:sqlite";
import { withManagedLedgerReader } from "../managed-ledger";
import type { BackendStore } from "../store";

function tablePresent(database: DatabaseSync, table: string): boolean {
  return !!database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
}

/** Read only workspace and session identifiers. Landed role records are authoritative. */
export function workspaceRelations(dataDir: string, store: BackendStore, includeTodos = true) {
  const pinned = new Map<string, string>();
  const todoIds: string[] = [];
  let unresolved = false;
  withManagedLedgerReader(dataDir, (database) => {
    if (includeTodos && tablePresent(database, "user_todos"))
      for (const { workspace_id } of database
        .prepare("SELECT DISTINCT workspace_id FROM user_todos")
        .all())
        if (typeof workspace_id === "string") todoIds.push(workspace_id);
    if (!tablePresent(database, "orchestration_leads")) return;
    const rows = database
      .prepare(`
      SELECT session_id, NULL AS workspace_id FROM orchestration_leads
      UNION ALL
      SELECT json_extract(lane.value, '$.sessionId'), json_extract(lane.value, '$.workspaceId')
      FROM orchestration_leads JOIN json_each(record, '$.lanes') AS lane
    `)
      .all();
    for (const { session_id, workspace_id } of rows) {
      if (typeof session_id !== "string") {
        unresolved = true;
        continue;
      }
      // A lead does not store its workspace alongside the role. Resolve the
      // current indexed or managed registration without using its team scope.
      const resolved =
        typeof workspace_id === "string"
          ? workspace_id
          : (store.sql.one("SELECT workspace_id FROM conversation_sessions WHERE id=?", session_id)
              ?.workspace_id ??
            (tablePresent(database, "managed_sessions")
              ? database
                  .prepare(
                    "SELECT json_extract(record,'$.workspace_id') AS workspace_id FROM managed_sessions WHERE id=?",
                  )
                  .get(session_id)?.workspace_id
              : undefined));
      if (typeof resolved === "string") pinned.set(session_id, resolved);
      else unresolved = true;
    }
  });
  return { pinned, todoIds, unresolved };
}

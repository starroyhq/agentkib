import path from "node:path";
import { retainManagedLedgerReaders } from "../managed-ledger";
import { nativeContext } from "../native-context";
import { observeRoleChanges } from "../orchestration/role-changes";
import { lexicalPathIdentity, pathIdentity } from "../paths";
import type { BackendStore } from "../store";
import { workspaceRelations } from "./explicit-workspace-relations";

export function retainManualWorkspaceProjection(
  dataDir: string,
  store: BackendStore,
  {
    environment,
    changed,
    workspaceOfLead,
  }: {
    environment: NodeJS.ProcessEnv;
    changed: () => void;
    workspaceOfLead: (sessionId: string) => string | null | undefined;
  },
) {
  const release = retainManagedLedgerReaders(dataDir);

  function project(action: () => void): void {
    try {
      if (store.workspaces.explicitCatalog()) action();
    } catch {
      console.warn("AgentKib could not project committed workspace use into the sidebar");
    }
  }

  function insert(workspaceIds: Iterable<string>, expectedPath?: string): void {
    const candidates: { id: string; registeredPath: string }[] = [];
    for (const id of new Set(workspaceIds)) {
      const registeredPath = store.workspaces.scopeRegistration(id);
      if (!registeredPath) throw new Error("Unresolved workspace use");
      if (expectedPath && lexicalPathIdentity(expectedPath) !== lexicalPathIdentity(registeredPath))
        throw new Error("Workspace binding changed");
      if (
        !store.sql.one(
          "SELECT 1 FROM workspace_sources WHERE workspace_id=? AND evidence='manual'",
          id,
        )
      )
        candidates.push({ id, registeredPath });
    }
    if (!candidates.length) return;
    const context = nativeContext(environment);
    const blocked = new Set(
      [
        ...context.agent_homes,
        context.agentkib_home,
        context.user_home,
        ...store.sql.rows("SELECT home FROM agent_installations").map(({ home }) => home),
      ]
        .filter((entry): entry is string => typeof entry === "string")
        .map(pathIdentity),
    );
    const eligible = candidates.filter(({ registeredPath }) => {
      const location = lexicalPathIdentity(registeredPath);
      return (
        path.isAbsolute(location) &&
        location !== path.parse(location).root &&
        !blocked.has(location)
      );
    });
    if (!eligible.length) return;
    const inserted = store.sql.transaction(() => {
      let didInsert = false;
      for (const { id, registeredPath } of eligible) {
        const count = store.sql.run(
          `INSERT INTO workspace_sources(workspace_id,agent,evidence)
           SELECT id,'','manual' FROM workspaces WHERE id=? AND canonical_path=?
           ON CONFLICT(workspace_id,agent,evidence) DO NOTHING`,
          id,
          registeredPath,
        );
        if (count) didInsert = true;
      }
      return didInsert;
    });
    if (inserted) changed();
  }

  const stop = observeRoleChanges(dataDir, (id) =>
    project(() => {
      // Role notifications run after the ledger commit, and removals no longer resolve here.
      const { pinned } = workspaceRelations(dataDir, store, false, workspaceOfLead);
      const workspace = pinned.get(id);
      if (workspace) insert([workspace]);
    }),
  );
  return {
    close() {
      stop();
      release();
    },
    reconcile() {
      project(() => {
        const { pinned, unresolved } = workspaceRelations(dataDir, store, false, workspaceOfLead);
        if (unresolved) throw new Error("Unresolved workspace use");
        insert(pinned.values());
      });
    },
    terminalPair(workspaceId: string, registeredPath: string) {
      project(() => insert([workspaceId], registeredPath));
    },
  };
}

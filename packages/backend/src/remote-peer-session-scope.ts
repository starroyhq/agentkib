import { pairedManagedCatalogContains } from "./agents/codex/managed-session-catalog";
import type { SessionReaders } from "./session-readers";
import type { BackendStore } from "./store";

const indexedMembership = new Map([["codex", pairedManagedCatalogContains]]);

/** Check one indexed session without building a catalog or refreshing other workspaces. */
export function peerSessionScope(
  store: BackendStore,
  readers: SessionReaders,
  dataDir: string,
  sessionId: string,
) {
  const scope = store.sessions.registeredCatalogScope(sessionId);
  if (!scope) return;
  const contains = indexedMembership.get(scope.agent);
  try {
    if (!contains || contains(store, readers, dataDir, sessionId, scope.workspaceId)) return scope;
  } catch {
    // An unreadable ownership source cannot prove that an indexed alias is safe.
  }
}

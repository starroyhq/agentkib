import type { SessionScopeBinding } from "@agentkib/runtime-protocol";
import { readManagedRecord } from "../managed-ledger";
import { indexedSessionScopeEnabled } from "../preferences";
import type { ScopeVersions } from "../scope-versions";
import { sessionIdentity } from "../session-store";
import type { BackendStore } from "../store";

type ManagedBinding = { nativeId: unknown; independent: boolean };
const sameNativeId: Record<string, ((observed: unknown, changed: string) => boolean) | undefined> =
  {
    // A missing native source cannot disambiguate a new Codex alias.
    codex: (observed, changed) =>
      typeof observed !== "string" || observed.toLowerCase() === changed.toLowerCase(),
  };

/** Keep a sticky witness for this binding without treating every global change as a move. */
export function watchScopeTarget(
  versions: ScopeVersions,
  store: BackendStore,
  dataDir: string,
  registration: () => string | undefined,
  session: SessionScopeBinding | undefined,
  indexedNativeId: string | undefined,
  claudeBinding: (id: string) => ManagedBinding | null | undefined,
) {
  const registered = registration();
  const id = session?.canonical;
  if (!id || !session) return versions.watch(() => !!registered && registration() === registered);
  const { agent } = session;
  const providers: Record<string, (() => ManagedBinding | null | undefined) | undefined> = {
    codex: () => {
      const row = readManagedRecord(dataDir, id, "catalog");
      return (
        row && {
          nativeId: row.native_id,
          independent: !row.released || !row.adopted,
        }
      );
    },
    "claude-code": () => claudeBinding(id),
  };
  const managed = providers[agent]?.();
  const nativeId = managed?.nativeId ?? indexedNativeId;
  const indexed = () => {
    const row = store.sessions.get(id);
    const sameManagedOwner =
      managed?.independent &&
      (!row || (row.agent === agent && row.workspace_id === session.workspaceId));
    return JSON.stringify([
      sameManagedOwner ? undefined : row?.agent,
      sameManagedOwner ? undefined : row?.workspace_id,
      store.sessions.codexClassificationStale(id),
    ]);
  };
  const indexedAtAdmission = indexed();
  const indexEnabled = indexedSessionScopeEnabled(dataDir);
  const salt = store.sessions.sql.one(
    "SELECT value FROM schema_meta WHERE key='conversation_salt'",
  )?.value;
  return versions.watch((change) => {
    if (typeof change === "object") {
      if (change.agent !== agent) return true;
      return (
        !change.sessions.includes(id) &&
        !change.nativeIds.some(
          (native) =>
            ((!managed || typeof nativeId === "string") &&
              (sameNativeId[agent]?.(nativeId, native) ?? nativeId === native)) ||
            (typeof salt === "string" && sessionIdentity(salt, change.agent, native) === id),
        )
      );
    }
    if (change === "index-policy") return indexedSessionScopeEnabled(dataDir) === indexEnabled;
    if (change === "index") return indexed() === indexedAtAdmission;
    return !!registered && registration() === registered && indexed() === indexedAtAdmission;
  });
}

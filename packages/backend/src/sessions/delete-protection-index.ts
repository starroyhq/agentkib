import {
  prepareRoleReadChanges,
  roleReadDependencies,
} from "../orchestration/role-read-observation";
import type { SessionStore } from "../session-store";
import { managedDeleteProtectionNativeKey } from "./managed-delete-protection-change";

export type DeleteProtectionIndexWrite = {
  indexed?: readonly { id: string; native_ref: string }[];
  scope?: { workspace?: string; agent?: string };
  ids?: readonly string[];
};

function fact(store: SessionStore, id: string) {
  const value = store.queueReadFacts(id);
  if (!value) return value;
  const { nativeRef: _hint, ...identity } = value;
  // The native ID is derived from the opaque ID. LRU eviction of its hint is immaterial.
  return JSON.stringify(identity);
}

export function beginDeleteProtectionIndexWrite(
  store: SessionStore,
  dataDir: string | undefined,
  { indexed = [], scope, ids = [] }: DeleteProtectionIndexWrite,
) {
  if (!dataDir) return;
  const dependencies = roleReadDependencies(dataDir);
  if (!dependencies) return;
  const watched = new Set(dependencies.identities);
  const nativeById = new Map(indexed.map(({ id, native_ref }) => [id, native_ref]));
  const touched = new Set(dependencies.unbound ? [...ids, ...nativeById.keys()] : []);
  for (const id of watched) if (!id.startsWith("codex-managed-native:")) touched.add(id);
  // A newly indexed spelling can introduce a reverse claimant whose opaque ID
  // did not exist at READ. Normalize before comparing the native dependency.
  for (const [id, native] of nativeById)
    if (watched.has(managedDeleteProtectionNativeKey(native))) touched.add(id);

  if (dependencies.unbound && scope) {
    const workspace = scope.workspace ?? null;
    const agent = scope.agent ?? null;
    for (const { id } of store.sql.rows(
      `SELECT id FROM conversation_sessions
         WHERE (? IS NULL OR workspace_id=?) AND (? IS NULL OR agent=?)
       UNION SELECT id FROM conversation_collection_sessions
         WHERE (? IS NULL OR workspace_id=?) AND (? IS NULL OR agent=?)`,
      workspace,
      workspace,
      agent,
      agent,
      workspace,
      workspace,
      agent,
      agent,
    )) {
      if (typeof id === "string") touched.add(id);
    }
  }
  const before = [...touched].map((id) => ({ id, value: fact(store, id) }));
  return () => {
    // Sample inside the SQL transaction, outside the delivery lock.
    const changed = new Set<string>();
    for (const { id, value } of before) {
      if (value === fact(store, id)) continue;
      changed.add(id);
      const native = nativeById.get(id) ?? store.nativeRefHint(id);
      if (native) changed.add(managedDeleteProtectionNativeKey(native));
    }
    return changed.size ? prepareRoleReadChanges(dataDir, [...changed]) : undefined;
  };
}

import type { DatabaseSync } from "node:sqlite";
import { indexedSessionScopeEnabled } from "../../preferences";
import type { SessionReaders } from "../../session-readers";
import { sessionIdentity } from "../../session-store";
import { observeCapabilityDeleteTarget } from "../../sessions/capability-delete-protection";
import { beginDeleteProtectionNativeRead } from "../../sessions/delete-protection-native";
import { managedDeleteProtectionNativeKey } from "../../sessions/managed-delete-protection-change";
import type { ReadDeliveryHistory } from "../../sessions/read-delivery-history";
import type { BackendStore } from "../../store";
import {
  hasManagedCatalogWorkspace,
  managedCatalogProjection,
  managedRecordSchema,
} from "./managed-session-catalog";
import type { ManagedRecord } from "./managed-records";

type CodexDeleteOwner = { dataDir: string; store: BackendStore; sessions: SessionReaders };
type CodexDeleteTarget = {
  id: string;
  workspaceId: string;
  native?: string | null;
  persisted: boolean;
};

export function observeCodexDeleteTarget(
  owner: CodexDeleteOwner,
  { id, workspace_id: workspaceId, native_id: native }: ManagedRecord,
  persisted: boolean,
): void {
  const target = { id, workspaceId, native, persisted };
  observeCapabilityDeleteTarget(
    { id, workspaceId, dependency: native ? managedDeleteProtectionNativeKey(native) : undefined },
    (db, ids, capture) => findDirectoryIdentities(owner, db, target, ids, capture),
  );
}

const active = "(record ->> '$.released' IS NOT 1 OR record ->> '$.adopted' IS NOT 1)";

function hasTable(db: DatabaseSync | null, name: string) {
  return db?.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
}

function managedClaims(db: DatabaseSync | null, ids: Set<string>, native?: string | null) {
  if (!db || !hasTable(db, "managed_sessions")) return [];
  return db
    .prepare(
      `SELECT id, record FROM managed_sessions WHERE ${active} AND (
         id IN (SELECT value FROM json_each(?)) OR lower(record ->> '$.native_id') = ?) LIMIT 64`,
    )
    .all(JSON.stringify([...ids]), native?.toLowerCase() ?? null)
    .map(({ id, record }) => {
      const parsed = managedRecordSchema.parse(JSON.parse(String(record)));
      if (parsed.id !== id) throw new Error("invalid-managed-record");
      return parsed;
    });
}

function findDirectoryIdentities(
  owner: CodexDeleteOwner,
  db: DatabaseSync | null,
  target: CodexDeleteTarget,
  ids: Set<string>,
  captureAliasHistory: (proof: ReadDeliveryHistory) => void,
) {
  const store = owner.store;
  const indexed = store.sessions.queueReadFacts(target.id);
  if (indexed === undefined || (target.native && !UUID.test(target.native))) return false;
  const salt = store.sql.one("SELECT value FROM schema_meta WHERE key='conversation_salt'")?.value;
  const native = target.native;
  if (native && typeof salt === "string") {
    for (const spelling of [native, native.toLowerCase(), native.toUpperCase()])
      ids.add(sessionIdentity(salt, "codex", spelling));
  }
  const candidates = managedClaims(db, ids, native);
  for (const row of candidates) ids.add(row.id);
  const normalized = native?.toLowerCase();
  const possible = candidates.filter(
    (row) => row.id === target.id || (!!normalized && row.native_id?.toLowerCase() === normalized),
  );

  let aliasesComplete = true;
  let verifiedAliases: ReadonlySet<string> = new Set();
  if (possible.length === 1 && normalized) {
    // Query just the matching provider identities; the catalog helper verifies the
    // native rollout header and same registered workspace before accepting an alias.
    const selected = beginDeleteProtectionNativeRead(owner.sessions.codexHome());
    const projected = managedCatalogProjection(
      store,
      owner.sessions,
      { records: possible, complete: true },
      undefined,
      {
        nativeRef(ref) {
          if (typeof salt === "string") ids.add(sessionIdentity(salt, "codex", ref));
        },
        transcript: selected.observe,
        directory: selected.directory,
      },
    );
    verifiedAliases = projected.aliases.get(possible[0].id) ?? verifiedAliases;
    for (const id of verifiedAliases) ids.add(id);
    aliasesComplete = projected.complete && possible.every((record) => !!record.native_id);
    if (aliasesComplete) captureAliasHistory(selected.proof());
  }

  // An indexed canonical row or another managed canonical row can collide with
  // any spelling, including a spelling missing from the current directory.
  const reverse = managedClaims(db, ids, native);
  for (const row of reverse) ids.add(row.id);
  const targetOwner = possible[0];
  if (reverse.length >= 64 || possible.length > 1 || reverse.length !== possible.length)
    return false;
  if (
    targetOwner &&
    (targetOwner.workspace_id !== target.workspaceId ||
      !hasManagedCatalogWorkspace(store, targetOwner) ||
      ((targetOwner.native_id ?? null) !== (native ?? null) &&
        (target.persisted || targetOwner.native_id?.toLowerCase() !== normalized)))
  )
    return false;
  if (target.persisted && targetOwner?.id !== target.id) return false;
  if (!target.persisted) {
    if (
      typeof salt !== "string" ||
      !native ||
      sessionIdentity(salt, "codex", native) !== target.id ||
      !validIndexedTarget(indexed, target.workspaceId) ||
      !indexedSessionScopeEnabled(owner.dataDir)
    )
      return false;
    if (targetOwner && !verifiedAliases.has(target.id)) return false;
  }

  for (const id of ids) {
    if (id === targetOwner?.id && id !== target.id) continue;
    const row = store.sessions.queueReadFacts(id);
    if (row === undefined) return false;
    if (!row) continue;
    if (!validIndexedTarget(row, target.workspaceId)) return false;
    if (
      targetOwner &&
      !verifiedAliases.has(id) &&
      !(
        id === target.id &&
        native &&
        typeof salt === "string" &&
        sessionIdentity(salt, "codex", native) === id
      )
    )
      return false;
  }
  return aliasesComplete;
}

function validIndexedTarget(
  row: ReturnType<BackendStore["sessions"]["queueReadFacts"]>,
  workspaceId: string,
) {
  return (
    row?.agent === "codex" &&
    row.workspaceId === workspaceId &&
    row.visible &&
    !row.sidechain &&
    row.origin !== "auxiliary"
  );
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

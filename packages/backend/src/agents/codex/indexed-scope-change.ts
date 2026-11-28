import { sessionCollection } from "@agentkib/runtime-protocol";
import path from "node:path";
import { within } from "../../files";
import { MANAGED_CATALOG_RECORD_LIMIT, withManagedLedgerReader } from "../../managed-ledger";
import { canonicalize, pathIdentity } from "../../paths";
import type { NativeSession } from "../../session-store";
import type { BackendStore } from "../../store";
import { hasManagedCatalogWorkspace } from "./managed-session-catalog";

export type IndexedCodexCandidate = Pick<NativeSession, "native_ref" | "cwd" | "origin"> & {
  id: string;
};
type Owner = {
  id: string;
  native_id: string | null;
  workspace_id: string;
  workspace: string;
  cwd: string | null;
};
type WorkspaceRegistry = Pick<BackendStore, "sql" | "workspacePath">;

// Read only the attribution fields from matching ledger records. Existing
// transcript and identity validation stay in the real scope readers.
const activeOwners = `SELECT id, json_extract(record,'$.native_id') AS native_id,
  json_extract(record,'$.workspace_id') AS workspace_id, json_extract(record,'$.workspace') AS workspace,
  json_extract(record,'$.cwd') AS cwd FROM managed_sessions
  WHERE json_valid(record) AND (json_extract(record,'$.released') IS NOT 1
    OR json_extract(record,'$.adopted') IS NOT 1)`;

/** A first index row can invalidate a previously usable managed ID or projected alias. */
export function newlyIndexedCodexChangesScope(
  dataDir: string,
  store: WorkspaceRegistry,
  workspace: string,
  candidates: readonly IndexedCodexCandidate[],
): boolean {
  if (!candidates.length) return false;
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  const collection = sessionCollection(workspace);
  const registered = (owner: Owner) =>
    !!store.sql.one("SELECT 1 FROM workspaces WHERE id=?", owner.workspace_id) &&
    hasManagedCatalogWorkspace(store, owner);
  try {
    return (
      withManagedLedgerReader(dataDir, (database) => {
        const boundary =
          database
            .prepare("SELECT rowid FROM managed_sessions ORDER BY rowid DESC LIMIT 1 OFFSET ?")
            .get(MANAGED_CATALOG_RECORD_LIMIT - 1)?.rowid ?? null;
        const exact = database
          .prepare(
            `${activeOwners} AND id IN (SELECT value FROM json_each(?)) AND (? IS NULL OR rowid>=?)`,
          )
          .all(JSON.stringify([...byId.keys()]), boundary, boundary) as Owner[];
        for (const owner of exact) {
          const candidate = byId.get(owner.id)!;
          if (
            (owner.native_id !== candidate.native_ref ||
              (!collection && owner.workspace_id !== workspace)) &&
            registered(owner)
          )
            return true;
        }

        // Collection rows agree with an existing alias. A truncated ledger
        // cannot prove any aliases in the first place.
        if (
          collection ||
          (boundary !== null &&
            database.prepare("SELECT 1 FROM managed_sessions WHERE rowid<? LIMIT 1").get(boundary))
        )
          return false;
        const aliasCandidates = candidates.filter(
          (candidate) =>
            candidate.origin !== "auxiliary" &&
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
              candidate.native_ref,
            ),
        );
        if (!aliasCandidates.length) return false;
        const references = [
          ...new Set(aliasCandidates.map(({ native_ref }) => native_ref.toLowerCase())),
        ];
        const matches = database
          .prepare(
            `${activeOwners} AND lower(json_extract(record,'$.native_id')) IN (SELECT value FROM json_each(?))`,
          )
          .all(JSON.stringify(references)) as Owner[];
        const byNative = new Map<string, Owner | null>();
        for (const owner of matches) {
          const native = owner.native_id!.toLowerCase();
          byNative.set(native, byNative.has(native) ? null : owner);
        }
        return aliasCandidates.some((candidate) => {
          const owner = byNative.get(candidate.native_ref.toLowerCase());
          if (
            !owner ||
            owner.id === candidate.id ||
            owner.workspace_id === workspace ||
            !registered(owner)
          )
            return false;
          try {
            const cwd = candidate.cwd || store.workspacePath(workspace);
            return (
              path.isAbsolute(cwd) &&
              within(canonicalize(cwd), canonicalize(owner.workspace)) &&
              (!owner.cwd ||
                pathIdentity(canonicalize(cwd)) === pathIdentity(canonicalize(owner.cwd)))
            );
          } catch {
            return false;
          }
        });
      }) ?? false
    );
  } catch {
    // The index commit is authoritative for this write. A ledger read failure
    // cannot undo it or prove that a previously visible binding survived.
    return true;
  }
}

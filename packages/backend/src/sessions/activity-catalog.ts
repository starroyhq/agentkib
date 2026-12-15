import { within } from "../files";
import { withManagedLedgerReader } from "../managed-ledger";
import { canonicalize, lexicalPathIdentity } from "../paths";
import type { BackendStore } from "../store";
import { timestamp as catalogTimestamp } from "../timestamps";
import {
  bindingActivityOwners,
  codexActivityOwner,
  codexActivityReleases,
} from "./activity-identities";
import {
  loadManagedActivity,
  reportActivityFailure,
  validActivityTime,
  type ManagedActivityOwner,
} from "./activity-storage";
import {
  managedBindingHostId,
  readManagedBindingsFrom,
  type ManagedBinding,
} from "./managed-bindings";

type CatalogRow = { id: string; workspace_id: string };
type ScopeIdentity = Record<string, unknown> & { id: string; workspace_id: string };
export type CodexCatalogActivity = {
  record: ScopeIdentity;
  recency: string | null | undefined;
};

export function isSessionSummary(value: unknown): value is CatalogRow {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof value.id === "string" &&
    "workspace_id" in value &&
    typeof value.workspace_id === "string"
  );
}

export function codexCatalogActivityOwners(
  records: readonly (ScopeIdentity & { released: boolean; native_id?: string | null })[],
  native: ReadonlyMap<string, { updated_at: string | null }>,
  aliases?: ReadonlyMap<string, ReadonlySet<string>>,
): ReadonlyMap<string, CodexCatalogActivity> {
  const counts = new Map<string, number>();
  for (const { native_id } of records)
    if (native_id) {
      const key = native_id.toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  const owners = new Map<string, CodexCatalogActivity>();
  for (const record of records) {
    if (record.released || (record.native_id && counts.get(record.native_id.toLowerCase()) !== 1))
      continue;
    const observation = { record, recency: native.get(record.id)?.updated_at };
    if (!aliases) owners.set(record.id, observation);
    else for (const id of aliases.get(record.id) ?? []) owners.set(id, observation);
  }
  return owners;
}

function sameBinding(store: BackendStore, row: CatalogRow, binding: ManagedBinding) {
  if (
    binding.sessionId !== row.id ||
    binding.workspaceId !== row.workspace_id ||
    binding.storageScope !== "shared-slot" ||
    binding.ownershipMode !== "agentkib-managed"
  )
    return false;
  const registered = store.workspaces.scopeRegistration(binding.workspaceId);
  if (!registered || store.sessions.id("antigravity", binding.nativeId) !== row.id) return false;
  try {
    const workspace = canonicalize(registered);
    const cwd = canonicalize(binding.verifiedCwd);
    return (
      lexicalPathIdentity(cwd) === lexicalPathIdentity(binding.verifiedCwd) &&
      (binding.workspaceRoot === null ||
        lexicalPathIdentity(workspace) === lexicalPathIdentity(binding.workspaceRoot)) &&
      within(cwd, workspace)
    );
  } catch {
    return false;
  }
}

function currentCodex(record: ScopeIdentity, value: unknown) {
  if (typeof value !== "string") return false;
  try {
    const current: unknown = JSON.parse(value);
    if (!isSessionSummary(current) || !("released" in current) || current.released !== false)
      return false;
    const fields = current as unknown as ScopeIdentity;
    return ["id", "workspace_id", "workspace", "cwd", "home", "created_at", "native_id"].every(
      (key) => (fields[key] ?? null) === (record[key] ?? null),
    );
  } catch {
    return false;
  }
}

function newest(now: number, at: number | undefined, ...values: unknown[]) {
  // Storage has validated the committed value against its own evidence.
  // Only raw creation and native-source candidates are bounded by this wall clock.
  for (const value of values) {
    const timestamp = typeof value === "string" ? Date.parse(value) : value;
    if (validActivityTime(timestamp, now) && (at === undefined || timestamp > at)) at = timestamp;
  }
  return at === undefined ? undefined : (catalogTimestamp(new Date(at).toISOString()) ?? undefined);
}

/** Overlay only verified current catalog rows. The original index and its age stay intact. */
export function projectManagedCatalogActivity<T extends CatalogRow>(
  dataDir: string,
  store: BackendStore,
  rows: T[],
  codex: ReadonlyMap<string, CodexCatalogActivity>,
): T[] {
  if (!rows.length) return rows;
  const bound = rows.filter(
    (row) =>
      "agent" in row &&
      typeof row.agent === "string" &&
      Object.hasOwn(bindingActivityOwners, row.agent),
  );
  if (!bound.length && !codex.size) return rows;
  try {
    const salt = store.sessions.sql.one(
      "SELECT value FROM schema_meta WHERE key='conversation_salt'",
    )?.value;
    if (typeof salt !== "string") return rows;
    return (
      withManagedLedgerReader(
        dataDir,
        (database) => {
          database.exec("BEGIN");
          try {
            const bindings = readManagedBindingsFrom(
              database,
              {
                hostId: managedBindingHostId(salt),
                provider: "antigravity",
              },
              bound.map(({ id }) => id),
            );
            const codexRecords = new Map(
              [...codex.values()].map(({ record }) => [record.id, record]),
            );
            const codexIds = [...codexRecords.keys()];
            const current = new Map<string, unknown>();
            if (codexIds.length)
              for (const { id, record } of database
                .prepare(`SELECT id,record FROM managed_sessions
            WHERE id IN (SELECT value FROM json_each(?))`)
                .iterate(JSON.stringify(codexIds)))
                current.set(String(id), record);
            const releases = codexActivityReleases(database, [...codexRecords.values()]);
            const candidates: {
              index: number;
              owner: ManagedActivityOwner;
              baseline: unknown[];
            }[] = [];
            rows.forEach((row, index) => {
              const binding = bindings.get(row.id);
              if (
                binding?.status === "active" &&
                "agent" in row &&
                row.agent === binding.binding.provider
              ) {
                const owner = bindingActivityOwners[binding.binding.provider]?.(binding.binding);
                if (owner && sameBinding(store, row, binding.binding))
                  candidates.push({ index, owner, baseline: [binding.binding.createdAt] });
              } else if ("agent" in row) {
                const entry = codex.get(row.id);
                if (
                  !entry ||
                  row.workspace_id !== entry.record.workspace_id ||
                  !currentCodex(entry.record, current.get(entry.record.id))
                )
                  return;
                const released = releases.get(entry.record.id);
                const owner = codexActivityOwner(entry.record, released);
                if (owner && row.agent === owner.provider)
                  candidates.push({
                    index,
                    owner,
                    baseline: [entry.record.created_at, released ? undefined : entry.recency],
                  });
              }
            });
            if (!candidates.length) return rows;
            let times: (number | undefined)[] = [];
            try {
              times = loadManagedActivity(
                database,
                dataDir,
                salt,
                candidates.map(({ owner }) => owner),
              );
            } catch {
              reportActivityFailure("read");
            }
            const projected = rows.slice();
            const now = Date.now();
            candidates.forEach(({ index, baseline }, offset) => {
              const updated = newest(now, times[offset], ...baseline);
              if (updated) projected[index] = { ...rows[index]!, updated_at: updated };
            });
            return projected;
          } finally {
            database.exec("ROLLBACK");
          }
        },
        "no-wait",
      ) ?? rows
    );
  } catch {
    reportActivityFailure("read");
    return rows;
  }
}

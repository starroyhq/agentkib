import { createHmac } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  beginManagedLedgerWrite,
  openManagedLedger,
  resolvePreparedManagedCommand,
  withManagedLedgerReader,
} from "../managed-ledger";
import {
  managedBindingColumns as columns,
  managedBindingIdentitySchema as identitySchema,
  managedBindingRowSchema as rowSchema,
  managedBindingSlotRows,
  validBindingOwnership,
  type ManagedBinding,
  type ManagedBindingIdentity,
  type ManagedBindingStorageScope,
} from "./managed-binding-record";
import { managedSlotIdSchema as slotIdSchema } from "./managed-slot-id";
import { bindingActivityOwners } from "./activity-identities";
import { registrationColumnsWritable, registrationKeysSupported } from "./registration-constraints";
import {
  hasManagedActivity,
  optionalActivityWrite,
  readActivitySalt,
  removeManagedActivity,
} from "./activity-storage";
import {
  sharedSlotLeaseMatches,
  sharedSlotReserved,
  withSharedSlotReader,
  type SharedSlotLeaseHandle,
} from "./shared-slot-leases";

export type { ManagedBinding, ManagedBindingIdentity } from "./managed-binding-record";

const timeSchema = z.number().int().nonnegative();
type BindingScope = Pick<ManagedBindingIdentity, "sessionId" | "hostId" | "provider">;

const bindingInsertColumns = [
  "session_id",
  "provider",
  "native_id",
  "slot_id",
  "verified_cwd",
  "workspace_id",
  "workspace_root",
  "host_id",
  "storage_scope",
  "ownership_mode",
  "created_at",
  "retired_at",
  "origin_request_id",
];
const insertBinding = `INSERT INTO managed_bindings (${bindingInsertColumns.join(", ")})
    VALUES ($sessionId,$provider,$nativeId,$slotId,$verifiedCwd,$workspaceId,$workspaceRoot,$hostId,
      $storageScope,$ownershipMode,$createdAt,NULL,$originRequestId)`;
const findNativeBinding = `SELECT 1 FROM managed_bindings
      WHERE host_id=? AND provider=? AND storage_scope=? AND coalesce(slot_id, '')=?
        AND native_id=? AND retired_at IS NULL LIMIT 1`;

const schema = `
  CREATE TABLE IF NOT EXISTS managed_bindings (
    session_id TEXT NOT NULL PRIMARY KEY,
    provider TEXT NOT NULL,
    native_id TEXT NOT NULL,
    slot_id TEXT,
    verified_cwd TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    workspace_root TEXT,
    host_id TEXT NOT NULL,
    storage_scope TEXT NOT NULL,
    ownership_mode TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    retired_at INTEGER,
    origin_request_id TEXT,
    CHECK ((storage_scope = 'provider-default') = (slot_id IS NULL)),
    CHECK (slot_id IS NULL OR length(slot_id) > 0)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS managed_bindings_active_native
    ON managed_bindings(host_id, provider, storage_scope, coalesce(slot_id, ''), native_id)
    WHERE retired_at IS NULL;
  CREATE INDEX IF NOT EXISTS managed_bindings_slot
    ON managed_bindings(storage_scope, slot_id) WHERE slot_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS managed_bindings_active_workspace
    ON managed_bindings(host_id, provider, workspace_id, session_id) WHERE retired_at IS NULL;
`;

/** This identifies a conversation-salt epoch, including across runtime restarts. */
export function managedBindingHostId(conversationSalt: string): string {
  return createHmac("sha256", conversationSalt)
    .update("agentkib:managed-bindings:epoch")
    .digest("hex");
}

function tableExists(database: DatabaseSync) {
  const row = database
    .prepare("SELECT type FROM sqlite_master WHERE name='managed_bindings'")
    .get();
  if (row && row.type !== "table") throw new Error("invalid-managed-bindings");
  return row !== undefined;
}

function withWrite<T>(database: DatabaseSync, run: () => T): T {
  beginManagedLedgerWrite(database);
  try {
    const result = run();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    if (database.isTransaction) database.exec("ROLLBACK");
    throw error;
  }
}

function schemaReady(database: DatabaseSync) {
  return (
    tableExists(database) &&
    database
      .prepare(`SELECT count(*) AS count FROM sqlite_master WHERE type='index'
        AND tbl_name='managed_bindings' AND name IN ('managed_bindings_active_native',
          'managed_bindings_slot','managed_bindings_active_workspace')`)
      .get()?.count === 3
  );
}

function hasOriginRequestId(database: DatabaseSync) {
  return !!database
    .prepare("SELECT 1 FROM pragma_table_info('managed_bindings') WHERE name='origin_request_id'")
    .get();
}

export function managedBindingOriginColumn(database: DatabaseSync) {
  // Compatibility: Existing binding tables stay readable without migrating on a read.
  return hasOriginRequestId(database) ? "origin_request_id" : "NULL";
}

function readColumns(database: DatabaseSync) {
  return `${columns}, ${managedBindingOriginColumn(database)} AS originRequestId`;
}

/** Verify that the caller can still register a binding after its schema preparation. */
export function verifyManagedBindingRegistrationSchema(database: DatabaseSync): void {
  if (!schemaReady(database)) throw new Error("invalid-managed-bindings-schema");
  database.prepare(`SELECT ${columns}, origin_request_id FROM managed_bindings LIMIT 0`);
  database.prepare(insertBinding);
  database.prepare(findNativeBinding);
  if (
    !uniqueBindingKey(database) ||
    !registrationKeysSupported(database, "managed_bindings", 2) ||
    !registrationColumnsWritable(database, "managed_bindings", bindingInsertColumns, [
      "slot_id",
      "retired_at",
    ])
  )
    throw new Error("invalid-managed-bindings-schema");
}

function uniqueBindingKey(database: DatabaseSync) {
  const primary = database
    .prepare("SELECT name FROM pragma_table_info('managed_bindings') WHERE pk>0")
    .all();
  const native = database
    .prepare(`SELECT name FROM pragma_index_list('managed_bindings')
    WHERE name='managed_bindings_active_native' AND "unique"=1 AND partial=1`)
    .get();
  if (primary.length !== 1 || primary[0]?.name !== "session_id" || !native) return false;
  const columns = database
    .prepare(`SELECT name FROM pragma_index_xinfo('managed_bindings_active_native')
    WHERE key=1 ORDER BY seqno`)
    .all()
    .map(({ name }) => name);
  const expected = ["host_id", "provider", "storage_scope", null, "native_id"];
  if (columns.length !== expected.length || columns.some((name, i) => name !== expected[i]))
    return false;
  const sql = database
    .prepare(`SELECT sql FROM sqlite_schema
    WHERE type='index' AND name='managed_bindings_active_native'`)
    .get()?.sql;
  return (
    typeof sql === "string" &&
    /coalesce\s*\(\s*slot_id\s*,\s*''\s*\)\s*,\s*native_id\s*\)\s*WHERE\s+retired_at\s+IS\s+NULL\s*$/i.test(
      sql,
    )
  );
}

export function ensureManagedBindingSchema(database: DatabaseSync) {
  if (schemaReady(database) && hasOriginRequestId(database)) return;
  // A binding schema failure must stay out of the shared ledger's opening path.
  withWrite(database, () => {
    if (!schemaReady(database)) {
      database.exec(schema);
      if (!schemaReady(database)) throw new Error("invalid-managed-bindings-schema");
    }
    if (!hasOriginRequestId(database))
      database.exec("ALTER TABLE managed_bindings ADD COLUMN origin_request_id TEXT");
  });
}

type BindingRead =
  | { status: "missing" | "scope-mismatch" }
  | { status: "active" | "retired"; binding: ManagedBinding };

function readBinding(database: DatabaseSync, scope: BindingScope): BindingRead {
  const row = database
    .prepare(`SELECT ${readColumns(database)} FROM managed_bindings WHERE session_id=?`)
    .get(scope.sessionId);
  return row ? classifyBinding(row, scope) : { status: "missing" };
}

export function readManagedBindingFrom(database: DatabaseSync, scope: BindingScope): BindingRead {
  return tableExists(database) ? readBinding(database, scope) : { status: "missing" };
}

function classifyBinding(row: unknown, scope: Omit<BindingScope, "sessionId">): BindingRead {
  const parsed = rowSchema.safeParse(row);
  if (
    !parsed.success ||
    parsed.data.hostId !== scope.hostId ||
    parsed.data.provider !== scope.provider
  )
    return { status: "scope-mismatch" };
  return { status: parsed.data.retiredAt === null ? "active" : "retired", binding: parsed.data };
}

/** A catalog batch checks these exact keys without waiting on a busy ledger. */
export function readManagedBindings(
  dataDir: string,
  scope: Omit<BindingScope, "sessionId">,
  sessionIds: readonly string[],
): Map<string, BindingRead> {
  if (!sessionIds.length) return new Map();
  return (
    withManagedLedgerReader(
      dataDir,
      (database) => readManagedBindingsFrom(database, scope, sessionIds),
      "no-wait",
    ) ?? new Map()
  );
}

export function readManagedBindingsFrom(
  database: DatabaseSync,
  scope: Omit<BindingScope, "sessionId">,
  sessionIds: readonly string[],
): Map<string, BindingRead> {
  const found = new Map<string, BindingRead>();
  if (!sessionIds.length || !tableExists(database)) return found;
  const rows = database
    .prepare(`SELECT ${readColumns(database)} FROM managed_bindings
      WHERE session_id IN (SELECT value FROM json_each(?))`)
    .iterate(JSON.stringify(sessionIds));
  for (const row of rows) {
    if (typeof row.sessionId !== "string") continue;
    found.set(row.sessionId, classifyBinding(row, scope));
  }
  return found;
}

export function readManagedBinding(dataDir: string, scope: BindingScope): BindingRead {
  return (
    withManagedLedgerReader(
      dataDir,
      (database) => readManagedBindingFrom(database, scope),
      "no-wait",
    ) ?? { status: "missing" }
  );
}

function sameIdentity(stored: ManagedBinding, incoming: ManagedBindingIdentity) {
  return (
    stored.nativeId === incoming.nativeId &&
    stored.storageScope === incoming.storageScope &&
    stored.slotId === incoming.slotId &&
    stored.verifiedCwd === incoming.verifiedCwd &&
    stored.workspaceId === incoming.workspaceId &&
    stored.workspaceRoot === incoming.workspaceRoot &&
    stored.ownershipMode === incoming.ownershipMode
  );
}

type Registration =
  | { status: "conflict" | "scope-mismatch" }
  | { status: "created" | "existing" | "retired"; binding: ManagedBinding };

export function registerManagedBinding(
  dataDir: string,
  input: ManagedBindingIdentity,
  now = Date.now(),
): Registration {
  const identity = identitySchema.parse(input);
  if (identity.storageScope === "shared-slot") return { status: "scope-mismatch" };
  return registerBinding(dataDir, identity, now);
}

/** The shared process owner holds the auth lock; the ledger independently checks its epoch. */
export function registerSharedManagedBinding(
  dataDir: string,
  input: ManagedBindingIdentity,
  lease: SharedSlotLeaseHandle,
  now = Date.now(),
  verify?: (database: DatabaseSync) => void,
): Registration {
  const identity = identitySchema.parse(input);
  if (
    identity.storageScope !== "shared-slot" ||
    !validBindingOwnership(identity) ||
    identity.slotId !== lease.slotId ||
    identity.hostId !== lease.bindingHostId
  )
    return { status: "scope-mismatch" };
  return registerBinding(dataDir, identity, now, lease, verify);
}

function registerBinding(
  dataDir: string,
  identity: ManagedBindingIdentity,
  now: number,
  lease?: SharedSlotLeaseHandle,
  verify?: (database: DatabaseSync) => void,
): Registration {
  const createdAt = timeSchema.parse(now);
  const database = openManagedLedger(dataDir, true);
  if (!database) throw new Error("session-unavailable");
  try {
    ensureManagedBindingSchema(database);
    return withWrite(database, () => {
      if (lease && !sharedSlotLeaseMatches(database, lease)) return { status: "scope-mismatch" };
      verify?.(database);
      return registerBindingFrom(database, identity, createdAt);
    });
  } finally {
    database.close();
  }
}

/** Register only a new private origin inside its caller's create settlement. */
export function registerManagedCreateBinding(
  database: DatabaseSync,
  input: ManagedBindingIdentity,
): ManagedBinding {
  const identity = identitySchema.parse(input);
  if (
    !database.isTransaction ||
    identity.storageScope !== "provider-default" ||
    identity.ownershipMode !== "agentkib-managed" ||
    !identity.originRequestId
  )
    throw new Error("create-binding-unverified");
  const registration = registerBindingFrom(database, identity, Date.now());
  if (registration.status !== "created") throw new Error("create-binding-conflict");
  return registration.binding;
}

function registerBindingFrom(
  database: DatabaseSync,
  identity: ManagedBindingIdentity,
  createdAt: number,
): Registration {
  const existing = readBinding(database, identity);
  if (existing.status === "scope-mismatch") return { status: "scope-mismatch" };
  if ("binding" in existing) {
    if (!sameIdentity(existing.binding, identity)) return { status: "conflict" };
    return {
      status: existing.status === "retired" ? "retired" : "existing",
      binding: existing.binding,
    };
  }

  const { slotId, storageScope, provider, hostId, nativeId } = identity;
  if (
    (slotId !== null &&
      ((storageScope !== "shared-slot" && sharedSlotReserved(database, slotId)) ||
        slotConflicts(database, identity, slotId))) ||
    database.prepare(findNativeBinding).get(hostId, provider, storageScope, slotId ?? "", nativeId)
  )
    return { status: "conflict" };

  const binding = { ...identity, originRequestId: identity.originRequestId ?? null, createdAt };
  const { changes } = database.prepare(insertBinding).run(binding);
  if (changes !== 1) return { status: "conflict" };
  return { status: "created", binding: { ...binding, retiredAt: null } };
}

/** A physical slot is never shared across scopes, providers, or duplicate native IDs. */
function slotConflicts(
  database: DatabaseSync,
  identity: Pick<ManagedBindingIdentity, "storageScope" | "provider" | "nativeId">,
  slotId: string,
) {
  for (const row of managedBindingSlotRows(database, slotId)) {
    const parsed = rowSchema.safeParse(row);
    if (
      identity.storageScope !== "shared-slot" ||
      !parsed.success ||
      parsed.data.storageScope !== "shared-slot" ||
      parsed.data.provider !== identity.provider ||
      parsed.data.nativeId === identity.nativeId
    )
      return true;
  }
  return false;
}

/** A disposable session has no registration step. Check the lease and the same ID fence
 * as registration in a single read snapshot, including tombstones from earlier salts. */
export function canConfigureUnboundSharedSession(
  dataDir: string,
  lease: SharedSlotLeaseHandle,
  provider: ManagedBindingIdentity["provider"],
  nativeId: string,
): boolean {
  try {
    return (
      withSharedSlotReader(
        dataDir,
        (database) =>
          sharedSlotLeaseMatches(database, lease) &&
          (!tableExists(database) ||
            !slotConflicts(
              database,
              { storageScope: "shared-slot", provider, nativeId },
              lease.slotId,
            )),
      ) === true
    );
  } catch {
    return false;
  }
}

/** Count every owner, including unknown future rows. Cleanup must protect unverifiable slots. */
export function readManagedSlotOwners(
  dataDir: string,
  storageScope: ManagedBindingStorageScope,
  slotId: string,
) {
  const slot = slotIdSchema.parse(slotId);
  const counts = { status: "available" as const, active: 0, retired: 0, unverified: 0 };
  return (
    withManagedLedgerReader(dataDir, (database) => {
      if (!tableExists(database)) return null;
      const rows = database
        .prepare(`SELECT ${columns} FROM managed_bindings
      WHERE storage_scope=? AND slot_id=?`)
        .iterate(storageScope, slot);
      for (const row of rows) {
        const parsed = rowSchema.safeParse(row);
        if (!parsed.success) counts.unverified++;
        else if (parsed.data.retiredAt === null) counts.active++;
        else counts.retired++;
      }
      return counts;
    }) ?? { status: "unavailable" as const }
  );
}

/** Callers supply a currently visible, authorized workspace and verify cwd before projecting. */
export function listManagedBindings(
  dataDir: string,
  scope: Pick<ManagedBindingIdentity, "hostId" | "provider"> & {
    workspaceId?: string;
    activeOnly?: true;
    afterSessionId?: string;
    limit: number;
  },
) {
  const limit = z.number().int().min(1).max(200).parse(scope.limit);
  const empty = { bindings: [] as ManagedBinding[], nextSessionId: null };
  return (
    withManagedLedgerReader(
      dataDir,
      (database) => {
        if (!tableExists(database)) return empty;
        const rows = database
          .prepare(`SELECT ${readColumns(database)} FROM managed_bindings
        WHERE host_id=? AND provider=? AND session_id>?
          ${scope.workspaceId ? "AND workspace_id=?" : ""}
          ${scope.activeOnly ? "AND retired_at IS NULL" : ""}
        ORDER BY session_id LIMIT ?`)
          .all(
            scope.hostId,
            scope.provider,
            scope.afterSessionId ?? "",
            ...(scope.workspaceId ? [scope.workspaceId] : []),
            limit + 1,
          );
        const bindings = rows.slice(0, limit).flatMap((row) => {
          const parsed = rowSchema.safeParse(row);
          return parsed.success ? [parsed.data] : [];
        });
        // Page across unknown future rows even if this page yields no usable bindings.
        const nextSessionId = rows.length > limit ? String(rows[limit - 1]?.sessionId) : null;
        return { bindings, nextSessionId };
      },
      "no-wait",
    ) ?? empty
  );
}

export function listActiveManagedBindings(
  dataDir: string,
  scope: Parameters<typeof listManagedBindings>[1] & { workspaceId: string },
) {
  return listManagedBindings(dataDir, { ...scope, activeOnly: true });
}

/** Commit point for explicit deletion, after the caller stops the runner and holds its lock. */
export function retireManagedBinding(
  dataDir: string,
  expected: ManagedBindingIdentity,
  now = Date.now(),
  receipt?: Parameters<typeof resolvePreparedManagedCommand>[2],
): BindingRead {
  const identity = identitySchema.parse(expected);
  const retiredAt = timeSchema.parse(now);
  // An installation without a binding table has nothing to retire or migrate.
  if (!withManagedLedgerReader(dataDir, tableExists)) return { status: "missing" };
  const database = openManagedLedger(dataDir);
  if (!database) return { status: "missing" };
  try {
    return withWrite(database, () => {
      const existing = readBinding(database, identity);
      if (!("binding" in existing)) return existing;
      if (!sameIdentity(existing.binding, identity)) return { status: "scope-mismatch" };
      if (existing.status === "retired") return receipt ? { status: "scope-mismatch" } : existing;
      const at = Math.max(retiredAt, existing.binding.createdAt);
      database
        .prepare("UPDATE managed_bindings SET retired_at=? WHERE session_id=?")
        .run(at, identity.sessionId);
      const activityOwner = bindingActivityOwners[existing.binding.provider]?.(existing.binding);
      if (activityOwner && hasManagedActivity(database))
        optionalActivityWrite(database, () => {
          const salt = readActivitySalt(dataDir);
          if (salt && managedBindingHostId(salt) === existing.binding.hostId)
            removeManagedActivity(database, dataDir, salt, activityOwner);
          return false;
        });
      if (receipt) resolvePreparedManagedCommand(database, identity.sessionId, receipt);
      return { status: "retired", binding: { ...existing.binding, retiredAt: at } };
    });
  } finally {
    database.close();
  }
}

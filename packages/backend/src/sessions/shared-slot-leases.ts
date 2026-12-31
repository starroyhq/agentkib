import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  beginManagedLedgerWrite,
  openManagedLedger,
  withManagedLedgerReader,
} from "../managed-ledger";
import { sharedSlotIdSchema } from "./managed-slot-id";
import { managedBindingSlotRows, managedBindingRowSchema } from "./managed-binding-record";
import { canonicalize, isDirectory } from "../paths";

const timeSchema = z.number().int().nonnegative();
const processSchema = z
  .strictObject({
    pid: z.number().int().min(2).max(0x7fff_ffff),
    pgid: z.number().int().min(2).max(0x7fff_ffff),
    startTime: z.string().min(1).max(128),
  })
  .refine(({ pid, pgid }) => pid === pgid);
const authBaseSchema = z
  .string()
  .refine(
    (value) =>
      path.isAbsolute(value) &&
      path.normalize(value) === value &&
      path.resolve(value) === value &&
      !value.includes("\0"),
  );
const reservationSchema = z.object({
  authBase: authBaseSchema,
  slotId: sharedSlotIdSchema,
  hostInstanceId: z.string().min(1).max(256),
  bindingHostId: z.string().min(1).max(256),
});
const leaseEpochSchema = z.number().int().positive();
const handleSchema = reservationSchema.extend({ leaseEpoch: leaseEpochSchema });
const ownerSchema = reservationSchema.pick({ authBase: true, slotId: true });
const rowSchema = handleSchema.extend({
  state: z.enum(["intent", "active", "retired"]),
  pid: processSchema.shape.pid.nullable(),
  pgid: processSchema.shape.pgid.nullable(),
  startTime: processSchema.shape.startTime.nullable(),
  recordedAt: timeSchema,
});
type Reservation = z.infer<typeof reservationSchema>;
export type SharedSlotLeaseHandle = z.infer<typeof handleSchema>;
type ProcessIdentity = z.infer<typeof processSchema>;

export function sameSharedProcessIdentity(
  left: ProcessIdentity | null,
  right: ProcessIdentity | null,
) {
  return (
    left === right ||
    (!!left &&
      !!right &&
      left.pid === right.pid &&
      left.pgid === right.pgid &&
      left.startTime === right.startTime)
  );
}
type SharedSlotLease =
  | (SharedSlotLeaseHandle & { state: "intent"; process: null; recordedAt: number })
  | (SharedSlotLeaseHandle & { state: "active"; process: ProcessIdentity; recordedAt: number })
  | (SharedSlotLeaseHandle & {
      state: "retired";
      process: ProcessIdentity | null;
      recordedAt: number;
    });
type ReservationResult =
  | { status: "reserved"; lease: SharedSlotLeaseHandle }
  | { status: "busy" | "conflict" };

const leaseTable = "managed_shared_slot_leases";
const slotTable = "managed_shared_slots";
const schema = `
  CREATE TABLE IF NOT EXISTS managed_shared_slots (
    slot_id TEXT PRIMARY KEY NOT NULL,
    auth_base TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS managed_shared_slots_auth ON managed_shared_slots(auth_base);
  CREATE TABLE IF NOT EXISTS managed_shared_slot_leases (
    auth_base TEXT PRIMARY KEY NOT NULL,
    slot_id TEXT NOT NULL UNIQUE,
    lease_epoch INTEGER NOT NULL CHECK (lease_epoch > 0),
    host_instance_id TEXT NOT NULL,
    binding_host_id TEXT NOT NULL,
    pid INTEGER,
    pgid INTEGER,
    start_time TEXT,
    state TEXT NOT NULL CHECK (state IN ('intent','active','retired')),
    recorded_at INTEGER NOT NULL CHECK (recorded_at >= 0),
    CHECK ((pid IS NULL AND pgid IS NULL AND start_time IS NULL)
        OR (pid IS NOT NULL AND pgid IS NOT NULL AND start_time IS NOT NULL)),
    CHECK (state != 'active' OR pid IS NOT NULL),
    CHECK (state != 'intent' OR pid IS NULL)
  );
`;
const fields = `auth_base AS authBase, slot_id AS slotId, lease_epoch AS leaseEpoch,
  host_instance_id AS hostInstanceId, binding_host_id AS bindingHostId,
  pid, pgid, start_time AS startTime, state, recorded_at AS recordedAt`;
const byHandle = `auth_base=$authBase AND slot_id=$slotId AND lease_epoch=$leaseEpoch
  AND host_instance_id=$hostInstanceId AND binding_host_id=$bindingHostId`;

function hasTable(database: DatabaseSync, name: string) {
  const entry = database.prepare("SELECT type FROM sqlite_schema WHERE name=?").get(name);
  if (entry && entry.type !== "table") throw new Error("invalid-shared-slot-lease");
  return !!entry;
}

function schemaPresent(database: DatabaseSync) {
  const leases = hasTable(database, leaseTable);
  const slots = hasTable(database, slotTable);
  if (leases !== slots) throw new Error("invalid-shared-slot-lease");
  return leases;
}

function invalidEvidence(): never {
  throw new Error("invalid-shared-slot-lease");
}

function parseLease(row: unknown): SharedSlotLease {
  const parsed = rowSchema.safeParse(row);
  if (!parsed.success) return invalidEvidence();
  const { pid, pgid, startTime, state, ...lease } = parsed.data;
  if (pid === null && pgid === null && startTime === null && state !== "active")
    return { ...lease, state, process: null };
  const child = processSchema.safeParse({ pid, pgid, startTime });
  if (!child.success || state === "intent") return invalidEvidence();
  return { ...lease, state, process: child.data };
}

// Evidence is sufficient only when both tables agree: each retained owner has a
// normalized auth root and one valid lease matching an owned slot.
// Its epoch must cover every slot ever allocated to the root. Shared bindings,
// including tombstones, must resolve to an owner even when they name an older slot.
function readLease(database: DatabaseSync, authBase: string): SharedSlotLease | null {
  const slots = new Map<string, string>();
  const leases = new Map<string, SharedSlotLease>();
  if (schemaPresent(database)) {
    const counts = new Map<string, number>();
    for (const row of database
      .prepare("SELECT slot_id AS slotId, auth_base AS authBase FROM managed_shared_slots")
      .iterate()) {
      const owner = ownerSchema.safeParse(row);
      if (!owner.success || slots.has(owner.data.slotId)) return invalidEvidence();
      const { slotId, authBase: root } = owner.data;
      slots.set(slotId, root);
      counts.set(root, (counts.get(root) ?? 0) + 1);
    }
    for (const row of database
      .prepare(`SELECT ${fields} FROM managed_shared_slot_leases`)
      .iterate()) {
      const lease = parseLease(row);
      if (
        leases.has(lease.authBase) ||
        slots.get(lease.slotId) !== lease.authBase ||
        lease.leaseEpoch < (counts.get(lease.authBase) ?? 0)
      )
        return invalidEvidence();
      leases.set(lease.authBase, lease);
    }
    for (const root of counts.keys()) {
      if (!leases.has(root)) return invalidEvidence();
    }
  }

  // Bindings do not carry an auth root. Every slot they reference must resolve to an owner
  // in the same ledger, including bindings from older salts and retired bindings.
  if (hasTable(database, "managed_bindings")) {
    for (const { slotId } of database
      .prepare(
        "SELECT DISTINCT slot_id AS slotId FROM managed_bindings WHERE storage_scope='shared-slot'",
      )
      .iterate())
      if (typeof slotId !== "string" || !slots.has(slotId)) return invalidEvidence();
  }
  return leases.get(authBase) ?? null;
}

function writeLease<T>(
  dataDir: string,
  create: boolean,
  run: (database: DatabaseSync) => T,
  busyTimeout?: number,
) {
  const database = openManagedLedger(dataDir, create, busyTimeout);
  if (!database) return null;
  try {
    beginManagedLedgerWrite(database);
    const result = run(database);
    database.exec("COMMIT");
    return result;
  } catch (error) {
    if (database.isTransaction) database.exec("ROLLBACK");
    throw error;
  } finally {
    database.close();
  }
}

function checkSlotBindings(database: DatabaseSync, slotId: string, bindingHostId: string) {
  const result = { found: false, reusable: false };
  if (!hasTable(database, "managed_bindings")) return result;
  const nativeIds = new Set<string>();
  let provider: string | undefined;
  for (const row of managedBindingSlotRows(database, slotId)) {
    result.found = true;
    const parsed = managedBindingRowSchema.safeParse(row);
    if (!parsed.success) return { found: true, reusable: false };
    const binding = parsed.data;
    if (
      binding.storageScope !== "shared-slot" ||
      (provider !== undefined && provider !== binding.provider) ||
      nativeIds.has(binding.nativeId)
    )
      return { found: true, reusable: false };
    provider = binding.provider;
    nativeIds.add(binding.nativeId);
    if (binding.hostId === bindingHostId && binding.retiredAt === null) result.reusable = true;
  }
  return result;
}

function usableSlotIds(database: DatabaseSync, authBase: string, bindingHostId: string) {
  if (!hasTable(database, "managed_bindings")) return [];
  const slots = database
    .prepare(`SELECT DISTINCT slot.slot_id AS slotId
      FROM managed_shared_slots slot
      JOIN managed_bindings binding ON binding.slot_id=slot.slot_id
      WHERE slot.auth_base=? AND binding.host_id=? AND binding.storage_scope='shared-slot'
        AND binding.retired_at IS NULL`)
    .iterate(authBase, bindingHostId);
  const ids: string[] = [];
  for (const { slotId } of slots)
    if (typeof slotId === "string" && checkSlotBindings(database, slotId, bindingHostId).reusable)
      ids.push(slotId);
  return ids;
}

export function sharedSlotReserved(database: DatabaseSync, slotId: string) {
  return (
    schemaPresent(database) &&
    !!database.prepare("SELECT 1 FROM managed_shared_slots WHERE slot_id=?").get(slotId)
  );
}

/** Validate the current owner of a historical slot in the caller's ledger snapshot. */
export function readSharedSlotOwnerFrom(database: DatabaseSync, slotId: string) {
  if (!schemaPresent(database)) return null;
  const owner = database
    .prepare(
      "SELECT slot_id AS slotId, auth_base AS authBase FROM managed_shared_slots WHERE slot_id=?",
    )
    .get(slotId);
  if (!owner) return null;
  const parsed = ownerSchema.safeParse(owner);
  if (!parsed.success) return invalidEvidence();
  return readLease(database, parsed.data.authBase);
}

function isCanonicalAuthBase(authBase: string) {
  try {
    return canonicalize(authBase) === authBase && isDirectory(authBase);
  } catch {
    return false;
  }
}

function assertCanonicalAuthBase(authBase: string) {
  if (!isCanonicalAuthBase(authBase)) throw new Error("invalid-shared-slot-auth-base");
}

export function withSharedSlotReader<T>(dataDir: string, read: (database: DatabaseSync) => T) {
  return withManagedLedgerReader(
    dataDir,
    (database) => {
      database.exec("BEGIN");
      try {
        return read(database);
      } finally {
        database.exec("ROLLBACK");
      }
    },
    "no-wait",
  );
}

/** Follow a historical slot to the root's latest lease, including after a slot change. */
export function readSharedSlotLeaseForSlot(database: DatabaseSync, slotId: string) {
  if (!schemaPresent(database)) return null;
  const owner = database
    .prepare(
      "SELECT auth_base AS authBase, slot_id AS slotId FROM managed_shared_slots WHERE slot_id=?",
    )
    .get(slotId);
  if (!owner) return null;
  return readLease(database, ownerSchema.parse(owner).authBase);
}

/** Read lease evidence. Only explicit cleanup may bypass the target root's directory check. */
export function readSharedSlotLease(
  dataDir: string,
  authBase: string,
  { allowUnsettledRoot = false }: { allowUnsettledRoot?: boolean } = {},
) {
  const root = authBaseSchema.parse(authBase);
  return withSharedSlotReader(dataDir, (database) => {
    const lease = readLease(database, root);
    if (lease && lease.state !== "retired" && !allowUnsettledRoot && !isCanonicalAuthBase(root))
      throw new Error("unsettled-shared-slot-root");
    return lease;
  });
}

/** Find the original storage even after the last attempted lease switched slots. */
export function reusableSharedSlot(dataDir: string, authBase: string, bindingHostId: string) {
  assertCanonicalAuthBase(authBase);
  const salt = reservationSchema.shape.bindingHostId.parse(bindingHostId);
  return withSharedSlotReader(dataDir, (database) => {
    if (!readLease(database, authBase)) return null;
    const ids = usableSlotIds(database, authBase, salt);
    if (ids.length > 1) return invalidEvidence();
    return ids[0] ?? null;
  });
}

/**
 * The caller holds the live auth lock. Reserve iff the ledger is consistent, the slot
 * passes binding checks, and the root has no history (epoch 1) or a retired lease
 * with a representable successor (previous epoch + 1). INTENT and ACTIVE remain held.
 * Only the latest lease is stored. A coherent rollback needs evidence outside this ledger.
 */
export function beginSharedSlotLease(
  dataDir: string,
  input: Reservation,
  now = Date.now(),
): ReservationResult {
  const reservation = reservationSchema.parse(input);
  assertCanonicalAuthBase(reservation.authBase);
  const recordedAt = timeSchema.parse(now);
  const result = writeLease(dataDir, true, (database): ReservationResult => {
    assertCanonicalAuthBase(reservation.authBase);
    const previous = readLease(database, reservation.authBase);
    if (previous && previous.state !== "retired") return { status: "busy" };
    if (!schemaPresent(database)) database.exec(schema);

    const owner = database
      .prepare("SELECT auth_base FROM managed_shared_slots WHERE slot_id=?")
      .get(reservation.slotId);
    const bindings = checkSlotBindings(database, reservation.slotId, reservation.bindingHostId);
    if (
      (owner ? owner.auth_base !== reservation.authBase || !bindings.reusable : bindings.found) ||
      usableSlotIds(database, reservation.authBase, reservation.bindingHostId).some(
        (id) => id !== reservation.slotId,
      )
    )
      return { status: "conflict" };
    const nextEpoch = leaseEpochSchema.safeParse((previous?.leaseEpoch ?? 0) + 1);
    if (!nextEpoch.success) return invalidEvidence();
    const lease = { ...reservation, leaseEpoch: nextEpoch.data };
    if (!owner)
      database
        .prepare("INSERT INTO managed_shared_slots(slot_id,auth_base) VALUES(?,?)")
        .run(lease.slotId, lease.authBase);
    database
      .prepare(`
      INSERT INTO managed_shared_slot_leases
        (auth_base,slot_id,lease_epoch,host_instance_id,binding_host_id,state,recorded_at)
      VALUES ($authBase,$slotId,$leaseEpoch,$hostInstanceId,$bindingHostId,'intent',$recordedAt)
      ON CONFLICT(auth_base) DO UPDATE SET slot_id=excluded.slot_id,lease_epoch=excluded.lease_epoch,
        host_instance_id=excluded.host_instance_id,binding_host_id=excluded.binding_host_id,
        state='intent',pid=NULL,pgid=NULL,start_time=NULL,recorded_at=excluded.recorded_at
    `)
      .run({ ...lease, recordedAt });
    return { status: "reserved", lease };
  });
  if (!result) throw new Error("session-unavailable");
  return result;
}

/** Persist verified identity before allowing any ACP write under this lease. */
export function activateSharedSlotLease(
  dataDir: string,
  handle: SharedSlotLeaseHandle,
  identity: ProcessIdentity,
  now = Date.now(),
): boolean {
  const lease = handleSchema.parse(handle);
  const process = processSchema.parse(identity);
  const recordedAt = timeSchema.parse(now);
  return (
    writeLease(dataDir, false, (database) => {
      assertCanonicalAuthBase(lease.authBase);
      if (readLease(database, lease.authBase)?.state !== "intent") return false;
      return (
        database
          .prepare(`UPDATE managed_shared_slot_leases SET state='active',
      pid=$pid,pgid=$pgid,start_time=$startTime,recorded_at=max(recorded_at,$recordedAt)
      WHERE ${byHandle} AND state='intent'`)
          .run({ ...lease, ...process, recordedAt }).changes === 1
      );
    }) === true
  );
}

/**
 * Retire under BEGIN IMMEDIATE with a conditional handle/state update. This
 * settles the ledger even if the auth directory is gone; it does not prove exit.
 */
export function retireSharedSlotLease(
  dataDir: string,
  handle: SharedSlotLeaseHandle & { state: "intent" | "active" },
  now = Date.now(),
  { busyTimeout, process }: { busyTimeout?: number; process?: ProcessIdentity | null } = {},
): boolean {
  const lease = handleSchema.parse(handle);
  const state = z.enum(["intent", "active"]).parse(handle.state);
  const recordedAt = timeSchema.parse(now);
  return (
    writeLease(
      dataDir,
      false,
      (database) => {
        const current = readLease(database, lease.authBase);
        if (
          !current ||
          current.state !== state ||
          (process !== undefined && !sameSharedProcessIdentity(current.process, process))
        )
          return false;
        return (
          database
            .prepare(`UPDATE managed_shared_slot_leases SET
        state='retired',recorded_at=max(recorded_at,$recordedAt)
      WHERE ${byHandle} AND state=$state`)
            .run({ ...lease, state, recordedAt }).changes === 1
        );
      },
      busyTimeout,
    ) === true
  );
}

/** Check in the binding write transaction, before reading or installing any binding. */
export function sharedSlotLeaseMatches(database: DatabaseSync, expected: SharedSlotLeaseHandle) {
  const lease = handleSchema.parse(expected);
  assertCanonicalAuthBase(lease.authBase);
  const current = readLease(database, lease.authBase);
  return (
    current?.state === "active" &&
    current.leaseEpoch === lease.leaseEpoch &&
    current.hostInstanceId === lease.hostInstanceId &&
    current.bindingHostId === lease.bindingHostId &&
    current.slotId === lease.slotId
  );
}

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
const reservationSchema = z.object({
  authBase: z
    .string()
    .refine(
      (value) =>
        path.isAbsolute(value) &&
        path.normalize(value) === value &&
        path.resolve(value) === value &&
        !value.includes("\0"),
    ),
  slotId: sharedSlotIdSchema,
  hostInstanceId: z.string().min(1).max(256),
  bindingHostId: z.string().min(1).max(256),
});
const handleSchema = reservationSchema.extend({ leaseEpoch: z.number().int().positive() });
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

function hasUnownedSharedBindings(database: DatabaseSync, slotsPresent: boolean) {
  if (!hasTable(database, "managed_bindings")) return false;
  // Binding rows carry no auth root. Without a slot owner they could belong to any root.
  const unowned = slotsPresent
    ? `AND NOT EXISTS (
      SELECT 1 FROM managed_shared_slots slot WHERE slot.slot_id = binding.slot_id
    )`
    : "";
  return !!database
    .prepare(`SELECT 1 FROM managed_bindings binding
      WHERE binding.storage_scope='shared-slot' ${unowned} LIMIT 1`)
    .get();
}

function readLease(database: DatabaseSync, authBase: string): SharedSlotLease | null {
  const tablesPresent = schemaPresent(database);
  const row = tablesPresent
    ? database
        .prepare(`SELECT ${fields} FROM managed_shared_slot_leases WHERE auth_base=?`)
        .get(authBase)
    : undefined;
  if (!row) {
    if (
      (tablesPresent &&
        database
          .prepare("SELECT 1 FROM managed_shared_slots WHERE auth_base=? LIMIT 1")
          .get(authBase)) ||
      hasUnownedSharedBindings(database, tablesPresent)
    )
      throw new Error("invalid-shared-slot-lease");
    return null;
  }
  const parsed = rowSchema.safeParse(row);
  if (!parsed.success) throw new Error("invalid-shared-slot-lease");
  const { pid, pgid, startTime, state, ...lease } = parsed.data;
  const owner = database
    .prepare("SELECT auth_base FROM managed_shared_slots WHERE slot_id=?")
    .get(lease.slotId);
  if (owner?.auth_base !== authBase) throw new Error("invalid-shared-slot-lease");
  if (pid === null && pgid === null && startTime === null && state !== "active")
    return { ...lease, state, process: null };
  const child = processSchema.safeParse({ pid, pgid, startTime });
  if (!child.success || state === "intent") throw new Error("invalid-shared-slot-lease");
  return { ...lease, state, process: child.data };
}

function writeLease<T>(dataDir: string, create: boolean, run: (database: DatabaseSync) => T) {
  const database = openManagedLedger(dataDir, create);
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

function assertCanonicalAuthBase(authBase: string) {
  if (canonicalize(authBase) !== authBase || !isDirectory(authBase))
    throw new Error("invalid-shared-slot-auth-base");
}

/** Read recovery evidence. The caller fails closed on any read or validation error. */
export function readSharedSlotLease(dataDir: string, authBase: string) {
  return withManagedLedgerReader(
    dataDir,
    (database) => readLease(database, reservationSchema.shape.authBase.parse(authBase)),
    "no-wait",
  );
}

/** Find the original storage even after the last attempted lease switched slots. */
export function reusableSharedSlot(dataDir: string, authBase: string, bindingHostId: string) {
  assertCanonicalAuthBase(authBase);
  const salt = reservationSchema.shape.bindingHostId.parse(bindingHostId);
  return withManagedLedgerReader(
    dataDir,
    (database) => {
      if (!readLease(database, authBase)) return null;
      const ids = usableSlotIds(database, authBase, salt);
      if (ids.length > 1) throw new Error("invalid-shared-slot-lease");
      return ids[0] ?? null;
    },
    "no-wait",
  );
}

/** The caller holds the live lock for the canonical authentication directory. */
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
    const foreign = database
      .prepare("SELECT 1 FROM managed_shared_slot_leases WHERE slot_id=? AND auth_base<>?")
      .get(reservation.slotId, reservation.authBase);
    if (foreign) return { status: "conflict" };

    const lease = handleSchema.parse({
      ...reservation,
      leaseEpoch: (previous?.leaseEpoch ?? 0) + 1,
    });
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

/** Called under the original lock after proving that this process has exited or was never spawned. */
export function retireSharedSlotLease(
  dataDir: string,
  handle: SharedSlotLeaseHandle & { state: "intent" | "active" },
  now = Date.now(),
): boolean {
  const lease = handleSchema.parse(handle);
  const state = z.enum(["intent", "active"]).parse(handle.state);
  const recordedAt = timeSchema.parse(now);
  return (
    writeLease(dataDir, false, (database) => {
      const current = readLease(database, lease.authBase);
      if (!current || current.state !== state) return false;
      return (
        database
          .prepare(`UPDATE managed_shared_slot_leases SET
        state='retired',recorded_at=max(recorded_at,$recordedAt)
      WHERE ${byHandle} AND state=$state`)
          .run({ ...lease, state, recordedAt }).changes === 1
      );
    }) === true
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

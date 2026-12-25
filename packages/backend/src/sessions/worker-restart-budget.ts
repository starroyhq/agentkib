import type { DatabaseSync } from "node:sqlite";
import { withManagedLedgerReader } from "../managed-ledger";
import type { ManagedBinding } from "./managed-binding-record";

export const WORKER_RESTART_WINDOW_MS = 60 * 60_000;
const MAX_WORKER_RESTARTS = 3;

export type WorkerRestartWindow = {
  retryAt: number | null;
  pending: { requestId: string; deviceId: string } | null;
  repairPending?: true;
};

export const AGY_REPAIR_TABLE = `
  CREATE TABLE IF NOT EXISTS managed_antigravity_repairs_v1(
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, native_id TEXT NOT NULL,
    binding_host_id TEXT NOT NULL, binding_created_at INTEGER NOT NULL,
    slot_id TEXT NOT NULL, lease_epoch INTEGER NOT NULL, host_instance_id TEXT NOT NULL,
    attempted_at INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('closing','attaching','settled'))
  );
  CREATE INDEX IF NOT EXISTS managed_antigravity_repairs_v1_session
    ON managed_antigravity_repairs_v1(session_id, attempted_at);
  CREATE UNIQUE INDEX IF NOT EXISTS managed_antigravity_repairs_v1_pending_target
    ON managed_antigravity_repairs_v1(slot_id,native_id) WHERE state<>'settled';
`;

function hasTable(database: DatabaseSync, name: string) {
  return database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

export function hasPendingAntigravityRepair(dataDir: string, sessionId: string): boolean {
  return (
    withManagedLedgerReader(
      dataDir,
      (db) =>
        hasTable(db, "managed_antigravity_repairs_v1") &&
        !!db
          .prepare(
            "SELECT 1 FROM managed_antigravity_repairs_v1 WHERE session_id=? AND state<>'settled' LIMIT 1",
          )
          .get(sessionId),
      "no-wait",
    ) === true
  );
}

/** Inspect both the current host session and the exact native target within the same ledger read. */
export function readAntigravityTargetRepair(
  database: DatabaseSync,
  { sessionId, slotId, nativeId }: Pick<ManagedBinding, "sessionId" | "slotId" | "nativeId">,
): "clear" | "pending" | "unavailable" {
  const schema = database
    .prepare("SELECT type FROM sqlite_master WHERE name='managed_antigravity_repairs_v1'")
    .get();
  if (!schema) return "clear"; // The repair table is created by the first managed repair.
  if (schema.type !== "table") return "unavailable";
  const pending = database
    .prepare(
      "SELECT 1 FROM managed_antigravity_repairs_v1 WHERE state IS NOT 'settled' " +
        "AND (session_id=? OR (slot_id=? AND native_id=? COLLATE NOCASE)) LIMIT 1",
    )
    .get(sessionId, slotId, nativeId);
  return pending ? "pending" : "clear";
}

export function antigravitySlotRepairsSettled(dataDir: string, slotId: string): boolean {
  return (
    withManagedLedgerReader(
      dataDir,
      (db) =>
        !hasTable(db, "managed_antigravity_repairs_v1") ||
        !db
          .prepare(
            "SELECT 1 FROM managed_antigravity_repairs_v1 WHERE slot_id=? AND state<>'settled' LIMIT 1",
          )
          .get(slotId),
      "no-wait",
    ) === true
  );
}

export function readWorkerRestartWindow(
  database: DatabaseSync,
  sessionId: string,
  now: number,
): WorkerRestartWindow {
  const since = now - WORKER_RESTART_WINDOW_MS;
  const restarts = hasTable(database, "orchestration_worker_restarts")
    ? (database
        .prepare(
          "SELECT request_id,device_id,attempted_at,pending FROM orchestration_worker_restarts " +
            "WHERE session_id=? AND (attempted_at>? OR pending=1) ORDER BY attempted_at",
        )
        .all(sessionId, since) as Array<{
        request_id: string;
        device_id: string;
        attempted_at: number;
        pending: number;
      }>)
    : [];
  const repairs = hasTable(database, "managed_antigravity_repairs_v1")
    ? (database
        .prepare(
          "SELECT attempted_at,state FROM managed_antigravity_repairs_v1 " +
            "WHERE session_id=? AND (attempted_at>? OR state<>'settled')",
        )
        .all(sessionId, since) as Array<{ attempted_at: number; state: string }>)
    : [];
  const pending = restarts.find((row) => row.pending === 1);
  const recent = [...restarts, ...repairs]
    .map(({ attempted_at }) => attempted_at)
    .filter((at) => at > since)
    .sort((a, b) => b - a);
  const release = recent[MAX_WORKER_RESTARTS - 1];
  return {
    retryAt: release === undefined ? null : release + WORKER_RESTART_WINDOW_MS,
    pending: pending ? { requestId: pending.request_id, deviceId: pending.device_id } : null,
    ...(repairs.some(({ state }) => state !== "settled") && { repairPending: true }),
  };
}

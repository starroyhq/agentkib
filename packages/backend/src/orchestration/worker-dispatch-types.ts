import type { DatabaseSync } from "node:sqlite";
import {
  parseRemoteErrorCode,
  REMOTE_ERROR_CODES,
  type RemoteErrorCode,
  type WorkerDispatchStatus,
} from "@agentkib/runtime-protocol";

export type DispatchOperation = "send" | "steer" | "queue-add";
export type DispatchOutcome = { status: WorkerDispatchStatus; reason?: RemoteErrorCode };
export type DispatchReceipt = {
  request_id: string;
  operation: DispatchOperation | "queue-steer";
  result: string | null;
  worker_id: string;
  lane_id: string | null;
  lead_id: string;
  device_id: string;
  work_id: string | null;
  steer_request_id: string | null;
};

export function receiptOutcome({
  result,
  operation,
}: Pick<DispatchReceipt, "result" | "operation">): DispatchOutcome | undefined {
  if (result === null)
    return { status: "unknown", reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed };
  let ack: Record<string, unknown>;
  try {
    const decoded: unknown = JSON.parse(result);
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return;
    ack = decoded as Record<string, unknown>;
  } catch {
    return;
  }
  const reason = parseRemoteErrorCode(ack.reason ?? ack.error);
  if (ack.controlOutcome === "unknown") return { status: "unknown", reason };
  if (ack.status === "cancelled") return { status: "not-dispatched", reason };
  if (ack.controlOutcome === "not-dispatched") return { status: "not-dispatched", reason };
  if (operation === "queue-steer")
    return ack.accepted === true && ack.controlOutcome === "accepted"
      ? { status: "sent" }
      : undefined;
  if (ack.accepted !== true) return;
  if (ack.status === "waiting-for-owner")
    return { status: "queued", reason: REMOTE_ERROR_CODES.codexWaitingForOwner };
  return { status: operation === "queue-add" || ack.status === "queued" ? "queued" : "sent" };
}

export const WORKER_DISPATCH_TABLE = `
  CREATE TABLE IF NOT EXISTS worker_dispatches (
    request_id TEXT PRIMARY KEY, lead_id TEXT NOT NULL, lane_id TEXT,
    worker_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL, device_id TEXT NOT NULL, operation TEXT NOT NULL,
    source TEXT NOT NULL, label TEXT NOT NULL, role TEXT, title TEXT,
    body_start INTEGER NOT NULL, body_fingerprint TEXT NOT NULL, status TEXT NOT NULL,
    reason TEXT, observed_receipt INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS worker_dispatches_lead ON worker_dispatches(lead_id);`;
export const WORKER_DISPATCH_QUEUE_ITEMS = `
  CREATE TABLE IF NOT EXISTS worker_dispatch_queue_items (
    worker_id TEXT NOT NULL, work_id TEXT NOT NULL,
    dispatch_id TEXT NOT NULL UNIQUE REFERENCES worker_dispatches(request_id) ON DELETE CASCADE,
    steer_request_id TEXT UNIQUE,
    PRIMARY KEY(worker_id, work_id)
  )`;

export function hasQueueItems(db: DatabaseSync): boolean {
  return Boolean(
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='worker_dispatch_queue_items'",
      )
      .get(),
  );
}

export function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>).some(
    (entry) => entry.name === column,
  );
}

export function ensureWorkerDispatchTable(db: DatabaseSync): boolean {
  db.exec(WORKER_DISPATCH_TABLE);
  if (hasColumn(db, "worker_dispatches", "lane_id")) return true;
  try {
    db.exec("ALTER TABLE worker_dispatches ADD COLUMN lane_id TEXT");
    return true;
  } catch {
    return false;
  }
}

import { queueReadFactsChanged } from "./sessions/queue-read-world";
import { commitReadDeliveryFacts } from "./sessions/read-delivery-write";
import {
  beginManagedLedgerWrite,
  notifyManagedCommandResolution,
  openManagedLedger,
} from "./managed-ledger";
import { readControlReceipt } from "./control-receipt";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { traceWorkerFailure, workerRefusal } from "./orchestration-tool-results";

export type WorkerRestartLease = {
  requestId: string;
  sessionId: string;
  deviceId: string;
  workspaceId: string;
  runtimeBootId: string;
  executionMode: "claude-managed" | "codex-managed" | "devin-print" | "antigravity-acp-managed";
  phase: "prepared" | "dispatched" | "resolved";
  evidence: string;
  result: string | null;
  orphanedAtBootId?: string;
};

export function unknownWorkerRestart(requestId: string) {
  return workerRefusal("worker-restart-outcome-unknown", { outcome: "unknown", requestId });
}

export function settledWorkerRestart(
  dataDir: string,
  { requestId, deviceId }: { requestId: string; deviceId: string },
  lane: { sessionId: string; workspaceId: string },
): "accepted" | "not-dispatched" | undefined {
  const receipt = readControlReceipt(dataDir, { requestId, deviceId });
  if (
    receipt.found &&
    "ack" in receipt &&
    receipt.ack != null &&
    receipt.sessionId === lane.sessionId &&
    receipt.workspaceId === lane.workspaceId &&
    (receipt.operation === "worker-restart" ||
      (receipt.operation === "stop" && receipt.executionMode === "devin-print")) &&
    (receipt.status === "accepted" || receipt.status === "not-dispatched")
  )
    return receipt.status;
}

function hasWorkerRestartTable(database: NonNullable<ReturnType<typeof openManagedLedger>>) {
  return !!database
    .prepare("SELECT 1 FROM sqlite_master WHERE name='orchestration_worker_restarts'")
    .get();
}

/** Compatibility: Bind old Devin stop receipts to the exact restart reservation. */
export function pendingWorkerRestartLeases(
  dataDir: string,
  currentBootId?: string,
): WorkerRestartLease[] {
  const database = openManagedLedger(dataDir);
  if (!database) return [];
  try {
    const hasReservations = hasWorkerRestartTable(database);
    const reserved = hasReservations
      ? (database
          .prepare(`
      SELECT attempts.request_id AS requestId, attempts.session_id AS sessionId,
        attempts.device_id AS deviceId, commands.phase, commands.evidence, commands.result,
        json_extract(commands.evidence,'$.workspaceId') AS workspaceId,
        json_extract(commands.evidence,'$.runtimeBootId') AS runtimeBootId,
        json_extract(commands.evidence,'$.executionMode') AS executionMode
      FROM orchestration_worker_restarts AS attempts JOIN managed_commands AS commands
        ON commands.request_id=attempts.request_id AND commands.session_id=attempts.session_id
        AND commands.device_id=attempts.device_id
      WHERE attempts.pending=1 AND json_valid(commands.evidence)
        AND ((commands.phase IN ('prepared','dispatched') AND commands.result IS NULL)
          OR (commands.phase='resolved' AND CASE WHEN json_valid(commands.result) THEN
            json_extract(commands.result,'$.controlOutcome') IN ('accepted','not-dispatched')
            OR (json_type(commands.result,'$.accepted')='true'
                AND json_extract(commands.result,'$.controlOutcome') IS NULL)
            OR (json_extract(commands.result,'$.controlOutcome')='unknown'
                AND json_extract(commands.result,'$.accepted') IS NOT 1) ELSE 0 END))
        AND typeof(workspaceId)='text' AND typeof(runtimeBootId)='text'
        AND runtimeBootId<>'' AND workspaceId<>'' AND deviceId<>''
        AND ((executionMode IN ('claude-managed','codex-managed','antigravity-acp-managed') AND json_extract(commands.evidence,'$.operation')='worker-restart')
          OR (executionMode='devin-print' AND json_extract(commands.evidence,'$.operation') IN ('worker-restart','stop')))
      ORDER BY attempts.attempted_at
    `)
          .all() as WorkerRestartLease[])
      : [];
    if (!currentBootId) return reserved;

    // Claude may have stopped between claiming the receipt and registering the attempt. Its boot
    // generation is the one shared with orchestration; the WebRead providers use a separate token.
    const orphaned = database
      .prepare(`
      WITH prepared AS (
        SELECT request_id, session_id, device_id, phase, evidence, result,
          CASE WHEN json_valid(evidence) THEN evidence END AS scope
        FROM managed_commands
        WHERE phase='prepared' AND result IS NULL AND claim_version=1 AND session_id<>'' AND device_id<>''
      )
      SELECT request_id AS requestId, session_id AS sessionId, device_id AS deviceId,
        phase, evidence, result, ? AS orphanedAtBootId,
        json_extract(scope,'$.workspaceId') AS workspaceId,
        json_extract(scope,'$.runtimeBootId') AS runtimeBootId,
        json_extract(scope,'$.executionMode') AS executionMode
      FROM prepared AS command
      WHERE json_extract(scope,'$.operation')='worker-restart'
        AND executionMode='claude-managed'
        AND typeof(workspaceId)='text' AND workspaceId<>''
        AND typeof(runtimeBootId)='text' AND runtimeBootId<>'' AND runtimeBootId<>?
        ${hasReservations ? "AND NOT EXISTS (SELECT 1 FROM orchestration_worker_restarts WHERE request_id=command.request_id)" : ""}
    `)
      .all(currentBootId, currentBootId) as WorkerRestartLease[];
    return [...reserved, ...orphaned];
  } finally {
    database.close();
  }
}

export async function recoverWorkerRestartLeases(
  dataDir: string,
  currentBootId: string,
  reconcile: ((lease: WorkerRestartLease) => Promise<boolean>) | undefined,
  active: (sessionId: string) => boolean,
  onChange: () => void,
): Promise<void> {
  const started = performance.now();
  let leases: WorkerRestartLease[];
  try {
    leases = pendingWorkerRestartLeases(dataDir, currentBootId);
  } catch {
    traceWorkerFailure("worker-bookkeeping", started, REMOTE_ERROR_CODES.workerControlRecordFailed);
    return;
  }
  let changed = false;
  for (const lease of leases) {
    if (active(lease.sessionId)) continue;
    try {
      const settled =
        lease.phase === "resolved" ? settledWorkerRestart(dataDir, lease, lease) : undefined;
      const recovered = settled
        ? retireWorkerRestartLease(dataDir, lease, settled)
        : await reconcile?.(lease);
      changed ||= recovered === true;
    } catch {
      traceWorkerFailure(
        "worker-bookkeeping",
        started,
        REMOTE_ERROR_CODES.workerControlRecordFailed,
      );
    }
  }
  if (changed) onChange();
}

/** Writer absence ends the lease; a dispatched restart's result can still be unknown. */
export function retireWorkerRestartLease(
  dataDir: string,
  lease: WorkerRestartLease,
  settled?: "accepted" | "not-dispatched",
): boolean {
  const { requestId, sessionId, deviceId, runtimeBootId, orphanedAtBootId } = lease;
  const prepared = lease.phase === "prepared";
  const orphaned = orphanedAtBootId !== undefined;
  if (
    orphaned &&
    (!prepared ||
      lease.result !== null ||
      lease.executionMode !== "claude-managed" ||
      !orphanedAtBootId ||
      !runtimeBootId ||
      runtimeBootId === orphanedAtBootId)
  )
    return false;
  const database = openManagedLedger(dataDir);
  if (!database) return false;
  try {
    beginManagedLedgerWrite(database);
    const args = [requestId, sessionId, deviceId] as const;
    const reservation = hasWorkerRestartTable(database)
      ? (database
          .prepare(
            "SELECT session_id, device_id, pending FROM orchestration_worker_restarts WHERE request_id=?",
          )
          .get(requestId) as { session_id: string; device_id: string; pending: number } | undefined)
      : undefined;
    if (
      orphaned
        ? reservation !== undefined
        : reservation?.session_id !== sessionId ||
          reservation.device_id !== deviceId ||
          reservation.pending !== 1
    )
      return false;
    const original = database
      .prepare(`SELECT 1 FROM managed_commands
        WHERE request_id=? AND session_id=? AND device_id=? AND phase=? AND evidence=? AND result IS ?
          ${orphaned ? "AND claim_version=1" : ""}`)
      .get(...args, lease.phase, lease.evidence, lease.result);
    if (!original) return false;
    if (lease.phase !== "resolved")
      database
        .prepare(
          "UPDATE managed_commands SET phase='resolved',ledger_row_state='resolved',preservation_state=CASE WHEN ?='unknown' THEN 'unknown-unproven' ELSE 'not-applicable' END,settlement_state=CASE WHEN ?='unknown' THEN 'withheld' ELSE 'rejected' END,result=? WHERE request_id=? AND session_id=? AND device_id=?",
        )
        .run(
          prepared ? "not-dispatched" : "unknown",
          prepared ? "not-dispatched" : "unknown",
          JSON.stringify({
            accepted: false,
            completed: false,
            controlOutcome: prepared ? "not-dispatched" : "unknown",
            reason: prepared ? "request-interrupted" : "control-outcome-unconfirmed",
            recovery: "worker-restart-writer-released",
            requestId,
            sessionId,
            runtimeBootId,
          }),
          ...args,
        );
    if (!orphaned)
      database
        .prepare(
          `${prepared || settled === "not-dispatched" ? "DELETE FROM orchestration_worker_restarts" : "UPDATE orchestration_worker_restarts SET pending=0"} WHERE request_id=? AND session_id=? AND device_id=? AND pending=1`,
        )
        .run(...args);
    commitReadDeliveryFacts(database, dataDir, () =>
      queueReadFactsChanged(dataDir, "ledger", [sessionId]),
    );
    notifyManagedCommandResolution(dataDir, requestId);
    return true;
  } finally {
    if (database.isTransaction) database.exec("ROLLBACK");
    database.close();
  }
}

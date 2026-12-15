import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { withManagedLedgerReader } from "../../managed-ledger";
import { hasWorkerTasksTable } from "../../orchestration-turn-sources";
import { hasTable } from "../../sessions/worker-restart-budget";
import { isRecord } from "./antigravity-frame-value";
import { readAntigravityHandoffInLedger, type AntigravityUpgradeHandoff } from "./recovery-ledger";
import type { AntigravityTarget } from "./session-target";

type Binding = NonNullable<AntigravityTarget["binding"]>;
type Host = { dataDir: string; runtimeBootId: string };

function priorWork(database: DatabaseSync, host: Host, binding: Binding) {
  if (!hasTable(database, "managed_commands")) return [];
  const assigned = hasWorkerTasksTable(database)
    ? `SELECT task.request_id AS requestId, task.turn_id AS turnId,
           task.lead_id AS leadId, task.lane_id AS laneId,
           json_extract(lead.record,'$.createdAt') AS leadCreatedAt,
           EXISTS (
             SELECT 1 FROM orchestration_report_keys report
             WHERE report.lead_id=task.lead_id AND report.lane_id=task.lane_id
               AND report.event_key IN ('task-unknown:' || task.request_id, 'task-terminal:' || task.request_id)
           ) AS observed
       FROM orchestration_worker_tasks task
       JOIN orchestration_leads lead ON lead.session_id=task.lead_id
       JOIN json_each(lead.record,'$.lanes') lane ON json_extract(lane.value,'$.id')=task.lane_id
       WHERE json_extract(lane.value,'$.sessionId')=$sessionId
         AND json_extract(lane.value,'$.workspaceId')=$workspaceId`
    : "SELECT NULL,NULL,NULL,NULL,NULL,0 WHERE 0";
  const released = hasTable(database, "orchestration_released_worker_tasks")
    ? `SELECT request_id,turn_id,NULL,NULL,NULL,1
       FROM orchestration_released_worker_tasks WHERE session_id=$sessionId`
    : "SELECT NULL,NULL,NULL,NULL,NULL,0 WHERE 0";
  // Compatibility: An older dispatched create may lack both the target and the result.
  // Its workspace is then the smallest scope we can verify.
  return database
    .prepare(`
      WITH task(requestId,turnId,leadId,laneId,leadCreatedAt,observed) AS (
        ${assigned} UNION ALL ${released}
      ), command AS (
        SELECT request_id AS requestId,device_id AS deviceId,phase,evidence,result,
          json_extract(evidence,'$.runtimeBootId') AS oldBoot,
          json_extract(result,'$.queuedSubmission.requestId') AS queuedAttempt
        FROM managed_commands
        WHERE session_id=$sessionId
          OR (session_id='antigravity-create:' || request_id AND (
            json_extract(evidence,'$.agyCreateSessionId')=$sessionId
            OR json_extract(result,'$.sessionId')=$sessionId
            OR (json_type(evidence,'$.agyCreateSessionId') IS NOT 'text'
              AND json_type(result,'$.sessionId') IS NOT 'text'
              AND json_extract(evidence,'$.workspaceId')=$workspaceId)
          ))
      ), candidates AS (
        SELECT requestId FROM command
        WHERE oldBoot IS NOT $currentBoot
          AND json_extract(evidence,'$.workspaceId')=$workspaceId
          AND json_extract(evidence,'$.executionMode')='antigravity-acp-managed'
          AND json_extract(evidence,'$.operation') IN ('send','create')
          AND (phase='dispatched' OR (phase='resolved' AND (
            json_extract(result,'$.controlOutcome')='unknown' OR
            (json_type(result,'$.accepted')='true' AND
             json_extract(result,'$.queuedSubmission.id') IS NULL AND
             json_extract(result,'$.controlOutcome') IS NOT 'not-dispatched'))))
        UNION
        SELECT task.requestId FROM task LEFT JOIN command USING(requestId)
        WHERE oldBoot IS NOT $currentBoot AND (task.turnId IS NOT NULL OR (
          task.observed AND json_extract(result,'$.queuedSubmission.id') IS NULL
          AND json_extract(result,'$.controlOutcome') IS NOT 'not-dispatched'))
      )
      SELECT work.requestId, cmd.deviceId, cmd.oldBoot, cmd.evidence,
        coalesce(task.turnId,json_extract(cmd.result,'$.turnId')) AS turnId,
        task.leadId, task.laneId, task.leadCreatedAt,
        origin.requestId AS queueOriginRequestId
      FROM candidates work
      LEFT JOIN command cmd USING(requestId)
      LEFT JOIN command origin ON origin.queuedAttempt=work.requestId
        AND origin.deviceId=cmd.deviceId AND origin.phase='resolved'
        AND json_type(origin.result,'$.accepted')='true'
        AND json_extract(origin.result,'$.queuedSubmission.id') IS NOT NULL
      LEFT JOIN task ON task.requestId=coalesce(origin.requestId,work.requestId)
    `)
    .iterate({
      sessionId: binding.sessionId,
      workspaceId: binding.workspaceId,
      currentBoot: host.runtimeBootId,
    });
}

export function originalAntigravityWorkIdentity(
  binding: Binding,
  row: Record<string, SQLOutputValue>,
  slot: unknown,
): AntigravityUpgradeHandoff | undefined {
  const {
    oldBoot,
    requestId,
    turnId,
    leadId,
    laneId,
    leadCreatedAt,
    deviceId,
    queueOriginRequestId,
  } = row;
  if (
    !isRecord(slot) ||
    typeof slot.slotId !== "string" ||
    slot.slotId !== binding.slotId ||
    slot.bindingHostId !== binding.hostId ||
    slot.bindingCreatedAt !== binding.createdAt ||
    (slot.nativeId !== undefined && slot.nativeId !== binding.nativeId) ||
    typeof slot.hostInstanceId !== "string" ||
    typeof slot.leaseEpoch !== "number" ||
    typeof oldBoot !== "string" ||
    typeof requestId !== "string" ||
    (typeof turnId !== "string" && turnId !== null) ||
    typeof deviceId !== "string" ||
    !deviceId
  )
    return;
  const assignment =
    typeof leadId === "string" && typeof laneId === "string" && typeof leadCreatedAt === "string"
      ? { leadId, laneId, leadCreatedAt }
      : null;
  if ((leadId !== null || laneId !== null || leadCreatedAt !== null) && !assignment) return;
  return {
    upgradeId: oldBoot,
    runtimeBootId: oldBoot,
    slotId: slot.slotId,
    bindingHostId: binding.hostId,
    bindingCreatedAt: binding.createdAt,
    hostInstanceId: slot.hostInstanceId,
    leaseEpoch: slot.leaseEpoch,
    requestId,
    turnId,
    ...(assignment ?? {}),
    ...(typeof queueOriginRequestId === "string" && {
      queueOriginRequestId,
      attemptRequestId: requestId,
    }),
    deviceId,
    sessionId: binding.sessionId,
    nativeId: binding.nativeId,
    workspaceId: binding.workspaceId,
  };
}

export function hasUnaccountedAntigravityWorkInLedger(
  db: DatabaseSync,
  host: Host,
  binding: Binding,
) {
  for (const row of priorWork(db, host, binding)) {
    const slot = typeof row.evidence === "string" ? JSON.parse(row.evidence)?.agySlot : null;
    const identity = originalAntigravityWorkIdentity(binding, row, slot);
    if (!identity || !readAntigravityHandoffInLedger(db, identity)) return true;
  }
  return false;
}

/** Released tasks and direct sends retain their own guard independently of the current lane. */
export function hasUnaccountedAntigravityWork(
  host: Host,
  target: Pick<AntigravityTarget, "binding">,
): boolean {
  const { binding } = target;
  if (binding?.storageScope !== "shared-slot") return false;
  try {
    return (
      withManagedLedgerReader(
        host.dataDir,
        (db) => hasUnaccountedAntigravityWorkInLedger(db, host, binding),
        "no-wait",
      ) === true
    );
  } catch {
    return true;
  }
}

import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { managedSessionHasUnknownCommands, withManagedLedgerReader } from "../../managed-ledger";
import { hasWorkerTasksTable } from "../../orchestration-turn-sources";
import {
  managedBindingRowSchema,
  managedBindingSlotRows,
} from "../../sessions/managed-binding-record";
import type { SharedSlotLeaseHandle } from "../../sessions/shared-slot-leases";
import { hasTable } from "../../sessions/worker-restart-budget";
import { AcpUndispatchedError } from "./antigravity-acp";
import { isRecord } from "./antigravity-frame-value";
import { readAntigravityHandoffInLedger, type AntigravityUpgradeHandoff } from "./recovery-ledger";
import type { AntigravityTarget } from "./session-target";

type Binding = NonNullable<AntigravityTarget["binding"]>;
type Host = { dataDir: string; runtimeBootId: string };
export class AntigravityReadmissionPending extends AcpUndispatchedError {
  constructor() {
    super("control-outcome-unconfirmed");
  }
}
type WorkScope = { runtimeBootId?: string; includeUnconfirmedCurrentBoot?: true };
export type AntigravityWriteClaim = {
  requestId: string;
  fingerprint: string;
  deviceId: string | null;
  lease: SharedSlotLeaseHandle;
  operation: "create" | "send" | "settings" | "stop" | "approve";
};

function priorWork(database: DatabaseSync, host: WorkScope, binding: Binding) {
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
      WITH command AS (
        SELECT request_id AS requestId,device_id AS deviceId,phase,evidence,result,
          session_id AS sessionKey,
          json_extract(evidence,'$.runtimeBootId') AS oldBoot,
          json_extract(evidence,'$.operation') AS operation,
          json_extract(evidence,'$.executionMode') AS executionMode,
          json_extract(evidence,'$.workspaceId') AS workspaceId,
          json_type(evidence,'$.releasedWorkerAssignment') AS releaseType,
          json_extract(evidence,'$.releasedWorkerAssignment.leadId') AS originalLeadId,
          json_extract(evidence,'$.releasedWorkerAssignment.laneId') AS originalLaneId,
          json_extract(evidence,'$.releasedWorkerAssignment.leadCreatedAt') AS originalLeadCreatedAt,
          json_extract(evidence,'$.releasedWorkerAssignment.turnId') AS originalTurnId,
          json_type(evidence,'$.releasedWorkerAssignment.turnId') AS originalTurnType,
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
      ), recorded_task(requestId,turnId,leadId,laneId,leadCreatedAt,observed) AS (
        ${assigned} UNION ALL ${released}
      ), task AS (
        SELECT task.requestId,
          coalesce(command.originalTurnId,task.turnId) AS turnId,
          coalesce(command.originalLeadId,task.leadId) AS leadId,
          coalesce(command.originalLaneId,task.laneId) AS laneId,
          coalesce(command.originalLeadCreatedAt,task.leadCreatedAt) AS leadCreatedAt,
          task.observed,
          command.releaseType IS NOT NULL AND (
            command.releaseType<>'object' OR typeof(command.originalLeadId)<>'text' OR
            typeof(command.originalLaneId)<>'text' OR typeof(command.originalLeadCreatedAt)<>'text' OR
            command.originalTurnId IS '' OR command.originalTurnType IS NULL OR command.originalTurnType NOT IN ('text','null') OR
            (task.leadId IS NOT NULL AND (
              command.originalLeadId IS NOT task.leadId OR command.originalLaneId IS NOT task.laneId
              OR command.originalLeadCreatedAt IS NOT task.leadCreatedAt)) OR
            (command.originalTurnId IS NOT NULL AND task.turnId IS NOT NULL
              AND command.originalTurnId<>task.turnId)
          ) AS conflictingAssignment,
          command.releaseType IS NULL AND task.leadId IS NULL AS missingAssignment
        FROM recorded_task task LEFT JOIN command USING(requestId)
        UNION ALL
        SELECT command.requestId,command.originalTurnId,command.originalLeadId,command.originalLaneId,
          command.originalLeadCreatedAt,1,
          command.releaseType<>'object' OR typeof(command.originalLeadId)<>'text' OR
            typeof(command.originalLaneId)<>'text' OR typeof(command.originalLeadCreatedAt)<>'text' OR
            command.originalTurnId IS '' OR command.originalTurnType IS NULL OR command.originalTurnType NOT IN ('text','null'),
          0
        FROM command
        WHERE command.releaseType IS NOT NULL AND command.sessionKey=$sessionId
          AND command.workspaceId=$workspaceId AND command.executionMode='antigravity-acp-managed'
          AND command.operation IN ('send','queue-add')
          AND NOT EXISTS (SELECT 1 FROM recorded_task task WHERE task.requestId=command.requestId)
      ), potential_queue_execution AS (
        SELECT origin.requestId AS originId, attempt.requestId AS attemptId,
          count(*) OVER (PARTITION BY attempt.requestId) AS origins
        FROM command origin JOIN command attempt ON attempt.requestId=origin.queuedAttempt
        WHERE origin.requestId<>attempt.requestId
          AND origin.sessionKey=$sessionId AND attempt.sessionKey=$sessionId
          AND origin.deviceId=attempt.deviceId AND origin.deviceId<>''
          AND origin.workspaceId=$workspaceId AND attempt.workspaceId=$workspaceId
          AND origin.executionMode='antigravity-acp-managed'
          AND attempt.executionMode='antigravity-acp-managed'
          AND origin.operation='queue-add' AND attempt.operation='send'
          AND origin.phase='resolved' AND attempt.phase IN ('dispatched','resolved')
          AND json_type(origin.result,'$.accepted')='true'
          AND json_extract(origin.result,'$.controlOutcome')='accepted'
          AND json_extract(origin.result,'$.sessionId')=$sessionId
          AND json_extract(origin.result,'$.requestId')=origin.requestId
          AND json_type(origin.result,'$.queuedSubmission.id')='text'
          AND length(json_extract(origin.result,'$.queuedSubmission.id'))>0
          AND json_extract(origin.result,'$.queuedSubmission.clientUserMessageId')=origin.requestId
          AND json_extract(origin.result,'$.runtimeBootId')=origin.oldBoot
          AND (attempt.phase='dispatched' OR (
            (json_type(attempt.result,'$.accepted')='true'
              AND json_extract(attempt.result,'$.controlOutcome') IS NOT 'not-dispatched')
            OR json_extract(attempt.result,'$.controlOutcome')='unknown'))
      ), queue_execution AS (
        SELECT originId, attemptId FROM potential_queue_execution WHERE origins=1
      ), candidates AS (
        SELECT requestId FROM command
        WHERE ($currentBoot IS NULL OR oldBoot IS NOT $currentBoot OR (
          $includeUnconfirmedCurrentBoot AND (
            phase='dispatched' OR json_extract(result,'$.controlOutcome')='unknown')))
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
        WHERE ($currentBoot IS NULL OR oldBoot IS NOT $currentBoot)
          AND (task.turnId IS NOT NULL OR (
            task.observed AND json_extract(result,'$.queuedSubmission.id') IS NULL
            AND json_extract(result,'$.controlOutcome') IS NOT 'not-dispatched'))
          -- AGY reports the actual execution request as the turn ID of its queued task.
          -- Suppress the origin only when that exact attempt covers it.
          AND NOT EXISTS (SELECT 1 FROM queue_execution
            WHERE originId=task.requestId AND attemptId=task.turnId
              AND NOT task.conflictingAssignment AND NOT task.missingAssignment)
      )
      SELECT work.requestId, cmd.deviceId, cmd.oldBoot, cmd.evidence, cmd.phase, cmd.sessionKey,
        json_extract(cmd.result,'$.sessionId') AS resultSessionId,
        coalesce(task.turnId,json_extract(cmd.result,'$.turnId')) AS turnId,
        task.leadId, task.laneId, task.leadCreatedAt,
        queued.originId AS queueOriginRequestId,
        task.conflictingAssignment OR task.missingAssignment OR
          (cmd.operation='send' AND EXISTS (
            SELECT 1 FROM json_each(cmd.result) field
            WHERE field.key IN ('sessionId','requestId','runtimeBootId') AND (
              field.type<>'text' OR field.value IS NOT CASE field.key
                WHEN 'sessionId' THEN cmd.sessionKey
                WHEN 'requestId' THEN cmd.requestId
                WHEN 'runtimeBootId' THEN cmd.oldBoot
              END
            )
          )) OR
          (task.turnId IS NOT NULL AND json_extract(cmd.result,'$.turnId') IS NOT NULL
            AND task.turnId<>json_extract(cmd.result,'$.turnId')) OR
          EXISTS (SELECT 1 FROM potential_queue_execution
            WHERE attemptId=work.requestId AND origins>1) AS conflictingIdentity
      FROM candidates work
      LEFT JOIN command cmd USING(requestId)
      LEFT JOIN queue_execution queued ON queued.attemptId=work.requestId
      LEFT JOIN task ON task.requestId=coalesce(queued.originId,work.requestId)
    `)
    .iterate({
      sessionId: binding.sessionId,
      workspaceId: binding.workspaceId,
      currentBoot: host.runtimeBootId ?? null,
      includeUnconfirmedCurrentBoot: Number(host.includeUnconfirmedCurrentBoot === true),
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
    conflictingIdentity,
  } = row;
  if (
    conflictingIdentity === 1 ||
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
  host: WorkScope,
  binding: Binding,
  fencedRequests?: Set<string>,
) {
  for (const row of priorWork(db, host, binding)) {
    const evidence = typeof row.evidence === "string" ? JSON.parse(row.evidence) : null;
    if (
      evidence?.operation === "create" &&
      ((typeof evidence.agyCreateSessionId === "string" &&
        evidence.agyCreateSessionId !== binding.sessionId) ||
        (row.resultSessionId !== null && row.resultSessionId !== binding.sessionId))
    )
      return true;
    const identity = originalAntigravityWorkIdentity(binding, row, evidence?.agySlot);
    if (!identity || !readAntigravityHandoffInLedger(db, identity)) return true;
    if (
      row.sessionKey === binding.sessionId &&
      row.phase === "dispatched" &&
      evidence?.operation === "send" &&
      evidence.executionMode === "antigravity-acp-managed" &&
      evidence.workspaceId === binding.workspaceId
    )
      fencedRequests?.add(identity.requestId);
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
      ) !== false
    );
  } catch {
    return true;
  }
}

/** Proven loss of write authority can clear a conflict without settling the business receipt. */
export function antigravityWriteConflictInLedger(
  db: DatabaseSync,
  host: Host,
  binding: Binding,
  options: { pending?: true; own?: AntigravityWriteClaim; exceptRequestId?: string } = {},
) {
  const { own } = options;
  const fenced = new Set<string>();
  if (hasUnaccountedAntigravityWorkInLedger(db, host, binding, fenced)) return true;
  if (!hasTable(db, "managed_commands")) return Boolean(own);
  if (
    own &&
    !db
      .prepare(`SELECT 1 FROM managed_commands
        WHERE request_id=$request AND session_id=$key AND fingerprint=$fingerprint
          AND device_id=$device AND phase='dispatched' AND claim_version=1 AND result IS NULL
          AND json_extract(evidence,'$.operation')=$operation
          AND json_extract(evidence,'$.runtimeBootId')=$boot
          AND json_extract(evidence,'$.workspaceId')=$workspace
          AND json_extract(evidence,'$.executionMode')='antigravity-acp-managed'
          AND (NOT $create OR json_extract(evidence,'$.agyCreateSessionId')=$session)
          AND json_extract(evidence,'$.agySlot.nativeId')=$native
          AND json_extract(evidence,'$.agySlot.slotId')=$slot
          AND json_extract(evidence,'$.agySlot.bindingHostId')=$host
          AND json_extract(evidence,'$.agySlot.bindingCreatedAt')=$created
          AND json_extract(evidence,'$.agySlot.hostInstanceId')=$instance
          AND json_type(evidence,'$.agySlot.leaseEpoch')='integer'
          AND json_extract(evidence,'$.agySlot.leaseEpoch')=$epoch AND $epoch > 0`)
      .get({
        request: own.requestId,
        key: own.operation === "create" ? "antigravity-create:" + own.requestId : binding.sessionId,
        fingerprint: own.fingerprint,
        device: own.deviceId ?? "",
        operation: own.operation,
        boot: host.runtimeBootId,
        workspace: binding.workspaceId,
        create: Number(own.operation === "create"),
        session: binding.sessionId,
        native: binding.nativeId,
        slot: binding.slotId,
        host: binding.hostId,
        created: binding.createdAt,
        instance: own.lease.hostInstanceId,
        epoch: own.lease.leaseEpoch,
      })
  )
    return true;
  for (const row of db
    .prepare(`SELECT request_id,phase FROM managed_commands
      WHERE session_id=? AND request_id IS NOT ?
        AND phase IN ('prepared','dispatched')`)
    .iterate(binding.sessionId, own?.requestId ?? options.exceptRequestId ?? null)) {
    if (row.phase === "prepared" ? options.pending : !fenced.has(String(row.request_id)))
      return true;
  }
  return false;
}

export function hasAntigravityWriteConflict(
  host: Host,
  target: Pick<AntigravityTarget, "binding">,
  sessionId: string,
  options?: { pending?: true; exceptRequestId?: string },
) {
  const { binding } = target;
  if (binding?.storageScope !== "shared-slot")
    return managedSessionHasUnknownCommands(host.dataDir, sessionId, options?.exceptRequestId);
  try {
    return (
      withManagedLedgerReader(
        host.dataDir,
        (db) => antigravityWriteConflictInLedger(db, host, binding, options),
        "no-wait",
      ) !== false
    );
  } catch {
    return true;
  }
}

/** Startup can resume old work elsewhere in the same physical slot before an ACP reply. */
export function assertAntigravitySlotStartup(
  db: DatabaseSync,
  scope: WorkScope & { bindingHostId: string },
  slotId: string,
) {
  if (!hasTable(db, "managed_bindings")) return;
  for (const row of managedBindingSlotRows(db, slotId)) {
    const binding = managedBindingRowSchema.parse(row);
    if (
      binding.provider !== "antigravity" ||
      binding.storageScope !== "shared-slot" ||
      binding.hostId !== scope.bindingHostId ||
      // Starting a new process can recover a prompt from the old process of this same host.
      hasUnaccountedAntigravityWorkInLedger(
        db,
        { ...scope, includeUnconfirmedCurrentBoot: true },
        binding,
      )
    )
      throw new AcpUndispatchedError("control-outcome-unconfirmed");
  }
}

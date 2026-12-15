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
type WorkScope = { runtimeBootId?: string };
export type AntigravityWriteClaim = {
  requestId: string;
  fingerprint: string;
  create?: SharedSlotLeaseHandle;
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
      WITH task(requestId,turnId,leadId,laneId,leadCreatedAt,observed) AS (
        ${assigned} UNION ALL ${released}
      ), command AS (
        SELECT request_id AS requestId,device_id AS deviceId,phase,evidence,result,
          session_id AS sessionKey,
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
        WHERE ($currentBoot IS NULL OR oldBoot IS NOT $currentBoot)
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
        WHERE ($currentBoot IS NULL OR oldBoot IS NOT $currentBoot) AND (task.turnId IS NOT NULL OR (
          task.observed AND json_extract(result,'$.queuedSubmission.id') IS NULL
          AND json_extract(result,'$.controlOutcome') IS NOT 'not-dispatched'))
      )
      SELECT work.requestId, cmd.deviceId, cmd.oldBoot, cmd.evidence, cmd.phase, cmd.sessionKey,
        json_extract(cmd.result,'$.sessionId') AS resultSessionId,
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
      currentBoot: host.runtimeBootId ?? null,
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
  options: { pending?: true; own?: AntigravityWriteClaim } = {},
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
          AND phase='dispatched' AND json_extract(evidence,'$.runtimeBootId')=$boot
          AND json_extract(evidence,'$.workspaceId')=$workspace
          AND json_extract(evidence,'$.executionMode')='antigravity-acp-managed'
          AND (NOT $create OR (
            json_extract(evidence,'$.operation')='create'
            AND json_extract(evidence,'$.agyCreateSessionId')=$session
            AND json_extract(evidence,'$.agySlot.nativeId')=$native
            AND json_extract(evidence,'$.agySlot.slotId')=$slot
            AND json_extract(evidence,'$.agySlot.bindingHostId')=$host
            AND json_extract(evidence,'$.agySlot.bindingCreatedAt')=$created
            AND json_extract(evidence,'$.agySlot.hostInstanceId')=$instance
            AND json_extract(evidence,'$.agySlot.leaseEpoch')=$epoch
          ))`)
      .get({
        request: own.requestId,
        key: own.create ? "antigravity-create:" + own.requestId : binding.sessionId,
        fingerprint: own.fingerprint,
        boot: host.runtimeBootId,
        workspace: binding.workspaceId,
        create: Number(Boolean(own.create)),
        session: binding.sessionId,
        native: binding.nativeId,
        slot: binding.slotId,
        host: binding.hostId,
        created: binding.createdAt,
        instance: own.create?.hostInstanceId ?? null,
        epoch: own.create?.leaseEpoch ?? null,
      })
  )
    return true;
  for (const row of db
    .prepare(`SELECT request_id,phase FROM managed_commands
      WHERE session_id=? AND request_id IS NOT ?
        AND phase IN ('prepared','dispatched')`)
    .iterate(binding.sessionId, own?.requestId ?? null)) {
    if (row.phase === "prepared" ? options.pending : !fenced.has(String(row.request_id)))
      return true;
  }
  return false;
}

export function hasAntigravityWriteConflict(
  host: Host,
  target: Pick<AntigravityTarget, "binding">,
  sessionId: string,
  options?: { pending?: true },
) {
  const { binding } = target;
  if (binding?.storageScope !== "shared-slot")
    return managedSessionHasUnknownCommands(host.dataDir, sessionId);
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
      hasUnaccountedAntigravityWorkInLedger(db, scope, binding)
    )
      throw new AcpUndispatchedError("control-outcome-unconfirmed");
  }
}

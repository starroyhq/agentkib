import { authorizeQueueEvidenceWrite } from "../sessions/queue-evidence-commit";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ClaudeHostWork } from "../agents/claude/claude-host-state-record";
import { observeControlReceipt } from "../control-receipt";
import {
  parseRemoteErrorCode,
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES,
  type RemoteErrorCode,
  type WorkerDispatchStatus,
} from "@agentkib/runtime-protocol";
import {
  beginManagedLedgerWrite,
  observeManagedCommandResolutions,
  openManagedLedger,
  withManagedLedgerReader,
} from "../managed-ledger";
import { captureManagedWriteEpoch } from "../managed/managed-write-epoch";
import type { Lane, LaneAgent, Lead, LeadRegistry } from "../orchestration-registry";
import { hasWorkerTasksTable, withUnsentWorkerTask } from "../orchestration-turn-sources";
import { isObject } from "../orchestration-worker-state";
import {
  hasControlAcceptanceCounterevidence,
  hasUnconfirmedControlOutcome,
  matchesControlAttemptScope,
} from "../sessions/control-attempt-facts";
import { stableJson } from "../sessions/control-fingerprint";
import { journalRow, originalDshQueueOwner } from "../sessions/dsh-queue-origin";
import type { PersonalQueueScope } from "../sessions/personal-queue-attempt-facts";
import { queueFact, readQueueFact, type QueueEvidenceRow } from "../sessions/queue-evidence-row";
import {
  readQueuePrivateEvidence,
  usesQueuePrivateEvidence,
} from "../sessions/queue-private-evidence";
import { serialQueuePrefix } from "../sessions/serial-queue-requests";
import type { WorkerRoleDelivery } from "./worker-role-delivery";
import {
  classifyWorkerReceipt,
  hasQueueCounterevidence,
  nativeQueueReceipt,
  workerReceiptMode,
  type DispatchEvidence,
  readWorkerReceiptOperation,
  type WorkerReceiptOutcome,
} from "./worker-receipt-evidence";
import { queuedExecutionId, workerQueueEvidence } from "./worker-queue-receipt-evidence";
import {
  hasUnknownWorkerDispatch,
  reconcileWorkerUnknownStates,
} from "./worker-unknown-preservation";

export type DispatchOperation = "send" | "steer" | "queue-add";
type DispatchOutcome = { status: WorkerDispatchStatus; reason?: RemoteErrorCode };
type DispatchReceipt = {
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

const TABLE = `
  CREATE TABLE IF NOT EXISTS worker_dispatches (
    request_id TEXT PRIMARY KEY, lead_id TEXT NOT NULL, lane_id TEXT,
    worker_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL, device_id TEXT NOT NULL, operation TEXT NOT NULL,
    source TEXT NOT NULL, label TEXT NOT NULL, role TEXT, title TEXT,
    body_start INTEGER NOT NULL, body_fingerprint TEXT NOT NULL, status TEXT NOT NULL,
    reason TEXT, observed_receipt INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS worker_dispatches_lead ON worker_dispatches(lead_id);`;
const QUEUE_ITEMS = `
  CREATE TABLE IF NOT EXISTS worker_dispatch_queue_items (
    worker_id TEXT NOT NULL, work_id TEXT NOT NULL,
    dispatch_id TEXT NOT NULL UNIQUE REFERENCES worker_dispatches(request_id) ON DELETE CASCADE,
    steer_request_id TEXT UNIQUE,
    PRIMARY KEY(worker_id, work_id)
  )`;

function hasQueueItems(db: DatabaseSync): boolean {
  return Boolean(
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='worker_dispatch_queue_items'",
      )
      .get(),
  );
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>).some(
    (entry) => entry.name === column,
  );
}

/** New dispatches must carry a durable lane generation. Existing rows remain fenced until they
 * acquire an explicit lane id through a future, uniquely provable migration. */
function ensureWorkerDispatchTable(db: DatabaseSync): boolean {
  db.exec(TABLE);
  if (hasColumn(db, "worker_dispatches", "lane_id")) return true;
  try {
    db.exec("ALTER TABLE worker_dispatches ADD COLUMN lane_id TEXT");
    return true;
  } catch {
    return false;
  }
}

function receiptQuery(queueItems: boolean): string {
  const steer = queueItems ? "item.steer_request_id" : "NULL";
  const operation = `CASE WHEN ${steer} IS NULL THEN dispatch.operation ELSE 'queue-steer' END`;
  return `
  SELECT dispatch.request_id, dispatch.worker_id, dispatch.lead_id, dispatch.device_id,
    dispatch.lane_id,
    ${operation} AS operation, command.result,
    ${queueItems ? "item.work_id" : "NULL"} AS work_id, ${steer} AS steer_request_id
  FROM worker_dispatches AS dispatch
  ${queueItems ? "LEFT JOIN worker_dispatch_queue_items AS item ON item.dispatch_id=dispatch.request_id" : ""}
  JOIN managed_commands AS command ON command.request_id=COALESCE(${steer},dispatch.request_id)
    AND command.session_id=dispatch.worker_id
    AND (${steer} IS NOT NULL OR command.device_id=dispatch.device_id)
    AND json_extract(command.evidence,'$.workspaceId')=dispatch.workspace_id
    AND json_extract(command.evidence,'$.operation')=${operation}
  WHERE dispatch.status IN ('queued','unknown')
    AND ((command.phase='resolved' AND command.result IS NOT NULL)
      OR (${steer} IS NOT NULL AND command.phase='dispatched'))`;
}
const READ_BATCH = 32;
const MAX_DISPATCHES_PER_LEAD = 2_000;

type RecordedWorkerDispatch = DispatchEvidence & {
  operation: unknown;
  source: unknown;
  taskSource: string | null;
  device_id: string;
  lane_id: string;
  observed_receipt: number;
};
type StoredWorkerDispatch = RecordedWorkerDispatch & {
  lead_id: string;
  worker_id: string;
  workspace_id: string;
  device_id: string;
};

type WorkerReceiptScope = {
  requestId: string;
  sessionId: string;
  workspaceId?: string;
  deviceId?: string;
  runtimeBootId?: unknown;
  agent?: LaneAgent;
  leadId?: string;
  laneId?: string;
  source?: "worker-send" | "host-forwarded";
};

/** The device must already have been checked by the device-bound receipt reader. */
export function matchesWorkerControlReceipt(
  receipt: unknown,
  scope: WorkerReceiptScope,
  operations: readonly string[],
  dispatch: RecordedWorkerDispatch | null | undefined,
): receipt is Record<string, unknown> & { operation: string } {
  return (
    isObject(receipt) &&
    receipt.found === true &&
    receipt.requestId === scope.requestId &&
    receipt.sessionId === scope.sessionId &&
    (scope.workspaceId === undefined || receipt.workspaceId === scope.workspaceId) &&
    (typeof scope.runtimeBootId !== "string" || receipt.runtimeBootId === scope.runtimeBootId) &&
    typeof receipt.operation === "string" &&
    operations.includes(receipt.operation) &&
    (!scope.source || !dispatch || dispatch.source === scope.source) &&
    (!dispatch || dispatch.taskSource === null || dispatch.taskSource === dispatch.source) &&
    (!dispatch || dispatch.lane_id === scope.laneId) &&
    (scope.agent && readWorkerReceiptOperation(receipt.operation)
      ? !!dispatch &&
        dispatch.operation === receipt.operation &&
        workerReceiptMode(scope.agent, receipt.executionMode)
      : dispatch === null || dispatch?.operation === receipt.operation)
  );
}

/** A receipt status is a projection. Require an explicit, consistent acknowledgement. */
export function workerReceiptVerdict(
  receipt: Record<string, unknown> & { operation: string },
  scope: WorkerReceiptScope,
  dispatch: RecordedWorkerDispatch | null | undefined,
): WorkerReceiptOutcome {
  const ack = receipt.ack;
  if (!isObject(ack) || !["accepted", "not-dispatched"].includes(String(receipt.status)))
    return "unknown";
  // An unknown dispatch stays preserved for ordinary late or contradictory
  // receipts. Only the existing native-history reconciliation path can settle
  // it, and it must carry its explicit reconciliation marker through the
  // normal identity checks below.
  if (dispatch?.status === "unknown" && dispatch.observed_receipt === 1 && ack.reconciled !== true)
    return "unknown";
  if (ack.reconciled === true) {
    if (
      ack.requestId !== scope.requestId ||
      ack.sessionId !== scope.sessionId ||
      typeof ack.runtimeBootId !== "string" ||
      ack.runtimeBootId !== receipt.runtimeBootId ||
      receipt.requestId !== scope.requestId ||
      receipt.sessionId !== scope.sessionId ||
      receipt.workspaceId !== scope.workspaceId ||
      typeof receipt.operation !== "string" ||
      typeof receipt.executionMode !== "string" ||
      !dispatch ||
      dispatch.device_id !== scope.deviceId ||
      dispatch.operation !== receipt.operation
    )
      return "unknown";
  }
  const identity = {
    requestId: scope.requestId,
    sessionId: scope.sessionId,
    workspaceId: receipt.workspaceId,
    deviceId: scope.deviceId,
    runtimeBootId: receipt.runtimeBootId,
    operation: receipt.operation,
    executionMode: receipt.executionMode,
  };
  if (Object.entries(identity).some(([key, value]) => ack[key] !== undefined && ack[key] !== value))
    return "unknown";
  const { accepted, controlOutcome, outcome } = ack;
  if (
    (receipt.status === "accepted" &&
      (accepted !== true ||
        (controlOutcome !== undefined && controlOutcome !== "accepted") ||
        (outcome !== undefined && outcome !== "accepted"))) ||
    (receipt.status === "not-dispatched" &&
      (accepted !== false ||
        controlOutcome !== "not-dispatched" ||
        (outcome !== undefined && outcome !== "not-dispatched")))
  )
    return "unknown";
  const operation = readWorkerReceiptOperation(receipt.operation);
  const { runtimeBootId, executionMode, workspaceId } = receipt;
  const native = nativeQueueReceipt(receipt);
  const turnId = typeof receipt.turnId === "string" ? receipt.turnId : undefined;
  const expectedRevision = Number.isSafeInteger(receipt.expectedRevision)
    ? Number(receipt.expectedRevision)
    : undefined;
  // A settled refusal can permit another review attempt. It must also attest to
  // the currently registered task, even when the dispatch projection survives.
  if (
    operation &&
    receipt.status === "not-dispatched" &&
    dispatch?.source === "host-forwarded" &&
    dispatch.taskSource !== dispatch.source
  )
    return "unknown";
  if (
    operation &&
    scope.agent &&
    ((!dispatch && !native) ||
      !workerReceiptMode(scope.agent, executionMode) ||
      typeof runtimeBootId !== "string" ||
      !runtimeBootId.trim() ||
      ack.runtimeBootId !== runtimeBootId)
  )
    return "unknown";
  if (operation && scope.source === "host-forwarded" && !dispatch) return "unknown";
  if (
    ack.status === "waiting-for-owner" &&
    ((executionMode !== "codex-managed" && executionMode !== "codex-follower") ||
      operation !== "send" ||
      !dispatch ||
      (ack.reason !== undefined && ack.reason !== REMOTE_ERROR_CODES.codexWaitingForOwner))
  )
    return "unknown";
  if (
    operation &&
    (dispatch || native) &&
    typeof runtimeBootId === "string" &&
    typeof executionMode === "string" &&
    typeof workspaceId === "string" &&
    scope.deviceId &&
    // Owner-wait has its own native queue evidence and is never a refusal.
    ack.status !== "waiting-for-owner" &&
    !(operation === "send" && ack.status === "queued")
  )
    return classifyWorkerReceipt(
      {
        ...scope,
        workspaceId,
        runtimeBootId,
        executionMode,
        operation,
        deviceId: scope.deviceId,
        ...(turnId !== undefined && { turnId }),
        ...(expectedRevision !== undefined && { expectedRevision }),
      },
      { ...ack, runtimeBootId },
      {
        ...(dispatch ?? {
          operation,
          source: scope.source ?? "worker-send",
          taskSource: null,
          status: receipt.status,
        }),
        nativeQueue: native,
      },
    );
  if (
    receipt.status === "not-dispatched" &&
    ack.completed !== true &&
    ack.completionObserved !== true &&
    ack.queuedSubmission === undefined &&
    (ack.status === undefined || ack.status === "not-dispatched") &&
    !dispatch?.started &&
    !dispatch?.item &&
    !hasQueueCounterevidence(dispatch?.queue) &&
    dispatch?.status !== "sent" &&
    dispatch?.status !== "queued"
  )
    return "not-dispatched";
  if (
    receipt.status === "accepted" &&
    (dispatch?.status !== "not-dispatched" || receipt.operation === "queue-add") &&
    ack.status !== "unknown" &&
    ack.status !== "cancelled" &&
    ack.error === undefined &&
    ack.reason === undefined
  )
    return "accepted";
  return "unknown";
}

export function workerDispatchCounterevidence(
  db: DatabaseSync,
  scope: Pick<WorkerReceiptScope, "requestId" | "sessionId" | "leadId" | "laneId"> & {
    deviceId: string;
  },
  executionId?: string,
) {
  const tasks = hasWorkerTasksTable(db)
    ? db
        .prepare(`SELECT source, turn_id FROM orchestration_worker_tasks
        WHERE request_id=? AND (? IS NULL OR lead_id=?) AND (? IS NULL OR lane_id=?)
        ORDER BY turn_id IS NULL LIMIT 2`)
        .all(
          scope.requestId,
          scope.leadId ?? null,
          scope.leadId ?? null,
          scope.laneId ?? null,
          scope.laneId ?? null,
        )
    : [];
  const source = tasks.length === 1 ? tasks[0]?.source : null;
  return {
    started: tasks.some(({ turn_id }) => turn_id !== null),
    taskSource: typeof source === "string" ? source : null,
    queue: workerQueueEvidence(db, scope.sessionId, scope.deviceId, scope.requestId, executionId),
  };
}

/** The retained row attests to the dispatched operation and origin after task cleanup. */
export function readRecordedWorkerDispatch(
  dataDir: string,
  lead: { sessionId?: string; deviceId: string },
  lane: Pick<Lane, "id" | "sessionId" | "workspaceId">,
  requestId: string,
  snapshot?: DatabaseSync,
): RecordedWorkerDispatch | null | undefined {
  const read = (db: DatabaseSync) => {
    if (
      !db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='worker_dispatches'")
        .get()
    )
      return { dispatch: null };
    if (!hasColumn(db, "worker_dispatches", "lane_id")) return {};
    const row = db
      .prepare(`SELECT operation, source, status, observed_receipt, lead_id, lane_id, worker_id, workspace_id, device_id
        FROM worker_dispatches WHERE request_id=?`)
      .get(requestId) as StoredWorkerDispatch | undefined;
    if (!row) return { dispatch: null };
    if (
      (lead.sessionId !== undefined && row.lead_id !== lead.sessionId) ||
      row.lane_id !== lane.id ||
      row.worker_id !== lane.sessionId ||
      row.workspace_id !== lane.workspaceId ||
      row.device_id !== lead.deviceId
    )
      return {};
    if (typeof row.lane_id !== "string" || !row.lane_id) return {};
    const item = hasQueueItems(db)
      ? db
          .prepare("SELECT worker_id,work_id FROM worker_dispatch_queue_items WHERE dispatch_id=?")
          .get(requestId)
      : undefined;
    const execution =
      row.operation === "queue-add" &&
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name='managed_commands'").get()
        ? db
            .prepare(`SELECT CASE WHEN json_valid(result)
            THEN json_extract(result,'$.queuedSubmission.requestId') END AS execution
          FROM managed_commands WHERE request_id=?`)
            .get(requestId)?.execution
        : undefined;
    const counterevidence = workerDispatchCounterevidence(
      db,
      {
        requestId,
        sessionId: lane.sessionId,
        deviceId: lead.deviceId,
        leadId: row.lead_id,
        laneId: lane.id,
      },
      queuedExecutionId(execution),
    );
    return {
      dispatch: {
        operation: row.operation,
        source: row.source,
        lane_id: row.lane_id,
        status: row.status,
        device_id: row.device_id,
        observed_receipt: row.observed_receipt,
        ...counterevidence,
        item: item && { sessionId: item.worker_id, id: item.work_id },
      },
    };
  };
  try {
    return (
      snapshot
        ? read(snapshot)
        : withManagedLedgerReader(
            dataDir,
            (db) => {
              db.exec("BEGIN");
              try {
                return read(db);
              } finally {
                db.exec("ROLLBACK");
              }
            },
            "no-wait",
          )
    )?.dispatch;
  } catch {
    // An unreadable ledger cannot attest to a receipt.
    return undefined;
  }
}

export function observeWorkerControlReceipt(
  dataDir: string,
  scope: WorkerReceiptScope & {
    deviceId: string;
    workspaceId: string;
  },
) {
  try {
    return withManagedLedgerReader(
      dataDir,
      (db) => {
        db.exec("BEGIN");
        try {
          if (typeof scope.laneId !== "string" || !scope.laneId) return undefined;
          const observation = observeControlReceipt(db, scope.requestId, scope.deviceId);
          const dispatch = readRecordedWorkerDispatch(
            dataDir,
            { deviceId: scope.deviceId, sessionId: scope.leadId },
            { sessionId: scope.sessionId, workspaceId: scope.workspaceId, id: scope.laneId },
            scope.requestId,
            db,
          );
          return {
            ...observation,
            dispatch,
            counterevidence: dispatch ?? workerDispatchCounterevidence(db, scope),
          };
        } finally {
          db.exec("ROLLBACK");
        }
      },
      "no-wait",
    );
  } catch {
    return undefined;
  }
}

function receiptOutcome({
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

/** The caller holds the same transaction that admits the hosted queue item. */
export function bindWorkerDispatchQueueItem(
  db: DatabaseSync,
  workerId: string,
  deviceId: string,
  dispatchId: string,
  workId: string,
): boolean {
  if (!ensureWorkerDispatchTable(db)) return false;
  const card = db
    .prepare(
      `SELECT request_id FROM worker_dispatches
       WHERE request_id=? AND lane_id IS NOT NULL AND worker_id=? AND device_id=? AND operation='queue-add'`,
    )
    .get(dispatchId, workerId, deviceId);
  if (!card) return false;
  db.exec(QUEUE_ITEMS);

  const existing = db
    .prepare(
      `SELECT worker_id, work_id FROM worker_dispatch_queue_items
       WHERE dispatch_id=?`,
    )
    .get(dispatchId) as { worker_id?: unknown; work_id?: unknown } | undefined;
  if (existing) return existing.worker_id === workerId && existing.work_id === workId;

  db.prepare(
    "INSERT INTO worker_dispatch_queue_items(dispatch_id,worker_id,work_id) VALUES(?,?,?)",
  ).run(dispatchId, workerId, workId);
  return true;
}

export function bindWorkerDispatchQueueSteer(
  db: DatabaseSync,
  workerId: string,
  workId: string,
  requestId: string,
): void {
  writeDispatchProjection(db, () => {
    const origin = readDispatchQueueOrigin(db, workerId, workId, {});
    const card = origin && readProjectionCard(db, origin, workerId, workId, null);
    const steer = commandForProjection(db, requestId);
    const evidence = steer && readQueueFact(steer.evidence);
    const item = readProjectionWork(db, workerId, workId)?.item;
    if (
      !origin ||
      !card ||
      !item ||
      steer?.phase !== "dispatched" ||
      steer.result !== null ||
      steer.session_id !== workerId ||
      steer.device_id !== item.deviceId ||
      steer.claim_version !== 1 ||
      evidence?.operation !== "queue-steer" ||
      evidence.workspaceId !== origin.workspaceId ||
      (evidence.queuedSubmissionId !== undefined && evidence.queuedSubmissionId !== workId)
    )
      return;
    authorizeQueueEvidenceWrite("settle", origin.requestId, String(card.request_id), [
      workerId,
      workId,
      null,
      requestId,
      origin.admission,
    ]);
    const mapped = db
      .prepare(`UPDATE worker_dispatch_queue_items SET steer_request_id=?
      WHERE dispatch_id=? AND worker_id=? AND work_id=? AND steer_request_id IS NULL`)
      .run(requestId, origin.requestId, workerId, workId);
    if (
      mapped.changes !== 1 ||
      stableJson(readProjectionCard(db, origin, workerId, workId, requestId)) !==
        stableJson(card) ||
      stableJson(commandForProjection(db, requestId)) !== stableJson(steer)
    )
      throw new Error("worker-dispatch-projection-mismatch");
    return true;
  });
}

type ProjectionOptions = {
  item?: ClaudeHostWork;
  scope?: PersonalQueueScope;
  steerRequestId?: string | null;
  observedRequestId?: string;
};

type QueueOrigin = {
  requestId: string;
  deviceId: string;
  workspaceId: string;
  leadId: string;
  laneId: string;
  source: string;
  admission: string;
  migration?: Readonly<{ key: string; requestId: string; witness: string }>;
};

function dispatchQueueRegistration(
  db: DatabaseSync,
  requestId: string,
  workerId: string,
  workspaceId: string,
  deviceId: string,
): Pick<QueueOrigin, "leadId" | "laneId" | "source"> | undefined {
  const registrations = db
    .prepare(`SELECT lead_id,lane_id,source FROM orchestration_worker_tasks
    WHERE request_id=? AND source IN ('worker-send','host-forwarded') LIMIT 2`)
    .all(requestId);
  const row = registrations[0];
  if (registrations.length) {
    if (
      registrations.length !== 1 ||
      typeof row?.lead_id !== "string" ||
      typeof row?.lane_id !== "string" ||
      typeof row.source !== "string"
    )
      return;
    return { leadId: row.lead_id, laneId: row.lane_id, source: row.source };
  }
  // Revocation can remove the pending registration before a known unsent
  // task is retired. Its original card and still-unique durable lane bind the lead.
  const lanes = db
    .prepare(`SELECT lead.session_id AS lead_id FROM orchestration_leads lead,
    json_each(lead.record,'$.lanes') lane WHERE lane.type='object'
    AND json_extract(lane.value,'$.sessionId')=? LIMIT 2`)
    .all(workerId);
  if (lanes.length !== 1 || typeof lanes[0]?.lead_id !== "string") return;
  const leadId = lanes[0].lead_id;
  const retained = db
    .prepare(`SELECT dispatch.source,dispatch.lane_id FROM worker_dispatches dispatch
    JOIN orchestration_leads lead ON lead.session_id=dispatch.lead_id
    JOIN json_each(lead.record,'$.lanes') lane ON lane.type='object'
    WHERE dispatch.request_id=? AND dispatch.worker_id=? AND dispatch.device_id=?
      AND dispatch.workspace_id=? AND dispatch.lead_id=? AND dispatch.source='worker-send'
      AND dispatch.lane_id=json_extract(lane.value,'$.id')
      AND json_extract(lead.record,'$.deviceId')=?
      AND json_extract(lane.value,'$.sessionId')=? AND json_extract(lane.value,'$.workspaceId')=?`)
    .get(requestId, workerId, deviceId, workspaceId, leadId, deviceId, workerId, workspaceId);
  if (retained?.source === "worker-send" && typeof retained.lane_id === "string")
    return { leadId, laneId: retained.lane_id, source: retained.source };
}

function readProjectionWork(db: DatabaseSync, workerId: string, workId: string) {
  const prefix = `${serialQueuePrefix}${workerId}:`;
  let found: { item: ClaudeHostWork; key: string } | undefined;
  for (const row of db
    .prepare(`SELECT session_id,record FROM claude_host_states
    WHERE session_id=? OR (session_id>=? AND session_id<? AND length(session_id)=length(?)+64)`)
    .iterate(workerId, prefix, `${prefix}\uffff`, prefix)) {
    const state = readQueueFact(typeof row.record === "string" ? row.record : null);
    if (state?.version !== 1 || !Array.isArray(state.work) || !state.work.every(isObject)) return;
    for (const item of state.work) {
      if (item.id !== workId) continue;
      if (found || item.kind !== "queue") return;
      found = { item: item as ClaudeHostWork, key: String(row.session_id) };
    }
  }
  return found;
}

function commandForProjection(db: DatabaseSync, requestId: string) {
  return db
    .prepare(`SELECT request_id,session_id,device_id,fingerprint,claim_version,phase,result,evidence
    FROM managed_commands WHERE request_id=?`)
    .get(requestId) as QueueEvidenceRow | undefined;
}

function admissionMatches(
  command: QueueEvidenceRow,
  {
    workerId,
    workId,
    deviceId,
    workspaceId,
    mode,
  }: {
    workerId: string;
    workId: string;
    deviceId: string;
    workspaceId: string;
    mode?: string;
  },
) {
  const evidence = readQueueFact(command.evidence);
  const result = readQueueFact(command.result);
  const submission = queueFact(result?.queuedSubmission);
  const scope = {
    operation: "queue-add",
    requestId: command.request_id,
    sessionId: workerId,
    deviceId,
    workspaceId,
    executionMode: evidence?.executionMode,
    runtimeBootId: evidence?.runtimeBootId,
  };
  return (
    command.claim_version === 1 &&
    command.phase === "resolved" &&
    command.session_id === workerId &&
    command.device_id === deviceId &&
    evidence?.operation === scope.operation &&
    evidence.workspaceId === workspaceId &&
    typeof evidence.executionMode === "string" &&
    (!mode || evidence.executionMode === mode) &&
    typeof evidence.runtimeBootId === "string" &&
    !!evidence.runtimeBootId &&
    !hasControlAcceptanceCounterevidence(evidence, scope) &&
    result?.accepted === true &&
    result.controlOutcome === "accepted" &&
    !hasUnconfirmedControlOutcome(result) &&
    result.completed === false &&
    result.requestId === command.request_id &&
    result.sessionId === workerId &&
    result.runtimeBootId === evidence.runtimeBootId &&
    matchesControlAttemptScope(result, scope) &&
    submission?.id === workId &&
    submission.clientUserMessageId === command.request_id &&
    submission.status === "pending" &&
    typeof submission.requestId === "string"
  );
}

function originalQueueClaims(db: DatabaseSync, workerId: string, workId: string) {
  return db
    .prepare(`SELECT request_id,session_id,device_id,fingerprint,claim_version,phase,result,evidence
    FROM managed_commands WHERE session_id=? AND CASE WHEN json_valid(evidence) AND json_valid(result)
      THEN json_extract(evidence,'$.operation')='queue-add'
        AND json_extract(result,'$.queuedSubmission.id')=? END`)
    .all(workerId, workId) as QueueEvidenceRow[];
}

function admissionIdentity(command: QueueEvidenceRow) {
  // Withdrawal may advance this root's tail in the main action. The original
  // admission result and the immutable root still have to match at projection time.
  const { queueTailV1: _advancedTail, ...evidence } = readQueueFact(command.evidence) ?? {};
  return stableJson({ ...command, evidence });
}

function readDispatchQueueOrigin(
  db: DatabaseSync,
  workerId: string,
  workId: string,
  options: ProjectionOptions,
): QueueOrigin | undefined {
  const work = options.item
    ? {
        item: options.item,
        key: options.scope?.key ?? readProjectionWork(db, workerId, workId)?.key,
      }
    : readProjectionWork(db, workerId, workId);
  const item = work?.item;
  if (
    !work ||
    item?.kind !== "queue" ||
    item.id !== workId ||
    !item.originDeviceId ||
    (options.scope && options.scope.sessionId !== workerId)
  )
    return;

  // This direction comes from the original durable receipt and the work's
  // version history. The projection mapping is not a source of admission evidence.
  const claims = originalQueueClaims(db, workerId, workId);
  const migration = item.dshQueueMigration;
  if (migration && claims.some(({ request_id }) => request_id !== migration.requestId)) return;
  const command = migration ? commandForProjection(db, migration.requestId) : claims[0];
  const evidence = command && readQueueFact(command.evidence);
  const workspaceId = evidence?.workspaceId;
  const executionMode = evidence?.executionMode;
  if (
    !command ||
    !evidence ||
    typeof workspaceId !== "string" ||
    typeof executionMode !== "string" ||
    (options.scope &&
      (options.scope.workspaceId !== workspaceId ||
        options.scope.executionMode !== executionMode)) ||
    command.device_id !== item.originDeviceId ||
    claims.length > 1 ||
    (!options.steerRequestId &&
      options.observedRequestId !== undefined &&
      options.observedRequestId !== command.request_id &&
      options.observedRequestId !== item.originRequestId)
  )
    return;

  const target = {
    sessionId: workerId,
    workspaceId,
    executionMode,
    key: work.key,
    nativeId: options.scope?.nativeId,
    historicalSettlement: true as const,
  };
  let migrationWitness: QueueOrigin["migration"];
  if (migration) {
    const nativeId = target.nativeId ?? evidence.nativeId;
    if (typeof nativeId !== "string" || !work.key || item.originRequestId !== migration.requestId)
      return;
    const recorded = journalRow(db, work.key, migration.requestId);
    if (
      !recorded ||
      (recorded.phase !== "reclaimed" && recorded.phase !== "consumed") ||
      recorded.queueId !== workId ||
      recorded.deviceId !== item.originDeviceId ||
      originalDshQueueOwner(
        db,
        { ...target, nativeId },
        migration.requestId,
        recorded.nativeItemId,
      ) !== item.originDeviceId
    )
      return;
    migrationWitness = Object.freeze({
      key: work.key,
      requestId: migration.requestId,
      witness: stableJson(recorded),
    });
  } else if (
    !admissionMatches(command, {
      workerId,
      workId,
      workspaceId,
      deviceId: item.originDeviceId,
      mode: executionMode,
    })
  )
    return;

  if (usesQueuePrivateEvidence(executionMode)) {
    const privateEvidence = readQueuePrivateEvidence(db, item, target);
    const hasPrivateRoot = Object.keys(evidence).some((key) => /^queue(?:Proof|Tail)V/u.test(key));
    if (
      privateEvidence.status === "verified"
        ? privateEvidence.root.requestId !== command.request_id
        : hasPrivateRoot || (migration && privateEvidence.status === "invalid")
    )
      return;
  }
  if (
    !migration &&
    !usesQueuePrivateEvidence(executionMode) &&
    item.originRequestId !== command.request_id &&
    item.originRequestId !== undefined
  ) {
    const edit = commandForProjection(db, item.originRequestId);
    const edited = edit && readQueueFact(edit.evidence);
    const editedItem = edit && queueFact(readQueueFact(edit.result)?.queuedSubmission);
    // A foreign queue-add as the current origin is counterevidence. Old Claude
    // drafts may predate stored edit receipts, but their O -> I admission is durable.
    if (
      edit &&
      (edit.session_id !== workerId ||
        edited?.operation !== "queue-update" ||
        edited.workspaceId !== workspaceId ||
        editedItem?.id !== workId)
    )
      return;
  }
  const registration = dispatchQueueRegistration(
    db,
    command.request_id,
    workerId,
    workspaceId,
    item.originDeviceId,
  );
  if (!registration) return;
  return {
    requestId: command.request_id,
    deviceId: item.originDeviceId,
    workspaceId,
    ...registration,
    admission: admissionIdentity(command),
    migration: migrationWitness,
  };
}

function readProjectionCard(
  db: DatabaseSync,
  { requestId, deviceId, workspaceId, leadId, laneId, source }: QueueOrigin,
  workerId: string,
  workId: string,
  steerRequestId: string | null,
) {
  return db
    .prepare(`SELECT dispatch.* FROM worker_dispatches dispatch
    JOIN worker_dispatch_queue_items item ON item.dispatch_id=dispatch.request_id
    WHERE dispatch.request_id=? AND dispatch.worker_id=? AND dispatch.device_id=?
      AND dispatch.workspace_id=? AND dispatch.lead_id=? AND dispatch.lane_id=? AND dispatch.source=?
      AND dispatch.operation='queue-add' AND item.worker_id=? AND item.work_id=?
      AND item.steer_request_id IS ?`)
    .get(
      requestId,
      workerId,
      deviceId,
      workspaceId,
      leadId,
      laneId,
      source,
      workerId,
      workId,
      steerRequestId,
    );
}

export type WorkerDispatchQueueProjection = {
  readonly workerId: string;
  readonly workId: string;
  readonly outcome: Readonly<DispatchOutcome>;
  readonly origin: Readonly<QueueOrigin>;
  readonly steerRequestId: string | null;
  readonly steer: Readonly<QueueEvidenceRow> | undefined;
  readonly card: Readonly<ReturnType<typeof readProjectionCard>>;
};

const projectionEpochs = new WeakMap<
  WorkerDispatchQueueProjection,
  { db: DatabaseSync; live: () => boolean }
>();

/** Capture the independent original admission before the main action changes the work. */
export function planWorkerDispatchQueueSettlement(
  db: DatabaseSync,
  workerId: string,
  workId: string,
  outcome: DispatchOutcome,
  options: ProjectionOptions = {},
): WorkerDispatchQueueProjection | undefined {
  if (!db.isTransaction) throw new Error("transition-permit-mismatch");
  try {
    if (!hasQueueItems(db)) return;
    const origin = readDispatchQueueOrigin(db, workerId, workId, options);
    if (!origin) return;
    const steerRequestId = options.steerRequestId ?? null;
    const steer = steerRequestId ? commandForProjection(db, steerRequestId) : undefined;
    if (steerRequestId) {
      const work = options.item ?? readProjectionWork(db, workerId, workId)?.item;
      const evidence = steer && readQueueFact(steer.evidence);
      const ack = steer && readQueueFact(steer.result);
      if (
        work?.status !== "cancelled" ||
        !steer ||
        steer.session_id !== workerId ||
        steer.device_id !== work.deviceId ||
        steer.claim_version !== 1 ||
        evidence?.operation !== "queue-steer" ||
        evidence.workspaceId !== origin.workspaceId ||
        (evidence.executionMode !== undefined && evidence.executionMode !== "claude-managed") ||
        (evidence.queuedSubmissionId !== undefined && evidence.queuedSubmissionId !== workId) ||
        (steer.result !== null &&
          hasUnconfirmedControlOutcome(ack) &&
          outcome.status !== "unknown") ||
        (ack &&
          !matchesControlAttemptScope(ack, {
            operation: "queue-steer",
            sessionId: workerId,
            requestId: steerRequestId,
            workspaceId: origin.workspaceId,
            deviceId: work.deviceId,
            runtimeBootId: evidence.runtimeBootId,
            executionMode: evidence.executionMode,
          })) ||
        (options.observedRequestId !== undefined && options.observedRequestId !== steerRequestId) ||
        stableJson(receiptOutcome({ result: steer.result, operation: "queue-steer" })) !==
          stableJson(outcome)
      )
        return;
    }
    const card = readProjectionCard(db, origin, workerId, workId, steerRequestId);
    if (!card || (card.status !== "queued" && card.status !== "unknown")) return;
    const plan = Object.freeze({
      workerId,
      workId,
      outcome: Object.freeze({ ...outcome }),
      origin: Object.freeze(origin),
      steerRequestId,
      steer: steer && Object.freeze({ ...steer }),
      card: Object.freeze({ ...card }),
    });
    projectionEpochs.set(plan, { db, live: captureManagedWriteEpoch(db) });
    return plan;
  } catch (error) {
    if (!db.isTransaction) throw error;
  }
}

function projectionStillOwnsCard(
  db: DatabaseSync,
  plan: WorkerDispatchQueueProjection,
  card: WorkerDispatchQueueProjection["card"],
) {
  const { origin, workerId, workId, steerRequestId, steer } = plan;
  const command = commandForProjection(db, origin.requestId);
  const contenders = originalQueueClaims(db, workerId, workId);
  const registration = dispatchQueueRegistration(
    db,
    origin.requestId,
    workerId,
    origin.workspaceId,
    origin.deviceId,
  );
  return (
    command &&
    admissionIdentity(command) === origin.admission &&
    contenders.every(({ request_id }) => request_id === origin.requestId) &&
    (origin.migration
      ? stableJson(journalRow(db, origin.migration.key, origin.migration.requestId)) ===
        origin.migration.witness
      : contenders.length === 1) &&
    registration?.leadId === origin.leadId &&
    registration.laneId === origin.laneId &&
    registration.source === origin.source &&
    (!steerRequestId ||
      stableJson(commandForProjection(db, steerRequestId)) === stableJson(steer)) &&
    stableJson(readProjectionCard(db, origin, workerId, workId, steerRequestId)) ===
      stableJson(card)
  );
}

function writeDispatchProjection<T>(db: DatabaseSync, write: () => T): T | undefined {
  db.exec("SAVEPOINT worker_dispatch_projection");
  try {
    const changes = db.prepare("SELECT total_changes() AS writes");
    const before = changes.get()?.writes;
    const result = write();
    const after = changes.get()?.writes;
    // SQLite's statement count omits trigger effects. The optional action has
    // permission for one row, including when a trigger touches another object.
    if (typeof before !== "number" || after !== before + (result ? 1 : 0))
      throw new Error("worker-dispatch-projection-mismatch");
    db.exec("RELEASE worker_dispatch_projection");
    return result;
  } catch (error) {
    // SQLite can fail after writing part of a statement. Roll back the optional
    // projection without discarding the queue operation that owns it.
    if (!db.isTransaction) throw error;
    db.exec("ROLLBACK TO worker_dispatch_projection; RELEASE worker_dispatch_projection");
  }
}

/** Optional effect. A failed projection rolls back only its own write. */
export function commitWorkerDispatchQueueSettlement(
  db: DatabaseSync,
  plan: WorkerDispatchQueueProjection | undefined,
): { lead_id: string } | undefined {
  if (!plan) return;
  const epoch = projectionEpochs.get(plan);
  if (epoch?.db !== db || !epoch.live()) return;
  projectionEpochs.delete(plan);
  return writeDispatchProjection(db, () => {
    const { origin, card, outcome } = plan;
    const reason = outcome.reason ?? null;
    if (
      !card ||
      !projectionStillOwnsCard(db, plan, card) ||
      (card.status === outcome.status && card.reason === reason && card.observed_receipt === 1)
    )
      return;
    const next = { ...card, status: outcome.status, reason, observed_receipt: 1 };
    authorizeQueueEvidenceWrite("settle", origin.requestId, String(card.request_id), [
      card,
      next,
      plan.workId,
      plan.steerRequestId,
      origin.admission,
    ]);
    const settled = db
      .prepare(`UPDATE worker_dispatches SET status=?,reason=?,observed_receipt=1
      WHERE request_id=? AND worker_id=? AND lane_id=? AND device_id=? AND workspace_id=? AND lead_id=?
        AND operation='queue-add' AND source=? AND status=? AND reason IS ? AND observed_receipt=?
        AND EXISTS (SELECT 1 FROM worker_dispatch_queue_items WHERE dispatch_id=? AND worker_id=?
          AND work_id=? AND steer_request_id IS ?)`)
      .run(
        outcome.status,
        reason,
        origin.requestId,
        plan.workerId,
        origin.laneId,
        origin.deviceId,
        origin.workspaceId,
        origin.leadId,
        origin.source,
        card.status!,
        card.reason!,
        card.observed_receipt!,
        origin.requestId,
        plan.workerId,
        plan.workId,
        plan.steerRequestId,
      );
    // This exact card and relation are the only allowed after-image. The
    // savepoint's write count also excludes edits to any other evidence row.
    if (
      settled.changes !== 1 ||
      stableJson(
        readProjectionCard(db, origin, plan.workerId, plan.workId, plan.steerRequestId),
      ) !== stableJson(next)
    )
      throw new Error("worker-dispatch-projection-mismatch");
    return { lead_id: origin.leadId };
  });
}

const changedListeners = new Map<string, Set<(leadId: string) => void>>();

export function notifyWorkerDispatchHistory(dataDir: string, leadId: string): void {
  for (const changed of changedListeners.get(dataDir) ?? []) {
    try {
      changed(leadId);
    } catch {
      // The host has already committed the queue operation.
    }
  }
}
export const workerTaskRegistrationFailure = {
  accepted: false,
  controlOutcome: REMOTE_CONTROL_OUTCOMES.notDispatched,
  reason: REMOTE_ERROR_CODES.workerTaskRegistrationFailed,
} as const;

/** This ledger is a history projection. Bookkeeping never changes a dispatch or its receipt. */
export class WorkerDispatchLedger {
  #unsubscribe: () => void;
  #cursor = "";

  constructor(
    private readonly registry: LeadRegistry,
    private readonly changed?: (leadId: string) => void,
  ) {
    const { dataDir } = registry;
    this.#unsubscribe = observeManagedCommandResolutions(dataDir, (id) => this.readReceipt(id));
    if (changed) {
      const listeners = changedListeners.get(dataDir) ?? new Set();
      listeners.add(changed);
      changedListeners.set(dataDir, listeners);
    }
    reconcileWorkerUnknownStates(dataDir);
    this.reconcile();
  }

  registerTask(
    lead: Lead,
    worker: Lane,
    request: { requestId: string; operation: DispatchOperation; text: string },
    title: string | undefined,
    bodyLength: number,
    delivery: WorkerRoleDelivery | undefined,
    revalidateReview?: () => void,
  ) {
    const source = revalidateReview ? "host-forwarded" : "worker-send";
    let fresh: boolean;
    try {
      revalidateReview?.();
      fresh = this.registry.rememberWorkerTask(
        lead.sessionId,
        worker.id,
        request.requestId,
        title,
        source,
        delivery,
      );
    } catch {
      return undefined;
    }
    const remember = () => this.#remember(lead, worker, request, title, bodyLength, source);
    return Object.assign(remember, {
      dispatch: (run: () => Promise<unknown>) =>
        fresh
          ? withUnsentWorkerTask(
              {
                requestId: request.requestId,
                leadId: lead.sessionId,
                laneId: worker.id,
                sessionId: worker.sessionId,
                workspaceId: worker.workspaceId,
                source,
              },
              run,
            )
          : run(),
    });
  }

  #remember(
    lead: Pick<Lead, "sessionId" | "deviceId">,
    worker: Lane,
    request: { requestId: string; operation: DispatchOperation; text: string },
    title: string | undefined,
    bodyLength: number,
    source: "worker-send" | "host-forwarded",
  ): boolean {
    return (
      this.#write((db) => {
        beginManagedLedgerWrite(db);
        try {
          if (!ensureWorkerDispatchTable(db))
            throw new Error("worker-dispatch-lane-schema-missing");
          const inserted = db
            .prepare(
              `INSERT INTO worker_dispatches(
            request_id,lead_id,lane_id,worker_id,workspace_id,device_id,operation,source,label,role,title,
            body_start,body_fingerprint,status
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'unknown')
          ON CONFLICT(request_id) DO UPDATE SET lane_id=excluded.lane_id, device_id=excluded.device_id,
            operation=excluded.operation, body_start=excluded.body_start,
            body_fingerprint=excluded.body_fingerprint, status='unknown', reason=NULL,
            observed_receipt=0
          WHERE worker_dispatches.source='host-forwarded' AND excluded.source='host-forwarded'
            AND worker_dispatches.status='not-dispatched' AND worker_dispatches.lead_id=excluded.lead_id
            AND worker_dispatches.lane_id=excluded.lane_id
            AND worker_dispatches.worker_id=excluded.worker_id AND worker_dispatches.workspace_id=excluded.workspace_id`,
            )
            .run(
              request.requestId,
              lead.sessionId,
              worker.id,
              worker.sessionId,
              worker.workspaceId,
              lead.deviceId,
              request.operation,
              source,
              worker.name,
              worker.role?.label ?? null,
              title ?? null,
              request.text.length - bodyLength,
              createHash("sha256")
                .update(request.text.replaceAll("\r\n", "\n").trim())
                .digest("hex"),
            );
          if (inserted.changes !== 1) throw new Error("worker-dispatch-lane-mismatch");
          // This table's rowid orders inserts even when several dispatches share a clock tick.
          const pruned = db
            .prepare(
              `DELETE FROM worker_dispatches WHERE rowid IN (
              SELECT rowid FROM worker_dispatches WHERE lead_id=? AND status<>'unknown'
              ORDER BY rowid DESC LIMIT -1 OFFSET ?
            )`,
            )
            .run(lead.sessionId, MAX_DISPATCHES_PER_LEAD);
          db.exec("COMMIT");
          return {
            ok: true,
            ...(pruned.changes > 0 && { lead_id: lead.sessionId }),
          };
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      }, true) !== undefined
    );
  }

  initial(
    request: { requestId: string; operation: DispatchOperation },
    result: { controlOutcome: "accepted" | "not-dispatched" | "unknown"; reason?: string },
    ackStatus: unknown,
  ): void {
    const waitingForOwner = ackStatus === "waiting-for-owner";
    this.#outcome(
      request.requestId,
      {
        status:
          result.controlOutcome === "accepted"
            ? waitingForOwner || ackStatus === "queued" || request.operation === "queue-add"
              ? "queued"
              : "sent"
            : result.controlOutcome,
        reason: waitingForOwner
          ? REMOTE_ERROR_CODES.codexWaitingForOwner
          : parseRemoteErrorCode(result.reason),
      },
      false,
    );
  }

  hasUnknown(leadId: string, workerId: string, laneId?: string): boolean {
    return hasUnknownWorkerDispatch(this.registry.dataDir, leadId, workerId, laneId);
  }

  started(workerId: string, requestId: string, workId?: string): void {
    const owner = this.registry.leadOfLane(workerId);
    if (!owner) return;
    if (workId) {
      this.#write((db) =>
        this.#projectQueue(
          db,
          workerId,
          workId,
          { status: "sent" },
          {
            observedRequestId: requestId,
          },
        ),
      );
      return;
    }
    this.#write(
      (db) =>
        db
          .prepare(
            `UPDATE worker_dispatches SET status='sent',reason=NULL
        WHERE request_id=? AND lead_id=? AND lane_id=? AND worker_id=? AND status IN ('queued','unknown')
          AND NOT (status='unknown' AND observed_receipt=1)
        RETURNING lead_id`,
          )
          .get(requestId, owner.lead.sessionId, owner.lane.id, workerId) as
          | { lead_id: string }
          | undefined,
    );
  }

  removeLead(leadId: string): void {
    this.#write((db) => {
      db.prepare("DELETE FROM worker_dispatches WHERE lead_id=?").run(leadId);
    });
  }

  readReceipt(requestId: string): void {
    this.#reconcile((db) => {
      const queueItems = hasQueueItems(db);
      const mapped = queueItems
        ? db
            .prepare("SELECT dispatch_id FROM worker_dispatch_queue_items WHERE steer_request_id=?")
            .get(requestId)
        : undefined;
      return db
        .prepare(`${receiptQuery(queueItems)} AND dispatch.request_id=? AND command.request_id=?`)
        .all(mapped?.dispatch_id ?? requestId, requestId);
    });
  }

  reconcile(): void {
    const rows = this.#reconcile((db) =>
      db
        .prepare(
          `${receiptQuery(hasQueueItems(db))} AND dispatch.request_id>? ORDER BY dispatch.request_id LIMIT ?`,
        )
        .all(this.#cursor, READ_BATCH),
    );
    this.#cursor = rows?.length === READ_BATCH ? rows.at(-1)!.request_id : "";
  }

  close(): void {
    this.#unsubscribe();
    const { dataDir } = this.registry;
    const listeners = changedListeners.get(dataDir);
    if (this.changed) listeners?.delete(this.changed);
    if (!listeners?.size) changedListeners.delete(dataDir);
  }

  #reconcile(read: (db: DatabaseSync) => unknown[]): DispatchReceipt[] | undefined {
    try {
      const rows = withManagedLedgerReader(this.registry.dataDir, read) as DispatchReceipt[] | null;
      if (!rows) return;
      for (const row of rows) {
        const outcome = receiptOutcome(row);
        if (!outcome) continue;
        const { worker_id: workerId, steer_request_id: steerRequestId, work_id: workId } = row;
        if (steerRequestId && workId) {
          this.#write((db) =>
            this.#projectQueue(db, workerId, workId, outcome, { steerRequestId }),
          );
        } else
          this.#outcome(
            row.request_id,
            outcome,
            true,
            !!workId && outcome.status === "queued",
            row,
          );
      }
      return rows;
    } catch {
      // Compatibility: Older ledgers have no dispatch projection table.
      // An unreadable receipt proves no outcome.
    }
  }

  #projectQueue(
    db: DatabaseSync,
    workerId: string,
    workId: string,
    outcome: DispatchOutcome,
    options: ProjectionOptions,
  ) {
    beginManagedLedgerWrite(db);
    try {
      const plan = planWorkerDispatchQueueSettlement(db, workerId, workId, outcome, options);
      const result = commitWorkerDispatchQueueSettlement(db, plan);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  }

  #outcome(
    requestId: string,
    { status, reason }: DispatchOutcome,
    fromReceipt: boolean,
    mappedAdmission = false,
    receipt?: DispatchReceipt,
  ): void {
    // A mapped add acknowledges queue admission. A later dispatch observation wins.
    const observedReceipt = status === "unknown" ? 1 : Number(fromReceipt);
    const apply = (db: DatabaseSync) =>
      db
        .prepare(
          `UPDATE worker_dispatches SET status=?,reason=?,observed_receipt=?
        WHERE request_id=? AND lane_id IS NOT NULL
          AND (? IS NULL OR lane_id=?) AND status IN ('queued','unknown')
          AND (?=1 OR observed_receipt=0)
          AND NOT (status='unknown' AND observed_receipt=1)
          AND (status<>? OR reason IS NOT ? OR observed_receipt<?)
        RETURNING lead_id`,
        )
        .get(
          status,
          reason ?? null,
          observedReceipt,
          requestId,
          receipt?.lane_id ?? null,
          receipt?.lane_id ?? null,
          observedReceipt,
          status,
          reason ?? null,
          observedReceipt,
        ) as { lead_id: string } | undefined;
    this.#write((db) => {
      if (!receipt || (status !== "not-dispatched" && !receipt.work_id)) return apply(db);
      beginManagedLedgerWrite(db);
      try {
        const current = db
          .prepare(
            `${receiptQuery(hasQueueItems(db))} AND dispatch.request_id=? AND command.request_id=?`,
          )
          .get(requestId, requestId);
        const counterevidence =
          status === "not-dispatched"
            ? workerDispatchCounterevidence(db, {
                requestId,
                sessionId: receipt.worker_id,
                deviceId: receipt.device_id,
                leadId: receipt.lead_id,
                laneId: receipt.lane_id ?? undefined,
              })
            : undefined;
        const valid =
          current?.result === receipt.result &&
          current.operation === receipt.operation &&
          current.worker_id === receipt.worker_id &&
          current.lane_id === receipt.lane_id &&
          current.lead_id === receipt.lead_id &&
          current.device_id === receipt.device_id &&
          current.work_id === receipt.work_id &&
          current.steer_request_id === receipt.steer_request_id &&
          (!counterevidence ||
            (!counterevidence.started && !hasQueueCounterevidence(counterevidence.queue)));
        let updated;
        if (valid && receipt.work_id) {
          const plan = planWorkerDispatchQueueSettlement(
            db,
            receipt.worker_id,
            receipt.work_id,
            { status, reason },
            { observedRequestId: requestId },
          );
          // A mapped admission is merely a queued acknowledgement. It cannot
          // undo uncertainty already observed for the native attempt.
          if (
            plan?.origin.requestId === requestId &&
            !(plan.card?.status === "unknown" && plan.card.observed_receipt === 1)
          )
            updated = commitWorkerDispatchQueueSettlement(db, plan);
        } else if (valid) updated = apply(db);
        db.exec("COMMIT");
        return updated;
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
    });
  }

  #write<T>(action: (db: DatabaseSync) => T, create = false): T | undefined {
    try {
      const db = openManagedLedger(this.registry.dataDir, create, 100);
      if (!db) return;
      let updated: T;
      try {
        updated = action(db);
      } finally {
        db.close();
      }
      if (isObject(updated) && typeof updated.lead_id === "string") this.changed?.(updated.lead_id);
      return updated;
    } catch {
      // The provider's control and raw history stay available if the projection cannot be saved.
    }
  }
}

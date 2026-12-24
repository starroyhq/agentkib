import { authorizeQueueEvidenceWrite } from "../sessions/queue-evidence-commit";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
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
import type { Lane, LaneAgent, Lead, LeadRegistry } from "../orchestration-registry";
import { hasWorkerTasksTable, withUnsentWorkerTask } from "../orchestration-turn-sources";
import { isObject } from "../orchestration-worker-state";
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

export type DispatchOperation = "send" | "steer" | "queue-add";
type DispatchOutcome = { status: WorkerDispatchStatus; reason?: RemoteErrorCode };
type DispatchReceipt = {
  request_id: string;
  operation: DispatchOperation | "queue-steer";
  result: string | null;
  worker_id: string;
  lead_id: string;
  device_id: string;
  work_id: string | null;
  steer_request_id: string | null;
};

const TABLE = `
  CREATE TABLE IF NOT EXISTS worker_dispatches (
    request_id TEXT PRIMARY KEY, lead_id TEXT NOT NULL, worker_id TEXT NOT NULL,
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

function receiptQuery(queueItems: boolean): string {
  const steer = queueItems ? "item.steer_request_id" : "NULL";
  const operation = `CASE WHEN ${steer} IS NULL THEN dispatch.operation ELSE 'queue-steer' END`;
  return `
  SELECT dispatch.request_id, dispatch.worker_id, dispatch.lead_id, dispatch.device_id,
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
  lane: Pick<Lane, "sessionId" | "workspaceId"> & { id?: string },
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
    const row = db
      .prepare(`SELECT operation, source, status, lead_id, worker_id, workspace_id, device_id
        FROM worker_dispatches WHERE request_id=?`)
      .get(requestId) as StoredWorkerDispatch | undefined;
    if (!row) return { dispatch: null };
    if (
      (lead.sessionId !== undefined && row.lead_id !== lead.sessionId) ||
      row.worker_id !== lane.sessionId ||
      row.workspace_id !== lane.workspaceId ||
      row.device_id !== lead.deviceId
    )
      return {};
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
        status: row.status,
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

function receiptOutcome({ result, operation }: DispatchReceipt): DispatchOutcome | undefined {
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
): void {
  try {
    if (
      !db
        .prepare(
          `SELECT 1 FROM worker_dispatches
         WHERE request_id=? AND worker_id=? AND device_id=? AND operation='queue-add'`,
        )
        .get(dispatchId, workerId, deviceId)
    )
      return;
    db.exec(QUEUE_ITEMS);
    db.prepare(
      "INSERT INTO worker_dispatch_queue_items(dispatch_id,worker_id,work_id) VALUES(?,?,?)",
    ).run(dispatchId, workerId, workId);
  } catch {
    // Missing projection evidence must not block queue admission.
  }
}

export function bindWorkerDispatchQueueSteer(
  db: DatabaseSync,
  workerId: string,
  workId: string,
  requestId: string,
): void {
  try {
    db.prepare(
      "UPDATE worker_dispatch_queue_items SET steer_request_id=? WHERE worker_id=? AND work_id=? AND steer_request_id IS NULL",
    ).run(requestId, workerId, workId);
  } catch {
    // Compatibility: Older queues have no dispatch item mapping.
  }
}

/** The caller has verified the current queue item or its exact steer receipt. */
export function settleWorkerDispatchQueueItem(
  db: DatabaseSync,
  workerId: string,
  workId: string,
  outcome: DispatchOutcome,
  steerRequestId: string | null = null,
): { lead_id: string } | undefined {
  db.exec("SAVEPOINT worker_dispatch_projection");
  try {
    const reason = outcome.reason ?? null;
    authorizeQueueEvidenceWrite("settle", workerId, workerId, [workId, steerRequestId, outcome]);
    const settled = db
      .prepare(
        `UPDATE worker_dispatches SET status=?,reason=?,observed_receipt=1
        WHERE request_id=(SELECT dispatch_id FROM worker_dispatch_queue_items
          WHERE worker_id=? AND work_id=? AND steer_request_id IS ?)
          AND worker_id=? AND status IN ('queued','unknown')
          AND (status<>? OR reason IS NOT ? OR observed_receipt=0)
        RETURNING lead_id`,
      )
      .get(
        outcome.status,
        reason,
        workerId,
        workId,
        steerRequestId,
        workerId,
        outcome.status,
        reason,
      ) as { lead_id: string } | undefined;
    db.exec("RELEASE worker_dispatch_projection");
    return settled;
  } catch (error) {
    // SQLite can fail after writing part of a statement. Roll back the optional
    // projection without discarding the queue operation that owns it.
    if (!db.isTransaction) throw error;
    db.exec("ROLLBACK TO worker_dispatch_projection; RELEASE worker_dispatch_projection");
  }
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
  ): void {
    this.#write((db) => {
      beginManagedLedgerWrite(db);
      try {
        db.exec(TABLE);
        db.prepare(
          `INSERT INTO worker_dispatches(
            request_id,lead_id,worker_id,workspace_id,device_id,operation,source,label,role,title,
            body_start,body_fingerprint,status
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'unknown')
          ON CONFLICT(request_id) DO UPDATE SET device_id=excluded.device_id,
            operation=excluded.operation, body_start=excluded.body_start,
            body_fingerprint=excluded.body_fingerprint, status='unknown', reason=NULL,
            observed_receipt=0
          WHERE worker_dispatches.source='host-forwarded' AND excluded.source='host-forwarded'
            AND worker_dispatches.status='not-dispatched' AND worker_dispatches.lead_id=excluded.lead_id
            AND worker_dispatches.worker_id=excluded.worker_id AND worker_dispatches.workspace_id=excluded.workspace_id`,
        ).run(
          request.requestId,
          lead.sessionId,
          worker.sessionId,
          worker.workspaceId,
          lead.deviceId,
          request.operation,
          source,
          worker.name,
          worker.role?.label ?? null,
          title ?? null,
          request.text.length - bodyLength,
          createHash("sha256").update(request.text.replaceAll("\r\n", "\n").trim()).digest("hex"),
        );
        // This table's rowid orders inserts even when several dispatches share a clock tick.
        const pruned = db
          .prepare(
            `DELETE FROM worker_dispatches WHERE rowid IN (
              SELECT rowid FROM worker_dispatches WHERE lead_id=?
              ORDER BY rowid DESC LIMIT -1 OFFSET ?
            )`,
          )
          .run(lead.sessionId, MAX_DISPATCHES_PER_LEAD);
        db.exec("COMMIT");
        if (pruned.changes) return { lead_id: lead.sessionId };
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }, true);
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

  started(workerId: string, requestId: string, workId?: string): void {
    if (workId) {
      this.#write((db) => settleWorkerDispatchQueueItem(db, workerId, workId, { status: "sent" }));
      return;
    }
    this.#write(
      (db) =>
        db
          .prepare(
            `UPDATE worker_dispatches SET status='sent',reason=NULL
        WHERE request_id=? AND worker_id=? AND status IN ('queued','unknown')
        RETURNING lead_id`,
          )
          .get(requestId, workerId) as { lead_id: string } | undefined,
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
            settleWorkerDispatchQueueItem(db, workerId, workId, outcome, steerRequestId),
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

  #outcome(
    requestId: string,
    { status, reason }: DispatchOutcome,
    fromReceipt: boolean,
    mappedAdmission = false,
    receipt?: DispatchReceipt,
  ): void {
    // A mapped add acknowledges queue admission. A later dispatch observation wins.
    const apply = (db: DatabaseSync) =>
      db
        .prepare(
          `UPDATE worker_dispatches SET status=?,reason=?,observed_receipt=?
        WHERE request_id=? AND status IN ('queued','unknown')
          AND (?=1 OR observed_receipt=0)
          AND NOT (?=1 AND status='unknown' AND observed_receipt=1)
          AND (status<>? OR reason IS NOT ? OR observed_receipt<?)
        RETURNING lead_id`,
        )
        .get(
          status,
          reason ?? null,
          Number(fromReceipt),
          requestId,
          Number(fromReceipt),
          Number(mappedAdmission),
          status,
          reason ?? null,
          Number(fromReceipt),
        ) as { lead_id: string } | undefined;
    this.#write((db) => {
      if (status !== "not-dispatched" || !receipt) return apply(db);
      beginManagedLedgerWrite(db);
      try {
        const current = db
          .prepare(
            `${receiptQuery(hasQueueItems(db))} AND dispatch.request_id=? AND command.request_id=?`,
          )
          .get(requestId, requestId);
        const { started, queue } = workerDispatchCounterevidence(db, {
          requestId,
          sessionId: receipt.worker_id,
          deviceId: receipt.device_id,
          leadId: receipt.lead_id,
        });
        const updated =
          current?.result === receipt.result &&
          current.operation === receipt.operation &&
          current.worker_id === receipt.worker_id &&
          current.lead_id === receipt.lead_id &&
          current.device_id === receipt.device_id &&
          !started &&
          !hasQueueCounterevidence(queue)
            ? apply(db)
            : undefined;
        db.exec("COMMIT");
        return updated;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    });
  }

  #write(action: (db: DatabaseSync) => { lead_id: string } | void, create = false): void {
    try {
      const db = openManagedLedger(this.registry.dataDir, create, 100);
      if (!db) return;
      let updated: { lead_id: string } | void;
      try {
        updated = action(db);
      } finally {
        db.close();
      }
      if (updated) this.changed?.(updated.lead_id);
    } catch {
      // The provider's control and raw history stay available if the projection cannot be saved.
    }
  }
}

import type { DatabaseSync } from "node:sqlite";
import type { ClaudeHostWork } from "../agents/claude/claude-host-state-record";
import { authorizeQueueEvidenceWrite } from "../sessions/queue-evidence-commit";
import { captureManagedWriteEpoch } from "../managed/managed-write-epoch";
import { isObject } from "../orchestration-worker-state";
import { stableJson } from "../sessions/control-fingerprint";
import { journalRow, originalDshQueueOwner } from "../sessions/dsh-queue-origin";
import type { PersonalQueueScope } from "../sessions/personal-queue-attempt-facts";
import { queueFact, readQueueFact, type QueueEvidenceRow } from "../sessions/queue-evidence-row";
import {
  readQueuePrivateEvidence,
  usesQueuePrivateEvidence,
} from "../sessions/queue-private-evidence";
import { serialQueuePrefix } from "../sessions/serial-queue-requests";
import {
  hasControlAcceptanceCounterevidence,
  hasUnconfirmedControlOutcome,
  matchesControlAttemptScope,
} from "../sessions/control-attempt-facts";
import {
  ensureWorkerDispatchTable,
  hasQueueItems,
  WORKER_DISPATCH_QUEUE_ITEMS as QUEUE_ITEMS,
  type DispatchOperation,
  type DispatchOutcome,
  receiptOutcome,
} from "./worker-dispatch-types";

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

export type ProjectionOptions = {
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
// Compatibility: Older ledgers have no dispatch projection table.
/* write-port: worker-dispatch-projection */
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

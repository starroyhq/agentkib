import {
  registerQueueWithdrawalAuthority,
  registerQueueSettlementAuthority,
  queueSettlementSubject,
  type QueueSettlementPermit,
} from "./queue-settlement-permit";
import {
  readQueuePrivateEvidence,
  synchronousQueueRefusalProof,
  usesQueuePrivateEvidence,
} from "./queue-private-evidence";
import { isHeldAgyDraft, queueReportCustody, queueWorkLifecycle } from "./agy-legacy-queue-hold";
import { observeAttempt, permits } from "./evidence-adjudication";
import { consumeTransitionPermit, transitionAuthority } from "./transition-authority";
import { stableJson } from "./control-fingerprint";
import {
  queueIdsAvailable,
  queueEvidenceSnapshot,
  queueSuccessorUnclaimed,
} from "./queue-evidence-snapshot";
import { scheduleRejection, scheduleRejectionReason } from "../schedule-rejection";
import { withManagedLedgerReader } from "../managed-ledger";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { readQueueCommitPreimage, type QueueCommitPreimage } from "./queue-commit-preimage";
import {
  type QueuedLeadReport,
  type QueuedLeadReportAuthority,
} from "../orchestration/queued-lead-report";
import {
  agyQueuedReportHasHold,
  agyQueuedReportIsFrozen,
  hasAgyQueuedReport,
} from "../orchestration/agy-report-custody";
import { REMOTE_CONTROL_OUTCOMES, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { requeueUnwrittenAttempt } from "./queue-dispatch-attempt";
import {
  ownsSerialQueueItem,
  serialPersonalQueueIsVerified,
  serialQueueReplacementIsVerifiable,
  type PersonalQueueScope,
} from "./personal-queue-attempt-facts";
import type { ClaudeHostState, ClaudeHostWork } from "../agents/claude/claude-host-state";
import { finishControlReceiptInTransaction } from "./control-receipts";
import { hasControlRefusalCounterevidence } from "./control-attempt-facts";

import {
  belongsToScheduledSend,
  replacementDispatchId,
  scheduledSendFingerprint,
  type ScheduledSend,
  type ScheduledSendClaim,
} from "./scheduled-send-proof";
import type { ScheduledSourceProof } from "./control-claim-observation";
export { queuedSendRequest, scheduledSendFingerprint } from "./scheduled-send-proof";

const authorizeQueueRefusedWithdrawal = registerQueueWithdrawalAuthority();
const bindQueueSettlementPermit = registerQueueSettlementAuthority();

export function activeSerialQueueKeys(
  dataDir: string,
  prefix: string,
  statuses: readonly string[],
): string[] {
  return (
    withManagedLedgerReader(dataDir, (db) => {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='claude_host_states'").get())
        return [];
      return db
        .prepare(`
      SELECT session_id FROM claude_host_states
      WHERE session_id >= ? AND session_id < ?
        AND CASE WHEN json_valid(record) THEN EXISTS (
          SELECT 1 FROM json_each(record, '$.work') AS item
          WHERE CASE WHEN item.type = 'object'
            THEN json_extract(item.value, '$.status') IN (${statuses.map(() => "?").join(",")})
          END
        ) END`)
        .all(prefix, `${prefix}\uffff`, ...statuses)
        .map(({ session_id }) => String(session_id));
    }) ?? []
  );
}

export function isActionPause(state: Pick<ClaudeHostState, "paused" | "reason">): boolean {
  return (
    state.paused &&
    state.reason !== "authorization-changed" &&
    scheduleRejection(state.reason, REMOTE_CONTROL_OUTCOMES.notDispatched) === "user-action"
  );
}

export function clearResolvedPause(state: ClaudeHostState): void {
  // Resolving a setting or an uncertain native attempt still leaves the person's stop in force.
  state.paused = state.userScheduleStopped === true;
  state.reason = state.paused ? "cancelled" : null;
}

export function serialQueueItemMayAdvance(
  database: DatabaseSync,
  work: readonly ClaudeHostWork[],
  item: ClaudeHostWork,
  scope: PersonalQueueScope,
  facts?: ReturnType<typeof queueEvidenceSnapshot>,
): boolean {
  return (
    item.dshQueueMigration?.cursor !== null &&
    serialPersonalQueueIsVerified(database, work, item, scope, facts) &&
    (scope.executionMode !== "antigravity-acp-managed" ||
      (transitionAuthority({
        kind: "queue-lifecycle",
        action: "advance",
        lifecycle: queueWorkLifecycle(database, work, item, scope, facts),
      }).effect === "allow" &&
        !agyQueuedReportIsFrozen(database, scope.sessionId, item.id, item.originRequestId) &&
        (!item.originRequestId ||
          !hasAgyQueuedReport(database, scope.sessionId, item.id, item.originRequestId) ||
          !agyQueuedReportHasHold(database, scope.sessionId, item.originRequestId))))
  );
}

export function serialPendingOriginsVerified(
  database: DatabaseSync,
  state: ClaudeHostState,
  scope: PersonalQueueScope,
): boolean {
  const pending = state.work.filter(({ status }) => status === "pending");
  if (!pending.length) return true;
  const facts = queueEvidenceSnapshot(database, state.work, scope);
  return pending.every(
    (item) =>
      serialQueueItemMayAdvance(database, state.work, item, scope, facts) ||
      isHeldAgyDraft(database, state.work, item, scope, facts),
  );
}

export function workerQueuePause(state: ClaudeHostState | null) {
  if (!state?.paused) return;
  return {
    paused: true,
    reason: state.reason === "user-paused" || state.reason === "cancelled" ? "user" : "system",
    requiresResume: true,
    canQueue: false,
  } as const;
}

export function serialSubmission(item: ClaudeHostWork) {
  return {
    id: item.id,
    requestId: item.requestId,
    clientUserMessageId: item.originRequestId,
    status: item.status,
  };
}

export function sameQueuedDispatchAttempt(item: ClaudeHostWork, expected: ClaudeHostWork) {
  return (
    item.id === expected.id &&
    item.kind === expected.kind &&
    item.requestId === expected.requestId &&
    item.deviceId === expected.deviceId &&
    item.originRequestId === expected.originRequestId &&
    item.originDeviceId === expected.originDeviceId &&
    item.editedByDeviceId === expected.editedByDeviceId &&
    item.requiresAttachments === expected.requiresAttachments &&
    item.createdAt === expected.createdAt &&
    isDeepStrictEqual(item.workerReportIds, expected.workerReportIds) &&
    isDeepStrictEqual(item.workerReview, expected.workerReview) &&
    isDeepStrictEqual(item.input, expected.input) &&
    isDeepStrictEqual(item.dshQueueMigration, expected.dshQueueMigration)
  );
}

function readScheduledClaim(database: DatabaseSync, requestId: string) {
  const row = database
    .prepare(`SELECT session_id,device_id,fingerprint,claim_version,phase,result,evidence
      FROM managed_commands WHERE request_id=?`)
    .get(requestId);
  return row && ({ ...row } as ScheduledSendClaim);
}

function requireQueueResume(state: ClaudeHostState, reason: string) {
  if (!state.paused) state.reason = reason;
  state.paused = true;
  state.queueResumeRequired = true;
}

export function releaseSerialQueueItem(
  state: ClaudeHostState,
  original: ClaudeHostWork,
  sending: boolean,
) {
  const item = state.work.find((work) => sameQueuedDispatchAttempt(work, original));
  if (!item) return;
  if (!sending) {
    if (item.status === "claimed") item.status = "pending";
    return;
  }
  if (item.status === "claimed" || item.status === "pending") {
    item.status = "unknown";
    requireQueueResume(state, REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
  }
}

export function recordQueueDispatchPause(
  state: ClaudeHostState,
  rejection: ReturnType<typeof scheduleRejection>,
  reason: unknown,
  codexRefusal: boolean,
  heldByLead: boolean,
) {
  if (
    state.paused ||
    (heldByLead && rejection !== "unknown" && reason === REMOTE_ERROR_CODES.delegationPaused) ||
    (!codexRefusal && rejection === "transient")
  )
    return false;
  state.paused = true;
  state.reason =
    rejection === "unknown"
      ? REMOTE_ERROR_CODES.controlOutcomeUnconfirmed
      : scheduleRejectionReason(reason);
  return true;
}

export const unconfirmedScheduleDispatch = {
  accepted: false,
  controlOutcome: "unknown",
  reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
} as const;

function parseObject(value: string | null): Record<string, unknown> | undefined {
  if (value === null) return;
  try {
    const decoded: unknown = JSON.parse(value);
    if (typeof decoded === "object" && decoded !== null && !Array.isArray(decoded))
      return decoded as Record<string, unknown>;
  } catch {
    // A malformed receipt cannot prove an unwritten attempt.
  }
}

export function scheduledAcpWriteFacts(
  database: DatabaseSync,
  request: ScheduledSend,
  { workspaceId, executionMode, key, nativeId }: Omit<PersonalQueueScope, "sessionId">,
  registrationObserved: boolean,
  state: ClaudeHostState,
  item: ClaudeHostWork,
) {
  const queueScope = { key, sessionId: request.sessionId, nativeId, workspaceId, executionMode };
  const H = serialQueueItemMayAdvance(database, state.work, item, queueScope) ? "P" : "X";
  const row = readScheduledClaim(database, request.requestId);
  const { operation, deviceId, expectedRevision } = request;
  const scope = { operation, deviceId, expectedRevision, workspaceId, executionMode };
  const evidence = row && parseObject(row.evidence);
  const versioned = readQueuePrivateEvidence(database, item, queueScope);
  const G = row
    ? row.phase === "prepared" &&
      (versioned.status === "legacy" ||
        (versioned.status === "verified" && versioned.latestAttempt === request.requestId)) &&
      row.result === null &&
      belongsToScheduledSend(row, evidence, request, scope) &&
      !hasControlRefusalCounterevidence(evidence, scope)
      ? "P"
      : "X"
    : registrationObserved || versioned.status !== "legacy"
      ? "M"
      : "P";
  return { H, G } as const;
}

/** Both adapter outcomes are interpreted against the same immutable claim and current input. */
function scheduledSettlement(
  database: DatabaseSync,
  state: ClaudeHostState,
  item: ClaudeHostWork,
  request: ScheduledSend,
  target: PersonalQueueScope,
  result: Record<string, unknown>,
  attempt: SettlementObservation,
  replacement?: { id: string; ownWrite: boolean },
) {
  const { operation, deviceId, expectedRevision, requestId, sessionId, runtimeBootId } = request;
  const scope = {
    operation,
    deviceId,
    expectedRevision,
    requestId,
    sessionId,
    workspaceId: target.workspaceId,
    executionMode: target.executionMode,
  };
  const row = readScheduledClaim(database, requestId);
  const evidence = row && parseObject(row.evidence);
  const registrationRequired =
    attempt.registrationObserved ||
    attempt.dispatchedAt !== undefined ||
    !attempt.noRegistrationProof;
  const match = (value: Record<string, unknown> | undefined, mandatory: boolean) =>
    value &&
    (value.requestId === requestId || (!mandatory && value.requestId === undefined)) &&
    (value.sessionId === sessionId || (!mandatory && value.sessionId === undefined)) &&
    (value.runtimeBootId === runtimeBootId || (!mandatory && value.runtimeBootId === undefined));
  const observations = [
    observeAttempt(
      result,
      result,
      scope,
      match(result, !!row && result.accepted === true) ? "P" : "X",
    ),
  ];
  const receipt = row && parseObject(row.result);
  if (row) {
    const scopeMatches = belongsToScheduledSend(row, evidence, request, scope);
    observations.push(
      observeAttempt(
        receipt,
        evidence,
        scope,
        !scopeMatches ? "X" : row.phase === "resolved" && match(receipt, true) ? "P" : "M",
      ),
    );
  }
  const declarations = [result, evidence, receipt];
  const physicalClaim =
    target.executionMode === "antigravity-acp-managed" &&
    attempt.dispatchedAt !== undefined &&
    declarations.some(
      (value) => value?.agyLease !== undefined || value?.cliDatabaseIdentity !== undefined,
    );
  return {
    row,
    verdict: transitionAuthority({
      kind: "attempt",
      observations,
      action: "settle",
      facts: {
        ...permits,
        H: serialQueueItemMayAdvance(database, state.work, item, target) ? "P" : "X",
        B: attempt.source?.(database, declarations) ?? (physicalClaim ? "M" : "P"),
        G: attempt.reportHeld || (!row && registrationRequired) ? "M" : "P",
      },
      proposalValid:
        replacement === undefined ||
        !observations.some((observation) => observation.result === "unwritten") ||
        (serialQueueReplacementIsVerifiable(database, state.work, item, target) &&
          (replacement.ownWrite
            ? queueSuccessorUnclaimed(database, {
                key: target.key!,
                id: item.id,
                attempt: replacement.id,
                predecessor: item.requestId,
                sessionId,
                workspaceId: target.workspaceId,
                executionMode: target.executionMode,
                deviceId: item.deviceId,
              })
            : queueIdsAvailable(database, [replacement.id]))),
    }).verdict!,
  };
}

export function assertSerialPreflight(
  database: DatabaseSync,
  key: string,
  original: ClaudeHostWork,
  scope: PersonalQueueScope,
) {
  const stored = database
    .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
    .get(key);
  const snapshot = stored && parseObject(typeof stored.record === "string" ? stored.record : null);
  const work =
    snapshot?.version === 1 && Array.isArray(snapshot.work)
      ? (snapshot.work as ClaudeHostWork[])
      : [];
  const item = work.find((entry) => entry && sameQueuedDispatchAttempt(entry, original));
  if (item?.status !== "claimed" || !serialQueueItemMayAdvance(database, work, item, scope))
    throw new Error(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
}

function unusedSerialAttempt(
  database: DatabaseSync,
  state: ClaudeHostState,
  item: ClaudeHostWork,
  scope: PersonalQueueScope | undefined,
) {
  const H = !scope ? "M" : serialQueueItemMayAdvance(database, state.work, item, scope) ? "P" : "X";
  const G = item.outcomeUnconfirmed ? "M" : item.withdrawnBy ? "F" : "P";
  const R = readScheduledClaim(database, item.requestId) ? "X" : "P";
  return (
    transitionAuthority({ kind: "facts", facts: { ...permits, H, G, R }, action: "claim" })
      .effect === "allow-claim"
  );
}

export function serialCandidateAvailable(
  database: DatabaseSync,
  state: ClaudeHostState,
  item: ClaudeHostWork,
  scope?: PersonalQueueScope,
) {
  return !scope || unusedSerialAttempt(database, state, item, scope) ? structuredClone(item) : null;
}

export function assertSerialQueueCandidate(
  database: DatabaseSync,
  state: ClaudeHostState,
  item: ClaudeHostWork,
  scope?: PersonalQueueScope,
) {
  if (scope && !unusedSerialAttempt(database, state, item, scope))
    throw new Error(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
}

export function authorizeSerialQueueChange(
  database: DatabaseSync,
  scope: PersonalQueueScope,
  state: Readonly<ClaudeHostState>,
  action: "edit" | "withdraw" | "retain" | "recover",
  before: readonly ClaudeHostWork[],
  proposal: unknown,
  writes: readonly string[] = ["queue:order"],
): void {
  const subject = stableJson([scope.key, state.bootId, state.revision, before, proposal]);
  const decision = transitionAuthority({
    kind: "queue-change",
    lifecycle: before.some((item) => isHeldAgyDraft(database, state.work, item, scope))
      ? "archived"
      : "active",
    reportCustody: before.some(
      (item) => queueReportCustody(database, scope.sessionId, item) === "unverified",
    )
      ? "unverified"
      : "verified",
    action,
    subject,
    inTransaction: database.isTransaction,
    owned: before.every(
      (item) =>
        state.work.includes(item) &&
        (action !== "withdraw" ||
          !usesQueuePrivateEvidence(scope.executionMode) ||
          ownsSerialQueueItem(database, state.work, item, scope)),
    ),
    writes,
  });
  if (decision.effect !== "allow-queue-change") throw new Error("control-outcome-unconfirmed");
  consumeTransitionPermit(decision.permit, action, subject, writes);
}

export function authorizeSerialQueueEdit(
  database: DatabaseSync,
  scope: PersonalQueueScope,
  state: ClaudeHostState,
  item: ClaudeHostWork,
  request: { operation: string },
): void {
  const action = request.operation === "queue-delete" ? "withdraw" : "edit";
  authorizeSerialQueueChange(database, scope, state, action, [item], request, [
    `queue:item:${action}`,
  ]);
}

type SettlementObservation = {
  dispatchedAt?: number;
  registrationObserved: boolean;
  revoked: boolean;
  noRegistrationProof: boolean;
  source?: ScheduledSourceProof;
  reportHeld?: boolean;
};

/** A local authorization denial proves no write only with the full surviving attempt evidence. */
export function settleRefusedQueueWork(
  state: ClaudeHostState,
  database: DatabaseSync,
  original: ClaudeHostWork,
  target: PersonalQueueScope,
  refusal: {
    serial?: {
      request: ScheduledSend;
      result: Record<string, unknown>;
      attempt: SettlementObservation;
    };
    worker: boolean;
    reportRefused: boolean;
    canRemove(item: ClaudeHostWork): boolean;
    report?: QueuedLeadReport;
    returnReport(
      report: QueuedLeadReport,
      database: DatabaseSync,
    ): ReturnType<QueuedLeadReportAuthority["return"]>;
  },
) {
  const item = state.work.find((work) => sameQueuedDispatchAttempt(work, original));
  if (!item || !refusal.canRemove(item)) return;
  if (refusal.serial) {
    const { request, result, attempt } = refusal.serial;
    if (
      item.dispatchedAt !== undefined ||
      item.outcomeUnconfirmed ||
      scheduledSettlement(database, state, item, request, target, result, attempt).verdict !==
        "replace"
    )
      return;
  }
  if (!refusal.worker && !refusal.reportRefused) return;
  const proof = authorizeQueueRefusedWithdrawal(
    database,
    target.key ?? target.sessionId,
    state,
    item,
    { worker: refusal.worker, report: refusal.report, observed: refusal.serial },
    queueWorkLifecycle(database, state.work, item, target),
    queueReportCustody(database, target.sessionId, item),
  );
  const wake = refusal.report && refusal.returnReport(refusal.report, database);
  state.work = state.work.filter(({ id }) => id !== item.id);
  if (item.originRequestId)
    state.settledRequests = [...state.settledRequests, item.originRequestId].slice(-200);
  return { wake, proof };
}

export type SerialSettlement = {
  original: ClaudeHostWork;
  request: ScheduledSend;
  target: PersonalQueueScope;
  result: Record<string, unknown>;
  attempt: SettlementObservation;
  rejection: ReturnType<typeof scheduleRejection>;
  reason: unknown;
  heldByLead: boolean;
};

function observedSettlementStage(
  item: ClaudeHostWork,
  originalDispatchedAt: number | undefined,
  attempt: SettlementObservation,
  row: ScheduledSendClaim | undefined,
) {
  if (
    item.dispatchedAt !== attempt.dispatchedAt ||
    originalDispatchedAt !== undefined ||
    item.outcomeUnconfirmed
  )
    return "uncertain";
  if (item.status === "dispatched" && attempt.dispatchedAt !== undefined) return "dispatched";
  return attempt.noRegistrationProof || row ? "preflight-closed" : "not-started";
}

function settleCurrentSerialAttempt(
  state: ClaudeHostState,
  database: DatabaseSync,
  { original, request, target, result, attempt }: SerialSettlement,
  issue: (permit: QueueSettlementPermit) => void,
  expectedRecord: () => string | undefined,
  before: ClaudeHostState,
): "accepted" | "rotated" | "unresolved" | "superseded" {
  if (
    request.requestId !== original.requestId ||
    request.deviceId !== original.deviceId ||
    request.sessionId !== target.sessionId
  )
    return "superseded";
  const item = state.work.find((work) => sameQueuedDispatchAttempt(work, original));
  if (
    !item ||
    item.withdrawnBy ||
    (item.status !== "claimed" &&
      item.status !== "dispatched" &&
      !(attempt.revoked && (item.status === "unknown" || item.status === "pending")))
  )
    return "superseded";

  const prior = before.work.find((entry) => sameQueuedDispatchAttempt(entry, original));
  if (!prior || stableJson(prior) !== stableJson(item)) return "superseded";
  const nextId = replacementDispatchId(item.id, item.requestId);
  const observations = {
    request: structuredClone(request),
    result: structuredClone(result),
    attempt: { ...attempt },
    target: { ...target },
  };
  const { row, verdict } = scheduledSettlement(
    database,
    before,
    prior,
    observations.request,
    observations.target,
    observations.result,
    observations.attempt,
    { id: nextId, ownWrite: false },
  );
  const originalDispatchedAt = original.dispatchedAt;
  const stage = observedSettlementStage(item, originalDispatchedAt, observations.attempt, row);
  const subject = queueSettlementSubject(before, prior, { target, request, nextId });
  const lifecycle = queueWorkLifecycle(database, before.work, prior, target);
  const delivery = { lifecycle, stage, verdict, revoked: observations.attempt.revoked } as const;
  const { transition, permit } = transitionAuthority({
    kind: "checked-delivery",
    ...delivery,
    subject,
  });
  if (!permit) throw new Error("control-outcome-unconfirmed");
  const rotates = transition === "retire-attempt" || transition === "wait-for-resume";
  let written: ScheduledSendClaim | undefined;
  issue(
    bindQueueSettlementPermit(
      database,
      { permit, transition, target: observations.target, request: observations.request, nextId },
      (actual, source, afterOwnWrites) => {
        const current = actual.work.find(({ id }) => id === prior.id);
        if (!current) return false;
        const scope = { ...observations.target, settlementPreimage: source };
        const checked = scheduledSettlement(
          database,
          actual,
          current,
          observations.request,
          scope,
          observations.result,
          observations.attempt,
          { id: nextId, ownWrite: rotates && afterOwnWrites },
        );
        const currentLifecycle = queueWorkLifecycle(database, actual.work, current, scope);
        const currentTransition =
          currentLifecycle === "active"
            ? transitionAuthority({
                kind: "delivery",
                stage: observedSettlementStage(
                  current,
                  originalDispatchedAt,
                  observations.attempt,
                  checked.row,
                ),
                verdict: checked.verdict,
                revoked: observations.attempt.revoked,
              }).transition
            : "preserve";
        return (
          currentTransition === transition &&
          (!(rotates || transition === "settle-delivery") ||
            isDeepStrictEqual(checked.row, afterOwnWrites ? (written ?? row) : row))
        );
      },
      expectedRecord,
      rotates && !row
        ? (actual, source) => {
            const current = actual.work.find(({ id }) => id === prior.id)!;
            const { requestId, sessionId, runtimeBootId, deviceId, operation, expectedRevision } =
              observations.request;
            const { workspaceId, executionMode } = observations.target;
            const fingerprint = scheduledSendFingerprint(observations.request, executionMode);
            const evidence = {
              operation,
              deviceId,
              expectedRevision,
              workspaceId,
              executionMode,
              runtimeBootId,
            };
            const payload = {
              ...observations.result,
              requestId,
              sessionId,
              runtimeBootId,
              completed: false,
            };
            const proved = synchronousQueueRefusalProof(database, current, {
              ...observations.target,
              settlementPreimage: source,
              requestId,
              deviceId,
              fingerprint,
              evidence,
            });
            finishControlReceiptInTransaction(
              database,
              { requestId, sessionId, deviceId, fingerprint, evidence: proved, result: payload },
              "scheduled-refusal",
            );
            written = {
              session_id: sessionId,
              device_id: deviceId,
              fingerprint,
              claim_version: 1,
              phase: "resolved",
              result: JSON.stringify(payload),
              evidence: JSON.stringify(proved),
            };
          }
        : undefined,
    ),
  );
  if (transition === "settle-delivery") return "accepted";
  if (transition === "preserve") {
    item.status = "unknown";
    requireQueueResume(state, REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
    return "unresolved";
  }
  requeueUnwrittenAttempt(item, nextId);
  if (transition === "wait-for-resume")
    requireQueueResume(state, REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
  return "rotated";
}

export function adjudicateSerialSettlement(
  state: ClaudeHostState,
  database: DatabaseSync,
  settlement: SerialSettlement,
  preimage?: QueueCommitPreimage,
) {
  const key = settlement.target.key;
  if (!key) throw new Error("control-outcome-unconfirmed");
  const before = readQueueCommitPreimage(database, key, preimage);
  let proof: QueueSettlementPermit | undefined;
  let expectedRecord: string | undefined;
  const verdict = settleCurrentSerialAttempt(
    state,
    database,
    settlement,
    (permit) => (proof = permit),
    () => expectedRecord,
    before,
  );
  let { rejection } = settlement;
  let schedulePaused = false;
  if (verdict !== "accepted" && verdict !== "superseded") {
    if (verdict === "unresolved") rejection = "unknown";
    const paused = recordQueueDispatchPause(
      state,
      rejection,
      settlement.reason,
      false,
      settlement.heldByLead,
    );
    schedulePaused = paused || settlement.attempt.revoked || verdict === "unresolved";
    expectedRecord = stableJson(state);
  }
  return { verdict, rejection, schedulePaused, proof };
}

export function assertQueuedDispatchAttempt(item: ClaudeHostWork, expected: ClaudeHostWork) {
  if (!sameQueuedDispatchAttempt(item, expected))
    throw new Error(
      item.requiresAttachments || expected.requiresAttachments
        ? "attachment_changed"
        : "stale-schedule-item",
    );
  // A claimed legacy item can carry another attempt's dispatch time. Never overwrite it.
  if (item.dispatchedAt !== undefined)
    throw new Error(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
}

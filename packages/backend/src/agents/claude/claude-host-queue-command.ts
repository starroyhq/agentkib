import type { DatabaseSync } from "node:sqlite";
import { REMOTE_CONTROL_OUTCOMES } from "@agentkib/runtime-protocol";
import { validClaudeDeviceId } from "../../sessions/managed-control-device";
import { claudeCommandFingerprintInput, stableJson } from "../../sessions/control-fingerprint";
import {
  bindLocalControlReceiptInTransaction,
  controlReceiptFingerprint,
  replayControlReceiptInTransaction,
} from "../../sessions/control-receipts";
import {
  localQueueEvidenceEnvelope,
  localQueueProofWriter,
} from "../../sessions/queue-private-evidence";
import { recordDshQueueEdit } from "../../sessions/dsh-queue-origin";
import {
  queueCommandIntent,
  registerNativeQueueSettlementAuthority,
} from "../../sessions/queue-store-commit";
import { completeClaudeHostWork } from "./claude-host-work-completion";
import { retireScheduleWork } from "./claude-schedule-recovery";
import { clearResolvedPause, recordQueueDispatchPause } from "../../sessions/serial-queue-dispatch";
import { resetQueuedDispatchAttempt } from "../../sessions/queue-dispatch-attempt";
import {
  serialQueueExecutionModes,
  type SerialQueueScope,
} from "../../sessions/serial-queue-requests";
import type { QueuedReportRouting } from "../../report-delivery";
import type {
  PersonalQueueScope,
  QueuedWithdrawalProof,
} from "../../sessions/personal-queue-attempt-facts";
import type { ClaudeHostState, ClaudeHostWork } from "./claude-host-state-record";
import { mayDiscardHeldAgyDraft } from "../../sessions/agy-legacy-queue-hold";
import {
  isHeldQueueWithdrawalRequest,
  archivedQueueDiscardProof,
} from "../../sessions/agy-legacy-queue-discard";
import type { QueuedUploadWithdrawal } from "../../sessions/queued-acp-uploads";
import type { BoundQueueWithdrawal } from "../../sessions/queue-store-commit";
import { abortQueueWriteAction, beginQueueWriteAction } from "../../sessions/queue-write-action";

type Settle = (
  id: string,
  status: "sent" | "not-dispatched" | "unknown",
  worker?: string,
  scope?: PersonalQueueScope,
) => void;
export type HostQueueCommand = [
  value: Record<string, unknown>,
  workspaceId: string,
  mutate: (state: ClaudeHostState, database: DatabaseSync) => Record<string, unknown>,
  resolveDispatched?: boolean,
  receipt?: {
    sessionId: string;
    executionMode: string;
    runtimeBootId?: string;
    expectedRevision?: number;
    projectAgentLeadCreatedAt?: string | null;
    projectAgentReportRouting?: QueuedReportRouting;
    queuedWithdrawal?: QueuedWithdrawalProof;
    withdrawalAttachment?: QueuedUploadWithdrawal;
  },
  nativeReorderPrefix?: readonly string[] | null,
];

export function hostQueueBoot(
  readScope: ((scope: SerialQueueScope) => string | undefined) | undefined,
  scope: SerialQueueScope | undefined,
  bootId: string,
) {
  return scope && readScope ? () => readScope(scope) : () => bootId;
}

/** Receipt staging and state effect share the same ledger transaction. */
export function localHostQueueCommand(
  sessionId: string,
  bootId: string,
  [
    request,
    workspaceId,
    mutate,
    resolveDispatched = false,
    receipt,
    nativePrefix,
  ]: HostQueueCommand,
  scope?: SerialQueueScope,
  currentBoot: () => string | undefined = () => scope?.runtimeBootId ?? bootId,
) {
  const value = scope ? structuredClone(request) : request;
  const nativeReorderPrefix = nativePrefix?.slice() ?? nativePrefix;
  if (
    scope &&
    (workspaceId !== scope.workspaceId ||
      value.sessionId !== scope.sessionId ||
      value.serialQueueTarget !== scope.key ||
      receipt?.sessionId !== scope.sessionId ||
      receipt.executionMode !== serialQueueExecutionModes[scope.agent])
  )
    throw new Error("invalid-managed-control");
  const requestId = value.requestId;
  if (typeof requestId !== "string" || !validClaudeDeviceId(value.deviceId))
    throw new Error("invalid-managed-control");
  const fingerprint = controlReceiptFingerprint(claudeCommandFingerprintInput(value));
  const receiptSessionId = receipt?.sessionId ?? sessionId;
  const storedCommand = {
    requestId,
    sessionId: receiptSessionId,
    fingerprint,
    deviceId: value.deviceId as string,
  };
  let withdrawalReceipt: BoundQueueWithdrawal | undefined;
  let applied = false;
  let replayed = false;
  const apply = (state: ClaudeHostState, database: DatabaseSync, settle: Settle) => {
    const previous = replayControlReceiptInTransaction(
      database,
      requestId,
      fingerprint,
      resolveDispatched,
    );
    if (previous !== undefined) {
      replayed = true;
      return previous;
    }
    const activeBoot = currentBoot();
    const runtimeBootId = receipt?.runtimeBootId ?? activeBoot ?? bootId;
    const serialWithdrawal = !!scope && value.operation === "queue-delete";
    if (
      serialWithdrawal &&
      (!activeBoot || value.runtimeBootId !== activeBoot || runtimeBootId !== activeBoot)
    )
      throw new Error("control-outcome-unconfirmed");
    if (scope) beginQueueWriteAction(database, scope.key, requestId);
    try {
      const receiptWrite = bindLocalControlReceiptInTransaction(
        database,
        storedCommand,
        runtimeBootId,
      );
      if (receiptWrite.refusal) {
        if (scope) abortQueueWriteAction(database, scope.key);
        return receiptWrite.refusal;
      }
      return applyBound(state, database, settle, runtimeBootId, serialWithdrawal, receiptWrite);
    } catch (error) {
      if (scope) abortQueueWriteAction(database, scope.key);
      throw error;
    }
  };
  const applyBound = (
    state: ClaudeHostState,
    database: DatabaseSync,
    settle: Settle,
    runtimeBootId: string,
    serialWithdrawal: boolean,
    receiptWrite: Extract<
      ReturnType<typeof bindLocalControlReceiptInTransaction>,
      { binding: unknown }
    >,
  ) => {
    const deleting =
      value.operation === "queue-delete"
        ? state.work.find(
            (item) =>
              item.kind === "queue" &&
              item.id === value.queuedSubmissionId &&
              item.status === "pending",
          )
        : undefined;
    const preserveDraft = !!(
      deleting &&
      scope &&
      isHeldQueueWithdrawalRequest(
        scope,
        { ...value, requestId, deviceId: storedCommand.deviceId },
        deleting.id,
      ) &&
      mayDiscardHeldAgyDraft(
        database,
        state.work,
        deleting,
        {
          ...scope,
          executionMode: serialQueueExecutionModes[scope.agent],
        },
        storedCommand.deviceId,
      )
    );
    const discardProof =
      preserveDraft && deleting ? archivedQueueDiscardProof(deleting) : undefined;
    const queueProof = serialWithdrawal
      ? undefined
      : localQueueProofWriter(
          database,
          state.work,
          receiptSessionId,
          workspaceId,
          receipt?.executionMode,
          value,
        );
    const payload = mutate(state, database);
    applied = true;
    if (payload.controlOutcome !== REMOTE_CONTROL_OUTCOMES.notDispatched) state.revision++;
    const result = {
      accepted: true,
      completed: true,
      controlOutcome: "accepted",
      requestId,
      sessionId: receiptSessionId,
      runtimeBootId,
      ...(typeof value.publicInputHash === "string"
        ? { publicInputHash: value.publicInputHash }
        : {}),
      ...payload,
    };
    if (
      result.accepted &&
      result.controlOutcome === "accepted" &&
      deleting &&
      !preserveDraft &&
      (deleting.status === "cancelled" || !state.work.includes(deleting))
    )
      settle(
        deleting.id,
        "not-dispatched",
        receiptSessionId,
        scope && {
          ...scope,
          executionMode: serialQueueExecutionModes[scope.agent],
        },
      );
    // A refusal has no queue effect. Roll back the draft and then bind its own receipt.
    if (scope && result.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched) {
      abortQueueWriteAction(database, scope.key);
      const refusal = bindLocalControlReceiptInTransaction(database, storedCommand, runtimeBootId);
      if (refusal.refusal) return refusal.refusal;
      receiptWrite = refusal;
    }
    const evidence = localQueueEvidenceEnvelope(value, workspaceId, runtimeBootId, receipt, {
      ...recordDshQueueEdit(state.work, value, fingerprint, result, receipt?.executionMode),
    });
    if (serialWithdrawal && result.accepted === true && result.controlOutcome === "accepted") {
      // The submitter publishes this receipt only with the exact withdrawal effect.
      withdrawalReceipt = {
        binding: receiptWrite.binding,
        attachment: receipt?.withdrawalAttachment,
        receipt: {
          ...storedCommand,
          result,
          evidence: { ...evidence, ...(discardProof && { archivedQueueDiscard: discardProof }) },
        },
      };
    } else {
      const proof = queueProof?.(state.work, result, fingerprint, evidence);
      receiptWrite.finish(
        { result, evidence: { ...evidence, ...proof?.evidence } },
        { queueKey: scope?.key, appendTail: proof?.append },
      );
    }
    return result;
  };
  return {
    apply,
    requestId,
    replayed: () => replayed,
    intent:
      scope &&
      (() => {
        return applied
          ? queueCommandIntent(scope, value, withdrawalReceipt, nativeReorderPrefix)
          : undefined;
      }),
  };
}

const applyNativeQueueEffect = registerNativeQueueSettlementAuthority();

export function settleNativeQueueObservation(
  database: DatabaseSync,
  scope: SerialQueueScope,
  state: ClaudeHostState,
  item: ClaudeHostWork,
  observation: NativeQueueObservation,
) {
  let paused = false;
  const intent = applyNativeQueueEffect(
    database,
    scope,
    state,
    item,
    "settle-codex",
    stableJson(observation),
    () => {
      paused = applyNativeQueueObservation(state, database, scope, item, observation);
      state.revision++;
    },
  );
  return { intent, paused };
}

export function completeNativeQueueDispatch(
  database: DatabaseSync,
  scope: SerialQueueScope,
  state: ClaudeHostState,
  item: ClaudeHostWork,
  requireQueueConfirmation: boolean,
) {
  return applyNativeQueueEffect(
    database,
    scope,
    state,
    item,
    "settle-codex",
    "dispatch-accepted",
    () =>
      completeClaudeHostWork(
        state,
        database,
        scope.key,
        item.requestId,
        { success: true, usage: null },
        requireQueueConfirmation,
      ),
  );
}

export function retireNativeQueueWork(
  database: DatabaseSync,
  scope: SerialQueueScope,
  state: ClaudeHostState,
  item: ClaudeHostWork,
) {
  return applyNativeQueueEffect(
    database,
    scope,
    state,
    item,
    "retire",
    "retired-unconfirmed",
    () => {
      retireScheduleWork(state, item, false);
      state.revision++;
    },
  );
}

export type NativeQueueObservation =
  | { outcome: "accepted" | "not-dispatched"; status: "unknown" | "dispatched" }
  | {
      rejection: Parameters<typeof recordQueueDispatchPause>[1];
      reason: unknown;
      refused: boolean;
      heldByLead: boolean;
    };

/** Apply only the observed attempt's local disposition. A native Codex task never uses ACP receipts. */
function applyNativeQueueObservation(
  state: ClaudeHostState,
  database: DatabaseSync,
  scope: SerialQueueScope,
  item: ClaudeHostWork,
  observation: NativeQueueObservation,
): boolean {
  if ("rejection" in observation) {
    if (item.status !== "claimed" && item.status !== "dispatched") return false;
    if (observation.rejection === "unknown") item.status = "unknown";
    else resetQueuedDispatchAttempt(database, scope.sessionId, item, true);
    return recordQueueDispatchPause(
      state,
      observation.rejection,
      observation.reason,
      observation.refused,
      observation.heldByLead,
    );
  }
  if (item.status !== observation.status) return false;
  if (observation.outcome === "not-dispatched")
    resetQueuedDispatchAttempt(database, scope.sessionId, item, true);
  else {
    item.status = "succeeded";
    item.input = "";
    if (item.originRequestId) state.settledRequests.push(item.originRequestId);
    state.settledRequests = state.settledRequests.slice(-200);
  }
  if (
    state.reason === "control-outcome-unconfirmed" &&
    !state.queueResumeRequired &&
    !state.work.some((work) => work.status === "unknown" || work.status === "dispatched")
  )
    clearResolvedPause(state);
  return false;
}

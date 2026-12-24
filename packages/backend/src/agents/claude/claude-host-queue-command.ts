import type { DatabaseSync } from "node:sqlite";
import { REMOTE_CONTROL_OUTCOMES } from "@agentkib/runtime-protocol";
import { validClaudeDeviceId } from "../../sessions/managed-control-device";
import { claudeCommandFingerprintInput } from "../../sessions/control-fingerprint";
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
import { queueCommandIntent } from "../../sessions/queue-store-commit";
import {
  serialQueueExecutionModes,
  type SerialQueueScope,
} from "../../sessions/serial-queue-requests";
import type { QueuedReportRouting } from "../../report-delivery";
import type { QueuedWithdrawalProof } from "../../sessions/personal-queue-attempt-facts";
import type { ClaudeHostState, ClaudeHostWork } from "./claude-host-state-record";
import { clearResolvedPause, recordQueueDispatchPause } from "../../sessions/serial-queue-dispatch";
import { resetQueuedDispatchAttempt } from "../../sessions/queue-dispatch-attempt";
import { mayDiscardHeldAgyDraft } from "../../sessions/agy-legacy-queue-hold";
import {
  isHeldQueueWithdrawalRequest,
  archivedQueueDiscardProof,
} from "../../sessions/agy-legacy-queue-discard";
import type { ControlReceiptWrite } from "../../sessions/control-receipts";

type Settle = (id: string, status: "sent" | "not-dispatched" | "unknown", worker?: string) => void;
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
  },
  nativeReorderPrefix?: readonly string[] | null,
];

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
  const runtimeBootId = receipt?.runtimeBootId ?? bootId;
  const storedCommand = {
    requestId,
    sessionId: receiptSessionId,
    fingerprint,
    deviceId: value.deviceId as string,
  };
  let archiveReceipt: ControlReceiptWrite | undefined;
  let applied = false;
  const apply = (state: ClaudeHostState, database: DatabaseSync, settle: Settle) => {
    const previous = replayControlReceiptInTransaction(
      database,
      requestId,
      fingerprint,
      resolveDispatched,
    );
    if (previous !== undefined) return previous;
    const receiptWrite = bindLocalControlReceiptInTransaction(
      database,
      storedCommand,
      runtimeBootId,
    );
    if (receiptWrite.refusal) return receiptWrite.refusal;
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
    const queueProof = preserveDraft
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
      settle(deleting.id, "not-dispatched", receiptSessionId);
    const evidence = localQueueEvidenceEnvelope(value, workspaceId, runtimeBootId, receipt, {
      ...recordDshQueueEdit(state.work, value, fingerprint, result, receipt?.executionMode),
    });
    if (discardProof && result.accepted === true && result.controlOutcome === "accepted") {
      // Only the queue commit can publish a receipt claiming the preserved draft was cancelled.
      archiveReceipt = {
        ...storedCommand,
        result,
        evidence: { ...evidence, archivedQueueDiscard: discardProof },
      };
    } else {
      receiptWrite.finish({
        result,
        evidence: { ...evidence, ...queueProof?.(state.work, result, fingerprint, evidence) },
      });
    }
    return result;
  };
  return {
    apply,
    requestId,
    intent:
      scope &&
      (() =>
        applied
          ? queueCommandIntent(scope, value, archiveReceipt, nativeReorderPrefix)
          : undefined),
  };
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
export function applyNativeQueueObservation(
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

import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import { isObject } from "../orchestration-worker-state";
import type { LaneAgent } from "../orchestration-registry";
import { queuedExecutionId, type WorkerQueueEvidence } from "./worker-queue-receipt-evidence";

export type WorkerReceiptOutcome = "accepted" | "not-dispatched" | "unknown";
export type WorkerReceiptOperation = "send" | "steer" | "queue-add";

export function readWorkerReceiptOperation(operation: unknown): WorkerReceiptOperation | undefined {
  if (operation === "send" || operation === "steer" || operation === "queue-add") return operation;
}

type Attempt = {
  requestId: string;
  sessionId: string;
  workspaceId: string;
  deviceId: string;
  runtimeBootId: string;
  operation: WorkerReceiptOperation;
  executionMode: string;
  turnId?: string;
  expectedRevision?: number;
};

export type DispatchEvidence = {
  status: unknown;
  started?: boolean;
  item?: { sessionId: unknown; id: unknown };
  queue?: WorkerQueueEvidence;
  nativeQueue?: boolean;
};

const receiptModes: Record<LaneAgent, readonly string[]> = {
  antigravity: ["antigravity-acp-managed"],
  "claude-code": ["claude-managed", "claude-follower"],
  codex: ["codex-managed", "codex-follower"],
  devin: ["devin-print"],
  "deepseek-harness": ["dsh-follower"],
};

export function workerReceiptMode(agent: LaneAgent, mode: unknown): mode is string {
  return typeof mode === "string" && receiptModes[agent].includes(mode);
}

export function hasQueueCounterevidence(queue: WorkerQueueEvidence | undefined): boolean {
  return !!queue && (!queue.complete || queue.original.length > 0);
}

export function nativeQueueReceipt(receipt: Record<string, unknown>): boolean {
  // Native queue commands retain both the admitted turn and the revision. The host
  // queue may have the same execution mode but its command lacks this native scope.
  return (
    receipt.executionMode === "codex-managed" &&
    typeof receipt.turnId === "string" &&
    receipt.turnId.trim().length > 0 &&
    Number.isSafeInteger(receipt.expectedRevision) &&
    Number(receipt.expectedRevision) >= 0
  );
}

/** Classify the original operation from one snapshot. The dispatch view alone is not a receipt. */
export function classifyWorkerReceipt(
  attempt: Attempt,
  ack: unknown,
  dispatch: DispatchEvidence,
): WorkerReceiptOutcome {
  if (
    !isObject(ack) ||
    !attempt.runtimeBootId.trim() ||
    ack.runtimeBootId !== attempt.runtimeBootId ||
    Object.entries(attempt).some(([key, value]) => ack[key] !== undefined && ack[key] !== value) ||
    ack.reason === codes.controlOutcomeUnconfirmed ||
    ack.error === codes.controlOutcomeUnconfirmed
  )
    return "unknown";

  const { operation, requestId, sessionId } = attempt;
  if (dispatch.nativeQueue && operation === "queue-add") {
    if (
      typeof attempt.turnId !== "string" ||
      !attempt.turnId ||
      !Number.isSafeInteger(attempt.expectedRevision) ||
      (ack.turnId !== undefined && ack.turnId !== attempt.turnId) ||
      (ack.expectedRevision !== undefined && ack.expectedRevision !== attempt.expectedRevision)
    )
      return "unknown";
  }
  const { item, status } = dispatch;
  const { accepted, completed, completionObserved, controlOutcome, outcome, queuedSubmission } =
    ack;
  if (
    typeof status !== "string" ||
    !["queued", "sent", "not-dispatched", "unknown"].includes(status)
  )
    return "unknown";
  if (accepted === false) {
    return controlOutcome === "not-dispatched" &&
      (outcome === undefined || outcome === "not-dispatched") &&
      (ack.status === undefined || ack.status === "not-dispatched") &&
      completed !== true &&
      completionObserved !== true &&
      queuedSubmission === undefined &&
      !dispatch.started &&
      !item &&
      !hasQueueCounterevidence(dispatch.queue) &&
      status !== "sent" &&
      status !== "queued"
      ? "not-dispatched"
      : "unknown";
  }

  if (
    accepted !== true ||
    (controlOutcome !== undefined && controlOutcome !== "accepted") ||
    (outcome !== undefined && outcome !== "accepted") ||
    (ack.status !== undefined &&
      ack.status !== "accepted" &&
      !(operation === "queue-add" && ack.status === "queued")) ||
    ack.error !== undefined ||
    ack.reason !== undefined
  )
    return "unknown";

  if (operation !== "queue-add")
    return !item && queuedSubmission === undefined && (status === "sent" || status === "unknown")
      ? "accepted"
      : "unknown";

  if (dispatch.nativeQueue && !item && queuedSubmission === undefined)
    return !hasQueueCounterevidence(dispatch.queue) &&
      (status === "queued" || status === "sent" || status === "unknown") &&
      ack.requestId === requestId &&
      ack.sessionId === sessionId
      ? "accepted"
      : "unknown";

  const execution = isObject(queuedSubmission)
    ? queuedExecutionId(queuedSubmission.requestId)
    : undefined;
  const queue = dispatch.queue;
  // The retained item proves who accepted the enqueue. Its execution may be retried or
  // withdrawn later, so neither the current execution ID nor its result replaces this receipt.
  return isObject(queuedSubmission) &&
    item?.sessionId === sessionId &&
    typeof item.id === "string" &&
    item.id.length > 0 &&
    item.id !== requestId &&
    queuedSubmission.id === item.id &&
    execution !== undefined &&
    execution !== requestId &&
    execution !== item.id &&
    (!queue ||
      (queue.complete &&
        !queue.conflicts.includes(execution) &&
        queue.original.length < 2 &&
        (!queue.original.length || queue.original[0]?.id === item.id))) &&
    (queuedSubmission.clientUserMessageId === undefined ||
      queuedSubmission.clientUserMessageId === requestId) &&
    (queuedSubmission.status === undefined || queuedSubmission.status === "pending") &&
    completed !== true &&
    completionObserved !== true
    ? "accepted"
    : "unknown";
}

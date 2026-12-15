import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import { isObject } from "../orchestration-worker-state";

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
};

type DispatchEvidence = {
  status: unknown;
  started?: boolean;
  item?: { sessionId: unknown; id: unknown };
};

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

  // The retained item proves who accepted the enqueue. Its execution may be retried or
  // withdrawn later, so neither the current execution ID nor its result replaces this receipt.
  return isObject(queuedSubmission) &&
    item?.sessionId === sessionId &&
    typeof item.id === "string" &&
    item.id.length > 0 &&
    item.id !== requestId &&
    queuedSubmission.id === item.id &&
    typeof queuedSubmission.requestId === "string" &&
    queuedSubmission.requestId.length > 0 &&
    queuedSubmission.requestId !== requestId &&
    queuedSubmission.requestId !== item.id &&
    (queuedSubmission.clientUserMessageId === undefined ||
      queuedSubmission.clientUserMessageId === requestId) &&
    (queuedSubmission.status === undefined || queuedSubmission.status === "pending") &&
    completed !== true &&
    completionObserved !== true
    ? "accepted"
    : "unknown";
}

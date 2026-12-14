import type { AttachmentStore } from "./attachments";
import { isSerialQueueMode } from "@agentkib/backend/session-control-validation";
import { snapshotField } from "./catalog-stream";
import { correlatedControlOutcome } from "./conversation-transport";

/** Validate the original semantic input without re-opening files already eligible for deletion. */
export async function replayClaudeAttachments(
  store: AttachmentStore,
  receipt: Record<string, unknown> | undefined,
  input: {
    deviceId: string;
    sessionId: string;
    requestId: string;
    expectedRevision: unknown;
    attachmentIds: unknown;
    text: string;
  },
): Promise<Record<string, unknown> | undefined> {
  if (
    receipt?.found !== true ||
    (receipt.executionMode !== "claude-managed" && receipt.executionMode !== "claude-follower") ||
    receipt.sessionId !== input.sessionId ||
    receipt.requestId !== input.requestId
  )
    return;
  if (receipt.operation !== "send" || receipt.expectedRevision !== input.expectedRevision)
    throw new Error("request_conflict");
  if (
    !(await store.verifyReplay(
      input.deviceId,
      input.sessionId,
      input.attachmentIds,
      input.text,
      receipt.executionMode === "claude-managed" ? "claude" : "claude-terminal",
      input.requestId,
    ))
  )
    return;
  if (receipt.ack && typeof receipt.ack === "object" && !Array.isArray(receipt.ack))
    return receipt.ack as Record<string, unknown>;
  return {
    accepted: false,
    completed: false,
    controlOutcome: "unknown",
    requestId: input.requestId,
    sessionId: input.sessionId,
  };
}

/** A direct ACP send consumes its input at admission. A queue ack only reserves a later turn. */
export function serialAttachmentResult(
  operation: unknown,
  ack: unknown,
  requestId: string,
  sessionId: string,
  runtimeBootId: unknown,
) {
  if (operation !== "send" && operation !== "queue-add") return;
  const outcome = correlatedControlOutcome(ack, requestId, sessionId, runtimeBootId);
  const completed = snapshotField(ack, "completed");
  const submission = snapshotField(ack, "queuedSubmission");
  const status = snapshotField(ack, "status");
  if (
    outcome === "not-dispatched" &&
    completed === false &&
    submission === undefined &&
    status === undefined
  )
    return outcome;
  if (outcome !== "accepted") return;
  if (
    operation === "send" &&
    submission === undefined &&
    status === undefined &&
    completed === false &&
    snapshotField(ack, "controlOutcome") === undefined
  )
    return "direct";
  const id = snapshotField(submission, "id");
  const origin = snapshotField(submission, "clientUserMessageId");
  if (typeof id !== "string" || !id || (origin !== undefined && origin !== requestId)) return;
  if (
    operation === "send"
      ? id === requestId && status === "queued"
      : status === undefined || status === "queued"
  )
    return "queued";
}

export function queuedAttachmentSettlement(receipt: Record<string, unknown>) {
  if (receipt.completionObserved !== true) return;
  if (receipt.turnId === null) return "withdrawn";
  if (typeof receipt.turnId === "string" && receipt.turnId.length) return "sent";
}

function serialAttachmentSettled(
  result: Record<string, unknown>,
  requestId: string,
  sessionId: string,
) {
  const outcome = serialAttachmentResult(
    result.operation,
    result.ack,
    requestId,
    sessionId,
    result.runtimeBootId,
  );
  if (result.status === "not-dispatched") return outcome === "not-dispatched";
  return (
    result.status === "accepted" &&
    (outcome === "direct" ||
      (outcome === "queued" && queuedAttachmentSettlement(result) !== undefined))
  );
}

/** A generic idle snapshot is not evidence that a particular input finished. */
export async function settleClaudeAttachments(
  store: AttachmentStore,
  receipt: (params: { requestId: string; deviceId: string }) => Promise<unknown>,
  sessionId: string,
  serial?: { target?: { deviceId: string; attachmentId: string } },
): Promise<boolean> {
  let complete = true;
  for (const pending of await store.pendingRequests(sessionId, serial?.target)) {
    const value = await receipt(pending);
    const result = value && typeof value === "object" ? (value as Record<string, unknown>) : null;
    if (
      result?.found === true &&
      result.sessionId === sessionId &&
      result.requestId === pending.requestId &&
      (isSerialQueueMode(result.executionMode)
        ? serialAttachmentSettled(result, pending.requestId, sessionId)
        : !serial &&
          (result.status === "not-dispatched" ||
            (result.status === "accepted" && result.completionObserved === true)))
    ) {
      const serialMode = isSerialQueueMode(result.executionMode);
      const queued = serialMode && snapshotField(result.ack, "queuedSubmission") !== undefined;
      const terminal = queued ? queuedAttachmentSettlement(result) : undefined;
      if (serialMode && (result.status === "not-dispatched" || terminal === "withdrawn"))
        await store.settleUndispatched(pending.deviceId, sessionId, pending.requestId);
      else if (terminal === "sent") {
        const published = await store.settleQueued(
          pending.deviceId,
          sessionId,
          pending.requestId,
          String(result.turnId),
        );
        if (!published) complete = false;
      } else await store.settle(pending.deviceId, sessionId, pending.requestId);
    } else complete = false;
  }
  return complete;
}

/** A queue can disappear from the scheduler before its native turn ends.
 * Revisit pinned requests after boot and until every receipt is conclusive. */
export class UploadReceiptRecovery {
  #timer?: ReturnType<typeof setTimeout>;
  #closed = false;
  #running = false;
  #again = false;

  constructor(
    private readonly store: AttachmentStore,
    private readonly read: (params: { requestId: string; deviceId: string }) => Promise<unknown>,
    private readonly busy: (session: string) => boolean,
  ) {}

  close() {
    this.#closed = true;
    clearTimeout(this.#timer);
  }

  schedule(delay = 5000) {
    if (this.#closed || this.#timer) return;
    if (this.#running) {
      this.#again = true;
      return;
    }
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.#reconcile();
    }, delay);
    this.#timer.unref?.();
  }

  async #reconcile() {
    this.#running = true;
    this.#again = false;
    try {
      for (const id of await this.store.pendingSessions()) {
        if (this.#closed) return;
        if (this.busy(id)) {
          this.#again = true;
          continue;
        }
        try {
          const complete = await settleClaudeAttachments(
            this.store,
            (params) =>
              this.#closed || this.busy(id) ? Promise.resolve(undefined) : this.read(params),
            id,
          );
          if (!complete) this.#again = true;
        } catch {
          this.#again = true;
        }
      }
    } catch {
      this.#again = true;
    } finally {
      this.#running = false;
      if (this.#again) this.schedule(30_000);
    }
  }
}

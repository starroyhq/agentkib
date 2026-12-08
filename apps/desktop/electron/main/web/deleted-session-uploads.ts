import { setTimeout as delay } from "node:timers/promises";
import type { AttachmentStore } from "./attachments";
import { snapshotField } from "./catalog-stream";
import type { ObservedControlReceipt, OutcomeReceipt } from "./control-receipt-observation";
import { correlatedControlOutcome } from "./conversation-transport";

const UPLOAD_SNAPSHOT_WAIT_MS = 1_000;

/** A receipt can complete only the cleanup captured before its original dispatch. */
export function confirmsSessionDeletion(
  receipt: OutcomeReceipt,
  observation: ObservedControlReceipt,
) {
  const { ack } = receipt;
  return (
    observation.operation === "delete" &&
    receipt.completionObserved === true &&
    typeof receipt.workspaceId === "string" &&
    receipt.workspaceId.length > 0 &&
    receipt.workspaceId === observation.workspaceId &&
    receipt.runtimeBootId === observation.deletedUploads?.runtimeBootId &&
    snapshotField(ack, "completed") === true &&
    snapshotField(ack, "deleted") === true &&
    correlatedControlOutcome(
      ack,
      observation.requestId,
      observation.sessionId,
      receipt.runtimeBootId,
    ) === "accepted"
  );
}

export async function captureDeletedSessionUploads(store: AttachmentStore, sessionId: string) {
  const pending = new AbortController();
  try {
    const remove = await Promise.race([
      // A storage error leaves uploads intact and cannot prevent native deletion.
      store.captureSessionRemoval(sessionId, pending.signal).catch(() => undefined),
      delay(UPLOAD_SNAPSHOT_WAIT_MS, "timed-out" as const, { signal: pending.signal, ref: false }),
    ]);
    if (typeof remove !== "function") return remove;
    return async () => {
      try {
        await remove();
      } catch {
        // Storage failures do not change the confirmed deletion.
      }
    };
  } finally {
    pending.abort();
  }
}

import type { AttachmentStore } from "./attachments";
import { snapshotField } from "./catalog-stream";
import type { ObservedControlReceipt, OutcomeReceipt } from "./control-receipt-observation";
import { correlatedControlOutcome } from "./conversation-transport";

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
  try {
    const remove = await store.captureSessionRemoval(sessionId);
    return async () => {
      try {
        await remove();
      } catch {
        // Storage failures do not change the confirmed deletion.
      }
    };
  } catch {
    // Without the original attachment identities, a later receipt cannot clean up safely.
    return undefined;
  }
}

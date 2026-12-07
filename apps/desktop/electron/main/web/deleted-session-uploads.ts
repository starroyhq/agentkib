import type { AttachmentStore } from "./attachments";
import { snapshotField } from "./catalog-stream";
import type { OutcomeReceipt } from "./control-receipt-observation";
import { correlatedControlOutcome } from "./conversation-transport";

/** Only a completed deletion of the session in this device-bound receipt can remove uploads. */
export function confirmedDeletedSession(receipt: OutcomeReceipt, requestId: string) {
  const { ack, sessionId } = receipt;
  if (
    receipt.found === true &&
    receipt.requestId === requestId &&
    receipt.operation === "delete" &&
    receipt.status === "accepted" &&
    receipt.completionObserved === true &&
    typeof sessionId === "string" &&
    sessionId.length > 0 &&
    typeof receipt.workspaceId === "string" &&
    receipt.workspaceId.length > 0 &&
    snapshotField(ack, "completed") === true &&
    snapshotField(ack, "deleted") === true &&
    correlatedControlOutcome(ack, requestId, sessionId, receipt.runtimeBootId) === "accepted"
  )
    return sessionId;
}

export async function forgetDeletedSessionUploads(store: AttachmentStore, sessionId: string) {
  try {
    await store.removeSession(sessionId);
  } catch {
    // Storage failures do not change the already confirmed deletion.
  }
}

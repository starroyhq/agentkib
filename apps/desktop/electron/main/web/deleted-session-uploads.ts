import { setTimeout as delay } from "node:timers/promises";
import { REMOTE_ERROR_CONTRACT } from "@agentkib/runtime-protocol";
import type { AttachmentStore } from "./attachments";
import { snapshotField } from "./catalog-stream";
import type { ObservedControlReceipt, OutcomeReceipt } from "./control-receipt-observation";
import { correlatedControlOutcome } from "./conversation-transport";
import { HttpError } from "./http-error";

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
      store.captureSessionRemoval(sessionId, pending.signal),
      delay(UPLOAD_SNAPSHOT_WAIT_MS, undefined, { signal: pending.signal, ref: false }).then(() => {
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.operationBusy);
      }),
    ]);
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

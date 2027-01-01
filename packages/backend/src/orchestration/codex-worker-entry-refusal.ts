import {
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES,
  type RemoteErrorCode,
} from "@agentkib/runtime-protocol";
import { beginManagedLedgerWrite, openManagedLedger } from "../managed-ledger";
import { managedControlSchema } from "../sessions/control-admission";
import { controlReceiptFingerprint, stableJson } from "../sessions/control-fingerprint";
import {
  finishControlReceiptInTransaction,
  replayControlReceiptInTransaction,
} from "../sessions/control-receipts";
import { notifyManagedCommandResolution } from "../sessions/managed-command-resolutions";
import { commitReadDeliveryFacts } from "../sessions/read-delivery-write";

/** Settle the original deferred send number when orchestration withheld Provider entry. */
/* write-port: codex-worker-entry-refusal */
export function recordCodexWorkerEntryRefusal(
  dataDir: string,
  value: Record<string, unknown>,
  workspaceId: string,
  reason: RemoteErrorCode,
) {
  const request = managedControlSchema.parse(value);
  if (request.operation !== "send" || !request.deviceId)
    throw new Error(REMOTE_ERROR_CODES.invalidRequestDetail);
  const { requestId, sessionId, deviceId, runtimeBootId } = request;
  const fingerprint = controlReceiptFingerprint(stableJson(value));
  const result = {
    accepted: false,
    completed: false,
    controlOutcome: REMOTE_CONTROL_OUTCOMES.notDispatched,
    reason,
    requestId,
    sessionId,
    runtimeBootId,
  };
  const database = openManagedLedger(dataDir, true);
  if (!database) throw new Error(REMOTE_ERROR_CODES.sessionUnavailable);
  try {
    beginManagedLedgerWrite(database);
    const previous = replayControlReceiptInTransaction(database, requestId, fingerprint, false);
    if (previous) return previous;
    finishControlReceiptInTransaction(database, {
      requestId,
      sessionId,
      deviceId,
      fingerprint,
      evidence: {
        executionMode: "codex-managed",
        operation: request.operation,
        turnId: request.turnId ?? null,
        nativeRequestId: null,
        expectedRevision: request.expectedRevision,
        runtimeBootId,
        workspaceId,
      },
      result,
    });
    commitReadDeliveryFacts(database, dataDir, () =>
      notifyManagedCommandResolution(dataDir, requestId),
    );
    return result;
  } finally {
    database.close();
  }
}

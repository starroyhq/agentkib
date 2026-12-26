import type { ControlReceiptWrite } from "./control-receipts";
import { controlAttemptResult } from "./control-attempt-facts";
import { readQueueFact } from "./queue-evidence-row";
import { stableJson } from "./control-fingerprint";
import { personalQueueClaim } from "./queue-dispatch-lineage";

export function validWorkerWithdrawalReceipt(
  row: ReturnType<typeof personalQueueClaim>,
  receipt: ControlReceiptWrite | undefined,
  requestId: string,
  reason: unknown,
) {
  if (!row || !receipt || row.request_id !== requestId) return false;
  const evidence = readQueueFact(row.evidence);
  const scope = {
    requestId,
    sessionId: row.session_id,
    deviceId: row.device_id,
    runtimeBootId: evidence?.runtimeBootId,
    operation: evidence?.operation,
    executionMode: evidence?.executionMode,
    workspaceId: evidence?.workspaceId,
    expectedRevision: evidence?.expectedRevision,
  };
  const checks = {
    claim: row.claim_version === 1,
    request: receipt.requestId === requestId && row.request_id === requestId,
    owner:
      receipt.sessionId === row.session_id &&
      receipt.deviceId === row.device_id &&
      receipt.fingerprint === row.fingerprint,
    evidence: !!evidence && stableJson(receipt.evidence) === stableJson(evidence),
    result:
      receipt.result.requestId === requestId &&
      receipt.result.accepted === false &&
      receipt.result.completed === false &&
      receipt.result.controlOutcome === "not-dispatched" &&
      receipt.result.reason === reason,
    refusal: controlAttemptResult(receipt.result, scope) === "unwritten",
    prior: row.phase === "prepared" ? row.result === null : true,
  };
  return Object.values(checks).every(Boolean);
}

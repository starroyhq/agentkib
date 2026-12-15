import { REMOTE_CONTROL_OUTCOMES, type UserTodoDelivery } from "@agentkib/runtime-protocol";
import { withManagedLedgerReader } from "../managed-ledger";

type UserTodoDeliveryBinding = {
  requestId: string;
  sessionId: string;
  deviceId: string;
  operation: "send" | "queue-add";
};

/** Look up the recorded send without invoking a provider or changing the receipt. */
export function readUserTodoDeliveryReceipt(
  dataDir: string,
  { requestId, sessionId, deviceId, operation }: UserTodoDeliveryBinding,
): UserTodoDelivery | undefined {
  return (
    withManagedLedgerReader(dataDir, (database) => {
      const row = database
        .prepare(`SELECT phase, CASE WHEN json_valid(result) THEN result END AS result,
          CASE WHEN json_valid(evidence) THEN evidence END AS evidence
          FROM managed_commands WHERE request_id=? AND session_id=? AND device_id=?
          AND CASE WHEN json_valid(evidence) THEN json_extract(evidence,'$.operation') END=?`)
        .get(requestId, sessionId, deviceId, operation);
      if (!row) return;
      if (row.phase !== "resolved" || typeof row.result !== "string") return { state: "unknown" };
      const ack: unknown = JSON.parse(row.result);
      if (!ack || typeof ack !== "object") return { state: "unknown" };
      const result = ack as Record<string, unknown>;
      const { accepted, controlOutcome, reason, queuedSubmission, status } = result;
      // SQLite decodes JSON strings to UTF-8. Parse both sides in JS to compare the original values.
      const evidence =
        typeof row.evidence === "string"
          ? (JSON.parse(row.evidence) as { runtimeBootId?: unknown } | null)
          : null;
      const runtimeBootId = evidence?.runtimeBootId;
      // Compatibility: A resolved plain send can carry an accepted acknowledgement without an outcome.
      const boundSendAck =
        controlOutcome === undefined &&
        operation === "send" &&
        reason === undefined &&
        result.error === undefined &&
        result.nativeError === undefined &&
        result.recovery === undefined &&
        queuedSubmission === undefined &&
        (status === undefined || status === "sent") &&
        (result.deviceId === undefined || result.deviceId === deviceId) &&
        (result.operation === undefined || result.operation === operation) &&
        result.completed === false &&
        result.requestId === requestId &&
        result.sessionId === sessionId &&
        typeof runtimeBootId === "string" &&
        runtimeBootId.length > 0 &&
        !/[\uD800-\uDFFF]/u.test(runtimeBootId) &&
        result.runtimeBootId === runtimeBootId;
      if (accepted === true && (controlOutcome === "accepted" || boundSendAck))
        return {
          state: "accepted",
          ...(operation === "queue-add" || queuedSubmission ? { queued: true } : {}),
        };
      if (accepted === false && controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched)
        return { state: "not-dispatched", ...(typeof reason === "string" && { reason }) };
      return { state: "unknown" };
    }) ?? undefined
  );
}

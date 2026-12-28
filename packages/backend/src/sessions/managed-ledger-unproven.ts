import { observeAttempt } from "./evidence-adjudication";
import { withManagedLedgerReader } from "../managed-ledger";

/** Any non-proven outcome keeps native content out of the historical fact view. */
export function managedSessionHasUnprovenCommands(dataDir: string, sessionId: string): boolean {
  return (
    withManagedLedgerReader(
      dataDir,
      (database) => {
        const rows = database
          .prepare(
            `SELECT request_id,session_id,phase,result,evidence FROM managed_commands
           WHERE session_id=? AND (phase IN ('prepared','dispatched') OR phase='resolved')`,
          )
          .all(sessionId) as Array<{
          request_id: string;
          session_id: string;
          phase: string;
          result: string | null;
          evidence: string | null;
        }>;
        return rows.some(({ request_id, session_id, phase, result, evidence }) => {
          if (phase !== "resolved" || !result || !evidence) return true;
          try {
            const receipt = JSON.parse(result) as Record<string, unknown>;
            const proof = JSON.parse(evidence) as Record<string, unknown>;
            if (
              receipt.reason === "control-outcome-unconfirmed" ||
              proof.reason === "control-outcome-unconfirmed"
            )
              return true;
            const observation = observeAttempt(
              receipt,
              proof,
              {
                operation: proof.operation,
                requestId: request_id,
                sessionId: session_id,
                runtimeBootId: proof.runtimeBootId,
                executionMode: proof.executionMode,
                deviceId: proof.deviceId,
                workspaceId: proof.workspaceId,
                expectedRevision: proof.expectedRevision,
              },
              "P",
              { identityMode: "cold" },
            );
            if (observation.unknown || observation.affirmativelyContradictory) return true;
            if (observation.result === "accepted") {
              if (observation.countersAcceptance || typeof proof.nativeMessageId !== "string")
                return true;
              return (
                receipt.nativeMessageId !== undefined &&
                receipt.nativeMessageId !== proof.nativeMessageId
              );
            }
            if (observation.result === "unwritten")
              return observation.countersRefusal || proof.nativeMessageId !== undefined;
            return true;
          } catch {
            return true;
          }
        });
      },
      "no-wait",
    ) ?? false
  );
}

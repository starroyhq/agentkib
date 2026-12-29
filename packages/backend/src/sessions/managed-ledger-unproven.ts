import { observeAttempt } from "./evidence-adjudication";
import { withManagedLedgerReader } from "../managed-ledger";

/** Any non-proven outcome keeps native content out of the historical fact view. */
export function managedSessionHasUnprovenCommands(dataDir: string, sessionId: string): boolean {
  return (
    withManagedLedgerReader(
      dataDir,
      (database) => {
        const binding = database
          .prepare("SELECT native_id AS nativeId FROM managed_bindings WHERE session_id=?")
          .get(sessionId) as { nativeId?: string } | undefined;
        const rows = database
          .prepare(
            `SELECT request_id,session_id,phase,result,evidence FROM managed_commands
           WHERE (
             session_id=? OR
             json_extract(result,'$.sessionId')=? OR
             json_extract(evidence,'$.agyCreateSessionId')=? OR
             json_extract(evidence,'$.nativeId')=?
           ) AND (phase IN ('prepared','dispatched') OR phase='resolved')`,
          )
          .all(sessionId, sessionId, sessionId, binding?.nativeId ?? null) as Array<{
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
            const directAgyManaged =
              proof.executionMode === "antigravity-acp-managed" &&
              ["send", "settings", "create", "antigravity-create"].includes(
                String(proof.operation),
              ) &&
              !Object.hasOwn(proof, "serialQueueBound") &&
              !Object.hasOwn(proof, "queueProofV1") &&
              !Object.hasOwn(proof, "queueTailV1") &&
              !Object.hasOwn(proof, "queuedWithdrawal");
            if (!directAgyManaged && proof.operation !== "worker-restart") return false;
            if (
              receipt.reason === "control-outcome-unconfirmed" ||
              proof.reason === "control-outcome-unconfirmed"
            )
              return true;
            if (receipt.accepted === true && receipt.completed !== true) return true;
            const explicitNotDispatched =
              receipt.accepted === false &&
              receipt.completed === false &&
              receipt.controlOutcome === "not-dispatched" &&
              receipt.requestId === request_id &&
              receipt.sessionId === session_id &&
              typeof receipt.runtimeBootId === "string" &&
              receipt.runtimeBootId === proof.runtimeBootId &&
              typeof receipt.deviceId === "string" &&
              receipt.deviceId.length > 0 &&
              receipt.workspaceId === proof.workspaceId &&
              proof.agyFirstPromptWritten === false &&
              !Object.hasOwn(receipt, "nativeMessageId") &&
              !Object.hasOwn(proof, "nativeMessageId") &&
              !Object.hasOwn(receipt, "nativeRequestId") &&
              !Object.hasOwn(proof, "nativeRequestId") &&
              proof.agyPromptTerminal === undefined;
            if (explicitNotDispatched) return false;
            if (proof.operation === "create" && session_id.startsWith("antigravity-create:")) {
              const syntheticSession = `antigravity-create:${request_id}`;
              const origin = proof.agyCreateSessionId;
              const lease = proof.agyLease;
              const identityComplete =
                session_id === syntheticSession &&
                origin === sessionId &&
                typeof proof.runtimeBootId === "string" &&
                proof.runtimeBootId.length > 0 &&
                receipt.requestId === request_id &&
                receipt.runtimeBootId === proof.runtimeBootId &&
                typeof receipt.deviceId === "string" &&
                receipt.deviceId.length > 0 &&
                receipt.workspaceId === proof.workspaceId &&
                typeof receipt.workspaceId === "string" &&
                typeof proof.cliDatabaseIdentity === "string" &&
                proof.cliDatabaseIdentity.length > 0 &&
                typeof proof.nativeId === "string" &&
                receipt.nativeId === proof.nativeId &&
                lease !== null &&
                typeof lease === "object" &&
                typeof (lease as Record<string, unknown>).slotId === "string" &&
                typeof (lease as Record<string, unknown>).bindingHostId === "string" &&
                typeof (lease as Record<string, unknown>).bindingCreatedAt === "number" &&
                Number.isSafeInteger((lease as Record<string, unknown>).leaseEpoch) &&
                typeof (lease as Record<string, unknown>).hostInstanceId === "string";
              const completed =
                identityComplete &&
                receipt.accepted === true &&
                receipt.completed === true &&
                (receipt.controlOutcome === undefined || receipt.controlOutcome === "accepted") &&
                proof.agyFirstPromptWritten !== false &&
                proof.agyPromptTerminal !== undefined;
              const notDispatched =
                identityComplete &&
                receipt.accepted === false &&
                receipt.completed === false &&
                receipt.controlOutcome === "not-dispatched" &&
                receipt.sessionId == null &&
                proof.agyFirstPromptWritten === false &&
                proof.agyPromptTerminal === undefined &&
                !Object.hasOwn(receipt, "nativeMessageId") &&
                !Object.hasOwn(proof, "nativeMessageId");
              return !(completed || notDispatched);
            }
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

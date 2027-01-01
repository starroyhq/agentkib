import { finishManagedCommand } from "../../managed-ledger";
import { acpDispatchOutcomeUnknown } from "../acp/prompt-dispatch";

export function settleDevinControlFailure(
  dataDir: string,
  request: { sessionId: string; requestId: string; runtimeBootId: string },
  error: unknown,
  dispatched: boolean,
) {
  const unknown = acpDispatchOutcomeUnknown(error, dispatched);
  const result = {
    accepted: false,
    completed: false,
    sessionId: request.sessionId,
    controlOutcome: unknown ? "unknown" : "not-dispatched",
    reason: error instanceof Error ? error.message : "control-preflight-rejected",
    requestId: request.requestId,
    runtimeBootId: request.runtimeBootId,
  };
  if (!unknown) finishManagedCommand(dataDir, request.requestId, result);
  return result;
}

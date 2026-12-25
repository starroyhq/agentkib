import { finishManagedCommandWithAuthority } from "../../managed/transition-commit";
import type { AntigravityControl, AntigravitySessionHost } from "./session-host";
import { AcpUndispatchedError } from "./antigravity-acp";
import { claimManagedCommand } from "../../managed-ledger";

function refusalReason(error: unknown) {
  if (error instanceof AcpUndispatchedError) return error.reason;
  return error instanceof Error ? error.message : undefined;
}

/** Settle a definite upgrade refusal before the runner has been attached or claimed. */
export function settleAntigravityUpgradeRefusal(
  host: AntigravitySessionHost,
  request: AntigravityControl,
  fingerprint: string,
  runtimeBootId: string,
  error: unknown,
) {
  if (refusalReason(error) !== "control-outcome-unconfirmed") return;
  const result = {
    accepted: false,
    completed: false,
    sessionId: request.sessionId,
    requestId: request.requestId,
    runtimeBootId,
    executionMode: "acp-managed",
    controlOutcome: "not-dispatched" as const,
    reason: "control-outcome-unconfirmed",
  };
  try {
    const previous = claimManagedCommand(
      host.dataDir,
      request.requestId,
      request.sessionId,
      fingerprint,
      request.deviceId ?? null,
      {
        operation: request.operation,
        workspaceId: host.store.sessions.get(request.sessionId)?.workspace_id ?? null,
        runtimeBootId,
        expectedRevision: request.expectedRevision,
        turnId: request.turnId ?? null,
        nativeRequestId: request.approvalId ?? null,
        executionMode: "antigravity-acp-managed",
      },
    );
    if (previous) return previous;
    finishManagedCommandWithAuthority(host.dataDir, result, runtimeBootId);
    return result;
  } catch {
    return;
  }
}

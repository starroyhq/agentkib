import { CLAUDE_COMMAND_REFUSALS } from "@agentkib/runtime-protocol";
import { stableJson } from "../../sessions/control-admission";
import { admitControlReceipt } from "../../sessions/control-receipts";
import {
  readPendingManagedCommands,
  readUnknownManagedCommands,
  type UnknownManagedCommands,
} from "../../managed-ledger";

import { sessionCommandKind } from "../../sessions/session-state";

export function claudeCommandKind(evidence: Record<string, unknown> | null) {
  const operation = evidence?.operation;
  if (operation === "send" && evidence?.workKind === "report") return "report";
  return sessionCommandKind(
    operation,
    evidence?.executionMode === "claude-follower" ? "terminal" : "agentkib",
  );
}

/** Only unresolved execution ownership can prevent an independent command. */
export function claudeOwnershipPending(
  commands: UnknownManagedCommands,
  transferring = false,
): boolean {
  return commands.some(({ evidence }) => {
    const kind = claudeCommandKind(evidence);
    return kind === "lease" || (transferring && kind === "unclassified");
  });
}

export function claudeHasPendingOwnership(
  dataDir: string,
  sessionId: string,
  transferring = false,
): boolean {
  return claudeOwnershipPending(readPendingManagedCommands(dataDir, sessionId), transferring);
}

/** Preserve the original request's receipt if a valid control is refused before dispatch. */
export function recordClaudeControlPreflightRefusal(
  dataDir: string,
  bootId: string,
  id: string,
  value: Record<string, any>,
  reason: string,
): Record<string, unknown> | undefined {
  const turnPreflight =
    (value.operation === "steer" || value.operation === "stop") &&
    [
      "session-runner-unavailable",
      "session-unavailable",
      "session-released",
      "control-outcome-unconfirmed",
      "stale-Claude-revision",
      "unsupported-Claude-version",
    ].includes(reason);
  if (
    !turnPreflight &&
    (!["send", "steer", "stop", "approve", "answer"].includes(value.operation) ||
      ![
        "claude-owner-busy",
        "claude-background-session-running",
        "claude-owner-check-unavailable",
        "session-already-bridged",
        "claude-bridge-registry-invalid",
        "claude-terminal-handover-unavailable",
        "claude-terminal-handover-workspace-unavailable",
        "claude-terminal-handover-model-unconfirmed",
        "claude-terminal-handover-permission-unconfirmed",
        "claude-session-fingerprint-changed",
        "claude-terminal-report-unconfirmed",
        "claude-terminal-report-owner-unavailable",
        ...CLAUDE_COMMAND_REFUSALS,
      ].includes(reason))
  )
    return;
  if (readUnknownManagedCommands(dataDir, id).some((row) => row.requestId === value.requestId))
    return;
  // These guards run before the original control is claimed or written to stdin. Record
  // that proof under the public request ID, so a host can safely retain the draft/retry.
  const logical = { ...value };
  delete logical.runtimeBootId;
  delete logical.schedulePermitId;
  const receipt = admitControlReceipt(dataDir, value.requestId, stableJson(logical));
  if (receipt.previous) return receipt.previous;
  const claimed = receipt.claim(id, value.deviceId, {
    operation: value.operation,
    executionMode: "claude-managed",
    runtimeBootId: bootId,
    ...(value.publicInputHash ? { publicInputHash: value.publicInputHash } : {}),
  });
  if (claimed) return claimed;
  const result = {
    accepted: false,
    completed: false,
    controlOutcome: "not-dispatched",
    requestId: value.requestId,
    sessionId: id,
    runtimeBootId: bootId,
    error: reason,
    ...(value.publicInputHash ? { publicInputHash: value.publicInputHash } : {}),
  };
  receipt.finish(result);
  return result;
}

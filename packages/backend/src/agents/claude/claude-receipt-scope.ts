import { readPendingManagedCommands, type UnknownManagedCommands } from "../../managed-ledger";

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

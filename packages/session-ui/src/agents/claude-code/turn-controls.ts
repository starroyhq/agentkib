import type { Approval, Live } from "@agentkib/web-client";
import type { SessionTurnControlRegistration } from "../session-turn-controls";

/** Older hosts identify a terminal follower by mode, including when its bridge disconnects. */
export function isLegacyClaudeFollower(live: Live): boolean {
  return live.executionMode === "claude-follower";
}

export const claudeTurnControls: SessionTurnControlRegistration = {
  allowsSendStatus: (live) => live.status === "released",
  stopRequiresCapability: (live) => live.execution?.owner === "terminal",
};

export function matchesManagedClaudeApproval(previous: Live, next: Live, approval: Approval) {
  return (
    next.sessionId === previous.sessionId &&
    next.executionMode === "claude-managed" &&
    next.executionLocation === "agentkib" &&
    next.runtimeBootId === previous.runtimeBootId &&
    next.turnId === approval.turnId &&
    (next.status === "waiting-approval" || next.status === "waiting-input") &&
    (next.execution == null || next.execution.owner === "agentkib") &&
    !next.ownershipReason &&
    !next.reconciliation &&
    !next.cancelling &&
    next.approvals?.some((item) => JSON.stringify(item) === JSON.stringify(approval))
  );
}

import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";

/** Compaction is independent of turn status and does not invalidate native approvals or stop. */
export function activityBlocks(snapshot: Record<string, unknown>, operation: string): boolean {
  return (
    snapshot.activity === "compacting" &&
    ([
      "send",
      "compact",
      "steer",
      "settings",
      "release",
      "delete",
      "fork",
      "adopt",
      "resume",
      "queue-start",
      "worktree-create",
      "branch-switch",
    ].includes(operation) ||
      operation.startsWith("goal-"))
  );
}
export function assertActivityAllows(snapshot: Record<string, unknown>, operation: string): void {
  if (activityBlocks(snapshot, operation)) throw new Error("session-compacting");
}

export function compactingRejection(
  request: { requestId: string; sessionId?: string },
  runtimeBootId: string,
) {
  return {
    accepted: false,
    completed: false,
    controlOutcome: "not-dispatched",
    reason: REMOTE_ERROR_CODES.sessionCompacting,
    sessionId: request.sessionId,
    requestId: request.requestId,
    runtimeBootId,
  };
}

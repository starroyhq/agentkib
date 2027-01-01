import { stableJson } from "./control-fingerprint";

export type CodexFollowerApprovalSelection = Readonly<
  | { kind: "unavailable" }
  | {
      kind: "follower";
      sessionId: string;
      workspaceId: string;
      generation: string;
      turnId: string;
      revision: number;
      approvalId: string | number;
      approvalVersion: string;
    }
>;

/** Freeze the selected approval before a decision waits for the audit store. */
export function captureCodexFollowerApproval(
  sessionId: string,
  live: Record<string, unknown>,
  approval: Record<string, unknown>,
): CodexFollowerApprovalSelection | undefined {
  if (live.executionMode !== "codex-follower") return;
  const { workspaceId, connectionGeneration, revision, turnId } = live;
  const { requestId: approvalId } = approval;
  if (
    live.sessionId !== sessionId ||
    typeof workspaceId !== "string" ||
    typeof connectionGeneration !== "string" ||
    !connectionGeneration ||
    typeof revision !== "number" ||
    typeof turnId !== "string" ||
    approval.turnId !== turnId ||
    (typeof approvalId !== "string" && typeof approvalId !== "number")
  )
    return { kind: "unavailable" };
  return {
    kind: "follower",
    sessionId,
    workspaceId,
    generation: connectionGeneration,
    turnId,
    revision,
    approvalId,
    approvalVersion: stableJson(approval),
  };
}

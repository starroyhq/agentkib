import { stableJson } from "./control-fingerprint";

type CodexFollowerTarget = Readonly<{
  sessionId: string;
  workspaceId: string;
  generation: string;
  turnId: string;
  revision: number;
}>;
type Unavailable = Readonly<{ kind: "unavailable" }>;
export type CodexFollowerApprovalSelection =
  | Unavailable
  | (CodexFollowerTarget &
      Readonly<{
        kind: "follower";
        approvalId: string | number;
        approvalVersion: string;
      }>);
export type CodexFollowerStopSelection =
  | Unavailable
  | (CodexFollowerTarget & Readonly<{ kind: "follower-stop" }>);
export type CodexFollowerControlSelection =
  | CodexFollowerApprovalSelection
  | CodexFollowerStopSelection;

function captureFollowerTarget(
  sessionId: string,
  live: Record<string, unknown>,
): CodexFollowerTarget | undefined {
  const { workspaceId, connectionGeneration, revision, turnId } = live;
  if (
    live.sessionId !== sessionId ||
    typeof workspaceId !== "string" ||
    typeof connectionGeneration !== "string" ||
    !connectionGeneration ||
    typeof revision !== "number" ||
    typeof turnId !== "string"
  )
    return;
  return { sessionId, workspaceId, generation: connectionGeneration, revision, turnId };
}

/** Freeze the selected approval before a decision waits for the audit store. */
export function captureCodexFollowerApproval(
  sessionId: string,
  live: Record<string, unknown>,
  approval: Record<string, unknown>,
): CodexFollowerApprovalSelection | undefined {
  if (live.executionMode !== "codex-follower") return;
  const target = captureFollowerTarget(sessionId, live);
  const { requestId: approvalId } = approval;
  if (
    !target ||
    approval.turnId !== target.turnId ||
    (typeof approvalId !== "string" && typeof approvalId !== "number")
  )
    return { kind: "unavailable" };
  return { kind: "follower", ...target, approvalId, approvalVersion: stableJson(approval) };
}

/** Freeze the follower selected by the first stop read, before provider entry. */
export function captureCodexFollowerStop(
  sessionId: string,
  live: Record<string, unknown>,
): CodexFollowerStopSelection | undefined {
  if (live.executionMode !== "codex-follower") return;
  const target = captureFollowerTarget(sessionId, live);
  return target && live.stopEnabled === true
    ? { kind: "follower-stop", ...target }
    : { kind: "unavailable" };
}

import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { EffectSourceCheck } from "../../managed/effect-permission";
import { LeadCallerAbandonedError } from "../../orchestration/lead-caller-abandoned";
import { stableJson } from "../../sessions/control-fingerprint";
import type { CodexFollowerApprovalSelection } from "../../sessions/follower-approval-selection";
import type { CodexFollowerRecord } from "./desktop-follower";

/** The follower generation binds the immutable owner and native conversation of its state. */
export function codexFollowerApprovalSource(
  selection: CodexFollowerApprovalSelection | undefined,
  request: {
    sessionId: string;
    turnId?: string;
    approvalId?: string | number;
    expectedRevision: number;
  },
  follower: CodexFollowerRecord,
  workspaceId: string,
): EffectSourceCheck | undefined {
  if (
    selection?.kind !== "follower" ||
    selection.sessionId !== request.sessionId ||
    selection.workspaceId !== workspaceId ||
    selection.workspaceId !== follower.workspaceId ||
    selection.turnId !== request.turnId ||
    selection.revision !== request.expectedRevision ||
    selection.approvalId !== request.approvalId
  )
    return;
  const state = follower.bridge.selectedState;
  if (
    !state ||
    !follower.bridge.connected ||
    state.conversationId !== follower.nativeId ||
    state.settingsWriteScope !== selection.generation ||
    state.revision !== selection.revision ||
    state.activeTurn() !== selection.turnId
  )
    return;
  const [approval, duplicate] = state
    .approvals(true)
    .filter((item) => item.requestId === selection.approvalId && item.turnId === selection.turnId);
  if (!approval || duplicate || stableJson(approval) !== selection.approvalVersion) return;
  // The state rejects conflicting content at an equal revision. The synchronous
  // handoff check only compares the already verified instance and version.
  return () => {
    if (
      !follower.bridge.connected ||
      follower.bridge.selectedState !== state ||
      state.revision !== selection.revision
    )
      throw new LeadCallerAbandonedError(REMOTE_ERROR_CODES.workerStaleOrDisabledControl);
  };
}

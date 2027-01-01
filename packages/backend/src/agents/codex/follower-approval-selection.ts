import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { EffectSourceCheck } from "../../managed/effect-permission";
import { LeadCallerAbandonedError } from "../../orchestration/lead-caller-abandoned";
import { stableJson } from "../../sessions/control-fingerprint";
import type { CodexFollowerControlSelection } from "../../sessions/follower-approval-selection";
import type { CodexFollowerRecord } from "./desktop-follower";

type SelectedFollower = Exclude<CodexFollowerControlSelection, { kind: "unavailable" }>;
type FollowerControl = {
  operation: string;
  sessionId: string;
  turnId?: string;
  approvalId?: string | number;
  expectedRevision: number;
};

function followerTarget(
  selection: SelectedFollower,
  request: FollowerControl,
  follower: CodexFollowerRecord,
  workspaceId: string,
) {
  if (
    selection.sessionId !== request.sessionId ||
    selection.workspaceId !== workspaceId ||
    selection.workspaceId !== follower.workspaceId ||
    selection.turnId !== request.turnId ||
    selection.revision !== request.expectedRevision
  )
    return;
  const { bridge } = follower;
  const state = bridge.selectedState;
  if (
    !state ||
    !bridge.connected ||
    state.conversationId !== follower.nativeId ||
    state.settingsWriteScope !== selection.generation ||
    state.revision !== selection.revision ||
    state.activeTurn() !== selection.turnId
  )
    return;
  return { bridge, state };
}

/** Bind the request to the original state on the concrete follower connection. */
export function codexFollowerSelectionSource(
  selection: CodexFollowerControlSelection | undefined,
  request: FollowerControl,
  follower: CodexFollowerRecord,
  workspaceId: string,
): EffectSourceCheck | undefined {
  if (!selection || selection.kind === "unavailable") return;
  if (
    selection.kind === "follower-stop"
      ? request.operation !== "stop"
      : request.operation !== "approve" || selection.approvalId !== request.approvalId
  )
    return;
  const target = followerTarget(selection, request, follower, workspaceId);
  if (!target) return;
  const { bridge, state } = target;
  if (selection.kind === "follower") {
    const [approval, duplicate] = state
      .approvals(true)
      .filter(
        (item) => item.requestId === selection.approvalId && item.turnId === selection.turnId,
      );
    if (!approval || duplicate || stableJson(approval) !== selection.approvalVersion) return;
  }
  // The bridge owns one connection. Its selected state binds its immutable owner and turn generation.
  return () => {
    if (
      !bridge.connected ||
      bridge.selectedState !== state ||
      state.revision !== selection.revision
    )
      throw new LeadCallerAbandonedError(REMOTE_ERROR_CODES.workerStaleOrDisabledControl);
  };
}

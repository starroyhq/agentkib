import type { SessionStore } from "../../session-store";
import type { ClaudeRecord } from "./claude-managed-record";
import type { SessionReaders } from "../../session-readers";
import type { ClaudeTerminalHandoverSource } from "./claude-bridge";
import type { ClaudeOwnershipRead } from "./claude-session-owner";

type ClaudeReadTarget = Pick<
  ReturnType<SessionReaders["verifiedClaudeReadSource"]>,
  "nativeId" | "workspaceId" | "workspace" | "directoryMissing"
>;

export type ClaudeIdleSendObservation = {
  target?: ClaudeReadTarget;
  version?: string | null;
  freshOwnership?: ClaudeOwnershipRead;
  worker?: false;
};

export function idleClaudeBindingRefusal(
  target: ClaudeReadTarget,
  binding: ClaudeTerminalHandoverSource | undefined,
) {
  if (binding?.reason) return binding.reason;
  if (
    binding &&
    (binding.target.nativeId !== target.nativeId ||
      binding.target.workspaceId !== target.workspaceId ||
      binding.target.workspace !== target.workspace)
  )
    return "claude-terminal-handover-workspace-unavailable";
}

export function unownedClaudeLive(
  id: string,
  bootId: string,
  target: ClaudeReadTarget,
  reason: string | null,
  unconfirmed: boolean,
  revision: number,
  controls: boolean,
  version: string | null,
  usage: unknown,
) {
  return {
    sessionId: id,
    workspaceId: target.workspaceId,
    sourceSessionId: target.nativeId,
    runtimeBootId: bootId,
    executionMode: "claude-managed",
    executionLocation:
      reason === "claude-owner-busy" || reason === "claude-background-session-running"
        ? "external"
        : null,
    ownershipReason: reason,
    status: unconfirmed ? "outcome-unknown" : version ? "idle" : "unsupported",
    revision,
    turnId: null,
    sendEnabled: controls && !reason && !unconfirmed,
    stopEnabled: false,
    approvals: [],
    questions: [],
    streamText: "",
    reason: unconfirmed ? "control-outcome-unconfirmed" : reason,
    cliVersion: version,
    permissionMode: "cli-configured",
    usage,
  };
}

export function readClaudeNativeTarget(
  sessions: SessionReaders,
  store: SessionStore,
  id: string,
  managed: ClaudeRecord | null,
  verifyStoredTranscript: boolean,
) {
  if (managed) {
    const { workspaceId, workspace, nativeId } = managed;
    if (verifyStoredTranscript && !managed.fresh)
      sessions.verifiedClaudeControlTarget(nativeId, workspace);
    return { workspaceId, workspace, nativeId };
  }
  const { workspaceId, workspace, nativeId, directoryMissing } =
    sessions.verifiedClaudeReadSource(id);
  if (directoryMissing) throw new Error("session-directory-missing");
  if (store.get(id)?.availability !== "readable") throw new Error("session-unavailable");
  return { workspaceId, workspace, nativeId };
}

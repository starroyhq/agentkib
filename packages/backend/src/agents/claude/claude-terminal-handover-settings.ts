import { isClaudePermissionMode } from "@agentkib/runtime-protocol";
import type { ClaudeTerminalHandoverSource } from "./claude-bridge";
import { readClaudeTranscriptObservation } from "./claude-context-usage";
import { readClaudeTerminalMainModel } from "./claude-terminal-turn-evidence";
import type { ClaudeTranscriptProofs } from "./claude-transcript-proof";

export type LiveHandover = { liveModel?: string };

export function readClaudeHandoverPermission(transcript: string, nativeId: string) {
  const { permissionMode } = readClaudeTranscriptObservation(
    transcript,
    nativeId,
    "terminal-usage",
  );
  if (!isClaudePermissionMode(permissionMode))
    throw new Error("claude-terminal-handover-permission-unconfirmed");
  return permissionMode;
}

export async function readClaudeHandoverSettings(
  transcript: string,
  nativeId: string,
  active?: LiveHandover,
) {
  const model = active?.liveModel ?? (await readClaudeTerminalMainModel(transcript, nativeId));
  // A remote terminal exit immediately starts a continuation. A stopped terminal can
  // be adopted without starting Claude or relying on an unconfirmed model.
  if (!model && active) throw new Error("claude-terminal-handover-model-unconfirmed");
  return {
    ...(model ? { model } : {}),
    permissionMode: readClaudeHandoverPermission(transcript, nativeId),
  };
}

export async function proveClaudeHandoverSettings(
  resume: () => ReturnType<ClaudeTranscriptProofs["resume"]>,
  readSettings: () => ReturnType<typeof readClaudeHandoverSettings>,
) {
  const before = resume();
  const settings = await readSettings();
  return {
    settings,
    confirm: () => {
      const after = resume();
      if (after.version !== before.version) throw new Error("claude-session-fingerprint-changed");
      return { fingerprint: after.fingerprint, terminalHandoverTranscript: after.transcript };
    },
  };
}

/** Reports can be appended while the model is read. Use this snapshot for both writes. */
export function currentClaudeHandoverSource(
  source: ClaudeTerminalHandoverSource,
  current: ClaudeTerminalHandoverSource | undefined,
): ClaudeTerminalHandoverSource {
  if (
    !current ||
    current.bindingId !== source.bindingId ||
    current.lastLeaseId !== source.lastLeaseId ||
    current.lastInstanceId !== source.lastInstanceId ||
    current.target.nativeId !== source.target.nativeId ||
    current.target.workspaceId !== source.target.workspaceId ||
    current.target.workspace !== source.target.workspace ||
    current.target.registeredWorkspace !== source.target.registeredWorkspace
  )
    throw new Error("unverified-session-identity");
  if (current.reason) throw new Error(current.reason);
  return current;
}

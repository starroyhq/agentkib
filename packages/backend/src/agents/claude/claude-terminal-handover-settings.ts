import { isClaudePermissionMode } from "@agentkib/runtime-protocol";
import type { ClaudeTerminalHandoverSource } from "./claude-bridge";
import { readClaudeTranscriptObservation } from "./claude-context-usage";
import { readClaudeTerminalMainModel } from "./claude-terminal-turn-evidence";
import type { ClaudeTranscriptProofs } from "./claude-transcript-proof";

export async function readClaudeHandoverSettings(
  transcript: string,
  nativeId: string,
  liveModel?: string,
) {
  const model = liveModel ?? (await readClaudeTerminalMainModel(transcript, nativeId));
  if (!model) throw new Error("claude-terminal-handover-model-unconfirmed");
  const { permissionMode } = readClaudeTranscriptObservation(
    transcript,
    nativeId,
    "terminal-usage",
  );
  if (!isClaudePermissionMode(permissionMode))
    throw new Error("claude-terminal-handover-permission-unconfirmed");
  return { model, permissionMode };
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
      return after.fingerprint;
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

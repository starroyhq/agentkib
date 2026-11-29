import { isClaudePermissionMode } from "@agentkib/runtime-protocol";
import { readClaudeTranscriptObservation } from "./claude-context-usage";
import { readClaudeTerminalMainModel } from "./claude-terminal-turn-evidence";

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

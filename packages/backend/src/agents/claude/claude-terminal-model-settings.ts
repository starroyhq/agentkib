import {
  claudeModelDisplayName,
  isClaudePermissionMode,
  type ClaudeBridgeSnapshot,
} from "@agentkib/runtime-protocol";
import {
  readClaudeTranscriptModel,
  readClaudeTranscriptObservation,
  type ClaudeTranscriptObservation,
} from "./claude-context-usage";

export function readClaudeTerminalHandoverSettings(
  transcript: string,
  nativeId: string,
  modelAtExit?: string,
) {
  const { permissionMode } = readClaudeTranscriptObservation(
    transcript,
    nativeId,
    "terminal-usage",
  );
  const model = modelAtExit ?? readClaudeTranscriptModel(transcript, nativeId);
  if (!model) throw new Error("claude-terminal-handover-model-unconfirmed");
  if (!isClaudePermissionMode(permissionMode))
    throw new Error("claude-terminal-handover-permission-unconfirmed");
  return { model, permissionMode };
}

export const unobservedClaudeTerminalSettings = {
  available: false,
  current: {},
  applicationStatus: "unknown",
} as const;

export function claudeTerminalSettings(
  snapshot: ClaudeBridgeSnapshot | null,
  observation: ClaudeTranscriptObservation | undefined,
  permissionMode: ClaudeTranscriptObservation["permissionMode"] | null,
) {
  const model = snapshot?.model ?? null;
  const window = snapshot?.usage?.window;
  const readonly = { available: false, reason: "claude-follower-settings-unavailable" };
  return {
    available: true,
    current: {
      model,
      effort: null,
      permissionMode,
      ...(window && window > 0 ? { maxContextTokens: window } : {}),
    },
    ...(model ? { selected: { model }, applicationStatus: "confirmed" as const } : {}),
    models: model ? [{ id: model, name: claudeModelDisplayName(model) ?? model, efforts: [] }] : [],
    ...(observation?.model ? { historicalSettings: { model: observation.model } } : {}),
    ...(observation?.usage.available ? { historicalUsage: observation.usage } : {}),
    defaults: {},
    permissionModes: [],
    policies: [],
    serviceTiers: [],
    writable: Object.fromEntries(
      ["model", "effort", "mode", "policy", "serviceTier", "permissionMode", "restoreDefaults"].map(
        (key) => [key, readonly],
      ),
    ),
  };
}

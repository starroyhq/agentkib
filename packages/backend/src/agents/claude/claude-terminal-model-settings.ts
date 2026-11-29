import { claudeModelDisplayName, type ClaudeBridgeSnapshot } from "@agentkib/runtime-protocol";
import type { ClaudeTranscriptObservation } from "./claude-context-usage";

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

import {
  claudeModelIdentity,
  isClaudePermissionMode,
  REMOTE_ERROR_CODES,
  type ClaudeCommandEntry,
} from "@agentkib/runtime-protocol";
import { object } from "./claude-managed-io";
import type {
  ClaudeEffort,
  ClaudeModelOption,
  ClaudeObservedPermissionMode,
  ClaudeRunnerEffectiveSettings,
} from "./claude-managed-runner";

export const effortLevels: ClaudeEffort[] = ["low", "medium", "high", "xhigh", "max"];
export function claudeEffortNeedsModel(
  requireExplicitModel: boolean,
  selectedModel?: string | null,
) {
  return requireExplicitModel && !selectedModel;
}

export const shortString = (value: unknown, max: number): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  Buffer.byteLength(value) <= max &&
  !Array.from(value).some(
    (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
  );

export function confirmedClaudeAppliedSettings(
  applied: unknown,
  expectedModel: string | null,
  models: ClaudeModelOption[],
): (Pick<ClaudeRunnerEffectiveSettings, "model"> & { effort?: ClaudeEffort }) | undefined {
  if (!object(applied) || !shortString(applied.model, 256)) return;
  const { model, effort } = applied;
  if (
    expectedModel &&
    model !== expectedModel &&
    claudeModelIdentity(models, expectedModel) !== model.trim().toLowerCase()
  )
    return;
  return { model, ...(effortLevels.includes(effort) && { effort }) };
}

/**
 * Maps a `permissionMode` the CLI reported to the closed set AgentKib can show. The CLI's
 * `--permission-mode manual` spelling means `default`; anything else, including values a newer
 * CLI might add, is unknown (null) rather than guessed.
 */
export function normalizeObservedPermissionMode(
  value: unknown,
): ClaudeObservedPermissionMode | null {
  if (value === "manual") return "default";
  if (isClaudePermissionMode(value) || value === "dontAsk" || value === "bypassPermissions")
    return value;
  return null;
}

export function validateRunnerSettings(
  value: ClaudeRunnerEffectiveSettings,
  requireExplicitEffortModel = false,
  changesEffort = value.effort !== null,
): void {
  if (value.model !== null && !shortString(value.model, 256))
    throw new Error("invalid Claude model");
  if (value.effort !== null && !effortLevels.includes(value.effort))
    throw new Error("invalid Claude effort");
  if (changesEffort && claudeEffortNeedsModel(requireExplicitEffortModel, value.model))
    throw new Error(REMOTE_ERROR_CODES.nativeModelUnconfirmed);
  if (value.permissionMode !== null && !isClaudePermissionMode(value.permissionMode))
    throw new Error("unsupported Claude permission mode");
}

export function projectCommands(value: unknown): ClaudeCommandEntry[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 2048)
    throw new Error("invalid Claude command catalog");
  return value.map((entry: unknown) => {
    if (!object(entry) || !shortString(entry.name, 256)) throw new Error("invalid Claude command");
    // `builtin` and `aliases` decide which commands a remote device may run (claude-commands).
    const aliases = Array.isArray(entry.aliases)
      ? entry.aliases.filter((alias: unknown) => shortString(alias, 256)).slice(0, 16)
      : [];
    return {
      name: entry.name,
      ...(shortString(entry.description, 4096) ? { description: entry.description } : {}),
      ...(shortString(entry.argumentHint, 1024) ? { argumentHint: entry.argumentHint } : {}),
      ...(entry.builtin === true ? { builtin: true } : {}),
      ...(aliases.length ? { aliases } : {}),
    };
  });
}

export function readClaudeRunnerCatalog(value: unknown) {
  if (value !== undefined && !object(value)) throw new Error("invalid Claude initialization data");
  const payload = object(value) ? value : {};
  if (
    payload.models !== undefined &&
    (!Array.isArray(payload.models) || payload.models.length > 256)
  )
    throw new Error("invalid Claude model catalog");
  const models: ClaudeModelOption[] = (payload.models ?? []).map((entry: unknown) => {
    if (!object(entry) || !shortString(entry.value, 256) || !shortString(entry.displayName, 512))
      throw new Error("invalid Claude model option");
    if (entry.resolvedModel !== undefined && !shortString(entry.resolvedModel, 256))
      throw new Error("invalid Claude resolved model");
    const levels = entry.supportedEffortLevels;
    if (
      levels !== undefined &&
      (!Array.isArray(levels) ||
        levels.length > 5 ||
        levels.some((level: unknown) => !effortLevels.includes(level as ClaudeEffort)))
    )
      throw new Error("invalid Claude model effort options");
    return {
      value: entry.value,
      ...(entry.resolvedModel !== undefined ? { resolvedModel: entry.resolvedModel } : {}),
      displayName: entry.displayName,
      ...(entry.supportsAutoMode === true ? { supportsAutoMode: true as const } : {}),
      ...(shortString(entry.description, 4096) ? { description: entry.description } : {}),
      ...(levels ? { supportedEffortLevels: [...new Set(levels)] as ClaudeEffort[] } : {}),
    };
  });
  return { models, commands: projectCommands(payload.commands) };
}

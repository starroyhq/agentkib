import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { ClaudeHostState, ClaudeSettings } from "./claude-host-state";

export type NativeHandoverModelState = {
  generation: number;
  baselineTurnId?: string;
  evidence?: { turnId: string; model: string };
};

export function isExplainedClaudeSettingsError(reason: string): boolean {
  return (
    reason === "unsupported-model" ||
    reason === "unsupported-effort" ||
    reason === REMOTE_ERROR_CODES.nativeModelUnconfirmed
  );
}

export function beginNativeHandoverModel(host: ClaudeHostState, turnId?: unknown): void {
  host.nativeHandoverModel = {
    generation: (host.nativeHandoverModel?.generation ?? 0) + 1,
    ...(typeof turnId === "string" && { baselineTurnId: turnId }),
  };
}

export function commitClaudeSettings(
  host: ClaudeHostState,
  next: ClaudeSettings,
  turnId: unknown,
  resetDefaults: unknown,
): void {
  if (host.nativeHandoverModel && (next.model !== host.settings.model || resetDefaults === true))
    beginNativeHandoverModel(host, turnId);
  host.settings = next;
}

/** Undefined uses normal settings display; null means native resume has no model proof yet. */
export function displayNativeHandoverModel(host: ClaudeHostState): string | null | undefined {
  const state = host.nativeHandoverModel;
  if (state && !host.settings.model) return state.evidence?.model ?? null;
}

export function projectNativeHandoverModel(host: ClaudeHostState, unavailable = false) {
  const model = displayNativeHandoverModel(host);
  return model === undefined ? {} : { model: unavailable ? null : model };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function projectStagedClaudeSettings(
  live: Record<string, unknown>,
  host: ClaudeHostState,
  next: ClaudeSettings,
  revision: number,
  resetDefaults: unknown,
) {
  const draft = { ...host };
  commitClaudeSettings(draft, next, live.turnId, resetDefaults);
  const model = displayNativeHandoverModel(draft);
  const settings = asRecord(live.settings);
  const current = asRecord(settings.current);
  return {
    ...live,
    ...projectNativeHandoverModel(draft),
    revision,
    settings: {
      ...settings,
      ...(model !== undefined && { current: { ...current, model, effort: null } }),
      selected: next,
      applicationStatus: "pending",
    },
  };
}

export function acceptNativeHandoverModel(
  host: ClaudeHostState,
  generation: number,
  turnId: string,
  model: string,
): boolean {
  const state = host.nativeHandoverModel;
  if (
    state?.generation !== generation ||
    host.settings.model ||
    state.baselineTurnId === turnId ||
    state.evidence?.turnId === turnId
  )
    return false;
  state.evidence = { turnId, model };
  host.revision++;
  return true;
}

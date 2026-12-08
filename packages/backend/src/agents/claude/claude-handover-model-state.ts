import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { stableJson } from "../../sessions/control-admission";
import type { ClaudeHostState, ClaudeSettings } from "./claude-host-state";
import { resumeClaudeScheduleAfterSettingsChange } from "./claude-schedule-recovery";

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

export function assertStagedSettingsRevision(
  before: ClaudeHostState,
  current: ClaudeHostState | null,
  restoringNativeDefaults: boolean,
): void {
  if (current?.revision === before.revision) return;
  if (!current || !restoringNativeDefaults) throw new Error("stale-Claude-revision");
  // Report delivery can enqueue or merge pending reports while an idle runner retires.
  // They do not modify native work or the selection being applied to the replacement.
  const settingsScope = ({ revision: _revision, work, ...state }: ClaudeHostState) => ({
    ...state,
    work: work.filter((item) => item.kind !== "report" || item.status !== "pending"),
  });
  if (stableJson(settingsScope(before)) !== stableJson(settingsScope(current)))
    throw new Error("stale-Claude-revision");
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

export function commitManagedClaudeSettings(
  host: ClaudeHostState,
  next: ClaudeSettings,
  turnId: unknown,
  resetDefaults: unknown,
): void {
  if (stableJson(host.settings) !== stableJson(next)) resumeClaudeScheduleAfterSettingsChange(host);
  commitClaudeSettings(host, next, turnId, resetDefaults);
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

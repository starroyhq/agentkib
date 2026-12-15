import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  DESKTOP_ACCENT_THEME_IDS,
  REMOTE_ERROR_CODES,
  isSendWhileRunning,
  isSendWhileRunningWrite,
  type SendWhileRunningWrite,
} from "@agentkib/runtime-protocol";

const THEMES = ["system", "light", "dark"];
export const ACCENTS = DESKTOP_ACCENT_THEME_IDS;
const ICONS = ["white", "black"];
const CLOSE_BEHAVIORS = ["minimize-to-tray", "quit"];

export function readPreferences(dataDir: string): Record<string, unknown> {
  return readPreferenceFile(dataDir, false);
}

function readPreferenceFile(dataDir: string, writing: boolean): Record<string, unknown> {
  const file = path.join(dataDir, "preferences.json");
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === "ENOENT" &&
      (!writing || !lstatSync(file, { throwIfNoEntry: false }))
    )
      return {};
    if (writing) throw new Error(REMOTE_ERROR_CODES.invalidSavedConfiguration, { cause: error });
    if (error instanceof SyntaxError) return {};
    throw error;
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value))
    return value as Record<string, unknown>;
  if (writing) throw new Error(REMOTE_ERROR_CODES.invalidSavedConfiguration);
  return {};
}

/** The indexed session scope is unavailable if its persisted preference cannot be verified. */
export function indexedSessionScopeEnabled(dataDir: string): boolean {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path.join(dataDir, "preferences.json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw new Error("index-disabled");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("index-disabled");
  const enabled = (value as Record<string, unknown>).session_index_enabled;
  return enabled === undefined || enabled === true;
}

/** Callers serialize updates to preferences.json through the TypeScript owner. */
export function writePreference(dataDir: string, key: string, value: unknown): void {
  writePreferences(dataDir, { [key]: value });
}

export function writePreferences(
  dataDir: string,
  changes: Record<string, unknown>,
  onReplaced?: () => void,
): void {
  const preferences = { ...readPreferenceFile(dataDir, true), ...changes };
  mkdirSync(dataDir, { recursive: true });
  const destination = path.join(dataDir, "preferences.json");
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(preferences, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, destination);
    onReplaced?.();
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** The migration uses the same synchronous owner as all writes to preferences.json. */
export function followUpPreference(dataDir: string, update?: SendWhileRunningWrite) {
  const key = "send_while_running_preference";
  const saved = readPreferenceFile(dataDir, update !== undefined)[key];
  const preference = isSendWhileRunning(saved) ? saved : null;
  if (!update || (update.ifUnset && preference !== null) || preference === update.preference)
    return { preference, changed: false };
  writePreference(dataDir, key, update.preference);
  return { preference: update.preference, changed: true };
}

export function requestFollowUpPreference(dataDir: string, params: Record<string, unknown>) {
  if (!Object.keys(params).length) return followUpPreference(dataDir);
  if (!isSendWhileRunningWrite(params)) throw new Error(REMOTE_ERROR_CODES.invalidInput);
  return followUpPreference(dataDir, params);
}

export function preferenceSnapshot(dataDir: string, environment: NodeJS.ProcessEnv) {
  const preferences = readPreferences(dataDir);
  const saved =
    typeof preferences.locale_preference === "string" ? preferences.locale_preference : "system";
  // Traditional Chinese was saved as "zh-TW" before it became "zh-Hant".
  const locale = saved === "zh-TW" ? "zh-Hant" : saved;
  const theme = member(preferences.theme_preference, THEMES) ?? "system";
  const width = preferences.sidebar_width_preference;
  return {
    close_behavior: member(preferences.close_behavior, CLOSE_BEHAVIORS),
    resume_after_quit: booleanPreference(preferences.resume_after_quit, true),
    locale_preference: locale,
    effective_locale: locale === "system" ? (environment.AGENTKIB_LOCALE ?? "en-US") : locale,
    theme_preference: theme,
    effective_theme: theme === "system" ? (environment.AGENTKIB_SYSTEM_THEME ?? "light") : theme,
    accent_theme_preference: member(preferences.accent_theme_preference, ACCENTS),
    sidebar_width_preference:
      typeof width === "number" && Number.isInteger(width) && width >= 240 && width <= 400
        ? Math.min(380, width)
        : null,
    app_icon_preference: member(preferences.app_icon_preference, ICONS) ?? "white",
    session_index_enabled: booleanPreference(preferences.session_index_enabled, true),
    session_content_search_enabled: booleanPreference(
      preferences.session_content_search_enabled,
      false,
    ),
    quota_auto_refresh_enabled: booleanPreference(preferences.quota_auto_refresh_enabled, false),
    local_auto_refresh_enabled: booleanPreference(preferences.local_auto_refresh_enabled, true),
    quota_auto_refresh_prompt_seen: booleanPreference(
      preferences.quota_auto_refresh_prompt_seen,
      false,
    ),
    onboarding: { version: 1, ...readOnboarding(preferences.onboarding) },
  };
}

function member(value: unknown, values: readonly string[]): string | null {
  return typeof value === "string" && values.includes(value) ? value : null;
}

function booleanPreference(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

export interface OnboardingPreferences {
  acknowledged_version: number;
  workspace_id: string | null;
  doctor_completed: boolean;
  repairable_count: number;
  repair_applied: boolean;
}
export function readOnboarding(value: unknown): OnboardingPreferences {
  const empty = {
    acknowledged_version: 0,
    workspace_id: null,
    doctor_completed: false,
    repairable_count: 0,
    repair_applied: false,
  };
  if (typeof value !== "object" || value === null || Array.isArray(value)) return empty;
  const row = value as Record<string, unknown>;
  const result = {
    ...empty,
    ...Object.fromEntries(
      Object.keys(empty)
        .filter((key) => key in row)
        .map((key) => [key, row[key]]),
    ),
  };
  if (
    !Number.isSafeInteger(result.acknowledged_version) ||
    result.acknowledged_version < 0 ||
    result.acknowledged_version > 4294967295 ||
    !Number.isSafeInteger(result.repairable_count) ||
    result.repairable_count < 0 ||
    !(result.workspace_id === null || typeof result.workspace_id === "string") ||
    typeof result.doctor_completed !== "boolean" ||
    typeof result.repair_applied !== "boolean"
  )
    return empty;
  return result;
}

export interface QuotaPreferences {
  hidden_providers: string[];
  hidden_windows: { provider_id: string; account_id?: string; kind: string; label: string }[];
}
export function parseQuotaPreferences(value: unknown): QuotaPreferences | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const providers = row.hidden_providers === undefined ? [] : row.hidden_providers;
  const windows = row.hidden_windows === undefined ? [] : row.hidden_windows;
  if (
    !Array.isArray(providers) ||
    providers.some((provider) => typeof provider !== "string") ||
    !Array.isArray(windows)
  )
    return null;
  const selectors: QuotaPreferences["hidden_windows"] = [];
  for (const window of windows) {
    if (typeof window !== "object" || window === null || Array.isArray(window)) return null;
    const { provider_id, account_id, kind, label } = window;
    if (
      typeof provider_id !== "string" ||
      typeof kind !== "string" ||
      typeof label !== "string" ||
      !(account_id == null || typeof account_id === "string")
    )
      return null;
    selectors.push({ provider_id, ...(account_id == null ? {} : { account_id }), kind, label });
  }
  return { hidden_providers: providers, hidden_windows: selectors };
}

export function normalizeQuotaPreferences(preferences: QuotaPreferences): QuotaPreferences {
  const compare = (left: string, right: string) =>
    Buffer.compare(Buffer.from(left), Buffer.from(right));
  const windows = preferences.hidden_windows
    .filter((value) => value.provider_id.trim() && value.kind.trim() && value.label.trim())
    .sort(
      (left, right) =>
        compare(left.provider_id, right.provider_id) ||
        (left.account_id === undefined
          ? right.account_id === undefined
            ? 0
            : -1
          : right.account_id === undefined
            ? 1
            : compare(left.account_id, right.account_id)) ||
        compare(left.kind, right.kind) ||
        compare(left.label, right.label),
    );
  return {
    hidden_providers: [
      ...new Set(preferences.hidden_providers.filter((value) => value.trim())),
    ].sort(compare),
    hidden_windows: windows.filter(
      (value, index) => index === 0 || JSON.stringify(windows[index - 1]) !== JSON.stringify(value),
    ),
  };
}

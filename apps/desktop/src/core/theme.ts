import { isAccentThemeId } from "@agentkib/runtime-protocol";
import type { AccentThemeId, EffectiveTheme, ThemePreference } from "./types";

export { DESKTOP_ACCENT_THEME_IDS as ACCENT_THEME_IDS } from "@agentkib/runtime-protocol";

export const DEFAULT_ACCENT_THEME: AccentThemeId = "minimal-neutral";

// Retired Desktop accent cache keys (including pre-D22 violet -> sakura) mapped without losing user choices.
const LEGACY_ACCENT_THEMES: Record<string, AccentThemeId> = Object.assign(
  Object.create(null) as Record<string, AccentThemeId>,
  {
    black: "minimal-neutral",
    neutral: "minimal-neutral",
    sky: "vtron",
    blue: "vtron",
    claude: "claude",
    terracotta: "claude",
    violet: "sakura",
    iris: "violet",
    emerald: "ocean-breeze",
    teal: "ocean-breeze",
    green: "ocean-breeze",
    rose: "sakura",
  },
);

const ACCENT_THEME_STORAGE_KEY = "agentkib.accent-theme";
const RENDERER_ACCENT_STORAGE_KEY = "agentkib.accent-theme.local";
const EFFECTIVE_THEME_STORAGE_KEY = "agentkib.effective-theme";
const THEME_PREFERENCE_STORAGE_KEY = "agentkib.cached-theme-preference";

export function systemTheme(): EffectiveTheme {
  return window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

export function applyTheme(theme: EffectiveTheme) {
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
}

export function cachedEffectiveTheme(): EffectiveTheme {
  try {
    if (window.localStorage.getItem(THEME_PREFERENCE_STORAGE_KEY) === "system") {
      return systemTheme();
    }
    const value = window.localStorage.getItem(EFFECTIVE_THEME_STORAGE_KEY);
    if (value === "light" || value === "dark") return value;
  } catch {
    // The system theme remains a safe fallback in restricted webviews.
  }
  return systemTheme();
}

export function cacheEffectiveTheme(theme: EffectiveTheme, preference?: ThemePreference) {
  try {
    window.localStorage.setItem(EFFECTIVE_THEME_STORAGE_KEY, theme);
    if (preference) window.localStorage.setItem(THEME_PREFERENCE_STORAGE_KEY, preference);
  } catch {
    // Startup appearance caching is best-effort.
  }
}

function readLocalRendererAccent(): { theme: "violet"; base: AccentThemeId | null } | null {
  try {
    const raw = window.localStorage.getItem(RENDERER_ACCENT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { theme?: unknown; base?: unknown };
    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.theme === "violet" &&
      (parsed.base === null || (parsed.base !== "violet" && isAccentThemeId(parsed.base)))
    ) {
      return { theme: "violet", base: parsed.base };
    }
  } catch {
    // Ignore unreadable local preference entries.
  }
  return null;
}

export function accentThemePreference(): AccentThemeId {
  try {
    const value = window.localStorage.getItem(ACCENT_THEME_STORAGE_KEY);
    if (!value) return DEFAULT_ACCENT_THEME;
    if (value === "violet") {
      // Distinguish explicit D22 Iris (marked in RENDERER_ACCENT_STORAGE_KEY) from legacy Desktop violet -> sakura.
      return readLocalRendererAccent()?.theme === "violet" ? "violet" : "sakura";
    }
    if (isAccentThemeId(value)) return value;
    return Object.hasOwn(LEGACY_ACCENT_THEMES, value)
      ? LEGACY_ACCENT_THEMES[value]!
      : DEFAULT_ACCENT_THEME;
  } catch {
    return DEFAULT_ACCENT_THEME;
  }
}

export function cacheAccentTheme(theme: AccentThemeId) {
  try {
    // "iris" avoids reusing the Desktop cache value that historically meant Sakura.
    window.localStorage.setItem(ACCENT_THEME_STORAGE_KEY, theme === "violet" ? "iris" : theme);
  } catch {
    // Startup appearance caching is best-effort.
  }
}

export function clearRendererAccentTheme() {
  try {
    window.localStorage.removeItem(RENDERER_ACCENT_STORAGE_KEY);
  } catch {
    // Best-effort cleanup.
  }
}

export function accentThemeToMigrate(
  runtimeAccent: AccentThemeId | null | undefined,
): AccentThemeId | undefined {
  const local = readLocalRendererAccent();
  if (runtimeAccent == null) return local?.theme ?? accentThemePreference();
  if (runtimeAccent === "violet") return;
  // The previous startup path wrote the default before binding a baseless Iris marker.
  if (
    local?.base === runtimeAccent ||
    (local?.base === null && runtimeAccent === DEFAULT_ACCENT_THEME)
  )
    return local.theme;
}

export function resolveRuntimeAccentTheme(
  runtimeAccent: AccentThemeId | null | undefined,
): AccentThemeId {
  if (runtimeAccent === undefined) return accentThemePreference();
  return accentThemeToMigrate(runtimeAccent) ?? runtimeAccent ?? DEFAULT_ACCENT_THEME;
}

export function applyAccentTheme(theme: AccentThemeId) {
  document.documentElement.dataset.accentTheme = theme;
}

let accentPreferenceRevision = 0;
let manualAccentWritesInFlight = 0;
let accentMigrationInFlight = false;

export function accentPreferenceVersion(): number {
  return accentPreferenceRevision;
}

export function isAccentPreferenceCurrent(version: number): boolean {
  return (
    manualAccentWritesInFlight === 0 &&
    !accentMigrationInFlight &&
    accentPreferenceRevision === version
  );
}

export function beginManualAccentUpdate(): () => void {
  accentPreferenceRevision += 1;
  manualAccentWritesInFlight += 1;
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    manualAccentWritesInFlight = Math.max(0, manualAccentWritesInFlight - 1);
    accentPreferenceRevision += 1;
  };
}

export function beginAccentMigration(
  expectedVersion: number,
): { complete: () => boolean; abort: () => void } | null {
  if (!isAccentPreferenceCurrent(expectedVersion)) return null;
  accentMigrationInFlight = true;
  let settled = false;
  return {
    complete: () => {
      if (settled) return false;
      settled = true;
      accentMigrationInFlight = false;
      if (manualAccentWritesInFlight > 0 || accentPreferenceRevision !== expectedVersion) {
        return false;
      }
      accentPreferenceRevision += 1;
      return true;
    },
    abort: () => {
      if (settled) return;
      settled = true;
      accentMigrationInFlight = false;
    },
  };
}

export function resetAccentPreferenceSyncForTest() {
  accentPreferenceRevision = 0;
  manualAccentWritesInFlight = 0;
  accentMigrationInFlight = false;
}

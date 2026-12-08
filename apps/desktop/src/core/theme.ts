import type { AccentThemeId, EffectiveTheme, ThemePreference } from "./types";

export type RendererAccentThemeId = AccentThemeId | "violet";

// These values are persisted user preference IDs. Keep them stable and migrate retired IDs.
export const ACCENT_THEME_IDS = [
  "minimal-neutral",
  "vtron",
  "claude",
  "violet",
  "ocean-breeze",
  "sakura",
] as const satisfies readonly RendererAccentThemeId[];

const BACKEND_ACCENT_THEME_IDS = [
  "minimal-neutral",
  "vtron",
  "claude",
  "sakura",
  "ocean-breeze",
] as const satisfies readonly AccentThemeId[];

export const DEFAULT_ACCENT_THEME: AccentThemeId = "minimal-neutral";

// Retired Desktop accent cache keys (including pre-D22 violet -> sakura) mapped without losing user choices.
const LEGACY_ACCENT_THEMES: Record<string, RendererAccentThemeId> = Object.assign(
  Object.create(null) as Record<string, RendererAccentThemeId>,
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

export function isBackendAccentThemeId(value: unknown): value is AccentThemeId {
  return typeof value === "string" && BACKEND_ACCENT_THEME_IDS.some((theme) => theme === value);
}

export function isAccentThemeId(value: unknown): value is RendererAccentThemeId {
  return typeof value === "string" && ACCENT_THEME_IDS.some((theme) => theme === value);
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
      (parsed.base === null || isBackendAccentThemeId(parsed.base))
    ) {
      return { theme: "violet", base: parsed.base };
    }
  } catch {
    // Ignore unreadable local preference entries.
  }
  return null;
}

export function accentThemePreference(): RendererAccentThemeId {
  try {
    const value = window.localStorage.getItem(ACCENT_THEME_STORAGE_KEY);
    if (!value) return DEFAULT_ACCENT_THEME;
    if (value === "violet") {
      // Distinguish explicit D22 Iris (marked in RENDERER_ACCENT_STORAGE_KEY) from legacy Desktop violet -> sakura.
      return readLocalRendererAccent()?.theme === "violet" ? "violet" : "sakura";
    }
    if (isBackendAccentThemeId(value)) return value;
    return Object.hasOwn(LEGACY_ACCENT_THEMES, value)
      ? LEGACY_ACCENT_THEMES[value]!
      : DEFAULT_ACCENT_THEME;
  } catch {
    return DEFAULT_ACCENT_THEME;
  }
}

export function backendAccentThemePreference(): AccentThemeId {
  const preference = accentThemePreference();
  return isBackendAccentThemeId(preference) ? preference : DEFAULT_ACCENT_THEME;
}

export function cacheAccentTheme(theme: RendererAccentThemeId) {
  try {
    window.localStorage.setItem(ACCENT_THEME_STORAGE_KEY, theme);
  } catch {
    // Startup appearance caching is best-effort.
  }
}

export function saveRendererAccentTheme(
  theme: Exclude<RendererAccentThemeId, AccentThemeId>,
  baseBackendTheme: AccentThemeId | null,
) {
  try {
    window.localStorage.setItem(
      RENDERER_ACCENT_STORAGE_KEY,
      JSON.stringify({ theme, base: baseBackendTheme }),
    );
    window.localStorage.setItem(ACCENT_THEME_STORAGE_KEY, theme);
  } catch {
    // Renderer accent persistence is best-effort.
  }
}

export function clearRendererAccentTheme() {
  try {
    window.localStorage.removeItem(RENDERER_ACCENT_STORAGE_KEY);
  } catch {
    // Best-effort cleanup.
  }
}

export function resolveRuntimeAccentTheme(
  runtimeAccent: AccentThemeId | null | undefined,
): RendererAccentThemeId {
  if (runtimeAccent === undefined) {
    return accentThemePreference();
  }
  const local = readLocalRendererAccent();
  if (local) {
    if (local.base === runtimeAccent) {
      return local.theme;
    }
    if (local.base === null && isBackendAccentThemeId(runtimeAccent)) {
      saveRendererAccentTheme(local.theme, runtimeAccent);
      return local.theme;
    }
    clearRendererAccentTheme();
  } else {
    clearRendererAccentTheme();
  }
  return runtimeAccent ?? accentThemePreference();
}

export function applyAccentTheme(theme: RendererAccentThemeId) {
  document.documentElement.dataset.accentTheme = theme;
}

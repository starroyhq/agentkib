import { useCallback, useState } from "react";

export const WEB_ACCENT_THEME_IDS = [
  "neutral",
  "blue",
  "terracotta",
  "violet",
  "teal",
  "sakura",
] as const;

export type WebAccentThemeId = (typeof WEB_ACCENT_THEME_IDS)[number];

export const DEFAULT_WEB_ACCENT: WebAccentThemeId = "neutral";
export const WEB_ACCENT_STORAGE_KEY = "agentkib.web.accent-theme";

// Compatibility: Map retired Web and Desktop accent IDs to the unified D22 six-theme set.
const WEB_ACCENT_ALIASES: Record<string, WebAccentThemeId> = Object.assign(
  Object.create(null) as Record<string, WebAccentThemeId>,
  {
    neutral: "neutral",
    "minimal-neutral": "neutral",
    black: "neutral",
    blue: "blue",
    vtron: "blue",
    sky: "blue",
    terracotta: "terracotta",
    violet: "violet",
    iris: "violet",
    teal: "teal",
    green: "teal",
    "ocean-breeze": "teal",
    emerald: "teal",
    sakura: "sakura",
    rose: "sakura",
  },
);

export function normalizeWebAccent(value?: string | null): WebAccentThemeId {
  if (!value || !Object.hasOwn(WEB_ACCENT_ALIASES, value)) return DEFAULT_WEB_ACCENT;
  return WEB_ACCENT_ALIASES[value]!;
}

export function readWebAccent(): WebAccentThemeId {
  try {
    return normalizeWebAccent(window.localStorage.getItem(WEB_ACCENT_STORAGE_KEY));
  } catch {
    return DEFAULT_WEB_ACCENT;
  }
}

export function writeWebAccent(accent: WebAccentThemeId) {
  try {
    window.localStorage.setItem(WEB_ACCENT_STORAGE_KEY, accent);
  } catch {
    // Preference storage is best-effort in restricted browsers.
  }
}

export function useWebAccent(): [WebAccentThemeId, (next: string) => void] {
  const [accent, setAccentState] = useState<WebAccentThemeId>(() => readWebAccent());
  const setAccent = useCallback((next: string) => {
    const normalized = normalizeWebAccent(next);
    setAccentState(normalized);
    writeWebAccent(normalized);
  }, []);
  return [accent, setAccent];
}

export function useWebPreferences<Locale extends string>(
  initialLocale: Locale,
  initialTheme: string,
) {
  const [locale, setLocale] = useState<Locale>(initialLocale);
  const [theme, setTheme] = useState(initialTheme);
  const [accent, setAccent] = useWebAccent();
  return { locale, setLocale, theme, setTheme, accent, setAccent };
}

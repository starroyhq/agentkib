// Persisted desktop preference IDs shared by the renderer, IPC and runtime.
export const DESKTOP_ACCENT_THEME_IDS = [
  "minimal-neutral",
  "vtron",
  "claude",
  "violet",
  "ocean-breeze",
  "sakura",
] as const;

export type AccentThemeId = (typeof DESKTOP_ACCENT_THEME_IDS)[number];

export function isAccentThemeId(value: unknown): value is AccentThemeId {
  return DESKTOP_ACCENT_THEME_IDS.some((theme) => theme === value);
}

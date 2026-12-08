import { useEffect } from "react";
import type { InteractionLocale } from "../../interaction-model";
import { DEFAULT_WEB_ACCENT, normalizeWebAccent } from "./web-accent";

export function useAppearance(
  locale: InteractionLocale,
  theme: string,
  accent: string = DEFAULT_WEB_ACCENT,
  enabled = true,
) {
  useEffect(() => {
    if (!enabled) return;
    const root = document.documentElement;
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    const apply = () =>
      root.classList.toggle("dark", theme === "dark" || (theme === "system" && !!media?.matches));
    root.lang = locale;
    root.dataset.theme = theme;
    root.dataset.accent = normalizeWebAccent(accent);
    apply();
    media?.addEventListener("change", apply);
    return () => media?.removeEventListener("change", apply);
  }, [locale, theme, accent, enabled]);
}

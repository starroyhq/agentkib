import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { api } from "@/core/api";
import { desktopApi } from "@/core/desktop";
import { changeLocale } from "@/core/i18n";
import { applyAccentTheme, applyTheme } from "@/core/theme";
import type { EffectiveTheme, RuntimeInfo } from "@/core/types";
import { useAppStore } from "@/stores/app-store";
import { POPOVER_GLASS_CORNER_RADIUS, type PopoverMaterial } from "../../../electron/api";

const isOpen = () => document.visibilityState === "visible" && document.hasFocus();

const SOLID_MEDIA_QUERIES = [
  "(prefers-reduced-transparency: reduce)",
  "(prefers-contrast: more)",
  "(forced-colors: active)",
] as const;

function mediaPrefersSolid(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return SOLID_MEDIA_QUERIES.some((query) => window.matchMedia(query).matches);
}

function initialPopoverMaterial(): PopoverMaterial {
  if (mediaPrefersSolid()) return "solid";
  const platform = globalThis.window?.agentkibDesktop?.platform;
  return platform === "darwin" ? "vibrancy" : "solid";
}

/**
 * Tracks the popover's native material mode ("glass" | "vibrancy" | "acrylic" | "solid") from
 * Electron's main process and Chromium accessibility media queries, updating live when OS settings
 * change. When running inside a transparent macOS 26 glass window, keeps the glass corner radius
 * locked while visible even if accessibility settings switch the palette to solid.
 */
export function usePopoverMaterial(): PopoverMaterial {
  const [hostMaterial, setHostMaterial] = useState<PopoverMaterial>(initialPopoverMaterial);
  const [glassWindow, setGlassWindow] = useState<boolean>(false);
  const [mediaSolid, setMediaSolid] = useState<boolean>(mediaPrefersSolid);

  useEffect(() => {
    let disposed = false;
    const desktop = globalThis.window?.agentkibDesktop;
    const applyHostMaterial = (next: PopoverMaterial) => {
      if (disposed) return;
      if (next === "glass") setGlassWindow(true);
      setHostMaterial(next);
    };
    const unsubscribe = desktop?.events?.onPopoverMaterialChanged?.(applyHostMaterial);
    void desktop?.shell?.popoverMaterial?.().then(
      (value) => {
        if (value) applyHostMaterial(value);
      },
      () => undefined,
    );
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const lists = SOLID_MEDIA_QUERIES.map((query) => window.matchMedia(query));
    const sync = () => setMediaSolid(lists.some((list) => list.matches));
    sync();
    for (const list of lists) list.addEventListener("change", sync);
    return () => {
      for (const list of lists) list.removeEventListener("change", sync);
    };
  }, []);

  const material: PopoverMaterial = mediaSolid ? "solid" : hostMaterial;
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.popoverMaterial = material;
    root.style.setProperty("--mb-glass-radius", `${POPOVER_GLASS_CORNER_RADIUS}px`);
    if (glassWindow) root.dataset.popoverGlassWindow = "true";
    else delete root.dataset.popoverGlassWindow;
    return () => {
      delete root.dataset.popoverMaterial;
      delete root.dataset.popoverGlassWindow;
      root.style.removeProperty("--mb-glass-radius");
    };
  }, [glassWindow, material]);

  return material;
}

/**
 * Whether the popover is open, and how many times it has opened. It hides as soon as it loses
 * focus, so focus says it: the catalog is followed only while the popover shows, and nothing runs
 * for it once it is closed.
 */
export function usePopoverOpen() {
  const [state, setState] = useState(() => {
    const open = isOpen();
    return { open, opened: open ? 1 : 0 };
  });
  const lastRef = useRef(state.open);
  useEffect(() => {
    const update = () => {
      const open = isOpen();
      if (open === lastRef.current) return;
      lastRef.current = open;
      // Each opening starts fresh: no focus ring left on the button that closed it last time.
      if (open && document.activeElement instanceof HTMLElement) document.activeElement.blur();
      setState((current) => ({ open, opened: open ? current.opened + 1 : current.opened }));
    };
    const sync = requestAnimationFrame(update);
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      cancelAnimationFrame(sync);
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  return state;
}

/**
 * The runtime settings the main window keeps in its store, read here on its own: the session
 * index switch, theme, accent and language. Read again each time the popover opens.
 */
export function usePopoverRuntime(open: boolean): RuntimeInfo | undefined {
  const runtime = useAppStore((state) => state.runtime);
  const setRuntime = useAppStore((state) => state.setRuntime);
  useEffect(() => {
    if (!open) return;
    let disposed = false;
    void api.runtime().then(
      async (value) => {
        if (disposed) return;
        setRuntime(value);
        applyTheme(value.effective_theme);
        if (value.accent_theme_preference) applyAccentTheme(value.accent_theme_preference);
        await changeLocale(value.effective_locale);
      },
      () => undefined,
    );
    return () => {
      disposed = true;
    };
  }, [open, setRuntime]);
  useEffect(
    () => desktopApi().events.onThemeChanged((theme: EffectiveTheme) => applyTheme(theme)),
    [],
  );
  return runtime;
}

/**
 * Tells the window how tall the content is, so the popover grows with it up to the screen. The
 * list between `top` and `bottom` scrolls only if needed; `overlay` keeps floating menus clear.
 */
export function usePopoverHeight(
  top: RefObject<HTMLElement | null>,
  list: RefObject<HTMLElement | null>,
  bottom: RefObject<HTMLElement | null>,
  overlay?: RefObject<HTMLElement | null>,
  overlayOpen = false,
) {
  useLayoutEffect(() => {
    let last = 0;
    let frame = 0;
    const report = () => {
      frame = 0;
      const contentHeight = Math.ceil(
        (top.current?.offsetHeight ?? 0) +
          (list.current?.offsetHeight ?? 0) +
          (bottom.current?.offsetHeight ?? 0) +
          2,
      );
      const overlayHeight =
        overlayOpen && overlay?.current
          ? Math.ceil(overlay.current.offsetTop + overlay.current.offsetHeight + 12)
          : 0;
      const height = Math.max(contentHeight, overlayHeight);
      if (!height || height === last) return;
      last = height;
      void desktopApi()
        .shell.setPopoverHeight(height)
        .catch(() => undefined);
    };
    const observer = new ResizeObserver(() => {
      if (!frame) frame = requestAnimationFrame(report);
    });
    for (const element of [top.current, list.current, bottom.current, overlay?.current])
      if (element) observer.observe(element);
    report();
    return () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [top, list, bottom, overlay, overlayOpen]);
}

import { useSyncExternalStore } from "react";

/**
 * Shared motion token registry and runtime readers for Desktop, aligned with
 * `src/theme-tokens.css` (`--motion-*`) and
 * `designs/ui-spec/motion-and-loading/README.md` (v1.0).
 *
 * Convergence intent: `@agentkib/session-ui` (`packages/session-ui/src/motion-tokens.ts`
 * introduced in PR #1099) is the planned single source of truth across Desktop and
 * Paired Web. Token names, constants, signatures, and runtime readers here intentionally
 * match it verbatim so Desktop can collapse onto direct re-exports once #1099 lands.
 */
export const MOTION_DURATION_MS = {
  instant: 0,
  micro: 120,
  fast: 150,
  normal: 180,
  panel: 260,
} as const;

export const MOTION_EASING = {
  standard: "cubic-bezier(0.22, 1, 0.36, 1)",
  exit: "cubic-bezier(0.4, 0, 1, 1)",
} as const;

export type MotionDurationToken = keyof typeof MOTION_DURATION_MS;
export type MotionEasingToken = keyof typeof MOTION_EASING;

export const MOTION_NORMAL_TOKEN = "--motion-normal";
export const MOTION_EASE_STANDARD_TOKEN = "--motion-ease-standard";

export const DEFAULT_FOLD_DURATION_MS = MOTION_DURATION_MS.normal;
export const DEFAULT_FOLD_EASING = MOTION_EASING.standard;

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

function parseCssDurationMs(raw: string): number | undefined {
  const value = raw.trim();
  if (!value) return undefined;
  if (value.endsWith("ms")) {
    const parsed = Number.parseFloat(value.slice(0, -2));
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
  }
  if (value.endsWith("s")) {
    const parsed = Number.parseFloat(value.slice(0, -1));
    return Number.isFinite(parsed) && parsed >= 0 ? parsed * 1000 : undefined;
  }
  return undefined;
}

export function readMotionDurationMs(token: MotionDurationToken): number {
  const defaultMs = MOTION_DURATION_MS[token];
  if (typeof window === "undefined" || typeof document === "undefined") return defaultMs;
  const raw = window
    .getComputedStyle(document.documentElement)
    .getPropertyValue(`--motion-${token}`);
  return parseCssDurationMs(raw) ?? defaultMs;
}

export function readMotionEasing(token: MotionEasingToken): string {
  const defaultEasing = MOTION_EASING[token];
  if (typeof window === "undefined" || typeof document === "undefined") return defaultEasing;
  const raw = window
    .getComputedStyle(document.documentElement)
    .getPropertyValue(`--motion-ease-${token}`)
    .trim();
  return raw || defaultEasing;
}

export function supportsWebAnimations(): boolean {
  return typeof HTMLElement !== "undefined" && typeof HTMLElement.prototype.animate === "function";
}

function subscribeReducedMotion(onStoreChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  const media = window.matchMedia(REDUCED_MOTION_QUERY);
  if (!media) return () => {};
  const listener = () => onStoreChange();
  if (typeof media.addEventListener === "function") {
    media.addEventListener("change", listener);
    return () => media.removeEventListener("change", listener);
  }
  if (typeof media.addListener === "function") {
    media.addListener(listener);
    return () => media.removeListener(listener);
  }
  return () => {};
}

function getReducedMotionSnapshot(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return Boolean(window.matchMedia(REDUCED_MOTION_QUERY)?.matches);
}

function getServerReducedMotionSnapshot(): boolean {
  return false;
}

export function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(
    subscribeReducedMotion,
    getReducedMotionSnapshot,
    getServerReducedMotionSnapshot,
  );
}

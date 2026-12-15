import { useSyncExternalStore } from "react";

export const MOTION_NORMAL_TOKEN = "--motion-normal";
export const MOTION_EASE_STANDARD_TOKEN = "--motion-ease-standard";

export const DEFAULT_FOLD_DURATION_MS = 180;
export const DEFAULT_FOLD_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";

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

export function readMotionDurationMs(tokenName: string, defaultMs: number): number {
  if (typeof window === "undefined" || typeof document === "undefined") return defaultMs;
  const raw = window.getComputedStyle(document.documentElement).getPropertyValue(tokenName);
  return parseCssDurationMs(raw) ?? defaultMs;
}

export function readMotionEasing(tokenName: string, defaultEasing: string): string {
  if (typeof window === "undefined" || typeof document === "undefined") return defaultEasing;
  const raw = window.getComputedStyle(document.documentElement).getPropertyValue(tokenName).trim();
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
  const listener = () => onStoreChange();
  if (typeof media.addEventListener === "function") {
    media.addEventListener("change", listener);
    return () => media.removeEventListener("change", listener);
  }
  return () => {};
}

function getReducedMotionSnapshot(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia(REDUCED_MOTION_QUERY).matches;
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

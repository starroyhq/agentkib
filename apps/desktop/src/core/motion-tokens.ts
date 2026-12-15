/**
 * Shared desktop motion tokens aligned with `src/theme-tokens.css` (`--motion-*`)
 * and `designs/ui-spec/motion-and-loading/README.md` (v1.0).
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

export function readMotionDurationMs(token: MotionDurationToken): number {
  const defaultValue = MOTION_DURATION_MS[token];
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") {
    return defaultValue;
  }
  const raw = getComputedStyle(document.documentElement)
    .getPropertyValue(`--motion-${token}`)
    .trim();
  if (!raw) return defaultValue;
  if (raw.endsWith("ms")) {
    const parsed = Number.parseFloat(raw.slice(0, -2));
    return Number.isFinite(parsed) ? parsed : defaultValue;
  }
  if (raw.endsWith("s")) {
    const parsed = Number.parseFloat(raw.slice(0, -1)) * 1000;
    return Number.isFinite(parsed) ? parsed : defaultValue;
  }
  return defaultValue;
}

export function readMotionEasing(token: MotionEasingToken): string {
  const defaultValue = MOTION_EASING[token];
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") {
    return defaultValue;
  }
  const raw = getComputedStyle(document.documentElement)
    .getPropertyValue(`--motion-ease-${token}`)
    .trim();
  return raw || defaultValue;
}

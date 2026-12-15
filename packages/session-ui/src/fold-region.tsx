import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  DEFAULT_FOLD_DURATION_MS,
  DEFAULT_FOLD_EASING,
  MOTION_EASE_STANDARD_TOKEN,
  MOTION_NORMAL_TOKEN,
  readMotionDurationMs,
  readMotionEasing,
  supportsWebAnimations,
  usePrefersReducedMotion,
} from "./motion-tokens";
import "./motion-tokens.css";
import "./fold-region.css";

interface ActiveFoldAnimations {
  shell: Animation;
  body: Animation;
}

export interface FoldRegionProps {
  open: boolean;
  id?: string;
  className?: string;
  bodyClassName?: string;
  children: ReactNode;
}

function measureContentHeight(shell: HTMLElement, body: HTMLElement): number {
  const bodyRectHeight = body.getBoundingClientRect().height;
  if (bodyRectHeight > 0) return bodyRectHeight;
  const shellScrollHeight = shell.scrollHeight;
  if (shellScrollHeight > 0) return shellScrollHeight;
  return body.scrollHeight;
}

function readLiveHeight(shell: HTMLElement, body: HTMLElement): number {
  const rectHeight = shell.getBoundingClientRect().height;
  if (rectHeight > 0) return rectHeight;
  return measureContentHeight(shell, body);
}

function readLiveOpacity(element: HTMLElement, defaultOpacity: number): number {
  const parsed = Number.parseFloat(window.getComputedStyle(element).opacity);
  return Number.isFinite(parsed) ? Math.min(1, Math.max(0, parsed)) : defaultOpacity;
}

/**
 * Single-node disclosure container aligned with the frozen 180ms ease-standard
 * fold motion spec:
 * - Zero animations on initial mount or settled content updates.
 * - Synchronized shell height + body opacity transitions on user toggle.
 * - Preserves DOM identity & inner scrollTop during collapse (`inert` + `aria-hidden`).
 * - Smooth mid-flight reversals from live visual height & opacity.
 * - Reactive runtime `prefers-reduced-motion: reduce` cancellation.
 */
export function FoldRegion({ open, id, className, bodyClassName, children }: FoldRegionProps) {
  const reducedMotion = usePrefersReducedMotion();
  const [renderedOpen, setRenderedOpen] = useState(open);
  const [exiting, setExiting] = useState(false);

  if (open !== renderedOpen) {
    setRenderedOpen(open);
    setExiting(!open && !reducedMotion && supportsWebAnimations());
  } else if (exiting && reducedMotion) {
    setExiting(false);
  }

  const mounted = open || exiting;
  const shellRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const prevOpenRef = useRef(open);
  const activeRef = useRef<ActiveFoldAnimations | null>(null);
  const runIdRef = useRef(0);

  const cancelActive = (shell: HTMLElement | null) => {
    runIdRef.current += 1;
    const active = activeRef.current;
    if (active) {
      activeRef.current = null;
      active.shell.onfinish = null;
      active.body.onfinish = null;
      active.shell.cancel();
      active.body.cancel();
    }
    if (shell) {
      delete shell.dataset.foldAnimating;
    }
  };

  useEffect(() => {
    return () => {
      cancelActive(null);
    };
  }, []);

  useLayoutEffect(() => {
    const prevOpen = prevOpenRef.current;
    prevOpenRef.current = open;

    const shell = shellRef.current;
    const body = bodyRef.current;

    if (reducedMotion || !supportsWebAnimations() || !shell || !body) {
      cancelActive(shell);
      return;
    }

    if (open && !prevOpen) {
      const hadActive = activeRef.current !== null;
      const fromHeight = hadActive ? readLiveHeight(shell, body) : 0;
      const fromOpacity = hadActive ? readLiveOpacity(body, 0) : 0;
      cancelActive(shell);

      const targetHeight = measureContentHeight(shell, body);
      if (targetHeight <= 0 || (Math.abs(targetHeight - fromHeight) < 0.5 && fromOpacity >= 0.99)) {
        return;
      }

      const duration = readMotionDurationMs(MOTION_NORMAL_TOKEN, DEFAULT_FOLD_DURATION_MS);
      const easing = readMotionEasing(MOTION_EASE_STANDARD_TOKEN, DEFAULT_FOLD_EASING);
      if (duration <= 0) return;

      const runId = ++runIdRef.current;
      shell.dataset.foldAnimating = "true";
      const shellAnim = shell.animate(
        [
          { height: `${fromHeight}px`, overflow: "hidden" },
          { height: `${targetHeight}px`, overflow: "hidden" },
        ],
        { duration, easing, fill: "both" },
      );
      const bodyAnim = body.animate([{ opacity: fromOpacity }, { opacity: 1 }], {
        duration,
        easing,
        fill: "both",
      });
      activeRef.current = { shell: shellAnim, body: bodyAnim };
      shellAnim.onfinish = () => {
        if (runIdRef.current !== runId) return;
        cancelActive(shell);
      };
      return;
    }

    if (!open && exiting && prevOpen) {
      const hadActive = activeRef.current !== null;
      const fromHeight = hadActive
        ? readLiveHeight(shell, body)
        : measureContentHeight(shell, body);
      const fromOpacity = hadActive ? readLiveOpacity(body, 1) : 1;

      if (document.activeElement instanceof HTMLElement && shell.contains(document.activeElement)) {
        document.activeElement.blur();
      }
      cancelActive(shell);

      const duration = readMotionDurationMs(MOTION_NORMAL_TOKEN, DEFAULT_FOLD_DURATION_MS);
      const easing = readMotionEasing(MOTION_EASE_STANDARD_TOKEN, DEFAULT_FOLD_EASING);
      if (fromHeight <= 0 || duration <= 0) {
        setExiting(false);
        return;
      }

      const runId = ++runIdRef.current;
      shell.dataset.foldAnimating = "true";
      const shellAnim = shell.animate(
        [
          { height: `${fromHeight}px`, overflow: "hidden" },
          { height: "0px", overflow: "hidden" },
        ],
        { duration, easing, fill: "forwards" },
      );
      const bodyAnim = body.animate([{ opacity: fromOpacity }, { opacity: 0 }], {
        duration,
        easing,
        fill: "forwards",
      });
      activeRef.current = { shell: shellAnim, body: bodyAnim };
      shellAnim.onfinish = () => {
        if (runIdRef.current !== runId) return;
        delete shell.dataset.foldAnimating;
        setExiting(false);
      };
    }
  }, [open, exiting, reducedMotion]);

  if (!mounted) return null;

  return (
    <div
      ref={shellRef}
      id={id}
      data-fold-region=""
      data-fold-state={exiting ? "exiting" : "open"}
      inert={exiting || undefined}
      aria-hidden={exiting || undefined}
      className={className ? `session-fold-region ${className}` : "session-fold-region"}
    >
      <div
        ref={bodyRef}
        data-fold-body=""
        className={bodyClassName ? `session-fold-body ${bodyClassName}` : "session-fold-body"}
      >
        {children}
      </div>
    </div>
  );
}

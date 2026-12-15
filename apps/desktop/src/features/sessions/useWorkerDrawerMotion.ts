import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { WorkerStatusDetail } from "./SidebarWorkerRow";
import type { WorkerDrawerModel } from "./worker-drawer-dnd";

export const WORKER_DRAWER_MOTION_MS = 260;
export const WORKER_DRAWER_MOTION_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
export const COLLAPSED_DRAWER_HEIGHT = 38;

export interface WorkerDrawerSnapshot {
  model: Exclude<WorkerDrawerModel, { kind: "hidden" }>;
  expanded: boolean;
  expandedHeight: number;
  workerDetails?: Map<string, WorkerStatusDetail>;
  selectedSessionId?: string;
  showOverTenBanner: boolean;
}

interface ActiveHeightAnimation {
  animation: Animation;
  from: number;
  to: number;
  transitionKey: string;
  retainsExitingBody: boolean;
}

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function supportsWebAnimations(): boolean {
  return typeof HTMLElement !== "undefined" && typeof HTMLElement.prototype.animate === "function";
}

function isExpandedSnapshot(snapshot: WorkerDrawerSnapshot): boolean {
  return snapshot.model.kind !== "disabled" && snapshot.expanded;
}

function snapshotsEqual(a: WorkerDrawerSnapshot | null, b: WorkerDrawerSnapshot | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.model === b.model &&
    a.expanded === b.expanded &&
    a.expandedHeight === b.expandedHeight &&
    a.workerDetails === b.workerDetails &&
    a.selectedSessionId === b.selectedSessionId &&
    a.showOverTenBanner === b.showOverTenBanner
  );
}

function buildTransitionKey(
  model: WorkerDrawerModel,
  expanded: boolean,
  showOverTenBanner: boolean,
  showDropBanner: boolean,
): string {
  if (model.kind === "hidden") return "hidden";
  if (model.kind === "disabled") return "disabled";
  const isEmpty = model.workers.length === 0;
  return [
    model.kind,
    model.ownerLead.id,
    expanded ? "open" : "closed",
    isEmpty ? "empty" : "list",
    showOverTenBanner ? "over10" : "",
    showDropBanner ? "drop" : "",
  ].join(":");
}

function readVisualHeight(
  shell: HTMLElement | null,
  prevKey: string,
  active: ActiveHeightAnimation | null,
  settledHeight: number,
): number {
  if (prevKey === "hidden" && !active) return 0;
  if (active) {
    // While a WAAPI height animation is running, its fill holds the live mid-flight height even
    // after React commits the next state's DOM.
    const rectHeight = shell?.getBoundingClientRect().height ?? 0;
    if (rectHeight > 0) return rectHeight;
    const rawTime = active.animation.currentTime;
    if (typeof rawTime === "number" && Number.isFinite(rawTime) && WORKER_DRAWER_MOTION_MS > 0) {
      const progress = Math.max(0, Math.min(1, rawTime / WORKER_DRAWER_MOTION_MS));
      return active.from + (active.to - active.from) * progress;
    }
    return active.from;
  }
  // When settled (no active animation), React has already committed the next state's inline height
  // before useLayoutEffect runs, so the previous visual height comes from settledHeight.
  return settledHeight;
}

export interface UseWorkerDrawerMotionResult {
  displaySnapshot: WorkerDrawerSnapshot | null;
  exitingBody: WorkerDrawerSnapshot | null;
  isExitingDrawer: boolean;
  takeOverForDrag: () => number | undefined;
}

export function useWorkerDrawerMotion({
  shellRef,
  surfaceRef,
  headerRef,
  overTenBannerRef,
  dropBannerRef,
  exitingBodyRef,
  model,
  expanded,
  expandedHeight,
  savedHeight,
  workerDetails,
  selectedSessionId,
  showOverTenBanner,
  showDropBanner,
  isDragging,
  ready = true,
}: {
  shellRef: RefObject<HTMLElement | null>;
  surfaceRef: RefObject<HTMLDivElement | null>;
  headerRef: RefObject<HTMLDivElement | null>;
  overTenBannerRef: RefObject<HTMLDivElement | null>;
  dropBannerRef: RefObject<HTMLDivElement | null>;
  exitingBodyRef: RefObject<HTMLDivElement | null>;
  model: WorkerDrawerModel;
  expanded: boolean;
  expandedHeight: number;
  savedHeight?: number;
  workerDetails?: Map<string, WorkerStatusDetail>;
  selectedSessionId?: string;
  showOverTenBanner: boolean;
  showDropBanner: boolean;
  isDragging: boolean;
  ready?: boolean;
}): UseWorkerDrawerMotionResult {
  const currentSnapshot: WorkerDrawerSnapshot | null =
    model.kind === "hidden"
      ? null
      : {
          model,
          expanded,
          expandedHeight,
          workerDetails,
          selectedSessionId,
          showOverTenBanner,
        };

  const motionEnabled = ready && supportsWebAnimations() && !prefersReducedMotion();

  const [committed, setCommitted] = useState<WorkerDrawerSnapshot | null>(() => currentSnapshot);
  const [exitingDrawer, setExitingDrawer] = useState<WorkerDrawerSnapshot | null>(null);
  const [exitingBody, setExitingBody] = useState<WorkerDrawerSnapshot | null>(null);

  if (!snapshotsEqual(committed, currentSnapshot)) {
    if (committed !== null && currentSnapshot === null) {
      // Visible -> hidden: preserve outgoing drawer content while collapsing to 0px.
      setCommitted(null);
      if (motionEnabled) {
        setExitingDrawer(committed);
        if (exitingBody === null) {
          setExitingBody(null);
        }
      } else {
        setExitingDrawer(null);
        setExitingBody(null);
      }
    } else if (committed === null && currentSnapshot !== null) {
      // Hidden -> visible (possibly interrupting an in-flight exit animation).
      setCommitted(currentSnapshot);
      if (motionEnabled && exitingDrawer !== null && !isExpandedSnapshot(currentSnapshot)) {
        if (isExpandedSnapshot(exitingDrawer)) {
          setExitingBody(exitingDrawer);
        }
      } else {
        setExitingBody(null);
      }
      setExitingDrawer(null);
    } else if (committed !== null && currentSnapshot !== null) {
      setCommitted(currentSnapshot);
      setExitingDrawer(null);
      if (isExpandedSnapshot(committed) && !isExpandedSnapshot(currentSnapshot)) {
        // Expanded -> collapsed or disabled: preserve outgoing body until shrink completes.
        setExitingBody(motionEnabled ? committed : null);
      } else if (isExpandedSnapshot(currentSnapshot)) {
        setExitingBody(null);
      } else if (!motionEnabled) {
        setExitingBody(null);
      }
    }
  } else if (!motionEnabled && (exitingDrawer !== null || exitingBody !== null)) {
    setExitingDrawer(null);
    setExitingBody(null);
  }

  const isExitingDrawer = model.kind === "hidden" && exitingDrawer !== null;
  const displaySnapshot = currentSnapshot ?? exitingDrawer;

  const wasReadyRef = useRef(false);
  const prevTransitionKeyRef = useRef<string>(
    buildTransitionKey(model, expanded, showOverTenBanner, showDropBanner),
  );
  const prevSavedHeightRef = useRef<number | undefined>(savedHeight);
  const settledHeightRef = useRef<number>(0);
  const wasDraggingRef = useRef(false);
  const activeAnimationRef = useRef<ActiveHeightAnimation | null>(null);
  const pendingHoldAnimationRef = useRef<Animation | null>(null);

  const transitionKey = buildTransitionKey(model, expanded, showOverTenBanner, showDropBanner);

  // Blur any element that kept focus inside an exiting drawer or exiting body before paint.
  useLayoutEffect(() => {
    const activeElement = document.activeElement;
    if (!(activeElement instanceof HTMLElement)) return;
    if (isExitingDrawer && shellRef.current?.contains(activeElement)) {
      activeElement.blur();
      return;
    }
    if (exitingBody !== null && exitingBodyRef.current?.contains(activeElement)) {
      activeElement.blur();
    }
  }, [exitingBody, exitingBodyRef, isExitingDrawer, shellRef]);

  useLayoutEffect(() => {
    let disposed = false;

    const measureTargetHeight = (): number => {
      if (model.kind === "hidden") return 0;
      if (model.kind !== "disabled" && expanded) {
        return expandedHeight;
      }
      const surface = surfaceRef.current;
      const header = headerRef.current;
      const measuredHeader = header?.getBoundingClientRect().height ?? 0;
      const borderTop = surface ? parseFloat(getComputedStyle(surface).borderTopWidth) || 0 : 0;
      if (measuredHeader <= 0) {
        return COLLAPSED_DRAWER_HEIGHT;
      }
      const overTenNode = overTenBannerRef.current;
      const overTenHeight = overTenNode
        ? overTenNode.getBoundingClientRect().height +
          (parseFloat(getComputedStyle(overTenNode).marginTop) || 0) +
          (parseFloat(getComputedStyle(overTenNode).marginBottom) || 0)
        : 0;
      const dropBannerHeight = dropBannerRef.current?.getBoundingClientRect().height ?? 0;
      return borderTop + measuredHeader + overTenHeight + dropBannerHeight;
    };

    const clearPendingHold = () => {
      if (pendingHoldAnimationRef.current) {
        pendingHoldAnimationRef.current.onfinish = null;
        pendingHoldAnimationRef.current.cancel();
        pendingHoldAnimationRef.current = null;
      }
    };

    const cancelActiveAnimation = () => {
      if (activeAnimationRef.current) {
        activeAnimationRef.current.animation.onfinish = null;
        activeAnimationRef.current.animation.cancel();
        activeAnimationRef.current = null;
      }
    };

    // Release a finished hold animation once React has committed the unmount of exiting content.
    if (!isExitingDrawer && exitingBody === null && pendingHoldAnimationRef.current) {
      clearPendingHold();
    }

    // Never animate before the directory is ready or on the initial ready paint.
    if (!ready) {
      cancelActiveAnimation();
      clearPendingHold();
      wasReadyRef.current = false;
      prevTransitionKeyRef.current = transitionKey;
      prevSavedHeightRef.current = savedHeight;
      wasDraggingRef.current = isDragging;
      settledHeightRef.current = measureTargetHeight();
      return;
    }

    if (!wasReadyRef.current) {
      wasReadyRef.current = true;
      prevTransitionKeyRef.current = transitionKey;
      prevSavedHeightRef.current = savedHeight;
      wasDraggingRef.current = isDragging;
      settledHeightRef.current = measureTargetHeight();
      return;
    }

    // Live pointer resize tracks 1:1 with zero transition while staying in the same drawer state.
    if (isDragging && transitionKey === prevTransitionKeyRef.current) {
      wasDraggingRef.current = true;
      prevSavedHeightRef.current = savedHeight;
      cancelActiveAnimation();
      clearPendingHold();
      settledHeightRef.current = expandedHeight;
      return;
    }

    const dragJustEnded = wasDraggingRef.current;
    wasDraggingRef.current = false;

    const savedHeightChanged = savedHeight !== prevSavedHeightRef.current;
    prevSavedHeightRef.current = savedHeight;

    const targetHeight = measureTargetHeight();

    if (!motionEnabled) {
      cancelActiveAnimation();
      clearPendingHold();
      prevTransitionKeyRef.current = transitionKey;
      settledHeightRef.current = targetHeight;
      return;
    }

    if (transitionKey === prevTransitionKeyRef.current) {
      if (isExitingDrawer) {
        return;
      }
      if (dragJustEnded || savedHeightChanged) {
        // Pointer-up commit or keyboard resize snaps cleanly without adding latency.
        cancelActiveAnimation();
        clearPendingHold();
        settledHeightRef.current = targetHeight;
        return;
      }
      const active = activeAnimationRef.current;
      if (active && Math.abs(targetHeight - active.to) >= 0.5) {
        // Container height changed while animating; keep moving on the same timeline to the new clamped bound.
        active.to = targetHeight;
        const effect = active.animation.effect;
        if (effect && "setKeyframes" in effect && typeof effect.setKeyframes === "function") {
          effect.setKeyframes({ height: [`${active.from}px`, `${targetHeight}px`] });
        }
      } else if (!active) {
        settledHeightRef.current = targetHeight;
      }
      return;
    }

    const shell = shellRef.current;
    const fromHeight = readVisualHeight(
      shell,
      prevTransitionKeyRef.current,
      activeAnimationRef.current,
      settledHeightRef.current,
    );
    prevTransitionKeyRef.current = transitionKey;

    cancelActiveAnimation();
    clearPendingHold();

    if (!shell || Math.abs(targetHeight - fromHeight) < 0.5) {
      settledHeightRef.current = targetHeight;
      if (isExitingDrawer || exitingBody !== null) {
        queueMicrotask(() => {
          if (disposed) return;
          if (isExitingDrawer) setExitingDrawer(null);
          if (exitingBody !== null) setExitingBody(null);
        });
      }
      return () => {
        disposed = true;
      };
    }

    const animation = shell.animate(
      { height: [`${fromHeight}px`, `${targetHeight}px`] },
      {
        duration: WORKER_DRAWER_MOTION_MS,
        easing: WORKER_DRAWER_MOTION_EASING,
        fill: "both",
      },
    );

    const retainsExitingBody = exitingBody !== null;
    const record: ActiveHeightAnimation = {
      animation,
      from: fromHeight,
      to: targetHeight,
      transitionKey,
      retainsExitingBody,
    };
    activeAnimationRef.current = record;

    animation.onfinish = () => {
      if (activeAnimationRef.current !== record) return;
      activeAnimationRef.current = null;
      settledHeightRef.current = record.to;

      if (record.to === 0) {
        // Hold 0px with fill:"both" until React unmounts the exiting drawer.
        pendingHoldAnimationRef.current = animation;
        setExitingDrawer(null);
        setExitingBody(null);
        return;
      }

      if (record.retainsExitingBody) {
        // Hold the collapsed height with fill:"both" until exitingBody unmounts in the next layout pass.
        pendingHoldAnimationRef.current = animation;
        setExitingBody(null);
        return;
      }

      animation.cancel();
    };

    return () => {
      disposed = true;
    };
  }, [
    dropBannerRef,
    exitingBody,
    expanded,
    expandedHeight,
    headerRef,
    isDragging,
    isExitingDrawer,
    model.kind,
    motionEnabled,
    overTenBannerRef,
    ready,
    savedHeight,
    shellRef,
    surfaceRef,
    transitionKey,
  ]);

  useEffect(() => {
    return () => {
      if (activeAnimationRef.current) {
        activeAnimationRef.current.animation.onfinish = null;
        activeAnimationRef.current.animation.cancel();
        activeAnimationRef.current = null;
      }
      if (pendingHoldAnimationRef.current) {
        pendingHoldAnimationRef.current.onfinish = null;
        pendingHoldAnimationRef.current.cancel();
        pendingHoldAnimationRef.current = null;
      }
    };
  }, []);

  const takeOverForDrag = (): number | undefined => {
    if (pendingHoldAnimationRef.current) {
      pendingHoldAnimationRef.current.onfinish = null;
      pendingHoldAnimationRef.current.cancel();
      pendingHoldAnimationRef.current = null;
    }
    const active = activeAnimationRef.current;
    if (!active) return undefined;
    const shell = shellRef.current;
    const visualHeight = readVisualHeight(
      shell,
      prevTransitionKeyRef.current,
      active,
      settledHeightRef.current,
    );
    active.animation.onfinish = null;
    active.animation.cancel();
    activeAnimationRef.current = null;
    settledHeightRef.current = visualHeight;
    return visualHeight;
  };

  return {
    displaySnapshot,
    exitingBody,
    isExitingDrawer,
    takeOverForDrag,
  };
}

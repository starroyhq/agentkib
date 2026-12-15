import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { readMotionDurationMs, readMotionEasing } from "@/core/motion-tokens";
import type { WorkerStatusDetail } from "./SidebarWorkerRow";
import type { WorkerDrawerModel } from "./worker-drawer-dnd";

export const COLLAPSED_DRAWER_HEIGHT = 38;

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

export interface WorkerDrawerSnapshot {
  model: Exclude<WorkerDrawerModel, { kind: "hidden" }>;
  expanded: boolean;
  expandedHeight: number;
  workerDetails?: Map<string, WorkerStatusDetail>;
  selectedSessionId?: string;
  showOverTenBanner: boolean;
}

interface TransitionMeta {
  kind: WorkerDrawerModel["kind"];
  ownerLeadId?: string;
  expanded: boolean;
}

interface ActiveHeightAnimation {
  animation: Animation;
  bodyAnimation: Animation | null;
  from: number;
  to: number;
  duration: number;
  bodyFromOpacity: number;
  bodyToOpacity: number;
  transitionKey: string;
  retainsExitingBody: boolean;
}

function subscribeReducedMotion(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  const media = window.matchMedia(REDUCED_MOTION_QUERY);
  if (typeof media.addEventListener === "function") {
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }
  if (typeof media.addListener === "function") {
    media.addListener(onChange);
    return () => media.removeListener(onChange);
  }
  return () => {};
}

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(REDUCED_MOTION_QUERY).matches
  );
}

function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(subscribeReducedMotion, prefersReducedMotion, () => false);
}

function buildTransitionMeta(model: WorkerDrawerModel, expanded: boolean): TransitionMeta {
  return {
    kind: model.kind,
    ownerLeadId:
      model.kind === "hidden" || model.kind === "disabled" ? undefined : model.ownerLead.id,
    expanded: model.kind !== "hidden" && model.kind !== "disabled" && expanded,
  };
}

function isSameDrawerFoldTransition(prev: TransitionMeta, next: TransitionMeta): boolean {
  return (
    prev.kind !== "hidden" &&
    prev.kind !== "disabled" &&
    next.kind !== "hidden" &&
    next.kind !== "disabled" &&
    prev.ownerLeadId !== undefined &&
    prev.ownerLeadId === next.ownerLeadId &&
    prev.expanded !== next.expanded
  );
}

function readVisualOpacity(
  body: HTMLElement | null,
  active: ActiveHeightAnimation | null,
  expanding: boolean,
): number {
  if (active?.bodyAnimation) {
    if (body && typeof getComputedStyle === "function") {
      const computed = Number.parseFloat(getComputedStyle(body).opacity);
      if (Number.isFinite(computed)) return Math.max(0, Math.min(1, computed));
    }
    const rawTime = active.bodyAnimation.currentTime;
    if (typeof rawTime === "number" && Number.isFinite(rawTime) && active.duration > 0) {
      const progress = Math.max(0, Math.min(1, rawTime / active.duration));
      return active.bodyFromOpacity + (active.bodyToOpacity - active.bodyFromOpacity) * progress;
    }
    return active.bodyFromOpacity;
  }
  return expanding ? 0 : 1;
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
    if (typeof rawTime === "number" && Number.isFinite(rawTime) && active.duration > 0) {
      const progress = Math.max(0, Math.min(1, rawTime / active.duration));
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
  bodyRef,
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
  bodyRef: RefObject<HTMLDivElement | null>;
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

  const reducedMotion = usePrefersReducedMotion();
  const motionEnabled = ready && supportsWebAnimations() && !reducedMotion;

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
  const prevTransitionMetaRef = useRef<TransitionMeta>(buildTransitionMeta(model, expanded));
  const prevSavedHeightRef = useRef<number | undefined>(savedHeight);
  const settledHeightRef = useRef<number>(0);
  const wasDraggingRef = useRef(false);
  const activeAnimationRef = useRef<ActiveHeightAnimation | null>(null);
  const pendingHoldAnimationRef = useRef<Animation | null>(null);
  const pendingBodyHoldAnimationRef = useRef<Animation | null>(null);

  const transitionKey = buildTransitionKey(model, expanded, showOverTenBanner, showDropBanner);
  const transitionMeta = buildTransitionMeta(model, expanded);

  // Blur any element that kept focus inside an exiting drawer or exiting body before paint.
  useLayoutEffect(() => {
    const activeElement = document.activeElement;
    if (!(activeElement instanceof HTMLElement)) return;
    if (isExitingDrawer && shellRef.current?.contains(activeElement)) {
      activeElement.blur();
      return;
    }
    if (exitingBody !== null && bodyRef.current?.contains(activeElement)) {
      activeElement.blur();
    }
  }, [bodyRef, exitingBody, isExitingDrawer, shellRef]);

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
      if (pendingBodyHoldAnimationRef.current) {
        pendingBodyHoldAnimationRef.current.onfinish = null;
        pendingBodyHoldAnimationRef.current.cancel();
        pendingBodyHoldAnimationRef.current = null;
      }
    };

    const cancelActiveAnimation = () => {
      if (activeAnimationRef.current) {
        activeAnimationRef.current.animation.onfinish = null;
        activeAnimationRef.current.animation.cancel();
        if (activeAnimationRef.current.bodyAnimation) {
          activeAnimationRef.current.bodyAnimation.onfinish = null;
          activeAnimationRef.current.bodyAnimation.cancel();
        }
        activeAnimationRef.current = null;
      }
    };

    // Release finished hold animations once React has committed the unmount of exiting content.
    if (
      !isExitingDrawer &&
      exitingBody === null &&
      (pendingHoldAnimationRef.current || pendingBodyHoldAnimationRef.current)
    ) {
      clearPendingHold();
    }

    // Never animate before the directory is ready or on the initial ready paint.
    if (!ready) {
      cancelActiveAnimation();
      clearPendingHold();
      wasReadyRef.current = false;
      prevTransitionKeyRef.current = transitionKey;
      prevTransitionMetaRef.current = transitionMeta;
      prevSavedHeightRef.current = savedHeight;
      wasDraggingRef.current = isDragging;
      settledHeightRef.current = measureTargetHeight();
      return;
    }

    if (!wasReadyRef.current) {
      wasReadyRef.current = true;
      prevTransitionKeyRef.current = transitionKey;
      prevTransitionMetaRef.current = transitionMeta;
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
      prevTransitionMetaRef.current = transitionMeta;
      settledHeightRef.current = targetHeight;
      return;
    }

    if (transitionKey === prevTransitionKeyRef.current) {
      prevTransitionMetaRef.current = transitionMeta;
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
    const body = bodyRef.current;
    const prevMeta = prevTransitionMetaRef.current;
    const isFoldTransition = isSameDrawerFoldTransition(prevMeta, transitionMeta);
    const fromHeight = readVisualHeight(
      shell,
      prevTransitionKeyRef.current,
      activeAnimationRef.current,
      settledHeightRef.current,
    );
    const fromBodyOpacity = isFoldTransition
      ? readVisualOpacity(body, activeAnimationRef.current, transitionMeta.expanded)
      : 1;
    const toBodyOpacity = transitionMeta.expanded ? 1 : 0;

    prevTransitionKeyRef.current = transitionKey;
    prevTransitionMetaRef.current = transitionMeta;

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

    // Frozen motion spec: manual drawer fold/unfold uses `normal` (180ms) with synchronized
    // height + body opacity + chevron rotation; session/panel transitions use `panel` (260ms).
    const duration = readMotionDurationMs(isFoldTransition ? "normal" : "panel");
    const easing = readMotionEasing("standard");
    const animation = shell.animate(
      { height: [`${fromHeight}px`, `${targetHeight}px`] },
      {
        duration,
        easing,
        fill: "both",
      },
    );
    const bodyAnimation =
      isFoldTransition && body
        ? body.animate(
            { opacity: [fromBodyOpacity, toBodyOpacity] },
            {
              duration,
              easing,
              fill: "both",
            },
          )
        : null;

    const retainsExitingBody = exitingBody !== null;
    const record: ActiveHeightAnimation = {
      animation,
      bodyAnimation,
      from: fromHeight,
      to: targetHeight,
      duration,
      bodyFromOpacity: fromBodyOpacity,
      bodyToOpacity: toBodyOpacity,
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
        pendingBodyHoldAnimationRef.current = bodyAnimation;
        setExitingDrawer(null);
        setExitingBody(null);
        return;
      }

      if (record.retainsExitingBody) {
        // Hold collapsed height & faded opacity until exitingBody unmounts in the next layout pass.
        pendingHoldAnimationRef.current = animation;
        pendingBodyHoldAnimationRef.current = bodyAnimation;
        setExitingBody(null);
        return;
      }

      animation.cancel();
      bodyAnimation?.cancel();
    };

    return () => {
      disposed = true;
    };
  }, [
    bodyRef,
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
    transitionMeta,
  ]);

  useEffect(() => {
    return () => {
      if (activeAnimationRef.current) {
        activeAnimationRef.current.animation.onfinish = null;
        activeAnimationRef.current.animation.cancel();
        if (activeAnimationRef.current.bodyAnimation) {
          activeAnimationRef.current.bodyAnimation.onfinish = null;
          activeAnimationRef.current.bodyAnimation.cancel();
        }
        activeAnimationRef.current = null;
      }
      if (pendingHoldAnimationRef.current) {
        pendingHoldAnimationRef.current.onfinish = null;
        pendingHoldAnimationRef.current.cancel();
        pendingHoldAnimationRef.current = null;
      }
      if (pendingBodyHoldAnimationRef.current) {
        pendingBodyHoldAnimationRef.current.onfinish = null;
        pendingBodyHoldAnimationRef.current.cancel();
        pendingBodyHoldAnimationRef.current = null;
      }
    };
  }, []);

  const takeOverForDrag = (): number | undefined => {
    if (pendingHoldAnimationRef.current) {
      pendingHoldAnimationRef.current.onfinish = null;
      pendingHoldAnimationRef.current.cancel();
      pendingHoldAnimationRef.current = null;
    }
    if (pendingBodyHoldAnimationRef.current) {
      pendingBodyHoldAnimationRef.current.onfinish = null;
      pendingBodyHoldAnimationRef.current.cancel();
      pendingBodyHoldAnimationRef.current = null;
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
    if (active.bodyAnimation) {
      active.bodyAnimation.onfinish = null;
      active.bodyAnimation.cancel();
    }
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

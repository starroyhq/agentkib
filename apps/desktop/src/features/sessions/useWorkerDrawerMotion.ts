import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  readMotionDurationMs,
  readMotionEasing,
  supportsWebAnimations,
  usePrefersReducedMotion,
} from "@/core/motion-tokens";
import type { WorkerStatusDetail } from "./SidebarWorkerRow";
import type { WorkerDrawerModel } from "./worker-drawer-dnd";

export const COLLAPSED_DRAWER_HEIGHT = 38;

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

interface DetachedBodyAnimation {
  animation: Animation;
  from: number;
  to: number;
  duration: number;
}

function clampToMaxHeight(height: number, maxHeight: number): number {
  return Number.isFinite(maxHeight) ? Math.min(height, maxHeight) : height;
}

function remainingAnimationDurationMs(active: ActiveHeightAnimation): number {
  if (active.duration <= 0) return 0;
  const rawTime = active.animation.currentTime;
  const elapsed =
    typeof rawTime === "number" && Number.isFinite(rawTime)
      ? Math.max(0, Math.min(active.duration, rawTime))
      : 0;
  return Math.max(Math.min(active.duration, 16), Math.round(active.duration - elapsed));
}

function cancelAnimationSafely(animation: Animation | null | undefined) {
  if (!animation) return;
  animation.onfinish = null;
  animation.cancel();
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
  detachedBody: DetachedBodyAnimation | null,
  expanding: boolean,
): number {
  const source = active?.bodyAnimation
    ? {
        animation: active.bodyAnimation,
        from: active.bodyFromOpacity,
        to: active.bodyToOpacity,
        duration: active.duration,
      }
    : detachedBody;
  if (source) {
    if (body && typeof getComputedStyle === "function") {
      const computed = Number.parseFloat(getComputedStyle(body).opacity);
      if (Number.isFinite(computed)) return Math.max(0, Math.min(1, computed));
    }
    const rawTime = source.animation.currentTime;
    if (typeof rawTime === "number" && Number.isFinite(rawTime) && source.duration > 0) {
      const progress = Math.max(0, Math.min(1, rawTime / source.duration));
      return source.from + (source.to - source.from) * progress;
    }
    return source.from;
  }
  return expanding ? 0 : 1;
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
  takeOverForDrag: (boundMaxHeight?: number) => number | undefined;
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
  maxHeight = Number.POSITIVE_INFINITY,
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
  maxHeight?: number;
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
  const detachedBodyAnimationRef = useRef<DetachedBodyAnimation | null>(null);
  const interruptedDragRemainingMsRef = useRef<number | null>(null);
  const pendingHoldAnimationRef = useRef<Animation | null>(null);
  const pendingBodyHoldAnimationRef = useRef<Animation | null>(null);

  const clearPendingHold = () => {
    cancelAnimationSafely(pendingHoldAnimationRef.current);
    pendingHoldAnimationRef.current = null;
    cancelAnimationSafely(pendingBodyHoldAnimationRef.current);
    pendingBodyHoldAnimationRef.current = null;
  };

  const cancelActiveHeightAnimation = () => {
    const active = activeAnimationRef.current;
    if (!active) return;
    activeAnimationRef.current = null;
    cancelAnimationSafely(active.animation);
    cancelAnimationSafely(active.bodyAnimation);
  };

  const cancelDetachedBodyAnimation = () => {
    const detached = detachedBodyAnimationRef.current;
    if (!detached) return;
    detachedBodyAnimationRef.current = null;
    cancelAnimationSafely(detached.animation);
  };

  const cancelAllAnimations = () => {
    cancelActiveHeightAnimation();
    cancelDetachedBodyAnimation();
  };

  const detachBodyAnimation = (
    animation: Animation,
    from: number,
    to: number,
    duration: number,
  ) => {
    cancelDetachedBodyAnimation();
    const record: DetachedBodyAnimation = { animation, from, to, duration };
    detachedBodyAnimationRef.current = record;
    animation.onfinish = () => {
      if (detachedBodyAnimationRef.current !== record) return;
      detachedBodyAnimationRef.current = null;
      animation.cancel();
    };
  };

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
        return clampToMaxHeight(expandedHeight, maxHeight);
      }
      const surface = surfaceRef.current;
      const header = headerRef.current;
      const measuredHeader = header?.getBoundingClientRect().height ?? 0;
      const borderTop = surface ? parseFloat(getComputedStyle(surface).borderTopWidth) || 0 : 0;
      if (measuredHeader <= 0) {
        return clampToMaxHeight(COLLAPSED_DRAWER_HEIGHT, maxHeight);
      }
      const overTenNode = overTenBannerRef.current;
      const overTenHeight = overTenNode
        ? overTenNode.getBoundingClientRect().height +
          (parseFloat(getComputedStyle(overTenNode).marginTop) || 0) +
          (parseFloat(getComputedStyle(overTenNode).marginBottom) || 0)
        : 0;
      const dropBannerHeight = dropBannerRef.current?.getBoundingClientRect().height ?? 0;
      return clampToMaxHeight(
        borderTop + measuredHeader + overTenHeight + dropBannerHeight,
        maxHeight,
      );
    };

    const startHeightAnimation = ({
      shell,
      body,
      fromHeight,
      toHeight,
      duration,
      easing,
      animateBody,
      fromBodyOpacity,
      toBodyOpacity,
      retainsExitingBody,
    }: {
      shell: HTMLElement;
      body: HTMLElement | null;
      fromHeight: number;
      toHeight: number;
      duration: number;
      easing: string;
      animateBody: boolean;
      fromBodyOpacity: number;
      toBodyOpacity: number;
      retainsExitingBody: boolean;
    }) => {
      const animation = shell.animate(
        { height: [`${fromHeight}px`, `${toHeight}px`] },
        {
          duration,
          easing,
          fill: "both",
        },
      );
      const bodyAnimation =
        animateBody && body
          ? body.animate(
              { opacity: [fromBodyOpacity, toBodyOpacity] },
              {
                duration,
                easing,
                fill: "both",
              },
            )
          : null;

      const record: ActiveHeightAnimation = {
        animation,
        bodyAnimation,
        from: fromHeight,
        to: toHeight,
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
      cancelAllAnimations();
      clearPendingHold();
      interruptedDragRemainingMsRef.current = null;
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

    // Live pointer resize tracks 1:1 with zero height transition while keeping any in-flight
    // body fade-in alive so grabbing the handle mid-expand never snaps opacity to 1.
    if (isDragging && transitionKey === prevTransitionKeyRef.current) {
      wasDraggingRef.current = true;
      prevSavedHeightRef.current = savedHeight;
      cancelActiveHeightAnimation();
      clearPendingHold();
      settledHeightRef.current = clampToMaxHeight(expandedHeight, maxHeight);
      return;
    }

    const dragJustEnded = wasDraggingRef.current;
    wasDraggingRef.current = false;

    const savedHeightChanged = savedHeight !== prevSavedHeightRef.current;
    prevSavedHeightRef.current = savedHeight;

    const targetHeight = measureTargetHeight();

    if (!motionEnabled) {
      cancelAllAnimations();
      clearPendingHold();
      interruptedDragRemainingMsRef.current = null;
      prevTransitionKeyRef.current = transitionKey;
      prevTransitionMetaRef.current = transitionMeta;
      settledHeightRef.current = targetHeight;
      return;
    }

    const shell = shellRef.current;
    const body = bodyRef.current;

    if (transitionKey === prevTransitionKeyRef.current) {
      prevTransitionMetaRef.current = transitionMeta;
      if (dragJustEnded || savedHeightChanged) {
        cancelActiveHeightAnimation();
        clearPendingHold();
        const resumeFrom = clampToMaxHeight(settledHeightRef.current, maxHeight);
        const interruptedDuration = interruptedDragRemainingMsRef.current;
        interruptedDragRemainingMsRef.current = null;
        if (
          dragJustEnded &&
          interruptedDuration !== null &&
          !isExitingDrawer &&
          shell &&
          Math.abs(targetHeight - resumeFrom) >= 0.5
        ) {
          startHeightAnimation({
            shell,
            body,
            fromHeight: resumeFrom,
            toHeight: targetHeight,
            duration: interruptedDuration,
            easing: readMotionEasing("standard"),
            animateBody: false,
            fromBodyOpacity: 1,
            toBodyOpacity: 1,
            retainsExitingBody: exitingBody !== null,
          });
          return () => {
            disposed = true;
          };
        }
        // Pointer-up commit, settled drag abort, or keyboard resize snaps cleanly without latency.
        settledHeightRef.current = targetHeight;
        return;
      }

      const active = activeAnimationRef.current;
      if (active) {
        // Sample real-time live height and retarget/clamp with a fresh continuation animation so
        // widening never jumps along elapsed easing progress and shrinking enforces `maxHeight`
        // across expand, collapse, hide, and team-switch transitions.
        const liveHeight = readVisualHeight(
          shell,
          prevTransitionKeyRef.current,
          active,
          settledHeightRef.current,
        );
        const clampedLiveHeight = clampToMaxHeight(liveHeight, maxHeight);
        const targetChanged = Math.abs(targetHeight - active.to) >= 0.5;
        const exceedsCeiling = liveHeight > clampedLiveHeight + 0.5;

        if (targetChanged || exceedsCeiling) {
          const activeBodyAnimation = active.bodyAnimation;
          const hasBodyAnimation = activeBodyAnimation !== null;
          const liveBodyOpacity = hasBodyAnimation
            ? readVisualOpacity(
                body,
                active,
                detachedBodyAnimationRef.current,
                active.bodyToOpacity > active.bodyFromOpacity,
              )
            : active.bodyToOpacity;
          const bodyFromOpacity = active.bodyFromOpacity;
          const bodyToOpacity = active.bodyToOpacity;
          const activeDuration = active.duration;
          const retainsExitingBody = active.retainsExitingBody;
          const remainingDuration = remainingAnimationDurationMs(active);
          const easing = readMotionEasing("standard");

          clearPendingHold();

          if (!shell || Math.abs(targetHeight - clampedLiveHeight) < 0.5) {
            activeAnimationRef.current = null;
            cancelAnimationSafely(active.animation);
            if (activeBodyAnimation && bodyToOpacity === 1) {
              detachBodyAnimation(
                activeBodyAnimation,
                bodyFromOpacity,
                bodyToOpacity,
                activeDuration,
              );
            } else {
              cancelAnimationSafely(activeBodyAnimation);
            }
            settledHeightRef.current = targetHeight;
            if (isExitingDrawer || retainsExitingBody) {
              queueMicrotask(() => {
                if (disposed) return;
                if (isExitingDrawer) setExitingDrawer(null);
                if (retainsExitingBody) setExitingBody(null);
              });
            }
            return () => {
              disposed = true;
            };
          }

          cancelActiveHeightAnimation();
          startHeightAnimation({
            shell,
            body,
            fromHeight: clampedLiveHeight,
            toHeight: targetHeight,
            duration: remainingDuration,
            easing,
            animateBody: hasBodyAnimation,
            fromBodyOpacity: liveBodyOpacity,
            toBodyOpacity: bodyToOpacity,
            retainsExitingBody,
          });
          return () => {
            disposed = true;
          };
        }
        return;
      }

      if (!isExitingDrawer) {
        settledHeightRef.current = targetHeight;
      }
      return;
    }

    interruptedDragRemainingMsRef.current = null;
    const prevMeta = prevTransitionMetaRef.current;
    const isFoldTransition = isSameDrawerFoldTransition(prevMeta, transitionMeta);
    const fromHeight = clampToMaxHeight(
      readVisualHeight(
        shell,
        prevTransitionKeyRef.current,
        activeAnimationRef.current,
        settledHeightRef.current,
      ),
      maxHeight,
    );
    const fromBodyOpacity = isFoldTransition
      ? readVisualOpacity(
          body,
          activeAnimationRef.current,
          detachedBodyAnimationRef.current,
          transitionMeta.expanded,
        )
      : 1;
    const toBodyOpacity = transitionMeta.expanded ? 1 : 0;

    prevTransitionKeyRef.current = transitionKey;
    prevTransitionMetaRef.current = transitionMeta;

    cancelAllAnimations();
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
    startHeightAnimation({
      shell,
      body,
      fromHeight,
      toHeight: targetHeight,
      duration,
      easing,
      animateBody: isFoldTransition,
      fromBodyOpacity,
      toBodyOpacity,
      retainsExitingBody: exitingBody !== null,
    });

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
    maxHeight,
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
      cancelAllAnimations();
      clearPendingHold();
    };
  }, []);

  const takeOverForDrag = (boundMaxHeight?: number): number | undefined => {
    clearPendingHold();
    const active = activeAnimationRef.current;
    if (!active) return undefined;
    const effectiveMaxHeight = boundMaxHeight ?? maxHeight;
    const shell = shellRef.current;
    const visualHeight = clampToMaxHeight(
      readVisualHeight(shell, prevTransitionKeyRef.current, active, settledHeightRef.current),
      effectiveMaxHeight,
    );
    interruptedDragRemainingMsRef.current = remainingAnimationDurationMs(active);
    activeAnimationRef.current = null;
    cancelAnimationSafely(active.animation);
    if (active.bodyAnimation && active.bodyToOpacity === 1) {
      detachBodyAnimation(
        active.bodyAnimation,
        active.bodyFromOpacity,
        active.bodyToOpacity,
        active.duration,
      );
    } else {
      cancelAnimationSafely(active.bodyAnimation);
    }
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

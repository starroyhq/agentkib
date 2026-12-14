import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

export interface UseAutoLoadEarlierOptions {
  viewportRef: RefObject<HTMLElement | null>;
  /** Identifies the current session or history scope; changing it resets dedupe and error state. */
  scopeKey: string;
  /** Pagination cursor for the next earlier batch; falsy when no earlier records remain. */
  cursor?: string | null;
  /** True while the caller already has an earlier-page request in flight. */
  loading: boolean;
  /** True once initial content has mounted so scroll baseline reflects settled position. */
  ready?: boolean;
  /** External failure flag; suppresses automatic retries until manual retry or cursor change. */
  failed?: boolean;
  /** Temporarily suppresses automatic triggers (e.g. index rail or source-jump scrolling). */
  suppressed?: () => boolean;
  /** Loads the next earlier batch. */
  loadEarlier?: () => void | Promise<void>;
  /** Called immediately before an automatic load starts (e.g. pause follow-bottom). */
  onBeforeAutoLoad?: () => void;
  /** Distance from top (px) within which upward scrolling triggers loading. Default: 160. */
  thresholdPx?: number;
}

export interface AutoLoadEarlierState {
  /** True when a direct loadEarlier() invocation threw or rejected for the current cursor. */
  localFailed: boolean;
  /** True once an auto-load or retry ran for the current (scopeKey, cursor). */
  attemptedForCursor: boolean;
  /** Explicit retry handler that clears the current-cursor error while preserving in-flight dedupe. */
  retry: () => void;
}

/**
 * Triggers one earlier-history load when the user scrolls upward near the top of a viewport,
 * while preventing duplicate concurrent loads, stale-scope updates, and automatic retry loops.
 */
export function useAutoLoadEarlier({
  viewportRef,
  scopeKey,
  cursor,
  loading,
  ready = true,
  failed = false,
  suppressed,
  loadEarlier,
  onBeforeAutoLoad,
  thresholdPx = 160,
}: UseAutoLoadEarlierOptions): AutoLoadEarlierState {
  const cursorKey = cursor ? `${scopeKey}:${cursor}` : undefined;
  const latchedCursorRef = useRef<string | undefined>(undefined);
  const inFlightRef = useRef<{ runId: number; scopeKey: string } | undefined>(undefined);
  const nextRunIdRef = useRef(0);
  const previousFailedRef = useRef(failed);
  const [attemptedKey, setAttemptedKey] = useState<string | undefined>(undefined);
  const [localErrorKey, setLocalErrorKey] = useState<string | undefined>(undefined);
  const localErrorKeyRef = useRef<string | undefined>(undefined);

  const latestRef = useRef({
    scopeKey,
    cursor,
    cursorKey,
    loading,
    failed,
    suppressed,
    loadEarlier,
    onBeforeAutoLoad,
    thresholdPx,
  });
  useLayoutEffect(() => {
    latestRef.current = {
      scopeKey,
      cursor,
      cursorKey,
      loading,
      failed,
      suppressed,
      loadEarlier,
      onBeforeAutoLoad,
      thresholdPx,
    };
  }, [
    scopeKey,
    cursor,
    cursorKey,
    loading,
    failed,
    suppressed,
    loadEarlier,
    onBeforeAutoLoad,
    thresholdPx,
  ]);
  useLayoutEffect(() => {
    localErrorKeyRef.current = localErrorKey;
  }, [localErrorKey]);
  useLayoutEffect(() => {
    latchedCursorRef.current = undefined;
    inFlightRef.current = undefined;
    previousFailedRef.current = false;
  }, [scopeKey]);
  useLayoutEffect(() => {
    const wasFailed = previousFailedRef.current;
    previousFailedRef.current = failed;
    if (
      wasFailed &&
      !failed &&
      !loading &&
      !inFlightRef.current &&
      latchedCursorRef.current === cursorKey
    ) {
      latchedCursorRef.current = undefined;
    }
  }, [cursorKey, failed, loading]);

  const dispatch = useCallback((manual: boolean) => {
    const {
      scopeKey: currentScope,
      cursor: currentCursor,
      cursorKey: currentKey,
      loading: isLoading,
      failed: isFailed,
      suppressed: isSuppressed,
      loadEarlier: load,
      onBeforeAutoLoad: beforeAuto,
    } = latestRef.current;
    if (!currentCursor || !currentKey || !load || isLoading) return;
    if (inFlightRef.current?.scopeKey === currentScope) return;
    if (!manual) {
      if (isFailed) return;
      if (localErrorKeyRef.current === currentKey) return;
      if (isSuppressed?.()) return;
      if (latchedCursorRef.current === currentKey) return;
    }

    latchedCursorRef.current = currentKey;
    const runId = ++nextRunIdRef.current;
    inFlightRef.current = { runId, scopeKey: currentScope };
    localErrorKeyRef.current = undefined;
    setLocalErrorKey((previous) => (previous === undefined ? previous : undefined));
    setAttemptedKey(currentKey);
    beforeAuto?.();

    let result: void | Promise<void>;
    try {
      result = load();
    } catch {
      if (inFlightRef.current?.runId === runId) inFlightRef.current = undefined;
      if (latestRef.current.cursorKey === currentKey) {
        localErrorKeyRef.current = currentKey;
        setLocalErrorKey(currentKey);
      }
      return;
    }

    if (result && typeof (result as Promise<void>).then === "function") {
      void result.then(
        () => {
          if (inFlightRef.current?.runId === runId) inFlightRef.current = undefined;
        },
        () => {
          if (inFlightRef.current?.runId === runId) inFlightRef.current = undefined;
          if (latestRef.current.cursorKey === currentKey) {
            localErrorKeyRef.current = currentKey;
            setLocalErrorKey(currentKey);
          }
        },
      );
      return;
    }

    queueMicrotask(() => {
      if (inFlightRef.current?.runId === runId) inFlightRef.current = undefined;
    });
  }, []);

  const retry = useCallback(() => {
    dispatch(true);
  }, [dispatch]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    let previousScrollTop = viewport.scrollTop;
    let touchStartY: number | undefined;

    const onScroll = () => {
      const top = viewport.scrollTop;
      const movedUp = top < previousScrollTop - 0.5;
      previousScrollTop = top;
      if (!movedUp) return;
      if (viewport.scrollHeight <= viewport.clientHeight) return;
      if (top > latestRef.current.thresholdPx) return;
      dispatch(false);
    };

    const onWheel = (event: WheelEvent) => {
      if (event.deltaY >= 0) return;
      const top = viewport.scrollTop;
      if (top <= latestRef.current.thresholdPx) {
        dispatch(false);
        return;
      }
      // Keep the upward baseline fresh when programmatic scroll jumped down before any scroll event.
      previousScrollTop = Math.max(previousScrollTop, top);
    };

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) {
        touchStartY = undefined;
        return;
      }
      touchStartY = event.touches[0]!.clientY;
    };

    const onTouchMove = (event: TouchEvent) => {
      if (touchStartY === undefined || event.touches.length !== 1) return;
      const pulledDown = event.touches[0]!.clientY - touchStartY;
      if (pulledDown <= 24) return;
      const top = viewport.scrollTop;
      if (top <= latestRef.current.thresholdPx) {
        dispatch(false);
      } else {
        previousScrollTop = Math.max(previousScrollTop, top);
      }
    };

    const clearTouch = () => {
      touchStartY = undefined;
    };

    viewport.addEventListener("scroll", onScroll, { passive: true });
    viewport.addEventListener("wheel", onWheel, { passive: true });
    viewport.addEventListener("touchstart", onTouchStart, { passive: true });
    viewport.addEventListener("touchmove", onTouchMove, { passive: true });
    viewport.addEventListener("touchend", clearTouch, { passive: true });
    viewport.addEventListener("touchcancel", clearTouch, { passive: true });
    return () => {
      viewport.removeEventListener("scroll", onScroll);
      viewport.removeEventListener("wheel", onWheel);
      viewport.removeEventListener("touchstart", onTouchStart);
      viewport.removeEventListener("touchmove", onTouchMove);
      viewport.removeEventListener("touchend", clearTouch);
      viewport.removeEventListener("touchcancel", clearTouch);
    };
  }, [dispatch, ready, scopeKey, viewportRef]);

  return {
    localFailed: Boolean(cursorKey && localErrorKey === cursorKey),
    attemptedForCursor: Boolean(cursorKey && attemptedKey === cursorKey),
    retry,
  };
}

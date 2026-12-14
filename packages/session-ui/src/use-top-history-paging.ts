import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

const topTolerance = 2;
const settleMs = 180;
const scrollIntentMs = 800;

interface HistoryPaging {
  viewportRef: RefObject<HTMLElement | null>;
  sessionKey: string;
  cursor?: string | null;
  loading?: boolean;
  enabled?: boolean;
  loadEarlier?: () => void | Promise<void>;
  ignoreScroll?: () => boolean;
}

/** Read one page after an upward scroll comes to rest at the top. */
export function useTopHistoryPaging({
  viewportRef,
  sessionKey,
  enabled = true,
  cursor,
  loading,
  loadEarlier,
  ignoreScroll,
}: HistoryPaging) {
  const current = useRef({ sessionKey, enabled, cursor, loading, loadEarlier, ignoreScroll });
  useLayoutEffect(() => {
    current.current = { sessionKey, enabled, cursor, loading, loadEarlier, ignoreScroll };
  }, [sessionKey, enabled, cursor, loading, loadEarlier, ignoreScroll]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!enabled || !viewport) return;
    const top = () => Math.max(0, viewport.scrollTop);
    let previous = top();
    let locked = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastWheel = -Infinity;
    let scrollIntentUntil = -Infinity;
    let dragStart: number | undefined;
    let touchY: number | undefined;
    let touchUp = false;

    const cancel = () => {
      clearTimeout(timer);
      timer = undefined;
    };
    const schedule = () => {
      cancel();
      const options = current.current;
      const cursor = options.cursor;
      if (
        locked ||
        dragStart !== undefined ||
        (touchY !== undefined && touchUp) ||
        top() > topTolerance ||
        !cursor ||
        !options.loadEarlier ||
        options.loading ||
        options.ignoreScroll?.()
      )
        return;
      timer = setTimeout(() => {
        timer = undefined;
        const latest = current.current;
        if (
          top() > topTolerance ||
          latest.sessionKey !== sessionKey ||
          !latest.enabled ||
          latest.cursor !== cursor ||
          latest.loading ||
          latest.ignoreScroll?.() ||
          !latest.loadEarlier
        )
          return;
        locked = true;
        void latest.loadEarlier();
      }, settleMs);
    };
    const rememberIntent = () => {
      previous = top();
      scrollIntentUntil = performance.now() + scrollIntentMs;
    };
    const onScroll = () => {
      const position = top();
      const movedUp = position < previous - 0.5;
      previous = position;
      const intentional = dragStart !== undefined || performance.now() < scrollIntentUntil;
      if (movedUp && intentional) scrollIntentUntil = performance.now() + scrollIntentMs;
      if (position > topTolerance) {
        cancel();
        // Small bounces and scroll restoration near the top do not rearm a visit.
        if (position >= 32 && intentional && !current.current.loading) locked = false;
      } else if ((intentional && movedUp) || timer !== undefined) schedule();
    };
    // An empty or short window can already be at 0px, with no scroll event.
    const requestFromTop = (newGesture: boolean) => {
      if (top() > topTolerance || current.current.loading) return;
      if (newGesture) locked = false;
      schedule();
    };
    const onWheel = (event: WheelEvent) => {
      if (
        event.defaultPrevented ||
        event.ctrlKey ||
        Math.abs(event.deltaY) <= Math.abs(event.deltaX)
      )
        return;
      const now = performance.now();
      const newGesture = now - lastWheel > settleMs;
      lastWheel = now;
      if (event.deltaY < 0) {
        for (
          let node = event.target instanceof HTMLElement ? event.target : null;
          node && node !== viewport;
          node = node.parentElement
        ) {
          if (
            node.scrollTop > 0 &&
            /^(auto|scroll|overlay)$/.test(getComputedStyle(node).overflowY)
          )
            return;
        }
        rememberIntent();
        requestFromTop(newGesture);
      } else {
        scrollIntentUntil = -Infinity;
        cancel();
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (
        event.target !== viewport ||
        event.defaultPrevented ||
        event.repeat ||
        !["ArrowUp", "PageUp", "Home"].includes(event.key)
      )
        return;
      rememberIntent();
      requestFromTop(true);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (
        event.target !== viewport ||
        event.pointerType === "touch" ||
        event.button !== 0 ||
        event.clientX < viewport.getBoundingClientRect().right - 20
      )
        return;
      dragStart = top();
      cancel();
    };
    const onPointerUp = (event: PointerEvent) => {
      const start = dragStart;
      dragStart = undefined;
      if (event.type !== "pointerup" || start === undefined || start - top() <= 0.5) return;
      rememberIntent();
      requestFromTop(true);
    };
    const onTouchStart = (event: TouchEvent) => {
      touchY = event.touches.length === 1 ? event.touches[0].clientY : undefined;
      touchUp = false;
    };
    const onTouchMove = (event: TouchEvent) => {
      if (touchY === undefined || event.touches.length !== 1) return;
      touchUp = event.touches[0].clientY - touchY >= 8;
      if (touchUp) rememberIntent();
    };
    const resetTouch = () => {
      touchY = undefined;
      touchUp = false;
    };
    const onTouchEnd = () => {
      const upward = touchUp;
      resetTouch();
      if (!upward) return;
      rememberIntent();
      requestFromTop(true);
    };
    const listeners = new AbortController();
    const options = { passive: true, signal: listeners.signal };
    viewport.addEventListener("scroll", onScroll, options);
    viewport.addEventListener("wheel", onWheel, options);
    viewport.addEventListener("keydown", onKey, options);
    viewport.addEventListener("pointerdown", onPointerDown, options);
    window.addEventListener("pointerup", onPointerUp, options);
    window.addEventListener("pointercancel", onPointerUp, options);
    viewport.addEventListener("touchstart", onTouchStart, options);
    viewport.addEventListener("touchmove", onTouchMove, options);
    viewport.addEventListener("touchend", onTouchEnd, options);
    viewport.addEventListener("touchcancel", resetTouch, options);
    return () => {
      cancel();
      listeners.abort();
    };
  }, [enabled, sessionKey, viewportRef]);
}

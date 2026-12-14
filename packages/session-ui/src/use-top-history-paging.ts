import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { nestedScrollOwnsInput } from "./transcript-scroll-target";

const topTolerance = 2;
const settleMs = 180;
const scrollIntentMs = 800;
const touchThreshold = 8;

interface HistoryPaging {
  viewportRef: RefObject<HTMLElement | null>;
  sessionKey: string;
  cursor?: string | null;
  loading?: boolean;
  enabled?: boolean;
  loadEarlier?: () => void | Promise<void>;
  ignoreScroll?: () => boolean;
}

type Gesture = { revision: number; used: boolean; until: number };
type TouchPosition = { x: number; y: number };

function touchPosition(point?: Touch): TouchPosition | undefined {
  return point && { x: point.clientX ?? 0, y: point.clientY };
}

/** Read one page after an owned upward gesture comes to rest at the top. */
export function useTopHistoryPaging({
  viewportRef,
  sessionKey,
  enabled = true,
  cursor,
  loading = false,
  loadEarlier,
  ignoreScroll,
}: HistoryPaging) {
  const current = useRef({
    sessionKey,
    enabled,
    cursor,
    loading,
    loadEarlier,
    ignoreScroll,
    revision: 0,
  });
  useLayoutEffect(() => {
    const before = current.current;
    const changed =
      before.sessionKey !== sessionKey ||
      before.enabled !== enabled ||
      before.cursor !== cursor ||
      before.loading !== loading;
    current.current = {
      sessionKey,
      enabled,
      cursor,
      loading,
      loadEarlier,
      ignoreScroll,
      revision: before.revision + Number(changed),
    };
  }, [sessionKey, enabled, cursor, loading, loadEarlier, ignoreScroll]);

  // Some readers receive a viewport ref owned by an ancestor. Wait until its ref is attached.
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!enabled || !viewport) return;

    const top = () => Math.max(0, viewport.scrollTop);
    let previousTop = top();
    let intent: Gesture | undefined;
    let wheelBurst: Gesture | undefined;
    let lastWheel = -Infinity;
    let pointer: { id: number; start: number; revision?: number } | undefined;
    let touch: { start?: TouchPosition; position?: TouchPosition; revision: number } | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;

    const cancelTimer = () => {
      clearTimeout(timer);
      timer = undefined;
    };
    const clearIntent = () => {
      cancelTimer();
      intent = undefined;
    };
    const canRead = (revision: number) => {
      const state = current.current;
      return (
        state.revision === revision &&
        state.sessionKey === sessionKey &&
        state.enabled &&
        !!state.cursor &&
        !state.loading &&
        !inFlight &&
        !pointer &&
        !touch &&
        viewportRef.current === viewport &&
        viewport.isConnected &&
        !viewport.closest("[inert], [hidden]") &&
        !state.ignoreScroll?.()
      );
    };
    const newGesture = (revision = current.current.revision): Gesture => ({
      revision,
      used: !canRead(revision),
      until: performance.now() + scrollIntentMs,
    });

    const settle = () => {
      cancelTimer();
      const gesture = intent;
      if (!gesture || gesture.used || top() > topTolerance || !canRead(gesture.revision)) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (intent !== gesture) return;
        gesture.used = true;
        const read = current.current.loadEarlier;
        if (top() > topTolerance || !canRead(gesture.revision) || !read) return;
        inFlight = true;
        const finish = () => {
          inFlight = false;
        };
        // The owning reader publishes read errors. A later gesture may try the current cursor again.
        const request = async () => read();
        void request().then(finish, finish);
      }, settleMs);
    };
    const startIntent = (gesture: Gesture) => {
      intent = gesture;
      previousTop = top();
      settle();
    };

    const onScroll = (event: Event) => {
      if (event.target !== viewport) return;
      const position = top();
      const movedUp = position < previousTop;
      previousTop = position;
      if (position > topTolerance) cancelTimer();
      const gesture = intent;
      const now = performance.now();
      if (!gesture || gesture.used || now > gesture.until) return;
      if (!canRead(gesture.revision)) {
        gesture.used = true;
        clearIntent();
        return;
      }
      if (movedUp) gesture.until = now + scrollIntentMs;
      if (position <= topTolerance && (movedUp || timer !== undefined)) settle();
    };

    const onWheel = (event: WheelEvent) => {
      if (pointer || touch) return;
      if (
        event.defaultPrevented ||
        event.ctrlKey ||
        Math.abs(event.deltaY) <= Math.abs(event.deltaX) ||
        nestedScrollOwnsInput(event.target, viewport, event.deltaY < 0)
      ) {
        if (wheelBurst) wheelBurst.used = true;
        clearIntent();
        return;
      }
      const now = performance.now();
      if (now - lastWheel > settleMs) wheelBurst = undefined;
      lastWheel = now;
      if (event.deltaY > 0) {
        if (wheelBurst) wheelBurst.used = true;
        clearIntent();
        return;
      }
      // Award a fresh burst on its first wheel event, even if the reader has not reached the top.
      const gesture = (wheelBurst ??= newGesture());
      gesture.until = now + scrollIntentMs;
      startIntent(gesture);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.target !== viewport || event.defaultPrevented || pointer || touch) return;
      if (["ArrowDown", "PageDown", "End", " "].includes(event.key)) {
        clearIntent();
        return;
      }
      if (!event.repeat && ["ArrowUp", "PageUp", "Home"].includes(event.key)) {
        wheelBurst = undefined;
        startIntent(newGesture());
      }
    };

    const onPointerDown = (event: PointerEvent) => {
      if (
        event.target !== viewport ||
        event.pointerType === "touch" ||
        event.button !== 0 ||
        event.clientX < viewport.getBoundingClientRect().right - 20 ||
        pointer ||
        touch
      )
        return;
      clearIntent();
      wheelBurst = undefined;
      const revision = current.current.revision;
      pointer = {
        id: event.pointerId,
        start: top(),
        revision: canRead(revision) ? revision : undefined,
      };
    };
    const onPointerUp = (event: PointerEvent) => {
      const drag = pointer;
      if (!drag || drag.id !== event.pointerId) return;
      pointer = undefined;
      if (event.type === "pointerup" && drag.revision !== undefined && drag.start > top())
        startIntent(newGesture(drag.revision));
    };

    const onTouchStart = (event: TouchEvent) => {
      clearIntent();
      wheelBurst = undefined;
      const revision = current.current.revision;
      const start =
        !touch &&
        event.touches.length === 1 &&
        canRead(revision) &&
        !nestedScrollOwnsInput(event.target, viewport, true)
          ? touchPosition(event.touches[0])
          : undefined;
      touch = { start, position: start, revision };
    };
    const onTouchMove = (event: TouchEvent) => {
      if (!touch) return;
      if (event.touches.length !== 1) touch.start = undefined;
      touch.position = touchPosition(event.touches[0]);
    };
    const onTouchEnd = (event: TouchEvent) => {
      const finished = touch;
      if (!finished) return;
      if (event.touches.length) {
        finished.start = undefined;
        return;
      }
      touch = undefined;
      const { start, position, revision } = finished;
      const end = touchPosition(event.changedTouches?.[0]) ?? position;
      if (!start || !end || event.type !== "touchend") return;
      const distance = end.y - start.y;
      if (distance >= touchThreshold && distance >= Math.abs(end.x - start.x))
        startIntent(newGesture(revision));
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
    viewport.addEventListener("touchcancel", onTouchEnd, options);
    return () => {
      clearIntent();
      listeners.abort();
    };
  }, [enabled, sessionKey, viewportRef]);
}

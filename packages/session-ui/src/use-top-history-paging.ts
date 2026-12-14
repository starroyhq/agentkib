import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { nestedScrollOwnsInput } from "./transcript-scroll-target";

const topTolerance = 2;
const settleMs = 180;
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

type ScrollPermit = { revision: number; spent: boolean };
type ScrollPosition = { top: number; height: number; contentHeight: number };
type ScrollIntent = { permit: ScrollPermit; position: ScrollPosition };
type Contact = { permit?: ScrollPermit; viewportStart: ScrollPosition };

function sameScrollBounds(a: ScrollPosition, b: ScrollPosition) {
  return a.height === b.height && a.contentHeight === b.contentHeight;
}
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

    const measure = (): ScrollPosition => ({
      top: Math.max(0, viewport.scrollTop),
      height: viewport.clientHeight,
      contentHeight: viewport.scrollHeight,
    });
    let intent: ScrollIntent | undefined;
    let wheelBurst: { last: number; permit?: ScrollPermit } | undefined;
    let pointer: (Contact & { id: number }) | undefined;
    let touch: (Contact & { start?: TouchPosition; position?: TouchPosition }) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;

    const clearIntent = () => {
      clearTimeout(timer);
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
    const claimScroll = (): ScrollPermit | undefined => {
      const { revision } = current.current;
      return canRead(revision) ? { revision, spent: false } : undefined;
    };
    const stillOwned = ({ permit, position }: ScrollIntent, actual: ScrollPosition) =>
      !permit.spent && canRead(permit.revision) && sameScrollBounds(position, actual);

    // Finish ownership at rest, including when the user stops short of the top.
    // A scroll event can extend an existing intent; it can never create one.
    const settle = (pending: ScrollIntent) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (intent !== pending) return;
        intent = undefined;
        const actual = measure();
        const read = current.current.loadEarlier;
        if (
          !read ||
          !stillOwned(pending, actual) ||
          actual.top !== pending.position.top ||
          actual.top > topTolerance
        )
          return;
        pending.permit.spent = true;
        inFlight = true;
        const finish = () => {
          inFlight = false;
        };
        // The owning reader publishes read errors. A later gesture may try the current cursor again.
        const request = async () => read();
        void request().then(finish, finish);
      }, settleMs);
    };
    const followUpwardScroll = (permit?: ScrollPermit, viewportStart?: ScrollPosition) => {
      clearIntent();
      if (!permit) return;
      const position = measure();
      const pending = { permit, position };
      if (
        !stillOwned(pending, position) ||
        (viewportStart && !sameScrollBounds(viewportStart, position))
      )
        return;
      intent = pending;
      settle(pending);
    };

    const onScroll = (event: Event) => {
      if (event.target !== viewport || !intent) return;
      const actual = measure();
      if (!stillOwned(intent, actual)) {
        clearIntent();
        return;
      }
      if (actual.top === intent.position.top) return;
      intent.position = actual;
      settle(intent);
    };

    const onWheel = (event: WheelEvent) => {
      if (pointer || touch) return;
      if (
        event.defaultPrevented ||
        event.ctrlKey ||
        Math.abs(event.deltaY) <= Math.abs(event.deltaX) ||
        nestedScrollOwnsInput(event.target, viewport, event.deltaY < 0)
      ) {
        clearIntent();
        return;
      }
      const now = performance.now();
      if (!wheelBurst || now - wheelBurst.last > settleMs)
        wheelBurst = { last: now, permit: claimScroll() };
      wheelBurst.last = now;
      // Turning away ends the current approach. Only a dispatched read spends the burst.
      if (event.deltaY < 0) followUpwardScroll(wheelBurst.permit);
      else clearIntent();
    };
    const onKey = (event: KeyboardEvent) => {
      if (
        event.target !== viewport ||
        event.defaultPrevented ||
        pointer ||
        touch ||
        !["ArrowUp", "PageUp", "Home"].includes(event.key)
      ) {
        clearIntent();
        return;
      }
      if (event.repeat) return;
      wheelBurst = undefined;
      followUpwardScroll(claimScroll());
    };

    const onPointerDown = (event: PointerEvent) => {
      clearIntent();
      if (
        event.target !== viewport ||
        event.pointerType === "touch" ||
        event.button !== 0 ||
        event.clientX < viewport.getBoundingClientRect().right - 20 ||
        pointer ||
        touch
      )
        return;
      wheelBurst = undefined;
      pointer = { id: event.pointerId, viewportStart: measure(), permit: claimScroll() };
    };
    const onPointerUp = (event: PointerEvent) => {
      const drag = pointer;
      if (!drag || drag.id !== event.pointerId) return;
      pointer = undefined;
      if (event.type === "pointerup" && drag.viewportStart.top > measure().top)
        followUpwardScroll(drag.permit, drag.viewportStart);
    };

    const onTouchStart = (event: TouchEvent) => {
      clearIntent();
      wheelBurst = undefined;
      const start =
        !touch && event.touches.length === 1 && !nestedScrollOwnsInput(event.target, viewport, true)
          ? touchPosition(event.touches[0])
          : undefined;
      const permit = start ? claimScroll() : undefined;
      touch = { start, position: start, permit, viewportStart: measure() };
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
      const { start, position, permit, viewportStart } = finished;
      const end = touchPosition(event.changedTouches?.[0]) ?? position;
      if (!start || !end || event.type !== "touchend") return;
      const distance = end.y - start.y;
      if (distance >= touchThreshold && distance >= Math.abs(end.x - start.x))
        followUpwardScroll(permit, viewportStart);
    };

    const listeners = new AbortController();
    const options = { passive: true, signal: listeners.signal };
    viewport.addEventListener("scroll", onScroll, options);
    viewport.addEventListener("wheel", onWheel, options);
    window.addEventListener("keydown", onKey, options);
    window.addEventListener("pointerdown", onPointerDown, { ...options, capture: true });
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

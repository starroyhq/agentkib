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
type ScrollIntent = { permit: ScrollPermit; position: ScrollPosition; input?: Event };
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
    let heldKey: (Contact & { firstPress: KeyboardEvent }) | undefined;
    let pointer: (Contact & { id: number }) | undefined;
    let touch: (Contact & { start?: TouchPosition; position?: TouchPosition }) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;

    const clearIntent = () => {
      clearTimeout(timer);
      intent = undefined;
    };
    const interruptKeyboard = () => {
      heldKey = undefined;
      clearIntent();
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
    const stillOwned = ({ permit, position, input }: ScrollIntent, actual: ScrollPosition) =>
      !permit.spent &&
      !input?.defaultPrevented &&
      canRead(permit.revision) &&
      sameScrollBounds(position, actual);

    // Settle this approach even if it ends short of the top. A continuous input
    // may approach again with its unspent permit; a scroll event alone cannot.
    const settle = (pending: ScrollIntent) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (intent !== pending) return;
        intent = undefined;
        const actual = measure();
        if (!stillOwned(pending, actual)) {
          if (heldKey?.permit === pending.permit) heldKey = undefined;
          return;
        }
        const read = current.current.loadEarlier;
        if (!read || actual.top !== pending.position.top || actual.top > topTolerance) return;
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
    const followUpwardScroll = (
      permit?: ScrollPermit,
      viewportStart?: ScrollPosition,
      input?: Event,
    ) => {
      clearIntent();
      if (!permit) return;
      const position = measure();
      const pending = { permit, position, input };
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
        if (heldKey?.permit === intent.permit) heldKey = undefined;
        clearIntent();
        return;
      }
      if (actual.top === intent.position.top) return;
      intent.position = actual;
      settle(intent);
    };

    const onWheel = (event: WheelEvent) => {
      heldKey = undefined;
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
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.target !== viewport ||
        event.defaultPrevented ||
        pointer ||
        touch ||
        !["ArrowUp", "PageUp", "Home"].includes(event.key)
      ) {
        interruptKeyboard();
        return;
      }
      if (!event.repeat) {
        wheelBurst = undefined;
        heldKey = { firstPress: event, permit: claimScroll(), viewportStart: measure() };
      }
      if (heldKey?.firstPress.key !== event.key || !heldKey.permit) return;
      if (heldKey.firstPress.defaultPrevented) {
        interruptKeyboard();
        return;
      }
      // Repeats at the top add no motion. Leave an existing settle timer running.
      if (intent?.permit === heldKey.permit && viewport.scrollTop <= topTolerance) return;
      followUpwardScroll(heldKey.permit, heldKey.viewportStart, event);
    };
    const onOtherKeyDown = (event: KeyboardEvent) => {
      if (event.target !== viewport) interruptKeyboard();
    };
    const onKeyUp = (event: KeyboardEvent) => {
      // The browser may still be applying the last key's scroll after release.
      if (heldKey?.firstPress.key === event.key) heldKey = undefined;
    };

    const onPointerDown = (event: PointerEvent) => {
      interruptKeyboard();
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
      interruptKeyboard();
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
    // Shell controls may stop bubbling after the reader receives a native scroll key.
    viewport.addEventListener("keydown", onKeyDown, options);
    const capture = { ...options, capture: true };
    window.addEventListener("keydown", onOtherKeyDown, capture);
    window.addEventListener("keyup", onKeyUp, capture);
    viewport.addEventListener("blur", interruptKeyboard, options);
    window.addEventListener("blur", interruptKeyboard, options);
    window.addEventListener("pointerdown", onPointerDown, capture);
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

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

type ScrollPermit = { revision: number; layoutEpoch: number; spent: boolean };
type ScrollIntent = { permit: ScrollPermit; top: number; input?: Event };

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

    const scrollTop = () => Math.max(0, viewport.scrollTop);
    const readBounds = () => ({
      height: viewport.clientHeight,
      contentHeight: viewport.scrollHeight,
    });
    let bounds = readBounds();
    let layoutEpoch = 0;
    let intent: ScrollIntent | undefined;
    let wheelBurst: { last: number; permit?: ScrollPermit } | undefined;
    let heldKey: { firstPress: KeyboardEvent; permit?: ScrollPermit } | undefined;
    let pointer: { id: number; startTop: number; permit?: ScrollPermit } | undefined;
    let touch:
      | { start?: TouchPosition; position?: TouchPosition; permit?: ScrollPermit }
      | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;

    const clearIntent = () => {
      clearTimeout(timer);
      intent = undefined;
    };
    const syncLayout = () => {
      const next = readBounds();
      if (next.height === bounds.height && next.contentHeight === bounds.contentHeight) return;
      // A later resize back to the same geometry cannot restore an earlier gesture.
      bounds = next;
      layoutEpoch++;
      clearIntent();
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
      syncLayout();
      const { revision } = current.current;
      return canRead(revision) ? { revision, layoutEpoch, spent: false } : undefined;
    };
    const stillOwned = ({ permit, input }: ScrollIntent) =>
      !permit.spent &&
      permit.layoutEpoch === layoutEpoch &&
      !input?.defaultPrevented &&
      canRead(permit.revision);

    // Settle this approach even if it ends short of the top. A continuous input
    // may approach again with its unspent permit; a scroll event alone cannot.
    const settle = (pending: ScrollIntent) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (intent !== pending) return;
        syncLayout();
        intent = undefined;
        if (!stillOwned(pending)) {
          if (heldKey?.permit === pending.permit) heldKey = undefined;
          return;
        }
        const read = current.current.loadEarlier;
        const actual = scrollTop();
        if (!read || actual !== pending.top || actual > topTolerance) return;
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
    const followUpwardScroll = (permit?: ScrollPermit, input?: Event) => {
      clearIntent();
      if (!permit) return;
      syncLayout();
      const pending = { permit, top: scrollTop(), input };
      if (!stillOwned(pending)) return;
      intent = pending;
      settle(pending);
    };

    const onScroll = (event: Event) => {
      if (event.target !== viewport) return;
      // A layout clamp also matters after a key's first step has already settled.
      syncLayout();
      if (!intent) return;
      if (!stillOwned(intent)) {
        if (heldKey?.permit === intent.permit) heldKey = undefined;
        clearIntent();
        return;
      }
      const actual = scrollTop();
      if (actual === intent.top) return;
      intent.top = actual;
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
        heldKey = { firstPress: event, permit: claimScroll() };
      }
      if (heldKey?.firstPress.key !== event.key || !heldKey.permit) return;
      syncLayout();
      if (heldKey.permit.layoutEpoch !== layoutEpoch || heldKey.firstPress.defaultPrevented) {
        interruptKeyboard();
        return;
      }
      // Repeats at the top add no motion. Leave an existing settle timer running.
      if (intent?.permit === heldKey.permit && viewport.scrollTop <= topTolerance) return;
      followUpwardScroll(heldKey.permit, event);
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
      pointer = { id: event.pointerId, startTop: scrollTop(), permit: claimScroll() };
    };
    const onPointerUp = (event: PointerEvent) => {
      const drag = pointer;
      if (!drag || drag.id !== event.pointerId) return;
      pointer = undefined;
      if (event.type === "pointerup" && drag.startTop > scrollTop())
        followUpwardScroll(drag.permit);
    };

    const onTouchStart = (event: TouchEvent) => {
      interruptKeyboard();
      wheelBurst = undefined;
      const start =
        !touch && event.touches.length === 1 && !nestedScrollOwnsInput(event.target, viewport, true)
          ? touchPosition(event.touches[0])
          : undefined;
      const permit = start ? claimScroll() : undefined;
      touch = { start, position: start, permit };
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
      const { start, position, permit } = finished;
      const end = touchPosition(event.changedTouches?.[0]) ?? position;
      if (!start || !end || event.type !== "touchend") return;
      const distance = end.y - start.y;
      if (distance >= touchThreshold && distance >= Math.abs(end.x - start.x))
        followUpwardScroll(permit);
    };

    // Size changes need not move scrollTop or coincide with a repeat. Watch the
    // viewport and its content boxes so an otherwise silent round trip is seen.
    const resize = typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncLayout) : null;
    const watchBounds = () => {
      resize?.disconnect();
      resize?.observe(viewport);
      for (const content of viewport.children) resize?.observe(content, { box: "border-box" });
      syncLayout();
    };
    const children = resize && new MutationObserver(watchBounds);
    if (children) {
      watchBounds();
      children.observe(viewport, { childList: true });
    }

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
      resize?.disconnect();
      children?.disconnect();
    };
  }, [enabled, sessionKey, viewportRef]);
}

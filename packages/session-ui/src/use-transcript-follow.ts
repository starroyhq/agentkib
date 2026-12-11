import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";

const NEAR_END = 96;
const INPUT_WINDOW_MS = 500;

export interface TranscriptReadingPosition {
  following: boolean;
  scrollTop: number;
  anchorEventId?: string;
  anchorOffset?: number;
}

export interface TranscriptReadingPositionStore {
  read: (sessionId: string) => TranscriptReadingPosition | undefined;
  write: (sessionId: string, position: TranscriptReadingPosition | undefined) => void;
}

export function captureTranscriptPosition(viewport: HTMLElement): TranscriptReadingPosition {
  const viewportTop = viewport.getBoundingClientRect().top;
  let anchorEventId: string | undefined;
  let anchorOffset: number | undefined;
  for (const node of viewport.querySelectorAll<HTMLElement>("[data-event-id]")) {
    if (node.closest("[hidden]")) continue;
    const rect = node.getBoundingClientRect();
    if (rect.height > 0 && rect.bottom > viewportTop) {
      anchorEventId = node.dataset.eventId;
      anchorOffset = rect.top - viewportTop;
      break;
    }
  }
  return {
    following: false,
    scrollTop: viewport.scrollTop,
    ...(anchorEventId !== undefined ? { anchorEventId, anchorOffset } : {}),
  };
}

export function applyTranscriptPosition(
  viewport: HTMLElement,
  position: TranscriptReadingPosition,
): boolean {
  const maxScroll = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
  if (position.anchorEventId) {
    const target = Array.from(viewport.querySelectorAll<HTMLElement>("[data-event-id]")).find(
      (node) => node.dataset.eventId === position.anchorEventId && !node.closest("[hidden]"),
    );
    if (target) {
      const rect = target.getBoundingClientRect();
      if (rect.height > 0) {
        const viewportTop = viewport.getBoundingClientRect().top;
        const nextTop =
          viewport.scrollTop + (rect.top - viewportTop - (position.anchorOffset ?? 0));
        viewport.scrollTop = Math.max(0, Math.min(nextTop, maxScroll));
        return true;
      }
    }
  }
  if (maxScroll <= 0 && position.scrollTop > 0) return false;
  viewport.scrollTop = Math.max(0, Math.min(position.scrollTop, maxScroll));
  return true;
}

/** Follow is reader intent, not a conclusion drawn from layout-generated scrolls. */
export function useTranscriptFollow({
  viewportRef,
  sessionId,
  enabled,
  layoutVersion,
  onFollowingChange,
  historyReady = true,
  sourceJumpActive = false,
  readingPosition,
}: {
  viewportRef: RefObject<HTMLElement | null>;
  sessionId: string | undefined;
  enabled: boolean;
  layoutVersion: readonly unknown[];
  onFollowingChange?: (following: boolean) => void;
  historyReady?: boolean;
  sourceJumpActive?: boolean;
  readingPosition?: TranscriptReadingPositionStore;
}) {
  const following = useRef(true);
  const frame = useRef<number | null>(null);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inputUntil = useRef(0);
  const initializedSession = useRef<string | undefined>(undefined);
  const previousSession = useRef(sessionId);
  const previousLayout = useRef<readonly unknown[]>([]);
  const notify = useRef(onFollowingChange);
  const active = useRef(enabled);
  const readingPositionRef = useRef(readingPosition);
  const historyReadyRef = useRef(historyReady);
  const sourceJumpActiveRef = useRef(sourceJumpActive);
  const pendingRestore = useRef<{
    sessionId: string;
    position: TranscriptReadingPosition;
  } | null>(null);
  const [content, contentRef] = useState<HTMLDivElement | null>(null);
  const [bottomState, setBottomState] = useState({ sessionId, enabled, away: false });
  if (bottomState.sessionId !== sessionId || bottomState.enabled !== enabled)
    setBottomState({ sessionId, enabled, away: false });
  const updateBottomState = useCallback(() => {
    if (previousSession.current !== sessionId) return;
    const viewport = viewportRef.current;
    const away =
      active.current &&
      !!viewport &&
      viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight >= NEAR_END;
    setBottomState((previous) =>
      previous.sessionId === sessionId && previous.enabled === enabled && previous.away === away
        ? previous
        : { sessionId, enabled, away },
    );
  }, [enabled, sessionId, viewportRef]);

  const cancelFrame = useCallback(() => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
  }, []);
  const cancelInput = useCallback(() => {
    if (settleTimer.current !== null) clearTimeout(settleTimer.current);
    settleTimer.current = null;
    inputUntil.current = 0;
  }, []);
  const persistPosition = useCallback(
    (nextFollowing: boolean) => {
      if (!sessionId || pendingRestore.current || !historyReadyRef.current) return;
      if (nextFollowing) {
        readingPositionRef.current?.write(sessionId, undefined);
        return;
      }
      const viewport = viewportRef.current;
      if (!viewport) return;
      readingPositionRef.current?.write(sessionId, captureTranscriptPosition(viewport));
    },
    [sessionId, viewportRef],
  );
  const tryRestore = useCallback(() => {
    const pending = pendingRestore.current;
    if (!pending || pending.sessionId !== sessionId) return false;
    if (sourceJumpActiveRef.current) {
      pendingRestore.current = null;
      return false;
    }
    if (!active.current || !historyReadyRef.current) return false;
    const viewport = viewportRef.current;
    if (!viewport) return false;
    if (!applyTranscriptPosition(viewport, pending.position)) return false;
    pendingRestore.current = null;
    updateBottomState();
    return true;
  }, [sessionId, updateBottomState, viewportRef]);
  const setFollowing = useCallback((value: boolean) => {
    if (following.current === value) return;
    following.current = value;
    notify.current?.(value);
  }, []);
  const schedule = useCallback(() => {
    if (!active.current || !following.current || frame.current !== null) return;
    // A wheel/drag can precede its scroll event. Do not race that input with a
    // resize-triggered frame which would pull the reader back to the bottom.
    if (performance.now() < inputUntil.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      if (!active.current || !following.current) return;
      const viewport = viewportRef.current;
      if (!viewport) return;
      const bottom = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
      if (Math.abs(viewport.scrollTop - bottom) > 0.5) viewport.scrollTop = bottom;
      updateBottomState();
    });
  }, [updateBottomState, viewportRef]);
  const pause = useCallback(() => {
    pendingRestore.current = null;
    cancelFrame();
    cancelInput();
    setFollowing(false);
    persistPosition(false);
  }, [cancelFrame, cancelInput, persistPosition, setFollowing]);
  const resume = useCallback(() => {
    pendingRestore.current = null;
    cancelInput();
    setFollowing(true);
    persistPosition(true);
    schedule();
  }, [cancelInput, persistPosition, schedule, setFollowing]);

  useLayoutEffect(() => {
    notify.current = onFollowingChange;
    active.current = enabled;
    readingPositionRef.current = readingPosition;
    historyReadyRef.current = historyReady;
    sourceJumpActiveRef.current = sourceJumpActive;
    if (sourceJumpActive && pendingRestore.current?.sessionId === sessionId) {
      pendingRestore.current = null;
    }
    if (!enabled) {
      cancelFrame();
      cancelInput();
    }
    if (initializedSession.current !== sessionId) {
      cancelFrame();
      cancelInput();
      initializedSession.current = sessionId;
      previousSession.current = sessionId;
      previousLayout.current = [];
      const saved = !sourceJumpActive && sessionId ? readingPosition?.read(sessionId) : undefined;
      if (saved && !saved.following) {
        pendingRestore.current = { sessionId: sessionId!, position: saved };
        setFollowing(false);
      } else {
        pendingRestore.current = null;
        setFollowing(true);
      }
    }
  }, [
    cancelFrame,
    cancelInput,
    enabled,
    historyReady,
    onFollowingChange,
    readingPosition,
    sessionId,
    setFollowing,
    sourceJumpActive,
  ]);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!enabled || !viewport) return;
    let stopped = false;
    let pointerActive = false;
    let touching = false;
    let touchY = 0;
    let previousTop = viewport.scrollTop;
    const distance = () => viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
    const intent = (up = false) => {
      pendingRestore.current = null;
      cancelFrame();
      cancelInput();
      inputUntil.current = performance.now() + INPUT_WINDOW_MS;
      settleTimer.current = setTimeout(() => {
        settleTimer.current = null;
        inputUntil.current = 0;
        if (!pointerActive && !touching) schedule();
      }, INPUT_WINDOW_MS);
      previousTop = viewport.scrollTop;
      if (up && distance() >= NEAR_END) setFollowing(false);
    };
    const nestedScroll = (target: EventTarget | null, up: boolean) => {
      for (
        let node = target instanceof Element ? target : null;
        node && node !== viewport;
        node = node.parentElement
      ) {
        if (!(node instanceof HTMLElement)) continue;
        const overflow = getComputedStyle(node).overflowY;
        if (
          ["auto", "scroll", "overlay"].includes(overflow) &&
          node.scrollHeight > node.clientHeight &&
          (up ? node.scrollTop > 0 : node.scrollTop + node.clientHeight < node.scrollHeight)
        )
          return true;
      }
      return false;
    };
    const scroll = (event: Event) => {
      if (event.target !== viewport) return;
      const top = viewport.scrollTop;
      if (pointerActive || touching || performance.now() < inputUntil.current) {
        if (distance() < NEAR_END) {
          setFollowing(true);
        } else if (top < previousTop - 0.5) pause();
      }
      previousTop = top;
      updateBottomState();
      persistPosition(following.current);
    };
    const wheel = (event: WheelEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.deltaY === 0) return;
      if (!nestedScroll(event.target, event.deltaY < 0)) intent(event.deltaY < 0);
    };
    const keydown = (event: KeyboardEvent) => {
      const target = event.target;
      if (event.defaultPrevented) return;
      if (
        target instanceof Element &&
        target.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])")
      )
        return;
      const up =
        ["ArrowUp", "PageUp", "Home"].includes(event.key) || (event.key === " " && event.shiftKey);
      const down = ["ArrowDown", "PageDown", "End", " "].includes(event.key);
      if ((up || down) && !nestedScroll(target, up)) intent(up);
    };
    const pointerdown = (event: PointerEvent) => {
      // Overlay scrollbars have no offsetWidth/clientWidth difference. Their
      // native pointer target is the viewport, unlike selections in its text.
      if (event.target !== viewport || event.clientX < viewport.getBoundingClientRect().right - 20)
        return;
      pointerActive = true;
      intent();
    };
    const pointerup = () => {
      if (pointerActive) intent();
      pointerActive = false;
    };
    const touchstart = (event: TouchEvent) => {
      if (!event.touches[0]) return;
      touching = false;
      touchY = event.touches[0].clientY;
    };
    const touchmove = (event: TouchEvent) => {
      const next = event.touches[0]?.clientY;
      if (next === undefined) return;
      touching = !nestedScroll(event.target, next > touchY);
      if (touching) intent(next > touchY);
      touchY = next;
    };
    const touchend = () => {
      const wasTouching = touching;
      touching = false;
      if (wasTouching) intent();
    };
    viewport.addEventListener("scroll", scroll, { passive: true });
    viewport.addEventListener("wheel", wheel, { passive: true });
    viewport.addEventListener("keydown", keydown);
    viewport.addEventListener("pointerdown", pointerdown, { passive: true });
    viewport.addEventListener("touchstart", touchstart, { passive: true });
    viewport.addEventListener("touchmove", touchmove, { passive: true });
    viewport.addEventListener("touchend", touchend, { passive: true });
    viewport.addEventListener("touchcancel", touchend, { passive: true });
    window.addEventListener("pointerup", pointerup, { passive: true });
    window.addEventListener("pointercancel", pointerup, { passive: true });
    const resized = () => {
      if (stopped) return;
      if (tryRestore()) {
        previousTop = viewport.scrollTop;
        return;
      }
      updateBottomState();
      schedule();
    };
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(resized) : null;
    observer?.observe(viewport);
    if (content) observer?.observe(content);
    if (pendingRestore.current?.sessionId === sessionId) {
      if (tryRestore()) previousTop = viewport.scrollTop;
      else updateBottomState();
    } else if (following.current && performance.now() >= inputUntil.current) {
      // Anchor synchronously before first paint so switching to a long session never flashes the top.
      const bottom = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
      if (Math.abs(viewport.scrollTop - bottom) > 0.5) viewport.scrollTop = bottom;
      previousTop = viewport.scrollTop;
      updateBottomState();
    } else {
      updateBottomState();
    }
    schedule();
    return () => {
      stopped = true;
      cancelFrame();
      cancelInput();
      observer?.disconnect();
      viewport.removeEventListener("scroll", scroll);
      viewport.removeEventListener("wheel", wheel);
      viewport.removeEventListener("keydown", keydown);
      viewport.removeEventListener("pointerdown", pointerdown);
      viewport.removeEventListener("touchstart", touchstart);
      viewport.removeEventListener("touchmove", touchmove);
      viewport.removeEventListener("touchend", touchend);
      viewport.removeEventListener("touchcancel", touchend);
      window.removeEventListener("pointerup", pointerup);
      window.removeEventListener("pointercancel", pointerup);
    };
  }, [
    cancelFrame,
    cancelInput,
    content,
    enabled,
    pause,
    persistPosition,
    schedule,
    sessionId,
    setFollowing,
    tryRestore,
    updateBottomState,
    viewportRef,
  ]);

  useLayoutEffect(() => {
    if (historyReady) tryRestore();
  }, [historyReady, tryRestore]);

  // The list of render inputs can include pending local rows as well as native
  // events. A pending row need not advance the server's content version.
  useLayoutEffect(() => {
    const previous = previousLayout.current;
    if (
      previous.length !== layoutVersion.length ||
      layoutVersion.some((value, index) => !Object.is(value, previous[index]))
    ) {
      previousLayout.current = layoutVersion;
      if (pendingRestore.current?.sessionId === sessionId) {
        tryRestore();
      } else if (!following.current) {
        updateBottomState();
      }
      schedule();
    }
  });

  const awayFromBottom = enabled && bottomState.sessionId === sessionId && bottomState.away;
  return { following, contentRef, pause, resume, awayFromBottom };
}

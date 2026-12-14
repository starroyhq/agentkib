import { useEffect, useLayoutEffect, useRef } from "react";
import {
  applyTranscriptPosition,
  captureHistoryScrollAnchor,
  captureTranscriptPosition,
  useAutoLoadEarlier,
  useUserTodos,
} from "@agentkib/session-ui";
import { useDesktopConversationWindow } from "./DesktopConversationWindow";
import type { useSessionHistory } from "./useSessionHistory";

/** Preserve visible records when an earlier history window is prepended or re-entered. */
export function useSessionHistoryScroll(
  sessionKey: string,
  history: ReturnType<typeof useSessionHistory>,
  sessionId?: string,
) {
  const historyRef = useRef<HTMLDivElement>(null);
  const windowConversation = useDesktopConversationWindow();
  const todos = useUserTodos();
  const sourceJumpActive = Boolean(
    sessionId && todos?.sourceJump?.turnId && todos.sourceJump.sessionId === sessionId,
  );
  const positionKey = `history:${sessionKey}`;
  const pendingRestore = useRef(false);
  const scrollAnchor = useRef<{
    key: string;
    restore: () => void;
  } | null>(null);
  const historyReady = !history.loading && !history.error && history.events.length > 0;
  useLayoutEffect(() => {
    scrollAnchor.current = null;
    const saved = sourceJumpActive
      ? undefined
      : windowConversation?.getTranscriptPosition(positionKey);
    pendingRestore.current = Boolean(saved && !saved.following);
    if (!pendingRestore.current && historyRef.current) historyRef.current.scrollTop = 0;
  }, [positionKey, sourceJumpActive, windowConversation]);
  useLayoutEffect(() => {
    const container = historyRef.current;
    if (!container || !pendingRestore.current || !historyReady) return;
    if (sourceJumpActive) {
      pendingRestore.current = false;
      return;
    }
    const saved = windowConversation?.getTranscriptPosition(positionKey);
    if (!saved || saved.following) {
      pendingRestore.current = false;
      return;
    }
    if (applyTranscriptPosition(container, saved)) pendingRestore.current = false;
  }, [historyReady, history.events, positionKey, sourceJumpActive, windowConversation]);
  useEffect(() => {
    const container = historyRef.current;
    if (!container || !windowConversation) return;
    const onScroll = () => {
      if (pendingRestore.current || !historyReady) return;
      if (container.scrollTop <= 0) {
        windowConversation.setTranscriptPosition(positionKey, undefined);
      } else {
        windowConversation.setTranscriptPosition(positionKey, captureTranscriptPosition(container));
      }
    };
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => container.removeEventListener("scroll", onScroll);
  }, [historyReady, positionKey, windowConversation]);
  useLayoutEffect(() => {
    const anchor = scrollAnchor.current;
    const container = historyRef.current;
    if (!anchor || !container || anchor.key !== sessionKey) return;
    anchor.restore();
    scrollAnchor.current = null;
    if (history.loadingEarlier)
      scrollAnchor.current = { key: sessionKey, restore: captureHistoryScrollAnchor(container) };
  }, [history.nextCursor, history.loadingEarlier, sessionKey]);
  const loadEarlier = (turnId?: string) => {
    if (!history.nextCursor || history.loadingEarlier) return;
    const container = historyRef.current;
    if (container)
      scrollAnchor.current = {
        key: sessionKey,
        restore: captureHistoryScrollAnchor(container),
      };
    return history.loadEarlier(turnId);
  };
  const autoEarlier = useAutoLoadEarlier({
    viewportRef: historyRef,
    scopeKey: sessionKey,
    cursor: history.nextCursor,
    loading: history.loadingEarlier,
    ready: historyReady,
    failed: history.isEarlierError,
    suppressed: () => sourceJumpActive || !history.paginationReady,
    loadEarlier: history.nextCursor ? () => loadEarlier() : undefined,
  });

  return {
    historyRef,
    loadEarlier,
    earlierFailed: autoEarlier.localFailed,
    retryEarlier: autoEarlier.retry,
  };
}

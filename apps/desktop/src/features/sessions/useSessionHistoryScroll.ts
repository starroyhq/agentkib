import { useEffect, useLayoutEffect, useRef } from "react";
import {
  applyTranscriptPosition,
  captureTranscriptPosition,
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
  const historyReady = !history.loading && !history.error && history.events.length > 0;
  useLayoutEffect(() => {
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
  return { historyRef, loadEarlier: history.loadEarlier };
}

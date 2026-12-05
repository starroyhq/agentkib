import { useLayoutEffect, type RefObject } from "react";
import { useUserTodos } from "./use-user-todos";

const maxAutomaticHistoryBatches = 3;

export function useUserTodoSourceJump({
  sessionId,
  viewportRef,
  ready,
  paginationReady = true,
  cursor,
  loadingEarlier,
  loadEarlier,
  pauseFollow,
}: {
  sessionId?: string;
  viewportRef: RefObject<HTMLElement | null>;
  ready: boolean;
  paginationReady?: boolean;
  cursor?: string | null;
  loadingEarlier?: boolean;
  loadEarlier?: () => void | Promise<void>;
  pauseFollow?: () => void;
}) {
  const todos = useUserTodos();
  const jump = todos?.sourceJump;
  const finish = todos?.finishSourceJump;

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!ready || !viewport || !jump?.turnId || jump.sessionId !== sessionId || !finish) return;
    const target = Array.from(
      viewport.querySelectorAll<HTMLElement>("[data-transcript-turn-id]"),
    ).find((node) => node.dataset.transcriptTurnId === jump.turnId);
    if (target) {
      pauseFollow?.();
      // Earlier pages restore the reader's scroll position in a layout effect.
      const frame = requestAnimationFrame(() => {
        if (!viewport.contains(target)) return;
        viewport.scrollTop +=
          target.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 24;
        finish(jump);
      });
      return () => cancelAnimationFrame(frame);
    }
    // Cached content can be visible while its continuation is still being established.
    if (!paginationReady || loadingEarlier) return;
    if (
      !cursor ||
      !loadEarlier ||
      jump.readCursors.has(cursor) ||
      jump.readCursors.size >= maxAutomaticHistoryBatches
    ) {
      finish(jump);
      return;
    }
    jump.readCursors.add(cursor);
    void loadEarlier();
  });
}

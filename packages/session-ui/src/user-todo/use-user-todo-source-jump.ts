import { useLayoutEffect, useRef, type RefObject } from "react";
import { useUserTodos, type UserTodoSourceJump } from "./use-user-todos";

export function useUserTodoSourceJump({
  sessionId,
  viewportRef,
  ready,
  cursor,
  loadingEarlier,
  loadEarlier,
  pauseFollow,
}: {
  sessionId?: string;
  viewportRef: RefObject<HTMLElement | null>;
  ready: boolean;
  cursor?: string | null;
  loadingEarlier?: boolean;
  loadEarlier?: () => void | Promise<void>;
  pauseFollow?: () => void;
}) {
  const todos = useUserTodos();
  const jump = todos?.sourceJump;
  const finish = todos?.finishSourceJump;
  const fetched = useRef<{ jump: UserTodoSourceJump; cursor: string } | undefined>(undefined);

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
    if (!cursor || !loadEarlier) {
      finish(jump);
      return;
    }
    if (loadingEarlier || (fetched.current?.jump === jump && fetched.current.cursor === cursor))
      return;
    fetched.current = { jump, cursor };
    void loadEarlier();
  });
}

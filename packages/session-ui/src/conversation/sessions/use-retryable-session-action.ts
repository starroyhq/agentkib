import type { SessionAction, SessionActionBody } from "@agentkib/web-client";
import { useMemo, useRef, useState } from "react";
import type { OutcomeDraftItems } from "../../session-control";

export type RetryableSessionActionFields = Omit<
  Partial<SessionActionBody>,
  "requestId" | "bootId" | "sessionId" | "expectedRevision"
>;

export type RetryableSessionAction = {
  sessionId: string;
  generation: number;
  action: SessionAction;
  fields: RetryableSessionActionFields;
  draftItems?: OutcomeDraftItems;
};

export function isDraftBoundControl(source?: string) {
  return source === "send" || source === "steer" || source === "queue-add";
}

/**
 * Tracks the exact refused (`not-dispatched`) non-send or follow-up session action and its
 * parameters so Slot B's Retry button retries only that operation without touching unrelated drafts.
 */
export function useRetryableSessionAction() {
  const [canRetry, setCanRetry] = useState(false);
  const pendingRef = useRef<RetryableSessionAction | undefined>(undefined);
  const actions = useMemo(
    () => ({
      sync(keep: boolean, entry: RetryableSessionAction) {
        pendingRef.current = keep ? entry : undefined;
        setCanRetry(keep);
      },
      clear() {
        pendingRef.current = undefined;
        setCanRetry(false);
      },
      async runCurrent<T>(
        sessionId: string,
        generation: number,
        run: (
          action: SessionAction,
          fields: RetryableSessionActionFields,
          draftItems?: OutcomeDraftItems,
        ) => Promise<T>,
      ) {
        const entry = pendingRef.current;
        if (!entry || entry.sessionId !== sessionId || entry.generation !== generation)
          return undefined;
        return run(entry.action, entry.fields, entry.draftItems);
      },
    }),
    [],
  );
  return [canRetry, actions] as const;
}

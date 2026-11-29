import type { SessionAction, SessionActionBody } from "@agentkib/web-client";
import { useMemo, useRef, useState } from "react";

export type RetryableSessionActionFields = Omit<
  Partial<SessionActionBody>,
  "requestId" | "bootId" | "sessionId" | "expectedRevision"
>;

export type RetryableSessionAction = {
  sessionId: string;
  generation: number;
  action: SessionAction;
  fields: RetryableSessionActionFields;
};

/**
 * Tracks the exact refused (`not-dispatched`) non-send or follow-up session action and its
 * parameters so Slot B's Retry button retries only that operation without touching unrelated drafts.
 */
export function useRetryableSessionAction() {
  const [canRetry, setCanRetry] = useState(false);
  const pendingRef = useRef<RetryableSessionAction | undefined>(undefined);
  const actions = useMemo(
    () => ({
      remember(entry: RetryableSessionAction) {
        pendingRef.current = entry;
        setCanRetry(true);
      },
      clear() {
        pendingRef.current = undefined;
        setCanRetry(false);
      },
      readCurrent(sessionId: string, generation: number) {
        const entry = pendingRef.current;
        if (!entry || entry.sessionId !== sessionId || entry.generation !== generation) {
          return undefined;
        }
        return entry;
      },
    }),
    [],
  );
  return [canRetry, actions] as const;
}

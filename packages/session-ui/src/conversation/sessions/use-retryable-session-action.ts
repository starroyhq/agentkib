import type { SessionAction, SessionActionBody } from "@agentkib/web-client";
import { useCallback, useMemo, useRef, useState } from "react";
import type { ComposerSendDraft } from "./outcome-drafts";
import type { PendingControl } from "./pending-controls";
import type { OutcomeDraftItems, ControlNotice, NotDispatchedReason } from "../../session-control";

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
  // Keep the original upload and resource snapshot functions with the exact wire fields.
  draft?: ComposerSendDraft;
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
        run: (entry: RetryableSessionAction) => Promise<T>,
      ) {
        const entry = pendingRef.current;
        if (!entry || entry.sessionId !== sessionId || entry.generation !== generation)
          return undefined;
        return run(entry);
      },
    }),
    [],
  );
  return [canRetry, actions] as const;
}

export function useControlNotice(retryAction: ReturnType<typeof useRetryableSessionAction>[1]) {
  const [connectionNotice, setConnectionNotice] = useState<{
    online: boolean;
    notice?: ControlNotice;
    reason?: NotDispatchedReason;
    source?: PendingControl["kind"];
    requestId?: string;
  }>({ online: false });
  const setNotice = useCallback(
    (
      notice?: ControlNotice,
      reason?: NotDispatchedReason,
      source?: PendingControl["kind"],
      requestId?: string,
    ) => {
      if (notice !== "notDispatched") retryAction.clear();
      setConnectionNotice((value) => ({
        ...value,
        notice,
        reason: notice === "notDispatched" ? reason : undefined,
        source: notice ? source : undefined,
        requestId: notice === "notDispatched" ? requestId : undefined,
      }));
    },
    [retryAction],
  );
  return { connectionNotice, setConnectionNotice, setNotice };
}

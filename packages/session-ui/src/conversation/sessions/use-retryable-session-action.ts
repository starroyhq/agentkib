import type { SessionAction, SessionActionBody } from "@agentkib/web-client";
import { useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  isArchivedQueueDiscard,
  queueActionSubscription,
  queueWriteAllowed,
} from "./queue-write-grant";
import { retryDraftItems, type OutcomeDraftItems } from "../../session-control";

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
const noSubscription = () => () => {};

export function useRetryableSessionAction() {
  const [pending, setPending] = useState<RetryableSessionAction>();
  const isCurrent = () =>
    !!pending && queueWriteAllowed(pending.action, pending.fields, pending.sessionId);
  const canRetry = useSyncExternalStore(
    (pending && queueActionSubscription(pending.fields)) ?? noSubscription,
    isCurrent,
    isCurrent,
  );
  const pendingRef = useRef<RetryableSessionAction | undefined>(undefined);
  const actions = useMemo(
    () => ({
      sync(keep: boolean, entry: RetryableSessionAction, draftItems?: OutcomeDraftItems) {
        pendingRef.current =
          keep && !isArchivedQueueDiscard(entry.action, entry.fields)
            ? { ...entry, draftItems: retryDraftItems(draftItems) }
            : undefined;
        setPending(pendingRef.current);
      },
      clear() {
        pendingRef.current = undefined;
        setPending(undefined);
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
        if (
          !entry ||
          entry.sessionId !== sessionId ||
          entry.generation !== generation ||
          !queueWriteAllowed(entry.action, entry.fields, sessionId)
        )
          return undefined;
        return run(entry.action, entry.fields, entry.draftItems);
      },
    }),
    [],
  );
  return [canRetry, actions] as const;
}

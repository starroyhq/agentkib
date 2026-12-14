import type {
  Access,
  SessionAction,
  SessionActionBody,
  SessionCapabilities,
} from "@agentkib/web-client";
import { useCallback, useMemo, useRef, useState, type RefObject } from "react";
import type { ComposerSendDraft, SendDraftContext } from "./outcome-drafts";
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
  // Capture the visit at submission. A later retry may already have a different editor.
  draft?: SendDraftContext;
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

export function createSessionActionRetry(
  context: {
    selection: RefObject<string>;
    generation: RefObject<number>;
    sendDraftVersion: RefObject<{ draft?: ComposerSendDraft } | undefined>;
    accessRef: RefObject<Access | undefined>;
    verifyCapabilities: () => Promise<SessionCapabilities | undefined>;
  },
  feedback: {
    retryAction: ReturnType<typeof useRetryableSessionAction>[1];
    canRetryNotDispatchedAction: boolean;
    setActionUnavailable: (value: { binding: string; reason: string }) => void;
    setNotice: ReturnType<typeof useControlNotice>["setNotice"];
  },
) {
  const { selection, generation, sendDraftVersion, accessRef, verifyCapabilities } = context;
  const { retryAction, canRetryNotDispatchedAction, setActionUnavailable, setNotice } = feedback;
  return {
    async recheckQueueRetry(
      entry: RetryableSessionAction,
      currentQueueScope: () => boolean,
      binding: string,
    ) {
      const ids = entry.fields.attachmentIds;
      if (!ids?.length || !sendDraftVersion.current?.draft?.canQueueAttachments) return true;
      const capabilities = await verifyCapabilities();
      if (!currentQueueScope()) return false;
      const device = accessRef.current?.device;
      const draft = sendDraftVersion.current?.draft;
      const queue = capabilities?.features["queue-add"];
      let reason: string;
      if (!queue?.available || !device?.advancedControl || !device.send)
        reason = "session-state-unavailable";
      else if (
        !device.attachments ||
        !capabilities?.features.attachments?.available ||
        !draft?.canRetryAttachments?.(ids)
      )
        reason = "attachment-unavailable";
      else if (!draft.canQueueAttachments?.(ids, queue.attachmentKinds))
        reason = "attachments-unsupported";
      else return true;
      retryAction.sync(true, entry);
      setActionUnavailable({ binding, reason });
      setNotice("notDispatched", undefined, entry.action);
      return false;
    },
    retryProjection(
      dispatch: (
        action: SessionAction,
        fields: RetryableSessionActionFields,
        draftItems: OutcomeDraftItems | undefined,
        modelDraftMode: undefined,
        entry: RetryableSessionAction,
      ) => Promise<unknown>,
    ) {
      return {
        canRetryNotDispatchedAction,
        retryNotDispatchedAction: () =>
          retryAction.runCurrent(selection.current, generation.current, async (entry) => {
            const { action, fields, draftItems } = entry;
            const ids = fields.attachmentIds;
            if (ids?.length && !sendDraftVersion.current?.draft?.canRetryAttachments?.(ids)) {
              retryAction.clear();
              setNotice("notDispatched", "attachment-unavailable", action);
              return;
            }
            return dispatch(action, fields, draftItems, undefined, entry);
          }),
      };
    },
  };
}

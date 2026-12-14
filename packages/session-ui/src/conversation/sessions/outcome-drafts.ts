import { useCallback, useRef, useState, type RefObject } from "react";
import type { ResolvedHistoryReference, SessionResource } from "@agentkib/web-client";
import type {
  OutcomeDraftItems,
  OutcomeDraftPayload,
  PendingSendPreview,
  useRefusedSends,
} from "../../session-control";
import type { QueueAttachmentKinds } from "../../session-composer-access";
import { newestPendingInputIds, type PendingControl } from "./pending-controls";

export type SendDraftContext = {
  attachmentNames: string[];
  attachmentFiles: File[];
  resources: SessionResource[];
  restore: () => boolean;
};
export type ComposerSendDraft = {
  hasContext: boolean;
  canRetryAttachments?: (ids: readonly string[]) => boolean;
  canQueueAttachments?: (ids: readonly string[], kinds: QueueAttachmentKinds) => boolean;
  snapshot: () => SendDraftContext;
  take: () => SendDraftContext;
  restore: (context: SendDraftContext) => boolean;
  focus: () => void;
};

export function useSendDraftRegistration() {
  const sendDraftVersion = useRef<{ draft?: ComposerSendDraft }>(undefined);
  const registerSendDraft = useCallback((draft?: ComposerSendDraft) => {
    const version = { draft };
    sendDraftVersion.current = version;
    return () => {
      if (sendDraftVersion.current === version) sendDraftVersion.current = undefined;
    };
  }, []);
  return { sendDraftVersion, registerSendDraft };
}

export interface OutcomeDraftRecord extends OutcomeDraftPayload {
  scope: string;
  text: string;
  preview?: PendingSendPreview;
}

export interface DetachedOutcomeDraft extends Pick<OutcomeDraftPayload, "attachmentIds"> {
  sessionId: string;
  requestId: string;
}

export function createOutcomeDraftRecord(
  scope: string,
  text: string,
  payload?: Partial<OutcomeDraftPayload>,
): OutcomeDraftRecord {
  return {
    scope,
    text,
    attachmentIds: payload?.attachmentIds ?? [],
    resourceSelections: payload?.resourceSelections ?? [],
    historyReferences: payload?.historyReferences ?? [],
    ...(payload?.onRefused && { onRefused: payload.onRefused }),
  };
}

function outcomeDraftFromActionFields(
  scope: string,
  text: string,
  fields: Record<string, unknown>,
  items?: OutcomeDraftItems,
): OutcomeDraftRecord {
  return createOutcomeDraftRecord(scope, text, {
    ...items,
    attachmentIds: Array.isArray(fields.attachmentIds)
      ? fields.attachmentIds.filter((value): value is string => typeof value === "string")
      : [],
  });
}

export function removeSettledHistoryReferences(
  current: readonly ResolvedHistoryReference[],
  submitted: readonly ResolvedHistoryReference[] | undefined,
): ResolvedHistoryReference[] | undefined {
  if (!submitted?.length || !current.length) return undefined;
  const instances = new Set(submitted);
  const remaining = current.filter((item) => !instances.has(item));
  return remaining.length === current.length ? undefined : remaining;
}

export function useOutcomeDrafts(
  { selected, messageValue }: { selected: string; messageValue: RefObject<string> },
  historyReferencesValue: RefObject<ResolvedHistoryReference[]>,
  setMessage: (value: string) => void,
  setHistoryReferences: (references: ResolvedHistoryReference[]) => void,
  settleResources: (submitted: readonly symbol[] | undefined) => void,
) {
  const [detached, setDetached] = useState(() => new Map<string, DetachedOutcomeDraft>());
  const drafts = useRef(new Map<string, OutcomeDraftRecord>());
  const latestInput = useRef(new Map<string, string>());

  const recordDetached = useCallback(
    (sessionId: string, requestId: string, attachmentIds: readonly string[] | undefined) => {
      if (!attachmentIds?.length) return;
      setDetached((current) => {
        const previous = current.get(sessionId);
        return new Map(current).set(sessionId, {
          sessionId,
          requestId,
          attachmentIds: [...new Set([...(previous?.attachmentIds ?? []), ...attachmentIds])],
        });
      });
    },
    [],
  );
  const consumeDetachedOutcomeDraft = useCallback((draft: DetachedOutcomeDraft) => {
    setDetached((current) => {
      if (current.get(draft.sessionId) !== draft) return current;
      const next = new Map(current);
      next.delete(draft.sessionId);
      return next;
    });
  }, []);

  const settleDraft = useCallback(
    (sessionId: string, requestId: string, draft: OutcomeDraftRecord) => {
      if (messageValue.current === draft.text) setMessage("");
      const remaining = removeSettledHistoryReferences(
        historyReferencesValue.current,
        draft.historyReferences,
      );
      if (remaining) setHistoryReferences(remaining);
      settleResources(draft.resourceSelections);
      recordDetached(sessionId, requestId, draft.attachmentIds);
    },
    [
      messageValue,
      historyReferencesValue,
      setMessage,
      setHistoryReferences,
      settleResources,
      recordDetached,
    ],
  );

  const detach = useCallback(
    (sessionId: string, requestId: string, acceptedAttachments?: readonly string[]) => {
      // A reply from another visit can clean up its own attachments only.
      if (acceptedAttachments) return recordDetached(sessionId, requestId, acceptedAttachments);
      const draft = drafts.current.get(requestId);
      if (draft) settleDraft(sessionId, requestId, draft);
      else setMessage("");
    },
    [recordDetached, settleDraft, setMessage],
  );

  const keep = useCallback(
    (
      sessionId: string,
      requestId: string,
      scope: string,
      text?: string,
      payload?: Partial<OutcomeDraftPayload>,
      preview?: PendingSendPreview,
    ) => {
      latestInput.current.set(sessionId, requestId);
      if (text !== undefined || payload)
        drafts.current.set(requestId, {
          ...createOutcomeDraftRecord(scope, text ?? "", payload),
          preview,
        });
    },
    [],
  );

  const keepAction = useCallback(
    (
      sessionId: string,
      requestId: string,
      scope: string,
      fields: Record<string, unknown>,
      items: OutcomeDraftItems | undefined,
      recovery: {
        draft?: SendDraftContext;
        message: string;
        keep: ReturnType<typeof useRefusedSends>["keep"];
        afterEventId?: string;
      },
    ) => {
      if (typeof fields.text !== "string") return;
      // An append can be retried with a new request ID. Both attempts belong to the
      // same click, even if a capability read or a navigation intervened.
      const text = recovery.message.trim() === fields.text ? recovery.message : fields.text;
      const draft = outcomeDraftFromActionFields(scope, text, fields, items);
      const preview = { text, requestId, afterEventId: recovery.afterEventId };
      draft.onRefused = () =>
        recovery.keep(sessionId, preview, [...draft.historyReferences], recovery.draft);
      latestInput.current.set(sessionId, requestId);
      drafts.current.set(requestId, draft);
    },
    [],
  );

  const prune = useCallback(
    (
      pendingScopeKey: string | undefined,
      pending: readonly PendingControl[],
      inFlightReads: ReadonlySet<string>,
    ) => {
      const active = new Set(pending.map((entry) => entry.requestId));
      const inputSessions = newestPendingInputIds(pending);
      for (const sessionId of latestInput.current.keys()) {
        if (!inputSessions.has(sessionId)) latestInput.current.delete(sessionId);
      }
      for (const [requestId, draft] of drafts.current) {
        if (
          draft.scope !== pendingScopeKey ||
          (!active.has(requestId) && !inFlightReads.has(requestId))
        ) {
          drafts.current.delete(requestId);
        }
      }
    },
    [],
  );

  const reset = useCallback(() => {
    latestInput.current.clear();
    setDetached(new Map());
  }, []);

  return {
    projection: { detachedOutcomeDraft: detached.get(selected), consumeDetachedOutcomeDraft },
    drafts,
    latestInput,
    detach,
    settleDraft,
    keep,
    keepAction,
    prune,
    reset,
  };
}

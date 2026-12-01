import { useCallback, useRef, useState, type RefObject } from "react";
import type { ResolvedHistoryReference } from "@agentkib/web-client";
import type {
  OutcomeDraftItems,
  OutcomeDraftPayload,
  PendingSendPreview,
} from "../../session-control";
import { newestPendingInputIds, type PendingControl } from "./pending-controls";

export interface OutcomeDraftRecord extends OutcomeDraftPayload {
  scope: string;
  text: string;
  preview?: PendingSendPreview;
}

function pendingInputPreviews(
  entries: readonly PendingControl[],
  scope: string | undefined,
  drafts: ReadonlyMap<string, OutcomeDraftRecord>,
): PendingSendPreview[] | undefined {
  if (!scope) return;
  // Storage retains submission order. Only the originating client's memory has preview data.
  const previews = entries.flatMap(({ requestId }) => {
    const draft = drafts.get(requestId);
    return draft?.scope === scope && draft.preview ? [draft.preview] : [];
  });
  return previews.length ? previews : undefined;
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
  messageValue: RefObject<string>,
  historyReferencesValue: RefObject<ResolvedHistoryReference[]>,
  setMessage: (value: string) => void,
  setHistoryReferences: (references: ResolvedHistoryReference[]) => void,
  settleResources: (submitted: readonly symbol[] | undefined) => void,
) {
  const [detachedOutcomeDraft, setDetachedOutcomeDraft] = useState<DetachedOutcomeDraft>();
  const drafts = useRef(new Map<string, OutcomeDraftRecord>());
  const latestInput = useRef(new Map<string, string>());

  const detach = useCallback(
    (sessionId: string, requestId: string) => {
      const draft = drafts.current.get(requestId);
      if (!draft || !draft.text || messageValue.current === draft.text) setMessage("");
      const remaining = removeSettledHistoryReferences(
        historyReferencesValue.current,
        draft?.historyReferences,
      );
      if (remaining) setHistoryReferences(remaining);
      settleResources(draft?.resourceSelections);
      setDetachedOutcomeDraft({
        sessionId,
        requestId,
        attachmentIds: draft?.attachmentIds ?? [],
      });
    },
    [messageValue, historyReferencesValue, setMessage, setHistoryReferences, settleResources],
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
      items?: OutcomeDraftItems,
    ) => {
      if (typeof fields.text !== "string") return;
      latestInput.current.set(sessionId, requestId);
      drafts.current.set(
        requestId,
        outcomeDraftFromActionFields(scope, messageValue.current || fields.text, fields, items),
      );
    },
    [messageValue],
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
    setDetachedOutcomeDraft(undefined);
  }, []);

  return {
    detachedOutcomeDraft,
    drafts,
    latestInput,
    previews: (entries: readonly PendingControl[], scope: string | undefined) =>
      pendingInputPreviews(entries, scope, drafts.current),
    detach,
    keep,
    keepAction,
    prune,
    reset,
  };
}

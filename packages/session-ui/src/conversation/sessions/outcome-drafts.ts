import { useCallback, useRef, useState, type RefObject } from "react";
import type { HistoryReference, ResolvedHistoryReference } from "@agentkib/web-client";
import type { OutcomeDraftPayload } from "../../session-control";
import { historyReferenceKey } from "../history/history-reference-model";
import { newestPendingInputIds, type PendingControl } from "./pending-controls";

export interface OutcomeDraftRecord extends OutcomeDraftPayload {
  scope: string;
  text: string;
}

export interface DetachedOutcomeDraft extends Partial<OutcomeDraftPayload> {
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
    resourceIds: payload?.resourceIds ?? [],
    historyReferenceKeys: payload?.historyReferenceKeys ?? [],
  };
}

export function outcomeDraftFromActionFields(
  scope: string,
  text: string,
  fields: Record<string, unknown>,
): OutcomeDraftRecord {
  return {
    scope,
    text,
    attachmentIds: Array.isArray(fields.attachmentIds)
      ? fields.attachmentIds.filter((value): value is string => typeof value === "string")
      : [],
    resourceIds: Array.isArray(fields.resourceIds)
      ? fields.resourceIds.filter((value): value is string => typeof value === "string")
      : [],
    historyReferenceKeys: Array.isArray(fields.historyReferences)
      ? fields.historyReferences.map((reference) =>
          historyReferenceKey(reference as HistoryReference),
        )
      : [],
  };
}

export function removeSettledHistoryReferences(
  current: readonly ResolvedHistoryReference[],
  settledKeys: readonly string[] | undefined,
): ResolvedHistoryReference[] | undefined {
  if (!settledKeys?.length || !current.length) return undefined;
  const keys = new Set(settledKeys);
  const remaining = current.filter((item) => !keys.has(historyReferenceKey(item.reference)));
  return remaining.length === current.length ? undefined : remaining;
}

export function useOutcomeDrafts(
  messageValue: RefObject<string>,
  historyReferencesValue: RefObject<ResolvedHistoryReference[]>,
  setMessage: (value: string) => void,
  setHistoryReferences: (references: ResolvedHistoryReference[]) => void,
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
        draft?.historyReferenceKeys,
      );
      if (remaining) setHistoryReferences(remaining);
      setDetachedOutcomeDraft({
        sessionId,
        requestId,
        attachmentIds: draft?.attachmentIds ?? [],
        resourceIds: draft?.resourceIds ?? [],
        historyReferenceKeys: draft?.historyReferenceKeys ?? [],
      });
    },
    [messageValue, historyReferencesValue, setMessage, setHistoryReferences],
  );

  const keep = useCallback(
    (
      sessionId: string,
      requestId: string,
      scope: string,
      text?: string,
      payload?: Partial<OutcomeDraftPayload>,
    ) => {
      latestInput.current.set(sessionId, requestId);
      if (text !== undefined || payload)
        drafts.current.set(requestId, createOutcomeDraftRecord(scope, text ?? "", payload));
    },
    [],
  );

  const keepAction = useCallback(
    (sessionId: string, requestId: string, scope: string, fields: Record<string, unknown>) => {
      if (typeof fields.text !== "string") return;
      latestInput.current.set(sessionId, requestId);
      drafts.current.set(
        requestId,
        outcomeDraftFromActionFields(scope, messageValue.current || fields.text, fields),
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
    detach,
    keep,
    keepAction,
    prune,
    reset,
  };
}

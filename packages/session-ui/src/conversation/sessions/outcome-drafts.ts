import type { HistoryReference, ResolvedHistoryReference } from "@agentkib/web-client";
import type { OutcomeDraftPayload } from "../../session-control";
import { historyReferenceKey } from "../history/history-reference-model";

export interface OutcomeDraftRecord extends OutcomeDraftPayload {
  scope: string;
  text: string;
}

export interface SettledOutcomeDraft extends Partial<OutcomeDraftPayload> {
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

export function toSettledOutcomeDraft(
  sessionId: string,
  requestId: string,
  draft: OutcomeDraftRecord,
): SettledOutcomeDraft {
  return {
    sessionId,
    requestId,
    attachmentIds: draft.attachmentIds,
    resourceIds: draft.resourceIds,
    historyReferenceKeys: draft.historyReferenceKeys,
  };
}

export function pruneOutcomeDrafts(
  drafts: Map<string, OutcomeDraftRecord>,
  pendingScopeKey: string | undefined,
  pending: readonly { requestId: string }[],
  inFlightReads: ReadonlySet<string>,
): void {
  const active = new Set(pending.map((entry) => entry.requestId));
  for (const [requestId, draft] of drafts) {
    if (
      draft.scope !== pendingScopeKey ||
      (!active.has(requestId) && !inFlightReads.has(requestId))
    ) {
      drafts.delete(requestId);
    }
  }
}

export function applySettledOutcomeDraft(
  status: string,
  sessionId: string | undefined,
  requestId: string,
  draft: OutcomeDraftRecord | undefined,
  currentMessage: string,
  currentReferences: readonly ResolvedHistoryReference[],
  setSettledOutcomeDraft: (settled: SettledOutcomeDraft) => void,
  setMessage: (value: string) => void,
  setHistoryReferences: (references: ResolvedHistoryReference[]) => void,
): void {
  if (!draft) return;
  if (status === "accepted" && sessionId) {
    setSettledOutcomeDraft(toSettledOutcomeDraft(sessionId, requestId, draft));
    if (draft.text && currentMessage === draft.text) setMessage("");
    const remaining = removeSettledHistoryReferences(currentReferences, draft.historyReferenceKeys);
    if (remaining) setHistoryReferences(remaining);
  } else if (status === "not-dispatched" && draft.text && !currentMessage) {
    setMessage(draft.text);
  }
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

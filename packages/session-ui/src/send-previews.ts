import { useEffect, useMemo, useState } from "react";
import { publishSessionInvalidation } from "@agentkib/conversation-state";
import {
  REMOTE_CONTROL_OUTCOMES,
  type ControlReceipt,
  type ConversationEvent,
  type WebClient,
} from "@agentkib/web-client";
import { correlateSendPreviews } from "./send-preview-correlation";
import type { SessionControlPending } from "./session-control";

export interface PendingSend {
  text: string;
  requestId?: string;
  /** Retains the mounted message bubble when an unexecuted request gets a new ID. */
  presentationId?: string;
  afterEventId?: string;
  /** Earlier sends at the same boundary, newest first. */
  precedingRequestIds?: readonly string[];
  sending?: boolean;
  recover?: () => void;
  attachmentNames?: readonly string[];
  attachmentFiles?: readonly File[];
}
export type PendingSendPreview = PendingSend & {
  requestId: string;
  nativeMessageId?: string;
  /** An unresolved transport reply with no guaranteed native ID. */
  untilReceipt?: boolean;
};

export type SendAcknowledgement = NonNullable<
  Extract<ControlReceipt, { found: true; sessionId: string }>["ack"]
>;

export function isHostQueuedSend(value: SendAcknowledgement | null | undefined): boolean {
  return (
    value?.accepted === true &&
    value.completed === false &&
    value.status === "queued" &&
    value.queuedSubmission?.status === "pending" &&
    !!value.queuedSubmission.id &&
    !!value.queuedSubmission.clientUserMessageId
  );
}

type SendPreviewEntry = {
  scope: string;
  sessionId: string;
  preview: PendingSendPreview;
  verified?: boolean;
};

/** A dispatch receipt is independent of the native transcript reaching the renderer. */
export function useSendPreviews(
  sessionId: string,
  scope: string | undefined,
  events: readonly ConversationEvent[] = [],
) {
  const [entries, setEntries] = useState<SendPreviewEntry[]>([]);
  const [pendingSend, setPendingSend] = useState<PendingSend & { sessionId: string }>();
  const read = (scope: string | undefined, sessionId: string) =>
    scope
      ? entries
          .filter((entry) => entry.scope === scope && entry.sessionId === sessionId)
          .map((entry) => entry.preview)
      : [];
  const previews = useMemo(() => read(scope, sessionId), [entries, scope, sessionId]);
  const correlation = useMemo(() => correlateSendPreviews(previews, events), [previews, events]);
  useEffect(() => {
    if (!correlation.nativeIds.size) return;
    setEntries((current) => {
      const changes = current.some(
        (entry) =>
          entry.scope === scope &&
          entry.sessionId === sessionId &&
          !entry.verified &&
          correlation.nativeIds.has(entry.preview.requestId),
      );
      if (!changes) return current;
      const marked = current.map((entry) =>
        entry.scope === scope &&
        entry.sessionId === sessionId &&
        correlation.nativeIds.has(entry.preview.requestId)
          ? { ...entry, verified: true, preview: { ...entry.preview, attachmentFiles: undefined } }
          : entry,
      );
      const keep = new Set(
        marked
          .filter((entry) => !entry.verified)
          .flatMap((entry) => entry.preview.precedingRequestIds ?? []),
      );
      // Retain a short tail across reconnects, plus metadata that still anchors another send.
      const discard = new Set(
        marked
          .filter((entry) => entry.verified && !keep.has(entry.preview.requestId))
          .slice(0, -24),
      );
      return marked.filter((entry) => !discard.has(entry));
    });
  }, [scope, sessionId, correlation]);
  const put = (scope: string, sessionId: string, preview: PendingSendPreview) =>
    setEntries((current) => {
      const index = current.findIndex(
        (item) =>
          item.scope === scope &&
          item.sessionId === sessionId &&
          item.preview.requestId === preview.requestId,
      );
      if (index < 0) return [...current, { scope, sessionId, preview }];
      return current.map((item, at) =>
        at === index
          ? {
              ...item,
              preview: {
                ...item.preview,
                ...preview,
                ...(item.verified && { attachmentFiles: undefined }),
              },
            }
          : item,
      );
    });
  const replaceRequest = (scope: string, id: string, previous: string, next: PendingSendPreview) =>
    setEntries((current) =>
      current.map((entry) =>
        entry.scope === scope && entry.sessionId === id && entry.preview.requestId === previous
          ? { ...entry, preview: next }
          : entry,
      ),
    );
  const acknowledge = (
    scope: string,
    sessionId: string,
    requestId: string,
    nativeMessageId: string | null,
  ) =>
    setEntries((current) => {
      const entry = current.find(
        (item) =>
          item.scope === scope &&
          item.sessionId === sessionId &&
          item.preview.requestId === requestId,
      );
      if (!entry) return current;
      return nativeMessageId === null
        ? current.filter((item) => item !== entry)
        : current.map((item) =>
            item !== entry
              ? item
              : { ...item, preview: { ...item.preview, nativeMessageId, sending: false } },
          );
    });
  const drop = (
    requestId: string,
    scope: string | undefined,
    sessionId: string,
    transientOnly = false,
  ) =>
    setEntries((current) =>
      current.filter(
        (item) =>
          item.scope !== scope ||
          item.sessionId !== sessionId ||
          item.preview.requestId !== requestId ||
          (transientOnly && !item.preview.untilReceipt),
      ),
    );
  const settleReceipt = (
    scope: string,
    entry: SessionControlPending,
    result: Extract<ControlReceipt, { found: true }>,
    client?: WebClient,
  ) => {
    if (!entry.sessionId || entry.kind !== "send") return;
    if (result.status === REMOTE_CONTROL_OUTCOMES.notDispatched)
      drop(entry.requestId, scope, entry.sessionId);
    else if (result.status === "accepted" && isHostQueuedSend(result.ack)) {
      drop(entry.requestId, scope, entry.sessionId);
      setPendingSend((pending) =>
        pending?.sessionId === entry.sessionId && pending?.requestId === entry.requestId
          ? undefined
          : pending,
      );
      if (client) publishSessionInvalidation(client, entry.sessionId, ["queue"]);
    } else if (result.ack?.nativeMessageId !== undefined)
      acknowledge(scope, entry.sessionId, entry.requestId, result.ack.nativeMessageId);
    else if (result.status === "accepted") drop(entry.requestId, scope, entry.sessionId, true);
  };
  const visible = entries.flatMap((entry) =>
    entry.scope === scope && entry.sessionId === sessionId && !entry.verified
      ? [entry.preview]
      : [],
  );
  const settledPending = entries.some(
    (entry) =>
      entry.scope === scope &&
      entry.sessionId === sessionId &&
      entry.verified &&
      entry.preview.requestId === pendingSend?.requestId,
  );
  return {
    put,
    replaceRequest,
    drop,
    read,
    acknowledge,
    settleReceipt,
    pendingSend: settledPending ? undefined : pendingSend,
    setPendingSend,
    projection: {
      pendingMessagePreviews: visible.length ? visible : undefined,
      sendPreviewCorrelation: correlation,
    },
  };
}

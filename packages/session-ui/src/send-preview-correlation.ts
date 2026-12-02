import type { ConversationEvent } from "@agentkib/web-client";
import type { PendingSendPreview } from "./session-control";

export type SendPreviewCorrelation = {
  nativeIds: ReadonlyMap<string, string>;
  requestIds: ReadonlyMap<string, string>;
  supersededTransientIds: ReadonlySet<string>;
};

export function correlateSendPreviews(
  previews: readonly PendingSendPreview[],
  events: readonly ConversationEvent[],
): SendPreviewCorrelation {
  const requests = new Set(
    previews.flatMap((preview) => [preview.requestId, ...(preview.precedingRequestIds ?? [])]),
  );
  if (!requests.size)
    return { nativeIds: new Map(), requestIds: new Map(), supersededTransientIds: new Set() };
  const byReceipt = new Map<string, string | null>();
  for (const { requestId, nativeMessageId } of previews) {
    if (!nativeMessageId) continue;
    byReceipt.set(nativeMessageId, byReceipt.has(nativeMessageId) ? null : requestId);
  }
  const nativeIds = new Map<string, string>();
  const requestIds = new Map<string, string>();
  const users = events.filter((event) => event.kind === "user-message");
  // Explicit input provenance wins over an alias or an ID coincidence.
  const evidence = (event: ConversationEvent) =>
    event.clientUserMessageId ?? byReceipt.get(event.id) ?? event.id;
  const match = (event: ConversationEvent, requestId: string) => {
    if (
      !event.ephemeral &&
      requests.has(requestId) &&
      !requestIds.has(event.id) &&
      !nativeIds.has(requestId)
    ) {
      nativeIds.set(requestId, event.id);
      requestIds.set(event.id, requestId);
    }
  };
  for (const event of users) {
    if (event.clientUserMessageId) match(event, event.clientUserMessageId);
  }
  for (const event of users) {
    if (!event.clientUserMessageId) match(event, evidence(event));
  }
  return {
    nativeIds,
    requestIds,
    supersededTransientIds: new Set(
      users.filter((event) => event.ephemeral && requests.has(evidence(event))).map(({ id }) => id),
    ),
  };
}

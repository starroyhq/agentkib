import type { SessionCapabilities, WebClient } from "@agentkib/web-client";

let order = 0;
const requestStarts = new WeakMap<SessionCapabilities, number>();

/** Queue refusals and the start of capability reads use the same local ordering. */
export function nextQueueObservationOrder() {
  return ++order;
}

export function recordCapabilityRead(value: SessionCapabilities, start: number) {
  requestStarts.set(value, start);
}

export function capabilityReadStart(value?: SessionCapabilities) {
  return value ? requestStarts.get(value) : undefined;
}

// Capability and action responses revoke evidence synchronously, before a
// retained renderer can offer another operation against the previous list.
type RevocationListener = (sessionId: string) => void;
const revocations = new WeakMap<WebClient, Set<RevocationListener>>();

export function revokeQueueReadEvidence(client: WebClient, sessionId: string) {
  for (const listener of revocations.get(client) ?? []) listener(sessionId);
}

export function subscribeQueueReadRevocation(client: WebClient, listener: RevocationListener) {
  const listeners = revocations.get(client) ?? new Set<RevocationListener>();
  revocations.set(client, listeners);
  listeners.add(listener);
  return () => listeners.delete(listener);
}

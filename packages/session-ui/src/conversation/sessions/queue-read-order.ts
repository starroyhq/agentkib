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
const authorityRevocations = new WeakMap<WebClient, Set<RevocationListener>>();

export function revokeQueueReadEvidence(client: WebClient, sessionId: string) {
  for (const listener of revocations.get(client) ?? []) listener(sessionId);
}

export function subscribeQueueReadRevocation(client: WebClient, listener: RevocationListener) {
  const listeners = revocations.get(client) ?? new Set<RevocationListener>();
  revocations.set(client, listeners);
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Synchronous read-authority revocation channel (401/403, binding refusal, or 409 sessionReleased).
 * Distinct from write-grant-only invalidation so archived drafts clear immediately before any
 * follow-up refresh while non-archived handback rows retain their existing read-only behavior.
 */
export function revokeQueueReadAuthority(client: WebClient, sessionId: string) {
  for (const listener of authorityRevocations.get(client) ?? []) listener(sessionId);
}

export function subscribeQueueReadAuthorityRevocation(
  client: WebClient,
  listener: RevocationListener,
) {
  const listeners = authorityRevocations.get(client) ?? new Set<RevocationListener>();
  authorityRevocations.set(client, listeners);
  listeners.add(listener);
  return () => listeners.delete(listener);
}

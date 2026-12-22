import type { SessionCapabilities } from "@agentkib/web-client";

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

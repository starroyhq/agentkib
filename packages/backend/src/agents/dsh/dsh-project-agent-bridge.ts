import type { ServerResponse } from "node:http";
import { REMOTE_ERROR_CODES, type DshBridgeLead } from "@agentkib/runtime-protocol";
import { workerRefusal } from "../../orchestration-tool-results";
import { sampleEffectClock } from "../../managed/effect-permission";
import {
  withLeadCallerWaitForResponse,
  type LeadCallerSource,
  type LeadCallerWait,
} from "../../orchestration/caller-wait";

/** The tools offered to a Project Agent's own DSH process. */
export interface DshProjectAgentBridge {
  sessions(): string[];
  registered?(sessionId: string): boolean;
  tools(sessionId: string): DshBridgeLead["tools"] | null;
  call(
    sessionId: string,
    name: string,
    input: Record<string, unknown>,
    callerWait?: LeadCallerWait,
  ): Promise<{ text: string; isError?: boolean }>;
}

export function dshHeartbeat() {
  const { wall, monotonic } = sampleEffectClock();
  return { lastSeen: wall, lastSeenMonotonic: monotonic };
}

const LEAD_SOURCE_TTL_MS = 35_000;

type Heartbeat = ReturnType<typeof dshHeartbeat>;

function dshSourceFresh(runtime: Heartbeat, clock = sampleEffectClock()) {
  const elapsed = clock.wall - runtime.lastSeen;
  const awake = clock.monotonic - runtime.lastSeenMonotonic;
  return elapsed >= 0 && elapsed <= LEAD_SOURCE_TTL_MS && awake >= 0 && awake <= LEAD_SOURCE_TTL_MS;
}

/** Only live calls need a witness for interruptions between samples at the effect site. */
export class DshLeadSourceContinuity {
  readonly #active = new Set<(clock: ReturnType<typeof sampleEffectClock>) => void>();

  changed() {
    if (!this.#active.size) return;
    const clock = sampleEffectClock();
    for (const observe of this.#active) observe(clock);
  }

  renew(runtime: Heartbeat) {
    // End expired leases before publishing a new heartbeat. A returning competitor can
    // also end the sole controller's lease when it becomes visible again.
    this.changed();
    Object.assign(runtime, dshHeartbeat());
    this.changed();
  }

  async use<T>(
    runtime: Heartbeat,
    owns: () => boolean,
    prepare: () => boolean,
    action: (source: LeadCallerSource) => Promise<T>,
  ): Promise<T> {
    let continuous = true;
    const observe = (clock: ReturnType<typeof sampleEffectClock>) => {
      if (continuous && (!dshSourceFresh(runtime, clock) || !owns())) continuous = false;
    };
    this.#active.add(observe);
    try {
      return await action({
        prepare: () => continuous && prepare(),
        current: (clock) => continuous && dshSourceFresh(runtime, clock),
      });
    } finally {
      this.#active.delete(observe);
    }
  }
}

export function callDshProjectAgent(
  lead: DshProjectAgentBridge,
  id: string,
  { name, input }: { name: string; input: Record<string, unknown> },
  response: ServerResponse,
  source: LeadCallerSource,
) {
  return withLeadCallerWaitForResponse(
    response,
    async (callerWait) =>
      name === "worker_notice" && !lead.tools(id)?.some((tool) => tool.name === name)
        ? workerRefusal(REMOTE_ERROR_CODES.toolNotOffered)
        : lead.call(id, name, input, callerWait),
    source,
  );
}

import type { ServerResponse } from "node:http";
import { REMOTE_ERROR_CODES, type DshBridgeLead } from "@agentkib/runtime-protocol";
import { workerRefusal } from "../../orchestration-tool-results";
import { EffectEpoch, sampleEffectClock, type EffectClock } from "../../managed/effect-permission";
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

export function dshHeartbeat({ wall, monotonic } = sampleEffectClock()) {
  return { lastSeen: wall, lastSeenMonotonic: monotonic };
}

const LEAD_SOURCE_TTL_MS = 35_000;
type Heartbeat = ReturnType<typeof dshHeartbeat>;

function dshSourceFresh(runtime: Heartbeat, clock: EffectClock) {
  const elapsed = clock.wall - runtime.lastSeen;
  const awake = clock.monotonic - runtime.lastSeenMonotonic;
  return elapsed >= 0 && elapsed <= LEAD_SOURCE_TTL_MS && awake >= 0 && awake <= LEAD_SOURCE_TTL_MS;
}

export class DshLeadSourceContinuity {
  readonly #epochs = new WeakMap<Heartbeat, EffectEpoch>();

  observe(runtime: Heartbeat, clock: EffectClock) {
    if (!dshSourceFresh(runtime, clock)) this.end(runtime);
  }

  end(runtime: Heartbeat) {
    this.#epochs.get(runtime)?.invalidate();
  }

  renew(runtime: Heartbeat, clock = sampleEffectClock()) {
    this.observe(runtime, clock);
    Object.assign(runtime, dshHeartbeat(clock));
  }

  source(runtime: Heartbeat, owns: () => boolean, prepare: () => boolean): LeadCallerSource {
    let epoch = this.#epochs.get(runtime);
    if (!epoch) this.#epochs.set(runtime, (epoch = new EffectEpoch()));
    const current = epoch.capture();
    return {
      prepare: () => current() && owns() && prepare(),
      current: (clock = sampleEffectClock()) => {
        this.observe(runtime, clock);
        return current() && owns();
      },
    };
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

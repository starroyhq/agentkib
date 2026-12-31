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

export function dshSourceFresh(
  runtime: ReturnType<typeof dshHeartbeat>,
  timeout: number,
  clock = sampleEffectClock(),
) {
  const elapsed = clock.wall - runtime.lastSeen;
  const awake = clock.monotonic - runtime.lastSeenMonotonic;
  return elapsed >= 0 && elapsed <= timeout && awake >= 0 && awake <= timeout;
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

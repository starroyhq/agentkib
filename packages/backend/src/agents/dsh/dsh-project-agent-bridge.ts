import type { ServerResponse } from "node:http";
import { REMOTE_ERROR_CODES, type DshBridgeLead } from "@agentkib/runtime-protocol";
import { workerRefusal } from "../../orchestration-tool-results";
import {
  withLeadCallerWaitForResponse,
  type LeadCallerWait,
} from "../../orchestration/caller-wait";

/** The tools offered to a Project Agent's own DSH process. */
export interface DshProjectAgentBridge {
  sessions(): string[];
  tools(sessionId: string): DshBridgeLead["tools"] | null;
  call(
    sessionId: string,
    name: string,
    input: Record<string, unknown>,
    callerWait?: LeadCallerWait,
  ): Promise<{ text: string; isError?: boolean }>;
}

export function callDshProjectAgent(
  lead: DshProjectAgentBridge,
  id: string,
  { name, input }: { name: string; input: Record<string, unknown> },
  response: ServerResponse,
) {
  return withLeadCallerWaitForResponse(response, async (callerWait) =>
    name === "worker_notice" && !lead.tools(id)?.some((tool) => tool.name === name)
      ? workerRefusal(REMOTE_ERROR_CODES.toolNotOffered)
      : lead.call(id, name, input, callerWait),
  );
}

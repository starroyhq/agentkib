import { codexItemTool } from "../../conversation-tools";
import {
  parseWorkerDispatchOutput,
  workerDispatchRequestIdFromOutput,
} from "../../orchestration/worker-dispatch-proof";
import { isObject } from "../../orchestration-worker-state";
import type { TranscriptToolOutput } from "../../session-event-parser";

const server = "agentkib_workers";
const tool = "worker_send";
const namespace = `mcp__${server}`;

export const codexWorkerDispatchOutput: TranscriptToolOutput = {
  readOutput(output) {
    // Rollouts represent MCP text as one input_text item or a string.
    if (Array.isArray(output)) {
      if (output.length !== 1 || !isObject(output[0]) || output[0].type !== "input_text") return;
      output = output[0].text;
    }
    const receipt = parseWorkerDispatchOutput(output);
    const requestId = workerDispatchRequestIdFromOutput(receipt);
    const operation = receipt?.operation;
    // Preflight refusals can echo a previous request ID without dispatching an operation.
    if (!requestId || (operation !== "send" && operation !== "steer" && operation !== "queue-add"))
      return;
    return JSON.stringify({ requestId, operation });
  },
  detail(name, scope, output) {
    const namespaced = name === tool && (scope === namespace || scope === server);
    const qualified = name === `${namespace}__${tool}` && scope == null;
    if (!namespaced && !qualified) return;
    return (
      codexItemTool({
        type: "mcpToolCall",
        server,
        tool,
        status: "completed",
        result: { content: [{ type: "text", text: output }] },
      }) ?? undefined
    );
  },
};

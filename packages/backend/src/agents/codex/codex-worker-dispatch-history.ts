import { codexItemTool } from "../../conversation-tools";
import { workerDispatchRequestIdFromOutput } from "../../orchestration/worker-dispatch-proof";
import { isObject } from "../../orchestration-worker-state";

const server = "agentkib_workers";
const tool = "worker_send";
const namespace = `mcp__${server}`;

/** Rollouts represent MCP text as one input_text item or a string. */
export function codexWorkerDispatchOutput(output: unknown): string | undefined {
  if (Array.isArray(output)) {
    if (output.length !== 1 || !isObject(output[0]) || output[0].type !== "input_text") return;
    output = output[0].text;
  }
  if (typeof output === "string") return workerDispatchRequestIdFromOutput(output);
}

export function codexWorkerDispatchTool(name: string, scope: unknown, requestId: string) {
  const namespaced = name === tool && (scope === namespace || scope === server);
  const qualified = name === `${namespace}__${tool}` && scope == null;
  if (!namespaced && !qualified) return;
  // Keep just the ID in the standard MCP output block. The dispatch ledger supplies the card.
  return (
    codexItemTool({
      type: "mcpToolCall",
      server,
      tool,
      status: "completed",
      result: { content: [{ type: "text", text: JSON.stringify({ requestId }) }] },
    }) ?? undefined
  );
}

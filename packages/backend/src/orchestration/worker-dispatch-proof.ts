import { z } from "zod";
import { isObject } from "../orchestration-worker-state";

const mcpServers = new Set(["agentkib_workers", "agentkib-bridge"]);
const antigravityNames = new Set([
  "mcp_agentkib_workers_worker_send",
  "Run mcp_agentkib_workers_worker_send",
]);
const uuid = z.string().uuid();
const outputByteLimit = 16 * 1024;

export function parseWorkerDispatchOutput(value: unknown): Record<string, unknown> | undefined {
  if (
    typeof value !== "string" ||
    value.length > outputByteLimit ||
    Buffer.byteLength(value) > outputByteLimit
  )
    return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function workerDispatchRequestIdFromOutput(output: unknown): string | undefined {
  const value = typeof output === "string" ? parseWorkerDispatchOutput(output) : output;
  if (!isObject(value) || !Object.hasOwn(value, "requestId")) return undefined;
  const result = uuid.safeParse(value.requestId);
  return result.success ? result.data : undefined;
}

function antigravityRequestId(output: unknown): string | undefined {
  const result = parseWorkerDispatchOutput(output);
  if (!result) return undefined;
  // ACP replay combines its two output representations in this envelope.
  if (
    Object.keys(result).length === 2 &&
    Object.hasOwn(result, "rawOutput") &&
    typeof result.contentText === "string"
  ) {
    const raw = workerDispatchRequestIdFromOutput(result.rawOutput);
    const text = workerDispatchRequestIdFromOutput(result.contentText);
    if (raw && text && raw !== text) return undefined;
    return raw ?? text;
  }
  return workerDispatchRequestIdFromOutput(result);
}

export function workerDispatchRequestId(event: Record<string, unknown>): string | undefined {
  const { id, kind, tool, tool_name: name, tool_status: status } = event;
  if (
    kind !== "tool-summary" ||
    (status !== "completed" && status !== "failed") ||
    event.ephemeral === true ||
    event.truncated === true ||
    typeof id !== "string" ||
    typeof name !== "string"
  )
    return undefined;

  if (isObject(tool)) {
    const mcp = tool.mcp;
    if (
      !isObject(mcp) ||
      typeof mcp.server !== "string" ||
      !mcpServers.has(mcp.server) ||
      mcp.tool !== "worker_send" ||
      !Array.isArray(tool.content)
    )
      return undefined;
    const outputs = tool.content.filter(
      (block): block is Record<string, unknown> =>
        isObject(block) && block.type === "text" && block.label === "output",
    );
    const [output] = outputs;
    if (outputs.length !== 1 || output?.truncated === true || typeof output?.text !== "string")
      return undefined;
    return workerDispatchRequestIdFromOutput(output.text);
  }

  if (id.startsWith("dsh-tool:") && name === "worker_send" && typeof event.content === "string")
    return workerDispatchRequestIdFromOutput(event.content);

  // ACP can mark a tool call completed even on the input row.
  if (/^antigravity-update-\d+-result$/.test(id) && antigravityNames.has(name))
    return antigravityRequestId(event.content);
  return undefined;
}

import {
  workerDispatchOutput,
  workerDispatchOutputId,
  workerDispatchOutputProof,
  type WorkerDispatchAdapter,
} from "../../orchestration/worker-dispatch-proof";

const toolNames = new Set([
  "mcp_agentkib_workers_worker_send",
  "Run mcp_agentkib_workers_worker_send",
]);

export function antigravityWorkerSendName(value: string) {
  return toolNames.has(value);
}

export const antigravityWorkerDispatchProof: WorkerDispatchAdapter = ({
  id,
  tool_name,
  content,
}) => {
  // ACP can mark a tool call completed even on the input row.
  if (
    typeof id !== "string" ||
    !/^antigravity-update-\d+-result$/.test(id) ||
    typeof tool_name !== "string" ||
    !toolNames.has(tool_name) ||
    typeof content !== "string"
  )
    return undefined;

  const output = workerDispatchOutput(content);
  if (
    !output ||
    Object.keys(output).length !== 2 ||
    !Object.hasOwn(output, "rawOutput") ||
    typeof output.contentText !== "string"
  )
    return workerDispatchOutputProof(output);

  // Replay combines its two output representations in this envelope.
  const rawOutput = workerDispatchOutput(output.rawOutput);
  const textOutput = workerDispatchOutput(output.contentText);
  const rawId = workerDispatchOutputId(rawOutput);
  const textId = workerDispatchOutputId(textOutput);
  if (rawId && textId && rawId !== textId) return undefined;
  const raw = workerDispatchOutputProof(rawOutput);
  const text = workerDispatchOutputProof(textOutput);
  if (raw && text && raw.operation !== text.operation) return undefined;
  return raw ?? text;
};

import { z } from "zod";
import { isObject } from "../orchestration-worker-state";
import type { DispatchOperation } from "./worker-dispatch-ledger";

const mcpServers = new Set(["agentkib_workers", "agentkib-bridge"]);
const uuid = z.string().uuid();
const outputByteLimit = 16 * 1024;

interface WorkerDispatchProof {
  requestId: string;
  operation: DispatchOperation;
}

export type WorkerDispatchAdapter = (
  event: Record<string, unknown>,
) => WorkerDispatchProof | undefined;

export function workerDispatchOutput(value: unknown): Record<string, unknown> | undefined {
  if (isObject(value)) return value;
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

export function workerDispatchOutputId(value: Record<string, unknown> | undefined) {
  if (!value || !Object.hasOwn(value, "requestId")) return undefined;
  const result = uuid.safeParse(value.requestId);
  return result.success ? result.data : undefined;
}

export function workerDispatchOutputProof(output: unknown): WorkerDispatchProof | undefined {
  const value = workerDispatchOutput(output);
  const requestId = workerDispatchOutputId(value);
  const operation = value && Object.hasOwn(value, "operation") ? value.operation : undefined;
  if (!requestId || (operation !== "send" && operation !== "steer" && operation !== "queue-add"))
    return undefined;
  return { requestId, operation };
}

// A host-only association keeps the evidence from the complete result before it is
// rendered for people. It is never serialized as part of a conversation tool detail.
const normalizedProofs = new WeakMap<object, WorkerDispatchProof>();
/** Host-only proof carried on replay events through spread/normalization. Symbols are ignored by JSON. */
export const workerDispatchProofSymbol = Symbol("worker dispatch proof");

export function rememberWorkerDispatchOutput(detail: object, output: string) {
  const proof = workerDispatchOutputProof(output);
  if (!proof) return;
  normalizedProofs.set(detail, proof);
  Object.defineProperty(detail, workerDispatchProofSymbol, {
    configurable: true,
    enumerable: true,
    value: proof,
    writable: true,
  });
}

export function workerDispatchProof(
  event: Record<string, unknown>,
  adapter?: WorkerDispatchAdapter,
): WorkerDispatchProof | undefined {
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

  const eventProof = (event as Record<PropertyKey, unknown>)[workerDispatchProofSymbol];
  const proofRecord =
    eventProof && typeof eventProof === "object"
      ? (eventProof as Record<string, unknown>)
      : undefined;
  const nativeWorkerSend =
    name === "worker_send" ||
    name === "mcp_agentkib_workers_worker_send" ||
    name === "Run mcp_agentkib_workers_worker_send";
  if (!isObject(tool)) {
    if (
      adapter &&
      nativeWorkerSend &&
      typeof proofRecord?.requestId === "string" &&
      (proofRecord.operation === "send" ||
        proofRecord.operation === "steer" ||
        proofRecord.operation === "queue-add")
    )
      return eventProof as WorkerDispatchProof;
    return adapter?.(event);
  }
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
  return (
    normalizedProofs.get(tool) ??
    (typeof proofRecord?.requestId === "string"
      ? (proofRecord as unknown as WorkerDispatchProof)
      : workerDispatchOutputProof(output.text))
  );
}

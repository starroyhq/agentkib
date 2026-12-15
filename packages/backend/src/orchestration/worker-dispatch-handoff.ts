import {
  continuationArchiveTool,
  projectArchiveWorkerReceipts,
  readWorkerDispatchRefusal,
  workerControlAgyName,
  workerControlMcpName,
  workerDispatchReceiptText,
} from "@agentkib/runtime-protocol";
import type { SessionDocument } from "../session-model";

type DispatchCall = { operation: string; replay?: true; archive?: true };
type DispatchCalls = ReadonlyMap<string, DispatchCall>;
type NativeCall = (turnId: string, name: string) => DispatchCall | undefined;

const nativeCalls: Partial<Record<SessionDocument["source"]["agent"], NativeCall>> = {
  antigravity(turnId, name) {
    const operation = /^antigravity-update-\d+$/.test(turnId)
      ? workerControlAgyName(name)
      : undefined;
    return operation ? { operation, replay: true } : undefined;
  },
  "deepseek-harness"(turnId, name) {
    return /^dsh-\d+$/.test(turnId) && /^worker_[a-z_]+$/.test(name)
      ? { operation: name }
      : undefined;
  },
};

export function handoffWorkerCalls(document: SessionDocument): DispatchCalls {
  const calls = new Map<string, DispatchCall>();
  const seen = new Set<string>();
  for (const turn of document.turns) {
    for (const block of turn.blocks) {
      if (block.type !== "tool-call" || block.call_id === "missing-call-id") continue;
      if (seen.has(block.call_id)) {
        calls.delete(block.call_id);
        continue;
      }
      seen.add(block.call_id);
      const operation = workerControlMcpName(block.name);
      const call = operation
        ? { operation }
        : continuationArchiveTool(block.name)
          ? { operation: block.name, archive: true as const }
          : nativeCalls[document.source.agent]?.(turn.id, block.name);
      if (call) calls.set(block.call_id, call);
    }
  }
  return calls;
}

/** Human-readable export only. The native writer and archival fingerprint retain the source. */
export function projectHandoffWorkerResults(
  document: SessionDocument,
  calls = handoffWorkerCalls(document),
): SessionDocument {
  if (!calls.size) return document;
  return {
    ...document,
    turns: document.turns.map((turn) => ({
      ...turn,
      blocks: turn.blocks.map((block) => {
        if (block.type !== "tool-result") return block;
        const call = calls.get(block.call_id);
        if (!call) return block;
        if (call.archive) {
          const text = projectArchiveWorkerReceipts(block.output);
          return text ? { ...block, output: text } : block;
        }
        const refusal = readWorkerDispatchRefusal(block.output, call.replay);
        if (!refusal && !block.is_error) return block;
        return {
          ...block,
          output: workerDispatchReceiptText(refusal, undefined, undefined, call.operation),
        };
      }),
    })),
  };
}

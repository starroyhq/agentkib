import {
  continuationArchiveTool,
  projectArchiveWorkerReceipts,
  projectWorkerStatusResult,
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
) {
  let projectedOutputs = 0;
  if (!calls.size) return { document, projectedOutputs };
  const turns = document.turns.map((turn) => ({
    ...turn,
    blocks: turn.blocks.map((block) => {
      if (block.type !== "tool-result") return block;
      const call = calls.get(block.call_id);
      if (!call) return block;

      let output: string | undefined;
      if (call.archive) {
        output = projectArchiveWorkerReceipts(block.output);
      } else {
        output = projectWorkerStatusResult(
          block.output,
          call.operation,
          undefined,
          undefined,
          call.replay,
        );
        if (!output) {
          const refusal = readWorkerDispatchRefusal(block.output, call.replay);
          if (refusal || block.is_error)
            output = workerDispatchReceiptText(refusal, undefined, undefined, call.operation);
        }
      }

      if (!output || output === block.output) return block;
      projectedOutputs++;
      return { ...block, output };
    }),
  }));
  return {
    document: projectedOutputs
      ? { ...document, turns, redaction_count: document.redaction_count + projectedOutputs }
      : document,
    projectedOutputs,
  };
}

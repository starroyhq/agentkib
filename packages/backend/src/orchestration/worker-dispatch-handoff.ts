import { homedir } from "node:os";
import {
  continuationArchiveTool,
  projectPublicToolOutput,
  type PublicToolSource,
  workerControlAgyName,
  workerControlMcpName,
} from "@agentkib/runtime-protocol";
import type { SessionDocument } from "../session-model";

type DispatchCall = { operation: string; replay?: true; archive?: true; ambiguous?: true };

function looksLikeUnverifiedMachineResult(output: string): boolean {
  try {
    const value = JSON.parse(output) as Record<string, unknown>;
    return (
      (typeof value.requestId === "string" || typeof value.controlOutcome === "string") &&
      (typeof value.reason === "string" ||
        value.accepted === false ||
        typeof value.deliveryRefusalReason === "string")
    );
  } catch {
    return /(?:controlOutcome|deliveryRefusalReason|requestId|accepted|reason)\s*[=:]/.test(output);
  }
}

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
      const operation = workerControlMcpName(block.name);
      const call = operation
        ? { operation }
        : continuationArchiveTool(block.name)
          ? { operation: block.name, archive: true as const }
          : nativeCalls[document.source.agent]?.(turn.id, block.name);
      if (seen.has(block.call_id)) {
        const protectedCall = calls.get(block.call_id) ?? call;
        if (protectedCall) calls.set(block.call_id, { ...protectedCall, ambiguous: true });
        continue;
      }
      seen.add(block.call_id);
      if (call) calls.set(block.call_id, call);
    }
  }
  return calls;
}

export function projectHandoffToolOutput(
  output: string,
  isError: boolean,
  call: DispatchCall | undefined,
) {
  const source: PublicToolSource = call?.archive
    ? { kind: "archive" }
    : call
      ? { kind: "worker", operation: call.operation, replay: call.replay }
      : isError && looksLikeUnverifiedMachineResult(output)
        ? { kind: "unverified" }
        : { kind: "ordinary" };
  return projectPublicToolOutput(output, source, {
    home: homedir(),
    requireResult: isError,
    completeness: call?.ambiguous ? "fragment" : "complete",
  });
}

/** Human-readable export only. The native writer and archival fingerprint retain the source. */
export function projectHandoffWorkerResults(
  document: SessionDocument,
  calls = handoffWorkerCalls(document),
) {
  let projectedOutputs = 0;
  const turns = document.turns.map((turn) => ({
    ...turn,
    blocks: turn.blocks.map((block) => {
      if (block.type !== "tool-result") return block;
      const shown = projectHandoffToolOutput(
        block.output,
        block.is_error,
        calls.get(block.call_id),
      );
      if (!shown.changed) return block;
      projectedOutputs++;
      return { ...block, output: shown.text };
    }),
  }));
  return {
    document: projectedOutputs
      ? { ...document, turns, redaction_count: document.redaction_count + projectedOutputs }
      : document,
    projectedOutputs,
  };
}

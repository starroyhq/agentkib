import {
  continuationArchiveTool,
  projectArchiveWorkerReceipts,
  workerControlAgyName,
  workerControlMcpName,
} from "@agentkib/runtime-protocol";
import { projectPublicToolResult, type PublicSource } from "./worker-dispatch-public";
import type { SessionDocument } from "../session-model";

type DispatchCall = { operation: string; replay?: true; archive?: true; ambiguous?: true };
const publicStatusOperations = new Set([
  "worker_list",
  "worker_read",
  "worker_review",
  "worker_settings",
]);

function looksLikeUnverifiedMachineResult(output: string): boolean {
  try {
    const value = JSON.parse(output) as Record<string, unknown>;
    return (
      (typeof value.requestId === "string" || typeof value.controlOutcome === "string") &&
      (typeof value.reason === "string" ||
        typeof value.reasonDetail === "string" ||
        value.accepted === false ||
        typeof value.deliveryRefusalReason === "string")
    );
  } catch {
    return /["']?(?:controlOutcome|deliveryRefusalReason|requestId|accepted|reason)["']?\s*[=:]/.test(
      output,
    );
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
          : (nativeCalls[document.source.agent]?.(turn.id, block.name) ?? {
              operation: "ordinary" as const,
            });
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
  includeStatusNotice = true,
) {
  const source: PublicSource = call?.archive
    ? "archive"
    : call
      ? (call.operation as PublicSource)
      : isError && looksLikeUnverifiedMachineResult(output)
        ? "unattributed"
        : "ordinary";
  if (source === "unattributed" && isError && looksLikeUnverifiedMachineResult(output))
    return {
      text: output.includes("session-retiring")
        ? "Dispatch result unavailable."
        : "Internal dispatch details omitted.",
      omitted: true,
      transformed: true,
    };
  if (source === "archive") {
    const archive = projectArchiveWorkerReceipts(output, "en-US", true);
    if (archive !== undefined)
      return {
        text: archive.replace(/^Internal dispatch details omitted\.\n/u, ""),
        transformed: true,
      };
  }
  const projected = projectPublicToolResult(output, source, !call?.ambiguous);
  if (
    call &&
    publicStatusOperations.has(call.operation) &&
    projected.text !== output &&
    includeStatusNotice
  ) {
    const text =
      call.operation !== "worker_send"
        ? projected.text.replaceAll("Disconnected", "State unverified")
        : projected.text;
    return {
      ...projected,
      text: `Internal dispatch details omitted.\n${text}`,
      omitted: true as const,
    };
  }
  return projected;
}

/** Human-readable export only. The native writer and archival fingerprint retain the source. */
export function projectHandoffWorkerResults(
  document: SessionDocument,
  calls = handoffWorkerCalls(document),
) {
  let projectedOutputs = 0;
  let omissions = 0;
  const turns = document.turns.map((turn) => ({
    ...turn,
    blocks: turn.blocks.map((block) => {
      if (block.type !== "tool-result") return block;
      const shown = projectHandoffToolOutput(
        block.output,
        block.is_error,
        calls.get(block.call_id),
        document.source.title === undefined,
      );
      if (shown.text === block.output) return block;
      projectedOutputs++;
      if (shown.omitted) omissions++;
      return { ...block, output: shown.text };
    }),
  }));
  const losses = document.losses.filter(({ code }) => code !== "source-content-truncated");
  const prior = document.losses.find(({ code }) => code === "source-content-truncated");
  if (omissions)
    losses.push({ code: "source-content-truncated", count: (prior?.count ?? 0) + omissions });
  return {
    document:
      projectedOutputs || omissions
        ? {
            ...document,
            turns,
            losses,
            redaction_count: document.redaction_count + omissions,
          }
        : document,
    projectedOutputs,
  };
}

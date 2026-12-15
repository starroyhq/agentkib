import { isDeepStrictEqual } from "node:util";
import {
  REMOTE_CONTROL_OUTCOMES as outcomes,
  REMOTE_ERROR_CODES as codes,
} from "@agentkib/runtime-protocol";
import { workerDispatchOutputId } from "./worker-dispatch-proof";

const omission = "Dispatch result unavailable.";
const maxReceiptBytes = 1024 * 1024;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function workerSendMcp(server: unknown, tool: unknown): boolean {
  return (server === "agentkib_workers" || server === "agentkib-bridge") && tool === "worker_send";
}

const nativeSendNames = new Map([
  [
    "antigravity",
    new Set(["mcp_agentkib_workers_worker_send", "Run mcp_agentkib_workers_worker_send"]),
  ],
  ["deepseek-harness", new Set(["worker_send"])],
]);

/** Called with a tool name attached to a native call, never with a displayed title or a note. */
export function workerSendCall(name: string, source?: string): boolean {
  return (
    /^mcp__(?:agentkib_workers|agentkib-bridge)__worker_send$/.test(name) ||
    (source !== undefined && nativeSendNames.get(source)?.has(name) === true)
  );
}

type PublicSource = "worker-send" | "archive" | "unattributed" | "ordinary";

export function publicDispatchMcpSource(server: unknown, tool: unknown): PublicSource {
  if (workerSendMcp(server, tool)) return "worker-send";
  return server === "agentkib" && (tool === "session_search" || tool === "session_read_chunk")
    ? "archive"
    : "ordinary";
}

export function publicDispatchToolSource(
  name: string | undefined | null,
  source?: string,
  namespace?: unknown,
): PublicSource {
  if (!name) return "unattributed";
  if (workerSendCall(name, source)) return "worker-send";
  const qualified = /^mcp__([a-z0-9_-]+)__(session_search|session_read_chunk)$/.exec(name);
  if (qualified) return publicDispatchMcpSource(qualified[1], qualified[2]);
  if (typeof namespace === "string")
    return publicDispatchMcpSource(namespace.replace(/^mcp__/, ""), name);
  return name === "worker_send" ? "unattributed" : "ordinary";
}

type ReceiptEvidence = {
  records: Record<string, unknown>[];
  complete: boolean;
  retirement: boolean;
};

function receiptEvidence(raw: unknown, depth = 0): ReceiptEvidence {
  const missing = { records: [], complete: false, retirement: false };
  if (depth > 5) return missing;
  if (typeof raw === "string") {
    try {
      return receiptEvidence(JSON.parse(raw), depth + 1);
    } catch {
      return { ...missing, retirement: raw.includes(codes.sessionRetiring) };
    }
  }
  if (Array.isArray(raw)) return raw.length === 1 ? receiptEvidence(raw[0], depth + 1) : missing;
  if (!isRecord(raw)) return missing;
  if (Object.hasOwn(raw, "rawOutput") || Object.hasOwn(raw, "contentText")) {
    const branches = [raw.rawOutput, raw.contentText].map((value) =>
      receiptEvidence(value, depth + 1),
    );
    return {
      records: branches.flatMap(({ records }) => records),
      complete: branches.every(({ complete }) => complete),
      retirement: branches.some(({ retirement }) => retirement),
    };
  }
  if (raw.type === "text" || raw.type === "input_text" || raw.type === "output_text") {
    const result = receiptEvidence(raw.text, depth + 1);
    return { ...result, complete: result.complete && raw.truncated !== true };
  }
  if (Array.isArray(raw.content)) return receiptEvidence(raw.content, depth + 1);
  return {
    records: [raw],
    complete: true,
    retirement: raw.reasonDetail === codes.sessionRetiring || raw.reason === codes.sessionRetiring,
  };
}

/** The caller supplies source evidence separately. A fragment never proves that a send was refused. */
export function publicWorkerRetirement(
  output: string,
  source: PublicSource,
  complete = true,
): { text: string; omitted?: true } | undefined {
  if (source === "ordinary") return;
  const omitted = { text: omission, omitted: true } as const;
  if (!complete && (source === "worker-send" || source === "archive")) return omitted;
  const mayCarryReceipt = /^\s*[[{"]/.test(output);
  const containsRetirement = output.includes(codes.sessionRetiring);
  if (!mayCarryReceipt && !containsRetirement) return;
  if (output.length > maxReceiptBytes || Buffer.byteLength(output) > maxReceiptBytes)
    return omitted;

  const evidence = receiptEvidence(output);
  if (source === "archive") return publicArchiveRetirement(evidence, containsRetirement);
  if (!evidence.retirement && !containsRetirement) {
    // A recognized, serialized result with a damaged wrapper may contain only part
    // of the protected field. Never expose the remaining fragment.
    if (source === "worker-send" && mayCarryReceipt && !evidence.complete) return omitted;
    return;
  }
  if (!complete || !evidence.complete || source === "unattributed") return omitted;
  const candidates = evidence.records;
  const first = candidates[0];
  const requestId = workerDispatchOutputId(first);
  if (
    !requestId ||
    !first ||
    !candidates.every(
      (receipt) =>
        receipt.reasonDetail === codes.sessionRetiring &&
        receipt.reason === first.reason &&
        receipt.accepted === false &&
        receipt.controlOutcome === outcomes.notDispatched &&
        receipt.outcome !== outcomes.unknown &&
        receipt.operation === "send" &&
        receipt.requestId === requestId,
    )
  )
    return omitted;

  const message =
    first.reason === codes.operationBusy
      ? "Not sent. The previous connection is closing."
      : first.reason === codes.sessionUnavailable
        ? "Not sent. AgentKib could not confirm that the previous connection is closed."
        : undefined;
  if (!message) return omitted;
  // Allowlist the public fields. Native result branches and provider metadata stay private.
  return {
    text: JSON.stringify({
      accepted: false,
      controlOutcome: outcomes.notDispatched,
      requestId,
      operation: "send",
      message,
    }),
  };
}

function publicArchiveRetirement(
  evidence: ReceiptEvidence,
  containsRetirement: boolean,
): { text: string; omitted: true } | undefined {
  const omitted = { text: omission, omitted: true } as const;
  const [archive] = evidence.records;
  if (
    !evidence.complete ||
    !archive ||
    evidence.records.some((branch) => !isDeepStrictEqual(branch, archive))
  )
    return containsRetirement ? omitted : undefined;
  const hits = Array.isArray(archive.hits) ? archive.hits : null;
  const chunks = hits ?? [archive];
  let changed = false;
  const projected = chunks.map((chunk) => {
    // Archive tools are private when invoked. Only their later, ordinary rendering
    // hides an implicated tool result. Authored text and unrelated results are intact.
    if (
      !isRecord(chunk) ||
      chunk.block_type !== "tool-result" ||
      typeof chunk.chunk_id !== "string" ||
      !/^chunk-[0-9]{6}$/.test(chunk.chunk_id) ||
      typeof chunk.content !== "string"
    )
      return chunk;
    const part = receiptEvidence(chunk.content);
    const block = part.complete && part.records.length === 1 ? part.records[0] : undefined;
    const inner = typeof block?.output === "string" ? block.output : chunk.content;
    if (!publicWorkerRetirement(inner, "unattributed")) return chunk;
    changed = true;
    return {
      ...chunk,
      content: omission,
      ...(typeof chunk.snippet === "string" && { snippet: omission }),
    };
  });
  if (!changed) return;
  return {
    text: JSON.stringify(hits ? { ...archive, hits: projected } : projected[0]),
    omitted: true,
  };
}

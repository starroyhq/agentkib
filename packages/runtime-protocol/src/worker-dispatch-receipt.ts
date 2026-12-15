import {
  REMOTE_CONTROL_OUTCOMES as outcomes,
  REMOTE_ERROR_CODES as codes,
  type RemoteErrorCode,
} from "./generated/remote-contract";
import { parseRemoteErrorCode } from "./remote-error";

export type WorkerDispatchRefusal = {
  status: (typeof outcomes)[keyof typeof outcomes];
  reason?: unknown;
  forDispatch?: true;
};

const servers = new Set(["agentkib_workers", "agentkib-bridge"]);
const workerName = /^worker_[a-z_]+$/;
const maxOutputBytes = 16 * 1024;
const maxArchiveOutputBytes = 1024 * 1024;
const encoder = new TextEncoder();

export function workerControlMcpName(
  name?: string | null,
  mcp?: { server: string; tool: string },
): string | undefined {
  if (mcp) return servers.has(mcp.server) && workerName.test(mcp.tool) ? mcp.tool : undefined;
  return /^mcp__(?:agentkib_workers|agentkib-bridge)__(worker_[a-z_]+)$/.exec(name ?? "")?.[1];
}

/** The caller supplies the native replay provenance, independently of this label. */
export function workerControlAgyName(name?: string | null): string | undefined {
  return /^(?:Run )?mcp_agentkib_workers_(worker_[a-z_]+)$/.exec(name ?? "")?.[1];
}

function outputValue(value: unknown, byteLimit: number): unknown {
  if (typeof value !== "string") return value;
  if (value.length > byteLimit || encoder.encode(value).length > byteLimit) return;
  try {
    return JSON.parse(value);
  } catch {
    return;
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
}

function outputObject(input: unknown, limit = maxOutputBytes): Record<string, unknown> | undefined {
  const value = outputValue(input, limit);
  if (!Array.isArray(value)) return record(value);
  const block = value.length === 1 ? record(value[0]) : undefined;
  if (block?.type === "text" && block.truncated !== true && typeof block.text === "string")
    return record(outputValue(block.text, limit));
}

function refusal(output: Record<string, unknown> | undefined): WorkerDispatchRefusal | undefined {
  if (output?.accepted !== false) {
    // worker_read can confirm a previous send without returning an accepted flag.
    const receipt = record(output?.receipt);
    const status = receipt?.controlOutcome;
    if (
      typeof output?.worker === "string" &&
      typeof receipt?.requestId === "string" &&
      (status === outcomes.unknown || status === outcomes.notDispatched)
    )
      return { status, forDispatch: true };
    if (
      output?.accepted === true &&
      output.dismissed === true &&
      output.controlOutcome === outcomes.unknown
    )
      return { status: outcomes.unknown };
    return;
  }
  const { controlOutcome: status, outcome, reason } = output;
  if (status === outcomes.unknown) return { status, reason };
  if (status === outcomes.notDispatched && outcome !== "unknown") return { status, reason };
}

/** Parse only after establishing that the value is the output of an AgentKib worker tool. */
export function readWorkerDispatchRefusal(
  output: unknown,
  replayEnvelope = false,
): WorkerDispatchRefusal | undefined {
  const result = outputObject(output);
  if (
    !replayEnvelope ||
    !result ||
    Object.keys(result).length !== 2 ||
    !Object.hasOwn(result, "rawOutput") ||
    typeof result.contentText !== "string"
  )
    return refusal(result);

  const raw = outputObject(result.rawOutput);
  const text = outputObject(result.contentText);
  if (raw && text) {
    for (const key of [
      "requestId",
      "operation",
      "accepted",
      "controlOutcome",
      "outcome",
      "reason",
    ]) {
      if (raw[key] !== undefined && text[key] !== undefined && raw[key] !== text[key]) return;
    }
  }
  return refusal(raw) ?? refusal(text);
}

const copies = {
  "zh-CN": {
    unknown: "结果未确认",
    unverified: "状态未确认",
    incomplete: "操作未完成",
    notSent: "未发送",
    paused: "已暂停继续",
    restart: "需由用户重启",
    toolOutput: "工具输出",
  },
  "zh-Hant": {
    unknown: "結果未確認",
    unverified: "狀態未確認",
    incomplete: "操作未完成",
    notSent: "未傳送",
    paused: "已暫停繼續",
    restart: "需由使用者重新啟動",
    toolOutput: "工具輸出",
  },
  "en-US": {
    unknown: "Outcome unconfirmed",
    unverified: "State unverified",
    incomplete: "Action did not complete",
    notSent: "Not sent",
    paused: "Continuation paused",
    restart: "User restart required",
    toolOutput: "Tool output",
  },
  "ja-JP": {
    unknown: "結果未確認",
    unverified: "状態未確認",
    incomplete: "操作を完了できませんでした",
    notSent: "未送信",
    paused: "続行を一時停止中",
    restart: "ユーザーによる再起動が必要",
    toolOutput: "ツール出力",
  },
};

function receiptCopy(locale: string) {
  if (locale === "zh-Hant") return copies[locale];
  if (locale.startsWith("zh")) return copies["zh-CN"];
  return copies[locale.startsWith("ja") ? "ja-JP" : "en-US"];
}

export function workerDispatchReceiptText(
  receipt: WorkerDispatchRefusal | undefined,
  locale = "en-US",
  describeReason?: (reason: RemoteErrorCode) => string,
  operation = "worker_send",
): string {
  const copy = receiptCopy(locale);
  if (receipt?.status === outcomes.unknown) return copy.unknown;
  if (!receipt) return copy.incomplete;
  const reason = parseRemoteErrorCode(receipt.reason);
  const detail =
    reason === codes.controlOutcomeUnconfirmed
      ? copy.paused
      : reason === codes.sessionUnavailable ||
          reason === codes.sessionOpenElsewhere ||
          reason === codes.controlPreflightRejected
        ? copy.unverified
        : reason === codes.workerRestartUserOnly
          ? copy.restart
          : reason && describeReason?.(reason);
  const label = operation === "worker_send" || receipt.forDispatch ? copy.notSent : copy.incomplete;
  return detail ? `${label} · ${detail}` : label;
}

export function continuationArchiveTool(
  name?: string | null,
  mcp?: { server: string; tool: string },
) {
  if (mcp)
    return mcp.server === "agentkib" && /^(?:session_search|session_read_chunk)$/.test(mcp.tool);
  return /^mcp__agentkib__(?:session_search|session_read_chunk)$/.test(name ?? "");
}

/** A machine archive response preserves its original chunks. This projection is for human
 * transcript, search and export consumers of a recognized archive tool result.
 */
export function projectArchiveWorkerReceipts(
  output: unknown,
  locale = "en-US",
): string | undefined {
  const result = outputObject(output, maxArchiveOutputBytes);
  if (!result) return;
  function projectChunk(value: unknown) {
    const chunk = record(value);
    if (chunk?.block_type !== "tool-result" || typeof chunk.content !== "string") return value;
    const payload = outputObject(chunk.content);
    const receipt =
      typeof payload?.call_id === "string" ? readWorkerDispatchRefusal(payload.output) : undefined;
    if (!receipt && !(typeof chunk.parts === "number" && chunk.parts > 1)) return value;
    const text = receipt
      ? workerDispatchReceiptText(receipt, locale)
      : receiptCopy(locale).toolOutput;
    return { ...chunk, content: text, ...(typeof chunk.snippet === "string" && { snippet: text }) };
  }
  if (typeof result.archive_id === "string" && Array.isArray(result.hits)) {
    const originals = result.hits;
    const hits = originals.map(projectChunk);
    if (hits.some((hit, index) => hit !== originals[index]))
      return JSON.stringify({ ...result, hits });
  }
  const chunk = projectChunk(result);
  return chunk === result ? undefined : JSON.stringify(chunk);
}

const nativeWorkerHistory: Record<
  string,
  ((name?: string | null) => string | undefined) | undefined
> = {
  "deepseek-harness": (name) => (name && workerName.test(name) ? name : undefined),
  antigravity: workerControlAgyName,
};

function workerHistoryToolName(agent: string, name?: string | null): string | undefined {
  return (
    workerControlMcpName(name) ??
    (Object.hasOwn(nativeWorkerHistory, agent) ? nativeWorkerHistory[agent]?.(name) : undefined)
  );
}

/** Compatibility: Earlier hosts can return unprojected search chunks.
 * A projected display string cannot use a range and hash for the original bytes.
 */
export function unprojectedWorkerHistoryText(
  source: { agent: string; kind: string; toolName: string | null; content: string },
  locale?: string,
): string | undefined {
  if (source.kind !== "tool-output") return;
  const archive = continuationArchiveTool(source.toolName);
  const operation = workerHistoryToolName(source.agent, source.toolName);
  if (!archive && !operation) return;
  if (archive) {
    const text = projectArchiveWorkerReceipts(source.content, locale);
    if (text || outputObject(source.content, maxArchiveOutputBytes)) return text;
  }
  const receipt = readWorkerDispatchRefusal(
    source.content,
    !!workerControlAgyName(source.toolName),
  );
  if (receipt) return workerDispatchReceiptText(receipt, locale, undefined, operation);
  // Search snippets may begin and end inside the otherwise valid receipt JSON.
  const fragment = source.content;
  const reasonFields = fragment.matchAll(
    /"(?:reason|reasonDetail|rpcReason)"\s*:\s*"([a-z0-9_-]+)"/g,
  );
  const clippedCodes = [...fragment.matchAll(/\b[a-z]+(?:[-_][a-z0-9]+)+\b/g)];
  if (
    /"accepted"\s*:\s*false|"(?:controlOutcome|outcome)"\s*:\s*"(?:not-dispatched|unknown)"/.test(
      fragment,
    ) ||
    [...reasonFields, ...clippedCodes].some((match) => parseRemoteErrorCode(match[1] ?? match[0]))
  )
    return workerDispatchReceiptText(undefined, locale);
}

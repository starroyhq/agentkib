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

export const workerStatusOperations = [
  "worker_list",
  "worker_read",
  "worker_review",
  "worker_settings",
  "worker_send",
] as const;
type WorkerStatusOperation = (typeof workerStatusOperations)[number];

export function isWorkerStatusOperation(operation: unknown): operation is WorkerStatusOperation {
  return workerStatusOperations.some((name) => name === operation);
}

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
    settingsUnavailable: "暂时无法调整设置",
    waitingForOwner: "等待 ChatGPT 放开会话",
    projectionNotice: "已省略内部调度回执。",
  },
  "zh-Hant": {
    unknown: "結果未確認",
    unverified: "狀態未確認",
    incomplete: "操作未完成",
    notSent: "未傳送",
    paused: "已暫停繼續",
    restart: "需由使用者重新啟動",
    settingsUnavailable: "暫時無法調整設定",
    waitingForOwner: "等待 ChatGPT 釋放對話",
    projectionNotice: "已省略內部調度回執。",
  },
  "en-US": {
    unknown: "Outcome unconfirmed",
    unverified: "State unverified",
    incomplete: "Action did not complete",
    notSent: "Not sent",
    paused: "Continuation paused",
    restart: "User restart required",
    settingsUnavailable: "Settings unavailable",
    waitingForOwner: "Waiting for ChatGPT to release the conversation",
    projectionNotice: "Internal dispatch details omitted.",
  },
  "ja-JP": {
    unknown: "結果未確認",
    unverified: "状態未確認",
    incomplete: "操作を完了できませんでした",
    notSent: "未送信",
    paused: "続行を一時停止中",
    restart: "ユーザーによる再起動が必要",
    settingsUnavailable: "設定を変更できません",
    waitingForOwner: "ChatGPT が会話を解放するまで待機中",
    projectionNotice: "内部の割り当て結果の詳細は省略されました。",
  },
};

function receiptCopy(locale: string) {
  if (locale === "zh-Hant") return copies[locale];
  if (locale.startsWith("zh")) return copies["zh-CN"];
  return copies[locale.startsWith("ja") ? "ja-JP" : "en-US"];
}

export function workerReceiptProjectionNotice(locale = "en-US"): string {
  return receiptCopy(locale).projectionNotice;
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

function statusReasonText(
  reason: RemoteErrorCode,
  locale?: string,
  describeReason?: (reason: RemoteErrorCode) => string,
) {
  const copy = receiptCopy(locale ?? "en-US");
  if (reason === codes.workerSettingsUnavailable) return copy.settingsUnavailable;
  if (reason === codes.codexWaitingForOwner) return copy.waitingForOwner;
  return (
    describeReason?.(reason) ??
    (reason === codes.controlOutcomeUnconfirmed ? copy.unknown : copy.unverified)
  );
}

/** Compatibility for status detail previews clipped before the tool identity was joined.
 * Only edit complete reason fields in a recognizable Worker status fragment.
 */
export function projectClippedWorkerStatus(
  text: string,
  operation: string,
  locale?: string,
  describeReason?: (reason: RemoteErrorCode) => string,
): string | undefined {
  if (text.length > maxArchiveOutputBytes) return;
  const review =
    (operation === "worker_list" || operation === "worker_review") &&
    !outputObject(text, maxArchiveOutputBytes);
  const status =
    (operation === "worker_list" || operation === "worker_read") &&
    /(?:^\s*|[{,]\s*)"worker"\s*:\s*"/m.test(text) &&
    /(?:^\s*|[{,]\s*)"status"\s*:\s*"/m.test(text);
  if (!review && !status) return;
  const shown = text.replace(
    /(^…?[ \t]*|[{,]\s*)("([a-zA-Z]+)"\s*:\s*)"([a-z0-9_-]+)"(?=\s*(?:[,}…]|$))/gm,
    (field, prefix: string, key: string, fieldName: string, code: string) => {
      const known =
        fieldName === "deliveryRefusalReason"
          ? review
          : status && (fieldName === "reason" || fieldName === "repliesReason");
      if (!known) return field;
      const reason = parseRemoteErrorCode(code);
      return reason
        ? prefix + key + JSON.stringify(statusReasonText(reason, locale, describeReason))
        : field;
    },
  );
  return shown === text ? undefined : shown;
}

function workerReviewView(value: Record<string, unknown>): boolean {
  return (
    typeof value.exchange === "string" &&
    /^x-[a-f0-9]{8}$/.test(value.exchange) &&
    typeof value.subject === "string" &&
    typeof value.author === "string" &&
    typeof value.reviewer === "string" &&
    typeof value.waitingFor === "string" &&
    typeof value.createdAt === "string" &&
    typeof value.status === "string" &&
    Number.isInteger(value.round) &&
    (value.maxRounds === 2 || value.maxRounds === 3)
  );
}

/** Projects only the host-owned status fields of a verified worker query. Worker titles,
 * replies, reports and notices are authored content even when they contain the same words.
 */
export function projectWorkerStatusResult(
  output: unknown,
  operation: string,
  locale = "en-US",
  describeReason?: (reason: RemoteErrorCode) => string,
  replayEnvelope = false,
): string | undefined {
  if (!isWorkerStatusOperation(operation)) return;
  const result = outputObject(output, maxArchiveOutputBytes);
  const envelope =
    replayEnvelope &&
    result &&
    Object.keys(result).length === 2 &&
    Object.hasOwn(result, "rawOutput") &&
    typeof result.contentText === "string";

  function project(value: Record<string, unknown> | undefined) {
    if (!value) return;
    let changed = false;
    const reasonText = (original: unknown) => {
      const reason = parseRemoteErrorCode(original);
      if (!reason) return original;
      changed = true;
      return statusReasonText(reason, locale, describeReason);
    };
    const reasonFields = (fields: Record<string, unknown>) =>
      Object.hasOwn(fields, "reason") ? { ...fields, reason: reasonText(fields.reason) } : fields;
    const reviewFields = (item: unknown) => {
      const review = record(item);
      return review && Object.hasOwn(review, "deliveryRefusalReason") && workerReviewView(review)
        ? { ...review, deliveryRefusalReason: reasonText(review.deliveryRefusalReason) }
        : item;
    };
    const workerFields = (worker: Record<string, unknown>) => {
      const { offline, settings } = worker;
      const offlineFields = record(offline);
      const settingsFields = record(settings);
      return {
        ...reasonFields(worker),
        ...(offlineFields &&
          typeof offlineFields.durationMs === "number" && {
            offline: reasonFields(offlineFields),
          }),
        ...(settingsFields &&
          typeof settingsFields.editable === "boolean" && {
            settings: reasonFields(settingsFields),
          }),
      };
    };
    const workerStatus = (item: Record<string, unknown>) =>
      typeof item.worker === "string" &&
      typeof item.agent === "string" &&
      typeof item.status === "string";

    if (operation === "worker_send") {
      if (
        value.accepted === true &&
        value.controlOutcome === "accepted" &&
        value.operation === "send" &&
        value.status === "waiting-for-owner" &&
        value.reason === codes.codexWaitingForOwner
      )
        return JSON.stringify(reasonFields(value));
      return;
    }

    if (operation === "worker_settings") {
      const settings = record(value.settings);
      const writable = record(value.writable);
      const options = record(value.options);
      if (
        typeof value.agent !== "string" ||
        !settings ||
        typeof settings.editable !== "boolean" ||
        typeof writable?.modelId !== "boolean" ||
        typeof writable.reasoningEffort !== "boolean" ||
        typeof writable.serviceTierId !== "boolean" ||
        !Array.isArray(options?.models) ||
        !Array.isArray(options.serviceTiers)
      )
        return;
      const view = { ...value, settings: reasonFields(settings) };
      return changed ? JSON.stringify(view) : undefined;
    }

    if (operation === "worker_review") {
      const view = reviewFields(value);
      return changed ? JSON.stringify(view) : undefined;
    }

    if (operation === "worker_read") {
      if (
        !workerStatus(value) ||
        !Array.isArray(value.replies) ||
        !Array.isArray(value.waitingForUser)
      )
        return;
      const view = {
        ...workerFields(value),
        ...(Object.hasOwn(value, "repliesReason") && {
          repliesReason: reasonText(value.repliesReason),
        }),
      };
      return changed ? JSON.stringify(view) : undefined;
    }

    if (typeof value.paused !== "boolean" || !Array.isArray(value.workers)) return;
    const workers = value.workers.map((item: unknown) => {
      const worker = record(item);
      return worker && workerStatus(worker) && typeof worker.session === "string"
        ? workerFields(worker)
        : item;
    });
    const view = {
      ...reasonFields(value),
      workers,
      ...(Array.isArray(value.reviews) && { reviews: value.reviews.map(reviewFields) }),
    };
    return changed ? JSON.stringify(view) : undefined;
  }

  return envelope
    ? (project(outputObject(result.rawOutput, maxArchiveOutputBytes)) ??
        project(outputObject(result.contentText, maxArchiveOutputBytes)))
    : project(result);
}

export function projectWorkerToolResult(
  output: unknown,
  operation: string,
  {
    locale,
    describeReason,
    replay,
  }: {
    locale?: string;
    describeReason?: (reason: RemoteErrorCode) => string;
    replay?: boolean;
  } = {},
): string | undefined {
  const refusal = readWorkerDispatchRefusal(output, replay);
  return refusal
    ? workerDispatchReceiptText(refusal, locale, describeReason, operation)
    : projectWorkerStatusResult(output, operation, locale, describeReason, replay);
}

export function continuationArchiveTool(
  name?: string | null,
  mcp?: { server: string; tool: string },
) {
  if (mcp)
    return mcp.server === "agentkib" && /^(?:session_search|session_read_chunk)$/.test(mcp.tool);
  return /^mcp__agentkib__(?:session_search|session_read_chunk)$/.test(name ?? "");
}

const archiveId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const chunkId = /^chunk-[0-9]{6}$/;
const blockId = /^block-[0-9]{6}$/;

type ArchiveChunk = Record<string, unknown> & {
  block_id: string;
  block_type: "tool-call" | "tool-result";
  part: number;
  parts: number;
  content: string;
};

function archiveToolChunk(value: unknown): ArchiveChunk | undefined {
  const chunk = record(value);
  if (
    !chunk ||
    (chunk.block_type !== "tool-call" && chunk.block_type !== "tool-result") ||
    typeof chunk.chunk_id !== "string" ||
    !chunkId.test(chunk.chunk_id) ||
    typeof chunk.block_id !== "string" ||
    !blockId.test(chunk.block_id) ||
    typeof chunk.turn_id !== "string" ||
    (chunk.role !== "user" && chunk.role !== "assistant" && chunk.role !== "tool") ||
    typeof chunk.content !== "string" ||
    typeof chunk.part !== "number" ||
    typeof chunk.parts !== "number" ||
    !Number.isSafeInteger(chunk.part) ||
    !Number.isSafeInteger(chunk.parts) ||
    chunk.part < 1 ||
    chunk.part > chunk.parts
  )
    return;
  return chunk as ArchiveChunk;
}

function archiveReceipts(values: unknown[], locale: string) {
  const groups = new Map<string, ArchiveChunk[]>();
  const revisions = new Map<ArchiveChunk, ArchiveChunk>();
  for (const value of values) {
    const chunk = archiveToolChunk(value);
    if (!chunk) continue;
    const { tool_result_display: shown, ...rest } = chunk;
    if (chunk.block_type === "tool-result" && typeof shown === "string") {
      revisions.set(chunk, {
        ...rest,
        content: shown,
        ...(typeof chunk.snippet === "string" && {
          snippet: Array.from(shown).slice(0, 500).join(""),
        }),
      });
      continue;
    }
    const group = groups.get(chunk.block_id);
    if (group) group.push(chunk);
    else groups.set(chunk.block_id, [chunk]);
  }
  const blocks = [...groups.values()].flatMap((group) => {
    const first = group[0]!;
    if (group.length !== first.parts) return [];
    const ordered = group.sort((a, b) => a.part - b.part);
    if (
      !ordered.every(
        (chunk, index) =>
          chunk.part === index + 1 &&
          chunk.parts === first.parts &&
          chunk.block_type === first.block_type &&
          chunk.turn_id === first.turn_id,
      )
    )
      return [];
    const payload = outputObject(
      ordered.map((chunk) => chunk.content).join(""),
      maxArchiveOutputBytes,
    );
    return typeof payload?.call_id === "string" && payload.call_id
      ? [{ first, chunks: ordered, id: payload.call_id, payload }]
      : [];
  });
  const calls = new Map<string, string | null>();
  for (const { first, id, payload } of blocks) {
    if (first.block_type !== "tool-call") continue;
    calls.set(id, calls.has(id) || typeof payload.name !== "string" ? null : payload.name);
  }

  for (const { first, chunks, id, payload } of blocks) {
    if (
      first.block_type !== "tool-result" ||
      typeof payload.is_error !== "boolean" ||
      !Object.hasOwn(payload, "output")
    )
      continue;
    // An earlier archive reply may include the entire call. Its identity is required even if an
    // unbound result is shaped exactly like an AgentKib receipt.
    const operation = workerControlMcpName(calls.get(id));
    if (!operation) continue;
    let remaining = projectWorkerToolResult(payload.output, operation, { locale });
    if (remaining === undefined) continue;
    for (const [index, chunk] of chunks.entries()) {
      const content =
        index + 1 === chunks.length ? remaining : remaining.slice(0, chunk.content.length);
      remaining = remaining.slice(content.length);
      const snippet = Array.from(content).slice(0, 500).join("");
      revisions.set(chunk, {
        ...chunk,
        content,
        ...(typeof chunk.snippet === "string" && { snippet }),
      });
    }
  }
  return {
    replaced: revisions.size > 0,
    values: values.map((value) => revisions.get(value as ArchiveChunk) ?? value),
  };
}

/** A machine archive response preserves its original chunks. Human-facing results project
 * a receipt only after checking the archive record shape and available call provenance.
 */
export function projectArchiveWorkerReceipts(
  output: unknown,
  locale = "en-US",
): string | undefined {
  const result = outputObject(output, maxArchiveOutputBytes);
  if (!result) return;
  if (
    typeof result.archive_id === "string" &&
    archiveId.test(result.archive_id) &&
    typeof result.chunk_count === "number" &&
    Number.isSafeInteger(result.chunk_count) &&
    Array.isArray(result.hits) &&
    result.chunk_count >= result.hits.length
  ) {
    const hits = archiveReceipts(result.hits, locale);
    if (hits.replaced) return JSON.stringify({ ...result, hits: hits.values });
    return;
  }
  const projected = archiveReceipts([result], locale);
  if (projected.replaced) return JSON.stringify(projected.values[0]);
}

/** Compatibility for the pretty-printed head or tail emitted by older tool-detail hosts.
 * Only complete archive records can establish a receipt. Keep unrelated preview bytes.
 */
export function projectClippedArchiveWorkerReceipts(
  output: string,
  locale = "en-US",
): string | undefined {
  if (output.length > maxArchiveOutputBytes || outputObject(output, maxArchiveOutputBytes)) return;
  const rows = [...output.matchAll(/^    \{\r?\n([^]*?)^    \}(?=,?\r?$)/gm)]
    .map((match) => ({
      match,
      chunk: archiveToolChunk(outputObject(match[0], maxArchiveOutputBytes)),
    }))
    .filter((entry) => entry.chunk !== undefined);
  const projected = archiveReceipts(
    rows.map((row) => row.chunk),
    locale,
  );
  if (!projected.replaced) return;
  let end = 0;
  let text = "";
  for (const [index, { match, chunk }] of rows.entries()) {
    const next = projected.values[index];
    if (next === chunk) continue;
    text += output.slice(end, match.index) + JSON.stringify(next, null, 2).replace(/^/gm, "    ");
    end = match.index + match[0].length;
  }
  return text + output.slice(end);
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
  if (archive)
    return (
      projectArchiveWorkerReceipts(source.content, locale) ??
      projectClippedArchiveWorkerReceipts(source.content, locale)
    );
  if (!operation) return;
  const replay = !!workerControlAgyName(source.toolName);
  const text = projectWorkerToolResult(source.content, operation, { locale, replay });
  if (text) return text;
  const clippedStatus = projectClippedWorkerStatus(source.content, operation, locale);
  if (clippedStatus) return clippedStatus;
  if (outputObject(source.content, maxArchiveOutputBytes)) return;
  // Excerpts can begin inside a JSON record. Require the full structured field so a reply,
  // title, notice or code sample does not look like a reason solely because of its text.
  const fragments = source.content.matchAll(
    /(?:^…?\s*|[{,]\s*)"(?:reason|repliesReason)"\s*:\s*"([a-z0-9_-]+)"(?=\s*[,}…]|$)/g,
  );
  const reason = [...fragments].map((field) => parseRemoteErrorCode(field[1])).find(Boolean);
  if (reason) return workerDispatchReceiptText(undefined, locale);
}

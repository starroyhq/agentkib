import {
  REMOTE_CONTROL_OUTCOMES as outcomes,
  REMOTE_ERROR_CODES as codes,
  type RemoteErrorCode,
} from "./generated/remote-contract";
import { parseRemoteErrorCode } from "./remote-error";
import { protectPublicContent } from "./public-content-protection";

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

const copies = {
  "zh-CN": {
    unknown: "结果未确认",
    unverified: "状态未确认",
    disconnected: "未连接",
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
    disconnected: "未連線",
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
    disconnected: "Disconnected",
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
    disconnected: "未接続",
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
  describeReason?: (reason: RemoteErrorCode) => string | undefined,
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
  describeReason?: (reason: RemoteErrorCode) => string | undefined,
) {
  const copy = receiptCopy(locale ?? "en-US");
  if (reason === codes.workerSettingsUnavailable) return copy.settingsUnavailable;
  if (reason === codes.codexWaitingForOwner) return copy.waitingForOwner;
  if (reason === codes.sessionUnavailable && describeReason) return copy.disconnected;
  return (
    describeReason?.(reason) ??
    (reason === codes.controlOutcomeUnconfirmed ? copy.unknown : copy.unverified)
  );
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
function projectWorkerStatusResult(
  output: unknown,
  operation: string,
  locale = "en-US",
  describeReason?: (reason: RemoteErrorCode) => string | undefined,
): string | undefined {
  if (!isWorkerStatusOperation(operation)) return;
  const result = outputObject(output, maxArchiveOutputBytes);

  function project(value: Record<string, unknown> | undefined) {
    if (!value) return;
    let changed = false;
    const reasonText = (original: unknown) => {
      const reason = parseRemoteErrorCode(original);
      const en = copies["en-US"];
      const localized = receiptCopy(locale);
      const safeStatus = (
        ["unknown", "unverified", "disconnected", "settingsUnavailable", "waitingForOwner"] as const
      ).find((key) => en[key] === original);
      const text = reason
        ? statusReasonText(reason, locale, describeReason)
        : describeReason && safeStatus
          ? localized[safeStatus]
          : original;
      changed ||= text !== original;
      return text;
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

  return project(result);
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

function archiveReceipts(values: unknown[], locale: string, omitUnbound: boolean) {
  const groups = new Map<string, ArchiveChunk[]>();
  const revisions = new Map<ArchiveChunk, ArchiveChunk>();
  const verified = new Set<ArchiveChunk>();
  for (const value of values) {
    const chunk = archiveToolChunk(value);
    if (!chunk) continue;
    const { tool_result_display: shown, ...rest } = chunk;
    if (chunk.block_type === "tool-result" && typeof shown === "string") {
      verified.add(chunk);
      const display = shown.replace(/^Internal dispatch details omitted\.\n/u, "");
      if (display === chunk.content) continue;
      revisions.set(chunk, {
        ...rest,
        content: display,
        ...(typeof chunk.snippet === "string" && {
          snippet: Array.from(display).slice(0, 500).join(""),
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
    const name = calls.get(id);
    if (!name) continue;
    chunks.forEach((chunk) => verified.add(chunk));
    const operation = workerControlMcpName(name);
    if (!operation) continue;
    const original =
      typeof payload.output === "string" ? payload.output : JSON.stringify(payload.output);
    if (original === undefined) continue;
    const result = projectPublicToolOutput(original, { kind: "worker", operation }, { locale });
    if (!result.changed) continue;
    let remaining = result.text;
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
  if (omitUnbound) {
    const notice = workerReceiptProjectionNotice(locale);
    for (const value of values) {
      const chunk = archiveToolChunk(value);
      if (chunk?.block_type !== "tool-result" || verified.has(chunk)) continue;
      // An old archive may contain authored prose even in a tool-result block. Do
      // not convert or hide that prose simply because its block has other parts.
      if (!inconclusiveResult(chunk.content) && !parseRemoteErrorCode(chunk.content.trim()))
        continue;
      revisions.set(chunk, {
        ...chunk,
        content: notice,
        ...(typeof chunk.snippet === "string" && { snippet: notice }),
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
  omitUnbound = false,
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
    const hits = archiveReceipts(result.hits, locale, omitUnbound);
    if (hits.replaced) return JSON.stringify({ ...result, hits: hits.values });
    return;
  }
  const projected = archiveReceipts([result], locale, omitUnbound);
  if (projected.replaced) return JSON.stringify(projected.values[0]);
}

/** Compatibility for archive details clipped before a client receives the enclosing object. */
function publicArchiveFragment(output: string, locale: string) {
  if (output.length > maxArchiveOutputBytes) return;
  const rows = [...output.matchAll(/^    \{\r?\n([^]*?)^    \}(?=,?\r?$)/gm)]
    .map(([text]) => outputObject(text, maxArchiveOutputBytes))
    .filter(
      (value) =>
        value &&
        (archiveToolChunk(value) ||
          (value.block_type === "text" &&
            typeof value.content === "string" &&
            typeof value.chunk_id === "string" &&
            chunkId.test(value.chunk_id) &&
            typeof value.block_id === "string" &&
            blockId.test(value.block_id))),
    );
  if (!rows.length) return;
  const projected = archiveReceipts(rows, locale, true);
  return JSON.stringify(projected.values, null, 2);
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

export type PublicToolSource =
  | { kind: "ordinary" }
  | { kind: "unverified" }
  | { kind: "worker"; operation: string; replay?: boolean }
  | { kind: "archive" };

type PublicProjectionOptions = {
  locale?: string;
  describeReason?: (reason: RemoteErrorCode) => string | undefined;
  completeness?: "complete" | "fragment";
  home?: string;
  indent?: number;
  requireResult?: boolean;
  onProtectionError?: (error: unknown) => never;
};

function equalResult(left: unknown, right: unknown, depth = 0): boolean {
  if (left === right) return true;
  if (depth > 128) return false;
  if (Array.isArray(left) && Array.isArray(right))
    return (
      left.length === right.length &&
      left.every((value, i) => equalResult(value, right[i], depth + 1))
    );
  const a = record(left);
  const b = record(right);
  return (
    !!a &&
    !!b &&
    Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every((key) => Object.hasOwn(b, key) && equalResult(a[key], b[key], depth + 1))
  );
}

function replayResult(raw: string) {
  const envelope = outputObject(raw, maxArchiveOutputBytes);
  if (!envelope || !("rawOutput" in envelope) || !("contentText" in envelope)) return { raw };
  const structured = outputObject(envelope.rawOutput, maxArchiveOutputBytes);
  const text = outputObject(envelope.contentText, maxArchiveOutputBytes);
  const absent = (value: unknown) => value === null || value === undefined || value === "";
  if (
    (structured && text && !equalResult(structured, text)) ||
    (!structured && !absent(envelope.rawOutput)) ||
    (!text && !absent(envelope.contentText))
  )
    return { ambiguous: true };
  const value = structured ?? text;
  return value ? { raw: JSON.stringify(value) } : { ambiguous: true };
}

// Old index excerpts can start partway through a serialized object or its escaped inner
// JSON. The incomplete value has no trustworthy offset or reference. Recover only a
// complete display title, never copy the unknown remainder of the excerpt.
function fragmentSubject(raw: string): string | undefined {
  const field = /(?:^|[,{}]|\s)"subject"\s*:\s*("(?:[^"\\]|\\.){0,240}")/u;
  const direct = field.exec(raw)?.[1];
  const escaped = /(?:^|[,{}]|\s)\\"subject\\"\s*:\s*(\\"(?:[^\\"]|\\\\.){0,240}\\")/u.exec(
    raw,
  )?.[1];
  try {
    if (direct) return JSON.parse(direct);
    if (escaped) return JSON.parse(JSON.parse('"' + escaped + '"'));
  } catch {
    // A clipped escape is not a complete title.
  }
}

/** Compatibility: Earlier worker list previews can contain complete rows in a clipped result. */
function publicWorkerListFragment(
  output: string,
  locale: string,
  describeReason?: (reason: RemoteErrorCode) => string | undefined,
) {
  if (output.length > maxArchiveOutputBytes) return;
  const rows = [...output.matchAll(/^([ \t]+)\{\r?\n([^]*?)^\1\}(?=,?\r?$)/gm)]
    .map(([item]) => outputObject(item, maxArchiveOutputBytes))
    .filter(
      (item) =>
        item &&
        typeof item.worker === "string" &&
        typeof item.agent === "string" &&
        typeof item.status === "string" &&
        typeof item.session === "string",
    );
  if (!rows.length) return;
  const bounded = JSON.stringify({ paused: false, workers: rows });
  const translated = projectWorkerStatusResult(bounded, "worker_list", locale, describeReason);
  return JSON.stringify(JSON.parse(translated ?? bounded).workers);
}

function inconclusiveResult(raw: string): boolean {
  return (
    /^\s*\.{0,3}(?:…\s*)?[[{]/u.test(raw) ||
    /^\s*…|…\s*$/u.test(raw) ||
    /(?:^|[,{]|\n|…)\s*\\?"(?:accepted|reason|rawOutput|contentText|controlOutcome|deliveryRefusalReason|repliesReason|archive_id|chunk_id|output)"\s*:/u.test(
      raw,
    ) ||
    /\\"(?:rawOutput|contentText|controlOutcome|deliveryRefusalReason|repliesReason|reason)\\"/u.test(
      raw,
    )
  );
}

/** Publish an output once at its source boundary, before shortening it or deriving references.
 * The supplied source identifies the actual call. Contents alone do not confer provenance.
 */
export function projectPublicToolOutput(
  raw: string,
  source: PublicToolSource,
  {
    locale = "en-US",
    describeReason,
    completeness = "complete",
    home,
    indent,
    requireResult = false,
    onProtectionError,
  }: PublicProjectionOptions = {},
) {
  let kind: "structured" | "ordinary" | "omitted" = "ordinary";
  let text = raw;
  let receipt: WorkerDispatchRefusal | undefined;
  function omit() {
    const subject =
      source.kind === "worker" &&
      (source.operation === "worker_list" || source.operation === "worker_review")
        ? fragmentSubject(raw)
        : undefined;
    const copy = receiptCopy(locale);
    const archive = source.kind === "archive" ? publicArchiveFragment(raw, locale) : undefined;
    const list =
      source.kind === "worker" && source.operation === "worker_list"
        ? publicWorkerListFragment(raw, locale, describeReason)
        : undefined;
    const retained = archive ?? list;
    const safe = retained ? protectPublicContent(retained, { home, indent: 2 }).text : undefined;
    text = [copy.projectionNotice, subject, safe].filter(Boolean).join("\n");
    kind = "omitted";
  }
  try {
    if (source.kind === "unverified") {
      omit();
    } else if (source.kind !== "ordinary") {
      const replay = source.kind === "worker" && source.replay ? replayResult(raw) : { raw };
      const valid = replay.raw !== undefined && outputObject(replay.raw, maxArchiveOutputBytes);
      if (
        completeness === "fragment" ||
        replay.ambiguous ||
        (!valid && (requireResult || inconclusiveResult(raw)))
      ) {
        omit();
      } else if (replay.raw !== undefined) {
        if (source.kind === "worker") receipt = refusal(outputObject(replay.raw));
        const semantic =
          source.kind === "archive"
            ? projectArchiveWorkerReceipts(replay.raw, locale, true)
            : receipt
              ? workerDispatchReceiptText(receipt, locale, describeReason, source.operation)
              : projectWorkerStatusResult(replay.raw, source.operation, locale, describeReason);
        text = semantic ?? replay.raw;
        if (semantic !== undefined || valid) kind = "structured";
      }
    }
    const protectedOutput = protectPublicContent(text, {
      home,
      indent: text === raw ? indent : undefined,
    });
    return {
      ...protectedOutput,
      kind,
      source,
      completeness,
      receipt,
      changed: raw !== protectedOutput.text,
    };
  } catch (error) {
    onProtectionError?.(error);
    // A failed structure walk must never fall back to unprotected output.
    return {
      kind: "omitted" as const,
      source,
      completeness,
      receipt: undefined,
      changed: true,
      redacted: true,
      text: workerReceiptProjectionNotice(locale),
    };
  }
}

/** Compatibility: Earlier hosts can return unprojected search chunks. */
export function projectPublicHistoryText(
  source: { agent: string; kind: string; toolName: string | null; content: string },
  options?: PublicProjectionOptions,
) {
  const operation =
    source.kind === "tool-output"
      ? workerHistoryToolName(source.agent, source.toolName)
      : undefined;
  const origin: PublicToolSource =
    source.kind === "tool-output" && continuationArchiveTool(source.toolName)
      ? { kind: "archive" }
      : operation
        ? { kind: "worker", operation, replay: !!workerControlAgyName(source.toolName) }
        : { kind: "ordinary" };
  const projected = projectPublicToolOutput(source.content, origin, options);
  // The stored omission notice is also a projection, even when this client leaves every byte intact.
  const omitted = Object.values(copies).some(
    ({ projectionNotice }) =>
      projected.text === projectionNotice || projected.text.startsWith(projectionNotice + "\n"),
  );
  const referenceable =
    !projected.changed && projected.kind !== "omitted" && (origin.kind === "ordinary" || !omitted);
  return { ...projected, referenceable };
}

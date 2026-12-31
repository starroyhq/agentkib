import {
  DSH_HISTORY_COMMAND_TIMEOUT_MS,
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  RUNTIME_HTTP_REQUEST_TIMEOUT_MS,
  sessionHistoryReadReason,
} from "@agentkib/runtime-protocol";
import { RpcFault } from "./rpc";

export const HISTORY_READ_CLASSES = [
  "retryable-transient",
  "source-changed",
  "source-missing-or-unreadable",
  "scope-revoked",
  "limit-or-cursor",
  "fenced-unproven",
] as const;
export type HistoryReadClass = (typeof HISTORY_READ_CLASSES)[number];

export type HistoryReadClassification = {
  category: HistoryReadClass;
  retryable: boolean;
  action: "after-backoff" | "refresh-source" | "check-access" | "fix-input" | "manual-review";
  reason?: string;
};

const RETRYABLE_TRANSIENT = new Set([
  REMOTE_ERROR_CODES.historyReadFailed,
  REMOTE_ERROR_CODES.operationBusy,
  REMOTE_ERROR_CODES.sessionBusy,
  REMOTE_ERROR_CODES.dshHistoryTimeout,
  REMOTE_ERROR_CODES.dshHistoryUnavailable,
  REMOTE_ERROR_CODES.historyReadTimeout,
]);
const SOURCE_CHANGED = new Set([
  REMOTE_ERROR_CODES.historySourceChanged,
  REMOTE_ERROR_CODES.historySourceOwnerChanged,
  REMOTE_ERROR_CODES.historySourceStale,
  REMOTE_ERROR_CODES.historyOwnerChanged,
]);
const SOURCE_MISSING = new Set([
  REMOTE_ERROR_CODES.historyReadMissing,
  REMOTE_ERROR_CODES.transcriptUnreadable,
  REMOTE_ERROR_CODES.historySourceUnavailable,
]);
const SCOPE_REVOKED = new Set([
  REMOTE_ERROR_CODES.workspaceNotAuthorized,
  REMOTE_ERROR_CODES.accessEnded,
  REMOTE_ERROR_CODES.accessChanged,
  REMOTE_ERROR_CODES.staleBoot,
]);
const LIMIT_OR_CURSOR = new Set([
  REMOTE_ERROR_CODES.staleCursor,
  REMOTE_ERROR_CODES.transcriptCursorStale,
  REMOTE_ERROR_CODES.transcriptCursorInvalid,
  REMOTE_ERROR_CODES.transcriptScanStateLimit,
  REMOTE_ERROR_CODES.historySearchCursorStale,
  REMOTE_ERROR_CODES.historySearchCursorInvalid,
  REMOTE_ERROR_CODES.historySearchInputInvalid,
  REMOTE_ERROR_CODES.historyReferencesTooLarge,
  REMOTE_ERROR_CODES.historyReferenceRangeInvalid,
]);

const CACHE_LIMIT_MESSAGE = "TRANSCRIPT_UNREADABLE: decompressed rollout exceeds the cache limit";

// Compatibility: Map only the fixed legacy transcript messages.
function fixedTranscriptReason(message: string | undefined) {
  switch (message) {
    case "Conversation transcript is no longer available":
      return REMOTE_ERROR_CODES.transcriptUnreadable;
    case CACHE_LIMIT_MESSAGE:
    case "Transcript exceeds the 256 MiB read limit":
      return REMOTE_ERROR_CODES.transcriptScanStateLimit;
  }
}

function errorReason(error: unknown): string | undefined {
  if (error instanceof RpcFault && error.data && typeof error.data === "object") {
    const data = error.data as Record<string, unknown>;
    if (typeof data.reason === "string") return data.reason;
    if (typeof data.detail === "string") return data.detail;
  }
  if (error instanceof Error) {
    if (typeof error.message === "string" && error.message) return error.message;
    if (error.cause) return errorReason(error.cause);
  }
  return typeof error === "string" ? error : undefined;
}

export function classifySessionHistoryError(error: unknown): HistoryReadClassification {
  const detail = error instanceof TranscriptPathChangedError ? error.reason : errorReason(error);
  const reason =
    detail === REMOTE_ERROR_CODES.dshRuntimeOffline
      ? REMOTE_ERROR_CODES.dshHistoryUnavailable
      : (fixedTranscriptReason(detail) ?? detail);
  if (reason && RETRYABLE_TRANSIENT.has(reason as never))
    return { category: "retryable-transient", retryable: true, action: "after-backoff", reason };
  if (reason && SOURCE_CHANGED.has(reason as never))
    return { category: "source-changed", retryable: false, action: "refresh-source", reason };
  if (reason && SOURCE_MISSING.has(reason as never))
    return {
      category: "source-missing-or-unreadable",
      retryable: false,
      action: "refresh-source",
      reason,
    };
  if (reason && SCOPE_REVOKED.has(reason as never))
    return { category: "scope-revoked", retryable: false, action: "check-access", reason };
  if (reason && LIMIT_OR_CURSOR.has(reason as never))
    return { category: "limit-or-cursor", retryable: false, action: "fix-input", reason };
  return {
    category: "fenced-unproven",
    retryable: false,
    action: "manual-review",
    ...(reason && { reason }),
  };
}

export type HistoryReadAttempt = HistoryReadClassification & { attempt: number };
export type ReadSessionHistoryOptions = {
  maxTransparentRetries?: number;
  retryDelayMs?: number | ((attempt: number, classification: HistoryReadClassification) => number);
  sleep?: (milliseconds: number) => Promise<void>;
  onAttempt?: (attempt: HistoryReadAttempt) => void;
};

const sleep = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

// Reserve one second for local history and delivery of the RPC failure to the HTTP caller.
const DSH_HISTORY_RETRY_WINDOW_MS =
  RUNTIME_HTTP_REQUEST_TIMEOUT_MS - DSH_HISTORY_COMMAND_TIMEOUT_MS - 1_000;

export class TranscriptPathChangedError extends Error {
  readonly reason = REMOTE_ERROR_CODES.transcriptCursorStale;

  constructor() {
    super(REMOTE_ERROR_CODES.transcriptCursorInvalid);
  }
}

/** The native reader used a no-wait probe and a full retry could block on the index. */
export class HistoryIndexLockedError extends Error {
  constructor(cause: unknown) {
    super(REMOTE_ERROR_CODES.historyReadFailed, { cause });
  }
}

export class TranscriptCacheLimitError extends Error {
  constructor(cause?: unknown) {
    super(REMOTE_ERROR_CODES.transcriptScanStateLimit, { cause });
  }
}

export function sessionHistoryError(error: unknown): Error {
  if (error instanceof RpcFault || (error instanceof Error && error.name === "AbortError"))
    return error;
  const message = error instanceof Error ? error.message : undefined;
  if (
    error instanceof Error &&
    (sessionHistoryReadReason(message) || message === REMOTE_ERROR_CODES.dshRuntimeOffline)
  )
    return error;
  if (message === CACHE_LIMIT_MESSAGE) return new TranscriptCacheLimitError(error);
  return new Error(fixedTranscriptReason(message) ?? REMOTE_ERROR_CODES.historyReadFailed, {
    cause: error,
  });
}

export async function readSessionHistory<T>(
  read: () => T | Promise<T>,
  options: ReadSessionHistoryOptions = {},
): Promise<T> {
  const maxTransparentRetries = Math.max(0, Math.min(options.maxTransparentRetries ?? 1, 1));
  const wait = options.sleep ?? sleep;
  const dshRetryUntil = performance.now() + DSH_HISTORY_RETRY_WINDOW_MS;
  const hasRetryBudget = (reason: string | undefined) =>
    reason !== REMOTE_ERROR_CODES.dshHistoryUnavailable || performance.now() < dshRetryUntil;
  let attempt = 0;
  while (true) {
    try {
      return await read();
    } catch (error) {
      attempt += 1;
      const classification = classifySessionHistoryError(error);
      options.onAttempt?.({ attempt, ...classification });
      // DSH has already waited up to 15 seconds. Another native wait can outlive the HTTP request.
      if (
        classification.retryable &&
        classification.reason !== REMOTE_ERROR_CODES.dshHistoryTimeout &&
        !(error instanceof HistoryIndexLockedError) &&
        attempt <= maxTransparentRetries &&
        hasRetryBudget(classification.reason)
      ) {
        const delay =
          typeof options.retryDelayMs === "function"
            ? options.retryDelayMs(attempt, classification)
            : (options.retryDelayMs ?? 50);
        if (delay > 0) await wait(delay);
        if (hasRetryBudget(classification.reason)) continue;
      }
      let failure: Error;
      if (error instanceof TranscriptPathChangedError) {
        const { ipc } = REMOTE_ERROR_CONTRACT.transcriptCursorInvalid;
        failure = new RpcFault(ipc.rpcCode, "AgentKib command failed", {
          detail: ipc.detail,
          reason: error.reason,
        });
      } else failure = sessionHistoryError(error);
      Object.assign(failure, {
        historyReadClass: classification.category,
        historyReadAction: classification.action,
        historyReadAttempts: attempt,
      });
      throw failure;
    }
  }
}

export function transcriptOpenError(error: unknown) {
  const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
  return new Error(
    missing ? REMOTE_ERROR_CODES.historyReadMissing : REMOTE_ERROR_CODES.transcriptUnreadable,
    { cause: error },
  );
}

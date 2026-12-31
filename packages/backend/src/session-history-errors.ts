import {
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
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
  REMOTE_ERROR_CODES.devinSourceBusy,
]);
const SOURCE_CHANGED = new Set([
  REMOTE_ERROR_CODES.historySourceChanged,
  REMOTE_ERROR_CODES.historySourceOwnerChanged,
  REMOTE_ERROR_CODES.historySourceStale,
  REMOTE_ERROR_CODES.historyOwnerChanged,
  REMOTE_ERROR_CODES.devinSourceChanged,
]);
const SOURCE_MISSING = new Set([
  REMOTE_ERROR_CODES.historyReadMissing,
  REMOTE_ERROR_CODES.transcriptUnreadable,
  REMOTE_ERROR_CODES.historySourceUnavailable,
  REMOTE_ERROR_CODES.devinSourceUnavailable,
  REMOTE_ERROR_CODES.devinSourceCorrupt,
  REMOTE_ERROR_CODES.devinSourceDenied,
  REMOTE_ERROR_CODES.devinSourceLimit,
  REMOTE_ERROR_CODES.devinSourceRecord,
  REMOTE_ERROR_CODES.devinSourceUnsafe,
  REMOTE_ERROR_CODES.devinSourceUnsupported,
]);
const SCOPE_REVOKED = new Set([
  REMOTE_ERROR_CODES.workspaceNotAuthorized,
  REMOTE_ERROR_CODES.accessEnded,
  REMOTE_ERROR_CODES.accessChanged,
  REMOTE_ERROR_CODES.staleBoot,
]);
const LIMIT_OR_CURSOR = new Set([
  REMOTE_ERROR_CODES.transcriptCursorStale,
  REMOTE_ERROR_CODES.transcriptCursorInvalid,
  REMOTE_ERROR_CODES.transcriptScanStateLimit,
  REMOTE_ERROR_CODES.historySearchCursorStale,
  REMOTE_ERROR_CODES.historySearchCursorInvalid,
  REMOTE_ERROR_CODES.historySearchInputInvalid,
  REMOTE_ERROR_CODES.historyReferencesTooLarge,
]);

function errorReason(error: unknown): string | undefined {
  if (error && typeof error === "object") {
    const value = error as Record<string, unknown>;
    for (const key of ["issue", "reason"]) {
      if (typeof value[key] === "string" && value[key]) return value[key];
    }
  }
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
  const reason = errorReason(error);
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

export class TranscriptPathChangedError extends Error {
  readonly reason = REMOTE_ERROR_CODES.transcriptCursorStale;

  constructor() {
    super(REMOTE_ERROR_CODES.transcriptCursorInvalid);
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
  const reason = sessionHistoryReadReason(error);
  if (reason && error instanceof Error && error.message !== reason)
    return new Error(reason, { cause: error });
  if (error instanceof Error && (reason || message === REMOTE_ERROR_CODES.dshRuntimeOffline))
    return error;
  if (message === "TRANSCRIPT_UNREADABLE: decompressed rollout exceeds the cache limit")
    return new TranscriptCacheLimitError(error);
  if (message === "Transcript exceeds the 256 MiB read limit")
    return new Error(REMOTE_ERROR_CODES.transcriptScanStateLimit, { cause: error });
  return new Error(
    message === "Conversation transcript is no longer available"
      ? REMOTE_ERROR_CODES.transcriptUnreadable
      : REMOTE_ERROR_CODES.historyReadFailed,
    { cause: error },
  );
}

export async function readSessionHistory<T>(
  read: () => T | Promise<T>,
  options: ReadSessionHistoryOptions = {},
): Promise<T> {
  const maxTransparentRetries = Math.max(0, Math.min(options.maxTransparentRetries ?? 1, 1));
  const wait = options.sleep ?? sleep;
  let attempt = 0;
  while (true) {
    try {
      return await read();
    } catch (error) {
      attempt += 1;
      const classification = classifySessionHistoryError(error);
      options.onAttempt?.({ attempt, ...classification });
      if (classification.retryable && attempt <= maxTransparentRetries) {
        const delay =
          typeof options.retryDelayMs === "function"
            ? options.retryDelayMs(attempt, classification)
            : (options.retryDelayMs ?? 50);
        if (delay > 0) await wait(delay);
        continue;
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
        ...(classification.reason && { historyReadReason: classification.reason }),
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

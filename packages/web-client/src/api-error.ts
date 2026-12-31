import {
  parseRemoteErrorCode,
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  REMOTE_REQUEST_PATH,
  sessionHistoryReadReason,
  type RemoteErrorCode,
  type RemoteErrorRetry,
} from "@agentkib/runtime-protocol";

export class ApiError extends Error {
  retryAfterMs?: number;
  unregisteredReason?: true;
  historyClass?: string;
  retryAction?: string;
  controlBinding?: Readonly<Record<string, unknown>>;

  constructor(
    public status: number,
    public code: string,
    public controlOutcome?:
      | typeof REMOTE_CONTROL_OUTCOMES.notDispatched
      | typeof REMOTE_CONTROL_OUTCOMES.unknown,
    public reason?: RemoteErrorCode,
  ) {
    super(code);
  }
}

export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  const header = value?.trim();
  if (!header) return undefined;
  if (/^\d+$/.test(header)) {
    const milliseconds = Number(header) * 1000;
    return Number.isSafeInteger(milliseconds) ? milliseconds : undefined;
  }
  if (!/^\w{3}, \d{2} \w{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(header)) return undefined;
  const deadline = Date.parse(header);
  return Number.isFinite(deadline) ? Math.max(0, deadline - now) : undefined;
}

function historyEventReason(status: number, code: RemoteErrorCode | undefined, reason: unknown) {
  const timeout = REMOTE_ERROR_CONTRACT.runtimeReadTimeout;
  if (status === timeout.http.status && code === timeout.http.reasonFor && reason === timeout.code)
    return timeout.code;
  return status === REMOTE_ERROR_CONTRACT.requestFailed.http.status &&
    code === REMOTE_ERROR_CODES.requestFailed
    ? sessionHistoryReadReason(reason)
    : undefined;
}

export function decodeApiError(
  status: number,
  body: unknown,
  options:
    | string
    | { path?: string; retryAfter?: string | null; defaultCode?: RemoteErrorCode } = {},
): ApiError {
  const {
    path,
    retryAfter,
    defaultCode = REMOTE_ERROR_CODES.requestFailed,
  } = typeof options === "string" ? { path: options } : options;
  const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const rawCode =
    typeof record.code === "string" && record.code.trim()
      ? record.code.trim()
      : typeof record.error === "string" && record.error.trim()
        ? record.error.trim()
        : undefined;
  const rawReason =
    typeof record.reason === "string" && record.reason.trim() ? record.reason.trim() : undefined;
  const code = parseRemoteErrorCode(record.code ?? record.error);
  const outcome = record.controlOutcome;
  const parsedReason =
    path?.replace(/^\//, "").split("?")[0] === REMOTE_REQUEST_PATH.events
      ? historyEventReason(status, code, record.reason)
      : parseRemoteErrorCode(record.reason);
  const error = new ApiError(
    status,
    code ?? defaultCode,
    outcome === REMOTE_CONTROL_OUTCOMES.notDispatched || outcome === REMOTE_CONTROL_OUTCOMES.unknown
      ? outcome
      : undefined,
    parsedReason,
  );
  if (
    (rawCode !== undefined && code === undefined) ||
    (rawReason !== undefined && parsedReason === undefined)
  ) {
    error.unregisteredReason = true;
  }
  if (error.controlOutcome) {
    error.controlBinding = Object.fromEntries(
      ["requestId", "sessionId", "workspaceId", "operation", "runtimeBootId"]
        .filter((key) => Object.hasOwn(record, key))
        .map((key) => [key, record[key]]),
    );
  }
  if (retryAfter != null) error.retryAfterMs = parseRetryAfter(retryAfter);
  if (typeof record.historyClass === "string") error.historyClass = record.historyClass;
  if (typeof record.retryAction === "string") error.retryAction = record.retryAction;
  return error;
}

export type ConversationHistoryFailure = {
  reason: RemoteErrorCode;
  retry: RemoteErrorRetry;
  historyClass?: string;
  unregistered?: true;
};

const historyFailures = new Map<string, ConversationHistoryFailure>(
  Object.values(REMOTE_ERROR_CONTRACT).map(({ code, retry }) => [code, { reason: code, retry }]),
);
const historyReadFailed: ConversationHistoryFailure = {
  reason: REMOTE_ERROR_CONTRACT.historyReadFailed.code,
  retry: REMOTE_ERROR_CONTRACT.historyReadFailed.retry,
};
const unregisteredHistoryFailure: ConversationHistoryFailure = {
  reason: REMOTE_ERROR_CONTRACT.requestFailed.code,
  retry: "unclassified",
  unregistered: true,
};

const historyClassRetry = new Map<string, RemoteErrorRetry>([
  ["retryable-transient", "after-backoff"],
  ["source-changed", "after-refresh"],
  ["source-missing-or-unreadable", "after-refresh"],
  ["scope-revoked", "after-user-action"],
  ["limit-or-cursor", "unclassified"],
  ["fenced-unproven", "unclassified"],
]);

export function conversationHistoryFailure(error: unknown): ConversationHistoryFailure {
  if (error instanceof ApiError) {
    if (error.unregisteredReason) return unregisteredHistoryFailure;
    if (error.historyClass) {
      const code =
        historyEventReason(error.status, parseRemoteErrorCode(error.code), error.reason) ??
        error.code;
      return {
        reason: parseRemoteErrorCode(code) ?? REMOTE_ERROR_CODES.historyReadFailed,
        retry: historyClassRetry.get(error.historyClass) ?? "unclassified",
        historyClass: error.historyClass,
      };
    }
    // Compatibility: Older hosts return the history reason without classification.
    const code =
      historyEventReason(error.status, parseRemoteErrorCode(error.code), error.reason) ??
      error.code;
    if (!code || code === REMOTE_ERROR_CODES.requestFailed) return historyReadFailed;
    return historyFailures.get(code) ?? unregisteredHistoryFailure;
  }
  const code = error instanceof Error ? sessionHistoryReadReason(error.message) : undefined;
  return !code ? historyReadFailed : (historyFailures.get(code) ?? historyReadFailed);
}

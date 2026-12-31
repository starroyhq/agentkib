import {
  decodeReadRefusal,
  HostReadRefusal,
  parseRemoteErrorCode,
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  sessionHistoryReadReason,
  type RemoteErrorCode,
} from "@agentkib/runtime-protocol";
import { RuntimeRequestError } from "../runtime-host";
import { snapshotField } from "./catalog-stream";
import { HttpError, HttpReadRefusal } from "./http-error";
import { unwitnessedReadRefusal } from "./legacy-read-refusal";

export const HISTORY_READ_CLASSES = [
  "retryable-transient",
  "source-changed",
  "source-missing-or-unreadable",
  "scope-revoked",
  "limit-or-cursor",
  "fenced-unproven",
] as const;
export type HistoryReadClass = (typeof HISTORY_READ_CLASSES)[number];

export type HistoryReadFailureProjection = {
  category: HistoryReadClass;
  retry: "after-backoff" | "refresh-source" | "check-access" | "fix-input" | "manual-review";
  reason?: RemoteErrorCode;
};

const historyReadActions = new Set<HistoryReadFailureProjection["retry"]>([
  "after-backoff",
  "refresh-source",
  "check-access",
  "fix-input",
  "manual-review",
]);

const historyFailureClasses = new Map<string, HistoryReadFailureProjection>([
  [
    REMOTE_ERROR_CODES.historyReadFailed,
    { category: "retryable-transient", retry: "after-backoff" },
  ],
  [REMOTE_ERROR_CODES.operationBusy, { category: "retryable-transient", retry: "after-backoff" }],
  [REMOTE_ERROR_CODES.sessionBusy, { category: "retryable-transient", retry: "after-backoff" }],
  [
    REMOTE_ERROR_CODES.dshHistoryTimeout,
    { category: "retryable-transient", retry: "after-backoff" },
  ],
  [
    REMOTE_ERROR_CODES.dshHistoryUnavailable,
    { category: "retryable-transient", retry: "after-backoff" },
  ],
  [REMOTE_ERROR_CODES.devinSourceBusy, { category: "retryable-transient", retry: "after-backoff" }],
  [
    REMOTE_ERROR_CODES.historySourceChanged,
    { category: "source-changed", retry: "refresh-source" },
  ],
  [
    REMOTE_ERROR_CODES.historySourceOwnerChanged,
    { category: "source-changed", retry: "refresh-source" },
  ],
  [REMOTE_ERROR_CODES.historySourceStale, { category: "source-changed", retry: "refresh-source" }],
  [REMOTE_ERROR_CODES.historyOwnerChanged, { category: "source-changed", retry: "refresh-source" }],
  [
    REMOTE_ERROR_CODES.historyReadMissing,
    { category: "source-missing-or-unreadable", retry: "refresh-source" },
  ],
  [
    REMOTE_ERROR_CODES.transcriptUnreadable,
    { category: "source-missing-or-unreadable", retry: "refresh-source" },
  ],
  [
    REMOTE_ERROR_CODES.historySourceUnavailable,
    { category: "source-missing-or-unreadable", retry: "refresh-source" },
  ],
  [REMOTE_ERROR_CODES.devinSourceChanged, { category: "source-changed", retry: "refresh-source" }],
  [
    REMOTE_ERROR_CODES.devinSourceUnavailable,
    { category: "source-missing-or-unreadable", retry: "refresh-source" },
  ],
  [
    REMOTE_ERROR_CODES.devinSourceCorrupt,
    { category: "source-missing-or-unreadable", retry: "refresh-source" },
  ],
  [
    REMOTE_ERROR_CODES.devinSourceDenied,
    { category: "source-missing-or-unreadable", retry: "refresh-source" },
  ],
  [
    REMOTE_ERROR_CODES.devinSourceLimit,
    { category: "source-missing-or-unreadable", retry: "refresh-source" },
  ],
  [
    REMOTE_ERROR_CODES.devinSourceRecord,
    { category: "source-missing-or-unreadable", retry: "refresh-source" },
  ],
  [
    REMOTE_ERROR_CODES.devinSourceUnsafe,
    { category: "source-missing-or-unreadable", retry: "refresh-source" },
  ],
  [
    REMOTE_ERROR_CODES.devinSourceUnsupported,
    { category: "source-missing-or-unreadable", retry: "refresh-source" },
  ],
  [REMOTE_ERROR_CODES.workspaceNotAuthorized, { category: "scope-revoked", retry: "check-access" }],
  [REMOTE_ERROR_CODES.accessEnded, { category: "scope-revoked", retry: "check-access" }],
  [REMOTE_ERROR_CODES.accessChanged, { category: "scope-revoked", retry: "check-access" }],
  [REMOTE_ERROR_CODES.staleBoot, { category: "scope-revoked", retry: "check-access" }],
  [REMOTE_ERROR_CODES.transcriptCursorStale, { category: "limit-or-cursor", retry: "fix-input" }],
  [REMOTE_ERROR_CODES.transcriptCursorInvalid, { category: "limit-or-cursor", retry: "fix-input" }],
  [
    REMOTE_ERROR_CODES.transcriptScanStateLimit,
    { category: "limit-or-cursor", retry: "fix-input" },
  ],
  [
    REMOTE_ERROR_CODES.historySearchCursorStale,
    { category: "limit-or-cursor", retry: "fix-input" },
  ],
  [
    REMOTE_ERROR_CODES.historySearchCursorInvalid,
    { category: "limit-or-cursor", retry: "fix-input" },
  ],
  [
    REMOTE_ERROR_CODES.historySearchInputInvalid,
    { category: "limit-or-cursor", retry: "fix-input" },
  ],
  [
    REMOTE_ERROR_CODES.historyReferencesTooLarge,
    { category: "limit-or-cursor", retry: "fix-input" },
  ],
]);

function serializedHistoryReadFailure(error: unknown): HistoryReadFailureProjection | undefined {
  if (!(error instanceof RuntimeRequestError)) return undefined;
  const category = snapshotField(error.data, "historyClass");
  const retry = snapshotField(error.data, "retryAction");
  if (
    typeof category !== "string" ||
    !(HISTORY_READ_CLASSES as readonly string[]).includes(category) ||
    typeof retry !== "string" ||
    !historyReadActions.has(retry as HistoryReadFailureProjection["retry"])
  )
    return undefined;
  const reason = parseRemoteErrorCode(snapshotField(error.data, "reason"));
  return {
    category: category as HistoryReadClass,
    retry: retry as HistoryReadFailureProjection["retry"],
    ...(reason && { reason }),
  };
}

export function classifyHistoryReadReason(reason: unknown): HistoryReadFailureProjection {
  if (typeof reason === "string") {
    const classified = historyFailureClasses.get(reason);
    if (classified) return { ...classified, reason: reason as RemoteErrorCode };
  }
  return { category: "fenced-unproven", retry: "manual-review" };
}

export function witnessedReadRefusal(error: unknown): HttpError | undefined {
  if (error instanceof HttpError) return error;
  const refusal =
    error instanceof HostReadRefusal
      ? error.refusal
      : error instanceof RuntimeRequestError
        ? decodeReadRefusal(error.data)
        : undefined;
  return refusal ? new HttpReadRefusal(refusal) : undefined;
}

export function protectedReadRefusal(error: unknown): HttpError | undefined {
  return witnessedReadRefusal(error) ?? unwitnessedReadRefusal(error);
}

// A missing or unrecognized operation keeps the mutation's unknown-outcome timeout.
const runtimeReads = new Set([
  "capabilities",
  "catalog",
  "catalog-scope",
  "context",
  "desktop-events",
  "devin-options",
  "diff",
  "dsh-options",
  "events",
  "goal",
  "live",
  "provider-options",
  "provider-validate-control",
  "provider-workspace-resources",
  "queue-list",
  "read-state",
  "receipt",
  "resources",
  "resume-command",
  "session-directory",
  "session-image",
  "settings-state",
  "subagent-events",
  "subagents",
  "usage",
]);

export function runtimeRequestDeadline(operation: unknown, error: RemoteErrorCode) {
  if (
    error === REMOTE_ERROR_CODES.outcomeUnknown &&
    typeof operation === "string" &&
    runtimeReads.has(operation)
  ) {
    const timeout = REMOTE_ERROR_CONTRACT.runtimeReadTimeout;
    return { status: timeout.http.status, error: timeout.http.reasonFor, reason: timeout.code };
  }
  return {
    status: REMOTE_ERROR_CONTRACT.outcomeUnknown.http.overrides.runtimeResponseTimedOut,
    error,
  };
}

const historyFailures = new Map<RemoteErrorCode, number>(
  [
    REMOTE_ERROR_CONTRACT.historySourceStale,
    REMOTE_ERROR_CONTRACT.historySearchCursorStale,
    REMOTE_ERROR_CONTRACT.historySourceChanged,
    REMOTE_ERROR_CONTRACT.historySourceOwnerChanged,
    REMOTE_ERROR_CONTRACT.historyOwnerChanged,
    REMOTE_ERROR_CONTRACT.historySourceUnavailable,
    REMOTE_ERROR_CONTRACT.historySearchDisabled,
    REMOTE_ERROR_CONTRACT.historySearchCacheUnavailable,
    REMOTE_ERROR_CONTRACT.historySearchCursorInvalid,
    REMOTE_ERROR_CONTRACT.historyReferenceRangeInvalid,
    REMOTE_ERROR_CONTRACT.historyReferencesTooLarge,
    REMOTE_ERROR_CONTRACT.historySearchInputInvalid,
  ].map(({ code, http }) => [code, http.status]),
);

export function historyReadFailure(error: unknown) {
  const detail =
    error instanceof RuntimeRequestError ? snapshotField(error.data, "detail") : undefined;
  const serialized = serializedHistoryReadFailure(error);
  const code = parseRemoteErrorCode(
    snapshotField(error instanceof RuntimeRequestError ? error.data : undefined, "reason") ??
      detail ??
      (error instanceof Error ? error.message : undefined),
  );
  const status = code ? historyFailures.get(code) : undefined;
  if (serialized) {
    return {
      status: status ?? REMOTE_ERROR_CONTRACT.requestFailed.http.status,
      code: code ?? REMOTE_ERROR_CODES.historyReadFailed,
      reason: serialized.reason ?? code ?? REMOTE_ERROR_CODES.historyReadFailed,
      ...serialized,
    };
  }
  if (!code || status === undefined) return undefined;
  const classification = classifyHistoryReadReason(code);
  return { status, code, reason: code, ...classification };
}

const readStateFailures = {
  [REMOTE_ERROR_CODES.workspaceNotAuthorized]: [403, REMOTE_ERROR_CODES.workspaceNotAuthorized],
  [REMOTE_ERROR_CODES.readStateConflictDetail]: [409, REMOTE_ERROR_CODES.readStateConflict],
  [REMOTE_ERROR_CODES.readStateUnavailableDetail]: [503, REMOTE_ERROR_CODES.readStateUnavailable],
  [REMOTE_ERROR_CODES.readStateUnsupportedDetail]: [404, REMOTE_ERROR_CODES.readStateUnsupported],
} as const;

export function readStateFailure(error: unknown) {
  const detail =
    error instanceof RuntimeRequestError ? snapshotField(error.data, "detail") : undefined;
  const code = typeof detail === "string" ? detail : error instanceof Error ? error.message : "";
  return Object.hasOwn(readStateFailures, code)
    ? readStateFailures[code as keyof typeof readStateFailures]
    : undefined;
}

export function runtimeReadDetail(error: unknown) {
  const detail =
    error instanceof RuntimeRequestError ? snapshotField(error.data, "detail") : undefined;
  return detail ?? (error instanceof Error ? error.message : undefined);
}

// Call only after verifying that the caller can still read the target session.
export function sessionEventsFailure(error: unknown, hasCursor: boolean) {
  const detail = runtimeReadDetail(error);
  const serialized = serializedHistoryReadFailure(error);
  if (serialized) {
    const reason =
      serialized.reason ??
      parseRemoteErrorCode(
        snapshotField(error instanceof RuntimeRequestError ? error.data : undefined, "reason"),
      ) ??
      parseRemoteErrorCode(detail) ??
      REMOTE_ERROR_CODES.historyReadFailed;
    const { code, http } = REMOTE_ERROR_CONTRACT.requestFailed;
    return { status: http.status, code, reason, ...serialized };
  }
  if (detail === REMOTE_ERROR_CODES.operationBusy) {
    const { code, http } = REMOTE_ERROR_CONTRACT.operationBusy;
    return { status: http.status, code, reason: code, ...classifyHistoryReadReason(code) };
  }
  if (hasCursor && detail === REMOTE_ERROR_CODES.transcriptCursorStale) {
    const { code, http } = REMOTE_ERROR_CONTRACT.staleCursor;
    return { status: http.status, code, reason: code, ...classifyHistoryReadReason(code) };
  }

  const movedTranscript =
    hasCursor &&
    detail === REMOTE_ERROR_CODES.transcriptCursorInvalid &&
    error instanceof RuntimeRequestError &&
    snapshotField(error.data, "reason") === REMOTE_ERROR_CODES.transcriptCursorStale;
  const recognizedReason = movedTranscript
    ? REMOTE_ERROR_CODES.transcriptCursorStale
    : detail === REMOTE_ERROR_CODES.dshRuntimeOffline
      ? REMOTE_ERROR_CODES.dshHistoryUnavailable
      : sessionHistoryReadReason(detail);
  const reason = recognizedReason ?? REMOTE_ERROR_CODES.historyReadFailed;
  const classification = recognizedReason
    ? classifyHistoryReadReason(recognizedReason)
    : { category: "fenced-unproven" as const, retry: "manual-review" as const };
  const { code, http } = REMOTE_ERROR_CONTRACT.requestFailed;
  return { status: http.status, code, reason, ...classification };
}

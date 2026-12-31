import { REMOTE_ERROR_CONTRACT } from "./generated/remote-contract";

const historyReadErrors = [
  REMOTE_ERROR_CONTRACT.staleCursor,
  REMOTE_ERROR_CONTRACT.transcriptCursorStale,
  REMOTE_ERROR_CONTRACT.transcriptCursorInvalid,
  REMOTE_ERROR_CONTRACT.transcriptUnreadable,
  REMOTE_ERROR_CONTRACT.transcriptScanStateLimit,
  REMOTE_ERROR_CONTRACT.historyReadFailed,
  REMOTE_ERROR_CONTRACT.sessionBusy,
  REMOTE_ERROR_CONTRACT.operationBusy,
  REMOTE_ERROR_CONTRACT.historyReadMissing,
  REMOTE_ERROR_CONTRACT.historySourceChanged,
  REMOTE_ERROR_CONTRACT.historySourceOwnerChanged,
  REMOTE_ERROR_CONTRACT.historySourceStale,
  REMOTE_ERROR_CONTRACT.historyOwnerChanged,
  REMOTE_ERROR_CONTRACT.historySourceUnavailable,
  REMOTE_ERROR_CONTRACT.workspaceNotAuthorized,
  REMOTE_ERROR_CONTRACT.accessEnded,
  REMOTE_ERROR_CONTRACT.accessChanged,
  REMOTE_ERROR_CONTRACT.staleBoot,
  REMOTE_ERROR_CONTRACT.transcriptCursorStale,
  REMOTE_ERROR_CONTRACT.transcriptCursorInvalid,
  REMOTE_ERROR_CONTRACT.historySearchCursorStale,
  REMOTE_ERROR_CONTRACT.historySearchCursorInvalid,
  REMOTE_ERROR_CONTRACT.historySearchInputInvalid,
  REMOTE_ERROR_CONTRACT.historyReferencesTooLarge,
  REMOTE_ERROR_CONTRACT.historyReferenceRangeInvalid,
  REMOTE_ERROR_CONTRACT.dshHistoryTimeout,
  REMOTE_ERROR_CONTRACT.dshHistoryUnavailable,
  REMOTE_ERROR_CONTRACT.antigravityAcpDisabled,
  REMOTE_ERROR_CONTRACT.devinSourceBusy,
  REMOTE_ERROR_CONTRACT.devinSourceChanged,
  REMOTE_ERROR_CONTRACT.devinSourceCorrupt,
  REMOTE_ERROR_CONTRACT.devinSourceDenied,
  REMOTE_ERROR_CONTRACT.devinSourceLimit,
  REMOTE_ERROR_CONTRACT.devinSourceRecord,
  REMOTE_ERROR_CONTRACT.devinSourceUnavailable,
  REMOTE_ERROR_CONTRACT.devinSourceUnsafe,
  REMOTE_ERROR_CONTRACT.devinSourceUnsupported,
] as const;

export type SessionHistoryReadReason = (typeof historyReadErrors)[number]["code"];

export function sessionHistoryReadReason(value: unknown): SessionHistoryReadReason | undefined {
  const candidates =
    typeof value === "string"
      ? [value]
      : value && typeof value === "object"
        ? [
            (value as { message?: unknown }).message,
            (value as { reason?: unknown }).reason,
            (value as { issue?: unknown }).issue,
          ]
        : [];
  return historyReadErrors.find(({ code }) => candidates.includes(code))?.code;
}

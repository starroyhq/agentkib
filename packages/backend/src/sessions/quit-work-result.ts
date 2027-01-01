import {
  parseRemoteErrorCode,
  REMOTE_ERROR_CODES,
  type RemoteErrorCode,
} from "@agentkib/runtime-protocol";

export type NoteQuitWorkReason = (reason: RemoteErrorCode) => void;
export type QuitWorkReportOutcome = "continued" | "not-continued" | "unknown";

export function quitWorkReason(value: unknown): RemoteErrorCode | undefined {
  return parseRemoteErrorCode(value instanceof Error ? value.message : value);
}

export function codexQuitConfirmationReason(reason: RemoteErrorCode | undefined) {
  switch (reason) {
    case REMOTE_ERROR_CODES.nativeCollaborationModesUnavailable:
      return REMOTE_ERROR_CODES.modelUnverified;
    case REMOTE_ERROR_CODES.accountUnavailable:
    case REMOTE_ERROR_CODES.accountRestricted:
    case REMOTE_ERROR_CODES.modelUnverified:
    case REMOTE_ERROR_CODES.codexOwnerCheckUnavailable:
    case REMOTE_ERROR_CODES.sessionRetiring:
      return reason;
  }
}

export function quitWorkBlocked<T>(
  result: T,
  note: NoteQuitWorkReason | undefined,
  reason: RemoteErrorCode,
): T {
  note?.(reason);
  return result;
}

export function quitWorkReportSummary(
  outcome: QuitWorkReportOutcome,
  upgrade: boolean,
  reason?: RemoteErrorCode,
) {
  const result = {
    continued: "AgentKib has started a continuation in the same session.",
    "not-continued": "AgentKib did not start a continuation.",
    unknown: "AgentKib could not confirm whether a continuation started.",
  }[outcome];
  const detail = reason
    ? ` ${outcome === "continued" ? "Queue restoration" : "Continuation"}: ${reason}.`
    : "";
  return `its turn was interrupted ${upgrade ? "by an AgentKib upgrade" : "when AgentKib quit"}. ${result}${detail}`;
}

export function quitWorkReportMetadata(
  outcome: QuitWorkReportOutcome,
  upgrade: boolean,
  reason?: RemoteErrorCode,
) {
  return {
    interruptedBy: upgrade ? "upgrade" : "quit",
    ...(reason && { [outcome === "continued" ? "queueRestoreReason" : "reason"]: reason }),
  };
}

import { ApiError, REMOTE_ERROR_CODES, type WebClient } from "@agentkib/web-client";
import { registeredSessionQueue } from "../../agents/session-queue";
import { isBusyRead } from "../../session-read-retry";
import { revokeQueueReadAuthority, revokeQueueReadEvidence } from "./queue-read-order";

export function isReleasedQueueRead(error: unknown) {
  return (
    error instanceof ApiError &&
    error.status === 409 &&
    (error.code === REMOTE_ERROR_CODES.sessionReleased ||
      error.reason === REMOTE_ERROR_CODES.sessionReleased)
  );
}

export function isQueueBindingRefusal(
  reason: string | undefined,
  providerReasons?: readonly string[],
) {
  return (
    reason !== undefined &&
    (reason === REMOTE_ERROR_CODES.accessChanged ||
      reason === REMOTE_ERROR_CODES.accessEnded ||
      reason === REMOTE_ERROR_CODES.workspaceNotAuthorized ||
      reason === REMOTE_ERROR_CODES.permissionDenied ||
      reason === REMOTE_ERROR_CODES.sessionWorkspaceMismatch ||
      reason === REMOTE_ERROR_CODES.sessionUnavailable ||
      reason === "session-archived" ||
      providerReasons?.includes(reason) === true)
  );
}

export function isQueueAuthorityFailure(error: unknown, providerReasons?: readonly string[]) {
  return (
    error instanceof ApiError &&
    (error.status === 401 ||
      error.status === 403 ||
      isQueueBindingRefusal(error.code, providerReasons) ||
      isQueueBindingRefusal(error.reason, providerReasons))
  );
}

export function revokeQueueReadAfterAuthorityFailure(
  client: WebClient,
  sessionId: string,
  agent: string | undefined,
  error: unknown,
) {
  if (
    isReleasedQueueRead(error) ||
    isQueueAuthorityFailure(error, registeredSessionQueue(agent)?.readBindingRefusals)
  ) {
    revokeQueueReadEvidence(client, sessionId);
    revokeQueueReadAuthority(client, sessionId);
  }
}

// A rejected capability query cannot vouch for an existing list. Unregistered
// client refusals lose evidence too, while transient read failures keep it.
export function revokeQueueReadAfterCapabilityFailure(
  client: WebClient,
  sessionId: string,
  agent: string,
  error: unknown,
) {
  if (
    error instanceof ApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429 &&
    !isBusyRead(error)
  ) {
    revokeQueueReadEvidence(client, sessionId);
    if (
      isReleasedQueueRead(error) ||
      isQueueAuthorityFailure(error, registeredSessionQueue(agent)?.readBindingRefusals)
    ) {
      revokeQueueReadAuthority(client, sessionId);
    }
    return;
  }
  revokeQueueReadAfterAuthorityFailure(client, sessionId, agent, error);
}

/**
 * A failed Codex turn ends with the CLI's own error text. The app-server reports it as the
 * turn's `error` (`TurnError {message, additionalDetails}`) and the rollout keeps it in
 * `task_complete.error {message}`; both become the same conversation row.
 */
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { sanitizeSessionText } from "../../session-handoff";

type JsonObject = Record<string, unknown>;
export const CODEX_TURN_START_REJECTED = REMOTE_ERROR_CODES.codexTurnStartRejected;
const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const ACCOUNT_MODEL_REJECTED = "model_not_in_accessible_catalog";

export function codexTurnStartRefusal(
  { sessionId, requestId }: { sessionId: string; requestId: string },
  runtimeBootId: string,
  message: string,
) {
  const reason = CODEX_TURN_START_REJECTED;
  const nativeError = sanitizeSessionText(message, { value: 0 }).trim().slice(0, 4096);
  return {
    accepted: false,
    completed: false,
    controlOutcome: "not-dispatched",
    reason,
    nativeError,
    // The Project Agent's send tool reports the existing error string.
    error: nativeError ? `${reason}: ${nativeError}` : reason,
    sessionId,
    requestId,
    runtimeBootId,
  };
}

export function codexAccountModelRejection(value: unknown, ...legacyText: unknown[]): boolean {
  const data = isObject(value) ? value : undefined;
  const nested = isObject(data?.error) ? data.error : undefined;
  // A specific native subreason outranks the broader error code. If both layers
  // provide a subreason, require them to agree about what was rejected.
  const reasons = [data?.subreason, nested?.subreason].filter((part) => part != null);
  if (reasons.length) return reasons.every((part) => part === ACCOUNT_MODEL_REJECTED);
  const codes = [data?.code, nested?.code].filter((part) => part != null);
  if (codes.length) return codes.every((part) => part === ACCOUNT_MODEL_REJECTED);
  // Native TurnError's modelNotFound remains broader than this explicit subtype.
  if (data?.codexErrorInfo != null && data.codexErrorInfo !== "modelNotFound") return false;
  // Compatibility: Some App Server releases carry the catalog marker only in the failure text.
  return legacyText.some(
    (part) => typeof part === "string" && part.trim() === ACCOUNT_MODEL_REJECTED,
  );
}

export function codexTurnAccountModelRejected(error: unknown): boolean {
  return (
    isObject(error) &&
    codexAccountModelRejection(
      error,
      error.message,
      error.additionalDetails ?? error.additional_details,
    )
  );
}

/** A contradictory packet contributes no explicit refusal. Other packets can still supply one. */
export function codexTurnRefusalEvidence(error: unknown): number {
  if (!isObject(error)) return 0;
  if (codexTurnAccountModelRejected(error)) return 1;
  const nested = isObject(error.error) ? error.error : undefined;
  const parts = [
    error.subreason,
    nested?.subreason,
    error.code,
    nested?.code,
    error.message,
    error.additionalDetails ?? error.additional_details,
  ];
  return parts.some((part) => typeof part === "string" && part.trim() === ACCOUNT_MODEL_REJECTED)
    ? 2
    : 0;
}

export type CodexTurnFailure = { text: string };

export function codexTurnFailure(error: unknown): CodexTurnFailure | null {
  const text = codexErrorText(error);
  return text ? { text } : null;
}

export function codexCompletionError(turn: JsonObject, reported: CodexTurnFailure | null) {
  const failed = turn.status === "failed" || (turn.status === "completed" && turn.error != null);
  const failure = failed && (codexTurnFailure(turn.error) ?? reported);
  return failure && typeof turn.id === "string" && turn.id
    ? { event: codexTurnErrorEvent(turn.id, failure.text, new Date().toISOString()) }
    : undefined;
}

/** The message, then the detail when that adds anything. */
export function codexErrorText(error: unknown): string | null {
  if (!isObject(error)) return null;
  if (codexTurnAccountModelRejected(error)) return REMOTE_ERROR_CODES.accountRestricted;
  const message = typeof error.message === "string" ? error.message.trim() : "";
  const raw = error.additionalDetails ?? error.additional_details;
  const detail = typeof raw === "string" ? raw.trim() : "";
  const text =
    detail && detail !== message ? (message ? `${message}\n${detail}` : detail) : message;
  return text || null;
}

/** The row for a failed turn, the last of that turn. */
export function codexTurnErrorEvent(turnId: string, text: string, timestamp: string | null) {
  const characters = [...text];
  return {
    id: `codex-turn-error:${turnId}`,
    kind: "agent-message" as const,
    turn_id: turnId,
    timestamp,
    content: characters.slice(0, 32768).join(""),
    tool_name: null,
    tool_status: null,
    duration_ms: null,
    attachment_count: 0,
    truncated: characters.length > 32768,
    // Codex wrote this text, not the model; clients show it as written.
    cli_output: true as const,
  };
}

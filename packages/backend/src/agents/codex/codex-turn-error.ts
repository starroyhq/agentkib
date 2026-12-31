/**
 * A failed Codex turn ends with the CLI's own error text. The app-server reports it as the
 * turn's `error` (`TurnError {message, additionalDetails}`) and the rollout keeps it in
 * `task_complete.error {message}`; both become the same conversation row.
 */
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import {
  codexAccountModelRejectionDetails,
  codexAccountModelRejectionText,
} from "./codex-account-model-access";

type JsonObject = Record<string, unknown>;
export const CODEX_TURN_START_REJECTED = REMOTE_ERROR_CODES.codexTurnStartRejected;
const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function codexTurnAccountModelRejected(error: unknown): boolean {
  return (
    isObject(error) &&
    (codexAccountModelRejectionDetails(error) ||
      codexAccountModelRejectionText(error.message) ||
      codexAccountModelRejectionText(error.additionalDetails ?? error.additional_details))
  );
}

export type CodexTurnFailure = { text: string; accountModelRejected: boolean };

export function codexTurnFailure(error: unknown): CodexTurnFailure | null {
  const text = codexErrorText(error);
  return text ? { text, accountModelRejected: codexTurnAccountModelRejected(error) } : null;
}

export function codexCompletionError(turn: JsonObject, reported: CodexTurnFailure | null) {
  const failed = turn.status === "failed" || (turn.status === "completed" && turn.error != null);
  const failure = failed && (codexTurnFailure(turn.error) ?? reported);
  return failure && typeof turn.id === "string" && turn.id
    ? {
        event: codexTurnErrorEvent(turn.id, failure.text, new Date().toISOString()),
        ...(failure.accountModelRejected && { accountModelRejected: true as const }),
      }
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

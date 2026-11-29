import { frameOrigin } from "./claude-frame-policy";
import { object, type JsonObject } from "./claude-managed-io";
import type { ClaudeRunnerTerminalResult } from "./claude-managed-runner";

const interruptedReasons = [
  "aborted",
  "aborted_streaming",
  "aborted_tools",
  "cancelled",
  "interrupted",
];
const failureResults = [
  "success", // The CLI also uses this subtype for a rejected API request with is_error: true.
  "error_during_execution",
  "error_max_turns",
  "error_max_budget_usd",
  "error_max_structured_output_retries",
];

export function interruptedClaudeResult(frame: JsonObject): boolean {
  return interruptedReasons.includes(frame.terminal_reason);
}

export function unsuccessfulClaudeResult(frame: JsonObject, unsteeredHostTurn?: string): boolean {
  if (unsteeredHostTurn) {
    const { user_message_uuid: id, user_message_uuids: ids } = frame;
    if (id != null && id !== unsteeredHostTurn) return false;
    if (ids != null && (!Array.isArray(ids) || ids.length !== 1 || ids[0] !== unsteeredHostTurn))
      return false;
  }
  return (
    frameOrigin(frame).kind === "main" &&
    ((frame.is_error === true && failureResults.includes(frame.subtype)) ||
      (frame.is_error === false && frame.subtype === "success" && interruptedClaudeResult(frame)))
  );
}

export function claudeResultDetails(
  frame: JsonObject,
): Omit<ClaudeRunnerTerminalResult, "turnId" | "steeringIds"> {
  return {
    success:
      frame.is_error !== true &&
      frame.subtype === "success" &&
      (frame.terminal_reason === undefined || frame.terminal_reason === "completed"),
    subtype: typeof frame.subtype === "string" ? frame.subtype : "unknown",
    terminalReason: typeof frame.terminal_reason === "string" ? frame.terminal_reason : null,
    usage: object(frame.usage) ? structuredClone(frame.usage) : null,
    modelUsage: object(frame.modelUsage) ? structuredClone(frame.modelUsage) : null,
    costUsd:
      typeof frame.total_cost_usd === "number" &&
      Number.isFinite(frame.total_cost_usd) &&
      frame.total_cost_usd >= 0
        ? frame.total_cost_usd
        : null,
  };
}

export function claudeResultError(frame: JsonObject) {
  return {
    detail: Array.isArray(frame.errors)
      ? frame.errors.filter((item: unknown) => typeof item === "string").join("; ")
      : "",
    status: Number.isSafeInteger(frame.api_error_status) ? Number(frame.api_error_status) : null,
  };
}

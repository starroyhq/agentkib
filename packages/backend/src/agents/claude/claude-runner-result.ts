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

export function claudeFrameMatchesHostInput(frame: JsonObject, turnId: string): boolean {
  const { user_message_uuid: input, user_message_uuids: inputs } = frame;
  return (
    (input == null || input === turnId) &&
    (inputs == null || (Array.isArray(inputs) && inputs.length === 1 && inputs[0] === turnId))
  );
}

export function unsuccessfulClaudeResult(frame: JsonObject, unsteeredHostTurn?: string): boolean {
  return (
    (!unsteeredHostTurn || claudeFrameMatchesHostInput(frame, unsteeredHostTurn)) &&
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

export function claudeResultObservation(
  frame: JsonObject,
  turnId: string,
  lastAgentItem: Record<string, unknown> | null,
  partialReply: Record<string, unknown> | null,
) {
  const item =
    partialReply?.turn_id === turnId
      ? partialReply
      : lastAgentItem?.turn_id === turnId
        ? lastAgentItem
        : null;
  return {
    durationMs:
      frame.type === "result" && Number.isSafeInteger(frame.duration_ms) && frame.duration_ms >= 0
        ? frame.duration_ms
        : null,
    ...(typeof item?.id === "string" ? { itemId: item.id } : {}),
    ...(typeof item?.content === "string" && item.cli_output !== true
      ? { replyText: item.content }
      : {}),
  };
}

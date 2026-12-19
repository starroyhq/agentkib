const PROMPT_STOP_REASONS = new Set([
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
]);

export function isAcpPromptStopReason(value: unknown): value is string {
  return typeof value === "string" && PROMPT_STOP_REASONS.has(value);
}

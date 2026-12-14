type JsonRecord = Record<string, unknown>;

export function textUpdate(update: JsonRecord): string | null {
  if (
    update.sessionUpdate !== "agent_message_chunk" ||
    !isRecord(update.content) ||
    update.content.type !== "text" ||
    typeof update.content.text !== "string"
  )
    return null;
  return update.content.text;
}

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const promptStopReasons = new Set([
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
]);

export function isAntigravityPromptEnd(result: unknown) {
  return (
    isRecord(result) &&
    typeof result.stopReason === "string" &&
    promptStopReasons.has(result.stopReason)
  );
}

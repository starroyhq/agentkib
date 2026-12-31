import { verifiedNativeJsonlTail } from "./native-jsonl-tail";

export function claudePromptRecorded(file: string, nativeId: string, requestId: string): boolean {
  return matchingRow(file, requestId, (row) => {
    const message = record(row.message);
    return (
      row.type === "user" &&
      row.sessionId === nativeId &&
      row.uuid === requestId &&
      row.isMeta !== true &&
      row.isSidechain !== true &&
      row.isCompactSummary !== true &&
      message?.role === "user" &&
      (!Array.isArray(message.content) ||
        !message.content.some((block) => record(block)?.type === "tool_result"))
    );
  });
}

export function codexPromptRecorded(
  file: string,
  nativeId: string,
  requestId: string,
  expectedTurn?: string,
): boolean {
  return codexPromptEvidence(file, nativeId, requestId, expectedTurn) === "matched";
}

/** The retained rollout can show a positive match or a concrete conflict, not prove absence. */
export function codexPromptEvidence(
  file: string,
  nativeId: string,
  requestId: string,
  expectedTurn?: string,
) {
  let matched: string | undefined;
  for (const line of verifiedNativeJsonlTail(file)) {
    const row = matchingJsonlRecord(line, requestId);
    const event = record(row?.payload);
    const item = record(event?.item);
    if (
      row?.type !== "event_msg" ||
      event?.type !== "item_completed" ||
      event.thread_id !== nativeId ||
      item?.type !== "UserMessage" ||
      item.client_id !== requestId
    )
      continue;
    if (
      typeof event.turn_id !== "string" ||
      !event.turn_id ||
      (expectedTurn !== undefined && event.turn_id !== expectedTurn) ||
      (matched !== undefined && matched !== event.turn_id)
    )
      return "conflict";
    matched = event.turn_id;
  }
  return matched === undefined ? "missing" : "matched";
}

export function codexStopRecorded(file: string, turnId: string): boolean {
  return matchingRow(file, turnId, (row) => {
    const event = record(row.payload);
    return (
      row.type === "event_msg" &&
      event?.type === "turn_aborted" &&
      event.turn_id === turnId &&
      event.reason === "interrupted"
    );
  });
}

function matchingRow(
  file: string,
  id: string,
  matches: (row: Record<string, unknown>) => boolean,
): boolean {
  return verifiedNativeJsonlTail(file).some((line) => {
    const row = matchingJsonlRecord(line, id);
    return row !== undefined && matches(row);
  });
}

function matchingJsonlRecord(line: string, id: string) {
  if (!line.includes(id)) return;
  try {
    return record(JSON.parse(line));
  } catch {
    // A malformed row provides no evidence.
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

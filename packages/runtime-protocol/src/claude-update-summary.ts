import type { SessionStreamEvent } from "./index";
import { REMOTE_CONVERSATION_CLAUDE_UPDATES } from "./generated/remote-contract";

function includesSummary(row: unknown): boolean {
  return (
    row !== null &&
    typeof row === "object" &&
    REMOTE_CONVERSATION_CLAUDE_UPDATES.eventField in row &&
    row[REMOTE_CONVERSATION_CLAUDE_UPDATES.eventField] === true
  );
}

function withoutSummaries(value: unknown): unknown {
  return Array.isArray(value) && value.some(includesSummary)
    ? value.filter((row) => !includesSummary(row))
    : value;
}

// Legacy history clients receive the underlying page without the optional summaries.
export function withoutClaudeUpdateSummaries<T>(value: T): T {
  if (!value || typeof value !== "object" || !("events" in value)) return value;
  const events = withoutSummaries(value.events);
  return events === value.events ? value : { ...value, events };
}

export function claudeUpdateSummariesRequested(query: URLSearchParams): boolean {
  const { query: key, queryValue } = REMOTE_CONVERSATION_CLAUDE_UPDATES;
  const values = query.getAll(key);
  return values.length === 1 && values[0] === queryValue;
}

export function requestClaudeUpdateSummaries(query: URLSearchParams): void {
  const { query: key, queryValue } = REMOTE_CONVERSATION_CLAUDE_UPDATES;
  query.set(key, queryValue);
}

// Legacy streams retain the original cursor even for an omitted summary row.
export function withoutClaudeUpdateStreamSummary(event: SessionStreamEvent): SessionStreamEvent {
  if (event.type === "item-upsert" && includesSummary(event.payload)) {
    // Cursors and sequence numbers are shared across subscribers. An empty
    // invalidation preserves delivery/acknowledgement without touching state.
    return { ...event, type: "invalidate", payload: { domains: [] } };
  }
  if (event.type !== "snapshot") return event;
  const items = withoutSummaries(event.payload.items);
  return items === event.payload.items ? event : { ...event, payload: { ...event.payload, items } };
}

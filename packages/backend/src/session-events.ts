import {
  SESSION_HISTORY_LIMITS,
  type ConversationBlockIdentity,
  type ConversationCompactionTrigger,
  type ConversationEventKind,
  type ConversationQuestionnaire,
  type ConversationSentAttachment,
  type ConversationToolDetail,
  type ConversationTurnMeta,
} from "@agentkib/runtime-protocol";
import { sessionTitle } from "./agents/codex/codex-sessions";
import { MAX_MESSAGE_BYTES, toolStatus, truncateUtf8 } from "./session-event-values";
import { jsonTimestamp } from "./session-history";
export { MAX_MESSAGE_BYTES, toolStatus, truncateUtf8 };
export const MAX_PAGE_BYTES: number = SESSION_HISTORY_LIMITS.pageBytes;
export const MAX_LINE_BYTES = 4 * 1024 * 1024;
export type CompatibleFormat = "open-claw" | "hermes" | "grok-build";
export type HistoryFormat = CompatibleFormat | "codex" | "claude-code";
export interface ConversationImage {
  id: string;
  mimeType?: string;
  name?: string;
}
export interface ConversationEvent {
  id: string;
  /** Verified request UUID when a native user message has a different row ID. */
  clientUserMessageId?: string;
  /** Internal rollout proof consumed by the managed Codex reader. */
  codexManagedMessage?: { itemId: string; turnId: string };
  block_identity?: ConversationBlockIdentity;
  kind: ConversationEventKind;
  compaction_trigger?: ConversationCompactionTrigger;
  turn_id?: string;
  message_phase?: "commentary" | "final_answer";
  /** Completed Claude update that its native UI displays as a mid-turn summary. */
  claude_update_summary?: true;
  timestamp: string | null;
  content: string | null;
  tool_name: string | null;
  tool_status: string | null;
  duration_ms: number | null;
  attachment_count: number;
  images?: ConversationImage[];
  attachments?: ConversationSentAttachment[];
  truncated: boolean;
  /** Bounded, redacted detail for `tool-summary` items. */
  tool?: ConversationToolDetail;
  questionnaire?: ConversationQuestionnaire;
  /** Native correlation is stripped at the conversation boundary. */
  worker_report_request_id?: string;
  worker_report_native_message_id?: string;
  worker_reports?: import("@agentkib/runtime-protocol").WorkerReportView;
  turn_meta?: ConversationTurnMeta;
  /**
   * Text the CLI wrote itself rather than the model: a Claude Code local command's output, or
   * the CLI's own message for an API, login or failed-turn error (Claude Code and Codex). Clients
   * keep its line breaks and show `<name>` placeholders as written.
   */
  cli_output?: true;
}
export interface ConversationEventPage {
  events: ConversationEvent[];
  next_cursor: string | null;
  warnings: string[];
  /** Verified source generation for identity-bearing native history, even when empty. */
  block_source_scope?: string;
}
export function property(row: any, keys: string[]): unknown {
  if (row !== null && row !== undefined)
    for (const key of keys) if (Object.hasOwn(row, key)) return row[key];
  return undefined;
}
const present = (...values: unknown[]) => values.find((value) => value !== undefined);
export const stringValue = (value: unknown): string | null =>
  typeof value === "string" ? value : null;
export const hasText = (value: string | null): value is string =>
  value !== null && /[^\p{White_Space}]/u.test(value);
export const trimWhitespace = (value: string): string =>
  value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
export function messageText(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return null;
  return (
    value
      .filter((block) => ["text", "input_text", "output_text"].includes(block?.type))
      .map((block) => stringValue(block?.text))
      .filter((value) => value !== null)
      .join("\n") || null
  );
}
export function unsignedValue(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value < Number(18446744073709551616n)
    ? value
    : null;
}
/** These formats expose message envelopes, but no verified turn/phase boundaries. */
export function compatibleEvents(
  format: CompatibleFormat,
  offset: number,
  row: any,
): ConversationEvent[] {
  const type = stringValue(row?.type);
  if (
    format === "grok-build" &&
    !["user", "assistant", "tool", "toolResult", "tool_result"].includes(type ?? "")
  )
    return [];
  if (format === "open-claw" && type !== null && type !== "message") return [];
  if (
    format === "hermes" &&
    ["reasoning", "thinking", "redacted_thinking", "internal", "system"].includes(type ?? "")
  )
    return [];
  const message: any = property(row, ["message"]) === undefined ? row : row.message,
    role =
      stringValue(
        present(
          property(message, ["role"]),
          property(row, ["role"]),
          format === "grok-build" ? property(row, ["type"]) : undefined,
        ),
      ) ?? "",
    timestamp =
      jsonTimestamp(row?.timestamp) ?? jsonTimestamp(property(message, ["timestamp", "ts"])),
    contentValue = present(property(message, ["content"]), property(row, ["content"])),
    text = messageText(contentValue),
    events: ConversationEvent[] = [];
  const base = (): Omit<ConversationEvent, "id" | "kind"> => ({
    timestamp,
    content: null,
    tool_name: null,
    tool_status: null,
    duration_ms: null,
    attachment_count: 0,
    truncated: false,
  });
  const toolContent = (value: string | null) =>
    hasText(value) ? truncateUtf8(value) : { content: null, truncated: false };
  if (["tool", "toolResult", "tool_result"].includes(role)) {
    const name = present(
        property(message, ["toolName", "tool_name", "name"]),
        property(row, ["toolName", "tool_name", "name"]),
      ),
      explicit = stringValue(present(property(message, ["status"]), property(row, ["status"]))),
      failed = property(message, ["isError", "is_error"]);
    return [
      {
        ...base(),
        id: `tool-${offset}`,
        kind: "tool-summary",
        ...toolContent(text),
        tool_name: sessionTitle(name) ?? "tool",
        tool_status: toolStatus(
          explicit ?? (typeof failed === "boolean" ? (failed ? "failed" : "completed") : null),
        ),
        duration_ms: unsignedValue(
          present(property(message, ["durationMs", "duration_ms"]), property(row, ["durationMs"])),
        ),
      },
    ];
  }
  if (Array.isArray(contentValue))
    for (let index = contentValue.length - 1; index >= 0; index--) {
      const block = contentValue[index],
        call = ["toolCall", "tool_use", "toolUse"].includes(block?.type),
        result = ["toolResult", "tool_result"].includes(block?.type);
      if (!call && !result) continue;
      const name = property(block, ["name", "toolName", "tool_name"]),
        explicit = stringValue(block?.status),
        failed = property(block, ["isError", "is_error"]);
      events.push({
        ...base(),
        id: `tool-${offset}-${index}`,
        kind: "tool-summary",
        ...toolContent(messageText(property(block, ["content", "output", "result", "input"]))),
        tool_name: sessionTitle(name) ?? "tool",
        tool_status: toolStatus(
          explicit ??
            (result && typeof failed === "boolean" ? (failed ? "failed" : "completed") : null),
        ),
        duration_ms: unsignedValue(property(block, ["durationMs", "duration_ms"])),
      });
    }
  const kind =
    role === "user"
      ? "user-message"
      : ["assistant", "agent"].includes(role)
        ? "agent-message"
        : null;
  if (kind && hasText(text))
    events.push({
      ...base(),
      id: `event-${offset}`,
      kind,
      ...truncateUtf8(text),
      attachment_count: Array.isArray(contentValue)
        ? contentValue.filter((block) =>
            ["image", "document", "file", "input_image", "input_file"].includes(block?.type),
          ).length
        : 0,
    });
  return events;
}

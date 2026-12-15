import { codexItemTool, type ToolContext } from "../../conversation-tools";
import { resolveEventClock } from "../../sessions/event-clock";

type JsonObject = Record<string, unknown>;

/** One native thread per state. Reads can use a known creation observation,
 * but cannot manufacture one from the read time or the enclosing turn. */
export class CodexItemClocks {
  readonly #seen = new Map<string, string>();
  constructor(private readonly limit: number) {}

  time(turnId: string, item: JsonObject | null, live = false): string | null {
    if (item && (typeof item.id !== "string" || !item.id || typeof item.type !== "string"))
      return null;
    const key = JSON.stringify(item ? [turnId, item.type, item.id] : [turnId]);
    const known = this.#seen.get(key);
    if (known || !live) return known ?? null;
    const now = Date.now();
    const clock = resolveEventClock(
      undefined,
      { source: "observed", atMs: now, precisionMs: 1 },
      now,
    );
    if (!clock) return null;
    const stamp = new Date(clock.atMs).toISOString();
    if (this.#seen.size >= this.limit) this.#seen.delete(this.#seen.keys().next().value!);
    this.#seen.set(key, stamp);
    return stamp;
  }
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function projectItem(
  item: JsonObject,
  turnId: string,
  context: ToolContext = {},
  timestamp: string | null = null,
): JsonObject | undefined {
  const id = typeof item.id === "string" ? item.id : null;
  if (!id) throw new Error("invalid-item");
  let kind: string;
  let content = "";
  switch (item.type) {
    case "agentMessage":
    case "plan":
      kind = "agent-message";
      content = typeof item.text === "string" ? item.text : "";
      break;
    case "userMessage":
      kind = "user-message";
      content = Array.isArray(item.content)
        ? item.content
            .filter(isObject)
            .map((part) => (typeof part.text === "string" ? part.text : ""))
            .join("\n")
        : "";
      break;
    default: {
      // Same normalizer as rollout history, so the history that replaces this
      // turn's live rows shows them the same way.
      const tool = codexItemTool(item, context);
      if (!tool) return;
      return {
        id,
        kind: "tool-summary",
        turn_id: turnId,
        timestamp,
        content: "",
        tool_name: tool.name,
        tool_status: tool.status,
        duration_ms: tool.durationMs,
        attachment_count: 0,
        truncated: false,
        tool: tool.detail,
      };
    }
  }
  const boundedContent = [...content].slice(0, 32768).join("");
  const truncated = boundedContent.length !== content.length;
  // app-server agent messages carry the same phase as rollout messages; without it
  // a connected session groups commentary and tools differently from its history.
  const phase =
    item.type === "agentMessage" && (item.phase === "commentary" || item.phase === "final_answer")
      ? item.phase
      : undefined;
  return {
    id,
    kind,
    turn_id: turnId,
    ...(phase ? { message_phase: phase } : {}),
    timestamp,
    content: boundedContent,
    tool_name: null,
    tool_status: null,
    attachment_count: Array.isArray(item.content)
      ? item.content.filter(
          (part) =>
            isObject(part) &&
            ["image", "localImage", "input_image", "document", "input_file"].includes(
              String(part.type),
            ),
        ).length
      : 0,
    truncated,
  };
}

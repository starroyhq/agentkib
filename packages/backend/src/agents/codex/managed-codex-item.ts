import { codexItemTool, type ToolContext } from "../../conversation-tools";

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function projectItem(
  item: JsonObject,
  turnId: string,
  context: ToolContext = {},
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
        timestamp: new Date().toISOString(),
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
  const truncated = Buffer.byteLength(content, "utf8") > 128 * 1024;
  const boundedContent = [...content].slice(0, 32768).join("");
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
    timestamp: new Date().toISOString(),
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

import { isRecord } from "./antigravity-frame-value";
import { hasText } from "../../session-events";

// Tool content replaces the previous snapshot. Keep only the high-water mark,
// never the output itself. Even a stream of growing snapshots is frame-size bounded.
function toolOutputSize(content: unknown) {
  if (!Array.isArray(content)) return 0;
  let size = 0;
  for (const block of content) {
    if (!isRecord(block) || block.type !== "content" || !isRecord(block.content)) continue;
    const { type, text } = block.content;
    if (type === "text" && typeof text === "string")
      size += text.replace(/\p{White_Space}/gu, "").length;
  }
  return size;
}

// Called only for accepted updates. Tool IDs have already passed the per-session cap.
export function promptProgress(
  prompt: { toolProgress?: Map<string, { rank: number; output: number }> },
  update: Record<string, unknown>,
) {
  const { sessionUpdate, toolCallId, content, status } = update;
  if (sessionUpdate === "agent_message_chunk" || sessionUpdate === "agent_thought_chunk")
    return (
      isRecord(content) &&
      content.type === "text" &&
      typeof content.text === "string" &&
      hasText(content.text)
    );
  if (
    (sessionUpdate !== "tool_call" && sessionUpdate !== "tool_call_update") ||
    typeof toolCallId !== "string" ||
    !toolCallId
  )
    return false;
  const states = (prompt.toolProgress ??= new Map());
  const previous = states.get(toolCallId);
  const rank =
    status === "completed" || status === "failed"
      ? 3
      : status === "in_progress"
        ? 2
        : status === "pending"
          ? 1
          : status === undefined && sessionUpdate === "tool_call_update"
            ? (previous?.rank ?? 0)
            : 0;
  if (previous && rank < previous.rank) return false;
  const output = rank === 2 ? toolOutputSize(content) : 0;
  if (previous?.rank === rank && output <= previous.output) return false;
  states.set(toolCallId, { rank, output });
  return true;
}

import type { ConversationTurnMeta } from "@agentkib/runtime-protocol";

export const codexTurnEndId = (turnId: string) => `codex-turn-end:${turnId}`;

/** An explicit end whose producer has no suitable conversation item to carry the status. */
export function codexTurnEndEvent(
  turnId: string,
  meta: ConversationTurnMeta,
  timestamp: string | null,
) {
  return {
    id: codexTurnEndId(turnId),
    kind: "agent-message" as const,
    turn_id: turnId,
    timestamp,
    content: null,
    tool_name: null,
    tool_status: null,
    duration_ms: null,
    attachment_count: 0,
    truncated: false,
    turn_meta: meta,
  };
}

export function isCodexTurnEndEvent(item: Record<string, unknown>): boolean {
  return typeof item.turn_id === "string" && item.id === codexTurnEndId(item.turn_id);
}

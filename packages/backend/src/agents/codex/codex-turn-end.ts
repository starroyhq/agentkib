import type { ConversationTurnMeta } from "@agentkib/runtime-protocol";
export { codexTurnEndEvent, isCodexTurnEndEvent } from "../../sessions/codex-turn-end-event";

/** The terminal status reported by a Codex native turn. */
export function codexTurnMeta(turn: Record<string, unknown>): ConversationTurnMeta | undefined {
  const outcome =
    turn.status === "completed"
      ? turn.error != null
        ? "failed"
        : "completed"
      : turn.status === "interrupted"
        ? "aborted"
        : turn.status === "failed"
          ? "failed"
          : undefined;
  if (!outcome) return undefined;
  const duration = turn.durationMs;
  return {
    outcome,
    ...(typeof duration === "number" && Number.isSafeInteger(duration) && duration >= 0
      ? { duration_ms: duration }
      : {}),
  };
}

/** A matched quota result is stronger evidence than the generic failed turn status. */
export function codexObservedTurnOutcome(turn: Record<string, unknown>, limitedTurnId?: string) {
  return limitedTurnId && limitedTurnId === turn.id ? "usage-limit" : codexTurnMeta(turn)?.outcome;
}

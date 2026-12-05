import type { UserTodoSource, UserTodoSummary } from "@agentkib/runtime-protocol";
import type { StoredUserTodo } from "./user-todo-store";

export function projectUserTodoSummary(
  rows: readonly StoredUserTodo[],
  sourceState: (origin: StoredUserTodo["origin"]) => UserTodoSource["state"],
  canReadSession: (sessionId: string) => boolean,
): UserTodoSummary {
  const entries = rows.map(({ origin, reply: _reply, blockingNoticeIssued: _notice, ...entry }) => {
    const state = sourceState(origin);
    const source: UserTodoSource = { state };
    if (state !== "deleted" && canReadSession(origin.leadSessionId)) {
      source.sessionId = origin.leadSessionId;
      if (origin.turnId !== undefined) source.turnId = origin.turnId;
    }
    if (origin.onBehalfOf) {
      const { label, sessionId } = origin.onBehalfOf;
      source.onBehalfOf = { label, ...(sessionId && canReadSession(sessionId) && { sessionId }) };
    }
    return { ...entry, source };
  });
  return {
    count: entries.filter(({ state, deferred }) => state === "open" && !deferred).length,
    entries,
  };
}

import type { UserTodoEntry, UserTodoSource, UserTodoSummary } from "@agentkib/runtime-protocol";
import type { StoredUserTodo, UserTodoLeadOrigin } from "./user-todo-store";

/** Read newer local records without copying private fields into the closed wire shape. */
function todoEntry(row: StoredUserTodo, source: UserTodoSource): UserTodoEntry {
  const { leadNote, blocks, options, recommended, choice, delivery, closedBy, closedAt } = row;
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    number: row.number,
    revision: row.revision,
    kind: row.kind,
    title: row.title,
    body: row.body,
    urgency: row.urgency,
    source,
    state: row.state,
    deferred: row.deferred,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(leadNote !== undefined && { leadNote }),
    ...(blocks !== undefined && { blocks }),
    ...(options && {
      options: options.map(({ id, label, detail }) => ({
        id,
        label,
        ...(detail !== undefined && { detail }),
      })),
    }),
    ...(recommended && {
      recommended: { optionId: recommended.optionId, reason: recommended.reason },
    }),
    ...(choice && {
      choice: "optionId" in choice ? { optionId: choice.optionId } : { text: choice.text },
    }),
    ...(delivery && {
      delivery: {
        state: delivery.state,
        ...(delivery.reason !== undefined && { reason: delivery.reason }),
        ...(delivery.queued !== undefined && { queued: delivery.queued }),
      },
    }),
    ...(closedBy !== undefined && { closedBy }),
    ...(closedAt !== undefined && { closedAt }),
  };
}

export function projectUserTodoSummary(
  rows: readonly StoredUserTodo[],
  sourceState: (origin: UserTodoLeadOrigin) => UserTodoSource["state"],
  canReadSession: (sessionId: string) => boolean,
): UserTodoSummary {
  const entries = rows.map((row) => {
    const { origin } = row;
    // Compatibility: Host-owned todos use an active source without a session link.
    if ("host" in origin) return todoEntry(row, { state: "active" });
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
    return todoEntry(row, source);
  });
  return {
    count: entries.filter(({ state, deferred }) => state === "open" && !deferred).length,
    entries,
  };
}

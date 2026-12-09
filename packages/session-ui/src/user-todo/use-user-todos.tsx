import {
  ApiError,
  mutateUserTodo,
  readUserTodoHistory,
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES,
  type Access,
  type ConversationTaskSummary,
  type UserTodoEntry,
  type WebClient,
} from "@agentkib/web-client";
import { createContext, useContext, useEffect, useMemo, useReducer, type ReactNode } from "react";
import { capabilityAccessBinding } from "../use-session-capabilities";
import type { UserTodoAction, UserTodoFeedback } from "./user-todo-card";
import { subscribeUserTodoUpdates } from "./user-todo-observation";

type ItemFeedback = {
  status: UserTodoFeedback;
  revision: number;
  updatedAt: string;
  awaitingSnapshot?: boolean;
  deferred?: boolean;
};

const knownRefusals = new Set<string>([
  REMOTE_ERROR_CODES.invalidInput,
  REMOTE_ERROR_CODES.workspaceNotAuthorized,
  REMOTE_ERROR_CODES.sessionControlNotAllowed,
]);

function submissionFailure(error: unknown, action: UserTodoAction): UserTodoFeedback {
  const unconfirmed = action.action === "defer" ? "defer-unconfirmed" : "unknown";
  if (!(error instanceof ApiError)) return unconfirmed;
  if (
    error.code === REMOTE_ERROR_CODES.userTodoChanged ||
    error.code === REMOTE_ERROR_CODES.userTodoAlreadyResolved
  )
    return "changed";
  return error.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched ||
    knownRefusals.has(error.code)
    ? "failed"
    : unconfirmed;
}

function reconcileFeedback(feedback: Map<string, ItemFeedback>, entries: readonly UserTodoEntry[]) {
  for (const todo of entries) {
    const result = feedback.get(todo.id);
    if (!result || (todo.revision === result.revision && todo.updatedAt === result.updatedAt))
      continue;
    if (result.status === "defer-unconfirmed" && todo.deferred === result.deferred) {
      feedback.delete(todo.id);
    } else if (result.status === "unknown" && todo.delivery?.state === "not-dispatched") {
      feedback.set(todo.id, {
        status: "not-delivered",
        revision: todo.revision,
        updatedAt: todo.updatedAt,
      });
    } else if (result.awaitingSnapshot) {
      feedback.set(todo.id, { ...result, awaitingSnapshot: false });
    }
  }
}

function todoIsActive(todo: UserTodoEntry) {
  return todo.state === "open" || todo.state === "chosen";
}

function applyReceipt(
  snapshot: ConversationTaskSummary | undefined,
  todo: UserTodoEntry,
  reopen: boolean,
) {
  const current = snapshot?.userTodos;
  if (!snapshot || !current) return snapshot;
  const previous = current.entries.find(({ id }) => id === todo.id);
  if ((!previous && !reopen) || (previous && previous.updatedAt > todo.updatedAt)) return snapshot;
  const entries = current.entries.filter(({ id }) => id !== todo.id);
  if (todoIsActive(todo)) entries.push(todo);
  return {
    ...snapshot,
    userTodos: {
      entries,
      count: entries.filter((entry) => entry.state === "open" && !entry.deferred).length,
    },
  };
}

type TodoContext = {
  snapshot?: ConversationTaskSummary;
  sourceJump?: PendingSourceJump;
  navigateToSource: (source: UserTodoSourceJump) => void;
  finishSourceJump: (source: PendingSourceJump) => void;
  canWrite: boolean;
  busy: ReadonlySet<string>;
  feedback: ReadonlyMap<string, ItemFeedback>;
  mutate: (todo: UserTodoEntry, action: UserTodoAction) => Promise<"changed" | undefined>;
  reconcileArchive: (entries: readonly UserTodoEntry[]) => void;
  history: (
    workspaceId: string,
    cursor?: string,
    signal?: AbortSignal,
  ) => ReturnType<typeof readUserTodoHistory>;
};

type UserTodoSourceJump = { sessionId: string; turnId?: string };
type PendingSourceJump = UserTodoSourceJump & { readCursors: Set<string> };

const UserTodos = createContext<TodoContext | undefined>(undefined);

export function UserTodoProvider({
  access,
  client,
  scope = "",
  online = true,
  children,
}: {
  access?: Access | null;
  client: WebClient;
  scope?: string;
  online?: boolean;
  children: ReactNode;
}) {
  const enabled = access?.status === "approved" && access.taskSummaryVersion === 1;
  const binding = enabled
    ? JSON.stringify([scope, capabilityAccessBinding(access), access.historySearchScope])
    : "";
  const canWrite = enabled && online && access.device?.send === true;
  const [, render] = useReducer((current: number) => current + 1, 0);
  const data = useMemo(() => {
    const feedback = new Map<string, ItemFeedback>();
    return {
      binding,
      client,
      active: false,
      sourceJump: undefined as PendingSourceJump | undefined,
      snapshot: undefined as ConversationTaskSummary | undefined,
      version: undefined as string | undefined,
      pending: new Set<string>(),
      feedback,
      reconcileArchive: (entries: readonly UserTodoEntry[]) => {
        reconcileFeedback(feedback, entries);
        render();
      },
      history: (workspaceId: string, cursor?: string, signal?: AbortSignal) =>
        readUserTodoHistory(client, { workspaceId, cursor }, signal),
      refresh: () => {},
    };
  }, [binding, client]);

  useEffect(() => {
    if (!data.binding) return;
    data.active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let request: AbortController | undefined;
    let dirty = false;
    const apply = (value: ConversationTaskSummary | undefined) => {
      if (value?.version && value.version === data.version) return;
      data.version = value?.version;
      data.snapshot = value;
      if (!value?.userTodos) data.sourceJump = undefined;
      reconcileFeedback(data.feedback, value?.userTodos?.entries ?? []);
      render();
    };
    const refresh = () => {
      if (!data.active) return;
      if (request) {
        dirty = true;
        return;
      }
      const controller = new AbortController();
      request = controller;
      void data.client
        .taskSummary(controller.signal)
        .then(
          (value) => {
            if (!controller.signal.aborted) apply(value);
          },
          (error: unknown) => {
            if (
              !controller.signal.aborted &&
              error instanceof ApiError &&
              [401, 403].includes(error.status)
            )
              apply(undefined);
          },
        )
        .finally(() => {
          if (request !== controller) return;
          request = undefined;
          if (dirty) {
            dirty = false;
            schedule();
          }
        });
    };
    const schedule = () => {
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        refresh();
      }, 300);
    };
    data.refresh = () => {
      // A read started before the mutation is not proof of its outcome.
      request?.abort();
      request = undefined;
      dirty = false;
      clearTimeout(timer);
      timer = undefined;
      refresh();
    };
    const unsubscribe = subscribeUserTodoUpdates(data.client, (update) => {
      if (update === "reset") {
        apply(undefined);
        data.refresh();
      } else if (update === "refresh") {
        schedule();
      } else if (update.taskSummary) {
        request?.abort();
        request = undefined;
        apply(update.taskSummary);
      } else if (
        update.taskSummaryVersion !== undefined &&
        update.taskSummaryVersion !== data.version
      ) {
        schedule();
      }
    });
    refresh();
    return () => {
      data.active = false;
      clearTimeout(timer);
      request?.abort();
      unsubscribe();
    };
  }, [data]);

  async function mutate(todo: UserTodoEntry, action: UserTodoAction) {
    const prior = data.feedback.get(todo.id);
    if (
      !canWrite ||
      data.pending.has(todo.id) ||
      prior?.status === "unknown" ||
      prior?.status === "defer-unconfirmed" ||
      prior?.awaitingSnapshot
    )
      return;
    data.pending.add(todo.id);
    render();
    const note = (status: UserTodoFeedback, awaitingSnapshot = false) =>
      data.feedback.set(todo.id, {
        status,
        revision: todo.revision,
        updatedAt: todo.updatedAt,
        awaitingSnapshot,
        deferred: action.action === "defer" ? action.on : undefined,
      });
    try {
      const result = await mutateUserTodo(client, {
        ...action,
        id: todo.id,
        revision: todo.revision,
        requestId: crypto.randomUUID(),
      });
      if (!data.active) return;
      if (!result.accepted) note("changed", !result.todo || result.todo.revision === todo.revision);
      else if (!result.todo) note(submissionFailure(undefined, action));
      else if (action.action === "choose" && result.todo.delivery?.state === "not-dispatched")
        note("not-delivered");
      else if (action.action === "choose" && result.todo.delivery?.state === "unknown")
        note("unknown");
      else data.feedback.delete(todo.id);
      if (result.todo)
        data.snapshot = applyReceipt(
          data.snapshot,
          result.todo,
          result.accepted && action.action === "reopen",
        );
      if (!result.accepted) return "changed";
    } catch (error) {
      if (!data.active) return;
      const status = submissionFailure(error, action);
      note(status, status === "changed");
      if (status === "changed") return status;
    } finally {
      data.pending.delete(todo.id);
      if (data.active) {
        render();
        // Even a lost response is followed by a scoped read, never another write.
        data.version = undefined;
        data.refresh();
      }
    }
  }

  return (
    <UserTodos
      value={
        enabled
          ? {
              snapshot: data.snapshot,
              sourceJump: data.sourceJump,
              navigateToSource: (source) => {
                data.sourceJump = source.turnId ? { ...source, readCursors: new Set() } : undefined;
                render();
              },
              finishSourceJump: (source) => {
                if (data.sourceJump !== source) return;
                data.sourceJump = undefined;
                render();
              },
              canWrite,
              busy: new Set(data.pending),
              feedback: new Map(data.feedback),
              mutate,
              history: data.history,
              reconcileArchive: data.reconcileArchive,
            }
          : undefined
      }
    >
      {children}
    </UserTodos>
  );
}

export function useUserTodos() {
  const context = useContext(UserTodos);
  const groups = context?.snapshot?.groups;
  const attentionCount = groups
    ? new Set(
        [...groups.pendingApproval.entries, ...groups.pendingAnswer.entries].map(
          ({ sessionId }) => sessionId,
        ),
      ).size
    : 0;
  return context && { ...context, summary: context.snapshot?.userTodos, attentionCount };
}

import {
  REMOTE_ERROR_CODES,
  type UserTodoDelivery,
  type UserTodoMutationResult,
} from "@agentkib/runtime-protocol";
import {
  controlReceiptFingerprint,
  finishControlReceiptInTransaction,
  replayControlReceiptInTransaction,
} from "../sessions/control-receipts";
import { readUserTodoDeliveryReceipt } from "./user-todo-delivery-receipt";
import { readUserTodoMutation } from "./user-todo-input";
import { userTodoRequestId } from "./user-todo-request-id";
import type { UserTodoService } from "./user-todo-service";
import type { StoredUserTodo, UserTodoReply } from "./user-todo-store";

const TODO_REPLY_BIND_GRACE_MS = 120_000;

export type UserTodoDispatch = {
  todoId: string;
  requestId: string;
  sessionId: string;
  workspaceId: string;
  text: string;
};
type ActionResponse = UserTodoMutationResult & { dispatch?: UserTodoDispatch };
type RecordedAction =
  | { accepted: true }
  | Pick<Extract<UserTodoMutationResult, { accepted: false }>, "accepted" | "reason">;

export function userTodoChoiceLabel({ choice, options }: StoredUserTodo): string | undefined {
  if (!choice) return;
  return "text" in choice
    ? choice.text
    : (options?.find(({ id }) => id === choice.optionId)?.label ?? choice.optionId);
}

export function mutateUserTodo(
  service: UserTodoService,
  raw: unknown,
  workspaces: string[],
  deviceId: string,
  sourceLinks?: "candidates",
): ActionResponse {
  const input = readUserTodoMutation(raw);
  const found = service.store.find(input.id, workspaces);
  if (!found) throw new Error(REMOTE_ERROR_CODES.workspaceNotAuthorized);
  const requestId = userTodoRequestId("action", input.id, input.requestId);
  const fingerprint = controlReceiptFingerprint(JSON.stringify([deviceId, input]));
  const now = new Date();
  const at = now.toISOString();
  let dispatch: UserTodoDispatch | undefined;
  let changed = false;
  const result = service.store.write((writes, database): RecordedAction => {
    const past = replayControlReceiptInTransaction(database, requestId, fingerprint, false) as
      | RecordedAction
      | undefined;
    if (past) return past;
    const todo = writes.get(found);
    if (!todo) throw new Error(REMOTE_ERROR_CODES.workspaceNotAuthorized);
    const hostOrigin = "host" in todo.origin ? todo.origin.host : undefined;
    let result: RecordedAction;
    if (input.action === "choose" && todo.state !== "open")
      result = { accepted: false, reason: REMOTE_ERROR_CODES.userTodoAlreadyResolved };
    else if (todo.revision !== input.revision)
      result = { accepted: false, reason: REMOTE_ERROR_CODES.userTodoChanged };
    else if (input.action === "defer" && todo.state !== "open")
      result = { accepted: false, reason: REMOTE_ERROR_CODES.userTodoAlreadyResolved };
    else if (hostOrigin && input.action === "reopen" && !service.loginTodos.isActive(todo))
      result = { accepted: false, reason: REMOTE_ERROR_CODES.userTodoAlreadyResolved };
    else {
      let patch: Partial<StoredUserTodo>;
      if (input.action === "choose") {
        if (!["decision", "authorize"].includes(todo.kind))
          throw new Error(REMOTE_ERROR_CODES.invalidInput);
        const choice = "optionId" in input ? { optionId: input.optionId } : { text: input.text };
        if ("optionId" in choice && !todo.options?.some(({ id }) => id === choice.optionId))
          throw new Error(REMOTE_ERROR_CODES.invalidInput);
        if ("host" in todo.origin) throw new Error(REMOTE_ERROR_CODES.invalidInput);
        if (todo.origin.deleted)
          patch = {
            state: "done",
            choice,
            deferred: false,
            closedAt: at,
            closedBy: "user",
            delivery: { state: "skipped" },
            reply: undefined,
          };
        else {
          const reply: UserTodoReply = {
            bootId: service.bootId,
            deviceId,
            requestId: userTodoRequestId("reply", input.id, input.requestId),
          };
          patch = {
            state: "chosen",
            choice,
            deferred: false,
            reply,
            delivery: { state: "pending" },
          };
        }
      } else if (input.action === "defer") {
        patch = { deferred: input.on };
      } else {
        if (
          !["action", "forward"].includes(todo.kind) ||
          (input.action === "close" ? todo.state !== "open" : todo.state !== "done")
        )
          throw new Error(REMOTE_ERROR_CODES.invalidInput);
        patch =
          input.action === "close"
            ? { state: "done", closedAt: at, closedBy: "user", deferred: false }
            : { state: "open", closedAt: undefined, closedBy: undefined };
      }
      const next = writes.update(todo, todo.revision, patch, at, input.action !== "defer")!;
      changed = true;
      if (next.reply && next.state === "chosen" && !("host" in next.origin))
        dispatch = {
          todoId: next.id,
          requestId: next.reply.requestId,
          sessionId: next.origin.leadSessionId,
          workspaceId: next.workspaceId,
          text: "待办 #" + next.number + "：" + userTodoChoiceLabel(next),
        };
      result = { accepted: true };
      writes.prune(todo.workspaceId, now);
    }
    finishControlReceiptInTransaction(database, {
      requestId,
      sessionId:
        "host" in todo.origin ? `host:login:${todo.origin.host.agent}` : todo.origin.leadSessionId,
      fingerprint,
      deviceId,
      evidence: { operation: "user-todo", action: input.action },
      result,
    });
    return result;
  });
  if (changed) service.host.changed();
  const latest = service.store.get(found);
  return {
    ...result,
    ...(latest && { todo: service.entry(latest, workspaces, sourceLinks) }),
    ...(dispatch && { dispatch }),
  };
}

export function bindUserTodoReply(
  service: UserTodoService,
  workspaceId: string,
  id: string,
  deviceId: string,
  requestId: string,
  operation: NonNullable<UserTodoReply["operation"]>,
): boolean {
  return service.store.write((writes) => {
    const todo = writes.get({ id, workspaceId });
    if (
      !todo ||
      todo.state !== "chosen" ||
      "host" in todo.origin ||
      todo.origin.deleted ||
      !todo.reply ||
      todo.reply.deviceId !== deviceId ||
      todo.reply.requestId !== requestId ||
      todo.reply.operation
    )
      return false;
    return !!writes.update(
      todo,
      todo.revision,
      { reply: { ...todo.reply, operation, targetSessionId: todo.origin.leadSessionId } },
      undefined,
      false,
    );
  });
}

export function settleUserTodoReply(
  service: UserTodoService,
  todo: StoredUserTodo,
  preDispatchRefusal?: string,
  reconcileAt?: number,
): StoredUserTodo {
  const reply = todo.reply;
  if (!reply || todo.state !== "chosen" || "host" in todo.origin) return todo;
  const proof =
    reply.operation &&
    readUserTodoDeliveryReceipt(service.dataDir, {
      sessionId: reply.targetSessionId ?? todo.origin.leadSessionId,
      operation: reply.operation,
      deviceId: reply.deviceId,
      requestId: reply.requestId,
    });
  const now = new Date(reconcileAt ?? Date.now());
  const neverInvoked =
    reconcileAt !== undefined &&
    !reply.operation &&
    (reply.bootId !== service.bootId ||
      reconcileAt - Date.parse(todo.updatedAt) >= TODO_REPLY_BIND_GRACE_MS);
  if (
    reconcileAt !== undefined &&
    todo.delivery?.state === "pending" &&
    reply.bootId === service.bootId &&
    !proof &&
    !todo.origin.deleted &&
    !neverInvoked
  )
    return todo;
  const delivery: UserTodoDelivery =
    proof?.state === "accepted" || proof?.state === "not-dispatched"
      ? proof
      : todo.origin.deleted && !reply.operation
        ? { state: "skipped" }
        : preDispatchRefusal || neverInvoked
          ? {
              state: "not-dispatched",
              reason: preDispatchRefusal ?? REMOTE_ERROR_CODES.requestInterrupted,
            }
          : { state: "unknown" };
  if (delivery.state === "unknown" && todo.delivery?.state === "unknown") return todo;
  const at = now.toISOString();
  const next = service.store.write((writes) => {
    const current = writes.get(todo);
    if (
      current?.state !== "chosen" ||
      current.reply?.requestId !== reply.requestId ||
      current.reply.operation !== reply.operation
    )
      return current ?? todo;
    const patch: Partial<StoredUserTodo> =
      delivery.state === "accepted" || delivery.state === "skipped"
        ? { delivery, state: "done", closedAt: at, closedBy: "user", reply: undefined }
        : delivery.state === "not-dispatched"
          ? { delivery, state: "open", choice: undefined, reply: undefined }
          : { delivery };
    const updated = writes.update(
      current,
      current.revision,
      patch,
      at,
      delivery.state !== "unknown",
    )!;
    if (updated.state === "done") writes.prune(todo.workspaceId, now);
    return updated;
  });
  if (next !== todo) service.host.changed();
  return next;
}

export function reconcileUserTodoReplies(service: UserTodoService, now = Date.now()): void {
  for (const todo of service.store.awaitingReplies())
    settleUserTodoReply(service, todo, undefined, now);
}

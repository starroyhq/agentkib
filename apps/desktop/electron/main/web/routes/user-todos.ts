import {
  parseRemoteErrorCode,
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  REMOTE_ROUTE,
  REMOTE_USER_TODO_CONTRACT,
  type UserTodoEntry,
  type UserTodoHistoryPage,
  type UserTodoMutationResult,
  type UserTodoSummary,
} from "@agentkib/runtime-protocol";
import { RuntimeRequestError } from "../../runtime-host";
import { snapshotField } from "../catalog-stream";
import { LocalConversationResponse } from "../conversation-transport";
import { HttpError } from "../http-error";
import { admitSessionAction } from "../session-actions";
import { codexScope, historyAccessScope, sessionScope } from "../session-history";
import type { PostRouteContext, RouteContext } from "../service-types";
import type { WebAccessService } from "../service";
import { handleControlPost } from "./controls";

const operation = REMOTE_USER_TODO_CONTRACT.operation;

type Dispatch = {
  todoId: string;
  workspaceId: string;
  sessionId: string;
  requestId: string;
  text: string;
};

export async function readUserTodos(
  svc: WebAccessService,
  workspaces: readonly string[],
  hash: string,
): Promise<UserTodoSummary | undefined> {
  if (!svc.options.sessionRequest || svc.options.mode === "lan") return;
  const result = await svc
    .requestSession({ operation, todoAction: "summary", workspaces })
    .catch((error: unknown) => {
      if (
        error instanceof RuntimeRequestError &&
        (error.code === REMOTE_ERROR_CONTRACT.rpcMethodNotFound.ipc.rpcCode ||
          error.code === REMOTE_ERROR_CONTRACT.rpcInvalidParams.ipc.rpcCode)
      )
        return undefined;
      if (todoFailureCode(error) === REMOTE_ERROR_CODES.orchestrationUnavailable) return undefined;
      throw error;
    });
  if (result && typeof result === "object" && "count" in result && "entries" in result) {
    const summary = result as UserTodoSummary;
    return { ...summary, entries: await projectTodoLinks(svc, hash, summary.entries) };
  }
}

function projectTodoLinks(svc: WebAccessService, hash: string, entries: UserTodoEntry[]) {
  const checks = new Map<string, Promise<boolean>>();
  const canRead = (sessionId?: string) => {
    if (!sessionId) return false;
    let check = checks.get(sessionId);
    if (!check) {
      check = sessionScope(svc, sessionId, hash, false).then(
        () => true,
        () => false,
      );
      checks.set(sessionId, check);
    }
    return check;
  };
  return Promise.all(
    entries.map(async (todo) => {
      const { sessionId, turnId, onBehalfOf, ...source } = todo.source;
      const [readLead, readWorker] = await Promise.all([
        canRead(sessionId),
        canRead(onBehalfOf?.sessionId),
      ]);
      return {
        ...todo,
        source: {
          ...source,
          ...(readLead && { sessionId, turnId }),
          ...(onBehalfOf && {
            onBehalfOf: {
              label: onBehalfOf.label,
              ...(readWorker && { sessionId: onBehalfOf.sessionId }),
            },
          }),
        },
      };
    }),
  );
}

function todoFailureCode(error: unknown) {
  if (error instanceof HttpError) return error.reason ?? error.code;
  const detail =
    error instanceof RuntimeRequestError
      ? snapshotField(error.data, "detail")
      : error instanceof Error
        ? error.message
        : undefined;
  if (detail === "request-id-reused-with-different-input")
    return REMOTE_ERROR_CODES.requestIdConflict;
  return parseRemoteErrorCode(detail);
}

function todoErrorContract(code: unknown) {
  return Object.values(REMOTE_ERROR_CONTRACT).find((candidate) => candidate.code === code);
}

function finishUserTodoError(error: unknown): never {
  if (error instanceof HttpError) throw error;
  const contract = todoErrorContract(todoFailureCode(error));
  if (contract && "http" in contract) throw HttpError.fromContract(contract);
  throw error;
}

export function matchUserTodoRead(svc: WebAccessService, { path, url, hash, res }: RouteContext) {
  if (path !== REMOTE_USER_TODO_CONTRACT.path || svc.options.mode === "lan") return;
  return async () => {
    const before = await historyAccessScope(svc, hash);
    if (!before.workspaces.includes(url.searchParams.get("workspaceId") ?? ""))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
    const input = Object.fromEntries(url.searchParams) as Record<string, unknown>;
    for (const field of ["number", "limit"])
      if (input[field] !== undefined) input[field] = Number(input[field]);
    const result = (await svc
      .requestSession({
        operation,
        todoAction: "history",
        workspaces: before.workspaces,
        input,
      })
      .catch(finishUserTodoError)) as UserTodoHistoryPage;
    const entries = await projectTodoLinks(svc, hash, result.entries);
    if (before.token !== (await historyAccessScope(svc, hash)).token)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
    return svc.json(res, 200, { ...result, entries });
  };
}

export function matchUserTodoWrite(svc: WebAccessService, context: PostRouteContext) {
  if (context.path !== REMOTE_USER_TODO_CONTRACT.path || svc.options.mode === "lan") return;
  return () => writeUserTodo(svc, context).catch(finishUserTodoError);
}

async function writeUserTodo(svc: WebAccessService, context: PostRouteContext) {
  const { res, hash, body } = context;
  const device = svc.grant(hash, "send");
  const stamp = svc.grantStamp(hash);
  const boot = svc.bootId;
  const access = await historyAccessScope(svc, hash);
  const verify = () => {
    if (svc.grant(hash, "send") !== device || svc.grantStamp(hash) !== stamp || svc.bootId !== boot)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
  };
  verify();
  const { dispatch, ...result } = (await svc.requestSession({
    operation,
    todoAction: "mutate",
    workspaces: access.workspaces,
    deviceId: device.id,
    input: body,
  })) as UserTodoMutationResult & { dispatch?: Dispatch };
  if (dispatch) {
    const binding = {
      id: dispatch.todoId,
      workspaceId: dispatch.workspaceId,
      deviceId: device.id,
      requestId: dispatch.requestId,
    };
    const invoke = (todoAction: "bind" | "settle", fields?: Record<string, unknown>) =>
      svc.requestSession({
        operation,
        todoAction,
        workspaces: access.workspaces,
        input: { ...binding, ...fields },
      });
    const control = { request: true, dispatched: false, priorUncertain: false };
    let preDispatchRefusal: string | undefined;
    try {
      verify();
      const workspaceId = await codexScope(svc, dispatch.sessionId, hash, false);
      if (workspaceId !== dispatch.workspaceId)
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
      const live = (await svc.runtime({
        operation: "live",
        sessionId: dispatch.sessionId,
        experimentalEnabled: true,
      })) as {
        revision?: number;
        sendEnabled?: boolean;
        queueEnabled?: boolean;
        status?: string;
      } | null;
      if (!Number.isSafeInteger(live?.revision))
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.sessionControlNotAllowed);
      const replyOperation =
        live?.queueEnabled === true && (live.status !== "idle" || live.sendEnabled !== true)
          ? "queue-add"
          : "send";
      if (access.token !== (await historyAccessScope(svc, hash)).token)
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
      verify();
      if ((await invoke("bind", { operation: replyOperation })) === true) {
        verify();
        const send = {
          sessionId: dispatch.sessionId,
          requestId: dispatch.requestId,
          bootId: boot,
          expectedRevision: live?.revision,
          text: dispatch.text,
        };
        const captured = new LocalConversationResponse();
        if (replyOperation === "queue-add")
          await admitSessionAction(svc, captured, hash, replyOperation, send, control, true);
        else
          await handleControlPost(svc, {
            ...context,
            res: captured,
            control,
            path: REMOTE_ROUTE.send,
            body: send,
          });
      }
    } catch (error) {
      if (!control.dispatched && !control.priorUncertain)
        preDispatchRefusal = todoFailureCode(error) ?? REMOTE_ERROR_CODES.runtimeUnavailable;
    }
    const finished = (await invoke(
      "settle",
      preDispatchRefusal ? { preDispatchRefusal } : undefined,
    )) as UserTodoEntry | undefined;
    if (finished) result.todo = finished;
  }
  if (result.todo) [result.todo] = await projectTodoLinks(svc, hash, [result.todo]);
  if (access.token !== (await historyAccessScope(svc, hash)).token)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
  verify();
  if (result.accepted) return svc.json(res, 200, result);
  const { reason, todo } = result;
  const failure = todoErrorContract(reason);
  if (!failure || !("http" in failure)) throw new Error(reason);
  if (!("body" in failure.http) || failure.http.body !== "UserTodoMutationResult")
    throw HttpError.fromContract(failure);
  return svc.json(res, failure.http.status, {
    accepted: false,
    error: reason,
    reason,
    ...(todo && { todo }),
  });
}

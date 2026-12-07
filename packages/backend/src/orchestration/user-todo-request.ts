import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { z } from "zod";
import { bindUserTodoReply, mutateUserTodo, settleUserTodoReply } from "./user-todo-actions";
import type { UserTodoService } from "./user-todo-service";

const scope = z.array(z.string().min(1).max(256));
const notification = z.strictObject({
  leadSessionId: z.string().min(1).max(256),
  workspaceId: z.string().min(1).max(256),
  ids: z.array(z.string().uuid()).min(1).max(512),
});
const binding = z.strictObject({
  id: z.string().uuid(),
  requestId: z.string().uuid(),
  deviceId: z.string().min(1).max(256),
  workspaceId: z.string().min(1).max(256),
  operation: z.enum(["send", "queue-add"]).optional(),
  preDispatchRefusal: z.string().min(1).max(256).optional(),
});

/** Internal host request. The desktop transport supplies device and workspace scope. */
export function requestUserTodo(
  service: UserTodoService | undefined,
  params: Record<string, unknown>,
) {
  if (!service) throw new Error(REMOTE_ERROR_CODES.orchestrationUnavailable);
  const workspaces = scope.parse(params.workspaces);
  // Compatibility: Only a desktop that verifies source links requests candidates.
  const sourceLinks = params.sourceLinkCandidates === true ? "candidates" : undefined;
  switch (params.todoAction) {
    case "notification-open": {
      const { workspaceId, leadSessionId, ids } = notification.parse(params.input);
      if (
        !workspaces.includes(workspaceId) ||
        service.host.session(leadSessionId)?.workspaceId !== workspaceId
      )
        return [];
      return service.store.blockingNoticeIds(workspaceId, leadSessionId, ids);
    }
    case "summary":
      return service.summary(
        workspaces,
        sourceLinks ??
          (params.sessionIds === undefined ? undefined : scope.parse(params.sessionIds)),
      );
    case "history":
      return service.history(params.input, workspaces, sourceLinks);
    case "mutate":
      return mutateUserTodo(
        service,
        params.input,
        workspaces,
        binding.shape.deviceId.parse(params.deviceId),
        sourceLinks,
      );
    case "bind":
    case "settle": {
      const input = binding.parse(params.input);
      if (!workspaces.includes(input.workspaceId))
        throw new Error(REMOTE_ERROR_CODES.workspaceNotAuthorized);
      if (params.todoAction === "bind") {
        if (!input.operation || input.preDispatchRefusal)
          throw new Error(REMOTE_ERROR_CODES.invalidInput);
        return bindUserTodoReply(
          service,
          input.workspaceId,
          input.id,
          input.deviceId,
          input.requestId,
          input.operation,
        );
      }
      const todo = service.store.get(input);
      if (!todo) return;
      if (todo.reply?.requestId !== input.requestId || todo.reply.deviceId !== input.deviceId)
        return service.entry(todo, workspaces, sourceLinks);
      return service.entry(
        settleUserTodoReply(service, todo, input.preDispatchRefusal),
        workspaces,
        sourceLinks,
      );
    }
    default:
      throw new Error(REMOTE_ERROR_CODES.invalidInput);
  }
}

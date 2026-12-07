import {
  REMOTE_USER_TODO_CONTRACT,
  type UserTodoHistoryPage,
  type UserTodoHistoryQuery,
  type UserTodoMutationRequest,
  type UserTodoMutationResult,
} from "@agentkib/runtime-protocol";
import type { WebClient } from "./index";

export type {
  UserTodoChoice,
  UserTodoEntry,
  UserTodoHistoryPage,
  UserTodoMutationRequest,
  UserTodoSummary,
} from "@agentkib/runtime-protocol";

const path = REMOTE_USER_TODO_CONTRACT.path.slice(1);

export function readUserTodoHistory(
  client: WebClient,
  { workspaceId, cursor }: UserTodoHistoryQuery,
  signal?: AbortSignal,
) {
  const query = new URLSearchParams({ workspaceId });
  if (cursor) query.set("cursor", cursor);
  return client.request<UserTodoHistoryPage>(`${path}?${query}`, undefined, signal);
}

export function mutateUserTodo(client: WebClient, input: UserTodoMutationRequest) {
  return client.request<UserTodoMutationResult>(path, input);
}

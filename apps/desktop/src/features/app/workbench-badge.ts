import { useUserTodos } from "@agentkib/session-ui";

/** Formats pending item badges for the 52px rail and the workbench top row. */
export function formatWorkbenchPendingCount(count: number | undefined): string | undefined {
  if (!count || count <= 0) return undefined;
  return count > 99 ? "99+" : String(count);
}

/** Shared pending count (approvals/questions + open user to-dos) for workbench badges. */
export function useWorkbenchPendingCount(): number | undefined {
  const todos = useUserTodos();
  if (!todos?.summary) return undefined;
  return (todos.attentionCount ?? 0) + todos.summary.count;
}

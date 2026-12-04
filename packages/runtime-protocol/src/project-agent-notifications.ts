/** Local Runtime notice. The post-commit payload contains identities only. */
export const PROJECT_AGENT_URGENT_TODO = "project-agent.urgent-todo";

export type ProjectAgentUrgentTodo = { sessionId: string; todoId: string };

export const CLAUDE_BRIDGE_HOST_RESOURCES_FEATURE: "lead-host-resources";
export const CLAUDE_BRIDGE_LEAD_TOOLS_REGISTRATION_FEATURE: "lead-tools-registration";
export const CLAUDE_BRIDGE_WORKER_SETTINGS_FEATURE: "lead-worker-settings";
export const CLAUDE_BRIDGE_WORKER_REVIEW_FEATURE: "lead-worker-review";
export const CLAUDE_BRIDGE_WORKER_NOTICE_FEATURE: "lead-worker-notice";
export const CLAUDE_BRIDGE_USER_TODO_FEATURE: "lead-user-todo";
export const WORKER_SETTINGS_TOOL: "worker_settings";
export const OPTIONAL_LEAD_TOOLS: Readonly<
  Record<
    string,
    {
      feature: string;
      field: "leadWorkerSettings" | "leadWorkerReview" | "leadWorkerNotice" | "leadUserTodo";
    }
  >
>;
export const LEAD_TOOLS: readonly string[];
export function optionalLeadToolClaims(
  features?: readonly string[],
): Partial<
  Record<"leadWorkerSettings" | "leadWorkerReview" | "leadWorkerNotice" | "leadUserTodo", true>
>;
export function acceptsLeadTool(name: string, features?: readonly string[]): boolean;
export function validLeadTool(tool: unknown, features?: readonly string[]): boolean;
export function refusedLeadTool(
  reason: string,
  controlOutcome?: "not-dispatched" | "unknown",
  message?: string,
): { deny: string };
export function leadToolResult(
  name: string,
  input: Record<string, unknown>,
  call: () => Promise<unknown>,
): Promise<{ deny: string } | { result: string }>;

import { prepareClaudeActivities } from "../../session-activities";
import { projectSubagentObservations } from "../../session-subagents";
import type { ClaudeRecord } from "./claude-managed-record";
import type { ClaudeRunnerSnapshot } from "./claude-managed-runner";

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * What clients see of the worker's background tasks: what runs and since when. The CLI's task and
 * tool ids stay in the host, as with sub-agents.
 */
export const publicBackgroundTasks = (tasks: unknown): Record<string, unknown>[] =>
  Array.isArray(tasks)
    ? tasks.filter(isObject).map((task) => ({
        kind: task.kind === "agent" ? "agent" : "command",
        description: typeof task.description === "string" ? task.description : null,
        startedAt: typeof task.startedAt === "string" ? task.startedAt : null,
      }))
    : [];

export function projectClaudeManagedActivities(
  live: Record<string, unknown>,
  {
    id,
    record,
    tasks,
    observations = [],
    includeSubagents = false,
    bootId,
    readIdentitySalt,
  }: {
    id: string;
    record: Pick<ClaudeRecord, "nativeId" | "workspace" | "terminalAutoAdoptedAt"> | null;
    tasks: unknown;
    observations?: ClaudeRunnerSnapshot["subagents"];
    includeSubagents?: boolean;
    bootId: string;
    readIdentitySalt: () => string;
  },
): void {
  let salt: string | undefined;
  const identitySalt = () => (salt ??= readIdentitySalt());
  const nativeId = record?.nativeId ?? "";
  const subagents = observations.length
    ? projectSubagentObservations(
        {
          sessionId: id,
          nativeId,
          workspace: record?.workspace ?? "",
          transcript: "",
          agent: "claude-code",
        },
        identitySalt(),
        observations,
      )
    : undefined;
  if (includeSubagents)
    live.subagents = subagents ?? {
      version: 1,
      sessionId: id,
      agents: [],
      truncated: false,
      partial: true,
    };
  prepareClaudeActivities(
    live,
    {
      tasks,
      observations,
      sessionId: id,
      nativeId,
      bootId,
      identitySalt,
      terminalAutoAdoptedAt: record?.terminalAutoAdoptedAt,
    },
    subagents,
  );
}


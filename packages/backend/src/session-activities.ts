import { createHmac } from "node:crypto";
import type {
  ClaudeBridgeTerminalSubagent,
  SessionActivity,
  SubagentCatalog,
} from "@agentkib/runtime-protocol";
import { backgroundActivityId, subagentObservationId } from "./session-subagents";
import { activityEvidence, activityTitle, isActiveActivity } from "./session-activity-evidence";

type ClaudeActivitySource = {
  tasks: unknown;
  observations: readonly { id: string; taskId?: string }[];
  sessionId: string;
  nativeId: string;
  identitySalt: () => string;
  terminalAutoAdoptedAt?: string;
};
type ClaudeTask = { activity: SessionActivity; childId?: string; toolId?: string };

// The snapshot loader and the native publisher may have different catalog coverage.
// Keep the pairing private so either can project from its actual catalog.
const tasksByState = new WeakMap<Record<string, unknown>, ClaudeTask[]>();

function claudeTasks({
  tasks,
  observations,
  sessionId,
  nativeId,
  identitySalt,
}: ClaudeActivitySource): ClaudeTask[] {
  if (!Array.isArray(tasks) || !tasks.length) return [];
  const salt = identitySalt();
  const parent = { sessionId, nativeId, agent: "claude-code" } as const;
  const taskIdsByTool = new Map(observations.map(({ id, taskId }) => [id, taskId]));
  return tasks.flatMap((task: unknown): ClaudeTask[] => {
    if (!task || typeof task !== "object" || !("id" in task) || typeof task.id !== "string")
      return [];
    const description = "description" in task ? task.description : undefined;
    const command = "commandTitle" in task ? task.commandTitle : undefined;
    const isAgent = "kind" in task && task.kind === "agent";
    const toolId =
      "toolUseId" in task &&
      typeof task.toolUseId === "string" &&
      /^[A-Za-z0-9_:-]{1,256}$/.test(task.toolUseId)
        ? task.toolUseId
        : undefined;
    const title = isAgent ? activityTitle(description) : activityTitle(command);
    const observedTask = toolId ? taskIdsByTool.get(toolId) : undefined;
    // A conflicting task ID cannot share the observed child's call identity.
    const callActivityId =
      isAgent && toolId && (observedTask === undefined || observedTask === task.id)
        ? subagentObservationId(parent, salt, toolId)
        : undefined;
    const commandToolId = isAgent ? undefined : toolId;
    return [
      {
        activity: {
          id:
            callActivityId ??
            backgroundActivityId(
              parent,
              salt,
              commandToolId ?? task.id,
              commandToolId === undefined,
            ),
          kind: isAgent ? "subagent" : "background-task",
          title,
          status: "running",
        },
        childId: observedTask === task.id ? callActivityId : undefined,
        toolId: commandToolId,
      },
    ];
  });
}

/** Catalog children are already scoped to the parent and sanitized by the subagent reader. */
function subagentActivities(catalog: SubagentCatalog): SessionActivity[] {
  const evidence = activityEvidence.get(catalog)?.children;
  return catalog.agents.map((child) => {
    const details = evidence?.get(child.id);
    const startedAt = details?.startedAt;
    return {
      id: details?.id ?? child.id,
      kind: "subagent",
      title: details?.title ?? activityTitle(child.name),
      status: details?.status ?? child.status,
      ...(startedAt ? { startedAt } : {}),
      ...(details?.endedAt ? { endedAt: details.endedAt } : {}),
      ...(child.readable ? { childId: child.id } : {}),
    };
  });
}

function orderActivities(activities: SessionActivity[]): SessionActivity[] {
  const unique = new Map(activities.map((activity) => [activity.id, activity]));
  const timestamp = (activity: SessionActivity) => {
    const time = Date.parse(activity.endedAt ?? activity.startedAt ?? "");
    return Number.isFinite(time) ? time : -Infinity;
  };
  return [...unique.values()].sort(
    (a, b) =>
      Number(isActiveActivity(b.status)) - Number(isActiveActivity(a.status)) ||
      timestamp(b) - timestamp(a),
  );
}

function claudeActivities(tasks: ClaudeTask[], subagents?: SubagentCatalog): SessionActivity[] {
  const activities = subagents ? subagentActivities(subagents) : [];
  const children = new Map(activities.map((item) => [item.id, item]));
  const recorded = new Map(
    subagents &&
      activityEvidence
        .get(subagents)
        ?.background?.map(({ toolId, activity }) => [toolId, activity]),
  );
  const background = tasks.flatMap(({ activity, childId, toolId }) => {
    const child = childId ? children.get(childId) : undefined;
    if (!child) {
      const previous = toolId ? recorded.get(toolId) : undefined;
      if (!previous || !toolId) return [activity];
      if (previous.status !== "unknown") return [];
      recorded.delete(toolId);
      return [
        {
          ...activity,
          title: previous.title || activity.title,
          ...(previous.startedAt && { startedAt: previous.startedAt }),
        },
      ];
    }
    return [];
  });
  return orderActivities([...background, ...activities, ...recorded.values()]);
}

export function prepareClaudeActivities(
  state: Record<string, unknown>,
  source: ClaudeActivitySource,
  subagents?: SubagentCatalog,
): void {
  const tasks = claudeTasks(source);
  if (source.terminalAutoAdoptedAt) {
    tasks.push({
      activity: {
        id: createHmac("sha256", source.identitySalt())
          .update(
            JSON.stringify([
              "terminal-auto-adopted",
              source.sessionId,
              source.terminalAutoAdoptedAt,
            ]),
          )
          .digest("hex"),
        kind: "terminal",
        event: "terminal-auto-adopted",
        title: "",
        status: "completed",
        endedAt: source.terminalAutoAdoptedAt,
      },
    });
  }
  tasksByState.set(state, tasks);
  state.activities = claudeActivities(tasks, subagents);
}

/** Terminal observations are scoped to the live binding and have no history or control ID. */
export function terminalSubagentActivities(
  subagents: readonly ClaudeBridgeTerminalSubagent[] | undefined,
  sessionId: string,
  leaseId: string,
): SessionActivity[] {
  return orderActivities(
    (subagents ?? []).map(({ id, title, status }) => ({
      id: createHmac("sha256", leaseId)
        .update(JSON.stringify(["terminal-subagent", sessionId, id]))
        .digest("hex"),
      kind: "subagent",
      title,
      status,
    })),
  );
}

export function withSessionActivities(
  state: Record<string, unknown>,
  subagents?: SubagentCatalog & { available?: false },
  clearMissing = false,
): Record<string, unknown> {
  const catalog = subagents?.available !== false ? subagents : undefined;
  const tasks = tasksByState.get(state);
  const activities = tasks || catalog ? claudeActivities(tasks ?? [], catalog) : undefined;
  // State patches merge into the previous live state, so omission cannot clear a lost source.
  return activities || clearMissing ? { ...state, activities: activities ?? [] } : state;
}

export function usesStreamSubagents(live: Record<string, unknown>): boolean {
  return (
    live.executionMode === "claude-managed" ||
    live.executionMode === "codex-managed" ||
    live.executionMode === "codex-follower"
  );
}

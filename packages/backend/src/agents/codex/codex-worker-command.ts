import type { LaneObserver } from "../../sessions/lane-observer";
import type { CodexUsageLimits } from "./usage-limits";

/** Counts a native command's observed start and completion once, even between supervision polls. */
export function recordWorkerCommand(
  commands: Map<string, number | null | undefined> | undefined,
  id: string,
  completed: boolean,
): boolean {
  if (!commands) return false;
  const prior = commands.get(id);
  if (prior === null || (!completed && prior !== undefined)) return false;
  commands.set(id, completed ? null : Date.now());
  return true;
}

function commandObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function codexUserTaskRequestId(value: unknown): string | null {
  const item = commandObject(value);
  return item?.type === "userMessage" && typeof item.clientId === "string" ? item.clientId : null;
}

/** The request and turn IDs echoed by the engine on the user input that actually started. */
export function codexStartedTask(value: unknown, threadId: string | null) {
  const event = commandObject(value);
  if (event?.method !== "item/started" || !threadId) return null;
  const params = commandObject(event.params);
  if (params?.threadId !== threadId) return null;
  const requestId = codexUserTaskRequestId(params.item);
  return requestId
    ? {
        requestId,
        turnId: typeof params.turnId === "string" && params.turnId ? params.turnId : undefined,
      }
    : null;
}

export function observeCodexStart(
  host: { observeLane(notify: (observer: LaneObserver) => void): void },
  limits: Pick<CodexUsageLimits, "isAutomaticContinue" | "observeHostQueueStart">,
  sessionId: string,
  threadId: string | null,
  value: unknown,
  resolve = (requestId: string, notify: (origin: string) => void) => notify(requestId),
) {
  const task = codexStartedTask(value, threadId);
  if (!task) return;
  if (task.turnId) limits.observeHostQueueStart(sessionId, task.requestId, task.turnId);
  resolve(task.requestId, (origin) =>
    host.observeLane((observer) => {
      if (limits.isAutomaticContinue(sessionId, task.requestId))
        observer.taskStarted?.(sessionId, origin, task.turnId, undefined, true);
      else observer.taskStarted?.(sessionId, origin, task.turnId);
    }),
  );
}

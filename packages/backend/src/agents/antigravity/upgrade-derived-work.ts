import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  hasWorkerTasksTable,
  isCurrentUnsentWorkerTask,
  isCurrentUnsentWorkerTaskTarget,
} from "../../orchestration-turn-sources";
import { hasReleasedWorkerTasks } from "../../orchestration/released-worker-tasks";
import { serialQueuePrefix } from "../../orchestration/worker-queue-receipt-evidence";
import type { ManagedBinding } from "../../sessions/managed-binding-record";

const identifier = (value: unknown) =>
  typeof value === "string" && value.trim() ? value : undefined;

type Task = Parameters<typeof isCurrentUnsentWorkerTask>[0] & { turnId: string | null };
type AttemptEvidence = "registered" | "possibly-dispatched" | "started";
export type DerivedCandidate = {
  requestId: string;
  originId?: string;
  task?: Task;
  queue: boolean;
  attempt?: AttemptEvidence;
  deviceId?: string;
  invalid?: true;
  currentReleasedTask?: true;
};

export function antigravityQueueEvidenceKey(
  binding: Pick<ManagedBinding, "sessionId" | "workspaceId">,
) {
  const identity = createHash("sha256")
    .update(JSON.stringify(["antigravity", binding.workspaceId, binding.sessionId]))
    .digest("hex");
  return `${serialQueuePrefix}${binding.sessionId}:${identity}`;
}

export type QueuedOrigin = {
  item: Record<string, unknown>;
  conflicts: boolean;
};

export function antigravityDerivedCandidates(db: DatabaseSync, binding: ManagedBinding) {
  const derived = new Map<string, DerivedCandidate>();
  const queueOrigins = new Map<string, QueuedOrigin>();
  const add = (candidate: DerivedCandidate) => {
    const prior = derived.get(candidate.requestId);
    if (!prior) derived.set(candidate.requestId, candidate);
    else if (
      prior.originId !== candidate.originId ||
      prior.invalid ||
      candidate.invalid ||
      (prior.deviceId !== undefined &&
        candidate.deviceId !== undefined &&
        prior.deviceId !== candidate.deviceId)
    )
      derived.set(candidate.requestId, { ...prior, invalid: true });
    else {
      if (candidate.task) prior.task = candidate.task;
      if (candidate.attempt === "started") prior.attempt = "started";
    }
  };
  const { sessionId, workspaceId } = binding;
  if (
    db.prepare("SELECT 1 FROM sqlite_schema WHERE name='claude_host_states' AND type='table'").get()
  ) {
    const row = db
      .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
      .get(antigravityQueueEvidenceKey(binding));
    if (row) {
      const state: unknown = JSON.parse(String(row.record));
      if (
        !state ||
        typeof state !== "object" ||
        !("version" in state) ||
        state.version !== 1 ||
        !("work" in state) ||
        !Array.isArray(state.work)
      )
        throw new Error("Invalid Antigravity queue evidence");
      for (const item of state.work as Array<Record<string, unknown>>) {
        if (!item || typeof item !== "object" || typeof item.kind !== "string")
          throw new Error("Invalid Antigravity queue item evidence");
        if (item.kind !== "queue") continue;
        if (
          ![
            "pending",
            "claimed",
            "dispatched",
            "succeeded",
            "failed",
            "cancelled",
            "unknown",
          ].includes(String(item.status))
        )
          throw new Error("Invalid Antigravity queue attempt status");
        const execution = identifier(item.requestId);
        const origin = identifier(item.originRequestId);
        const deviceId = identifier(item.deviceId);
        const itemId = identifier(item.id);
        if (itemId) queueOrigins.set(itemId, { item, conflicts: queueOrigins.has(itemId) });
        // A claimed item can still be preparing. Its native attempt is checked at the write point.
        const inFlight =
          ["pending", "claimed", "cancelled"].includes(String(item.status)) &&
          item.dispatchedAt === undefined &&
          item.outcomeUnconfirmed !== true;
        if (inFlight) continue;
        if (!execution || execution === origin)
          throw new Error("Missing Antigravity queue execution");
        add({
          requestId: execution,
          originId: origin,
          queue: true,
          deviceId,
          ...(!deviceId && { invalid: true as const }),
          attempt: item.status === "succeeded" ? "started" : "possibly-dispatched",
        });
      }
    }
  }
  if (hasWorkerTasksTable(db)) {
    const tasks = db
      .prepare(`
    SELECT task.request_id AS requestId, task.turn_id AS turnId, task.source,
           task.lead_id AS leadId, task.lane_id AS laneId
      FROM orchestration_worker_tasks task
      JOIN orchestration_leads lead ON lead.session_id=task.lead_id
      JOIN json_each(lead.record,'$.lanes') lane ON json_extract(lane.value,'$.id')=task.lane_id
     WHERE json_extract(lane.value,'$.sessionId')=?
       AND json_extract(lane.value,'$.workspaceId')=?
     ORDER BY task.rowid`)
      .all(sessionId, workspaceId) as Array<Omit<Task, "sessionId" | "workspaceId">>;
    for (const row of tasks) {
      const task = { ...row, sessionId, workspaceId };
      const execution = identifier(task.turnId) ?? task.requestId;
      const existing = derived.get(execution);
      if (existing?.originId === task.requestId) {
        existing.task = task;
        if (task.turnId !== null) existing.attempt = "started";
      } else
        add({
          requestId: execution,
          originId: execution === task.requestId ? undefined : task.requestId,
          task,
          queue: false,
          attempt: task.turnId === null ? "registered" : "started",
        });
    }
  }
  if (hasReleasedWorkerTasks(db)) {
    const rows = db
      .prepare(
        "SELECT request_id, turn_id FROM orchestration_released_worker_tasks WHERE session_id=?",
      )
      .all(sessionId);
    for (const row of rows) {
      const origin = identifier(row.request_id);
      if (!origin) throw new Error("Missing released Antigravity task identity");
      const execution = identifier(row.turn_id) ?? origin;
      const previous = derived.get(execution);
      if (!previous || (execution !== origin && previous.originId !== origin))
        add({
          requestId: execution,
          originId: execution === origin ? undefined : origin,
          queue: false,
          attempt: row.turn_id === null ? "registered" : "started",
          // Release retains the original request but no longer retains its lead or lane.
          ...(row.turn_id === null &&
            isCurrentUnsentWorkerTaskTarget({ requestId: origin, sessionId, workspaceId }) && {
              currentReleasedTask: true,
            }),
        });
      else if (row.turn_id !== null) previous.attempt = "started";
    }
  }
  return { derived, queueOrigins };
}

export function currentUnsentAntigravityTask(candidate: DerivedCandidate) {
  return Boolean(
    !candidate.invalid &&
    !candidate.queue &&
    (candidate.currentReleasedTask ||
      (candidate.task &&
        candidate.task.turnId === null &&
        isCurrentUnsentWorkerTask(candidate.task))),
  );
}

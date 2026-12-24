import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  hasWorkerTasksTable,
  isCurrentUnsentWorkerTask,
  isCurrentUnsentWorkerTaskTarget,
} from "../../orchestration-turn-sources";
import { hasReleasedWorkerTasks } from "../../orchestration/released-worker-tasks";
import { serialQueuePrefix } from "../../orchestration/worker-queue-receipt-evidence";
import { readAgyQueueArchive } from "../../sessions/agy-legacy-queue-hold";
import type { ManagedBinding } from "../../sessions/managed-binding-record";
import { queueEvidenceSnapshot } from "../../sessions/queue-evidence-snapshot";
import type { ClaudeHostWork } from "../claude/claude-host-state-record";
import { ANTIGRAVITY_EXECUTION_MODE as EXECUTION_MODE } from "./recovery-ledger";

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

export function antigravityDerivedCandidates(db: DatabaseSync, binding: ManagedBinding) {
  const derived = new Map<string, DerivedCandidate>();
  const queueItems: ClaudeHostWork[] = [];
  const archivedLocalReceipts = new Set<string>();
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
  const scope = {
    key: antigravityQueueEvidenceKey(binding),
    sessionId,
    workspaceId,
    executionMode: EXECUTION_MODE,
  };
  if (
    db.prepare("SELECT 1 FROM sqlite_schema WHERE name='claude_host_states' AND type='table'").get()
  ) {
    const row = db
      .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
      .get(scope.key);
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
      for (const item of state.work as ClaudeHostWork[]) {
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
        queueItems.push(item);
      }
    }
  }
  const queueHistory = queueEvidenceSnapshot(db, queueItems, scope);
  for (const item of queueItems) {
    const origin = identifier(item.originRequestId);
    // An archive established as local-only cannot supply a native execution.
    // A separate task or native claim is still included in the union below.
    const archive = readAgyQueueArchive(db, queueItems, item, scope, queueHistory);
    if (archive) {
      for (const receiptId of archive.localReceiptIds) archivedLocalReceipts.add(receiptId);
      continue;
    }
    // A claimed item can still be preparing. Its native attempt is checked at the write point.
    if (
      ["pending", "claimed", "cancelled"].includes(item.status) &&
      item.dispatchedAt === undefined &&
      item.outcomeUnconfirmed !== true
    )
      continue;
    const execution = identifier(item.requestId);
    const deviceId = identifier(item.deviceId);
    if (!execution || execution === origin) throw new Error("Missing Antigravity queue execution");
    add({
      requestId: execution,
      originId: origin,
      queue: true,
      deviceId,
      ...(!deviceId && { invalid: true as const }),
      attempt: item.status === "succeeded" ? "started" : "possibly-dispatched",
    });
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
  return { derived, queueItems, queueHistory, scope, archivedLocalReceipts };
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

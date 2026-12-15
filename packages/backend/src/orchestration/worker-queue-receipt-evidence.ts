import type { DatabaseSync } from "node:sqlite";
import { isObject } from "../orchestration-worker-state";

export const serialQueuePrefix = "serial-session-queue:";

type Slot = { id: string; origin: string; execution: string; device: string };
export type WorkerQueueEvidence = {
  complete: boolean;
  original: Slot[];
  conflicts: string[];
};

const identifier = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value === value.trim();

export function queuedExecutionId(value: unknown): string | undefined {
  return identifier(value) ? value : undefined;
}

export function workerQueueEvidence(
  db: DatabaseSync,
  sessionId: string,
  deviceId: string,
  requestId: string,
  executionId?: string,
): WorkerQueueEvidence {
  const result: WorkerQueueEvidence = { complete: true, original: [], conflicts: [] };
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='claude_host_states'").get())
    return result;
  const prefix = `${serialQueuePrefix}${sessionId}:`;
  const rows = db
    .prepare(`SELECT record FROM claude_host_states
      WHERE session_id=? OR (session_id>=? AND session_id<? AND length(session_id)=length(?)+64)`)
    .iterate(sessionId, prefix, `${prefix}\uffff`, prefix);
  for (const row of rows) {
    const state: unknown = JSON.parse(String(row.record));
    if (
      !isObject(state) ||
      state.version !== 1 ||
      !Array.isArray(state.work) ||
      state.work.some((item) => !isObject(item))
    ) {
      result.complete = false;
      continue;
    }
    for (const item of state.work) {
      if (item.kind !== "queue") continue;
      const origin = item.originRequestId;
      const device = item.originDeviceId;
      const id = item.id;
      const execution = item.requestId;
      if (origin === requestId && device === deviceId && identifier(id) && identifier(execution))
        result.original.push({ id, origin, device, execution });
      else if (origin === requestId) result.complete = false;
      else if (executionId && [origin, id, execution].includes(executionId))
        result.conflicts.push(executionId);
    }
  }
  if (
    executionId &&
    db.prepare("SELECT 1 FROM sqlite_schema WHERE name='worker_dispatch_queue_items'").get() &&
    db
      .prepare(`SELECT 1 FROM worker_dispatch_queue_items
      WHERE dispatch_id<>? AND (dispatch_id=? OR steer_request_id=? OR (worker_id=? AND work_id=?))`)
      .get(requestId, executionId, executionId, sessionId, executionId)
  )
    result.conflicts.push(executionId);
  return result;
}

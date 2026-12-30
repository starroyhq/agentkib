import type { DatabaseSync } from "node:sqlite";
import { isObject } from "../orchestration-worker-state";
import { serialQueuePrefix } from "../sessions/serial-queue-requests";
export { serialQueuePrefix } from "../sessions/serial-queue-requests";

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
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='worker_dispatches'").get()) {
    const columns = db.prepare("PRAGMA table_info(worker_dispatches)").all() as Array<{
      name?: unknown;
    }>;
    if (!columns.some((column) => column.name === "lane_id")) result.complete = false;
    else if (
      db
        .prepare(
          "SELECT 1 FROM worker_dispatches WHERE request_id=? AND worker_id=? AND lane_id IS NULL LIMIT 1",
        )
        .get(requestId, sessionId)
    )
      result.complete = false;
  }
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
      const reviewOrigin =
        isObject(item.workerReview) && identifier(item.workerReview.requestId)
          ? item.workerReview.requestId
          : undefined;
      const device = item.originDeviceId;
      const id = item.id;
      const execution = item.requestId;
      if (
        (origin === requestId || reviewOrigin === requestId) &&
        device === deviceId &&
        identifier(id) &&
        identifier(execution)
      )
        result.original.push({ id, origin, device, execution });
      else if (origin === requestId || reviewOrigin === requestId) result.complete = false;
      else if (executionId && [origin, reviewOrigin, id, execution].includes(executionId))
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
  if (
    executionId &&
    db.prepare("SELECT 1 FROM sqlite_schema WHERE name='worker_dispatches'").get() &&
    db
      .prepare(`SELECT 1
        FROM worker_dispatches AS dispatch
        LEFT JOIN managed_commands AS command ON command.request_id=dispatch.request_id
        WHERE dispatch.request_id<>? AND dispatch.worker_id=? AND dispatch.device_id=?
          AND (dispatch.request_id=? OR
            json_extract(command.result,'$.queuedSubmission.requestId')=? OR
            json_extract(command.result,'$.queuedSubmission.id')=?)
        LIMIT 1`)
      .get(requestId, sessionId, deviceId, executionId, executionId, executionId)
  )
    result.conflicts.push(executionId);
  return result;
}

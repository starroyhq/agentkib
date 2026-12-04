import type { DatabaseSync } from "node:sqlite";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { withManagedLedgerReader } from "../../managed-ledger";
import { hasWorkerTasksTable } from "../../orchestration-turn-sources";
import type { ClaudeHostWork } from "./claude-host-state";
import { ClaudeUndispatchedError } from "./claude-runner-errors";
import { registeredClaudeReviewTask } from "./claude-review-delegation";

const workerLanes = `
  SELECT lead.session_id AS leadId, lead.record AS record, json_extract(lane.value, '$.id') AS laneId
  FROM orchestration_leads lead, json_each(lead.record, '$.lanes') lane
  WHERE CASE WHEN lane.type = 'object' THEN json_extract(lane.value, '$.sessionId') END = ?
`;

/** The registered task binds an in-process worker control to its current Lead and device. */
export function registeredClaudeTaskAllowed(
  database: DatabaseSync,
  sessionId: string,
  requestId: unknown,
  deviceId: unknown,
): boolean {
  if (
    typeof requestId !== "string" ||
    typeof deviceId !== "string" ||
    !hasWorkerTasksTable(database)
  )
    return false;
  return (
    database
      .prepare(`
    WITH lanes AS (${workerLanes})
    SELECT 1 FROM lanes JOIN orchestration_worker_tasks task
      ON task.lead_id = lanes.leadId AND task.lane_id = lanes.laneId
    WHERE task.request_id = ? AND task.source = 'worker-send'
      AND json_extract(lanes.record, '$.deviceId') = ?
      AND json_extract(lanes.record, '$.paused') = 0
  `)
      .get(sessionId, requestId, deviceId) !== undefined
  );
}

export function canWriteClaudeWorkerTask(
  dataDir: string,
  sessionId: string,
  requestId: unknown,
  deviceId: unknown,
  allowReview = false,
): boolean {
  try {
    return (
      withManagedLedgerReader(
        dataDir,
        (database) =>
          registeredClaudeTaskAllowed(database, sessionId, requestId, deviceId) ||
          (allowReview && !!registeredClaudeReviewTask(database, sessionId, requestId, deviceId)),
      ) === true
    );
  } catch {
    // A failing ledger read provides no current delegation authority.
    return false;
  }
}

export function assertClaudeWorkerTaskWrite(
  dataDir: string,
  sessionId: string,
  requestId: unknown,
  deviceId: unknown,
  allowReview: boolean,
): void {
  if (!canWriteClaudeWorkerTask(dataDir, sessionId, requestId, deviceId, allowReview))
    throw new ClaudeUndispatchedError(REMOTE_ERROR_CODES.delegationPaused);
}

/** Retain eligible FIFO order while a different Lead's task is on hold. */
export function pausedClaudeWorkerItems(
  database: DatabaseSync,
  sessionId: string,
  items: readonly ClaudeHostWork[],
): ReadonlySet<string> {
  const queue = items.filter(
    (item) => item.kind === "queue" && (item.originRequestId || item.workerReview),
  );
  const held = new Set(
    queue
      .filter((item) => !claudeQueuedReviewAllowed(database, sessionId, item))
      .map(({ id }) => id),
  );
  if (!queue.length || !hasWorkerTasksTable(database)) return held;
  // Editing replaces originRequestId for display. The original add receipt still
  // binds the task's registered request to the same durable queue item ID.
  const rows = database
    .prepare(`
    WITH lanes AS (${workerLanes}),
    candidates AS (
      SELECT json_extract(value, '$[0]') AS id, json_extract(value, '$[1]') AS origin
      FROM json_each(?)
    )
    SELECT candidate.id FROM candidates candidate, lanes
    WHERE json_extract(lanes.record, '$.paused') = 1 AND (
      EXISTS (
        SELECT 1 FROM orchestration_worker_tasks task
        WHERE task.lead_id = lanes.leadId AND task.lane_id = lanes.laneId
          AND task.source = 'worker-send' AND task.request_id = candidate.origin
      ) OR (
        EXISTS (
          SELECT 1 FROM managed_commands edited
          WHERE edited.request_id = candidate.origin AND edited.session_id = ?
            AND json_extract(edited.evidence, '$.operation') = 'queue-update'
        ) AND EXISTS (
          SELECT 1 FROM orchestration_worker_tasks task JOIN managed_commands original
            ON original.request_id = task.request_id
          WHERE task.lead_id = lanes.leadId AND task.lane_id = lanes.laneId
            AND task.source = 'worker-send' AND original.session_id = ?
            AND original.phase = 'resolved'
            AND json_extract(original.evidence, '$.operation') = 'queue-add'
            AND json_extract(original.result, '$.queuedSubmission.id') = candidate.id
        )
      )
    )
  `)
    .all(
      sessionId,
      JSON.stringify(queue.map(({ id, originRequestId }) => [id, originRequestId])),
      sessionId,
      sessionId,
    ) as { id: string }[];
  for (const { id } of rows) held.add(id);
  return held;
}

export function claudeQueuedReviewAllowed(
  database: DatabaseSync,
  sessionId: string,
  item: ClaudeHostWork,
): boolean {
  const review = item.workerReview;
  return (
    !review ||
    (item.deviceId === item.originDeviceId &&
      !!registeredClaudeReviewTask(
        database,
        sessionId,
        review.requestId,
        item.originDeviceId,
        review,
      ))
  );
}

export function firstClaudeQueueWork(
  database: DatabaseSync,
  sessionId: string,
  work: readonly ClaudeHostWork[],
): ClaudeHostWork | undefined {
  const candidates = work.filter(
    (item) => item.kind === "queue" && item.status === "pending" && !item.requiresUpgradeResume,
  );
  const held = pausedClaudeWorkerItems(database, sessionId, candidates);
  return candidates.find(({ id }) => !held.has(id));
}

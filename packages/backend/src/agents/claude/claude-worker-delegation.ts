import type { DatabaseSync } from "node:sqlite";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { withManagedLedgerReader } from "../../managed-ledger";
import {
  hasWorkerTasksTable,
  pausedWorkerTaskQueueItemIds,
} from "../../orchestration-turn-sources";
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
  for (const id of pausedWorkerTaskQueueItemIds(database, sessionId, queue)) held.add(id);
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
  eligible?: (item: ClaudeHostWork) => boolean,
): ClaudeHostWork | undefined {
  const candidates = work.filter(
    (item) => item.kind === "queue" && item.status === "pending" && !item.requiresUpgradeResume,
  );
  const held = pausedClaudeWorkerItems(database, sessionId, candidates);
  return candidates.find((item) => !held.has(item.id) && (!eligible || eligible(item)));
}

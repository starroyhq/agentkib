import type { DatabaseSync } from "node:sqlite";
import type { Lead } from "../../orchestration-registry";
import { hasWorkerTasksTable } from "../../orchestration-turn-sources";
import { WorkerReviewLedger } from "../../worker-review/ledger";
import { REVIEW_EXPIRY_MS, reviewLeadPause, type WorkerReview } from "../../worker-review/model";

export type ClaudeReviewClaim = { leadId: string; exchange: string; requestId: string };

/** Both the durable review claim and the registered task must still name this recipient. */
export function registeredClaudeReviewTask(
  database: DatabaseSync,
  sessionId: string,
  requestId: unknown,
  deviceId: unknown,
  queued?: ClaudeReviewClaim,
): ClaudeReviewClaim | undefined {
  if (
    typeof requestId !== "string" ||
    typeof deviceId !== "string" ||
    !hasWorkerTasksTable(database) ||
    !WorkerReviewLedger.exists(database)
  )
    return;
  const rows = database
    .prepare(`
    SELECT review.lead_id AS leadId, review.record AS reviewRecord, lead.record AS leadRecord,
           task.lane_id AS laneId
    FROM orchestration_worker_reviews review
    JOIN orchestration_leads lead ON lead.session_id = review.lead_id
    JOIN orchestration_worker_tasks task ON task.lead_id = lead.session_id
    WHERE review.finished_at IS NULL AND task.source = 'host-forwarded' AND task.turn_id IS NULL
      AND task.request_id = ? AND json_extract(review.record, '$.delivery.requestId') = task.request_id
  `)
    .all(requestId);
  for (const row of rows) {
    const lead = JSON.parse(String(row.leadRecord)) as Lead;
    const review = JSON.parse(String(row.reviewRecord)) as WorkerReview;
    if (queued && (queued.leadId !== row.leadId || queued.exchange !== review.exchange)) continue;
    const recipient = review.participants[review.waitingFor];
    const delivery = review.delivery;
    if (
      recipient?.sessionId !== sessionId ||
      recipient.laneId !== row.laneId ||
      lead.deviceId !== deviceId ||
      delivery.deviceId !== deviceId ||
      reviewLeadPause(lead) !== undefined ||
      review.finishedAt !== undefined ||
      review.hold ||
      Date.now() >= review.updatedAt + REVIEW_EXPIRY_MS ||
      (queued
        ? !["dispatching", "unknown", "queued"].includes(delivery.status)
        : delivery.status !== "dispatching")
    )
      continue;
    if (
      !Object.values(review.participants).every((person) =>
        lead.lanes.some(
          (lane) =>
            lane.id === person.laneId &&
            lane.sessionId === person.sessionId &&
            lane.workspaceId === person.workspaceId,
        ),
      )
    )
      continue;
    return { leadId: String(row.leadId), exchange: review.exchange, requestId };
  }
}

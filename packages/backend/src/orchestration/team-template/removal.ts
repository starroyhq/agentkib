import type { DatabaseSync } from "node:sqlite";
import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import type { Lane, Lead } from "../../orchestration-registry";
import {
  readUnreportedStartedTasks,
  workerTaskUnknownKey,
} from "../../orchestration-worker-task-recovery";
import { WorkerReviewLedger } from "../../worker-review/ledger";

export function assertTeamRemovalSettled(
  database: DatabaseSync,
  lead: Lead,
  removed: readonly Lane[],
) {
  if (!removed.length) return;
  const ids = new Set(removed.map(({ id }) => id));
  const relatedOrUnattributed = (sources: readonly string[] | undefined) =>
    !sources?.length || sources.some((id) => ids.has(id));
  if (
    lead.deliveringReports?.length ||
    lead.legacyUnconfirmedReports?.length ||
    lead.pendingQuitReports?.some(({ laneId }) => ids.has(laneId)) ||
    [...(lead.reportDeliveries ?? []), ...(lead.providerParkedReports ?? [])].some(
      ({ sourceLaneIds }) => relatedOrUnattributed(sourceLaneIds),
    ) ||
    lead.pendingReports.some((_, index) =>
      (lead.pendingReportParts?.[index] ?? [null]).some((part) =>
        relatedOrUnattributed(part?.sourceLaneIds),
      ),
    )
  )
    throw new Error(codes.workerStateUnavailable);

  const unknown = database.prepare(
    `SELECT 1 FROM orchestration_worker_tasks AS task
     JOIN orchestration_report_keys AS report ON report.lead_id=task.lead_id
       AND report.lane_id=task.lane_id AND report.event_key=? || task.request_id
     WHERE task.lead_id=? AND task.lane_id=? LIMIT 1`,
  );
  if (
    removed.some(
      (lane) =>
        readUnreportedStartedTasks(database, lead.sessionId, lane.id).length ||
        unknown.get(workerTaskUnknownKey(""), lead.sessionId, lane.id),
    )
  )
    throw new Error(codes.workerStateUnavailable);
  if (!WorkerReviewLedger.exists(database)) return;
  const reviews = new WorkerReviewLedger(database);
  if (
    [...reviews.active(lead.sessionId), ...reviews.unreported()].some(
      ({ leadId, participants }) =>
        leadId === lead.sessionId &&
        Object.values(participants).some(({ laneId }) => ids.has(laneId)),
    )
  )
    throw new Error(codes.workerStateUnavailable);
}

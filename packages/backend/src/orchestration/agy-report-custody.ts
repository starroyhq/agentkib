import type { DatabaseSync } from "node:sqlite";
import { hasWorkerReportRequest } from "../worker-report-ledger";
import { leadReportWithdrawalId } from "./lead-report-identities";

/** Identify report custody without importing the dispatch policy. */
export function hasAgyQueuedReport(
  database: DatabaseSync,
  sessionId: string,
  itemId: string,
  originRequestId: string | undefined,
): boolean {
  const origin =
    originRequestId &&
    database
      .prepare(
        `SELECT 1 FROM managed_commands WHERE request_id=? AND session_id=? AND CASE
        WHEN json_valid(evidence) THEN json_type(evidence,'$.projectAgentLeadCreatedAt') IS NOT NULL
        ELSE 0 END`,
      )
      .get(originRequestId, sessionId);
  return !!origin || hasWorkerReportRequest(database, sessionId, originRequestId ?? "", itemId);
}

/** Both withdrawal directions are blockers. An incomplete marker cannot renew write authority. */
export function agyReportHasWithdrawal(
  database: DatabaseSync,
  sessionId: string,
  originRequestId: string,
  itemId?: string,
): boolean {
  return !!database
    .prepare(
      `SELECT 1 FROM managed_commands
       WHERE request_id=? OR (session_id=? AND CASE WHEN json_valid(evidence) THEN
         (request_id=? AND (
           json_extract(evidence,'$.queuedSubmission.status')='cancelled' OR
           json_type(evidence,'$.queuedSubmission.withdrawalRequestId') IS NOT NULL
         )) OR
         (json_extract(evidence,'$.operation')='queue-delete' AND (
           json_extract(evidence,'$.queuedWithdrawal.originRequestId')=? OR
           (length(?)>0 AND json_extract(evidence,'$.queuedWithdrawal.itemId')=?)
         )) ELSE 0 END)
       LIMIT 1`,
    )
    .get(
      leadReportWithdrawalId(originRequestId),
      sessionId,
      originRequestId,
      originRequestId,
      itemId ?? "",
      itemId ?? "",
    );
}

/** One accepted AGY queue admission may carry several members. A later edit is a separate
 * operation on the same custody, including edits whose current item pointer was rolled back. */
export function agyQueuedReportIsFrozen(
  database: DatabaseSync,
  sessionId: string,
  itemId: string,
  originRequestId: string | undefined,
): boolean {
  if (!hasAgyQueuedReport(database, sessionId, itemId, originRequestId)) return false;
  if (!originRequestId || agyReportHasWithdrawal(database, sessionId, originRequestId, itemId))
    return true;
  return !!database
    .prepare(
      `SELECT 1 FROM managed_commands
       WHERE session_id=? AND json_valid(evidence) AND json_extract(evidence,'$.operation')='queue-update'
         AND (request_id=? OR CASE WHEN json_valid(result)
           THEN json_extract(result,'$.queuedSubmission.id')=? END)
       LIMIT 1`,
    )
    .get(sessionId, originRequestId, itemId);
}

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
           (json_extract(evidence,'$.queuedWithdrawal.originRequestId')=? OR
            json_extract(evidence,'$.queueProofV1.originRequestId')=?) OR
           (length(?)>0 AND (
             json_extract(evidence,'$.queuedWithdrawal.itemId')=? OR
             json_extract(evidence,'$.queueProofV1.itemId')=?
           ))
         )) ELSE 0 END)
       LIMIT 1`,
    )
    .get(
      leadReportWithdrawalId(originRequestId),
      sessionId,
      originRequestId,
      originRequestId,
      originRequestId,
      itemId ?? "",
      itemId ?? "",
      itemId ?? "",
    );
}

/** Pending report entries can take back qualification without rewriting the original receipt. */
export function agyQueuedReportHasHold(
  database: DatabaseSync,
  sessionId: string,
  requestId: string,
): boolean {
  if (!database.prepare("SELECT 1 FROM sqlite_schema WHERE name='orchestration_leads'").get())
    return false;
  const hasProjection = !!database
    .prepare("SELECT 1 FROM sqlite_schema WHERE name='worker_report_messages'")
    .get();
  const linkedMembers = hasProjection
    ? `SELECT member.value AS id FROM worker_report_messages AS proof,
        json_each(CASE WHEN json_valid(proof.report_ids) THEN proof.report_ids ELSE '[]' END) AS member
        WHERE proof.session_id=? AND proof.proof_type='request' AND proof.proof_id=?`
    : "SELECT ? AS id WHERE ? IS NULL AND 0";
  return !!database
    .prepare(
      `WITH reports AS (
        SELECT lead.session_id, item.value FROM orchestration_leads AS lead,
          json_each(lead.record,'$.reportDeliveries') AS item
        UNION ALL
        SELECT lead.session_id, item.value FROM orchestration_leads AS lead,
          json_each(lead.record,'$.providerParkedReports') AS item
      ), linked_members AS (${linkedMembers})
      SELECT 1 FROM reports WHERE
        (json_extract(value,'$.failure.code') IN ('legacy-outcome-unknown','outcome-unknown')
          OR json_type(value,'$.verifyTarget') IS NOT NULL
          OR (session_id=? AND json_type(value,'$.attempted')='true'
            AND json_extract(value,'$.reportId') IN (SELECT id FROM linked_members)))
        AND (
          (json_extract(value,'$.verifyTarget.sessionId')=?
            AND json_extract(value,'$.verifyTarget.requestId')=?)
          OR (session_id=? OR json_extract(value,'$.verifyTarget.sessionId')=?)
            AND (json_extract(value,'$.reportId')=? OR
              json_extract(value,'$.reportId') IN (SELECT id FROM linked_members) OR
              EXISTS (SELECT 1 FROM json_each(reports.value,'$.verifyTarget.reportIds') AS member
                WHERE member.value IN (SELECT id FROM linked_members)))
        ) LIMIT 1`,
    )
    .get(sessionId, requestId, sessionId, sessionId, requestId, sessionId, sessionId, requestId);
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

import type { DatabaseSync } from "node:sqlite";
import { hasWorkerReportRequest } from "../worker-report-ledger";

export function activeLeadGeneration(database: DatabaseSync, sessionId: string, deviceId: string) {
  if (!database.prepare("SELECT 1 FROM sqlite_schema WHERE name='orchestration_leads'").get())
    return;
  const row = database
    .prepare(
      `SELECT json_extract(record,'$.createdAt') AS generation
       FROM orchestration_leads
       WHERE session_id=? AND json_extract(record,'$.deviceId')=?
         AND json_extract(record,'$.paused')=0
         AND json_extract(record,'$.reason') IS NOT 'authorization-changed'`,
    )
    .get(sessionId, deviceId);
  return typeof row?.generation === "string" ? row.generation : undefined;
}

/** Undefined is ordinary work. Null is a report without proof of its Lead generation. */
export function queuedLeadReportOrigin(
  database: DatabaseSync,
  sessionId: string,
  itemId: string,
  originRequestId: string | undefined,
): string | null | undefined {
  if (!originRequestId) return;
  const row = database
    .prepare(
      `SELECT json_extract(evidence,'$.operation') AS operation,
              json_type(evidence,'$.projectAgentLeadCreatedAt') AS marker,
              json_extract(evidence,'$.projectAgentLeadCreatedAt') AS generation
       FROM managed_commands WHERE request_id=? AND session_id=?`,
    )
    .get(originRequestId, sessionId);
  if (row?.marker) return typeof row.generation === "string" ? row.generation : null;
  // Compatibility: Old queued reports may have only the original report request proof.
  const editedQueueItemId = row?.operation === "queue-update" ? itemId : undefined;
  return hasWorkerReportRequest(database, sessionId, originRequestId, editedQueueItemId)
    ? null
    : undefined;
}

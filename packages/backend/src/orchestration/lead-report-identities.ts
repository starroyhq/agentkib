import type { LeadReportOptions, ReportDelivery } from "../report-delivery";
import { reportViewIds } from "../worker-report-ledger";
import { quitReportBatchText } from "./quit-report-batch";
import { derivedReportId, leadReportRequestId } from "./report-request-id";
import type { DatabaseSync } from "node:sqlite";

export { leadReportRequestId } from "./report-request-id";

export function leadReportAttemptId(reportId: string, attempt: number): string {
  return attempt === 0
    ? reportId
    : derivedReportId("agentkib-lead-report\0" + reportId, String(attempt));
}

export function leadReportWithdrawalId(reportId: string): string {
  return derivedReportId("agentkib-lead-report-withdrawal", reportId);
}

export function returnedLeadReportId(queueItemId: string): string {
  return derivedReportId("agentkib-returned-serial-report", queueItemId);
}

/**
 * An independent AGY delivery is only valid for the briefing recorded by the current lead.
 * The dispatch options arrive through a public callback, so their `independent` bit cannot be
 * used as an identity claim by itself.
 */
export function isRecordedLeadBriefing(
  database: DatabaseSync,
  sessionId: string,
  reportId: string,
  text: string,
  requestId: string | undefined,
  leadCreatedAt: string | undefined,
): boolean {
  if (!requestId || !leadCreatedAt) return false;
  if (!database.prepare("SELECT 1 FROM sqlite_schema WHERE name='orchestration_leads'").get())
    return false;
  const row = database
    .prepare("SELECT record FROM orchestration_leads WHERE session_id=?")
    .get(sessionId);
  if (!row || typeof row.record !== "string") return false;
  let lead: {
    createdAt?: unknown;
    transferredAt?: unknown;
    reportDeliveries?: unknown;
  };
  try {
    lead = JSON.parse(row.record) as typeof lead;
  } catch {
    return false;
  }
  if (lead.createdAt !== leadCreatedAt || !Array.isArray(lead.reportDeliveries)) return false;
  const briefing = lead.reportDeliveries.find(
    (entry): entry is ReportDelivery =>
      !!entry &&
      typeof entry === "object" &&
      (entry as ReportDelivery).reportId === reportId &&
      (entry as ReportDelivery).text === text &&
      (entry as ReportDelivery).kind === "lead-briefing",
  );
  if (!briefing) return false;
  return (
    requestId ===
    leadReportRequestId(reportId, {
      createdAt: leadCreatedAt,
      ...(typeof lead.transferredAt === "string" && { transferredAt: lead.transferredAt }),
    })
  );
}

export function leadReportDispatchOptions(
  dataDir: string,
  lead: { sessionId: string; createdAt: string; transferredAt?: string },
  report: ReportDelivery,
): [] | [LeadReportOptions] {
  const independent = report.kind === "lead-briefing";
  const standalone =
    report.parts?.some(({ meta }) => meta?.kind === "usage-limit") ||
    quitReportBatchText(report.parts) === report.text;
  if (!lead.transferredAt && !independent && !standalone) return [];
  const requestId = leadReportRequestId(report.reportId, lead);
  return [
    {
      requestId,
      ...(independent && { independent: true }),
      ...(standalone && { standalone: true }),
      reportIds: reportViewIds(dataDir, lead.sessionId, requestId, report),
    },
  ];
}

import type { LeadReportOptions, ReportDelivery } from "../report-delivery";
import { reportViewIds } from "../worker-report-ledger";
import { derivedReportId, leadReportRequestId } from "./report-request-id";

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

export function leadReportDispatchOptions(
  dataDir: string,
  lead: { sessionId: string; createdAt: string; transferredAt?: string },
  report: ReportDelivery,
): [] | [LeadReportOptions] {
  if (!lead.transferredAt && report.kind !== "lead-briefing") return [];
  const requestId = leadReportRequestId(report.reportId, lead);
  return [
    {
      requestId,
      ...(report.kind === "lead-briefing" && { independent: true }),
      reportIds: reportViewIds(dataDir, lead.sessionId, requestId, report),
    },
  ];
}

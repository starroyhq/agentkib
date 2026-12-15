import type { LeadReportOptions, ReportDelivery } from "../report-delivery";
import { reportViewIds } from "../worker-report-ledger";
import { createHash } from "node:crypto";
import { quitReportBatchText } from "./quit-report-batch";

function derivedReportId(id: string, scope: string): string {
  const bytes = createHash("sha256").update(id).update("\0").update(scope).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

export function leadReportAttemptId(reportId: string, attempt: number): string {
  return attempt === 0
    ? reportId
    : derivedReportId("agentkib-lead-report\0" + reportId, String(attempt));
}

export function leadReportRequestId(
  reportId: string,
  lead: { createdAt: string; transferredAt?: string },
): string {
  return lead.transferredAt
    ? derivedReportId("agentkib-transferred-lead-report\0" + reportId, lead.createdAt)
    : reportId;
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

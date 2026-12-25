import { createHash } from "node:crypto";
import type { ReportDelivery } from "../report-delivery";

export function derivedReportId(id: string, scope: string): string {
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

export function leadReportRequestId(
  reportId: string,
  lead: { createdAt: string; transferredAt?: string },
): string {
  return lead.transferredAt
    ? derivedReportId("agentkib-transferred-lead-report\0" + reportId, lead.createdAt)
    : reportId;
}

export function leadReportIdentityKeys(
  lead: { createdAt: string; transferredAt?: string },
  report: ReportDelivery,
): ReadonlySet<string> {
  return new Set([
    report.reportId,
    leadReportRequestId(report.reportId, lead),
    ...(report.verifyTarget ? [report.verifyTarget.requestId] : []),
    ...(Array.isArray(report.verifyTarget?.reportIds) ? report.verifyTarget.reportIds : []),
  ]);
}

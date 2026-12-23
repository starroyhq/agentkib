import type { Lead, addLeadRecord as recordLead } from "../orchestration-registry";
import {
  compactHeldReports,
  orderUsageBacklog,
  sealReportBatch,
  removeUnattemptedReportParts,
  reportRetryDelay,
  retainReportTexts,
  withheldReportNotice,
  type ReportDelivery,
  type ReportFailure,
} from "../report-delivery";
import { mutateLeadReport } from "./lead-report-commit";

export const departedReportFailure = {
  phase: "route",
  code: "report-authorization-changed",
} as const;

export function pruneUnattemptedReports(
  lead: Lead,
  removedLaneIds: ReadonlySet<string>,
  addLeadRecord: typeof recordLead,
): void {
  removeUnattemptedReportParts(lead, removedLaneIds, (report) => {
    const canSplit = Boolean(report.parts?.length);
    addLeadRecord(
      lead,
      "report-delivery",
      null,
      report.reportId,
      canSplit ? "not-dispatched" : "retained",
      departedReportFailure,
    );
    if (canSplit) return [];
    retainReportTexts(lead, [report.text]);
    return [withheldReportNotice(lead, report)];
  });
}

export function deferLeadReport(
  lead: Lead,
  waiting: ReportDelivery,
  now: number,
  failure: ReportFailure,
  addLeadRecord: typeof recordLead,
): boolean {
  return mutateLeadReport(lead, "retry", () => {
    const retained = failure.code === "legacy-outcome-unknown";
    waiting.attempts = (waiting.attempts ?? 0) + 1;
    if (retained) delete waiting.retryAt;
    else waiting.retryAt = Math.max(now, Date.now()) + reportRetryDelay(waiting.attempts);
    if (waiting.failure?.phase !== failure.phase || waiting.failure.code !== failure.code)
      addLeadRecord(
        lead,
        "report-delivery",
        waiting.quitLaneId ?? null,
        waiting.reportId,
        retained ? "retained" : "retrying",
        failure,
      );
    waiting.failure = failure;
    return true;
  });
}

export function enqueueLeadReportDraft(lead: Lead, report: ReportDelivery): void {
  mutateLeadReport(lead, "collect", () => (lead.reportDeliveries ??= []).push(report));
}

export function orderLeadReportDraft(
  lead: Lead,
  eligible: (entry: ReportDelivery) => boolean,
): void {
  mutateLeadReport(lead, "resume", () => orderUsageBacklog(lead, eligible));
}

export function sealLeadReportDraft(
  lead: Lead,
  report: ReportDelivery,
  append?: (report: ReportDelivery) => void,
): void {
  mutateLeadReport(lead, "seal", () => sealReportBatch(report, append));
}

export function compactLeadReportDraft(lead: Lead, limit: number): void {
  mutateLeadReport(lead, "compact", () => {
    lead.pendingReports ??= [];
    if (lead.reason !== "usage-limit" && !lead.reportRetryable && !lead.deliveringReports)
      compactHeldReports(lead, limit);
    if (lead.pendingQuitReports && lead.pendingQuitReports.length > limit)
      lead.pendingQuitReports = lead.pendingQuitReports.slice(-limit);
  });
}

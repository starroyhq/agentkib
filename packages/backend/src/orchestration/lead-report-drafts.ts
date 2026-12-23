import type { Lead, addLeadRecord as recordLead } from "../orchestration-registry";
import {
  compactHeldReports,
  orderUsageBacklog,
  sealReportBatch,
  reportRetryDelay,
  type ReportDelivery,
  type ReportFailure,
} from "../report-delivery";
import { mutateLeadReport } from "./lead-report-commit";

export { pruneUnattemptedReports } from "./pruned-report-batches";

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

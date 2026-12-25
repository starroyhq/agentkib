import type { Lead, addLeadRecord as recordLead } from "../orchestration-registry";
import { removeUnattemptedReportParts, withheldReportNotice } from "./report-batch";
import { retainReportTexts } from "./retained-report-text";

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

import type { ReportDelivery } from "../report-delivery";
import type { DatabaseSync } from "node:sqlite";
import type { Lead } from "../orchestration-registry";
import { authorizeReportDraftEffect } from "./lead-report-commit";
import { reportTransitionFacts } from "./report-transition-facts";
export { reportTransitionFacts } from "./report-transition-facts";

function removalFacts(
  current: Readonly<Lead>,
  report: Readonly<ReportDelivery>,
  expected: Readonly<ReportDelivery>,
  disposition: "remove" | "retain" | "renew",
) {
  return reportTransitionFacts({
    action: "clear",
    currentGeneration: current.createdAt,
    report,
    expectedReportId: expected.reportId,
    expectedText: expected.text,
    expectedReportIds: expected.verifyTarget?.reportIds ?? [expected.reportId],
    hasIndependentSource: true,
    scope: [current.sessionId, current.createdAt, current.deviceId, current.revision],
    writes: [`report:delivery:${disposition}`],
  });
}

/** An ordinary removal still has to identify the exact stored report and the effect. */
export function permitReportRemoval(
  database: DatabaseSync,
  current: Readonly<Lead>,
  report: Readonly<ReportDelivery>,
  expected: Readonly<ReportDelivery>,
  disposition: "remove",
) {
  return authorizeReportDraftEffect(
    database,
    current,
    removalFacts(current, report, expected, disposition),
  );
}

import type { ReportDelivery } from "../report-delivery";

export type ReportTransitionAction =
  | "dispatch"
  | "attempt"
  | "take"
  | "settle"
  | "transfer"
  | "recover"
  | "return";

export type ReportTransitionResult =
  | { effect: "allow" }
  | { effect: "hold"; reason: "missing-evidence" | "identity-changed" | "outcome-unknown" }
  | { effect: "reject"; reason: "stale-report" | "withdrawn-report" };

export type ReportTransitionEvidence = {
  action: ReportTransitionAction;
  currentGeneration: string;
  report: Pick<
    ReportDelivery,
    "reportId" | "text" | "verifyTarget" | "sourceLaneIds" | "attempted" | "failure"
  >;
  expectedReportId: string;
  expectedText?: string;
  expectedReportIds?: readonly string[];
  expectedRequestId?: string;
  expectedSessionId?: string;
  expectedGeneration?: string;
  hasIndependentSource: boolean;
  outcome?: "accepted" | "not-dispatched" | "unknown";
};

function ids(report: Pick<ReportDelivery, "reportId" | "verifyTarget">): readonly string[] {
  return report.verifyTarget?.reportIds ?? [report.reportId];
}

function sameIds(actual: readonly string[], expected: readonly string[] | undefined): boolean {
  return (
    !!expected &&
    actual.length === expected.length &&
    actual.every((id, index) => id === expected[index])
  );
}

/**
 * The report writer uses this gate before choosing an effect. It proves the
 * immutable report identity first and leaves missing or contradictory evidence
 * in a hold state. Callers still perform their own provider-specific checks.
 */
export function reportTransitionAuthority(
  evidence: ReportTransitionEvidence,
): ReportTransitionResult {
  const { report, action } = evidence;
  if (report.reportId !== evidence.expectedReportId) {
    return { effect: "reject", reason: "stale-report" };
  }
  if (evidence.expectedText !== undefined && report.text !== evidence.expectedText) {
    return { effect: "hold", reason: "identity-changed" };
  }
  if (!sameIds(ids(report), evidence.expectedReportIds)) {
    return { effect: "hold", reason: "identity-changed" };
  }
  const target = report.verifyTarget;
  if (
    evidence.expectedRequestId !== undefined &&
    target?.requestId !== evidence.expectedRequestId
  ) {
    return { effect: "hold", reason: "identity-changed" };
  }
  if (
    evidence.expectedSessionId !== undefined &&
    target?.sessionId !== evidence.expectedSessionId
  ) {
    return { effect: "hold", reason: "identity-changed" };
  }
  if (
    evidence.expectedGeneration !== undefined &&
    evidence.currentGeneration !== evidence.expectedGeneration
  ) {
    return { effect: "hold", reason: "identity-changed" };
  }
  if (!evidence.hasIndependentSource) {
    return { effect: "hold", reason: "missing-evidence" };
  }
  if (action === "attempt" && (report.attempted || target)) {
    return { effect: "hold", reason: "outcome-unknown" };
  }
  if ((action === "settle" || action === "recover") && evidence.outcome === "unknown") {
    return { effect: "hold", reason: "outcome-unknown" };
  }
  if (action === "return" && target) {
    return { effect: "hold", reason: "missing-evidence" };
  }
  return { effect: "allow" };
}

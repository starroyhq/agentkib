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

type ReportIdentity = "match" | "stale-report" | "identity-changed";

/**
 * Facts are the only value a report adapter may produce. They contain no
 * consumable effect. A later call to transitionAuthority is required before a
 * report can be taken, settled, or returned.
 */
export type ReportTransitionFacts = {
  action: ReportTransitionAction;
  identity: ReportIdentity;
  source: "independent" | "missing";
  attempted: boolean;
  hasTarget: boolean;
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
export function reportTransitionFacts(evidence: ReportTransitionEvidence): ReportTransitionFacts {
  const { report, action } = evidence;
  let identity: ReportIdentity = "match";
  if (report.reportId !== evidence.expectedReportId) identity = "stale-report";
  else if (
    (evidence.expectedText !== undefined && report.text !== evidence.expectedText) ||
    !sameIds(ids(report), evidence.expectedReportIds)
  )
    identity = "identity-changed";
  const target = report.verifyTarget;
  if (evidence.expectedRequestId !== undefined && target?.requestId !== evidence.expectedRequestId)
    identity = "identity-changed";
  if (evidence.expectedSessionId !== undefined && target?.sessionId !== evidence.expectedSessionId)
    identity = "identity-changed";
  if (
    evidence.expectedGeneration !== undefined &&
    evidence.currentGeneration !== evidence.expectedGeneration
  )
    identity = "identity-changed";
  return {
    action,
    identity,
    source: evidence.hasIndependentSource ? "independent" : "missing",
    attempted: report.attempted === true,
    hasTarget: target !== undefined,
    outcome: evidence.outcome,
  };
}

/**
 * The sole report permit issuer. Adapters must not return or consume `allow`
 * directly. This is the report branch of the shared transition authority and
 * is deliberately the only function in this module that emits a permit.
 */
export function transitionAuthority(facts: ReportTransitionFacts): ReportTransitionResult {
  if (facts.identity === "stale-report") return { effect: "reject", reason: "stale-report" };
  if (facts.identity === "identity-changed") return { effect: "hold", reason: "identity-changed" };
  if (facts.source === "missing") return { effect: "hold", reason: "missing-evidence" };
  if (facts.action === "attempt" && (facts.attempted || facts.hasTarget))
    return { effect: "hold", reason: "outcome-unknown" };
  if ((facts.action === "settle" || facts.action === "recover") && facts.outcome === "unknown")
    return { effect: "hold", reason: "outcome-unknown" };
  if (facts.action === "return" && facts.hasTarget)
    return { effect: "hold", reason: "missing-evidence" };
  return { effect: "allow" };
}

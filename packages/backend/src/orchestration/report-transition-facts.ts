import type { ReportDelivery } from "../report-delivery";
import type { TransitionReportAction } from "../sessions/transition-authority";
import { stableJson } from "../sessions/control-fingerprint";

export type ReportTransitionAction = TransitionReportAction;

export type ReportTransitionResult =
  | { effect: "allow" }
  | { effect: "hold"; reason: "missing-evidence" | "identity-changed" | "outcome-unknown" }
  | { effect: "reject"; reason: "stale-report" | "withdrawn-report" };

export type ReportTransitionEvidence = {
  action: ReportTransitionAction;
  currentGeneration: string;
  report: Readonly<ReportDelivery>;
  expectedReportId: string;
  expectedText?: string;
  expectedReportIds?: readonly string[];
  expectedRequestId?: string;
  expectedSessionId?: string;
  expectedGeneration?: string;
  hasIndependentSource: boolean;
  outcome?: "accepted" | "not-dispatched" | "unknown";
  scope?: readonly unknown[];
  writes?: readonly string[];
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
  objectId: string;
  writeSet: readonly string[];
};

const subjects = new WeakMap<ReportTransitionFacts, string>();

export function reportTransitionSubject(
  facts: ReportTransitionFacts,
): Readonly<ReportDelivery> | undefined {
  const subject = subjects.get(facts);
  return subject === undefined ? undefined : JSON.parse(subject);
}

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
export function reportTransitionFacts<A extends ReportTransitionAction>(
  evidence: ReportTransitionEvidence & { action: A },
): ReportTransitionFacts & { action: A } {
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
  const facts = Object.freeze({
    action,
    identity,
    source: evidence.hasIndependentSource ? ("independent" as const) : ("missing" as const),
    attempted: report.attempted === true,
    hasTarget: target !== undefined,
    outcome: evidence.outcome,
    objectId: evidence.scope
      ? stableJson([evidence.scope, report, evidence.expectedRequestId, evidence.expectedSessionId])
      : evidence.expectedReportId,
    writeSet: Object.freeze([...(evidence.writes ?? [`report:${evidence.action}`])]),
  });
  subjects.set(facts, stableJson(report));
  return facts;
}

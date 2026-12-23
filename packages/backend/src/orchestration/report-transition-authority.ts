import type { ReportDelivery } from "../report-delivery";
import type { TransitionReportAction } from "../sessions/transition-authority";
import { stableJson } from "../sessions/control-fingerprint";
import { transitionAuthority } from "../sessions/transition-authority";
import type { DatabaseSync } from "node:sqlite";
import type { Lead } from "../orchestration-registry";

export type ReportTransitionAction = TransitionReportAction;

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
    objectId: evidence.scope
      ? stableJson([evidence.scope, report, evidence.expectedRequestId, evidence.expectedSessionId])
      : evidence.expectedReportId,
    writeSet: evidence.writes ?? [`report:${evidence.action}`],
  };
}

/** An ordinary removal still has to identify the exact stored report and the effect. */
export function permitReportRemoval(
  database: DatabaseSync,
  current: Readonly<Lead>,
  report: Readonly<ReportDelivery>,
  expected: Readonly<ReportDelivery>,
  disposition: "remove" | "retain" | "renew",
) {
  const writes = [`report:delivery:${disposition}`];
  const facts = reportTransitionFacts({
    action: "clear",
    currentGeneration: current.createdAt,
    report,
    expectedReportId: expected.reportId,
    expectedText: expected.text,
    expectedReportIds: expected.verifyTarget?.reportIds ?? [expected.reportId],
    hasIndependentSource: database.isTransaction,
    scope: [current.sessionId, current.createdAt, current.deviceId, current.revision],
    writes,
  });
  const decision = transitionAuthority({ kind: "report", ...facts });
  if (decision.effect === "allow-clear")
    return { permit: decision.permit, objectId: facts.objectId, writes };
}

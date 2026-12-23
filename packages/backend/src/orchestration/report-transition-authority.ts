import type { ReportDelivery } from "../report-delivery";
import type { TransitionReportAction } from "../sessions/transition-authority";
import { stableJson } from "../sessions/control-fingerprint";
import { consumeTransitionPermit, transitionAuthority } from "../sessions/transition-authority";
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
): boolean {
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
  if (decision.effect !== "allow-clear") return false;
  consumeTransitionPermit(decision.permit, "clear", facts.objectId, writes);
  return true;
}

function reportCommitState(lead: Readonly<Omit<Lead, "lanes">> | null) {
  if (!lead) return null;
  const {
    sessionId,
    createdAt,
    revision,
    reportDeliveries,
    providerParkedReports,
    pendingReports,
    pendingReportParts,
    pendingQuitReports,
    deliveringReports,
    legacyUnconfirmedReports,
    autoTurns,
    recentAutoTurns,
    autoTurnWarning,
  } = lead;
  return {
    sessionId,
    createdAt,
    revision,
    reports: {
      reportDeliveries,
      providerParkedReports,
      pendingReports,
      pendingReportParts,
      pendingQuitReports,
      deliveringReports,
      legacyUnconfirmedReports,
      autoTurns,
      recentAutoTurns,
      autoTurnWarning,
    },
  };
}

/** Commit all report fields on this exact Lead generation in the existing write transaction. */
export function authorizeLeadReportCommit(
  database: DatabaseSync,
  sessionId: string,
  observed: Readonly<Omit<Lead, "lanes">> | null,
  next: Readonly<Omit<Lead, "lanes">> | null,
): void {
  const stored = database
    .prepare("SELECT record FROM orchestration_leads WHERE session_id=?")
    .get(sessionId);
  const current = typeof stored?.record === "string" ? JSON.parse(stored.record) : null;
  const previous = reportCommitState(observed);
  if (stableJson(reportCommitState(current)) !== stableJson(previous))
    throw new Error("control-outcome-unconfirmed");
  const proposed = reportCommitState(next);
  const subject = stableJson([sessionId, previous, proposed]);
  const before = previous?.reports;
  const after = proposed?.reports;
  const writes = Object.keys(before ?? after ?? {})
    .sort()
    .filter(
      (key) =>
        stableJson(before?.[key as keyof typeof before]) !==
        stableJson(after?.[key as keyof typeof after]),
    );
  const decision = transitionAuthority({
    kind: "lead-report-commit",
    previous,
    proposed,
    sessionId,
    inTransaction: database.isTransaction,
  });
  if (decision.effect !== "allow-lead-report-commit")
    throw new Error("control-outcome-unconfirmed");
  consumeTransitionPermit(
    decision.permit,
    "lead-report-commit",
    subject,
    writes.length ? writes : ["unchanged"],
  );
}

export function saveLeadWithReportCommit(
  database: DatabaseSync,
  sessionId: string,
  before: Readonly<Omit<Lead, "lanes">> | null,
  next: Omit<Lead, "lanes"> & { lanes: unknown[] },
): void {
  authorizeLeadReportCommit(database, sessionId, before, next);
  database
    .prepare(
      "INSERT INTO orchestration_leads(session_id,record) VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET record=excluded.record",
    )
    .run(sessionId, JSON.stringify(next));
}

export function deleteLeadWithReportCommit(
  database: DatabaseSync,
  sessionId: string,
  before: Readonly<Lead>,
): void {
  authorizeLeadReportCommit(database, sessionId, before, null);
  database.prepare("DELETE FROM orchestration_leads WHERE session_id=?").run(sessionId);
}

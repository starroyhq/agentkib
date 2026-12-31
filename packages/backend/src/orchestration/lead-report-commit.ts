import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import type { Lead, addLeadRecord as recordLead } from "../orchestration-registry";
import type { ReportDelivery } from "../report-delivery";
import { captureManagedWriteEpoch } from "../managed/managed-write-epoch";
import { registerManagedCommitter } from "../managed/transition-write-sink";
import { stableJson } from "../sessions/control-fingerprint";
import {
  consumeTransitionPermit,
  reportDraftWrites,
  transitionAuthority,
  type ReportDraftAction,
  type TransitionPermit,
} from "../sessions/transition-authority";
import {
  reportTransitionFacts,
  reportTransitionSubject,
  type ReportTransitionFacts,
} from "./report-transition-facts";
import { isExactLeadAutoTurn, type LeadAutoTurnPlan } from "./lead-auto-turn-plan";
import { reportDraftState, type ReportDraftState } from "./lead-report-record";
import { awaitsProviderResume } from "./report-batch";
import { departedReportFailure, pruneUnattemptedReports } from "./pruned-report-batches";
import { retainReportTexts } from "./retained-report-text";
import { writeLeadReportSubmitGate } from "./lead-report-submit-store";
import { leadResumePolicy } from "./lead-scope";
import { stageWorkerAuthorityChange } from "./worker-effect";

type StoredLead = Omit<Lead, "lanes"> & { lanes: unknown[] };
export type ReportDraftEvidence = {
  readonly permit: TransitionPermit;
};
type ProvenDraftAction = "settle" | "return" | "transfer" | "briefing" | "clear" | "park";
const requiresReportEvidence: ReadonlySet<ReportDraftAction> = new Set<ProvenDraftAction>([
  "settle",
  "return",
  "transfer",
  "briefing",
  "clear",
  "park",
]);

type ReportDraftIntent = ReportTransitionFacts & { action: ProvenDraftAction };
type SingleReportDraftIntent = ReportTransitionFacts & {
  action: Exclude<ProvenDraftAction, "park" | "transfer">;
};
type ReportCommitEvidence = {
  database: DatabaseSync;
  current: () => boolean;
  scope: string;
  expected: ReportDraftState;
};
const reportEvidence = new WeakMap<TransitionPermit, ReportCommitEvidence>();

type Draft = {
  database: DatabaseSync;
  id: string;
  generation: string;
  original: string | null;
  current: () => boolean;
  reports: ReportDraftState;
  poisoned?: true;
};
const drafts = new WeakMap<Readonly<StoredLead>, Draft>();

type LeadRow = { database: DatabaseSync; id: string; before: string | null; after: string | null };
const leadTickets = new WeakMap<object, LeadRow>();

const commitLeadRow = registerManagedCommitter("orchestration_leads", consumeLeadCommitTicket);

function consumeLeadCommitTicket(
  ticket: object,
  database: DatabaseSync,
  id: string,
  before: string | null,
  after: string | null,
): boolean {
  const expected = leadTickets.get(ticket);
  if (
    !expected ||
    expected.database !== database ||
    expected.id !== id ||
    expected.before !== before ||
    expected.after !== after
  )
    return false;
  return leadTickets.delete(ticket);
}

function same(a: unknown, b: unknown): boolean {
  return stableJson(a) === stableJson(b);
}

function persistedLead(record: string) {
  return JSON.parse(record) as StoredLead;
}

export function openLeadReportDraft(
  database: DatabaseSync,
  lead: StoredLead,
  transferringFrom?: string,
): void {
  if (!database.isTransaction || drafts.has(lead)) throw new Error("lead-report-draft-unavailable");
  const read = database.prepare("SELECT record FROM orchestration_leads WHERE session_id=?");
  const row = read.get(lead.sessionId);
  const origin = transferringFrom ? read.get(transferringFrom) : row;
  const previous = typeof origin?.record === "string" ? persistedLead(origin.record) : null;
  const reports = reportDraftState(persistedLead(JSON.stringify(lead)));
  if (
    !same(reports, reportDraftState(previous)) ||
    (transferringFrom && (row || !previous || lead.previousLeadSessionId !== transferringFrom)) ||
    (!transferringFrom && previous && previous.createdAt !== lead.createdAt)
  )
    throw new Error("managed-report-effect-required");
  drafts.set(lead, {
    database,
    id: lead.sessionId,
    generation: lead.createdAt,
    original: typeof row?.record === "string" ? row.record : null,
    current: captureManagedWriteEpoch(database),
    reports: structuredClone(reports),
  });
}

function assertDraft(database: DatabaseSync, lead: StoredLead): void {
  const draft = drafts.get(lead);
  if (
    draft?.database !== database ||
    draft.poisoned ||
    !draft.current() ||
    draft.id !== lead.sessionId ||
    draft.generation !== lead.createdAt ||
    !same(draft.reports, reportDraftState(lead))
  )
    throw new Error("managed-report-effect-required");
}

function reportScope(lead: Readonly<Lead>): string {
  return stableJson([
    lead.sessionId,
    lead.createdAt,
    lead.deviceId,
    lead.revision,
    reportDraftState(lead),
  ]);
}

function issueReportDraftEffect(
  database: DatabaseSync,
  lead: Readonly<Lead>,
  facts: ReportDraftIntent,
  expected: ReportDraftState,
): ReportDraftEvidence | undefined {
  if (!database.isTransaction) return;
  expected = structuredClone(expected);
  const scope = reportScope(lead);
  const objectId = stableJson([scope, facts.objectId, expected]);
  const decision = transitionAuthority({ kind: "report", ...facts, objectId });
  if (decision.effect !== `allow-${facts.action}` || !("permit" in decision) || !decision.permit)
    return;
  reportEvidence.set(decision.permit, {
    database,
    current: captureManagedWriteEpoch(database),
    scope,
    expected,
  });
  return { permit: decision.permit };
}

/** Derive the only writable report image from the verified report and its disposition. */
export function authorizeReportDraftEffect(
  database: DatabaseSync,
  lead: Readonly<Lead>,
  facts: SingleReportDraftIntent,
): ReportDraftEvidence | undefined {
  return prepareSingleReportEffect(database, lead, facts, undefined);
}

export function authorizeReportSettlement(
  database: DatabaseSync,
  lead: Readonly<Lead>,
  facts: ReportTransitionFacts & { action: "settle" },
  turn?: LeadAutoTurnPlan,
): ReportDraftEvidence | undefined {
  return prepareSingleReportEffect(database, lead, facts, turn);
}

function prepareSingleReportEffect(
  database: DatabaseSync,
  lead: Readonly<Lead>,
  facts: SingleReportDraftIntent,
  turn: LeadAutoTurnPlan | undefined,
): ReportDraftEvidence | undefined {
  const subject = reportTransitionSubject(facts);
  if (!subject || (turn && facts.outcome !== "accepted")) return;
  const before = reportDraftState(lead);
  const reportDeliveries = singleReportEffect(lead, facts, subject);
  if (!reportDeliveries) return;
  const count = turn
    ? {
        autoTurns: turn.autoTurns,
        recentAutoTurns: turn.recentAutoTurns ?? [],
        autoTurnWarning: turn.autoTurnWarning,
      }
    : {};
  if (turn && (!facts.writeSet.includes("report:turn:count") || !isExactLeadAutoTurn(lead, turn)))
    return;
  return issueReportDraftEffect(database, lead, facts, { ...before, reportDeliveries, ...count });
}

function singleReportEffect(
  lead: Readonly<Lead>,
  facts: SingleReportDraftIntent,
  subject: ReportDelivery,
) {
  const active = lead.reportDeliveries ?? [];
  const matching = active.filter(({ reportId }) => reportId === subject.reportId);
  switch (facts.action) {
    case "return":
      return !matching.length ? returnedReportDeliveries(lead, subject) : undefined;
    case "briefing":
      return !matching.length ? [subject, ...active] : undefined;
    case "clear":
    case "settle": {
      if (matching.length !== 1 || !same(matching[0], subject)) return;
      if (facts.action === "clear" || facts.outcome === "accepted")
        return active.filter((entry) => entry !== matching[0]);
      if (facts.outcome !== "not-dispatched" || !subject.verifyTarget) return;
      const { verifyTarget, failure: _failure, retryAt: _retryAt, ...released } = subject;
      if ((verifyTarget.reportIds?.length ?? 0) < 2) delete released.attempted;
      return active.map((entry) => (entry === matching[0] ? released : entry));
    }
  }
}

/** Transfer and provider parking bind their complete proposed report set as the subject. */
export function authorizeReportSetEffect(
  database: DatabaseSync,
  lead: Readonly<Lead>,
  facts: Omit<ReportDraftIntent, "objectId" | "action"> & { action: "park" | "transfer" },
  source: readonly unknown[],
  after: Readonly<Lead>,
): ReportDraftEvidence | undefined {
  const before = reportDraftState(lead);
  const expected = reportDraftState(after);
  if (expected.autoTurns !== before.autoTurns) return;
  const objectId = stableJson([source, before, expected]);
  return issueReportDraftEffect(database, lead, { ...facts, objectId }, expected);
}

/** Derive group edits from the stored report and actually departed source lanes. */
export function prepareDepartedReportRemoval(
  database: DatabaseSync,
  current: Readonly<Lead>,
  index: number,
  expected: ReportDelivery,
  frozen: boolean,
  refused: boolean,
  addLeadRecord: typeof recordLead,
) {
  const original = current.reportDeliveries?.[index];
  if (!original || original.quitLaneId || (!frozen && !awaitsProviderResume(original))) return;
  const departed = new Set(
    original.sourceLaneIds?.filter((id) => !current.lanes.some((lane) => lane.id === id)),
  );
  if (!departed.size) return;
  const proposal = structuredClone(current) as Lead;
  const affected = proposal.reportDeliveries![index]!;
  const disposition = frozen
    ? "retain"
    : !affected.attempted
      ? "remove"
      : refused
        ? "renew"
        : "retain";
  if (!affected.attempted) pruneUnattemptedReports(proposal, departed, addLeadRecord);
  else if (frozen) affected.failure = { phase: "confirmation", code: "legacy-outcome-unknown" };
  else if (!refused) {
    proposal.reportDeliveries!.splice(index, 1);
    retainReportTexts(proposal, [affected.text]);
    addLeadRecord(proposal, "report-delivery", null, affected.reportId, "retained", {
      phase: "confirmation",
      code: "control-outcome-unconfirmed",
    });
  } else {
    delete affected.attempted;
    pruneUnattemptedReports(proposal, departed, addLeadRecord);
    if (proposal.reportDeliveries?.includes(affected)) {
      // The original ID may bind the old body in another ledger.
      addLeadRecord(
        proposal,
        "report-delivery",
        null,
        affected.reportId,
        "not-dispatched",
        departedReportFailure,
      );
      affected.reportId = randomUUID();
      delete affected.failure;
      delete affected.attempts;
      delete affected.retryAt;
    }
  }
  const writes = [`report:delivery:${disposition}`];
  const facts = reportTransitionFacts({
    action: "clear",
    currentGeneration: current.createdAt,
    report: original,
    expectedReportId: expected.reportId,
    expectedText: expected.text,
    expectedReportIds: expected.verifyTarget?.reportIds ?? [expected.reportId],
    hasIndependentSource: database.isTransaction,
    scope: [
      current.sessionId,
      current.createdAt,
      current.deviceId,
      current.revision,
      [...departed],
    ],
    writes,
  });
  const permit = issueReportDraftEffect(database, current, facts, reportDraftState(proposal));
  return permit && { proposal, permit };
}

export function returnedReportDeliveries(lead: Readonly<Lead>, report: ReportDelivery) {
  const deliveries = [...(lead.reportDeliveries ?? [])];
  const open = deliveries.findIndex(
    ({ notBefore, attempted }) => Number.isFinite(notBefore) && !attempted,
  );
  deliveries.splice(open < 0 ? deliveries.length : open, 0, structuredClone(report));
  return deliveries;
}

/** Seal a domain operation's delta on this draft. Unscoped caller changes cannot be included. */
export function mutateLeadReport<T>(
  lead: Lead,
  action: Exclude<ReportDraftAction, ProvenDraftAction>,
  apply: () => T,
): T {
  if (requiresReportEvidence.has(action)) throw new Error("managed-report-effect-required");
  return applyLeadReportEffect(lead, action, apply);
}

export function commitLeadReportEffect<T>(
  lead: Lead,
  action: ProvenDraftAction,
  evidence: ReportDraftEvidence,
  apply: () => T,
): T {
  const proof = reportEvidence.get(evidence.permit);
  const draft = drafts.get(lead);
  if (
    !draft ||
    proof?.database !== draft.database ||
    !proof.current() ||
    proof.scope !== reportScope(lead)
  )
    throw new Error("managed-report-effect-required");
  assertDraft(draft.database, lead);
  consumeTransitionPermit(
    evidence.permit,
    action,
    evidence.permit.objectId,
    evidence.permit.writeSet,
  );
  reportEvidence.delete(evidence.permit);
  try {
    return applyLeadReportEffect(lead, action, () => {
      const result = apply();
      const actual = reportDraftState(lead);
      if (!proof.current() || !same(proof.expected, actual))
        throw new Error("managed-report-effect-required");
      return result;
    });
  } catch (error) {
    draft.poisoned = true;
    throw error;
  }
}

function applyLeadReportEffect<T>(lead: Lead, action: ReportDraftAction, apply: () => T): T {
  const draft = drafts.get(lead);
  if (!draft) return apply();
  assertDraft(draft.database, lead);
  const removedLanes =
    action === "prune" && draft.original
      ? new Set(
          (JSON.parse(draft.original) as Lead).lanes
            .filter(({ id }) => !lead.lanes.some((lane) => lane.id === id))
            .map(({ id }) => id),
        )
      : undefined;
  if (action === "prune" && !removedLanes?.size) throw new Error("managed-report-effect-required");
  const previous = draft.reports;
  const result = apply();
  const next = reportDraftState(lead);
  const writes = reportDraftWrites(previous, next);
  if (writes.length) {
    const subject = stableJson([
      lead.sessionId,
      lead.createdAt,
      lead.deviceId,
      lead.revision,
      previous,
      next,
    ]);
    const decision = transitionAuthority({
      kind: "report-draft-effect",
      action,
      subject,
      before: previous,
      after: next,
      removedLanes,
    });
    if (decision.effect !== "allow-report-draft-effect")
      throw new Error("managed-report-effect-required");
    consumeTransitionPermit(decision.permit, action, subject, writes);
    if (!draft.current()) throw new Error("managed-report-effect-required");
    draft.current = captureManagedWriteEpoch(draft.database);
    draft.reports = structuredClone(next);
  }
  return result;
}

/** The row gate consumes the exact commit permit inside its SQLite BEFORE trigger. */
export function saveLeadWithReportCommit(
  database: DatabaseSync,
  sessionId: string,
  before: string | null,
  next: StoredLead | null,
  draftLead: StoredLead,
  removal?: "release" | "transfer",
): void {
  const after = next ? JSON.stringify(next) : null;
  if (after === before) return;
  const stored = after === null ? null : persistedLead(after);
  const draft = drafts.get(draftLead);
  const validBase =
    draft &&
    !draft.poisoned &&
    draft.database === database &&
    draft.current() &&
    draft.id === sessionId &&
    draft.original === before;
  const validDraft =
    validBase &&
    stored &&
    stored.sessionId === sessionId &&
    draft.generation === stored.createdAt &&
    isDeepStrictEqual(
      reportDraftState(persistedLead(JSON.stringify(draft.reports))),
      reportDraftState(stored),
    );
  const canRemove =
    validBase &&
    removal &&
    before &&
    draft.generation === draftLead.createdAt &&
    same(draft.reports, reportDraftState(draftLead));
  drafts.delete(draftLead);
  if (!database.isTransaction || !(next ? validDraft : canRemove))
    throw new Error("managed-report-effect-required");
  writeLeadRow(database, sessionId, before, after);
  // Every real Lead row commit (including transfer and provider parking) retires a changed policy.
  const previous = before === null ? null : persistedLead(before);
  stageWorkerAuthorityChange(database, sessionId, previous, stored);
  const policy = stored ? leadResumePolicy(stored) : undefined;
  writeLeadReportSubmitGate(
    database,
    sessionId,
    policy === undefined ? null : stored,
    !previous && stored
      ? "registration"
      : stored?.paused && previous?.paused && leadResumePolicy(previous) !== policy
        ? "resume-policy"
        : undefined,
  );
}

function writeLeadRow(
  database: DatabaseSync,
  id: string,
  before: string | null,
  after: string | null,
) {
  const ticket = {};
  leadTickets.set(ticket, { database, id, before, after });
  try {
    commitLeadRow(database, id, before, after, ticket);
  } finally {
    leadTickets.delete(ticket);
  }
}

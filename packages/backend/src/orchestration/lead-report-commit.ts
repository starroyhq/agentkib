import type { DatabaseSync } from "node:sqlite";
import type { Lead } from "../orchestration-registry";
import { registerManagedCommitter } from "../managed/transition-write-sink";
import { stableJson } from "../sessions/control-fingerprint";
import {
  consumeTransitionPermit,
  reportDraftWrites,
  transitionAuthority,
  type ReportDraftAction,
  type TransitionPermit,
} from "../sessions/transition-authority";

type StoredLead = Omit<Lead, "lanes"> & { lanes: unknown[] };
export type ReportDraftEvidence = {
  permit: TransitionPermit;
  objectId: string;
  writes: readonly string[];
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

function reportState(lead: Readonly<StoredLead> | null) {
  return {
    reportDeliveries: lead?.reportDeliveries ?? [],
    providerParkedReports: lead?.providerParkedReports ?? [],
    pendingReports: lead?.pendingReports ?? [],
    pendingReportParts: lead?.pendingReportParts ?? [],
    pendingQuitReports: lead?.pendingQuitReports ?? [],
    deliveringReports: lead?.deliveringReports ?? [],
    legacyUnconfirmedReports: lead?.legacyUnconfirmedReports ?? [],
    reportRetryable: lead?.reportRetryable ?? false,
    autoTurns: lead?.autoTurns ?? 0,
    recentAutoTurns: lead?.recentAutoTurns ?? [],
    autoTurnWarning: lead?.autoTurnWarning,
  };
}

type Draft = {
  database: DatabaseSync;
  id: string;
  generation: string;
  original: string | null;
  reports: ReturnType<typeof reportState>;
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

export function openLeadReportDraft(
  database: DatabaseSync,
  lead: StoredLead,
  transferringFrom?: string,
): void {
  if (!database.isTransaction || drafts.has(lead)) throw new Error("lead-report-draft-unavailable");
  const read = database.prepare("SELECT record FROM orchestration_leads WHERE session_id=?");
  const row = read.get(lead.sessionId);
  const origin = transferringFrom ? read.get(transferringFrom) : row;
  const previous =
    typeof origin?.record === "string" ? (JSON.parse(origin.record) as StoredLead) : null;
  const reports = reportState(lead);
  if (
    !same(reports, reportState(previous)) ||
    (transferringFrom && (row || !previous || lead.previousLeadSessionId !== transferringFrom)) ||
    (!transferringFrom && previous && previous.createdAt !== lead.createdAt)
  )
    throw new Error("managed-report-effect-required");
  drafts.set(lead, {
    database,
    id: lead.sessionId,
    generation: lead.createdAt,
    original: typeof row?.record === "string" ? row.record : null,
    reports: structuredClone(reports),
  });
}

function assertDraft(database: DatabaseSync, lead: StoredLead): void {
  const draft = drafts.get(lead);
  if (
    draft?.database !== database ||
    draft.id !== lead.sessionId ||
    draft.generation !== lead.createdAt ||
    !same(draft.reports, reportState(lead))
  )
    throw new Error("managed-report-effect-required");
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
  consumeTransitionPermit(evidence.permit, action, evidence.objectId, evidence.writes);
  return applyLeadReportEffect(lead, action, apply);
}

function applyLeadReportEffect<T>(lead: Lead, action: ReportDraftAction, apply: () => T): T {
  const draft = drafts.get(lead);
  if (!draft) return apply();
  if (!draft.database.isTransaction) throw new Error("managed-report-effect-required");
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
  const next = reportState(lead);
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
  const draft = drafts.get(draftLead);
  const validBase =
    draft && draft.database === database && draft.id === sessionId && draft.original === before;
  const validDraft =
    validBase &&
    next &&
    next.sessionId === sessionId &&
    draft.generation === next.createdAt &&
    same(draft.reports, reportState(next));
  const canRemove =
    validBase &&
    removal &&
    before &&
    draft.generation === draftLead.createdAt &&
    same(draft.reports, reportState(draftLead));
  drafts.delete(draftLead);
  if (!database.isTransaction || !(next ? validDraft : canRemove))
    throw new Error("managed-report-effect-required");
  writeLeadRow(database, sessionId, before, after);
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

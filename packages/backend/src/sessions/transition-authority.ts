import { stableJson } from "./control-fingerprint";
import type { ReportDelivery, ReportPart } from "../report-delivery";
import type { ReportDraftState } from "../orchestration/lead-report-record";
import { reportResumeIsBackedBySources } from "../orchestration/report-resume-evidence";
import {
  appendReportPart,
  canAppendReportPart,
  reportPart,
  orderReportForFirstAttempt,
  sealReportBatch,
} from "../orchestration/report-batch";
import { quitReportGroup } from "../orchestration/quit-report-batch";
import {
  adjudicateAttempt,
  adjudicateEvidence,
  queueDeliveryTransition,
  type AttemptEvidence,
  type AttemptTransition,
  type DeliveryStage,
  type DeliveryTransition,
  type EvidenceVector,
  type EvidenceVerdict,
} from "./evidence-adjudication";

/**
 * The only pure entry point for protected queue transitions.
 *
 * Callers provide an intent and immutable observations. They do not decide
 * whether delivery happened, whether a successor may be reserved, or whether
 * an old item may be cleared. The returned effect is a closed vocabulary that
 * the transaction owner must consume at the matching write point.
 */
export type TransitionIntent =
  | {
      kind: "report-draft-effect";
      action: ReportDraftAction;
      subject: string;
      before: ReportDraftState;
      after: ReportDraftState;
      removedLanes?: ReadonlySet<string>;
    }
  | {
      kind: "queue-evidence-write";
      subject: string;
      visibleOwner: string;
      expectedOwner: string;
      write:
        | "tail"
        | "root"
        | "retain"
        | "withdrawal"
        | "attachment"
        | "attachment-started"
        | "attachment-ended"
        | "attachment-withdrawn"
        | "prepare"
        | "dispatch"
        | "settle";
    }
  | {
      kind: "control-receipt-commit";
      subject: string;
      ownerMatches: boolean;
      inTransaction: boolean;
    }
  | {
      kind: "native-frame";
      subject: string;
      deadline: number;
      observedAt: number;
    }
  | {
      kind: "checked-delivery";
      lifecycle: QueueLifecycle;
      stage: DeliveryStage;
      verdict: AttemptTransition;
      revoked: boolean;
      subject: string;
    }
  | {
      kind: "facts";
      facts: Readonly<EvidenceVector>;
      action: TransitionAction;
      binding?: { subject: string; writes: readonly string[] };
      proposal?: "ordinary" | "replace";
      proposalValid?: boolean;
    }
  | {
      kind: "attempt";
      observations: readonly AttemptEvidence[];
      facts: Pick<EvidenceVector, "H" | "B" | "G" | "W">;
      action: TransitionAction;
      proposalValid?: boolean;
      stage?: DeliveryStage;
      revoked?: boolean;
    }
  | {
      kind: "delivery";
      stage: DeliveryStage;
      verdict: AttemptTransition;
      revoked: boolean;
    }
  | {
      kind: "activation";
      lifecycle: QueueLifecycle;
      status: "claimed" | "dispatched";
      durable: "settled" | "successor" | "unwritten" | "unknown" | "none";
      requireConfirmation: boolean;
    }
  | {
      kind: "managed-receipt";
      requestId: string;
      sessionId: string;
      expectedRuntimeBootId?: string;
      result: Readonly<Record<string, unknown>>;
    }
  | {
      kind: "migration-write";
      action: "prepare" | "claim" | "handoff" | "recover";
      subject: string;
      inTransaction: boolean;
      nativeRequestId: string;
      journalRequestId: string;
      writes: readonly string[];
    }
  | {
      kind: "queue-handoff";
      lifecycle: QueueLifecycle;
      inTransaction: boolean;
      subject: string;
      H: EvidenceVector["H"];
      G: EvidenceVector["G"];
    }
  | {
      kind: "queue-prepare";
      lifecycle: QueueLifecycle;
      inTransaction: boolean;
      subject: string;
      requested: string;
      current: string;
      bootId: string;
      expectedBootId: string;
    }
  | {
      kind: "queue-change";
      lifecycle: QueueLifecycle;
      reportCustody: QueueReportCustody;
      action: "edit" | "withdraw" | "retain" | "recover" | "discard";
      subject: string;
      inTransaction: boolean;
      owned: boolean;
      writes: readonly string[];
    }
  | {
      kind: "queue-lifecycle";
      lifecycle: QueueLifecycle;
      action: "advance";
    }
  | {
      kind: "queue-lifecycle";
      lifecycle: QueueLifecycle;
      action: "withdraw";
      reportCustody: QueueReportCustody;
    }
  | {
      kind: "queue-lifecycle";
      lifecycle: QueueLifecycle;
      action: "discard";
      ownerMatches: boolean;
    }
  | {
      kind: "queue-admission";
      subject: string;
      runtimeBootId: string;
      currentRuntimeBootId: string;
      identifiersAvailable: boolean;
    }
  | {
      kind: "report";
      action: TransitionReportAction;
      identity: "match" | "stale-report" | "identity-changed";
      source: "independent" | "missing";
      attempted: boolean;
      hasTarget: boolean;
      outcome?: "accepted" | "not-dispatched" | "unknown";
      objectId: string;
      writeSet: readonly string[];
    };

export type TransitionReportAction =
  | "dispatch"
  | "attempt"
  | "take"
  | "settle"
  | "transfer"
  | "recover"
  | "return"
  | "briefing"
  | "clear"
  | "park";

export type TransitionAction =
  | "admit"
  | "edit"
  | "prepare"
  | "claim"
  | "handoff"
  | "settle"
  | "renumber"
  | "withdraw"
  | "retain"
  | "recover"
  | "native-write";

export type QueueLifecycle = "active" | "archived" | "discarded";
type QueueReportCustody = "verified" | "unverified";

export type TransitionEffect =
  | "allow"
  | "settle-delivery"
  | "reserve-successor"
  | "hold"
  | "reject"
  | "preserve"
  | "retire-attempt"
  | "wait-for-resume"
  | "activation-hold"
  | "receipt-accepted"
  | "receipt-hold"
  | "receipt-reject"
  | "allow-admit"
  | "allow-edit"
  | "allow-prepare"
  | "allow-claim"
  | "allow-handoff"
  | "allow-withdraw"
  | "allow-recover"
  | "allow-migration-write"
  | "allow-native-write"
  | "allow-attempt"
  | "allow-dispatch"
  | "allow-take"
  | "allow-settle"
  | "allow-transfer"
  | "allow-return"
  | "allow-briefing"
  | "allow-clear"
  | "allow-park"
  | "allow-control-receipt-commit"
  | "allow-queue-evidence-write"
  | "allow-queue-change"
  | "allow-report-draft-effect";

const permitBrand = Symbol("transition-permit");

export type TransitionPermit = {
  readonly objectId: string;
  readonly action: string;
  readonly writeSet: readonly string[];
  readonly [permitBrand]: true;
};

const outstandingPermits = new WeakSet<TransitionPermit>();

function issueTransitionPermit(
  action: string,
  objectId: string,
  writeSet: readonly string[],
): TransitionPermit {
  if (!objectId || !writeSet.length || writeSet.some((value) => !value))
    throw new Error("invalid-transition-permit");
  const permit = Object.freeze({
    objectId,
    action,
    writeSet: Object.freeze([...writeSet]),
    [permitBrand]: true as const,
  });
  outstandingPermits.add(permit);
  return permit;
}

export function consumeTransitionPermit(
  permit: TransitionPermit,
  action: string,
  objectId: string,
  writeSet: readonly string[],
): void {
  if (
    !outstandingPermits.has(permit) ||
    permit.action !== action ||
    permit.objectId !== objectId ||
    permit.writeSet.length !== writeSet.length ||
    permit.writeSet.some((value, index) => value !== writeSet[index])
  )
    throw new Error("transition-permit-mismatch");
  outstandingPermits.delete(permit);
}

export function assertManagedReceipt(
  result: Readonly<Record<string, unknown>>,
  expectedRuntimeBootId?: string,
): void {
  if (typeof result.requestId !== "string" || typeof result.sessionId !== "string")
    throw new Error("invalid-managed-transition-receipt");
  const decision = transitionAuthority({
    kind: "managed-receipt",
    requestId: result.requestId,
    sessionId: result.sessionId,
    expectedRuntimeBootId,
    result,
  });
  if (decision.effect === "receipt-reject") throw new Error("invalid-managed-transition-receipt");
}

function decideReport(intent: Extract<TransitionIntent, { kind: "report" }>) {
  if (intent.identity === "stale-report")
    return { effect: "reject" as const, reason: "stale-report" as const };
  if (intent.identity === "identity-changed")
    return { effect: "hold" as const, reason: "identity-changed" as const };
  if (intent.source === "missing")
    return { effect: "hold" as const, reason: "missing-evidence" as const };
  if (intent.action === "attempt" && (intent.attempted || intent.hasTarget))
    return { effect: "hold" as const, reason: "outcome-unknown" as const };
  if ((intent.action === "settle" || intent.action === "recover") && intent.outcome === "unknown")
    return { effect: "hold" as const, reason: "outcome-unknown" as const };
  if (intent.action === "return" && intent.hasTarget)
    return { effect: "hold" as const, reason: "missing-evidence" as const };
  return {
    effect: `allow-${intent.action}` as const,
    permit: issueTransitionPermit(intent.action, intent.objectId, intent.writeSet),
  };
}

export function reportTransitionDecision(intent: Extract<TransitionIntent, { kind: "report" }>) {
  return transitionAuthority(intent);
}

export type TransitionDecision<T extends AttemptTransition | EvidenceVerdict = AttemptTransition> =
  {
    effect: TransitionEffect;
    verdict?: T;
    transition?: DeliveryTransition;
    permit?: TransitionPermit;
  };

const effectForVerdict: Readonly<Record<AttemptTransition, TransitionEffect>> = {
  accepted: "settle-delivery",
  replace: "reserve-successor",
  retain: "hold",
  reject: "reject",
};

const effectForEvidence: Readonly<
  Record<"allow" | "retain" | "replace" | "reject", TransitionEffect>
> = {
  allow: "allow",
  replace: "reserve-successor",
  retain: "hold",
  reject: "reject",
};

const turnFields = ["autoTurns", "recentAutoTurns", "autoTurnWarning"] as const;
const heldFields = ["pendingReports", "pendingReportParts"] as const;
const reportDraftFields = {
  attempt: ["reportDeliveries"],
  retry: ["reportDeliveries"],
  settle: ["reportDeliveries", ...turnFields],
  return: ["reportDeliveries"],
  collect: ["reportDeliveries", ...heldFields],
  briefing: ["reportDeliveries"],
  clear: ["reportDeliveries", ...heldFields, "legacyUnconfirmedReports"],
  seal: ["reportDeliveries"],
  count: turnFields,
  resetCount: turnFields,
  resume: ["reportDeliveries", "providerParkedReports", ...heldFields],
  prune: ["reportDeliveries", ...heldFields, "legacyUnconfirmedReports"],
  compact: [...heldFields, "pendingQuitReports"],
  upgrade: [
    "reportDeliveries",
    ...heldFields,
    "pendingQuitReports",
    "deliveringReports",
    "legacyUnconfirmedReports",
    "reportRetryable",
  ],
  park: [
    "reportDeliveries",
    "providerParkedReports",
    ...heldFields,
    "pendingQuitReports",
    "legacyUnconfirmedReports",
  ],
  transfer: ["reportDeliveries"],
} as const satisfies Record<string, readonly (keyof ReportDraftState)[]>;

export type ReportDraftAction = keyof typeof reportDraftFields;

function reportMembersInOrder(old: readonly ReportDelivery[], next: readonly ReportDelivery[]) {
  const nextIds = new Set(next.map(({ reportId }) => reportId));
  const oldIds = new Set(old.map(({ reportId }) => reportId));
  return (
    stableJson(
      old.filter(({ reportId }) => nextIds.has(reportId)).map(({ reportId }) => reportId),
    ) ===
    stableJson(next.filter(({ reportId }) => oldIds.has(reportId)).map(({ reportId }) => reportId))
  );
}

function appendedReportParts(original: Readonly<ReportDelivery>, parts: readonly ReportPart[]) {
  const base = original.parts ?? [reportPart(original)];
  const appended: ReportPart[] = [];
  let index = 0;
  for (const part of parts) {
    if (stableJson(part) === stableJson(base[index])) index++;
    else if (part.sourceLaneIds?.length) appended.push(part);
    else return;
  }
  if (index === base.length) return appended;
}

function reportDraftDeltaAllowed(
  action: ReportDraftAction,
  before: ReportDraftState,
  after: ReportDraftState,
  removedLanes?: ReadonlySet<string>,
) {
  const { reportDeliveries: old } = before;
  const { reportDeliveries: next } = after;
  const same = (a: unknown, b: unknown) => stableJson(a) === stableJson(b);
  const nextReports = new Map(next.map((item) => [item.reportId, item]));
  const changed = old.filter((item) => !same(item, nextReports.get(item.reportId)));
  const oldIds = new Set(old.map(({ reportId }) => reportId));
  const added = next.filter(({ reportId }) => !oldIds.has(reportId));
  if (nextReports.size !== next.length) return false;
  switch (action) {
    case "attempt": {
      if (added.length || changed.length !== 1) return false;
      const prior = changed[0]!;
      const attempted = nextReports.get(prior.reportId);
      if (same(attempted, { ...prior, attempted: true })) return true;
      const ordered = orderReportForFirstAttempt(prior);
      return !!ordered && same(attempted, { ...ordered, attempted: true });
    }
    case "retry": {
      if (added.length || changed.length !== 1) return false;
      const { attempts: _attempts, retryAt: _retryAt, failure: _failure, ...item } = changed[0]!;
      const entry = nextReports.get(item.reportId);
      return (
        !!entry &&
        same(entry, {
          ...item,
          attempts: entry.attempts,
          retryAt: entry.retryAt,
          failure: entry.failure,
        })
      );
    }
    case "settle": {
      if (added.length || changed.length !== 1) return false;
      const member = changed[0]!;
      const entry = nextReports.get(member.reportId);
      return (
        !entry ||
        (!!member.verifyTarget &&
          !entry.verifyTarget &&
          same(entry, {
            ...member,
            verifyTarget: undefined,
            attempted: entry.attempted,
            retryAt: undefined,
            failure: undefined,
          }))
      );
    }
    case "return":
    case "briefing":
      return added.length === 1 && !changed.length;
    case "seal": {
      if (added.length || changed.length !== 1 || !reportMembersInOrder(old, next)) return false;
      const original = changed[0]!;
      const sealed = nextReports.get(original.reportId);
      if (
        original.attempted ||
        original.verifyTarget ||
        !Number.isFinite(original.notBefore) ||
        !sealed ||
        sealed.notBefore !== undefined ||
        sealed.batchDeadline !== original.notBefore
      )
        return false;
      const expected = { ...original };
      if (
        quitReportGroup(original.parts?.[0]) &&
        original.parts?.length === 1 &&
        original.sourceLaneIds?.length === 1
      )
        expected.quitLaneId = original.sourceLaneIds[0];
      sealReportBatch(expected);
      if (same(expected, sealed)) return true;
      const appended = sealed.parts && appendedReportParts(original, sealed.parts);
      if (!appended?.length) return false;
      for (const part of appended) {
        if (!canAppendReportPart(expected, part.text)) return false;
        appendReportPart(expected, part);
      }
      return same(expected, sealed);
    }
    case "collect":
      return changed.every(
        (item) =>
          !item.attempted &&
          !item.verifyTarget &&
          Number.isFinite(item.notBefore) &&
          nextReports.has(item.reportId),
      );
    case "resume":
      return reportResumeIsBackedBySources(before, after);
    case "count":
      return after.autoTurns === before.autoTurns + 1;
    case "resetCount":
      return (
        after.autoTurns === 0 &&
        same(after.recentAutoTurns, []) &&
        after.autoTurnWarning === undefined
      );
    case "prune":
      return (
        !!removedLanes?.size &&
        changed.every(
          (item) =>
            !item.attempted &&
            !item.quitLaneId &&
            (item.sourceLaneIds?.some((id) => removedLanes.has(id)) ||
              item.parts?.some(({ sourceLaneIds }) =>
                sourceLaneIds?.some((id) => removedLanes.has(id)),
              )),
        )
      );
    case "upgrade":
      // The old-format migration only appends to the active queue. It never settles existing drafts.
      return old.every((item, index) => same(item, next[index]));
    default:
      return true;
  }
}

export function reportDraftWrites(before: ReportDraftState, after: ReportDraftState) {
  return (Object.keys(before) as (keyof ReportDraftState)[])
    .sort()
    .filter((field) => stableJson(before[field]) !== stableJson(after[field]));
}

/** Evaluate immutable facts and issue permission for one matching write. */
export function transitionAuthority(
  intent: Extract<TransitionIntent, { kind: "report-draft-effect" }>,
): { effect: "allow-report-draft-effect"; permit: TransitionPermit } | { effect: "reject" };
export function transitionAuthority(
  intent: Extract<TransitionIntent, { kind: "queue-change" }>,
): { effect: "allow-queue-change"; permit: TransitionPermit } | { effect: "reject" };
export function transitionAuthority(
  intent: Extract<TransitionIntent, { kind: "queue-lifecycle" }>,
): { effect: "allow" | "allow-withdraw" | "reject" };
export function transitionAuthority(
  intent: Extract<TransitionIntent, { kind: "queue-evidence-write" }>,
): { effect: "allow-queue-evidence-write"; permit: TransitionPermit } | { effect: "reject" };
export function transitionAuthority(
  intent: Extract<TransitionIntent, { kind: "control-receipt-commit" }>,
): { effect: "allow-control-receipt-commit"; permit: TransitionPermit } | { effect: "reject" };
export function transitionAuthority(
  intent: Extract<TransitionIntent, { kind: "native-frame" }>,
): { effect: "allow-native-write"; permit: TransitionPermit } | { effect: "reject" };
export function transitionAuthority(
  intent: Extract<TransitionIntent, { kind: "checked-delivery" }>,
): { effect: DeliveryTransition; transition: DeliveryTransition; permit?: TransitionPermit };
export function transitionAuthority(
  intent: Extract<TransitionIntent, { kind: "attempt" }>,
): TransitionDecision<AttemptTransition>;
export function transitionAuthority(
  intent: Extract<TransitionIntent, { kind: "facts" }>,
): TransitionDecision<EvidenceVerdict>;
export function transitionAuthority(
  intent: Extract<TransitionIntent, { kind: "delivery" }>,
): Omit<TransitionDecision, "verdict"> & { transition: DeliveryTransition };
export function transitionAuthority(
  intent: Extract<TransitionIntent, { kind: "activation" }>,
): Omit<TransitionDecision, "verdict">;
export function transitionAuthority(
  intent: Extract<TransitionIntent, { kind: "managed-receipt" }>,
): { effect: "receipt-accepted" | "receipt-hold" | "receipt-reject" };
export function transitionAuthority(
  intent: Extract<TransitionIntent, { kind: "report" }>,
): ReturnType<typeof decideReport>;
export function transitionAuthority(
  intent: Extract<TransitionIntent, { kind: "migration-write" }>,
): { effect: "allow-migration-write"; permit: TransitionPermit } | { effect: "reject" };
export function transitionAuthority(
  intent: Extract<TransitionIntent, { kind: "queue-handoff" }>,
): { effect: "allow-handoff"; permit: TransitionPermit } | { effect: "reject" };
export function transitionAuthority(
  intent: Extract<TransitionIntent, { kind: "queue-prepare" }>,
): { effect: "allow-prepare"; permit: TransitionPermit } | { effect: "reject" };
export function transitionAuthority(
  intent: Extract<TransitionIntent, { kind: "queue-admission" }>,
): { effect: "allow-admit"; permit: TransitionPermit } | { effect: "reject" };
export function transitionAuthority(intent: TransitionIntent): TransitionDecision<
  AttemptTransition | EvidenceVerdict
> & {
  effect: TransitionEffect;
  permit?: TransitionPermit;
} {
  // A terminal queue object cannot receive an automation permit. Its only
  // transition is a separately verified, explicit discard by the original owner.
  if (intent.kind === "queue-lifecycle") {
    if (intent.action === "discard")
      return {
        effect:
          intent.lifecycle === "archived" && intent.ownerMatches ? "allow-withdraw" : "reject",
      };
    if (intent.action === "withdraw" && intent.reportCustody !== "verified")
      return { effect: "reject" };
    return { effect: intent.lifecycle === "active" ? "allow" : "reject" };
  }
  if ("lifecycle" in intent && intent.lifecycle !== "active") {
    if (intent.kind === "checked-delivery") return { effect: "preserve", transition: "preserve" };
    if (intent.kind === "activation") return { effect: "preserve" };
    if (
      intent.kind !== "queue-change" ||
      intent.action !== "discard" ||
      intent.lifecycle !== "archived"
    )
      return { effect: "reject" };
  }
  if (intent.kind === "report-draft-effect") {
    const writes = reportDraftWrites(intent.before, intent.after);
    const allowed: readonly string[] = reportDraftFields[intent.action];
    if (
      !writes.length ||
      !writes.every((field) => allowed.includes(field)) ||
      !reportDraftDeltaAllowed(intent.action, intent.before, intent.after, intent.removedLanes)
    )
      return { effect: "reject" };
    return {
      effect: "allow-report-draft-effect",
      permit: issueTransitionPermit(intent.action, intent.subject, writes),
    };
  }

  if (intent.kind === "delivery") {
    const transition = queueDeliveryTransition(intent.stage, intent.verdict, intent.revoked);
    return { effect: transition, transition };
  }

  if (intent.kind === "native-frame") {
    if (intent.observedAt >= intent.deadline) return { effect: "reject" };
    return {
      effect: "allow-native-write",
      permit: issueTransitionPermit("native-write", intent.subject, ["native:frame"]),
    };
  }

  if (intent.kind === "control-receipt-commit") {
    if (!intent.ownerMatches || !intent.inTransaction) return { effect: "reject" };
    return {
      effect: "allow-control-receipt-commit",
      permit: issueTransitionPermit("settle", intent.subject, ["command:receipt"]),
    };
  }

  if (intent.kind === "queue-evidence-write") {
    if (!intent.visibleOwner || intent.visibleOwner !== intent.expectedOwner)
      return { effect: "reject" };
    return {
      effect: "allow-queue-evidence-write",
      permit: issueTransitionPermit(intent.write, intent.subject, [`command:${intent.write}`]),
    };
  }

  if (intent.kind === "checked-delivery") {
    const transition = queueDeliveryTransition(intent.stage, intent.verdict, intent.revoked);
    return {
      effect: transition,
      transition,
      permit: issueTransitionPermit(transition, intent.subject, [`queue:item:${transition}`]),
    };
  }

  if (intent.kind === "activation") {
    if (intent.durable === "settled") return { effect: "settle-delivery" };
    if (intent.durable === "successor") return { effect: "reserve-successor" };
    return { effect: "activation-hold" };
  }

  if (intent.kind === "managed-receipt") {
    const { result } = intent;
    const identityMatches =
      result.requestId === intent.requestId && result.sessionId === intent.sessionId;
    const runtimeMatches =
      intent.expectedRuntimeBootId === undefined ||
      result.runtimeBootId === intent.expectedRuntimeBootId;
    if (result.controlOutcome === "unknown")
      return { effect: identityMatches ? "receipt-hold" : "receipt-reject" };
    if (result.controlOutcome === "not-dispatched")
      return {
        effect: identityMatches && runtimeMatches ? "receipt-hold" : "receipt-reject",
      };
    return {
      effect:
        identityMatches && runtimeMatches && result.accepted === true
          ? "receipt-accepted"
          : "receipt-reject",
    };
  }

  if (intent.kind === "report") return decideReport(intent);

  if (intent.kind === "migration-write") {
    if (!intent.inTransaction || intent.nativeRequestId !== intent.journalRequestId)
      return { effect: "reject" };
    return {
      effect: "allow-migration-write",
      permit: issueTransitionPermit(intent.action, intent.subject, intent.writes),
    };
  }

  if (intent.kind === "queue-handoff") {
    if (!intent.inTransaction || intent.H !== "P" || intent.G !== "P") return { effect: "reject" };
    return {
      effect: "allow-handoff",
      permit: issueTransitionPermit("queue-store-handoff", intent.subject, ["queue:item:dispatch"]),
    };
  }

  if (intent.kind === "queue-prepare") {
    if (
      !intent.inTransaction ||
      intent.requested !== intent.current ||
      intent.bootId !== intent.expectedBootId
    )
      return { effect: "reject" };
    return {
      effect: "allow-prepare",
      permit: issueTransitionPermit("queue-store-claim", intent.subject, ["queue:item:claim"]),
    };
  }

  if (intent.kind === "queue-change") {
    if (
      !intent.inTransaction ||
      !intent.owned ||
      (intent.action === "discard" && intent.lifecycle !== "archived") ||
      (intent.action === "withdraw" && intent.reportCustody !== "verified")
    )
      return { effect: "reject" };
    return {
      effect: "allow-queue-change",
      permit: issueTransitionPermit(intent.action, intent.subject, intent.writes),
    };
  }

  if (intent.kind === "queue-admission") {
    if (!intent.identifiersAvailable || intent.runtimeBootId !== intent.currentRuntimeBootId)
      return { effect: "reject" };
    return {
      effect: "allow-admit",
      permit: issueTransitionPermit("admit", intent.subject, ["queue:item:insert"]),
    };
  }

  if (intent.kind === "facts") {
    const verdict = adjudicateEvidence(
      intent.facts,
      intent.proposal ?? (intent.action === "renumber" ? "replace" : "ordinary"),
      intent.proposalValid,
    );
    const effect = effectForEvidence[verdict];
    return {
      effect: effect === "allow" ? (`allow-${intent.action}` as TransitionEffect) : effect,
      verdict,
      ...(effect === "allow" &&
        intent.binding && {
          permit: issueTransitionPermit(
            intent.action,
            intent.binding.subject,
            intent.binding.writes,
          ),
        }),
    };
  }
  const verdict = adjudicateAttempt(intent.observations, intent.facts, intent.proposalValid);
  if (intent.stage !== undefined) {
    const transition = queueDeliveryTransition(intent.stage, verdict, intent.revoked === true);
    return { effect: transition, verdict, transition };
  }
  return { effect: effectForVerdict[verdict], verdict };
}

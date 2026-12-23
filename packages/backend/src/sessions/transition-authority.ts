import { stableJson } from "./control-fingerprint";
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
      kind: "queue-store";
      scope: string;
      previous: QueueStoreVersion | null;
      next: QueueStoreVersion | null;
      inTransaction: boolean;
    }
  | {
      kind: "lead-report-commit";
      previous: Readonly<LeadReportCommitState> | null;
      proposed: Readonly<LeadReportCommitState> | null;
      sessionId: string;
      inTransaction: boolean;
    }
  | {
      kind: "checked-delivery";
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
      kind: "queue-prepare";
      subject: string;
      requested: string;
      current: string;
      bootId: string;
      expectedBootId: string;
    }
  | {
      kind: "queue-change";
      action: "edit" | "withdraw" | "retain" | "recover";
      subject: string;
      inTransaction: boolean;
      owned: boolean;
      writes: readonly string[];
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

export type LeadReportCommitState = {
  sessionId: string;
  createdAt: string;
  revision: number;
  reports: Readonly<Record<string, unknown>>;
};
type QueueStoreVersion = { revision: number; bootId?: string; payload: string };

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
  | "allow-lead-report-commit"
  | "allow-queue-store"
  | "allow-control-receipt-commit"
  | "allow-queue-evidence-write"
  | "allow-queue-change";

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

/** Evaluate immutable facts and issue permission for one matching write. */
export function transitionAuthority(
  intent: Extract<TransitionIntent, { kind: "queue-change" }>,
): { effect: "allow-queue-change"; permit: TransitionPermit } | { effect: "reject" };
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
  intent: Extract<TransitionIntent, { kind: "queue-store" }>,
): { effect: "allow-queue-store"; permit: TransitionPermit } | { effect: "reject" };
export function transitionAuthority(
  intent: Extract<TransitionIntent, { kind: "lead-report-commit" }>,
): { effect: "allow-lead-report-commit"; permit: TransitionPermit } | { effect: "reject" };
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

  if (intent.kind === "lead-report-commit") {
    const { previous, proposed, sessionId } = intent;
    if (
      !intent.inTransaction ||
      (previous && previous.sessionId !== sessionId) ||
      (proposed && proposed.sessionId !== sessionId) ||
      (previous && proposed && previous.revision > proposed.revision)
    )
      return { effect: "reject" };
    const before = previous?.reports ?? {};
    const after = proposed?.reports ?? {};
    const writes = [...new Set([...Object.keys(before), ...Object.keys(after)])]
      .sort()
      .filter((key) => stableJson(before[key]) !== stableJson(after[key]));
    if (previous && proposed && previous.createdAt !== proposed.createdAt && writes.length)
      return { effect: "reject" };
    return {
      effect: "allow-lead-report-commit",
      permit: issueTransitionPermit(
        "lead-report-commit",
        stableJson([sessionId, previous, proposed]),
        writes.length ? writes : ["unchanged"],
      ),
    };
  }

  if (intent.kind === "queue-store") {
    const { scope, previous, next } = intent;
    if (
      !intent.inTransaction ||
      !scope ||
      (next && !Number.isSafeInteger(next.revision)) ||
      (previous && next && previous.revision > next.revision)
    )
      return { effect: "reject" };
    return {
      effect: "allow-queue-store",
      permit: issueTransitionPermit("queue-store", stableJson([scope, previous, next]), [
        "queue:stored-state",
      ]),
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

  if (intent.kind === "queue-prepare") {
    if (intent.requested !== intent.current || intent.bootId !== intent.expectedBootId)
      return { effect: "reject" };
    return {
      effect: "allow-prepare",
      permit: issueTransitionPermit("prepare", intent.subject, ["queue:item:claim"]),
    };
  }

  if (intent.kind === "queue-change") {
    if (!intent.inTransaction || !intent.owned) return { effect: "reject" };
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

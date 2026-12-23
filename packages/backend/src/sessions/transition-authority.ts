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
      kind: "facts";
      facts: Readonly<EvidenceVector>;
      action: TransitionAction;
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
      kind: "report";
      action: "dispatch" | "attempt" | "take" | "settle" | "transfer" | "recover" | "return";
      identity: "match" | "stale-report" | "identity-changed";
      source: "independent" | "missing";
      attempted: boolean;
      hasTarget: boolean;
      outcome?: "accepted" | "not-dispatched" | "unknown";
      objectId: string;
      writeSet: readonly string[];
    };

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
  | "allow-native-write"
  | "allow-attempt"
  | "allow-dispatch"
  | "allow-take"
  | "allow-settle"
  | "allow-transfer"
  | "allow-return";

export type TransitionPermit = {
  readonly objectId: string;
  readonly action: string;
  readonly writeSet: readonly string[];
  consumed: boolean;
};

export function issueTransitionPermit(
  action: string,
  objectId: string,
  writeSet: readonly string[],
): TransitionPermit {
  if (!objectId || !writeSet.length || writeSet.some((value) => !value))
    throw new Error("invalid-transition-permit");
  return { objectId, action, writeSet: [...writeSet], consumed: false };
}

export function consumeTransitionPermit(
  permit: TransitionPermit,
  action: string,
  objectId: string,
  writeSet: readonly string[],
): void {
  if (
    permit.consumed ||
    permit.action !== action ||
    permit.objectId !== objectId ||
    permit.writeSet.length !== writeSet.length ||
    permit.writeSet.some((value, index) => value !== writeSet[index])
  )
    throw new Error("transition-permit-mismatch");
  permit.consumed = true;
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

export function reportTransitionDecision(intent: Extract<TransitionIntent, { kind: "report" }>) {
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

export function assertNativeFrameWrite(): void {
  const decision = transitionAuthority({
    kind: "facts",
    facts: { R: "P", W: "P", C: "P", H: "P", B: "P", G: "P" },
    action: "native-write",
  });
  if (decision.effect !== "allow-native-write") throw new Error("native-write-not-authorized");
}

export function assertActionEffect(action: TransitionAction): void {
  const decision = transitionAuthority({
    kind: "facts",
    facts: { R: "P", W: "P", C: "P", H: "P", B: "P", G: "P" },
    action,
  });
  if (decision.effect !== `allow-${action}`)
    throw new Error(`transition-action-not-authorized:${action}`);
}

export type TransitionDecision<T extends AttemptTransition | EvidenceVerdict = AttemptTransition> =
  {
    effect: TransitionEffect;
    verdict?: T;
    transition?: DeliveryTransition;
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

/** Evaluate one intent. This function is deliberately pure and side-effect free. */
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
export function transitionAuthority(intent: TransitionIntent): TransitionDecision<
  AttemptTransition | EvidenceVerdict
> & {
  effect: TransitionEffect;
} {
  if (intent.kind === "delivery") {
    const transition = queueDeliveryTransition(intent.stage, intent.verdict, intent.revoked);
    return { effect: transition, transition };
  }

  if (intent.kind === "activation") {
    if (intent.durable === "settled") return { effect: "settle-delivery" };
    if (intent.durable === "successor") return { effect: "reserve-successor" };
    if (intent.requireConfirmation || intent.durable === "unknown")
      return { effect: "activation-hold" };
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

  if (intent.kind === "report") return reportTransitionDecision(intent);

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
    };
  }
  const verdict = adjudicateAttempt(intent.observations, intent.facts, intent.proposalValid);
  if (intent.stage !== undefined) {
    const transition = queueDeliveryTransition(intent.stage, verdict, intent.revoked === true);
    return { effect: transition, verdict, transition };
  }
  return { effect: effectForVerdict[verdict], verdict };
}

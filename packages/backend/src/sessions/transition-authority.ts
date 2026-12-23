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
      action: "ordinary" | "replace";
      proposalValid?: boolean;
    }
  | {
      kind: "attempt";
      observations: readonly AttemptEvidence[];
      facts: Pick<EvidenceVector, "H" | "B" | "G" | "W">;
      proposalValid?: boolean;
    }
  | {
      kind: "delivery";
      stage: DeliveryStage;
      verdict: AttemptTransition;
      revoked: boolean;
    };

export type TransitionEffect =
  | "allow"
  | "settle-delivery"
  | "reserve-successor"
  | "hold"
  | "reject"
  | "preserve"
  | "retire-attempt"
  | "wait-for-resume";

export type TransitionDecision<T extends AttemptTransition | EvidenceVerdict = AttemptTransition> = {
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

const effectForEvidence: Readonly<Record<"allow" | "retain" | "replace" | "reject", TransitionEffect>> = {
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
  intent: TransitionIntent,
): TransitionDecision<AttemptTransition | EvidenceVerdict> {
  if (intent.kind === "delivery") {
    const transition = queueDeliveryTransition(intent.stage, intent.verdict, intent.revoked);
    return { effect: transition, transition };
  }

  if (intent.kind === "facts") {
    const verdict = adjudicateEvidence(intent.facts, intent.action, intent.proposalValid);
    return { effect: effectForEvidence[verdict], verdict };
  }
  const verdict = adjudicateAttempt(intent.observations, intent.facts, intent.proposalValid);
  return { effect: effectForVerdict[verdict], verdict };
}


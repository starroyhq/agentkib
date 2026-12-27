import {
  controlAttemptResult,
  hasControlAcceptanceCounterevidence,
  hasControlRefusalCounterevidence,
  hasUnconfirmedControlOutcome,
  hasNativeWriteAnchor,
  hasMalformedCompletionEvidence,
  matchesControlAttemptScope,
  type ControlAttemptScope,
} from "./control-attempt-facts";

/** R receipt, W withdrawal, C completion, H ownership, B database, G generation. */
export type EvidenceAxis = "P" | "F" | "M" | "X";
export const evidenceAxes = ["R", "W", "C", "H", "B", "G"] as const;
export type EvidenceVector = Record<(typeof evidenceAxes)[number], EvidenceAxis>;
export type EvidenceVerdict = "retain" | "reject" | "replace" | "allow";

const rank: Readonly<Record<EvidenceAxis, number>> = { P: 0, F: 1, M: 2, X: 3 };
export const permits: Readonly<EvidenceVector> = { R: "P", W: "P", C: "P", H: "P", B: "P", G: "P" };

export function mergeEvidence(...values: readonly EvidenceAxis[]): EvidenceAxis {
  return values.reduce((worst, value) => (rank[value] > rank[worst] ? value : worst), "P");
}

/** Facts describe the original state. A proposal is checked separately from those facts. */
export function adjudicateEvidence(
  facts: Readonly<EvidenceVector>,
  action: "ordinary" | "replace",
  proposalValid = true,
): EvidenceVerdict {
  const value = mergeEvidence(...evidenceAxes.map((axis) => facts[axis]));
  if (value === "X" || value === "M") return "retain";
  if (value === "F" || !proposalValid) return "reject";
  return action === "replace" ? "replace" : "allow";
}

/** Destinations of the two terminal transitions. Other actions keep their provider's authority. */
export type AttemptTransition = "accepted" | "replace" | "retain" | "reject";

export type AttemptOutcome = "accepted" | "unwritten" | "unresolved" | "queued";
export type AttemptEvidence = {
  result: AttemptOutcome;
  countersAcceptance: boolean;
  countersRefusal: boolean;
  receipt?: EvidenceAxis;
  unknown?: boolean;
  affirmativelyContradictory?: boolean;
};

/** Immediate and durable observations have no overwrite order. */
export function adjudicateAttempt(
  observations: readonly AttemptEvidence[],
  facts: Pick<EvidenceVector, "H" | "B" | "G" | "W">,
  proposalValid = true,
): AttemptTransition {
  const accepted = observations.some((seen) => seen.result === "accepted");
  const unwritten = observations.some((seen) => seen.result === "unwritten");
  const receipt = mergeEvidence(
    (accepted && unwritten) || observations.some((seen) => seen.result === "queued")
      ? "X"
      : !accepted && !unwritten
        ? "M"
        : "P",
    ...observations.map((seen) => seen.receipt ?? (seen.result === "unresolved" ? "M" : "P")),
  );
  const completion: EvidenceAxis = observations.some(
    (seen) =>
      seen.affirmativelyContradictory ||
      (!seen.unknown &&
        ((accepted && seen.countersAcceptance) || (unwritten && seen.countersRefusal))),
  )
    ? "X"
    : observations.some((seen) => seen.unknown)
      ? "M"
      : "P";
  const verdict = adjudicateEvidence(
    { ...facts, R: receipt, C: completion },
    unwritten ? "replace" : "ordinary",
    proposalValid,
  );
  return verdict === "allow" ? "accepted" : verdict;
}

export type DeliveryStage = "not-started" | "preflight-closed" | "dispatched" | "uncertain";
export type DeliveryTransition =
  | "preserve"
  | "wait-for-resume"
  | "retire-attempt"
  | "settle-delivery";

/** A positive outcome opens only the transition supported by the attempt's stage. */
const deliveryTransitions: Record<
  DeliveryStage,
  Partial<Record<AttemptTransition, DeliveryTransition>>
> = {
  "not-started": {},
  "preflight-closed": { replace: "retire-attempt" },
  dispatched: { accepted: "settle-delivery", replace: "retire-attempt" },
  uncertain: {},
};

export function queueDeliveryTransition(
  stage: DeliveryStage,
  verdict: AttemptTransition,
  revoked: boolean,
): DeliveryTransition {
  const transition = deliveryTransitions[stage][verdict] ?? "preserve";
  return transition === "retire-attempt" && revoked ? "wait-for-resume" : transition;
}

type Fact = Record<string, unknown>;
export function observeAttempt(
  result: Fact | undefined,
  evidence: Fact | undefined,
  scope: ControlAttemptScope,
  receipt: EvidenceAxis = "P",
  { localQueue = false, identityMode = "online" as "online" | "cold" } = {},
): AttemptEvidence {
  const strictIdentity = identityMode === "cold";
  const identityMismatch =
    strictIdentity &&
    (typeof scope.requestId !== "string" ||
      typeof scope.sessionId !== "string" ||
      result?.requestId !== scope.requestId ||
      result?.sessionId !== scope.sessionId ||
      (evidence?.requestId !== undefined && evidence.requestId !== scope.requestId) ||
      (evidence?.sessionId !== undefined && evidence.sessionId !== scope.sessionId));
  const outcome = identityMismatch ? "unresolved" : controlAttemptResult(result, scope, localQueue);
  const unknown = hasUnconfirmedControlOutcome(result) || hasUnconfirmedControlOutcome(evidence);
  const contradictory =
    !!result &&
    (identityMismatch ||
      !matchesControlAttemptScope(result, scope) ||
      hasMalformedCompletionEvidence(result) ||
      (result.accepted === true && result.controlOutcome === "not-dispatched") ||
      (result.controlOutcome === "not-dispatched" &&
        hasNativeWriteAnchor(result, scope.operation)) ||
      (result.queuedSubmission !== undefined && !localQueue));
  return {
    result: outcome,
    receipt: mergeEvidence(receipt, contradictory ? "X" : outcome === "unresolved" ? "M" : "P"),
    unknown,
    affirmativelyContradictory:
      !!evidence &&
      (identityMismatch ||
        !matchesControlAttemptScope(evidence, scope) ||
        hasMalformedCompletionEvidence(evidence) ||
        (evidence.controlOutcome === "not-dispatched" &&
          (evidence.accepted === true || hasNativeWriteAnchor(evidence, scope.operation)))),
    countersAcceptance: !!evidence && hasControlAcceptanceCounterevidence(evidence, scope),
    countersRefusal: !!evidence && hasControlRefusalCounterevidence(evidence, scope),
  };
}

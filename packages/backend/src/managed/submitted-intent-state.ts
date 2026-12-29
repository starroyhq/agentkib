/** Derived lifecycle fields for the immutable submitted-intent record. */
export function submittedPreservationState(
  result: Record<string, unknown>,
): "unknown-unproven" | "not-applicable" {
  if (result.controlOutcome === "cancelled") return "not-applicable";
  return result.controlOutcome === "unknown" ||
    (result.accepted === true && result.completed !== true)
    ? "unknown-unproven"
    : "not-applicable";
}

export function submittedSettlementState(
  result: Record<string, unknown>,
): "withheld" | "completed" | "rejected" {
  if (result.controlOutcome === "cancelled") return "rejected";
  if (
    result.controlOutcome === "unknown" ||
    (result.accepted === true && result.completed !== true)
  )
    return "withheld";
  return result.accepted === true && result.completed === true ? "completed" : "rejected";
}

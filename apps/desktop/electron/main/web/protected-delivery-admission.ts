export type ProtectedDeliveryKind =
  | "list"
  | "partial-list"
  | "capabilities"
  | "limited-capabilities";

export type ProtectedDeliveryAdmission = Readonly<{
  operation: "queue-list" | "capabilities";
  evidence: Readonly<{
    authorized: boolean;
    requestMatches: boolean;
    generationCurrent: boolean;
    sourcesVerified: boolean;
    projectionConsistent: boolean;
    disclosureSafe: boolean;
    deliveryBound: boolean;
  }>;
  wholeReadRefused: boolean;
  claims: Readonly<{
    list: boolean;
    partialList: boolean;
    capabilities: boolean;
    limitedCapabilities: boolean;
  }>;
}>;

/** Classify the candidate's success body. Refusal selection belongs to the caller. */
export function classifyProtectedDelivery(
  attempt: ProtectedDeliveryAdmission,
): ProtectedDeliveryKind | undefined {
  const { operation, evidence, wholeReadRefused, claims } = attempt;
  if (
    wholeReadRefused ||
    !evidence.authorized ||
    !evidence.requestMatches ||
    !evidence.generationCurrent ||
    !evidence.sourcesVerified ||
    !evidence.projectionConsistent ||
    !evidence.disclosureSafe ||
    !evidence.deliveryBound
  ) {
    return undefined;
  }

  // Count before matching the operation so contradictory claims never become a valid result.
  const { list, partialList, capabilities, limitedCapabilities } = claims;
  const claimCount =
    Number(list) + Number(partialList) + Number(capabilities) + Number(limitedCapabilities);
  if (claimCount !== 1) return undefined;

  if (operation === "queue-list" && list) return "list";
  if (operation === "queue-list" && partialList) return "partial-list";
  if (operation === "capabilities" && capabilities) return "capabilities";
  if (operation === "capabilities" && limitedCapabilities) return "limited-capabilities";
  return undefined;
}

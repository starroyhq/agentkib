export const UNKNOWN_PRESERVATION_STATES = [
  "unknown-unproven",
  "unknown-fenced",
  "observed-but-unsettled",
  "awaiting-explicit-action",
  "manual-hold",
] as const;

export type UnknownPreservationState = (typeof UNKNOWN_PRESERVATION_STATES)[number];

export type UnknownPreservationDraft = {
  text: string;
  items: readonly string[];
};

export type UnknownPreservationProjection = {
  state: UnknownPreservationState;
  source?: string;
  reason?: string;
  draft?: UnknownPreservationDraft;
  recheckAvailable?: boolean;
  explicitNewIntentAvailable?: boolean;
};

type UnknownRecord = Record<string, unknown>;

function record(value: unknown): UnknownRecord | undefined {
  return value && typeof value === "object" ? (value as UnknownRecord) : undefined;
}

function stateOf(value: unknown): UnknownPreservationState | undefined {
  return typeof value === "string" &&
    UNKNOWN_PRESERVATION_STATES.includes(value as UnknownPreservationState)
    ? (value as UnknownPreservationState)
    : undefined;
}

function draftOf(value: unknown): UnknownPreservationDraft | undefined {
  const draft = record(value);
  if (!draft || typeof draft.text !== "string") return undefined;
  const items = Array.isArray(draft.items)
    ? draft.items.filter((item): item is string => typeof item === "string")
    : [];
  return { text: draft.text, items };
}

/**
 * Converts the still-moving preservation payload into the stable UI contract.
 * The card and its tests must consume this projection, never backend field names.
 */
export function toUnknownPreservationProjection(
  value: unknown,
): UnknownPreservationProjection | undefined {
  const input = record(value);
  const state = stateOf(input?.preservationState ?? input?.state);
  if (!state) return undefined;
  return {
    state,
    source: typeof input?.source === "string" ? input.source : undefined,
    reason: typeof input?.reason === "string" ? input.reason : undefined,
    draft: draftOf(input?.draftProjection ?? input?.draft),
    recheckAvailable: input?.recheckAvailable === true,
    explicitNewIntentAvailable: input?.explicitNewIntentAvailable === true,
  };
}

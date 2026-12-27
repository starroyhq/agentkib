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
  items: readonly UnknownPreservationDraftItem[];
};

export type UnknownPreservationDraftItem = {
  id: string;
  label: string;
  kind: "attachment" | "reference" | "item";
  mime?: string;
  size?: number;
  hash?: string;
  version?: string;
};

export type UnknownPreservationRelatedContent = UnknownPreservationDraftItem & {
  observed: boolean;
};

export type UnknownPreservationProjection = {
  state: UnknownPreservationState;
  requestId?: string;
  source?: string;
  reason?: string;
  preservationReason?: string;
  capabilityReason?: string;
  preservationSource?: string;
  observationWindow?: string;
  version?: string;
  evidenceVersion?: string;
  unknownSince?: number;
  observationSequence?: number;
  integrity?: string;
  draft?: UnknownPreservationDraft;
  relatedContent?: readonly UnknownPreservationRelatedContent[];
  recheckAvailable?: boolean;
  explicitNewIntentAvailable?: boolean;
  /** Set by the reader only after attachment/reference custody is verified. */
  continuationAvailable?: boolean;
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

function draftItemOf(value: unknown, index: number): UnknownPreservationDraftItem {
  if (typeof value === "string") return { id: `item-${index}`, label: value, kind: "item" };
  const item = record(value);
  const id = typeof item?.id === "string" ? item.id : `item-${index}`;
  const label =
    typeof item?.label === "string"
      ? item.label
      : typeof item?.name === "string"
        ? item.name
        : typeof item?.title === "string"
          ? item.title
          : "保全项";
  const kind = item?.kind === "attachment" || item?.kind === "reference" ? item.kind : "item";
  const mime = typeof item?.mime === "string" ? item.mime : undefined;
  const size = typeof item?.size === "number" && Number.isFinite(item.size) ? item.size : undefined;
  const hash = typeof item?.hash === "string" ? item.hash : undefined;
  const version = typeof item?.version === "string" ? item.version : undefined;
  return {
    id,
    label,
    kind,
    ...(mime ? { mime } : {}),
    ...(size !== undefined ? { size } : {}),
    ...(hash ? { hash } : {}),
    ...(version ? { version } : {}),
  };
}

function draftOf(value: unknown): UnknownPreservationDraft | undefined {
  const draft = record(value);
  if (!draft || typeof draft.text !== "string") return undefined;
  const items = Array.isArray(draft.items)
    ? draft.items.map((item, index) => draftItemOf(item, index))
    : [];
  return { text: draft.text, items };
}

function relatedContentOf(value: unknown): UnknownPreservationRelatedContent[] | undefined {
  const input = Array.isArray(value) ? value : record(value)?.items;
  if (!Array.isArray(input)) return undefined;
  return input.map((item, index) => ({
    ...draftItemOf(item, index),
    observed: record(item)?.observed !== false,
  }));
}

function stringField(input: UnknownRecord | undefined, ...keys: string[]) {
  for (const key of keys) {
    const value = input?.[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function numberField(input: UnknownRecord | undefined, key: string) {
  const value = input?.[key];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Converts the still-moving preservation payload into the stable UI contract.
 * The card and its tests must consume this projection, never backend field names.
 */
export function toUnknownPreservationProjection(
  value: unknown,
): UnknownPreservationProjection | undefined {
  const input = record(value);
  const state = stateOf(input?.preservationState) ?? stateOf(input?.state);
  if (!state) return undefined;
  return {
    state,
    requestId: typeof input?.requestId === "string" ? input.requestId : undefined,
    source: typeof input?.source === "string" ? input.source : undefined,
    reason: typeof input?.reason === "string" ? input.reason : undefined,
    preservationReason: stringField(input, "preservationReason"),
    capabilityReason: stringField(input, "capabilityReason"),
    preservationSource: stringField(input, "preservationSource", "sourceFact"),
    observationWindow: stringField(input, "observationWindow", "window"),
    version: stringField(input, "version", "evidenceVersion", "sourceVersion", "runtimeVersion"),
    evidenceVersion: stringField(input, "evidenceVersion"),
    unknownSince: numberField(input, "unknownSince"),
    observationSequence: numberField(input, "observationSequence"),
    integrity: stringField(input, "integrity", "integritySummary", "readCompleteness"),
    draft: draftOf(input?.draftProjection ?? input?.draft),
    relatedContent: relatedContentOf(input?.relatedContentProjection ?? input?.relatedContent),
    recheckAvailable: input?.recheckAvailable === true,
    explicitNewIntentAvailable: input?.explicitNewIntentAvailable === true,
  };
}

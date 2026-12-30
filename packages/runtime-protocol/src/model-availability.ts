import { REMOTE_MODEL_AVAILABILITY_CONTRACT } from "./generated/remote-contract";

export const MODEL_AVAILABILITY_REASONS = REMOTE_MODEL_AVAILABILITY_CONTRACT.reasons;
const verificationKinds = REMOTE_MODEL_AVAILABILITY_CONTRACT.verification;
export type ModelAvailabilityReason = (typeof MODEL_AVAILABILITY_REASONS)[number];
export type ModelAvailability =
  | { available: true; verification: (typeof verificationKinds)[number] }
  | { available: false; reason: ModelAvailabilityReason };

export interface BlockedModelSelection {
  effort: string | null;
  serviceTierId: string | null;
  reason: ModelAvailabilityReason;
}

const maxBlockedSelections = 128;
export const MODEL_CATALOG_LIMIT = 256;
export const MODEL_INDEPENDENT_LIMIT = 64;
export const MODEL_VARIANT_LIMIT = 128;
const unverified = (): ModelAvailability => ({ available: false, reason: "model-unverified" });
const reason = (value: unknown): ModelAvailabilityReason =>
  MODEL_AVAILABILITY_REASONS.find((item) => item === value) ?? "model-unverified";

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
}

/** A missing field carries no evidence. A present but malformed field cannot grant a choice. */
export function projectModelAvailability(value: unknown): ModelAvailability | undefined {
  if (value === undefined) return;
  const row = record(value);
  if (row?.available === false) return { available: false, reason: reason(row.reason) };
  const verification = verificationKinds.find((kind) => kind === row?.verification);
  return row?.available === true && verification ? { available: true, verification } : unverified();
}

function visibleValue(value: unknown, visible: readonly string[]): value is string | null {
  return (
    value === null ||
    (typeof value === "string" &&
      value.length <= 128 &&
      !!value.trim() &&
      !/[\u0000-\u001f\u007f]/.test(value) &&
      visible.includes(value))
  );
}

/** If an exit cannot carry its restrictions, it cannot advertise the affected model. */
export function projectModelChoiceAvailability(
  row: Record<string, unknown>,
  scope: {
    efforts: readonly string[];
    serviceTierIds: readonly string[];
    retainedVariants?: number;
    flattenVariants?: true;
    catalogTruncated?: true;
  },
): { availability?: ModelAvailability; blockedSelections?: BlockedModelSelection[] } {
  let projected = projectModelAvailability(row.availability);
  if (scope.catalogTruncated) return { availability: unverified() };
  if (projected?.available === false) return { availability: projected };
  if (
    Array.isArray(row.variants) &&
    row.variants.length > (scope.retainedVariants ?? 0) &&
    (projected || row.variants.some((variant) => record(variant)?.availability !== undefined))
  ) {
    // A flat surface can keep the row's own proof only if every omitted variant agrees that it
    // may be used. Variants can lower verification, and cannot establish eligibility for the row.
    if (!scope.flattenVariants || !projected?.available) return { availability: unverified() };
    for (const value of row.variants) {
      const variant = record(value);
      const id = variant?.id;
      const decision = projectModelAvailability(variant?.availability);
      if (typeof id !== "string" || !id.trim() || !decision?.available)
        return { availability: unverified() };
      if (decision.verification === "on-use") projected = decision;
    }
  }

  const availability = projected ? { availability: projected } : {};
  if (row.blockedSelections === undefined) return availability;
  const selections = row.blockedSelections;
  if (!Array.isArray(selections) || selections.length > maxBlockedSelections)
    return { availability: unverified() };
  const blocked = new Map<string, BlockedModelSelection>();
  for (const entry of selections) {
    const selection = record(entry);
    const effort = selection?.effort;
    const serviceTierId = selection?.serviceTierId;
    if (!visibleValue(effort, scope.efforts) || !visibleValue(serviceTierId, scope.serviceTierIds))
      return { availability: unverified() };
    const key = JSON.stringify([effort, serviceTierId]);
    if (!blocked.has(key))
      blocked.set(key, { effort, serviceTierId, reason: reason(selection?.reason) });
  }
  return blocked.size
    ? { ...availability, blockedSelections: [...blocked.values()] }
    : availability;
}

export function projectModelCatalogRows(
  value: unknown,
  limit = MODEL_CATALOG_LIMIT,
): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value
        .slice(0, limit)
        .filter((row): row is Record<string, unknown> => !!record(row))
        .map((row) => ({
          ...row,
          ...(Array.isArray(row.variants)
            ? { variants: row.variants.slice(0, MODEL_VARIANT_LIMIT) }
            : {}),
        }))
    : [];
}

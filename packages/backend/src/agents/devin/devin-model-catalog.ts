export const DEVIN_MODEL_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
] as const;
export const DEVIN_MODEL_SPEEDS = ["fast", "priority", "lightning"] as const;
export type DevinModelEffort = (typeof DEVIN_MODEL_EFFORTS)[number];
export type DevinModelSpeed = (typeof DEVIN_MODEL_SPEEDS)[number];

export interface DevinModelVariant {
  id: string;
  familyId: string;
  name?: string;
  effort?: DevinModelEffort;
  serviceTierId?: DevinModelSpeed;
  maxContextTokens?: number;
}

/** Devin's model families and the concrete variants the account can select. */
export interface DevinModelCatalog {
  families: Array<{ id: string; name?: string }>;
  familyOf: Map<string, string>;
  variantsByFamily: Map<string, DevinModelVariant[]>;
  incomplete?: true;
}

const MODEL_ID = /^[A-Za-z0-9._:@/+-]{1,128}$/;

export function emptyDevinModelCatalog(): DevinModelCatalog {
  return { families: [], familyOf: new Map(), variantsByFamily: new Map() };
}

export function devinModelVariant(
  catalog: DevinModelCatalog,
  id: string,
): DevinModelVariant | undefined {
  const familyId = catalog.familyOf.get(id);
  return familyId
    ? catalog.variantsByFamily.get(familyId)?.find((variant) => variant.id === id)
    : undefined;
}

/** Resolve a unique advertised variant. A bare family leaves the choice to Devin. */
export function resolveDevinModel(
  catalog: DevinModelCatalog,
  {
    modelId,
    effort,
    serviceTierId,
  }: { modelId: string; effort?: string | null; serviceTierId?: string | null },
): string | undefined {
  if (!effort && !serviceTierId) {
    return catalog.variantsByFamily.has(modelId) || catalog.familyOf.has(modelId)
      ? modelId
      : undefined;
  }
  const matches = (variant: DevinModelVariant) =>
    (!effort || variant.effort === effort) &&
    variant.serviceTierId === (serviceTierId ?? undefined);
  const exact = devinModelVariant(catalog, modelId);
  if (exact && matches(exact)) return exact.id;
  const choices = catalog.variantsByFamily.get(exact?.familyId ?? modelId)?.filter(matches);
  return choices?.length === 1 ? choices[0]?.id : undefined;
}

/** Read an exact effort/speed suffix after the native family ID (or the CLI slug).
 * Composite models, capacity variants, and unfamiliar suffixes stay selectable by their native ID. */
export function devinVariantControls(
  id: string,
  familyIds: string[],
  label?: string,
  familyLabel?: string,
): Pick<DevinModelVariant, "effort" | "serviceTierId"> {
  for (const family of familyIds) {
    if (id === family && label && familyLabel && label.startsWith(`${familyLabel} `)) {
      // Some bare variants carry the reasoning setting only in their own label, e.g. GLM-5.2 High.
      const suffix = label.slice(familyLabel.length + 1).toLowerCase();
      const effort = DEVIN_MODEL_EFFORTS.find((value) => value === suffix);
      if (effort) return { effort };
    }
    if (!id.startsWith(`${family}-`)) continue;
    const suffix = id.slice(family.length + 1);
    const [level, speed, extra] = suffix.split("-");
    if (extra !== undefined) continue;
    const effort = DEVIN_MODEL_EFFORTS.find((value) => value === level);
    if (effort && speed === undefined) return { effort };
    const serviceTierId = DEVIN_MODEL_SPEEDS.find((value) => value === (effort ? speed : level));
    if (serviceTierId && (effort || speed === undefined))
      return effort ? { effort, serviceTierId } : { serviceTierId };
  }
  return {};
}

export function parseDevinModelCatalog(listing: unknown): DevinModelCatalog | undefined {
  const families = (listing as { families?: unknown } | null)?.families;
  if (!Array.isArray(families)) return;
  const catalog = emptyDevinModelCatalog();
  if (families.length > 200) catalog.incomplete = true;
  for (const family of families.slice(0, 200)) {
    const entry = (family ?? {}) as {
      slug?: unknown;
      family_uid?: unknown;
      family_label?: unknown;
      variants?: unknown;
    };
    const { slug } = entry;
    if (typeof slug !== "string" || !MODEL_ID.test(slug) || catalog.variantsByFamily.has(slug)) {
      catalog.incomplete = true;
      continue;
    }
    const name =
      typeof entry.family_label === "string" ? entry.family_label.trim().slice(0, 256) : "";
    catalog.families.push({ id: slug, ...(name ? { name } : {}) });
    const familyIds = [slug, slug.replaceAll(".", "-")];
    if (typeof entry.family_uid === "string" && MODEL_ID.test(entry.family_uid))
      familyIds.unshift(entry.family_uid);
    const variants: DevinModelVariant[] = [];
    catalog.variantsByFamily.set(slug, variants);
    if (!Array.isArray(entry.variants)) {
      catalog.incomplete = true;
      continue;
    }
    if (entry.variants.length > 2_000) catalog.incomplete = true;
    for (const value of entry.variants.slice(0, 2_000)) {
      const variant = value as {
        model_uid?: unknown;
        label?: unknown;
        max_context_tokens?: unknown;
      } | null;
      const id = variant?.model_uid;
      if (typeof id !== "string" || !MODEL_ID.test(id) || catalog.familyOf.has(id)) {
        catalog.incomplete = true;
        continue;
      }
      const label = typeof variant?.label === "string" ? variant.label.trim().slice(0, 256) : "";
      const capacity = variant?.max_context_tokens;
      variants.push({
        id,
        familyId: slug,
        ...(label ? { name: label } : {}),
        ...devinVariantControls(id, familyIds, label, name),
        ...(typeof capacity === "number" && Number.isSafeInteger(capacity) && capacity > 0
          ? { maxContextTokens: capacity }
          : {}),
      });
      catalog.familyOf.set(id, slug);
    }
  }
  return catalog;
}

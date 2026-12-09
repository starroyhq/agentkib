import {
  DEVIN_MODEL_EFFORTS,
  type DevinManagedRunner,
  type DevinModelCatalog,
  type DevinModelVariant,
} from "./devin-managed-runner";

const DEVIN_SPEED_NAMES = {
  fast: "Fast",
  priority: "Priority",
  lightning: "Lightning",
};

export type DevinModelControls = NonNullable<DevinManagedRunner["modelControls"]>;

export function devinModelOptions(catalog: DevinModelCatalog, controls?: DevinModelControls) {
  const exact: Array<{
    id: string;
    name?: string;
    efforts: string[];
    serviceTierIds: string[];
    maxContextTokens?: number;
    variants: DevinModelVariant[];
  }> = [];
  const familyIds = new Set(catalog.families.map(({ id }) => id));
  const activeFamily = controls && (catalog.familyOf.get(controls.model) ?? controls.familyId);
  const available =
    controls?.efforts !== undefined && activeFamily && !familyIds.has(activeFamily)
      ? [...catalog.families, { id: activeFamily }]
      : catalog.families;
  const exactLimit = 256 - available.length;
  const families = available.map((family) => {
    const allVariants = catalog.variantsByFamily.get(family.id) ?? [];
    const variants = allVariants.slice(0, 128);
    const maxContextTokens = variants[0]?.maxContextTokens;
    const sameCapacity =
      maxContextTokens !== undefined &&
      allVariants.every((variant) => variant.maxContextTokens === maxContextTokens);
    for (const variant of variants) {
      // Native variants without normal effort/tier controls (for example Thinking + 1M)
      // remain selectable by their own IDs.
      if (
        exact.length < exactLimit &&
        variants.length > 1 &&
        !variant.effort &&
        !variant.serviceTierId &&
        !familyIds.has(variant.id)
      )
        exact.push({
          id: variant.id,
          name: variant.name,
          efforts: [],
          serviceTierIds: [],
          maxContextTokens: variant.maxContextTokens,
          variants: [variant],
        });
    }
    if (activeFamily === family.id && controls?.efforts !== undefined)
      return {
        ...family,
        efforts: controls.efforts,
        serviceTierIds: controls.serviceTierIds ?? [],
        variants: [],
        ...(sameCapacity ? { maxContextTokens } : {}),
      };
    return {
      ...family,
      efforts: DEVIN_MODEL_EFFORTS.filter((effort) =>
        variants.some((variant) => variant.effort === effort),
      ),
      serviceTierIds: [
        ...new Set(
          variants.flatMap((variant) => (variant.serviceTierId ? [variant.serviceTierId] : [])),
        ),
      ],
      variants,
      ...(sameCapacity ? { maxContextTokens } : {}),
    };
  });
  const serviceTiers = [...new Set(families.flatMap((model) => model.serviceTierIds))].map(
    (id) => ({ id, name: DEVIN_SPEED_NAMES[id] }),
  );
  return { models: [...families, ...exact], serviceTiers };
}

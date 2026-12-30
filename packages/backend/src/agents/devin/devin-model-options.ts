import type { BlockedModelSelection, ModelAvailability } from "@agentkib/runtime-protocol";
import type { DevinConfig } from "./devin-config-evidence";
import {
  devinModelAvailability,
  devinModelControls,
  type DevinModelControls,
} from "./devin-model-selection";
export type { DevinModelControls } from "./devin-model-selection";
import {
  DEVIN_MODEL_EFFORTS,
  devinModelVariant,
  type DevinModelEffort,
  type DevinModelSpeed,
  type DevinModelCatalog,
  type DevinModelVariant,
} from "./devin-model-catalog";

const DEVIN_SPEED_NAMES = {
  fast: "Fast",
  priority: "Priority",
  lightning: "Lightning",
};

type DevinModelOption = {
  id: string;
  name?: string;
  efforts: DevinModelEffort[];
  serviceTierIds: DevinModelSpeed[];
  maxContextTokens?: number;
  variants: (DevinModelVariant & { availability?: ModelAvailability })[];
  availability?: ModelAvailability;
  blockedSelections?: BlockedModelSelection[];
};

export function devinModelOptions(
  catalog: DevinModelCatalog,
  lastControls?: DevinModelControls,
  config?: DevinConfig,
) {
  const controls = config ? devinModelControls(config, catalog) : lastControls;
  const exact: DevinModelOption[] = [];
  const describe = (row: DevinModelOption): DevinModelOption => {
    const availability = devinModelAvailability(catalog, config, { model: row.id });
    const variants = row.variants.map((variant) => ({
      ...variant,
      availability: devinModelAvailability(catalog, config, { model: variant.id }),
    }));
    if (!availability.available) return { ...row, variants, availability };

    const blockedSelections: BlockedModelSelection[] = [];
    // The independent controls only prove restrictions for the model they came from.
    if (config && availability.verification === "prechecked") {
      const hasTierChoice = row.serviceTierIds.length > 0;
      for (const effort of [null, ...row.efforts]) {
        for (const serviceTierId of [null, ...row.serviceTierIds]) {
          if (effort === null && !hasTierChoice) continue;
          const selection = devinModelAvailability(catalog, config, {
            model: row.id,
            effort,
            serviceTier: hasTierChoice ? serviceTierId : undefined,
          });
          if (!selection.available)
            blockedSelections.push({ effort, serviceTierId, reason: selection.reason });
        }
      }
    }
    return {
      ...row,
      variants,
      availability,
      ...(blockedSelections.length && { blockedSelections }),
    };
  };
  const familyIds = new Set(catalog.families.map(({ id }) => id));
  const activeFamily = controls && (catalog.familyOf.get(controls.model) ?? controls.familyId);
  // ACP can offer a family absent from the CLI directory. Its current value alone
  // only supports inheriting the session's model.
  const available =
    controls?.efforts !== undefined &&
    lastControls?.model === controls.model &&
    config?.model?.choices.has(controls.model) === true &&
    activeFamily &&
    !familyIds.has(activeFamily)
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
  const models = [...families, ...exact].map(describe);
  const visible = new Set(models.map(({ id }) => id));
  for (const row of [...models]) {
    if (
      row.availability?.available !== false ||
      (row.availability.reason !== "model-ambiguous" &&
        row.availability.reason !== "model-not-offered")
    )
      continue;
    // An explicitly offered variant can be selected even when the family ID cannot.
    for (const variant of row.variants) {
      if (models.length >= 256) break;
      if (
        visible.has(variant.id) ||
        config?.model?.choices.has(variant.id) !== true ||
        variant.availability?.available !== true
      )
        continue;
      visible.add(variant.id);
      models.push({
        id: variant.id,
        name: variant.name,
        efforts: [],
        serviceTierIds: [],
        maxContextTokens: variant.maxContextTokens,
        variants: [variant],
        availability: variant.availability,
      });
    }
  }
  return { models, serviceTiers };
}

export function devinSelectedVariant(
  catalog: DevinModelCatalog,
  selectedModel?: string | null,
  nativeModel?: string | null,
) {
  const native = nativeModel ? devinModelVariant(catalog, nativeModel) : undefined;
  if (!selectedModel) return native;
  // A family previously saved by AgentKib still goes to the CLI as a family. Its last actual
  // variant can identify the existing effort, as long as that variant belongs to this family.
  return (
    devinModelVariant(catalog, selectedModel) ??
    (native?.familyId === selectedModel ? native : undefined)
  );
}

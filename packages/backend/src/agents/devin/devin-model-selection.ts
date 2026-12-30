import type { ModelAvailability, ModelAvailabilityReason } from "@agentkib/runtime-protocol";
import type { DevinConfig, DevinOption } from "./devin-config-evidence";
import {
  DEVIN_MODEL_EFFORTS,
  DEVIN_MODEL_SPEEDS,
  devinModelVariant,
  devinVariantControls,
  type DevinModelCatalog,
  type DevinModelEffort,
  type DevinModelSpeed,
} from "./devin-model-catalog";
import type { DevinTurnSettings } from "./devin-managed-runner";

export function modelFamily(model: string, catalog: DevinModelCatalog): string {
  const known = catalog.familyOf.get(model);
  if (known) return known;
  if (catalog.variantsByFamily.has(model)) return model;
  const parts = model.split("-");
  const speed = (DEVIN_MODEL_SPEEDS as readonly string[]).includes(parts.at(-1) ?? "");
  if (speed) parts.pop();
  if ((DEVIN_MODEL_EFFORTS as readonly string[]).includes(parts.at(-1) ?? "")) parts.pop();
  return parts.join("-") || model;
}

export function modelOffered(option: DevinOption | undefined, model: string): boolean {
  return option?.current === model || option?.choices.has(model) === true;
}

function advertisedAcpModel(
  option: DevinOption | undefined,
  model: string,
  family: string,
  catalog: DevinModelCatalog,
  useFamily: boolean,
) {
  if (
    catalog.variantsByFamily.has(model) &&
    option?.current &&
    modelFamily(option.current, catalog) === family
  )
    return option.current;
  if (modelOffered(option, model)) return model;
  if (useFamily) {
    if (option?.current && modelFamily(option.current, catalog) === family) return option.current;
    if (option?.completeness !== "complete") return;
    const familyChoices = [...option.choices].filter(
      (choice) => modelFamily(choice, catalog) === family,
    );
    if (option?.preferred && familyChoices.includes(option.preferred)) return option.preferred;
    if (familyChoices.length === 1) return familyChoices[0]!;
    // Only discard known tier choices. Leave ambiguous or unrecognized variants undecided.
    const standard = familyChoices
      .map((id) => devinModelVariant(catalog, id))
      .filter((variant) => !variant?.serviceTierId);
    if (standard.length === 1 && standard[0]?.effort) return standard[0].id;
  }
}

export type DevinModelControls = {
  model: string;
  familyId: string;
  efforts?: DevinModelEffort[];
  serviceTierIds?: DevinModelSpeed[];
};
export function devinModelControls(
  config: DevinConfig,
  catalog: DevinModelCatalog,
): DevinModelControls | undefined {
  if (config.completeness === "invalid" || config.completeness === "truncated") return;
  const model = config.model?.current;
  if (!model) return;
  return {
    model,
    familyId: modelFamily(model, catalog),
    ...(config.thought_level
      ? {
          efforts: DEVIN_MODEL_EFFORTS.filter((effort) =>
            config.thought_level?.choices.has(effort),
          ),
        }
      : {}),
    ...(config.speed
      ? { serviceTierIds: DEVIN_MODEL_SPEEDS.filter((tier) => config.speed?.choices.has(tier)) }
      : {}),
  };
}

function selectAcpVariant(
  config: DevinConfig,
  model: string,
  family: string,
  catalog: DevinModelCatalog,
  effort: DevinModelEffort | undefined,
  tier: DevinModelSpeed | null | undefined,
  allowsUnlistedExactId: boolean,
) {
  const option = config.model;
  const complete =
    !catalog.incomplete &&
    (allowsUnlistedExactId ||
      (config.completeness !== "partial" && option?.completeness === "complete"));
  const candidates =
    catalog.variantsByFamily
      .get(family)
      ?.filter(
        (variant) =>
          (!effort || variant.effort === effort) &&
          (tier === undefined || variant.serviceTierId === (tier ?? undefined)) &&
          (allowsUnlistedExactId || modelOffered(option, variant.id)),
      ) ?? [];
  const standard = candidates.filter((variant) => variant.serviceTierId === undefined);
  const choice =
    candidates.find(({ id }) => id === model) ??
    candidates.find(({ id }) => id === option?.current) ??
    (complete && candidates.length === 1 ? candidates[0] : undefined) ??
    (complete && tier === undefined && standard.length === 1 ? standard[0] : undefined);
  return choice?.id;
}

type ModelChoice = Pick<DevinTurnSettings, "model" | "effort" | "serviceTier">;
type DevinModelEntry = {
  requested: string;
  family: string;
  base?: string;
  activeModel?: string;
  exactOnly: boolean;
  variant: ReturnType<typeof devinModelVariant>;
  suffix: ReturnType<typeof devinVariantControls>;
};

export function devinModelEntry(
  config: DevinConfig,
  catalog: DevinModelCatalog,
  settings: ModelChoice,
): DevinModelEntry | undefined {
  if (config.completeness === "invalid" || config.completeness === "truncated") return;
  const requested = settings.model ?? config.model?.current;
  if (!requested) return;
  const family = modelFamily(requested, catalog);
  const variant =
    settings.model && !catalog.variantsByFamily.has(requested)
      ? devinModelVariant(catalog, requested)
      : undefined;
  const offered = modelOffered(config.model, requested);
  const suffix =
    settings.model && !offered && family !== requested
      ? devinVariantControls(requested, [family])
      : {};
  // An opaque variant such as Thinking requires its own native ID. Only suffixes that
  // encode real controls can be reproduced by setting those controls on a family entry.
  const exactOnly =
    settings.model !== undefined &&
    requested !== family &&
    !variant?.effort &&
    !variant?.serviceTierId &&
    !suffix.effort &&
    !suffix.serviceTierId;
  const base = advertisedAcpModel(
    config.model,
    requested,
    family,
    catalog,
    !exactOnly && config.completeness !== "partial",
  );
  return {
    requested,
    family,
    base,
    activeModel: config.model?.current,
    exactOnly,
    variant,
    suffix,
  };
}

type ModelRefusal = "unsupported-model" | "unsupported-effort" | "unsupported-service-tier";

// Compatibility: Model selection retains conservative unknown evidence.
// A Devin ACP peer may omit model choices while accepting exact IDs, but that does not
// turn an unavailable family or variant into verified availability.
function allowsUnlistedModelChoices(config: DevinConfig) {
  return (
    (config.model === undefined || config.model.completeness === "missing") &&
    (config.completeness === undefined ||
      config.completeness === "complete" ||
      config.completeness === "empty")
  );
}

type ModelAdjustment = {
  model?: string;
  effort?: DevinModelEffort;
  tier?: DevinModelSpeed | null;
  variantEffort?: DevinModelEffort;
  variantTier?: DevinModelSpeed | null;
};

/** Compute the rest of setup using the declaration after the base model is applied. */
export function devinModelAdjustment(
  entry: DevinModelEntry,
  config: DevinConfig,
  catalog: DevinModelCatalog,
  settings: ModelChoice,
): ModelAdjustment | { refusal: ModelRefusal } {
  if (config.completeness === "invalid" || config.completeness === "truncated")
    return { refusal: "unsupported-model" };
  const effort =
    settings.effort === null
      ? undefined
      : (settings.effort ??
        entry.variant?.effort ??
        (config.thought_level ? entry.suffix.effort : undefined));
  const tier =
    settings.serviceTier !== undefined
      ? settings.serviceTier
      : (entry.variant?.serviceTierId ?? (config.speed ? entry.suffix.serviceTierId : undefined));
  const variantEffort = config.thought_level ? undefined : effort;
  const variantTier = config.speed ? undefined : tier;
  let model: string | undefined;
  // A switch acknowledgement cannot renew permission to guess unlisted variants.
  const allowsUnlistedExactId =
    (!entry.base || entry.base === entry.activeModel) && allowsUnlistedModelChoices(config);
  if (entry.exactOnly && !entry.base && !allowsUnlistedExactId)
    return { refusal: "unsupported-model" };
  if (variantEffort || variantTier !== undefined) {
    model = selectAcpVariant(
      config,
      entry.requested,
      entry.family,
      catalog,
      variantEffort,
      variantTier,
      allowsUnlistedExactId,
    );
    if (!model || (entry.exactOnly && model !== entry.requested))
      return {
        refusal: variantTier === undefined ? "unsupported-effort" : "unsupported-service-tier",
      };
  } else if (!entry.base) {
    if (!allowsUnlistedExactId || catalog.variantsByFamily.has(entry.requested))
      return { refusal: "unsupported-model" };
    model = entry.requested;
  }
  return { model, effort, tier, variantEffort, variantTier };
}

/** Independent controls must be permitted by the current model's declaration before writing either. */
export function devinModelControlPlan(
  config: DevinConfig,
  { effort, tier, variantEffort, variantTier }: ModelAdjustment,
): { effort?: DevinModelEffort; speed?: DevinModelSpeed | "standard" } | { refusal: ModelRefusal } {
  const independentEffort = effort && (config.thought_level || !variantEffort) ? effort : undefined;
  const speed =
    tier !== undefined && (config.speed || variantTier === undefined)
      ? (tier ?? "standard")
      : undefined;
  if (independentEffort && !modelOffered(config.thought_level, independentEffort))
    return { refusal: "unsupported-effort" };
  if (speed && !modelOffered(config.speed, speed)) return { refusal: "unsupported-service-tier" };
  return { effort: independentEffort, speed };
}

const onUse: ModelAvailability = { available: true, verification: "on-use" };
const prechecked: ModelAvailability = { available: true, verification: "prechecked" };
const unavailable = (reason: ModelAvailabilityReason): ModelAvailability => ({
  available: false,
  reason,
});

function modelRefusal(config: DevinConfig, entry: DevinModelEntry, catalog: DevinModelCatalog) {
  const completeness = config.model?.completeness;
  if (
    config.completeness === "partial" ||
    (completeness !== "complete" && completeness !== "empty")
  )
    return unavailable("model-unverified");
  const choices = [...(config.model?.choices ?? [])].filter(
    (choice) => modelFamily(choice, catalog) === entry.family,
  );
  return unavailable(
    !entry.exactOnly && choices.length > 1 ? "model-ambiguous" : "model-not-offered",
  );
}

/** Directory decisions are advisory. A model switch requires the new declaration before
 * its independent controls can be verified, even when the native model ID is known. */
export function devinModelAvailability(
  catalog: DevinModelCatalog,
  config: DevinConfig | undefined,
  settings: ModelChoice,
  intent: "select" | "continue" = "select",
): ModelAvailability {
  const requested = settings.model;
  if (!config) {
    return !requested ||
      catalog.familyOf.has(requested) ||
      (catalog.variantsByFamily.get(requested)?.length ?? 0) > 0
      ? onUse
      : unavailable("model-unverified");
  }
  if (!requested && !settings.effort && settings.serviceTier === undefined)
    return config.model?.current && config.completeness !== "truncated" ? prechecked : onUse;

  const entry = devinModelEntry(config, catalog, settings);
  if (!entry) return unavailable("model-unverified");
  if (
    intent === "select" &&
    entry.base === config.model?.current &&
    entry.base &&
    (config.model?.completeness === "complete" || config.model?.completeness === "empty") &&
    !config.model.choices.has(entry.base)
  )
    return unavailable("model-not-offered");
  if (entry.base && entry.base !== config.model?.current) return onUse;

  const adjustment = devinModelAdjustment(entry, config, catalog, settings);
  if ("refusal" in adjustment) {
    if (adjustment.refusal === "unsupported-model") return modelRefusal(config, entry, catalog);
    const choiceList = config.model?.completeness;
    if (
      config.completeness === "partial" ||
      choiceList === "invalid" ||
      choiceList === "partial" ||
      choiceList === "truncated"
    )
      return unavailable("model-unverified");
    return unavailable("combination-unsupported");
  }
  if (adjustment.model && adjustment.model !== config.model?.current) return onUse;
  if ("refusal" in devinModelControlPlan(config, adjustment))
    return unavailable("combination-unsupported");
  return prechecked;
}

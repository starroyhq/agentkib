import type {
  BlockedModelSelection,
  ManagedOptions,
  ModelAvailability,
  SessionSettings,
  SessionSettingValues,
} from "@agentkib/web-client";
import type { ComposerModelChange } from "./composer-model-picker";
import { modelEffortsForTier, modelSupportsTier } from "./model-capabilities";

export type ModelAvailabilityVariant = {
  id: string;
  name?: string;
  effort?: string;
  serviceTierId?: string;
  availability?: ModelAvailability;
};

export type ModelAvailabilityModel = {
  id: string;
  name?: string;
  resolvedModel?: string;
  efforts?: readonly string[];
  defaultEffort?: string;
  serviceTierIds?: readonly string[];
  variants?: readonly ModelAvailabilityVariant[];
  availability?: ModelAvailability;
  blockedSelections?: readonly BlockedModelSelection[];
};

const DEFAULT_FAST_TIERS: readonly string[] = ["fast", "priority"];

/**
 * Defensive runtime normalization for wire availability values.
 * - Omitted (`undefined`/`null`) represents hosts or adapters without availability evidence.
 * - `available: false` or malformed objects are always treated as unavailable (never silently enabled).
 */
export function normalizeModelAvailability(value: unknown): ModelAvailability | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) return { available: false, reason: "" };
  const record = value as { available?: unknown; verification?: unknown; reason?: unknown };
  if (record.available === false) {
    return {
      available: false,
      reason: typeof record.reason === "string" ? record.reason : "",
    };
  }
  if (record.available === true) {
    if (record.verification === "prechecked" || record.verification === "on-use")
      return { available: true, verification: record.verification };
    return undefined;
  }
  return {
    available: false,
    reason: typeof record.reason === "string" ? record.reason : "",
  };
}

/** Combine availability constraints by strictest precedence: blocked > on-use > prechecked > omitted. */
export function strictestModelAvailability(
  ...entries: readonly (ModelAvailability | undefined)[]
): ModelAvailability | undefined {
  let seenOnUse = false;
  let seenPrechecked = false;
  for (const raw of entries) {
    const entry = normalizeModelAvailability(raw);
    if (!entry) continue;
    if (entry.available === false) return entry;
    if (entry.verification === "on-use") seenOnUse = true;
    else if (entry.verification === "prechecked") seenPrechecked = true;
  }
  if (seenOnUse) return { available: true, verification: "on-use" };
  if (seenPrechecked) return { available: true, verification: "prechecked" };
  return undefined;
}

export function isModelAvailabilityBlocked(availability: ModelAvailability | undefined): boolean {
  return normalizeModelAvailability(availability)?.available === false;
}

export function isModelAvailabilityPrechecked(
  availability: ModelAvailability | undefined,
): boolean {
  const normalized = normalizeModelAvailability(availability);
  return normalized?.available === true && normalized.verification === "prechecked";
}

function normalizedValue(value?: string | null): string | null {
  return value ? value : null;
}

/**
 * Row-level availability for picking a model entry.
 * A disabled parent always blocks all child variants; mixed variant verification degrades to the
 * weaker verification level among selectable variants.
 */
export function modelOptionAvailability(
  model: ModelAvailabilityModel | undefined,
): ModelAvailability | undefined {
  if (!model) return undefined;
  const parent = normalizeModelAvailability(model.availability);
  if (parent?.available === false) return parent;
  const variants = model.variants;
  if (!variants?.length) return parent;
  const variantStates = variants.map((variant) => normalizeModelAvailability(variant.availability));
  if (variantStates.every((state) => state?.available === false)) {
    return variantStates[0];
  }
  const selectableStates = variantStates.filter((state) => state?.available !== false);
  return strictestModelAvailability(parent, ...selectableStates);
}

/**
 * Effective availability for a concrete (model, effort, serviceTierId) target.
 * Applies parent row availability, matching variant availability, and exact `blockedSelections`
 * where `null` only matches an absent override value.
 */
export function modelSelectionAvailability(
  model: ModelAvailabilityModel | undefined,
  selection?: { effort?: string | null; serviceTierId?: string | null },
): ModelAvailability | undefined {
  if (!model) return undefined;
  const parent = normalizeModelAvailability(model.availability);
  if (parent?.available === false) return parent;

  const effort = normalizedValue(selection?.effort);
  const tier = normalizedValue(selection?.serviceTierId);

  let variantAvailability: ModelAvailability | undefined;
  const variants = model.variants;
  if (variants?.length) {
    const matched = variants.filter(
      (variant) =>
        normalizedValue(variant.serviceTierId) === tier &&
        (effort === null || normalizedValue(variant.effort) === effort),
    );
    if (matched.length === 1) {
      variantAvailability = normalizeModelAvailability(matched[0]!.availability);
    } else if (matched.length > 1) {
      const exactEffortFree =
        effort === null
          ? matched.find((variant) => normalizedValue(variant.effort) === null)
          : undefined;
      if (exactEffortFree) {
        variantAvailability = normalizeModelAvailability(exactEffortFree.availability);
      } else {
        const states = matched.map((variant) => normalizeModelAvailability(variant.availability));
        if (states.every((state) => state?.available === false)) {
          variantAvailability = states[0];
        } else {
          variantAvailability = strictestModelAvailability(
            ...states.filter((state) => state?.available !== false),
          );
        }
      }
    }
  }

  const blocked = model.blockedSelections?.find(
    (entry) =>
      normalizedValue(entry.effort) === effort && normalizedValue(entry.serviceTierId) === tier,
  );
  const blockedAvailability: ModelAvailability | undefined = blocked
    ? { available: false, reason: typeof blocked.reason === "string" ? blocked.reason : "" }
    : undefined;

  return strictestModelAvailability(parent, variantAvailability, blockedAvailability);
}

export function modelEffortAvailability(
  model: ModelAvailabilityModel | undefined,
  effort: string | null | undefined,
  serviceTierId?: string | null,
): ModelAvailability | undefined {
  return modelSelectionAvailability(model, { effort, serviceTierId });
}

export function modelTierAvailability(
  model: ModelAvailabilityModel | undefined,
  serviceTierId: string | null | undefined,
  effort?: string | null,
): ModelAvailability | undefined {
  return modelSelectionAvailability(model, { effort, serviceTierId });
}

/** Reasoning stops supported for `tier` that are not blocked by availability constraints. */
export function selectableModelEffortsForTier(
  model: ModelAvailabilityModel | undefined,
  tier?: string | null,
): readonly string[] {
  return modelEffortsForTier(model, tier).filter(
    (effort) => !isModelAvailabilityBlocked(modelEffortAvailability(model, effort, tier)),
  );
}

export function defaultCatalogModelAvailability(
  settings: Pick<SessionSettings, "defaults" | "options"> | undefined,
): ModelAvailability | undefined {
  const defaultId = settings?.defaults.modelId;
  if (!defaultId) return undefined;
  const option = settings.options.models.find(
    (item) => item.id === defaultId || item.resolvedModel === defaultId,
  );
  if (!option) return undefined;
  return modelSelectionAvailability(option, {
    effort: settings.defaults.effort,
    serviceTierId: settings.defaults.serviceTierId,
  });
}

/** Shared selection admission check across model picker, new-session composer, and restricted tools. */
export function canApplyModelChange(
  settings: SessionSettings | undefined,
  currentSelection: Pick<SessionSettingValues, "modelId" | "effort" | "serviceTierId"> | undefined,
  change: ComposerModelChange,
  options?: {
    defaultAvailability?: ModelAvailability;
    nativeVariants?: boolean;
  },
): boolean {
  if (!settings?.available) return false;
  if (change.restoreDefaults) {
    const defaultAvail = options?.defaultAvailability ?? defaultCatalogModelAvailability(settings);
    return !isModelAvailabilityBlocked(defaultAvail);
  }
  const models = settings.options.models;
  const targetModelId = change.model ?? currentSelection?.modelId;
  const targetModel = targetModelId
    ? models.find((item) => item.id === targetModelId || item.resolvedModel === targetModelId)
    : undefined;
  if (change.model !== undefined) {
    if (!targetModel) return false;
    if (isModelAvailabilityBlocked(modelOptionAvailability(targetModel))) return false;
  }
  if (!targetModel) return true;
  const resetsFamily = options?.nativeVariants === true && change.model !== undefined;
  const nextEffort =
    change.effort !== undefined
      ? (change.effort ?? undefined)
      : resetsFamily
        ? undefined
        : currentSelection?.effort;
  const nextTier =
    change.serviceTierId !== undefined
      ? (change.serviceTierId ?? undefined)
      : resetsFamily
        ? undefined
        : currentSelection?.serviceTierId;
  return !isModelAvailabilityBlocked(
    modelSelectionAvailability(targetModel, { effort: nextEffort, serviceTierId: nextTier }),
  );
}

export type SafeModelAlternative = {
  modelId: string;
  model: SessionSettings["options"]["models"][number];
  effort?: string;
  serviceTierId?: string | null;
  change: ComposerModelChange;
};

/**
 * Find a same-permission, no-extra-paid-tier, explicitly `prechecked` alternative for quick recovery.
 * Never recommends `on-use` or omitted-evidence items, and never upgrades a standard tier to a fast/paid tier.
 */
export function findSafeModelAlternative(
  settings: SessionSettings | undefined,
  currentSelection: Pick<SessionSettingValues, "modelId" | "effort" | "serviceTierId"> | undefined,
  fastTierIds: readonly string[] = DEFAULT_FAST_TIERS,
): SafeModelAlternative | undefined {
  if (!settings?.available || !settings.options.models.length) return undefined;
  const isFast = (tier?: string | null) => !!tier && fastTierIds.includes(tier);
  const currentTier = currentSelection?.serviceTierId;
  const currentModel = currentSelection?.modelId
    ? settings.options.models.find(
        (item) =>
          item.id === currentSelection.modelId || item.resolvedModel === currentSelection.modelId,
      )
    : undefined;

  // 1. If the current model itself is prechecked and only its effort/tier is blocked, try safe downgrade on same model.
  if (currentModel && isModelAvailabilityPrechecked(modelOptionAvailability(currentModel))) {
    if (isFast(currentTier) && settings.writable.serviceTier?.available) {
      const standardAvail = modelSelectionAvailability(currentModel, {
        effort: currentSelection?.effort,
        serviceTierId: null,
      });
      if (isModelAvailabilityPrechecked(standardAvail)) {
        return {
          modelId: currentModel.id,
          model: currentModel,
          effort: currentSelection?.effort,
          serviceTierId: null,
          change: { serviceTierId: null },
        };
      }
    }
    if (settings.writable.effort?.available) {
      const targetTier = isFast(currentTier) ? null : (currentTier ?? null);
      const canDropTier = !isFast(currentTier) || settings.writable.serviceTier?.available;
      if (canDropTier) {
        const candidateEfforts = modelEffortsForTier(currentModel, targetTier ?? undefined);
        const preferred =
          currentModel.defaultEffort && candidateEfforts.includes(currentModel.defaultEffort)
            ? [
                currentModel.defaultEffort,
                ...candidateEfforts.filter((e) => e !== currentModel.defaultEffort),
              ]
            : candidateEfforts;
        for (const effort of preferred) {
          if (effort === currentSelection?.effort && targetTier === (currentTier ?? null)) continue;
          if (
            isModelAvailabilityPrechecked(
              modelSelectionAvailability(currentModel, { effort, serviceTierId: targetTier }),
            )
          ) {
            return {
              modelId: currentModel.id,
              model: currentModel,
              effort,
              ...(isFast(currentTier) && { serviceTierId: null }),
              change: {
                effort,
                ...(isFast(currentTier) && { serviceTierId: null }),
              },
            };
          }
        }
      }
    }
  }

  // 2. Otherwise search for a prechecked model alternative (preferring default model first, never upgrading tier).
  if (!settings.writable.model?.available) return undefined;
  const ordered = settings.defaults.modelId
    ? [
        ...settings.options.models.filter((item) => item.id === settings.defaults.modelId),
        ...settings.options.models.filter((item) => item.id !== settings.defaults.modelId),
      ]
    : settings.options.models;

  for (const candidate of ordered) {
    if (candidate.id === currentModel?.id || candidate.id === currentSelection?.modelId) continue;
    if (!isModelAvailabilityPrechecked(modelOptionAvailability(candidate))) continue;

    // Never upgrade into a fast/paid tier; drop current fast tier if possible.
    const dropFast = isFast(currentTier) && settings.writable.serviceTier?.available;
    const effectiveTier = dropFast ? null : isFast(currentTier) ? currentTier : null;
    if (isFast(effectiveTier)) continue;

    const candidateEfforts = modelEffortsForTier(candidate, effectiveTier ?? undefined);
    const chosenEffort =
      candidate.defaultEffort && candidateEfforts.includes(candidate.defaultEffort)
        ? candidate.defaultEffort
        : candidateEfforts.find((effort) =>
            isModelAvailabilityPrechecked(
              modelSelectionAvailability(candidate, { effort, serviceTierId: effectiveTier }),
            ),
          );
    const selectionAvail = modelSelectionAvailability(candidate, {
      effort: chosenEffort,
      serviceTierId: effectiveTier,
    });
    if (!isModelAvailabilityPrechecked(selectionAvail)) continue;

    return {
      modelId: candidate.id,
      model: candidate,
      effort: chosenEffort,
      ...(dropFast && { serviceTierId: null }),
      change: {
        model: candidate.id,
        ...(chosenEffort !== undefined &&
          settings.writable.effort?.available && { effort: chosenEffort }),
        ...(dropFast && { serviceTierId: null }),
      },
    };
  }
  return undefined;
}

/**
 * When a restricted session-tools panel falls back to new-session `managed/options`, never claim
 * `prechecked` authorization for an existing session; preserve every refusal and downgrade
 * `prechecked` entries to `on-use`.
 */
export function downgradeNewSessionAvailabilityForExistingSession(
  availability: ModelAvailability | undefined,
): ModelAvailability | undefined {
  const normalized = normalizeModelAvailability(availability);
  if (!normalized) return undefined;
  if (normalized.available === false) return normalized;
  return { available: true, verification: "on-use" };
}

export function adaptNewSessionModelsForRestrictedSession(
  models: NonNullable<ManagedOptions["models"]>,
): SessionSettings["options"]["models"] {
  return models.map((model) => ({
    ...model,
    efforts: model.efforts ?? [],
    serviceTierIds: [],
    availability: downgradeNewSessionAvailabilityForExistingSession(model.availability),
    variants: model.variants?.map((variant) => ({
      ...variant,
      availability: downgradeNewSessionAvailabilityForExistingSession(variant.availability),
    })),
    blockedSelections: model.blockedSelections,
  }));
}

export interface DefaultModelPreferenceChoice {
  id: string;
  label?: string;
  isAgentDefault: boolean;
  availability?: ModelAvailability;
  blocked: boolean;
  selected: boolean;
}

export interface DefaultEffortPreferenceChoice {
  id: string;
  availability?: ModelAvailability;
  blocked: boolean;
  selected: boolean;
}

export interface ProjectedDefaultModelPreference {
  models: DefaultModelPreferenceChoice[];
  efforts: DefaultEffortPreferenceChoice[];
  showsEffort: boolean;
  selectedModelMissing: boolean;
  selectionAvailability?: ModelAvailability;
  selectionBlocked: boolean;
  defaultAvailability?: ModelAvailability;
  safeAlternative?: { modelId: string | null; label?: string; effort?: string | null };
}

/**
 * Shared projection for Settings Page 1 Card 2 ("Default model & reasoning effort for new sessions").
 * Consumes the frozen `ManagedOptions` contract directly:
 * - First model choice is always Agent Default (`modelId: null`), gated by `defaults.modelAvailability`.
 * - Unavailable models stay visible, disabled with host reason; `on-use` stays selectable with hint.
 * - Missing or blocked saved preferences stay visibly preserved (never silently overwritten to default).
 * - Effort selector hides when the chosen model exposes no efforts (U140).
 */
export function projectDefaultModelPreferenceOptions(
  options: ManagedOptions | undefined,
  saved: { modelId?: string | null; effort?: string | null } = {},
): ProjectedDefaultModelPreference {
  const catalogModels = options?.available ? (options.models ?? []) : [];
  const defaultModelEntry = options?.defaults?.model
    ? (catalogModels.find((item) => item.id === options.defaults?.model) ??
      catalogModels.find((item) => item.resolvedModel === options.defaults?.model))
    : catalogModels.find((item) => item.isDefault);
  const defaultAvailability =
    normalizeModelAvailability(options?.defaults?.modelAvailability) ??
    (defaultModelEntry
      ? modelSelectionAvailability(defaultModelEntry, {
          effort: options?.defaults?.effort,
          serviceTierId: options?.defaults?.serviceTierId,
        })
      : undefined);

  const savedModelId = saved.modelId || null;
  const savedEffort = saved.effort || null;
  const selectedEntry = savedModelId
    ? catalogModels.find((item) => item.id === savedModelId || item.resolvedModel === savedModelId)
    : undefined;
  const selectedModelMissing = !!savedModelId && !selectedEntry;

  const modelChoices: DefaultModelPreferenceChoice[] = [
    {
      id: "",
      isAgentDefault: true,
      availability: defaultAvailability,
      blocked: isModelAvailabilityBlocked(defaultAvailability),
      selected: savedModelId === null,
    },
    ...catalogModels.map((item) => {
      const availability = modelOptionAvailability(item);
      return {
        id: item.id,
        label: item.name ?? item.id,
        isAgentDefault: false,
        availability,
        blocked: isModelAvailabilityBlocked(availability),
        selected: selectedEntry?.id === item.id,
      };
    }),
  ];

  const structuralEfforts = selectedEntry ? modelEffortsForTier(selectedEntry, undefined) : [];
  const effortChoices: DefaultEffortPreferenceChoice[] = structuralEfforts.map((effort) => {
    const availability = modelEffortAvailability(selectedEntry, effort, undefined);
    return {
      id: effort,
      availability,
      blocked: isModelAvailabilityBlocked(availability),
      selected: savedEffort === effort,
    };
  });

  let selectionAvailability: ModelAvailability | undefined;
  if (selectedModelMissing) {
    selectionAvailability = { available: false, reason: "model-not-offered" };
  } else if (selectedEntry) {
    if (savedEffort && !structuralEfforts.includes(savedEffort)) {
      selectionAvailability = { available: false, reason: "combination-unsupported" };
    } else {
      selectionAvailability = modelSelectionAvailability(selectedEntry, {
        effort: savedEffort,
        serviceTierId: undefined,
      });
    }
  } else {
    selectionAvailability = defaultAvailability;
  }

  let safeAlternative: ProjectedDefaultModelPreference["safeAlternative"];
  if (isModelAvailabilityBlocked(selectionAvailability)) {
    if (savedModelId !== null && isModelAvailabilityPrechecked(defaultAvailability)) {
      safeAlternative = { modelId: null, effort: null };
    } else {
      const prechecked = catalogModels.find(
        (item) =>
          item.id !== savedModelId &&
          isModelAvailabilityPrechecked(modelOptionAvailability(item)) &&
          isModelAvailabilityPrechecked(
            modelSelectionAvailability(item, {
              effort: item.defaultEffort,
              serviceTierId: undefined,
            }),
          ),
      );
      if (prechecked) {
        safeAlternative = {
          modelId: prechecked.id,
          label: prechecked.name ?? prechecked.id,
          effort: prechecked.defaultEffort ?? null,
        };
      }
    }
  }

  return {
    models: modelChoices,
    efforts: effortChoices,
    showsEffort: effortChoices.length > 0 && !selectedModelMissing,
    selectedModelMissing,
    selectionAvailability,
    selectionBlocked: isModelAvailabilityBlocked(selectionAvailability),
    defaultAvailability,
    safeAlternative,
  };
}

/** Check whether a model option has any structural tier/effort support without ignoring availability. */
export function isModelTierSelectable(
  model: ModelAvailabilityModel | undefined,
  tier?: string | null,
  effort?: string,
): boolean {
  return (
    modelSupportsTier(model, tier, effort) &&
    !isModelAvailabilityBlocked(modelSelectionAvailability(model, { effort, serviceTierId: tier }))
  );
}

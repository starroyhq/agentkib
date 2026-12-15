import type {
  ManagedOptions,
  ModelAvailability,
  SessionProviderCapabilities,
  SessionSettings,
} from "@agentkib/web-client";
import { useMemo, useState } from "react";
import type { ComposerModelChange } from "./composer-model-picker";
import {
  canApplyModelChange,
  findSafeModelAlternative,
  isModelAvailabilityBlocked,
  modelOptionAvailability,
  modelSelectionAvailability,
  normalizeModelAvailability,
  selectableModelEffortsForTier,
  strictestModelAvailability,
} from "./model-availability";
import { modelEffortsForTier, modelSupportsTier } from "./model-capabilities";

const available = { available: true };
const unavailable = { available: false };

/** Adapts a verified create catalog to the model picker's settings view without dropping availability metadata. */
export function newSessionModelSettings(
  options: ManagedOptions | undefined,
  provider: SessionProviderCapabilities | undefined,
): SessionSettings | undefined {
  if (!options?.available || !options.models?.length) return undefined;
  const reported = options.defaults?.model;
  const defaultModel = reported
    ? (options.models.find((item) => item.id === reported) ??
      options.models.find((item) => item.resolvedModel === reported))
    : options.models.find((item) => item.isDefault);
  const defaults = {
    modelId: defaultModel?.id ?? reported ?? undefined,
    effort: options.defaults?.effort ?? undefined,
    serviceTierId: options.defaults?.serviceTierId ?? undefined,
  };
  const serviceTiers = provider?.create.serviceTiers ? (options.serviceTiers ?? []) : [];
  const defaultAvailability =
    normalizeModelAvailability(options.defaults?.modelAvailability) ??
    (defaultModel
      ? modelSelectionAvailability(defaultModel, {
          effort: defaults.effort,
          serviceTierId: defaults.serviceTierId,
        })
      : undefined);
  return {
    sessionId: "",
    available: true,
    revision: 0,
    provider,
    current: defaults,
    defaults,
    ...(defaultAvailability && { nextTurnModelAvailability: defaultAvailability }),
    writable: {
      model: available,
      effort: available,
      mode: unavailable,
      policy: unavailable,
      serviceTier: serviceTiers.length ? available : unavailable,
      restoreDefaults: available,
    },
    options: {
      models: options.models.map((item) => ({
        id: item.id,
        name: item.name,
        resolvedModel: item.resolvedModel,
        group: item.group,
        efforts: item.efforts ?? [],
        defaultEffort: item.defaultEffort,
        serviceTierIds: provider?.create.serviceTiers ? (item.serviceTierIds ?? []) : [],
        variants: item.variants,
        maxContextTokens: item.maxContextTokens,
        availability: item.availability,
        blockedSelections: item.blockedSelections,
      })),
      policies: [],
      serviceTiers,
    },
  };
}

type ModelDraft = {
  scope: string;
  model: string;
  effort: string;
  serviceTierId?: string;
  exactModel?: string;
};

export function useNewSessionModel({
  agent,
  workspaceId,
  authority,
  options,
  provider,
}: {
  agent: string;
  workspaceId?: string;
  authority: string;
  options?: ManagedOptions;
  provider?: SessionProviderCapabilities;
}) {
  const [draft, setDraft] = useState<ModelDraft>();
  const scope = JSON.stringify([
    authority,
    agent,
    provider?.create.catalogScope === "host" ? null : workspaceId,
  ]);
  const baseSettings = useMemo(
    () => (provider?.create.modelPicker ? newSessionModelSettings(options, provider) : undefined),
    [options, provider],
  );
  const saved = draft?.scope === scope ? draft : undefined;
  const models = baseSettings?.options.models ?? [];
  const hasExplicitModel = !!saved?.model;
  const selectedModel = hasExplicitModel
    ? models.find((item) => item.id === saved.model)
    : undefined;
  const missingSelectedModel = hasExplicitModel && !selectedModel;
  const defaultModelEntry = models.find((item) => item.id === baseSettings?.defaults.modelId);
  // An explicitly drafted model that vanished from a refreshed catalog must stay preserved and
  // flagged unavailable instead of silently falling back to the native default.
  const current = hasExplicitModel ? selectedModel : defaultModelEntry;
  const modelId = hasExplicitModel ? saved.model : (current?.id ?? baseSettings?.defaults.modelId);
  const tierValid =
    saved?.serviceTierId !== undefined &&
    provider?.create.serviceTiers === true &&
    (!saved.serviceTierId ||
      modelSupportsTier(current, saved.serviceTierId, saved.effort || undefined));
  const chosenTier =
    saved?.serviceTierId !== undefined && (tierValid || missingSelectedModel)
      ? saved.serviceTierId
      : undefined;
  const invalidExplicitTier =
    saved?.serviceTierId !== undefined &&
    saved.serviceTierId !== "" &&
    !missingSelectedModel &&
    !tierValid;
  const shownTier =
    chosenTier ??
    (invalidExplicitTier
      ? saved.serviceTierId
      : !hasExplicitModel
        ? baseSettings?.defaults.serviceTierId
        : undefined);
  const structuralEfforts = modelEffortsForTier(current, shownTier);
  const effortValid = !!saved?.effort && structuralEfforts.includes(saved.effort);
  const invalidExplicitEffort = !!saved?.effort && !missingSelectedModel && !effortValid;
  const effort = saved?.effort && (effortValid || missingSelectedModel) ? saved.effort : "";
  const shownEffort =
    (invalidExplicitEffort ? saved.effort : effort) ||
    (hasExplicitModel
      ? provider?.models.effortDefault === false
        ? selectedModel?.defaultEffort
        : undefined
      : baseSettings?.defaults.effort);
  const canClearEffort =
    provider?.models.clearEffort === true &&
    !!effort &&
    (!shownTier || modelSupportsTier(current, shownTier));
  const model = hasExplicitModel
    ? chosenTier === "" && current?.variants?.some((item) => item.id === saved?.exactModel)
      ? (saved?.exactModel ?? saved.model)
      : saved.model
    : "";

  const defaultModelAvailability: ModelAvailability | undefined = useMemo(() => {
    if (!options?.available) return undefined;
    const explicitDefault = normalizeModelAvailability(options.defaults?.modelAvailability);
    if (explicitDefault) return explicitDefault;
    if (!defaultModelEntry) return undefined;
    return modelSelectionAvailability(defaultModelEntry, {
      effort: baseSettings?.defaults.effort,
      serviceTierId: baseSettings?.defaults.serviceTierId,
    });
  }, [
    baseSettings?.defaults.effort,
    baseSettings?.defaults.serviceTierId,
    defaultModelEntry,
    options?.available,
    options?.defaults?.modelAvailability,
  ]);

  const modelAvailability: ModelAvailability | undefined = useMemo(() => {
    if (!options?.available) return undefined;
    if (missingSelectedModel) {
      return { available: false, reason: "model-not-offered" };
    }
    if (invalidExplicitTier || invalidExplicitEffort) {
      return { available: false, reason: "combination-unsupported" };
    }
    if (hasExplicitModel) {
      return modelSelectionAvailability(selectedModel, {
        effort: shownEffort,
        serviceTierId: shownTier,
      });
    }
    const explicitOverride = !!saved?.effort || saved?.serviceTierId !== undefined;
    if (explicitOverride) {
      return strictestModelAvailability(
        defaultModelAvailability,
        modelSelectionAvailability(defaultModelEntry, {
          effort: shownEffort,
          serviceTierId: shownTier,
        }),
      );
    }
    return defaultModelAvailability;
  }, [
    defaultModelAvailability,
    defaultModelEntry,
    hasExplicitModel,
    invalidExplicitEffort,
    invalidExplicitTier,
    missingSelectedModel,
    options?.available,
    saved?.effort,
    saved?.serviceTierId,
    selectedModel,
    shownEffort,
    shownTier,
  ]);

  const modelUnavailable = isModelAvailabilityBlocked(modelAvailability);

  const settings = useMemo(
    () =>
      baseSettings
        ? {
            ...baseSettings,
            nextTurnModelAvailability: modelAvailability,
          }
        : undefined,
    [baseSettings, modelAvailability],
  );

  const safeAlternative = useMemo(
    () =>
      modelUnavailable
        ? findSafeModelAlternative(
            settings,
            { modelId, effort: shownEffort, serviceTierId: shownTier },
            provider?.models.fastTierIds,
          )
        : undefined,
    [modelId, modelUnavailable, provider?.models.fastTierIds, settings, shownEffort, shownTier],
  );

  function reset() {
    setDraft(undefined);
  }

  async function change(update: ComposerModelChange) {
    if (update.restoreDefaults) {
      if (isModelAvailabilityBlocked(defaultModelAvailability)) return false;
      reset();
      return true;
    }

    const nextModel = update.model ? models.find((item) => item.id === update.model) : current;
    if (!nextModel) return false;
    if (
      update.model !== undefined &&
      isModelAvailabilityBlocked(modelOptionAvailability(nextModel))
    )
      return false;

    if (provider?.models.selection === "variants" && update.model !== undefined) {
      const nextEffort = update.effort !== undefined ? (update.effort ?? "") : "";
      if (
        !canApplyModelChange(
          settings,
          { modelId, effort: shownEffort, serviceTierId: shownTier },
          { model: nextModel.id, ...(nextEffort && { effort: nextEffort }) },
          { defaultAvailability: defaultModelAvailability, nativeVariants: true },
        )
      )
        return false;
      setDraft({ scope, model: nextModel.id, effort: nextEffort });
      return true;
    }

    const tierChanged = update.serviceTierId !== undefined;
    const tier = tierChanged ? (update.serviceTierId ?? "") : chosenTier;
    const nextEffort =
      update.effort !== undefined
        ? (update.effort ?? "")
        : update.model !== undefined
          ? effort
          : tierChanged
            ? (shownEffort ?? "")
            : effort;
    const matched = tierChanged
      ? nextModel.variants?.filter(
          (variant) =>
            variant.serviceTierId === (tier || undefined) &&
            (!nextEffort || variant.effort === nextEffort),
        )
      : undefined;
    if (matched && matched.length !== 1) return false;
    const variant = matched?.[0];
    const effectiveTier = tier ?? shownTier;
    const selectableEfforts = selectableModelEffortsForTier(nextModel, effectiveTier);
    const supportsEffort = selectableEfforts.includes(nextEffort);
    const resolvedEffort = supportsEffort
      ? nextEffort
      : update.effort !== undefined && update.effort !== null
        ? nextEffort
        : (variant?.effort ?? "");
    const targetAvailability = modelSelectionAvailability(nextModel, {
      effort: resolvedEffort || undefined,
      serviceTierId: effectiveTier || undefined,
    });
    if (isModelAvailabilityBlocked(targetAvailability)) return false;
    if (
      !canApplyModelChange(
        settings,
        { modelId, effort: shownEffort, serviceTierId: shownTier },
        {
          ...(update.model !== undefined && { model: nextModel.id }),
          ...(update.effort !== undefined && { effort: update.effort }),
          ...(update.serviceTierId !== undefined && { serviceTierId: update.serviceTierId }),
        },
        { defaultAvailability: defaultModelAvailability },
      )
    )
      return false;

    setDraft({
      scope,
      model: update.model ?? (tierChanged ? nextModel.id : (selectedModel?.id ?? "")),
      effort: supportsEffort ? nextEffort : (variant?.effort ?? ""),
      serviceTierId: tier,
      // A tier with one effort-free variant can only be named by its concrete model.
      exactModel: tierChanged && !tier && !variant?.effort ? variant?.id : undefined,
    });
    return true;
  }

  return {
    scope,
    settings,
    modelId,
    model,
    effort,
    chosenTier,
    shownTier,
    shownEffort,
    canClearEffort,
    defaultModelAvailability,
    modelAvailability,
    modelUnavailable,
    missingSelectedModel,
    safeAlternative,
    change,
    reset,
  };
}

import {
  projectModelAvailability,
  projectModelChoiceAvailability,
  REMOTE_ERROR_CODES,
  sessionModelCatalogPolicy,
  sessionProviderCapabilities,
  sessionProviderDeclaration,
  projectModelCatalogRows,
  MODEL_CATALOG_LIMIT,
  MODEL_INDEPENDENT_LIMIT,
} from "@agentkib/runtime-protocol";

type RecordValue = Record<string, unknown>;
type SettingOption = { id: string; label: string };
type ModelOption = SettingOption & {
  efforts: string[];
  serviceTiers: SettingOption[];
  defaultEffort?: string;
  defaultServiceTier?: string;
  resolvedModel?: string;
} & ReturnType<typeof projectModelChoiceAvailability>;

function record(value: unknown): RecordValue {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as RecordValue) : {};
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function records(value: unknown): RecordValue[] {
  return Array.isArray(value) ? value.map(record) : [];
}

function option(value: unknown): SettingOption | undefined {
  const row = record(value);
  const id = string(row.id) ?? string(value);
  return id ? { id, label: string(row.name ?? row.displayName) ?? id } : undefined;
}

function writable(value: unknown): boolean {
  return value === true || record(value).available === true;
}

export function workerSettingsChanging(input: RecordValue): boolean {
  return ["modelId", "reasoningEffort", "serviceTierId"].some((key) => Object.hasOwn(input, key));
}

export function workerSettingsInput(input: RecordValue) {
  const keys = new Set(["worker", "modelId", "reasoningEffort", "serviceTierId"]);
  if (Object.keys(input).some((key) => !keys.has(key))) throw new Error("invalid-input");
  const read = (key: string, nullable = false) => {
    const value = input[key];
    if (value === undefined || (nullable && value === null)) return value;
    if (
      typeof value !== "string" ||
      !value.trim() ||
      value.length > 128 ||
      [...value].some((character) => character.charCodeAt(0) <= 0x1f)
    )
      throw new Error("invalid-input");
    return value;
  };
  return {
    modelId: read("modelId") ?? undefined,
    effort: read("reasoningEffort", true),
    serviceTier: read("serviceTierId", true),
  };
}

/** Use the same selected, effective and catalog values as the session model picker. */
export function projectWorkerSettings(
  agent: string | undefined,
  live: RecordValue | null,
  raw: unknown,
  status: string,
  surface?: "worker-settings",
) {
  const capability = sessionProviderDeclaration(agent);
  const modelControls = sessionProviderCapabilities(agent)?.models;
  const modelLimit =
    modelControls?.selection === "variants" ? MODEL_CATALOG_LIMIT : MODEL_INDEPENDENT_LIMIT;
  const tiersSupported = capability?.projectAgent?.workerServiceTiers === true;
  const state = record(raw);
  const snapshot = record(live?.settings);
  const settings = record(state.settings);
  const models: ModelOption[] = [];
  const tiers = new Map<string, SettingOption>();
  for (const row of records(state.serviceTiers ?? record(state.options).serviceTiers)) {
    const tier = option(row);
    if (tiersSupported && tier) tiers.set(tier.id, tier);
  }
  const sourceModels = state.models ?? record(state.options).models;
  const sourceModelRows = records(sourceModels);
  const catalogTruncated =
    sourceModelRows.length > modelLimit ||
    sourceModelRows.some((row) => Array.isArray(row.variants) && row.variants.length > 128);
  const rawModels = projectModelCatalogRows(sourceModels, modelLimit);
  for (const row of rawModels) {
    const model = option(row);
    if (!model) continue;
    const serviceTiers: SettingOption[] = [];
    const offered = row.serviceTierOptions ?? row.serviceTiers ?? row.serviceTierIds;
    if (tiersSupported && Array.isArray(offered)) {
      for (const entry of offered) {
        const tier = option(entry);
        if (!tier) continue;
        const display = tiers.get(tier.id) ?? tier;
        tiers.set(tier.id, display);
        serviceTiers.push(display);
      }
    }
    const efforts = Array.isArray(row.efforts)
      ? row.efforts.flatMap((entry) => string(entry) ?? [])
      : [];
    models.push({
      ...model,
      efforts,
      serviceTiers,
      defaultEffort: string(row.defaultEffort),
      defaultServiceTier: string(row.defaultServiceTier),
      resolvedModel: string(row.resolvedModel),
      ...(surface === "worker-settings" &&
        projectModelChoiceAvailability(row, {
          efforts,
          serviceTierIds: serviceTiers.map(({ id }) => id),
          flattenVariants: true,
          ...(catalogTruncated ? { catalogTruncated: true as const } : {}),
        })),
    });
  }
  const current = record(state.current ?? settings.current ?? snapshot.current ?? live);
  const selected = record(state.selected ?? settings.selected ?? snapshot.selected);
  const defaults = record(state.defaults ?? settings.defaults ?? snapshot.defaults);
  const modelOf = (row: RecordValue) => string(row.model ?? row.modelId);
  const running = workerSettingsRunning(live, status);
  const effective = running ? current : selected;
  const providerDefault = rawModels.find((row) => row.isDefault === true);
  const modelId =
    modelOf(effective) ?? modelOf(current) ?? modelOf(defaults) ?? string(providerDefault?.id);
  const policy = sessionModelCatalogPolicy(agent);
  const catalog = policy ? models.map((model) => ({ ...model, value: model.id })) : [];
  const findModel = (id: string | undefined, explicit = false) =>
    !id
      ? undefined
      : policy
        ? policy.option(catalog, id)
        : models.find((model) => model.id === id || (!explicit && model.resolvedModel === id));
  const modelIdentity = (id: string | undefined) =>
    policy && id ? policy.identity(catalog, id) : id;
  const sameModel = (left: string | undefined, right: string | undefined) =>
    modelIdentity(left) === modelIdentity(right);
  const matchingModel = findModel(modelId);
  const currentMatches = sameModel(modelOf(current), modelId);
  const defaultsMatch = sameModel(modelOf(defaults), modelId);
  const pending =
    !running &&
    (state.applicationStatus ?? settings.applicationStatus ?? snapshot.applicationStatus) ===
      "pending";
  const fields = record(state.writable ?? settings.writable);
  const effortNeedsModel =
    record(fields.effort).reason === REMOTE_ERROR_CODES.nativeModelUnconfirmed;
  const selectedMatches = !modelOf(selected) || sameModel(modelOf(selected), modelId);
  // A running turn may omit its effort. Show the value chosen while idle, never a catalog default.
  const reasoningEffort = effortNeedsModel
    ? null
    : running
      ? (string(current.effort) ?? (selectedMatches ? string(selected.effort) : undefined) ?? null)
      : (string(effective.effort) ??
        (currentMatches && !(pending && effective.effort === null)
          ? string(current.effort)
          : undefined) ??
        matchingModel?.defaultEffort ??
        (defaultsMatch ? string(defaults.effort) : undefined) ??
        null);
  const clearingTier =
    !running &&
    effective !== current &&
    (effective.serviceTier === null || effective.serviceTierId === null);
  const tierId =
    string(effective.serviceTier ?? effective.serviceTierId) ??
    (currentMatches && !clearingTier
      ? string(current.serviceTier ?? current.serviceTierId)
      : undefined) ??
    (defaultsMatch ? string(defaults.serviceTier ?? defaults.serviceTierId) : undefined) ??
    matchingModel?.defaultServiceTier;
  const speed =
    tiersSupported &&
    (tierId || (modelId && (state.available === true || Object.hasOwn(current, "serviceTier"))))
      ? tierId
        ? (tiers.get(tierId) ?? { id: tierId })
        : { id: null }
      : null;
  const canEdit = {
    model: writable(fields.model) && models.length > 0,
    effort: writable(fields.effort) && models.some((model) => model.efforts.length > 0),
    serviceTier: tiersSupported && writable(fields.serviceTier) && (tiers.size > 0 || !!tierId),
  };
  const editable =
    !running &&
    status === "idle" &&
    live?.activity !== "compacting" &&
    live?.reason !== "control-outcome-unconfirmed" &&
    state.available === true &&
    Object.values(canEdit).some(Boolean);
  const reason = running ? "worker-running" : !editable ? "worker-settings-unavailable" : undefined;
  const nextTurnModelAvailability =
    surface === "worker-settings"
      ? projectModelAvailability(state.nextTurnModelAvailability)
      : undefined;
  return {
    settings: {
      model: modelId ? { id: modelId, label: matchingModel?.label ?? modelId } : null,
      reasoningEffort,
      speed,
      editable,
      ...(reason ? { reason } : {}),
      ...(nextTurnModelAvailability && { nextTurnModelAvailability }),
    },
    options: {
      models: models.map(
        ({
          id,
          label,
          efforts,
          serviceTiers,
          resolvedModel,
          defaultEffort,
          availability,
          blockedSelections,
        }) => ({
          id,
          label,
          efforts,
          serviceTiers,
          resolvedModel,
          defaultEffort,
          ...(availability && { availability }),
          ...(blockedSelections && { blockedSelections }),
        }),
      ),
      serviceTiers: tiers.size ? [{ id: null, label: "Standard" }, ...tiers.values()] : [],
    },
    findModel,
    sameModel,
    expected: {
      revision: typeof state.revision === "number" ? state.revision : undefined,
      runtimeBootId: string(state.runtimeBootId) ?? string(live?.runtimeBootId),
      writeScope: string(state.writeScope),
    },
    canEdit,
    effortNeedsModel,
    tiersSupported,
    independent: modelControls?.selection === "independent",
    effortDefault: modelControls?.effortDefault === true,
    clearEffort: modelControls?.clearEffort === true,
  };
}

function workerSettingsRunning(live: RecordValue | null, status: string): boolean {
  // An idle snapshot can retain the previous turn ID for receipt reconciliation.
  return (
    (status !== "idle" && typeof live?.turnId === "string") ||
    ["running", "starting", "awaiting-approval", "waiting-approval", "waiting-input"].includes(
      status,
    )
  );
}

export function assertWorkerSettingsMutation(live: RecordValue, status: string): void {
  if (live.reason === REMOTE_ERROR_CODES.claudeTranscriptMissing) throw new Error(live.reason);
  if (workerSettingsRunning(live, status)) throw new Error(REMOTE_ERROR_CODES.workerRunning);
}

export function delegatedWorkerSettings(
  settings: ReturnType<typeof projectWorkerSettings>["settings"],
  paused: boolean,
) {
  return paused && settings.editable
    ? { ...settings, editable: false, reason: "delegation-paused" }
    : settings;
}

export function workerSettingsPatch(
  input: ReturnType<typeof workerSettingsInput>,
  view: ReturnType<typeof projectWorkerSettings>,
) {
  const { modelId } = input;
  let { effort, serviceTier } = input;
  const selected = modelId ?? view.settings.model?.id;
  const model = view.findModel(selected, modelId !== undefined);
  if (modelId !== undefined && !model) throw new Error("unsupported-model");
  if (effort !== undefined && modelId === undefined && view.effortNeedsModel)
    throw new Error(REMOTE_ERROR_CODES.nativeModelUnconfirmed);
  if (
    effort === null ? !view.clearEffort : effort !== undefined && !model?.efforts.includes(effort)
  )
    throw new Error("unsupported-effort");
  if (
    serviceTier !== undefined &&
    (!view.tiersSupported ||
      (serviceTier !== null && !model?.serviceTiers.some(({ id }) => id === serviceTier)))
  )
    throw new Error("unsupported-service-tier");
  if (
    (modelId !== undefined && !view.canEdit.model) ||
    (effort !== undefined &&
      !view.canEdit.effort &&
      !(modelId !== undefined && view.effortNeedsModel)) ||
    (serviceTier !== undefined && !view.canEdit.serviceTier)
  )
    throw new Error("worker-settings-unavailable");
  if (
    modelId !== undefined &&
    model &&
    !view.sameModel(modelId, view.settings.model?.id) &&
    view.independent
  ) {
    const priorEffort = view.settings.reasoningEffort;
    if (
      effort === undefined &&
      view.canEdit.effort &&
      priorEffort &&
      !model.efforts.includes(priorEffort)
    )
      effort =
        model.defaultEffort ??
        (!view.clearEffort ? model.efforts[0] : undefined) ??
        (view.clearEffort || !view.effortDefault ? null : undefined);
    const priorTier = view.settings.speed?.id;
    if (
      serviceTier === undefined &&
      view.canEdit.serviceTier &&
      priorTier &&
      !model.serviceTiers.some(({ id }) => id === priorTier)
    )
      serviceTier = null;
  }
  return {
    ...(modelId !== undefined && model ? { model: model.id } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(serviceTier !== undefined ? { serviceTier } : {}),
  };
}

/** A project panel polls while open. Coalesce reads and reuse only unchanged live observations. */
export class WorkerSettingsReads {
  #cache = new Map<string, { version: string; expiresAt: number; result: Promise<unknown> }>();

  summary(
    id: string,
    live: RecordValue | null,
    source: "worker" | undefined,
    read: () => Promise<unknown>,
  ): Promise<unknown> {
    const key = `${source ?? "panel"}:${id}`;
    const settings = record(live?.settings);
    // Native stream deltas can change revision without touching the model or its choices.
    const model = Object.hasOwn(settings, "selected")
      ? [settings.current, settings.selected, settings.applicationStatus]
      : live?.revision;
    const version = JSON.stringify([
      live?.runtimeBootId,
      live?.status,
      live?.executionMode,
      record(live?.execution).owner,
      live?.connectionGeneration,
      model,
    ]);
    const prior = this.#cache.get(key);
    if (prior?.version === version && Date.now() < prior.expiresAt) return prior.result;
    if (this.#cache.size >= 128) this.#cache.delete(this.#cache.keys().next().value!);
    const entry = {
      version,
      expiresAt: Infinity,
      result: Promise.resolve()
        .then(read)
        .catch(() => null),
    };
    this.#cache.set(key, entry);
    void entry.result.then(() => {
      entry.expiresAt = Date.now() + 15_000;
    });
    return entry.result;
  }

  invalidate(id: string): void {
    this.#cache.delete(`panel:${id}`);
    this.#cache.delete(`worker:${id}`);
  }
}

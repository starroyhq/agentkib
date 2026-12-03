import type {
  SessionProviderCapabilities,
  SessionSettings,
  SessionSettingValues,
  Live,
  ManagedAgent,
  Access,
  SessionActionBody,
  SessionCapabilities,
} from "@agentkib/web-client";
import { hasManagedPreparedSettings } from "./agents/session-model-settings";
import { sessionPermissionDescriptor } from "./agents/session-permissions";
import { sessionPermissionObservation } from "./agents/session-permission-observations";
import { planModeCopy } from "./composer-add-menu";
import type { InteractionLocale } from "./interaction-model";
import { sessionCollaborationMode } from "./session-collaboration-mode";

export type PendingComposerSettings = Pick<
  SessionActionBody,
  | "model"
  | "effort"
  | "mode"
  | "policyId"
  | "serviceTierId"
  | "restoreDefaults"
  | "permissionMode"
  | "expectedRevision"
> & { followerAuthority?: object; nextTurn?: boolean };

export function composerSettingsSelection(
  settings: SessionSettings,
  prepared: boolean,
  options: { live?: Live; staged?: PendingComposerSettings } = {},
) {
  if (!prepared) return settings.selected ?? settings.current;
  const { live, staged } = options;
  const managedWorker =
    live?.sessionId === settings.sessionId &&
    live.revision === settings.revision &&
    hasManagedPreparedSettings(live) &&
    (live.execution ? live.execution.observed : live.executionLocation === "agentkib") &&
    ["idle", "running", "waiting-approval", "awaiting-approval", "waiting-input"].includes(
      live.status,
    );
  if (
    settings.applicationStatus === "pending" &&
    settings.selected &&
    (managedWorker ||
      (staged?.nextTurn &&
        confirmsComposerSettings(settings, staged, { prepared, variants: false, follower: false })))
  ) {
    // Editable values describe the saved override even while the current worker uses its old one.
    const hasOverride = Object.keys(settings.selected).length > 0;
    const modelId =
      settings.selected.modelId ??
      (hasOverride
        ? settings.current.modelId
        : settings.defaults.modelId === "default"
          ? undefined
          : settings.defaults.modelId);
    const effort =
      settings.selected.effort ??
      (hasOverride && !settings.selected.modelId && staged?.effort !== null
        ? settings.current.effort
        : undefined);
    return { ...settings.selected, ...(modelId && { modelId }), ...(effort && { effort }) };
  }
  return {
    ...settings.current,
    ...settings.selected,
    modelId: settings.selected?.modelId ?? settings.current.modelId,
    effort: settings.selected?.effort ?? settings.current.effort,
    permissionMode: settings.selected?.permissionMode ?? settings.current.permissionMode,
  };
}

export function confirmsComposerSettings(
  settings: SessionSettings | undefined,
  pending: PendingComposerSettings | undefined,
  { prepared, variants, follower }: { prepared: boolean; variants: boolean; follower: boolean },
) {
  if (!settings?.available || !pending) return false;
  if (settings.applicationStatus === "unknown") return false;
  if (pending.nextTurn && settings.revision <= pending.expectedRevision) return false;
  if (!pending.nextTurn && settings.applicationStatus === "pending") return false;
  if (
    !pending.nextTurn &&
    (prepared || variants || follower) &&
    (settings.applicationStatus !== "confirmed" || settings.revision <= pending.expectedRevision)
  )
    return false;

  const { selected, defaults } = settings;
  const current = pending.nextTurn && !follower ? selected : settings.current;
  if (!current) return false;
  if (pending.nextTurn && prepared && pending.restoreDefaults)
    return (
      current.modelId === undefined &&
      current.effort === undefined &&
      current.permissionMode === undefined
    );
  const expected: Omit<PendingComposerSettings, "expectedRevision"> = pending.restoreDefaults
    ? {
        model: defaults.modelId,
        effort: defaults.effort,
        serviceTierId: defaults.serviceTierId,
        permissionMode: defaults.permissionMode,
      }
    : pending;
  const resolvedModel = (id: string) =>
    settings.options.models.find((item) => item.id === id)?.resolvedModel ?? id;
  return (
    (expected.model === undefined ||
      current.modelId === expected.model ||
      (prepared &&
        !!current.modelId &&
        current.modelId !== "default" &&
        resolvedModel(expected.model) === resolvedModel(current.modelId))) &&
    (expected.effort === undefined ||
      (prepared && expected.effort === null
        ? selected !== undefined && selected.effort === undefined
        : current.effort === (expected.effort ?? undefined))) &&
    (expected.mode === undefined ||
      (expected.mode === null
        ? selected !== undefined && selected.mode === undefined
        : current.mode === expected.mode)) &&
    (expected.policyId === undefined || current.policyId === expected.policyId) &&
    (expected.permissionMode === undefined || current.permissionMode === expected.permissionMode) &&
    (expected.serviceTierId === undefined ||
      (expected.serviceTierId === null
        ? current.serviceTierId == null ||
          (!variants && current.serviceTierId === defaults.serviceTierId)
        : current.serviceTierId === expected.serviceTierId))
  );
}

export function composerSettingsWriteLocked({
  settings,
  online,
  busy,
  stale,
  live,
  feature,
}: {
  settings?: SessionSettings;
  online: boolean;
  busy: boolean;
  stale: boolean;
  uncertain: boolean;
  live?: Live;
  capabilities?: SessionCapabilities;
  feature?: { available: boolean };
}) {
  return (
    !online ||
    busy ||
    stale ||
    !settings?.available ||
    feature?.available !== true ||
    live?.activity === "compacting"
  );
}

export function projectComposerSettingsControls({
  agent,
  provider,
  settings,
  selection,
  live,
  sessionId,
  locale,
  locked,
  permissionLocked = locked,
  full,
  write,
}: {
  agent: ManagedAgent | null;
  provider?: SessionProviderCapabilities;
  settings?: SessionSettings;
  selection?: SessionSettingValues;
  live?: Live;
  sessionId: string;
  locale: InteractionLocale;
  locked: boolean;
  permissionLocked?: boolean;
  full: boolean;
  write: (fields: Partial<SessionActionBody>, control: "permission" | "plan") => Promise<boolean>;
}) {
  const permission = sessionPermissionDescriptor(agent ?? undefined)?.settings;
  const available = settings?.available ? settings : undefined;
  const field = provider?.permissionField;
  const observation = sessionPermissionObservation(provider);
  const isTerminal = observation?.isTerminal(live, sessionId) === true;
  const terminalPermission = observation?.terminal(
    live,
    sessionId,
    selection?.permissionMode,
    locale,
  );
  const permissionField =
    field === "permissionMode"
      ? available?.writable.permissionMode
      : field === "policyId"
        ? available?.writable.policy
        : undefined;
  const canChoosePermission =
    !permissionLocked && !isTerminal && permissionField?.available === true;
  const policyId =
    selection?.policyId ??
    (settings?.sessionId === sessionId ? settings.current.policyId : undefined);
  type PermissionItem = {
    id: string;
    name: string;
    risky?: boolean;
    selected: boolean;
    disabled: boolean;
    fields?: Partial<SessionActionBody>;
  };
  const permissionItems: PermissionItem[] =
    field === "permissionMode"
      ? (() => {
          const reportedModes = available?.options.permissionModes;
          const knownModes = permission?.modeIds ?? [];
          if (isTerminal) {
            const modeIds: string[] = reportedModes?.length
              ? knownModes.filter((id) => reportedModes.some((item) => item.id === id))
              : [...knownModes];
            if (terminalPermission?.mode && !modeIds.includes(terminalPermission.mode))
              modeIds.push(terminalPermission.mode);
            return modeIds.map((permissionMode) => {
              const label = permission?.label(permissionMode, locale);
              const name =
                label?.name ??
                observation?.label(permissionMode, locale) ??
                (permissionMode === "plan" ? planModeCopy(locale).title : permissionMode);
              return {
                id: permissionMode,
                name,
                risky: permission?.risky(permissionMode),
                selected: terminalPermission?.mode === permissionMode,
                disabled: true,
              };
            });
          }
          if (permission?.useNativeCatalog)
            return (reportedModes ?? []).map((item) => ({
              id: item.id,
              name: item.name,
              risky: item.risky ?? permission.risky(item.id),
              selected: selection?.permissionMode === item.id,
              disabled:
                !canChoosePermission ||
                item.available === false ||
                (!full && (item.fullAccessOnly || permission.risky(item.id))),
              fields: { permissionMode: item.id },
            }));
          return knownModes
            .filter((id) => !!reportedModes?.some((item) => item.id === id))
            .map((permissionMode) => {
              const item = reportedModes?.find(({ id }) => id === permissionMode);
              const label = permission?.label(permissionMode, locale);
              const name =
                label?.name ??
                observation?.label(permissionMode, locale) ??
                (permissionMode === "plan" ? planModeCopy(locale).title : permissionMode);
              return {
                id: permissionMode,
                name,
                risky: permission?.risky(permissionMode),
                selected: selection?.permissionMode === permissionMode,
                disabled: !canChoosePermission || item?.available === false,
                fields: { permissionMode },
              };
            });
        })()
      : field === "policyId"
        ? (available?.options.policies ?? []).map((item) => {
            const label = permission?.label(item.id, locale);
            return {
              id: item.id,
              name: label?.name ?? item.name,
              risky: permission?.risky(item.id),
              selected: policyId === item.id,
              disabled: !canChoosePermission,
              fields: { policyId: item.id },
            };
          })
        : [];
  const currentPermission = permissionItems.find((item) => item.selected);
  const observedPolicy =
    field === "policyId" && policyId ? permission?.label(policyId, locale) : undefined;
  const livePermission = live?.sessionId === sessionId ? live.permission : undefined;
  const observedPermission = observation?.label(
    selection?.permissionMode ?? livePermission?.mode ?? undefined,
    locale,
  );
  const permissionMode =
    selection?.permissionMode ?? (livePermission?.previous ? undefined : livePermission?.mode);
  const knownMode =
    field === "permissionMode" && permissionMode
      ? permission?.label(permissionMode, locale)
      : undefined;

  const collaboration = sessionCollaborationMode(settings, selection);
  const clearSavedMode =
    provider?.create.planMode === "mode" &&
    !collaboration &&
    available?.writable.mode?.available === true &&
    !!available.selected?.mode;
  const canClearSavedMode = clearSavedMode && !locked;
  const planOn =
    (collaboration?.field
      ? selection?.[collaboration.field]
      : (selection?.mode ?? selection?.permissionMode)) === "plan";
  const planAvailable = full && !locked && collaboration?.writable === true;
  const toggledMode = planOn ? "default" : "plan";
  const canExitPlan =
    canClearSavedMode || (planAvailable && collaboration?.modes.includes("default") === true);
  const canTogglePlan = planAvailable && collaboration?.modes.includes(toggledMode) === true;

  function changePermission(id: string) {
    const item = permissionItems.find((item) => item.id === id);
    if (item && !item.disabled && !item.selected && item.fields)
      void write(item.fields, "permission");
  }

  function setPlan(mode: "default" | "plan") {
    if (planAvailable && collaboration?.modes.includes(mode) && planOn !== (mode === "plan"))
      void write(collaboration.change(mode), "plan");
  }

  function clearPlan() {
    if (canClearSavedMode) void write({ mode: null }, "plan");
  }

  return {
    permissionItems,
    permissionField,
    permissionReadOnlyWithoutMenu: permissionField?.available === false && !permissionItems.length,
    permissionTerminalObserved: isTerminal && permissionItems.length > 0,
    permissionLabel:
      terminalPermission?.name ??
      currentPermission?.name ??
      observedPermission ??
      knownMode?.name ??
      observedPolicy?.name,
    permissionRisky:
      terminalPermission?.risky ??
      currentPermission?.risky ??
      (permissionMode ? permission?.risky(permissionMode) : undefined),
    changePermission,
    collaboration,
    planOn,
    planAvailable,
    canTogglePlan,
    canExitPlan,
    clearSavedMode,
    canClearSavedMode,
    setPlan,
    clearPlan,
    togglePlan: () => setPlan(toggledMode),
    exitPlan: () => (canClearSavedMode ? clearPlan() : setPlan("default")),
  };
}

export function composerModelEvidence({
  desktop,
  nativeAppSettings,
  preparesSettings,
  displayedSettings,
  scopedSettings,
  liveSettings,
  pendingSettings,
  pendingModelSettings,
  settingsOnlyBlocked,
  settingsNotice,
  settingsUnknown,
  notice,
  live,
  capabilities,
  access,
  selected,
  settings,
  history,
  olderObservedModel,
  hasObservedDefaults,
  hasObservedModel,
}: {
  desktop: boolean;
  nativeAppSettings: boolean;
  preparesSettings: boolean;
  displayedSettings?: SessionSettingValues;
  scopedSettings?: SessionSettings;
  liveSettings?: SessionSettings;
  pendingSettings?: PendingComposerSettings;
  pendingModelSettings: boolean;
  settingsOnlyBlocked?: boolean;
  settingsNotice?: { target?: string };
  settingsUnknown: boolean;
  notice?: string;
  live?: Live;
  capabilities?: SessionCapabilities;
  access?: Access;
  selected: string;
  settings?: SessionSettings;
  history?: { defaults?: SessionSettingValues };
  olderObservedModel?: SessionSettingValues;
  hasObservedDefaults: boolean;
  hasObservedModel: boolean;
}) {
  const liveSelection =
    liveSettings && composerSettingsSelection(liveSettings, !desktop && preparesSettings);
  const liveReport =
    liveSelection?.modelId || liveSelection?.effort ? liveSelection : liveSettings?.current;
  const pendingModelChange =
    pendingSettings?.model !== undefined ||
    pendingSettings?.effort !== undefined ||
    pendingSettings?.serviceTierId !== undefined ||
    pendingSettings?.restoreDefaults === true;
  const permissionsOnlyPending =
    !pendingModelChange &&
    (pendingSettings?.mode !== undefined ||
      pendingSettings?.policyId !== undefined ||
      pendingSettings?.permissionMode !== undefined ||
      (settingsOnlyBlocked === true && settingsNotice?.target === "permissions"));
  const modelApplicationPending =
    scopedSettings?.applicationStatus === "pending" &&
    !permissionsOnlyPending &&
    (!nativeAppSettings || !hasObservedModel);
  const webReportedSettings =
    (nativeAppSettings || !scopedSettings) &&
    !modelApplicationPending &&
    (liveReport?.modelId || liveReport?.effort)
      ? liveReport
      : displayedSettings?.modelId || displayedSettings?.effort || !nativeAppSettings
        ? displayedSettings
        : scopedSettings?.current;
  const modelReport = desktop
    ? !settingsUnknown && settings?.applicationStatus !== "pending" && !pendingModelSettings
      ? liveReport
      : undefined
    : webReportedSettings;
  const canReadHistoricalModel =
    preparesSettings &&
    !settingsUnknown &&
    notice !== "uncertain" &&
    live?.status !== "outcome-unknown" &&
    live?.reason !== "control-outcome-unconfirmed" &&
    capabilities?.reason !== "control-outcome-unconfirmed";
  const claudeHistoricalModel = canReadHistoricalModel
    ? scopedSettings?.historicalSettings
    : undefined;
  const webObservedCatalog =
    nativeAppSettings &&
    access?.device?.advancedControl === true &&
    !modelApplicationPending &&
    !pendingModelChange &&
    (!live || live.sessionId === selected)
      ? scopedSettings
      : undefined;
  const defaults = canReadHistoricalModel
    ? live?.executionLocation === "agentkib"
      ? undefined
      : scopedSettings?.defaults
    : desktop
      ? nativeAppSettings && hasObservedDefaults
        ? history?.defaults
        : undefined
      : webObservedCatalog?.defaults;
  const webHistorical = webObservedCatalog?.historicalSettings;
  // An observed older model is display-only and cannot prefill current settings.
  const observedModel: SessionSettingValues | undefined = desktop
    ? [
        modelReport,
        displayedSettings,
        settings?.current,
        claudeHistoricalModel,
        olderObservedModel,
      ].find((value) => value?.modelId)
    : modelReport?.modelId || (!preparesSettings && modelReport?.effort)
      ? modelReport
      : claudeHistoricalModel?.modelId
        ? claudeHistoricalModel
        : webHistorical?.modelId
          ? webHistorical
          : undefined;
  const historicalModel = desktop
    ? claudeHistoricalModel?.modelId
      ? claudeHistoricalModel
      : olderObservedModel
    : modelReport?.modelId
      ? undefined
      : observedModel;
  return { modelReport, permissionsOnlyPending, observedModel, historicalModel, defaults };
}

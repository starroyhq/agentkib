import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { ControlValidationError } from "./error";

export type SettingsModel = {
  id?: string;
  resolvedModel?: string;
  efforts?: string[];
  serviceTiers?: (string | { id?: string })[];
  serviceTierIds?: string[];
};

export type SettingsPolicy = {
  matchModel?: (typed: string, models: readonly SettingsModel[]) => string;
  resolvedModel?: boolean;
  clearEffort?: boolean;
  clearMode?: boolean;
  clearServiceTier?: boolean;
  requireWriteScope?: boolean;
  useRevisionFloor?: boolean;
  permissionModes?: readonly string[] | "native";
  fullAccessPermissionModes?: readonly string[];
  permissionRequiresFullAccess?(id: string): boolean;
};

type SettingsValues = { model?: string };
type SettingsState = {
  executionMode?: string;
  settings?: {
    current?: SettingsValues;
    selected?: SettingsValues;
    writable?: Record<string, unknown>;
    defaults?: Record<string, unknown>;
  };
  current?: SettingsValues;
  selected?: SettingsValues;
  writable?: Record<string, unknown>;
  defaults?: Record<string, unknown>;
  models?: SettingsModel[];
  permissionModes?: { id?: string }[];
  collaborationModes?: { id?: string }[];
  policies?: { id?: string }[];
  revision?: number;
  settingsRevisionFloor?: number;
  writeScope?: string;
};

function available(value: unknown): boolean {
  return value && typeof value === "object"
    ? (value as { available?: unknown }).available === true
    : value === true;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() && value.length <= 128 ? value : undefined;
}

function settingField(value: unknown, nullable = false): string | null | undefined {
  if (value === undefined || (value === null && nullable)) return value;
  const text = optionalString(value);
  if (!text || [...text].some((character) => character.charCodeAt(0) <= 0x1f))
    throw new ControlValidationError(400, REMOTE_ERROR_CODES.invalidInput);
  return text;
}

/** Match the restore button's existing availability, which uses the returned settings mode. */
function canRestoreDefaults(state: SettingsState, writable: Record<string, unknown> | undefined) {
  if (["claude-managed", "claude-follower", "devin-print"].includes(state.executionMode ?? ""))
    return available(writable?.restoreDefaults);
  const defaults = state.defaults ?? state.settings?.defaults;
  return available(writable?.model) && !!optionalString(defaults?.model ?? defaults?.modelId);
}

export function settingsRevisionMatches(
  expected: unknown,
  current: unknown,
  floor: unknown,
): boolean {
  if (typeof expected !== "number" || !Number.isSafeInteger(expected) || expected < 0) return false;
  // Compatibility: Settings without a watermark require an exact revision.
  if (floor === undefined) return expected === current;
  return (
    typeof floor === "number" &&
    Number.isSafeInteger(floor) &&
    floor >= 0 &&
    typeof current === "number" &&
    Number.isSafeInteger(current) &&
    floor <= expected &&
    expected <= current
  );
}

/** Project the settings fields that the current provider and its live catalog accept. */
export function validateProviderSettings(
  body: Record<string, unknown>,
  value: unknown,
  policy: SettingsPolicy,
  requireFullAccess: () => void,
): Record<string, unknown> {
  const state = value as SettingsState;
  if (
    !settingsRevisionMatches(
      body.expectedRevision,
      state.revision,
      policy.useRevisionFloor ? state.settingsRevisionFloor : undefined,
    )
  )
    throw new ControlValidationError(409, REMOTE_ERROR_CODES.staleState);

  const params: Record<string, unknown> = {};
  if (policy.requireWriteScope) {
    const scope = optionalString(body.expectedSettingsScope);
    if (!scope || scope !== state.writeScope)
      throw new ControlValidationError(409, REMOTE_ERROR_CODES.staleState);
    params.expectedSettingsScope = scope;
  }
  const currentModel =
    state.selected?.model ??
    state.settings?.selected?.model ??
    state.current?.model ??
    state.settings?.current?.model;
  const writable = state.writable ?? state.settings?.writable;
  const ensureWritable = (key: string) => {
    if (!available(writable?.[key]))
      throw new ControlValidationError(409, REMOTE_ERROR_CODES.settingUnavailable);
  };
  const matchModel = (name: string) => policy.matchModel?.(name, state.models ?? []) ?? name;
  const typedModel = settingField(body.model);
  const model = typedModel ? matchModel(typedModel) : typedModel;
  const effort = settingField(body.effort, policy.clearEffort);
  const mode = settingField(body.mode, policy.clearMode);
  const serviceTier = settingField(body.serviceTierId, policy.clearServiceTier);
  const policyId = settingField(body.policyId);
  if (body.restoreDefaults !== undefined && body.restoreDefaults !== true)
    throw new ControlValidationError(400, REMOTE_ERROR_CODES.invalidRestoreDefaults);
  if (model) {
    ensureWritable("model");
    if (!state.models?.some((item) => item.id === model))
      throw new ControlValidationError(400, REMOTE_ERROR_CODES.unsupportedModel);
    params.model = model;
  }
  const effectiveModel =
    model ?? (typeof currentModel === "string" ? matchModel(currentModel) : undefined);
  const selectedModel =
    state.models?.find((item) => item.id === effectiveModel) ??
    (policy.resolvedModel && effectiveModel
      ? state.models?.find((item) => item.resolvedModel === effectiveModel)
      : undefined);
  if (effort !== undefined) {
    const effortField = writable?.effort;
    if (
      effortField &&
      typeof effortField === "object" &&
      (effortField as { reason?: unknown }).reason === REMOTE_ERROR_CODES.nativeModelUnconfirmed
    ) {
      if (!model) throw new ControlValidationError(409, REMOTE_ERROR_CODES.nativeModelUnconfirmed);
    } else {
      ensureWritable("effort");
    }
    if (effort !== null && !selectedModel?.efforts?.includes(effort))
      throw new ControlValidationError(400, REMOTE_ERROR_CODES.unsupportedEffort);
    params.effort = effort;
  }
  if (body.permissionMode !== undefined) {
    if (!policy.permissionModes)
      throw new ControlValidationError(400, REMOTE_ERROR_CODES.unsupportedPermissionMode);
    ensureWritable("permissionMode");
    const permissionMode = typeof body.permissionMode === "string" ? body.permissionMode : "";
    const offered =
      policy.permissionModes === "native"
        ? state.permissionModes?.some((mode) => mode.id === permissionMode)
        : policy.permissionModes.includes(permissionMode);
    if (!offered)
      throw new ControlValidationError(400, REMOTE_ERROR_CODES.unsupportedPermissionMode);
    if (
      policy.permissionRequiresFullAccess?.(permissionMode) ||
      policy.fullAccessPermissionModes?.includes(permissionMode)
    )
      requireFullAccess();
    params.permissionMode = body.permissionMode;
  }
  if (mode !== undefined) {
    ensureWritable("mode");
    if (
      mode !== null &&
      (!["default", "plan"].includes(mode) ||
        !state.collaborationModes?.some((item) => item.id === mode))
    )
      throw new ControlValidationError(400, REMOTE_ERROR_CODES.unsupportedMode);
    params.mode = mode;
  }
  if (serviceTier !== undefined) {
    ensureWritable("serviceTier");
    if (
      serviceTier !== null &&
      ![
        ...(selectedModel?.serviceTiers ?? []).flatMap((entry) =>
          typeof entry === "string" ? [entry] : entry.id ? [entry.id] : [],
        ),
        ...(selectedModel?.serviceTierIds ?? []),
      ].includes(serviceTier)
    )
      throw new ControlValidationError(400, REMOTE_ERROR_CODES.unsupportedServiceTier);
    params.serviceTier = serviceTier;
  }
  if (policyId) {
    ensureWritable("policy");
    if (!state.policies?.some((item) => item.id === policyId))
      throw new ControlValidationError(400, REMOTE_ERROR_CODES.unsupportedPolicy);
    params.policyId = policyId;
  }
  if (body.restoreDefaults === true) {
    if (!canRestoreDefaults(state, writable))
      throw new ControlValidationError(409, REMOTE_ERROR_CODES.defaultsUnavailable);
    params.resetDefaults = true;
  }
  if (
    !model &&
    effort === undefined &&
    mode === undefined &&
    serviceTier === undefined &&
    !policyId &&
    body.permissionMode === undefined &&
    body.restoreDefaults !== true
  )
    throw new ControlValidationError(400, REMOTE_ERROR_CODES.emptySettings);
  return params;
}

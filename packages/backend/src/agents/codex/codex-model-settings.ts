import type { z } from "zod";
import type { managedControlSchema } from "../../sessions/control-admission";
import { managedPolicyCatalog } from "./managed-policy";
import type { ManagedModelOption } from "./codex-managed-models";
import type { ManagedRecord } from "./managed-records";

type SettingsControl = z.infer<typeof managedControlSchema>;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type CollaborationModeOption = { id: "plan" | "default"; name: string };

/**
 * The native Plan and Default presets (`collaborationMode/list`), or none unless both are listed:
 * a turn in either mode must be able to return to the other.
 */
export function verifiedCollaborationModes(value: unknown): CollaborationModeOption[] {
  const rows = isObject(value) && Array.isArray(value.data) ? value.data : [];
  const modes: CollaborationModeOption[] = [];
  for (const row of rows) {
    if (!isObject(row) || (row.mode !== "plan" && row.mode !== "default")) continue;
    if (modes.some((mode) => mode.id === row.mode)) continue;
    if (typeof row.name !== "string" || !row.name || Buffer.byteLength(row.name, "utf8") > 256)
      continue;
    modes.push({ id: row.mode, name: row.name });
  }
  return modes.length === 2 ? modes : [];
}

export function codexSettingsMutation(
  request: SettingsControl,
  record: ManagedRecord,
  models: ManagedModelOption[],
) {
  const model = request.resetDefaults ? record.default_model : (request.model ?? record.model);
  const selected = model
    ? models.find((item) => item.id === model)
    : models.find((item) => item.isDefault);
  if (!selected) throw new Error("unsupported-model");
  const effort = request.resetDefaults
    ? record.default_effort
    : request.effort === undefined
      ? record.effort
      : request.effort;
  const serviceTier = request.resetDefaults
    ? record.default_service_tier
    : request.serviceTier === undefined
      ? record.service_tier
      : request.serviceTier;
  if (request.policyId && !managedPolicyCatalog().some((policy) => policy.id === request.policyId))
    throw new Error("unsupported-policy");
  const selection = {
    model: selected.id,
    effort,
    service_tier: serviceTier,
    policy_id: request.policyId ?? record.policy_id,
    ...(request.policyId !== undefined ? { policy_override: true } : {}),
    mode: request.mode === undefined ? (record.mode ?? null) : request.mode,
  };
  validateManagedModelSelection(selection, models);
  return selection;
}

export function validateManagedModelSelection(
  record: Pick<ManagedRecord, "model" | "effort" | "service_tier">,
  models: ManagedModelOption[],
): void {
  const selected = record.model
    ? models.find((model) => model.id === record.model)
    : models.find((model) => model.isDefault);
  if (record.model && !selected) throw new Error("unsupported-model");
  if (selected?.availability?.available === false) throw new Error(selected.availability.reason);
  if (record.effort && !record.model) throw new Error("effort-requires-model");
  if (record.effort && !selected?.efforts.includes(record.effort))
    throw new Error("unsupported-effort");
  if (record.service_tier && !selected?.serviceTiers.includes(record.service_tier))
    throw new Error("unsupported-service-tier");
}

export function changesCodexModel(request: SettingsControl): boolean {
  return (
    request.model !== undefined ||
    request.effort !== undefined ||
    request.serviceTier !== undefined ||
    request.resetDefaults === true
  );
}

export function codexPolicyOnly(request: SettingsControl): SettingsControl["policyId"] {
  return request.operation === "settings" &&
    request.mode === undefined &&
    !changesCodexModel(request)
    ? request.policyId
    : undefined;
}

export function hasStagedCodexModelSettings(record: ManagedRecord): boolean {
  return record.snapshot?.settingsStaged === true && record.snapshot.policyOnlyStaged !== true;
}

/** Native mode settings, when present, must describe the same model and effort as the reply. */
export function verifiedCodexAttachedMode(mode: unknown, model: string, effort: string | null) {
  if (mode == null) return null;
  if (!isObject(mode) || (mode.mode !== "default" && mode.mode !== "plan"))
    throw new Error("model-unverified");
  const settings = mode.settings;
  if (
    settings !== undefined &&
    (!isObject(settings) ||
      (Object.hasOwn(settings, "model") && settings.model !== model) ||
      (Object.hasOwn(settings, "reasoning_effort") && settings.reasoning_effort !== effort) ||
      (Object.hasOwn(settings, "reasoningEffort") && settings.reasoningEffort !== effort))
  )
    throw new Error("model-unverified");
  return mode;
}

import type { z } from "zod";
import type { managedControlSchema } from "../../sessions/control-admission";
import { managedPolicyCatalog } from "./managed-policy";
import type { ManagedModelOption } from "./codex-managed-models";
import type { ManagedRecord } from "./managed-records";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { CodexAppServerSession } from "./codex-app-server";
import { boundedText, normalizeManagedTier } from "./native-control-input";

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

export async function requireCodexTurnMode(
  session: CodexAppServerSession,
  mode: string,
  continuation: boolean,
) {
  const response = await session.request("collaborationMode/list", {}).catch((error: unknown) => {
    if (!continuation) throw error;
  });
  if (!verifiedCollaborationModes(response).some(({ id }) => id === mode))
    throw new Error(
      continuation
        ? REMOTE_ERROR_CODES.nativeCollaborationModesUnavailable
        : "unsupported-collaboration-mode",
    );
}

export function codexSettingsMutation(
  request: SettingsControl,
  record: ManagedRecord,
  catalog: { models: ManagedModelOption[]; complete: boolean; denied(model: string): boolean },
) {
  const { models, complete, denied } = catalog;
  const model = request.resetDefaults ? record.default_model : (request.model ?? record.model);
  if (model && denied(model)) throw new Error(REMOTE_ERROR_CODES.accountRestricted);
  const selected = model
    ? models.find((item) => item.id === model)
    : models.find((item) => item.isDefault);
  if (!selected)
    throw new Error(model && !complete ? REMOTE_ERROR_CODES.modelUnverified : "unsupported-model");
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

export function codexModelDefaultsProjection(models: ManagedModelOption[]) {
  const defaults = models.find((model) => model.isDefault);
  return {
    model: defaults?.id ?? null,
    effort: defaults?.defaultEffort ?? null,
    serviceTier: defaults?.defaultServiceTier ?? null,
  };
}

export function precheckedCodexDefaults(models: ManagedModelOption[]) {
  return codexModelDefaultsProjection(
    models.filter(
      (model) =>
        model.availability?.available === true && model.availability.verification === "prechecked",
    ),
  );
}

export function codexModelDefaults(models: ManagedModelOption[]) {
  const { model, effort, serviceTier } = codexModelDefaultsProjection(models);
  return { default_model: model, default_effort: effort, default_service_tier: serviceTier };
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

export function nativeModelSettings(value: unknown) {
  if (!isObject(value)) throw new Error(REMOTE_ERROR_CODES.modelUnverified);
  const model = boundedText(value.model, 256);
  const effort = value.effort == null ? null : boundedText(value.effort, 64);
  if (
    !model ||
    (Object.hasOwn(value, "effort") && value.effort !== null && !effort) ||
    (value.serviceTier != null && !boundedText(value.serviceTier, 64))
  )
    throw new Error(REMOTE_ERROR_CODES.modelUnverified);
  const mode = verifiedCodexAttachedMode(value.collaborationMode, model, effort);
  return {
    model,
    effort,
    mode: boundedText(mode?.mode, 64),
    service_tier: normalizeManagedTier(value.serviceTier),
  };
}

type NativeModelTarget = {
  model?: string | null;
  effort?: string | null;
  mode?: string | null;
  service_tier?: string | null;
};

function nativeModelKey(settings: NativeModelTarget) {
  return JSON.stringify([
    settings.model,
    settings.effort ?? null,
    settings.mode ?? "default",
    settings.service_tier ?? null,
  ]);
}

function settingsModel(value: Record<string, unknown>) {
  const model = boundedText(value.model, 256);
  const mode = value.collaborationMode;
  if (!model || (mode != null && !isObject(mode))) return;
  const nested = mode?.settings;
  if (
    nested !== undefined &&
    (!isObject(nested) || (Object.hasOwn(nested, "model") && nested.model !== model))
  )
    return;
  return model;
}

/** Observe changes synchronously, before the event bridge's asynchronous state update. */
export class CodexNativeModelSettings {
  #lastObserved?: string | null;
  #pendingMalformed = false;
  #revision = 0;
  #known: Record<string, unknown> = {};
  #modelEvidence: Record<string, unknown> = {};
  #reportedModel?: string;
  #modelRevision = 0;

  #recordModelEvidence(reported: unknown, complete: boolean) {
    this.#modelEvidence = isObject(reported)
      ? complete
        ? { model: reported.model, collaborationMode: reported.collaborationMode }
        : {
            model: Object.hasOwn(reported, "model") ? reported.model : this.#modelEvidence.model,
            collaborationMode: Object.hasOwn(reported, "collaborationMode")
              ? reported.collaborationMode
              : this.#modelEvidence.collaborationMode,
          }
      : {};
    const model = settingsModel(this.#modelEvidence);
    if (model !== this.#reportedModel) this.#modelRevision++;
    this.#reportedModel = model;
  }

  notification(threadId: string | null, event: unknown) {
    if (
      !threadId ||
      !isObject(event) ||
      event.method !== "thread/settings/updated" ||
      !isObject(event.params) ||
      event.params.threadId !== threadId
    )
      return;
    const reported = event.params.threadSettings;
    const complete =
      isObject(reported) && Object.hasOwn(reported, "model") && Object.hasOwn(reported, "effort");
    this.#recordModelEvidence(reported, complete);
    try {
      if (!isObject(reported)) throw new Error(REMOTE_ERROR_CODES.modelUnverified);
      const next = complete ? reported : { ...this.#known, ...reported };
      const observed = nativeModelKey(nativeModelSettings(next));
      // A partial notification can incrementally change intact settings, but cannot confirm
      // a model after the complete combination became contradictory.
      if (this.#lastObserved === null && !complete) return;
      if (this.#lastObserved !== observed) this.#revision++;
      this.#lastObserved = observed;
      this.#known = next;
    } catch {
      this.#revision++;
      this.#lastObserved = null;
      this.#pendingMalformed = true;
    }
  }

  current() {
    const settings = nativeModelSettings(this.#known);
    const key = nativeModelKey(settings);
    if (this.#lastObserved !== key) throw new Error(REMOTE_ERROR_CODES.modelUnverified);
    const revision = this.#revision;
    return {
      settings,
      nativeSettings: this.#known,
      recheck: () => {
        if (revision !== this.#revision) throw new Error(REMOTE_ERROR_CODES.modelUnverified);
      },
    };
  }

  observeModel(model: string | null | undefined) {
    const revision = this.#modelRevision;
    const previous = this.#reportedModel;
    // Account denials target the model. Changes in effort, mode and tier do not
    // break that evidence; a model change or ambiguity before the refusal does.
    return () =>
      !!model &&
      !!previous &&
      (this.#modelRevision === revision ||
        (previous !== model &&
          this.#reportedModel === model &&
          this.#modelRevision === revision + 1));
  }

  observeExecution(target: NativeModelTarget) {
    const revision = this.#revision;
    const previous = this.#lastObserved;
    const expected = nativeModelKey(target);
    // An explicit turn may apply the selected settings once. A conflicting change,
    // including a later return to the same values, cannot certify that turn's target.
    return () =>
      (previous != null && this.#revision === revision) ||
      (previous !== expected && this.#lastObserved === expected && this.#revision === revision + 1);
  }

  assertAttachment(value: unknown) {
    if (this.#pendingMalformed) throw new Error(REMOTE_ERROR_CODES.modelUnverified);
    const attachment = nativeModelKey(nativeModelSettings(value));
    if (this.#lastObserved !== undefined && this.#lastObserved !== attachment)
      throw new Error(REMOTE_ERROR_CODES.modelUnverified);
    if (isObject(value)) this.#known = value;
    this.#recordModelEvidence(value, true);
    this.#lastObserved = attachment;
  }
}

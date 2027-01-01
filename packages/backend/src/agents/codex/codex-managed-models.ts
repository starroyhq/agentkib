const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

import type { ModelAvailability } from "@agentkib/runtime-protocol";
import { precheckedCodexDefaults, type CollaborationModeOption } from "./codex-model-settings";
import { managedPolicyCatalog } from "./managed-policy";

export type ManagedModelOption = {
  id: string;
  name?: string;
  isDefault: boolean;
  defaultEffort: string | null;
  defaultServiceTier: string | null;
  efforts: string[];
  serviceTiers: string[];
  serviceTierOptions?: { id: string; name?: string; description?: string }[];
  availability?: ModelAvailability;
};

export type CodexSettingsCatalog = {
  models: ManagedModelOption[];
  complete: boolean;
  ambiguous?: string[];
  collaborationModes: CollaborationModeOption[];
};

export function projectWorkerModelCatalog(models?: ManagedModelOption[]) {
  if (!models) return { available: false };
  const writable = models.some((model) => model.availability?.available !== false);
  return {
    available: true,
    models,
    writable: { model: writable, effort: writable, serviceTier: writable },
  };
}

export function projectManagedModels(value: unknown): ManagedModelOption[] {
  const rows = isObject(value) && Array.isArray(value.data) ? value.data : null;
  if (!rows) throw new Error("invalid-model-catalog");
  return rows
    .filter((model) => isObject(model) && model.hidden !== true)
    .slice(0, 100)
    .map((model) => {
      const row = model as Record<string, unknown>;
      const tiers = Array.isArray(row.serviceTiers)
        ? row.serviceTiers.slice(0, 16).flatMap((tier: unknown) => {
            if (!isObject(tier) || typeof tier.id !== "string" || !tier.id) return [];
            return [
              {
                id: tier.id,
                ...(typeof tier.name === "string" ? { name: tier.name } : {}),
                ...(typeof tier.description === "string" ? { description: tier.description } : {}),
              },
            ];
          })
        : [];
      return {
        name: typeof row.displayName === "string" ? row.displayName : undefined,
        id: typeof row.model === "string" ? row.model : "",
        isDefault: row.isDefault === true,
        defaultEffort:
          typeof row.defaultReasoningEffort === "string" ? row.defaultReasoningEffort : null,
        defaultServiceTier:
          typeof row.defaultServiceTier === "string" ? row.defaultServiceTier : null,
        efforts: Array.isArray(row.supportedReasoningEfforts)
          ? row.supportedReasoningEfforts
              .filter(isObject)
              .map((effort: Record<string, unknown>) => effort.reasoningEffort)
              .filter((effort: unknown): effort is string => typeof effort === "string")
          : [],
        serviceTiers: tiers.map(({ id }) => id),
        serviceTierOptions: tiers,
      };
    })
    .filter((model) => model.id.length > 0);
}

export function projectCodexProviderOptions(models: ManagedModelOption[], nativePlan: boolean) {
  const serviceTiers = new Map(
    models.flatMap((model) =>
      (model.serviceTierOptions ?? []).map((tier) => [tier.id, tier] as const),
    ),
  );
  return {
    available: true,
    executionMode: "codex-managed",
    models: models.map(({ serviceTiers: serviceTierIds, serviceTierOptions, ...model }) => ({
      ...model,
      serviceTierIds,
      serviceTiers: serviceTierOptions,
    })),
    serviceTiers: [...serviceTiers.values()],
    defaults: precheckedCodexDefaults(models),
    policies: managedPolicyCatalog(),
    nativePlan,
    // The goal methods are required by the minimum supported Codex writer protocol.
    nativeGoals: true,
  };
}

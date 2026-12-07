import type { DshBridgeCommand } from "@agentkib/runtime-protocol";
import { z } from "zod";

const modelPartSchema = z.string().min(1).max(128);
export const selectionSchema = z
  .object({
    provider: modelPartSchema,
    model: modelPartSchema,
    reasoningEffort: modelPartSchema.nullable(),
  })
  .strip();
export const createSelectionSchema = selectionSchema.extend({
  reasoningEffort: z.string().min(1).max(32).optional(),
});
export const modelsSchema = z
  .object({
    models: z
      .array(
        z
          .object({
            provider: modelPartSchema,
            providerName: z.string().max(128),
            model: modelPartSchema,
            name: z.string().max(256),
            efforts: z
              .array(z.object({ id: modelPartSchema, name: z.string().max(128) }).strip())
              .max(16),
            defaultEffort: modelPartSchema.nullable(),
          })
          .strip(),
      )
      .max(64),
    default: selectionSchema.nullable(),
    selected: selectionSchema.nullable(),
  })
  .strip();
export type DshModels = z.infer<typeof modelsSchema>;
export type DshModelSelection = NonNullable<DshModels["selected"]>;
export type DshCreateSelection = NonNullable<
  Extract<DshBridgeCommand, { type: "create" }>["modelSelection"]
>;
/**
 * One DSH model as a single picker ID. Both parts are URI-encoded, so a "/" inside a provider or
 * model name cannot be mistaken for the separator.
 */
export const modelId = (provider: string, model: string) =>
  `${encodeURIComponent(provider)}/${encodeURIComponent(model)}`;
export function parseModelId(value: unknown): { provider: string; model: string } | null {
  if (typeof value !== "string") return null;
  const index = value.indexOf("/");
  if (index <= 0 || index === value.length - 1) return null;
  try {
    return {
      provider: decodeURIComponent(value.slice(0, index)),
      model: decodeURIComponent(value.slice(index + 1)),
    };
  } catch {
    return null;
  }
}
export function modelChoices(catalog: DshModels, forCreate = false) {
  const names = new Map<string, number>();
  for (const model of catalog.models) names.set(model.name, (names.get(model.name) ?? 0) + 1);
  return catalog.models.flatMap((model) => {
    const id = modelId(model.provider, model.model);
    if (forCreate && id.length > 128) return [];
    const efforts = model.efforts
      .map((effort) => effort.id)
      .filter((effort) => !forCreate || effort.length <= 32);
    return [
      {
        id,
        name:
          (names.get(model.name) ?? 0) > 1 ? `${model.name} · ${model.providerName}` : model.name,
        group: model.providerName,
        efforts,
        ...(model.defaultEffort && (!forCreate || efforts.includes(model.defaultEffort))
          ? { defaultEffort: model.defaultEffort }
          : {}),
      },
    ];
  });
}
export function matchesSelection(
  recorded: DshModels["selected"],
  expected: DshCreateSelection | DshModelSelection,
) {
  return (
    recorded?.provider === expected.provider &&
    recorded.model === expected.model &&
    recorded.reasoningEffort === (expected.reasoningEffort ?? null)
  );
}

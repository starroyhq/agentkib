import { describe, expect, it } from "vitest";
import { devinConfigOptions } from "../../../packages/backend/src/agents/devin/devin-config-evidence";
import { parseDevinModelCatalog } from "../../../packages/backend/src/agents/devin/devin-model-catalog";
import {
  devinModelAdjustment,
  devinModelAvailability,
  devinModelEntry,
} from "../../../packages/backend/src/agents/devin/devin-model-selection";

describe("Devin ACP configuration evidence", () => {
  it("distinguishes missing, empty and unreadable declarations", () => {
    expect(devinConfigOptions({})).toBeUndefined();
    expect(devinConfigOptions({ configOptions: [] })).toEqual({ completeness: "empty" });
    expect(devinConfigOptions({ configOptions: null })).toEqual({ completeness: "invalid" });
    expect(devinConfigOptions({ configOptions: { model: "example-model" } })).toEqual({
      completeness: "invalid",
    });
  });

  it("retains each control's current value, preferred value and choices in groups", () => {
    const config = devinConfigOptions({
      configOptions: [
        {
          id: "model",
          currentValue: "example-1",
          defaultValue: "example-2",
          options: [
            { value: "example-1", name: "Synthetic private label" },
            { group: "fixture", options: [{ value: "example-2" }] },
          ],
        },
        {
          id: "thought_level",
          currentValue: "medium",
          defaultValue: "high",
          options: [{ value: "medium" }, { value: "high" }],
        },
        { id: "speed", currentValue: "standard", options: [{ value: "standard" }] },
        { id: "other-future-control", options: [{ value: "ignored" }] },
      ],
    });

    expect(config).toEqual({
      completeness: "complete",
      model: {
        current: "example-1",
        preferred: "example-2",
        choices: new Set(["example-1", "example-2"]),
        completeness: "complete",
      },
      thought_level: {
        current: "medium",
        preferred: "high",
        choices: new Set(["medium", "high"]),
        completeness: "complete",
      },
      speed: {
        current: "standard",
        choices: new Set(["standard"]),
        completeness: "complete",
      },
    });
  });

  it("keeps a current model when its choices are omitted and separates explicitly empty choices", () => {
    expect(
      devinConfigOptions({
        configOptions: [
          { id: "model", currentValue: "example-model" },
          { id: "thought_level", options: [] },
          { id: "speed", currentValue: "standard", options: null },
        ],
      }),
    ).toEqual({
      completeness: "complete",
      model: { current: "example-model", choices: new Set(), completeness: "missing" },
      thought_level: { choices: new Set(), completeness: "empty" },
      speed: { current: "standard", choices: new Set(), completeness: "invalid" },
    });
  });

  it("retains verified choices without presenting a damaged list as exhaustive", () => {
    const config = devinConfigOptions({
      configOptions: [
        {
          id: "model",
          currentValue: "example-model",
          defaultValue: "invalid value",
          options: [
            { value: "example-model" },
            { group: "damaged", options: [{ value: "another-model" }, { value: 5 }] },
            null,
          ],
        },
        { id: "speed", options: [{ value: null }] },
        { id: "mode", options: [{ value: "ask" }] },
        null,
      ],
    });

    expect(config).toEqual({
      completeness: "partial",
      model: {
        current: "example-model",
        choices: new Set(["example-model", "another-model"]),
        completeness: "partial",
      },
      speed: { choices: new Set(), completeness: "invalid" },
      mode: { choices: new Set(["ask"]), completeness: "complete" },
    });
  });

  it("does not merge contradictory copies of the same option", () => {
    const model = (value: string) => ({
      id: "model",
      currentValue: value,
      options: [{ value }],
    });
    const config = devinConfigOptions({
      configOptions: [
        model("example-1"),
        { id: "speed", options: [{ value: "standard" }] },
        model("example-2"),
        model("example-3"),
      ],
    });

    expect(config).toEqual({
      completeness: "partial",
      model: { choices: new Set(), completeness: "invalid" },
      speed: { choices: new Set(["standard"]), completeness: "complete" },
    });
  });

  it("marks bounded choice lists and control envelopes as truncated", () => {
    const config = devinConfigOptions({
      configOptions: [
        {
          id: "model",
          options: Array.from({ length: 2_050 }, (_, index) => ({ value: `model-${index}` })),
        },
        ...Array.from({ length: 64 }, (_, index) => ({ id: `fixture-${index}` })),
        { id: "speed", options: [{ value: "standard" }] },
      ],
    });

    expect(config?.completeness).toBe("truncated");
    expect(config?.model?.completeness).toBe("truncated");
    expect(config?.model?.choices.size).toBe(2_048);
    expect(config?.model?.choices.has("model-2048")).toBe(false);
    expect(config?.speed).toBeUndefined();
  });
});

describe("Devin model selection from ACP evidence", () => {
  const catalog = parseDevinModelCatalog({
    families: [
      {
        slug: "example",
        variants: [{ model_uid: "example-medium" }, { model_uid: "example-high" }],
      },
    ],
  })!;

  it("cannot infer a unique variant from a damaged candidate list", () => {
    const config = devinConfigOptions({
      configOptions: [
        { id: "model", currentValue: "current", options: [{ value: "example-high" }, null] },
      ],
    })!;
    const familySelection = { model: "example", effort: "high" } as const;
    const entry = devinModelEntry(config, catalog, familySelection)!;

    expect(devinModelAdjustment(entry, config, catalog, familySelection)).toEqual({
      refusal: "unsupported-effort",
    });
    expect(devinModelAvailability(catalog, config, { model: "example-high" })).toEqual({
      available: true,
      verification: "on-use",
    });
  });

  it("does not reuse preflight evidence when the model change returns a truncated declaration", () => {
    const initial = devinConfigOptions({
      configOptions: [
        { id: "model", currentValue: "current", options: [{ value: "example-high" }] },
      ],
    })!;
    const settings = { model: "example" };
    const entry = devinModelEntry(initial, catalog, settings)!;
    expect(entry.base).toBe("example-high");

    const truncated = devinConfigOptions({
      configOptions: [
        { id: "model", currentValue: entry.base, options: [{ value: entry.base }] },
        ...Array.from({ length: 64 }, (_, index) => ({ id: `fixture-${index}` })),
      ],
    })!;
    expect(devinModelAdjustment(entry, truncated, catalog, settings)).toEqual({
      refusal: "unsupported-model",
    });
    expect(devinModelAvailability(catalog, truncated, settings)).toEqual({
      available: false,
      reason: "model-unverified",
    });
  });
});

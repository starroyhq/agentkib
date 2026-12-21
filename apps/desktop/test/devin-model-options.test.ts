import { describe, expect, it } from "vitest";
import { devinConfigOptions } from "../../../packages/backend/src/agents/devin/devin-config-evidence";
import { parseDevinModelCatalog } from "../../../packages/backend/src/agents/devin/devin-model-catalog";
import { devinModelOptions } from "../../../packages/backend/src/agents/devin/devin-model-options";
import {
  devinModelAvailability,
  devinModelControls,
} from "../../../packages/backend/src/agents/devin/devin-model-selection";

const current = "fixture-high";

function createCatalog(includeActive = true) {
  const active = {
    slug: "fixture",
    variants: [current, "fixture-medium"].map((model_uid) => ({ model_uid })),
  };
  const other = { slug: "other", variants: [{ model_uid: "other-high" }] };
  return parseDevinModelCatalog({ families: includeActive ? [active, other] : [other] })!;
}

function configuration(modelChoices: string[], tierChoices?: string[]) {
  return devinConfigOptions({
    configOptions: [
      {
        id: "model",
        currentValue: current,
        options: modelChoices.map((value) => ({ value })),
      },
      {
        id: "thought_level",
        currentValue: "high",
        options: ["medium", "high"].map((value) => ({ value })),
      },
      ...(tierChoices
        ? [{ id: "speed", currentValue: "fast", options: tierChoices.map((value) => ({ value })) }]
        : []),
    ],
  })!;
}

describe("Devin model directory selection", () => {
  it("blocks explicit Standard even without an effort override while leaving omitted speed selectable", () => {
    const catalog = createCatalog();
    const config = configuration([current], ["fast"]);
    const rows = devinModelOptions(catalog, devinModelControls(config, catalog), config);
    expect(rows.models.find(({ id }) => id === "fixture")).toMatchObject({
      availability: { available: true, verification: "prechecked" },
      blockedSelections: [null, "medium", "high"].map((effort) => ({
        effort,
        serviceTierId: null,
        reason: "combination-unsupported",
      })),
    });
    expect(devinModelAvailability(catalog, config, { model: "fixture", effort: "medium" })).toEqual(
      {
        available: true,
        verification: "prechecked",
      },
    );
  });

  it("does not block explicit Standard when ACP offers it", () => {
    const catalog = createCatalog();
    const config = configuration([current], ["standard", "fast"]);
    const rows = devinModelOptions(catalog, devinModelControls(config, catalog), config);
    expect(rows.models.find(({ id }) => id === "fixture")).not.toHaveProperty("blockedSelections");
  });

  it("keeps current-only evidence for inheritance without inserting a model choice", () => {
    const catalog = createCatalog(false);
    const config = configuration(["other-high"]);
    const rows = devinModelOptions(catalog, devinModelControls(config, catalog), config);
    expect(rows.models.map(({ id }) => id)).toEqual(["other"]);
    expect(devinModelAvailability(catalog, config, {})).toEqual({
      available: true,
      verification: "prechecked",
    });
  });

  it("keeps the current family selectable when present in the directory and offered by ACP", () => {
    const catalog = createCatalog();
    const config = configuration([current, "other-high"]);
    const rows = devinModelOptions(catalog, devinModelControls(config, catalog), config);
    expect(rows.models.find(({ id }) => id === "fixture")).toMatchObject({
      availability: { available: true, verification: "prechecked" },
    });
  });

  it("keeps an explicitly offered current family when only the CLI directory omits it", () => {
    const catalog = createCatalog(false);
    const config = configuration([current, "other-high"]);
    const rows = devinModelOptions(catalog, devinModelControls(config, catalog), config);
    expect(rows.models.find(({ id }) => id === "fixture")).toMatchObject({
      availability: { available: true, verification: "prechecked" },
    });
  });

  it("preserves the offered exact variant when the family resolves to a current-only model", () => {
    const catalog = createCatalog();
    const config = devinConfigOptions({
      configOptions: [
        { id: "model", currentValue: current, options: [{ value: "fixture-medium" }] },
      ],
    })!;
    const rows = devinModelOptions(catalog, devinModelControls(config, catalog), config);
    expect(rows.models.find(({ id }) => id === "fixture")).toMatchObject({
      availability: { available: false, reason: "model-not-offered" },
    });
    expect(rows.models.find(({ id }) => id === "fixture-medium")).toMatchObject({
      availability: { available: true, verification: "on-use" },
    });
    expect(rows.models.some(({ id }) => id === current)).toBe(false);
    expect(devinModelAvailability(catalog, config, { model: current }, "continue")).toEqual({
      available: true,
      verification: "prechecked",
    });
  });
});

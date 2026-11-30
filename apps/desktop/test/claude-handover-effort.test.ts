import { expect, it } from "vitest";
import type { ClaudeHostState } from "../../../packages/backend/src/agents/claude/claude-host-state";
import {
  assertClaudeEffortSelection,
  projectClaudeCurrentSettings,
  projectClaudeModelOptions,
  projectClaudeWritableEffort,
  verifyClaudeCatalogSelection,
} from "../../../packages/backend/src/agents/claude/claude-host-state-projection";
import type { ClaudeRunnerOptionsSnapshot } from "../../../packages/backend/src/agents/claude/claude-managed-runner";
import {
  projectWorkerSettings,
  workerSettingsInput,
  workerSettingsPatch,
} from "../../../packages/backend/src/orchestration-worker-settings";

it("shows the proved model but requires an explicit choice to change its effort", () => {
  const host: ClaudeHostState = {
    version: 1,
    bootId: "boot",
    revision: 1,
    title: null,
    settings: {},
    nativeHandoverModel: {
      generation: 1,
      evidence: { model: "claude-fable-5-2", turnId: "managed-turn" },
    },
    paused: false,
    reason: null,
    goal: null,
    work: [],
    settledRequests: [],
  };
  const catalog: Pick<ClaudeRunnerOptionsSnapshot, "models" | "settings"> = {
    models: [
      { value: "haiku", displayName: "Haiku", supportedEffortLevels: ["high"] },
      {
        value: "fable",
        displayName: "Fable",
        resolvedModel: "claude-fable-5-2",
        supportedEffortLevels: ["max"],
      },
    ],
    settings: { model: "haiku", effort: "high", permissionMode: null },
  };
  const current = projectClaudeCurrentSettings(host, catalog.settings);
  expect(current).toEqual({ model: "claude-fable-5-2", effort: null, permissionMode: null });
  const effort = projectClaudeWritableEffort(true, catalog.models, host);
  expect(effort).toEqual({ available: false, reason: "native-model-unconfirmed" });
  expect(projectClaudeWritableEffort(false, catalog.models, host)).toEqual({ available: false });
  expect(() => assertClaudeEffortSelection({ effort: "high" }, host)).toThrow(
    "native-model-unconfirmed",
  );
  const chosen = { model: "fable", effort: "max" } as const;
  expect(() => assertClaudeEffortSelection(chosen, host)).not.toThrow();
  expect(verifyClaudeCatalogSelection(chosen, catalog)).toEqual(chosen);
  expect(() => verifyClaudeCatalogSelection({ model: "haiku", effort: "max" }, catalog)).toThrow(
    "unsupported-effort",
  );

  const view = projectWorkerSettings(
    "claude-code",
    null,
    {
      available: true,
      current,
      models: projectClaudeModelOptions(catalog.models),
      writable: { model: true, effort },
    },
    "idle",
  );
  expect(view.settings).toMatchObject({
    model: { id: "claude-fable-5-2", label: "Fable" },
    reasoningEffort: null,
    editable: true,
  });
  expect(view.canEdit.effort).toBe(false);
  for (const reasoningEffort of ["high", "max", null]) {
    expect(() => workerSettingsPatch(workerSettingsInput({ reasoningEffort }), view)).toThrow(
      "native-model-unconfirmed",
    );
  }
  expect(
    workerSettingsPatch(workerSettingsInput({ modelId: "fable", reasoningEffort: "max" }), view),
  ).toEqual(chosen);
});

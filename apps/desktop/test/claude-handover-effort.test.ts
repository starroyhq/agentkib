import { expect, it } from "vitest";
import type { ClaudeHostState } from "../../../packages/backend/src/agents/claude/claude-host-state";
import {
  projectClaudeCurrentSettings,
  projectClaudeModelOptions,
  projectClaudeWritableEffort,
  readClaudeHostSettingsInput,
  verifyClaudeCatalogSelection,
} from "../../../packages/backend/src/agents/claude/claude-host-state-projection";
import type { ClaudeRunnerOptionsSnapshot } from "../../../packages/backend/src/agents/claude/claude-managed-runner";
import {
  projectWorkerSettings,
  workerSettingsInput,
  workerSettingsPatch,
} from "../../../packages/backend/src/orchestration-worker-settings";

it("uses the proved main-thread model when changing only its effort", () => {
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
  expect(effort).toEqual({ available: true });
  expect(projectClaudeWritableEffort(false, catalog.models, host)).toEqual({ available: false });
  const chosen = { model: "fable", effort: "max" } as const;
  const verify = (input: Record<string, unknown>) =>
    verifyClaudeCatalogSelection(readClaudeHostSettingsInput(input, host), catalog);
  expect(verify({ effort: "max" })).toEqual(chosen);
  expect(verify(chosen)).toEqual(chosen);
  expect(() => verify({ effort: "high" })).toThrow("unsupported-effort");
  expect(() => verify({ model: "haiku", effort: "max" })).toThrow("unsupported-effort");

  const unproved = { ...host, nativeHandoverModel: { generation: 1 } };
  expect(projectClaudeWritableEffort(true, catalog.models, unproved)).toEqual({
    available: false,
    reason: "native-model-unconfirmed",
  });
  expect(() => readClaudeHostSettingsInput({ effort: "max" }, unproved)).toThrow(
    "native-model-unconfirmed",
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
  expect(view.canEdit.effort).toBe(true);
  expect(workerSettingsPatch(workerSettingsInput({ reasoningEffort: "max" }), view)).toEqual({
    effort: "max",
  });
  expect(() => workerSettingsPatch(workerSettingsInput({ reasoningEffort: "high" }), view)).toThrow(
    "unsupported-effort",
  );
  expect(
    workerSettingsPatch(workerSettingsInput({ modelId: "fable", reasoningEffort: "max" }), view),
  ).toEqual(chosen);
});

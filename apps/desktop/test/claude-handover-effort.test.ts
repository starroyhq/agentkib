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

it("keeps terminal model evidence display-only when changing effort", () => {
  const host: ClaudeHostState = {
    version: 1,
    bootId: "boot",
    revision: 1,
    title: null,
    settings: {},
    nativeHandoverModel: {
      generation: 1,
      evidence: { model: "claude-opus-5-5", turnId: "managed-turn" },
    },
    paused: false,
    reason: null,
    goal: null,
    work: [],
    settledRequests: [],
  };
  const catalog: Pick<ClaudeRunnerOptionsSnapshot, "models" | "settings"> = {
    models: [
      {
        value: "opus",
        displayName: "Opus",
        resolvedModel: "claude-opus-5-5",
        supportedEffortLevels: ["max"],
      },
    ],
    settings: { model: "claude-opus-5-5[1m]", effort: "max", permissionMode: null },
  };
  const current = projectClaudeCurrentSettings(host, catalog.settings);
  expect(current).toEqual({ model: "claude-opus-5-5", effort: null, permissionMode: null });
  const effort = projectClaudeWritableEffort(true, catalog.models, host);
  expect(effort).toEqual({ available: false, reason: "native-model-unconfirmed" });
  expect(projectClaudeWritableEffort(false, catalog.models, host)).toEqual({ available: false });
  const chosen = { model: "opus", effort: "max" } as const;
  const verify = (input: Record<string, unknown>) =>
    verifyClaudeCatalogSelection(readClaudeHostSettingsInput(input, host), catalog);
  expect(() => verify({ effort: "max" })).toThrow("native-model-unconfirmed");
  expect(() =>
    readClaudeHostSettingsInput({ effort: "max" }, { ...host, settings: { model: "opus" } }),
  ).not.toThrow();
  expect(verify(chosen)).toEqual(chosen);
  expect(() => verify({ model: "opus", effort: "high" })).toThrow("unsupported-effort");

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
    model: { id: "claude-opus-5-5", label: "Opus" },
    reasoningEffort: null,
    editable: true,
  });
  expect(view.canEdit.effort).toBe(false);
  expect(() => workerSettingsPatch(workerSettingsInput({ reasoningEffort: "max" }), view)).toThrow(
    "native-model-unconfirmed",
  );
  expect(
    workerSettingsPatch(workerSettingsInput({ modelId: "opus", reasoningEffort: "max" }), view),
  ).toEqual(chosen);
});

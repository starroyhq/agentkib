// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ManagedOptions,
  ModelAvailabilityReason,
  SessionSettings,
} from "@agentkib/web-client";
import {
  adaptNewSessionModelsForRestrictedSession,
  AgentDefaultModelControl,
  canApplyModelChange,
  ComposerModelPicker,
  composerModelCopy,
  findSafeModelAlternative,
  mergePreparedCatalog,
  modelAvailabilityHintText,
  modelAvailabilityReasonText,
  modelOptionAvailability,
  modelSelectionAvailability,
  newSessionModelSettings,
  NextTurnModelAvailabilityBanner,
  normalizeModelAvailability,
  projectDefaultModelPreferenceOptions,
  resolveNextTurnModelState,
  strictestModelAvailability,
  useNewSessionModel,
} from "@agentkib/session-ui";

function baseSettings(): SessionSettings {
  return {
    sessionId: "s-1",
    available: true,
    revision: 5,
    status: "idle",
    current: { modelId: "model-ok", effort: "medium" },
    defaults: { modelId: "model-ok", effort: "medium" },
    writable: {
      model: { available: true },
      effort: { available: true },
      serviceTier: { available: true },
      restoreDefaults: { available: true },
      mode: { available: false },
      policy: { available: false },
    },
    options: {
      models: [
        {
          id: "model-ok",
          name: "Model OK",
          efforts: ["medium", "high"],
          defaultEffort: "medium",
          serviceTierIds: ["priority"],
          availability: { available: true, verification: "prechecked" },
          blockedSelections: [
            { effort: "high", serviceTierId: "priority", reason: "combination-unsupported" },
          ],
        },
        {
          id: "model-ambiguous",
          name: "Model Ambiguous",
          efforts: ["medium", "high"],
          defaultEffort: "medium",
          serviceTierIds: [],
          availability: { available: false, reason: "model-ambiguous" },
        },
        {
          id: "model-on-use",
          name: "Model On Use",
          efforts: ["medium"],
          defaultEffort: "medium",
          serviceTierIds: [],
          availability: { available: true, verification: "on-use" },
        },
      ],
      serviceTiers: [{ id: "priority", name: "Priority" }],
      policies: [],
    },
  };
}

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      const width = this.hasAttribute("data-index") ? 28 : 240;
      return {
        left: 0,
        right: width,
        width,
        top: 0,
        bottom: 28,
        height: 28,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      };
    },
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("model availability contract semantics & 4-locale copy", () => {
  const allReasons: ModelAvailabilityReason[] = [
    "managed-mode-unsupported",
    "account-restricted",
    "model-not-offered",
    "model-ambiguous",
    "combination-unsupported",
    "native-rejected",
    "model-unverified",
  ];

  it.each(["zh-CN", "zh-Hant", "ja-JP", "en-US"] as const)(
    "localizes all 7 reason codes, unknown/prototype fallbacks, and on-use hint in %s",
    (locale) => {
      const copy = composerModelCopy[locale];
      for (const reason of allReasons) {
        expect(modelAvailabilityReasonText(locale, reason)).toBe(copy.availabilityReasons[reason]);
        expect(modelAvailabilityHintText(locale, { available: false, reason })).toBe(
          copy.availabilityReasons[reason],
        );
      }
      // Unknown, missing, empty, or prototype keys always fall back to unavailable wording
      for (const unknown of ["future-reason-code", "", undefined, null, "toString", "__proto__"]) {
        expect(modelAvailabilityReasonText(locale, unknown)).toBe(
          copy.availabilityUnavailableDefault,
        );
      }
      expect(modelAvailabilityHintText(locale, { available: true, verification: "on-use" })).toBe(
        copy.availabilityCheckedOnUse,
      );
      expect(
        modelAvailabilityHintText(locale, { available: true, verification: "prechecked" }),
      ).toBeUndefined();
      expect(modelAvailabilityHintText(locale, undefined)).toBeUndefined();
    },
  );

  it("enforces strictest precedence, malformed-object safety, parent dominance, and exact null blockedSelections", () => {
    // Malformed availability objects must never degrade into available
    expect(normalizeModelAvailability("bad")).toEqual({ available: false, reason: "" });
    expect(normalizeModelAvailability({ available: false })).toEqual({
      available: false,
      reason: "",
    });
    expect(normalizeModelAvailability({})).toEqual({ available: false, reason: "" });
    expect(normalizeModelAvailability(undefined)).toBeUndefined();

    // Strictest wins: blocked > on-use > prechecked > omitted
    expect(
      strictestModelAvailability(
        { available: true, verification: "prechecked" },
        { available: true, verification: "on-use" },
      ),
    ).toEqual({ available: true, verification: "on-use" });
    expect(
      strictestModelAvailability(
        { available: true, verification: "prechecked" },
        { available: false, reason: "account-restricted" },
        { available: true, verification: "on-use" },
      ),
    ).toEqual({ available: false, reason: "account-restricted" });

    // Disabled parent cannot be unlocked by a prechecked child variant
    const disabledParent = {
      id: "family-a",
      availability: { available: false as const, reason: "account-restricted" as const },
      variants: [
        {
          id: "family-a-med",
          effort: "medium",
          availability: { available: true as const, verification: "prechecked" as const },
        },
      ],
    };
    expect(modelOptionAvailability(disabledParent)).toEqual({
      available: false,
      reason: "account-restricted",
    });
    expect(modelSelectionAvailability(disabledParent, { effort: "medium" })).toEqual({
      available: false,
      reason: "account-restricted",
    });

    // Mixed prechecked + on-use selectable variants degrade row display to on-use
    const mixedVariants = {
      id: "family-b",
      variants: [
        {
          id: "b-med",
          effort: "medium",
          availability: { available: true as const, verification: "prechecked" as const },
        },
        {
          id: "b-high",
          effort: "high",
          availability: { available: true as const, verification: "on-use" as const },
        },
        {
          id: "b-prio",
          effort: "high",
          serviceTierId: "priority",
          availability: { available: false as const, reason: "combination-unsupported" as const },
        },
      ],
    };
    expect(modelOptionAvailability(mixedVariants)).toEqual({
      available: true,
      verification: "on-use",
    });
    expect(
      modelSelectionAvailability(mixedVariants, { effort: "high", serviceTierId: "priority" }),
    ).toEqual({ available: false, reason: "combination-unsupported" });
    expect(modelSelectionAvailability(mixedVariants, { effort: "medium" })).toEqual({
      available: true,
      verification: "prechecked",
    });

    // Exact null matching in blockedSelections: null matches only absent override, never wildcard
    const comboModel = {
      id: "combo",
      efforts: ["medium", "high"],
      serviceTierIds: ["priority"],
      availability: { available: true as const, verification: "prechecked" as const },
      blockedSelections: [
        { effort: "high", serviceTierId: "priority", reason: "combination-unsupported" as const },
        { effort: null, serviceTierId: "priority", reason: "account-restricted" as const },
      ],
    };
    expect(
      modelSelectionAvailability(comboModel, { effort: "high", serviceTierId: "priority" }),
    ).toEqual({ available: false, reason: "combination-unsupported" });
    expect(
      modelSelectionAvailability(comboModel, { effort: "medium", serviceTierId: "priority" }),
    ).toEqual({ available: true, verification: "prechecked" });
    expect(
      modelSelectionAvailability(comboModel, { effort: null, serviceTierId: "priority" }),
    ).toEqual({ available: false, reason: "account-restricted" });
    expect(modelSelectionAvailability(comboModel, { effort: "high", serviceTierId: null })).toEqual(
      { available: true, verification: "prechecked" },
    );
  });

  it("recommends only explicitly prechecked safe alternatives without upgrading service tier", () => {
    // Only on-use and omitted-evidence candidates -> NO auto-recommended safe alternative
    const noPrechecked: SessionSettings = {
      ...baseSettings(),
      current: { modelId: "model-ambiguous", effort: "medium" },
      nextTurnModelAvailability: { available: false, reason: "model-ambiguous" },
      options: {
        ...baseSettings().options,
        models: [
          {
            id: "model-ambiguous",
            name: "Ambiguous",
            efforts: ["medium"],
            serviceTierIds: [],
            availability: { available: false, reason: "model-ambiguous" },
          },
          {
            id: "model-on-use",
            name: "On Use",
            efforts: ["medium"],
            serviceTierIds: [],
            availability: { available: true, verification: "on-use" },
          },
          {
            id: "model-legacy",
            name: "Legacy",
            efforts: ["medium"],
            serviceTierIds: [],
          },
        ],
      },
    };
    expect(findSafeModelAlternative(noPrechecked, noPrechecked.current)).toBeUndefined();

    // When current model is prechecked on standard but blocked on priority, safe alternative drops priority
    const blockedOnPriority: SessionSettings = {
      ...baseSettings(),
      current: { modelId: "model-ok", effort: "high", serviceTierId: "priority" },
      nextTurnModelAvailability: { available: false, reason: "combination-unsupported" },
    };
    const alt = findSafeModelAlternative(blockedOnPriority, blockedOnPriority.current);
    expect(alt?.modelId).toBe("model-ok");
    expect(alt?.change).toEqual({ serviceTierId: null });
  });

  it("downgrades new-session prechecked availability to on-use for restricted existing sessions", () => {
    const adapted = adaptNewSessionModelsForRestrictedSession([
      {
        id: "m-pre",
        availability: { available: true, verification: "prechecked" },
        variants: [
          { id: "v1", availability: { available: true, verification: "prechecked" } },
          { id: "v2", availability: { available: false, reason: "account-restricted" } },
        ],
      },
      {
        id: "m-blocked",
        availability: { available: false, reason: "managed-mode-unsupported" },
      },
    ]);
    expect(adapted[0]?.availability).toEqual({ available: true, verification: "on-use" });
    expect(adapted[0]?.variants?.[0]?.availability).toEqual({
      available: true,
      verification: "on-use",
    });
    expect(adapted[0]?.variants?.[1]?.availability).toEqual({
      available: false,
      reason: "account-restricted",
    });
    expect(adapted[1]?.availability).toEqual({
      available: false,
      reason: "managed-mode-unsupported",
    });
  });
});

describe("ComposerModelPicker availability enforcement & recovery", () => {
  it("keeps blocked models visible, keyboard-focusable with aria-disabled and reason, and blocks clicks and keyboard activation", async () => {
    const onChange = vi.fn(async () => true);
    render(
      <ComposerModelPicker
        locale="zh-CN"
        settings={baseSettings()}
        selection={{ modelId: "model-ok", effort: "medium" }}
        disabled={false}
        saving={false}
        onOpen={vi.fn()}
        onChange={onChange}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /^选择推理强度:/ }));
    const effortDialog = await screen.findByRole("dialog");
    fireEvent.click(within(effortDialog).getByRole("button", { name: /^选择模型:/ }));
    const modelDialog = await screen.findByRole("dialog", {
      name: composerModelCopy["zh-CN"].model,
    });

    const blockedBtn = within(modelDialog).getByRole("button", { name: /Model Ambiguous/ });
    expect(blockedBtn).toHaveAttribute("aria-disabled", "true");
    expect(blockedBtn).not.toBeDisabled();
    expect(blockedBtn).toHaveAccessibleDescription("无法确定具体模型");

    blockedBtn.focus();
    expect(blockedBtn).toHaveFocus();
    fireEvent.click(blockedBtn);
    fireEvent.keyDown(blockedBtn, { key: "Enter" });
    expect(onChange).not.toHaveBeenCalled();

    const onUseBtn = within(modelDialog).getByRole("button", { name: /Model On Use/ });
    expect(onUseBtn).not.toHaveAttribute("aria-disabled", "true");
    expect(onUseBtn).toHaveAccessibleDescription("使用时确认");
    fireEvent.click(onUseBtn);
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ model: "model-on-use" }));
  });

  it("blocks invalid (effort, serviceTier) combination on Fast toggle and Speed menu without disabling the whole model", async () => {
    const onChange = vi.fn(async () => true);
    render(
      <ComposerModelPicker
        locale="en-US"
        settings={baseSettings()}
        selection={{ modelId: "model-ok", effort: "high" }}
        disabled={false}
        saving={false}
        onOpen={vi.fn()}
        onChange={onChange}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /^Select reasoning effort:/ }));
    const dialog = await screen.findByRole("dialog");
    const fastBtn = within(dialog).getByRole("button", { name: "Fast mode" });
    expect(fastBtn).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(fastBtn);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("displays nextTurnUnavailable banner with safe prechecked one-click recovery and never auto-sends", async () => {
    const onChange = vi.fn(async () => true);
    const blockedNextTurn: SessionSettings = {
      ...baseSettings(),
      current: { modelId: "model-ambiguous", effort: "medium" },
      nextTurnModelAvailability: { available: false, reason: "native-rejected" },
    };

    render(
      <ComposerModelPicker
        locale="zh-CN"
        settings={blockedNextTurn}
        selection={{ modelId: "model-ambiguous", effort: "medium" }}
        disabled={false}
        saving={false}
        onOpen={vi.fn()}
        onChange={onChange}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /^选择推理强度:/ }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("status")).toHaveTextContent("下轮不可用 · 原应用已拒绝此选择");
    const switchBtn = within(dialog).getByRole("button", { name: "改用 Model OK" });
    fireEvent.click(switchBtn);
    expect(onChange).toHaveBeenCalledOnce();
    expect(onChange).toHaveBeenCalledWith({ model: "model-ok", effort: "medium" });
  });

  it("shows inherit-only hint for an unlisted model with confirmed next-turn execution eligibility", async () => {
    const inherited: SessionSettings = {
      ...baseSettings(),
      current: { modelId: "legacy-fork-model", effort: "medium" },
      nextTurnModelAvailability: { available: true, verification: "prechecked" },
    };
    render(
      <ComposerModelPicker
        locale="zh-CN"
        settings={inherited}
        selection={{ modelId: "legacy-fork-model", effort: "medium" }}
        disabled={false}
        saving={false}
        onOpen={vi.fn()}
        onChange={vi.fn(async () => true)}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^选择推理强度:/ }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("仅沿用")).toBeVisible();
  });

  it("blocks Default model button with localized reason when defaultAvailability is unavailable", async () => {
    const onChange = vi.fn(async () => true);
    render(
      <ComposerModelPicker
        locale="en-US"
        settings={baseSettings()}
        selection={{ modelId: "model-ok", effort: "medium" }}
        defaultAvailability={{ available: false, reason: "model-unverified" }}
        disabled={false}
        saving={false}
        onOpen={vi.fn()}
        onChange={onChange}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Select reasoning effort:/ }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /^Select model:/ }));
    const modelsDialog = await screen.findByRole("dialog", { name: "Model" });
    const defaultBtn = within(modelsDialog).getByRole("button", { name: /Default/ });
    expect(defaultBtn).toHaveAttribute("aria-disabled", "true");
    expect(defaultBtn).toHaveAccessibleDescription("Cannot verify yet. Refresh to update");
    fireEvent.click(defaultBtn);
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("useNewSessionModel & mergePreparedCatalog", () => {
  it("preserves availability fields, refuses blocked choices, and never silently falls back to default when drafted model disappears", async () => {
    const provider = {
      create: { modelPicker: true, serviceTiers: true, catalogScope: "host" as const },
      models: {
        modelDefault: true,
        effortDefault: true,
        clearEffort: true,
        selection: "model" as const,
      },
    };
    const initialOptions: ManagedOptions = {
      available: true,
      models: [
        {
          id: "model-ok",
          name: "Model OK",
          efforts: ["medium", "high"],
          defaultEffort: "medium",
          serviceTierIds: ["priority"],
          availability: { available: true, verification: "prechecked" },
          blockedSelections: [
            { effort: "high", serviceTierId: "priority", reason: "combination-unsupported" },
          ],
        },
        {
          id: "model-temp",
          name: "Model Temp",
          efforts: ["medium"],
          defaultEffort: "medium",
          availability: { available: true, verification: "prechecked" },
        },
        {
          id: "model-blocked",
          name: "Model Blocked",
          efforts: ["medium"],
          availability: { available: false, reason: "account-restricted" },
        },
      ],
      defaults: {
        model: "model-ok",
        effort: "medium",
        modelAvailability: { available: true, verification: "prechecked" },
      },
      serviceTiers: [{ id: "priority", name: "Priority" }],
      workspaces: [{ id: "w1", name: "W1" }],
    };

    const adapted = newSessionModelSettings(initialOptions, provider as never);
    expect(adapted?.options.models[2]?.availability).toEqual({
      available: false,
      reason: "account-restricted",
    });
    expect(adapted?.options.models[0]?.blockedSelections).toEqual([
      { effort: "high", serviceTierId: "priority", reason: "combination-unsupported" },
    ]);

    const { result, rerender } = renderHook(
      ({ options }) =>
        useNewSessionModel({
          agent: "devin",
          workspaceId: "w1",
          authority: "auth-1",
          options,
          provider: provider as never,
        }),
      { initialProps: { options: initialOptions } },
    );

    // Selecting a blocked model is refused
    let ok = true;
    await act(async () => {
      ok = await result.current.change({ model: "model-blocked" });
    });
    expect(ok).toBe(false);
    expect(result.current.model).toBe("");

    // Select a valid model, then remove it from refreshed catalog -> must NOT silently fall back to default
    await act(async () => {
      ok = await result.current.change({ model: "model-temp" });
    });
    expect(ok).toBe(true);
    expect(result.current.model).toBe("model-temp");

    rerender({
      options: {
        ...initialOptions,
        models: initialOptions.models!.filter((item) => item.id !== "model-temp"),
      },
    });

    expect(result.current.model).toBe("model-temp");
    expect(result.current.modelId).toBe("model-temp");
    expect(result.current.missingSelectedModel).toBe(true);
    expect(result.current.modelUnavailable).toBe(true);
    expect(result.current.modelAvailability).toEqual({
      available: false,
      reason: "model-not-offered",
    });
    expect(result.current.safeAlternative?.modelId).toBe("model-ok");

    // Nameless native default marked unavailable still blocks starting with native default
    rerender({
      options: {
        ...initialOptions,
        defaults: {
          model: null,
          modelAvailability: { available: false, reason: "managed-mode-unsupported" },
        },
      },
    });
    await act(async () => {
      ok = await result.current.change({ restoreDefaults: true });
    });
    expect(ok).toBe(false);
  });

  it("keeps newer nextTurnModelAvailability when mergePreparedCatalog merges a late catalog", () => {
    const current: SessionSettings = {
      ...baseSettings(),
      options: { ...baseSettings().options, models: [] },
      nextTurnModelAvailability: { available: false, reason: "native-rejected" },
    };
    const prepared: SessionSettings = {
      ...baseSettings(),
      nextTurnModelAvailability: { available: true, verification: "prechecked" },
    };
    expect(mergePreparedCatalog(current, prepared).nextTurnModelAvailability).toEqual({
      available: false,
      reason: "native-rejected",
    });

    const withoutCurrent: SessionSettings = {
      ...current,
      nextTurnModelAvailability: undefined,
    };
    expect(mergePreparedCatalog(withoutCurrent, prepared).nextTurnModelAvailability).toEqual({
      available: true,
      verification: "prechecked",
    });
  });

  it("shared canApplyModelChange refuses blocked model, blocked combo, and blocked default", () => {
    const s = baseSettings();
    expect(canApplyModelChange(s, s.current, { model: "model-ambiguous" })).toBe(false);
    expect(
      canApplyModelChange(
        s,
        { modelId: "model-ok", effort: "high" },
        { serviceTierId: "priority" },
      ),
    ).toBe(false);
    expect(
      canApplyModelChange(
        s,
        { modelId: "model-ok", effort: "medium" },
        { serviceTierId: "priority" },
      ),
    ).toBe(true);
    expect(
      canApplyModelChange(
        s,
        s.current,
        { restoreDefaults: true },
        { defaultAvailability: { available: false, reason: "model-unverified" } },
      ),
    ).toBe(false);
  });
});

describe("Settings Page 1 Card 2 integration row (AgentDefaultModelControl)", () => {
  const options: ManagedOptions = {
    available: true,
    models: [
      {
        id: "m-ready",
        name: "Ready Pro",
        efforts: ["medium", "high"],
        defaultEffort: "medium",
        availability: { available: true, verification: "prechecked" },
        blockedSelections: [
          { effort: "high", serviceTierId: null, reason: "combination-unsupported" },
        ],
      },
      {
        id: "m-no-effort",
        name: "No Effort",
        efforts: [],
        availability: { available: true, verification: "on-use" },
      },
      {
        id: "m-restricted",
        name: "Restricted Max",
        efforts: ["high"],
        availability: { available: false, reason: "account-restricted" },
      },
    ],
    defaults: {
      model: "m-ready",
      modelAvailability: { available: true, verification: "prechecked" },
    },
    workspaces: [{ id: "w1", name: "W1" }],
  };

  it("starts with Agent default, hides effort selector when unsupported (U140), blocks disabled models & efforts with keyboard-readable reasons", async () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <AgentDefaultModelControl
        locale="zh-CN"
        agentLabel="Devin"
        options={options}
        value={{ modelId: null, effort: null }}
        onChange={onChange}
      />,
    );

    // Agent default selected -> effort selector hidden (U140)
    expect(screen.queryByRole("button", { name: /默认推理强度/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Devin · 默认模型: 跟随原生默认" }));
    const dialog = await screen.findByRole("dialog", { name: "Devin · 默认模型" });

    const restricted = within(dialog).getByRole("button", { name: /Restricted Max/ });
    expect(restricted).toHaveAttribute("aria-disabled", "true");
    expect(restricted).toHaveAccessibleDescription("当前账号无权使用");
    fireEvent.click(restricted);
    expect(onChange).not.toHaveBeenCalled();

    const onUse = within(dialog).getByRole("button", { name: /No Effort/ });
    expect(onUse).toHaveAccessibleDescription("使用时确认");
    fireEvent.click(onUse);
    expect(onChange).toHaveBeenCalledWith({ modelId: "m-no-effort", effort: null });

    // Switch to m-ready -> effort selector appears, blocked high effort stays disabled with reason
    rerender(
      <AgentDefaultModelControl
        locale="zh-CN"
        agentLabel="Devin"
        options={options}
        value={{ modelId: "m-ready", effort: "medium" }}
        onChange={onChange}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Devin · 默认推理强度: 中" }));
    const effortDialog = await screen.findByRole("dialog", { name: "Devin · 默认推理强度" });
    const highBtn = within(effortDialog).getByRole("button", { name: /高/ });
    expect(highBtn).toHaveAttribute("aria-disabled", "true");
    expect(highBtn).toHaveAccessibleDescription("不支持该强度或服务档");
    onChange.mockClear();
    fireEvent.click(highBtn);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("preserves missing or blocked saved defaults with safe recovery and renders factual read-only mode (U35/U140)", () => {
    const onChange = vi.fn();
    const projected = projectDefaultModelPreferenceOptions(options, {
      modelId: "removed-model",
      effort: "high",
    });
    expect(projected.selectedModelMissing).toBe(true);
    expect(projected.selectionBlocked).toBe(true);
    expect(projected.safeAlternative).toEqual({ modelId: null, effort: null });

    const { rerender } = render(
      <AgentDefaultModelControl
        locale="zh-CN"
        agentLabel="Devin"
        options={options}
        value={{ modelId: "removed-model", effort: "high" }}
        onChange={onChange}
      />,
    );
    expect(screen.getByRole("button", { name: "Devin · 默认模型: removed-model" })).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("当前目录不提供此模型");
    fireEvent.click(screen.getByRole("button", { name: "改用 跟随原生默认" }));
    expect(onChange).toHaveBeenCalledWith({ modelId: null, effort: null });

    // Read-only grant: factual display only, zero edit buttons
    rerender(
      <AgentDefaultModelControl
        locale="zh-CN"
        agentLabel="Devin"
        options={options}
        value={{ modelId: "m-ready", effort: "medium" }}
        readOnly
      />,
    );
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("Ready Pro")).toBeVisible();
    expect(screen.getByText("中")).toBeVisible();
  });

  it("blocks existing-session next turn until a valid replacement model is staged and never auto-sends", () => {
    const blockedSettings: SessionSettings = {
      ...baseSettings(),
      current: { modelId: "model-ambiguous", effort: "medium" },
      nextTurnModelAvailability: { available: false, reason: "account-restricted" },
    };

    const blockedState = resolveNextTurnModelState({
      settings: blockedSettings,
      selection: blockedSettings.current,
      hasDraft: false,
      writeLocked: false,
      turnActive: false,
      locale: "zh-CN",
    });
    expect(blockedState.blocked).toBe(true);
    expect(blockedState.reason).toBe("当前账号无权使用");
    expect(blockedState.safeAlternative?.modelId).toBe("model-ok");

    const onApplyAlternative = vi.fn();
    const onOpenModels = vi.fn();
    render(
      <NextTurnModelAvailabilityBanner
        locale="zh-CN"
        state={blockedState}
        canEdit
        disabled={false}
        canOpenModels
        onApplyAlternative={onApplyAlternative}
        onOpenModels={onOpenModels}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("下轮不可用 · 当前账号无权使用");
    fireEvent.click(screen.getByRole("button", { name: "改用 Model OK" }));
    expect(onApplyAlternative).toHaveBeenCalledWith({ model: "model-ok", effort: "medium" });

    // Once user stages a valid replacement model draft, blocked clears without mutating old saved values
    const recoveredState = resolveNextTurnModelState({
      settings: blockedSettings,
      selection: { modelId: "model-ok", effort: "medium" },
      hasDraft: true,
      writeLocked: false,
      turnActive: false,
      locale: "zh-CN",
    });
    expect(recoveredState.blocked).toBe(false);
  });
});

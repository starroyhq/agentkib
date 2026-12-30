// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sessionProviderCapabilities } from "@agentkib/runtime-protocol";
import { WebAccessService } from "./service";

const model = {
  id: "opus",
  efforts: ["high"],
  serviceTierIds: ["fast"],
  maxContextTokens: 1_000_000,
  variants: [
    { id: "opus-high", effort: "high", maxContextTokens: 1_000_000 },
    { id: "opus-high-fast", effort: "high", serviceTierId: "fast", maxContextTokens: 1_000_000 },
  ],
};
const serviceTiers = [{ id: "fast", name: "Fast" }];
const writable = { available: true };
let directory: string;
let service: WebAccessService;
let bootId: string;

const runtime = vi.fn(async (input: unknown): Promise<Record<string, unknown>> => {
  const params = input as Record<string, unknown>;
  const live = {
    sessionId: "devin-session",
    executionMode: "devin-print",
    workspaceId: "workspace",
    runtimeBootId: "runtime",
    revision: 4,
    status: "idle",
    sendEnabled: true,
  };
  switch (params.operation) {
    case "catalog":
      return {
        sessions: [{ id: live.sessionId, agent: "devin", workspace_id: live.workspaceId }],
      };
    case "live":
      return live;
    case "capabilities":
      return { ...live, features: { settings: writable, "settings-state": writable } };
    case "settings-state":
      return {
        ...live,
        provider: sessionProviderCapabilities("devin"),
        available: true,
        current: {
          model: model.id,
          effort: "high",
          serviceTier: "fast",
          maxContextTokens: 1_000_000,
        },
        models: [model],
        serviceTiers,
        writable: { model: writable, effort: writable, serviceTier: writable },
        historicalUsage: {
          available: true,
          state: "stale",
          historical: true,
          reason: "devin-last-model-request",
          usedTokens: 40_000,
          contextWindow: 1_000_000,
        },
      };
    case "provider-options":
      return {
        available: true,
        provider: sessionProviderCapabilities(params.agent),
        models: params.agent === "devin" ? [model] : [],
        ...(params.agent === "devin" ? { serviceTiers } : {}),
      };
    case "usage":
      return { available: false, reason: "usage-not-reported" };
    default:
      return {
        accepted: true,
        completed: true,
        sessionId: live.sessionId,
        requestId: params.requestId,
      };
  }
});

beforeEach(async () => {
  runtime.mockClear();
  directory = await mkdtemp(join(tmpdir(), "agentkib-devin-host-"));
  const path = join(directory, "workspace");
  await mkdir(path);
  service = new WebAccessService({
    dataDir: directory,
    staticDir: directory,
    desktopOrigin: "app://bundle",
    runtimeRequest: runtime,
    sessionProviderRequest: runtime,
    workspaceRequest: async () => [{ id: "workspace", name: "Workspace", path }],
    verifiedAntigravityManaged: true,
    verifiedDevinManaged: true,
  });
  await service.initialize();
  bootId = ((await service.localRequest("/access")).body as { bootId: string }).bootId;
});

afterEach(async () => {
  await service.shutdown();
  await rm(directory, { recursive: true, force: true });
});

it("keeps model variants and window limits in the settings and new-session responses", async () => {
  const models = [model];
  expect(
    await service.localRequest("/managed/settings?sessionId=devin-session&agent=devin"),
  ).toMatchObject({
    status: 200,
    body: {
      current: {
        modelId: "opus",
        effort: "high",
        serviceTierId: "fast",
        maxContextTokens: 1_000_000,
      },
      options: { models, serviceTiers },
      provider: sessionProviderCapabilities("devin"),
      usage: {
        historical: true,
        state: "stale",
        reason: "devin-last-model-request",
        usedTokens: 40_000,
        contextWindow: 1_000_000,
      },
    },
  });
  expect(runtime).not.toHaveBeenCalledWith({ operation: "usage", sessionId: "devin-session" });
  expect(
    await service.localRequest("/managed/options?agent=devin&workspaceId=workspace"),
  ).toMatchObject({
    status: 200,
    body: { models, serviceTiers, provider: sessionProviderCapabilities("devin") },
  });
  expect(runtime).toHaveBeenCalledWith({
    operation: "provider-options",
    agent: "devin",
    workspaceId: "workspace",
  });
});

it("projects the optional model decisions through both settings wire routes", async () => {
  const raw = runtime.getMockImplementation()!;
  const privateDetail = "fixture-private-model-diagnostic";
  const options = {
    models: [
      {
        ...model,
        availability: { available: true, verification: "on-use", detail: privateDetail },
        variants: [
          model.variants[0],
          {
            ...model.variants[1],
            availability: { available: false, reason: privateDetail },
          },
        ],
        blockedSelections: [
          { effort: null, serviceTierId: "fast", reason: "combination-unsupported" },
          { effort: null, serviceTierId: "fast", reason: "combination-unsupported" },
        ],
      },
      { id: "legacy" },
    ],
  };
  await runtime.withImplementation(
    async (input) => {
      const output = await raw(input);
      const operation = (input as { operation?: string }).operation;
      if (operation === "settings-state") {
        return {
          ...output,
          ...options,
          nextTurnModelAvailability: { available: false, reason: "native-rejected" },
        };
      }
      if (operation === "provider-options") {
        return {
          ...output,
          ...options,
          defaults: {
            model: model.id,
            modelAvailability: { available: false, reason: privateDetail },
          },
        };
      }
      return output;
    },
    async () => {
      const settings = await service.localRequest("/managed/settings?sessionId=devin-session");
      const creation = await service.localRequest(
        "/managed/options?agent=devin&workspaceId=workspace",
      );
      const models = [
        {
          id: model.id,
          availability: { available: true, verification: "on-use" },
          variants: [
            { id: "opus-high" },
            {
              id: "opus-high-fast",
              availability: { available: false, reason: "model-unverified" },
            },
          ],
          blockedSelections: [
            { effort: null, serviceTierId: "fast", reason: "combination-unsupported" },
          ],
        },
        { id: "legacy" },
      ];
      expect(settings).toMatchObject({
        status: 200,
        body: {
          options: { models },
          nextTurnModelAvailability: { available: false, reason: "native-rejected" },
        },
      });
      expect(creation).toMatchObject({
        status: 200,
        body: {
          models,
          defaults: {
            model: model.id,
            modelAvailability: { available: false, reason: "model-unverified" },
          },
        },
      });
      for (const result of [settings, creation]) {
        expect(JSON.stringify(result.body)).not.toContain(privateDetail);
        const body = result.body as { models?: unknown[]; options?: { models: unknown[] } };
        const row = (body.models ?? body.options?.models)?.[1];
        expect(row).not.toHaveProperty("availability");
        expect(row).not.toHaveProperty("blockedSelections");
      }
    },
  );
});

it("keeps a known next-turn rejection when model constraints cannot be safely narrowed", async () => {
  const raw = runtime.getMockImplementation()!;
  await runtime.withImplementation(
    async (input) => {
      const output = await raw(input);
      if ((input as { operation?: string }).operation !== "settings-state") return output;
      return {
        ...output,
        nextTurnModelAvailability: { available: false, reason: "model-not-offered" },
        models: [
          {
            ...model,
            variants: Array.from({ length: 129 }, (_, index) => ({
              id: `variant-${index}`,
              effort: "high",
              ...(index === 128 && {
                availability: { available: false, reason: "native-rejected" },
              }),
            })),
          },
          {
            id: "hidden-tier-constraint",
            blockedSelections: [
              {
                effort: null,
                serviceTierId: "fixture-private-tier",
                reason: "combination-unsupported",
              },
            ],
          },
        ],
      };
    },
    async () => {
      const settings = await service.localRequest("/managed/settings?sessionId=devin-session");
      expect(settings).toMatchObject({
        status: 200,
        body: {
          nextTurnModelAvailability: { available: false, reason: "model-not-offered" },
          options: {
            models: [
              { id: model.id, availability: { available: false, reason: "model-unverified" } },
              {
                id: "hidden-tier-constraint",
                availability: { available: false, reason: "model-unverified" },
              },
            ],
          },
        },
      });
      expect(JSON.stringify(settings.body)).not.toContain("fixture-private-tier");
    },
  );
});

it.each([
  ...[
    [256, 128],
    [257, 128],
    [256, 129],
    [257, 129],
  ].map(([modelCount, variantCount]) => ({
    agent: "devin",
    executionMode: "devin-print",
    modelLimit: 256,
    modelCount,
    variantCount,
  })),
  ...[64, 65].map((modelCount) => ({
    agent: "codex",
    executionMode: "codex-managed",
    modelLimit: 64,
    modelCount,
    variantCount: 0,
  })),
])(
  "bounds $agent model and variant lists in both settings routes ($modelCount / $variantCount)",
  async ({ agent, executionMode, modelLimit, modelCount, variantCount }) => {
    const raw = runtime.getMockImplementation()!;
    const availability = { available: true, verification: "prechecked" };
    const unavailable = { available: false, reason: "native-rejected" };
    const variants = Array.from({ length: variantCount }, (_, index) => ({
      id: `variant-${index}`,
      availability: index === 128 ? unavailable : availability,
    }));
    const models = Array.from({ length: modelCount }, (_, index) => ({
      id: `model-${index}`,
      availability,
      ...(index === 0 && variants.length ? { variants } : {}),
    }));
    await runtime.withImplementation(
      async (input) => {
        const output = await raw(input);
        const { operation } = input as { operation: string };
        if (operation === "catalog") {
          return { sessions: [{ id: "devin-session", agent, workspace_id: "workspace" }] };
        }
        if (operation === "settings-state" || operation === "provider-options") {
          return {
            ...output,
            executionMode,
            provider: sessionProviderCapabilities(agent),
            models,
            defaults: { model: models.at(-1)!.id, modelAvailability: unavailable },
            nextTurnModelAvailability: unavailable,
          };
        }
        return { ...output, executionMode };
      },
      async () => {
        const settings = await service.localRequest(
          `/managed/settings?sessionId=devin-session&agent=${agent}`,
        );
        const creation = await service.localRequest(
          `/managed/options?agent=${agent}&workspaceId=workspace`,
        );
        expect([settings.status, creation.status]).toEqual([200, 200]);
        type Row = { id: string; variants?: { id: string }[]; availability: unknown };
        const existing = settings.body as {
          options: { models: Row[] };
          nextTurnModelAvailability: unknown;
        };
        const initial = creation.body as {
          models: Row[];
          defaults: { modelAvailability: unknown };
        };
        for (const projected of [existing.options.models, initial.models]) {
          const retainedModels = Math.min(modelCount, modelLimit);
          expect.soft(projected).toHaveLength(retainedModels);
          expect.soft(projected.at(-1)?.id).toBe(`model-${retainedModels - 1}`);
          expect.soft(projected[0]?.variants ?? []).toHaveLength(Math.min(variantCount, 128));
          expect
            .soft(projected[0]?.availability)
            .toEqual(
              modelCount > modelLimit || variantCount > 128
                ? { available: false, reason: "model-unverified" }
                : availability,
            );
        }
        expect(existing.nextTurnModelAvailability).toEqual(unavailable);
        expect(initial.defaults.modelAvailability).toEqual(unavailable);
      },
    );
  },
);

it("forwards Devin's preferred effort and tier on create and allows turning Fast off on resume", async () => {
  expect(
    await service.localRequest("/managed/create", {
      agent: "devin",
      bootId,
      requestId: randomUUID(),
      workspaceId: "workspace",
      prompt: "sample",
      model: "opus",
      effort: "high",
      serviceTierId: "fast",
    }),
  ).toMatchObject({ status: 200 });
  expect(runtime).toHaveBeenCalledWith(
    expect.objectContaining({
      operation: "provider-create",
      agent: "devin",
      model: "opus",
      effort: "high",
      serviceTier: "fast",
    }),
  );
  expect(
    await service.localRequest("/managed/action", {
      operation: "settings",
      agent: "devin",
      bootId,
      requestId: randomUUID(),
      sessionId: "devin-session",
      expectedRevision: 4,
      serviceTierId: null,
    }),
  ).toMatchObject({ status: 200 });
  expect(runtime).toHaveBeenCalledWith(
    expect.objectContaining({ operation: "settings", expectedRevision: 4, serviceTier: null }),
  );
});

it("uses the same registered create path for Codex without dispatching invalid creation requests", async () => {
  const request = { bootId, workspaceId: "workspace" };
  expect(await service.localRequest("/managed/options?agent=codex")).toMatchObject({
    status: 200,
    body: { provider: sessionProviderCapabilities("codex") },
  });
  expect(
    await service.localRequest("/managed/create", {
      ...request,
      agent: "devin",
      requestId: randomUUID(),
    }),
  ).toMatchObject({ status: 400, body: { error: "missing_prompt" } });
  expect(
    await service.localRequest("/managed/create", {
      ...request,
      workspaceId: "unknown",
      requestId: randomUUID(),
    }),
  ).toMatchObject({ status: 403, body: { error: "workspace_not_authorized" } });
  expect(
    await service.localRequest("/managed/create", {
      ...request,
      requestId: randomUUID(),
      model: "gpt-6.1-sol",
      serviceTierId: "priority",
    }),
  ).toMatchObject({ status: 200, body: { accepted: true } });
  const dispatched = runtime.mock.calls
    .map(([params]) => params as Record<string, unknown>)
    .filter(({ operation }) => operation === "provider-create");
  expect(dispatched).toEqual([
    expect.objectContaining({
      agent: "codex",
      workspaceId: "workspace",
      policyId: "workspace-write-on-request",
      model: "gpt-6.1-sol",
      serviceTier: "priority",
    }),
  ]);
  expect(dispatched[0]).not.toHaveProperty("prompt");
});

// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createWebControlState, WebAccessService } from "./service";
import { projectManagedModels } from "../../../../../packages/backend/src/agents/codex/codex-managed-models";
import { approveLegacyBrowser } from "./legacy-pairing-fixture";

describe("Codex conversation controls", () => {
  let service: WebAccessService;
  let control: ReturnType<typeof createWebControlState>;
  let dataDir: string;
  let workspaceDir: string;
  let origin: string;
  let usageMode: "live" | "empty" | "error";
  let collaborationModesAvailable: boolean;
  let collaborationModeWritable: boolean;
  const runtime = vi.fn(async (input: unknown): Promise<unknown> => {
    const params = input as Record<string, unknown>;
    if (params.operation === "catalog")
      return {
        sessions: [{ id: "session", agent: "codex", workspace_id: "workspace" }],
      };
    if (params.operation === "capabilities")
      return {
        sessionId: "session",
        workspaceId: "workspace",
        executionMode: "codex-managed",
        features: Object.fromEntries(
          [
            "send",
            "settings",
            "goal-set",
            "goal-pause",
            "goal-resume",
            "goal-clear",
            "context",
          ].map((name) => [name, { available: true }]),
        ),
      };
    if (params.operation === "live")
      return {
        sessionId: "session",
        workspaceId: "workspace",
        executionMode: "codex-managed",
        status: "idle",
        revision: 7,
        runtimeBootId: "runtime",
        sendEnabled: true,
        approvals: [],
      };
    if (params.operation === "settings-state")
      return {
        available: true,
        executionMode: "codex-managed",
        status: "idle",
        revision: 7,
        ...(params.includeHistorical === true && {
          historicalSettings: { modelId: "last-model", effort: "xhigh", path: "must-not-leak" },
          historicalUsage: {
            available: true,
            state: "stale",
            historical: true,
            usedTokens: 75000,
            contextWindow: 250000,
            updatedAt: "2026-09-26T00:00:00Z",
            path: "must-not-leak",
          },
        }),
        collaborationModes: collaborationModesAvailable
          ? [
              { id: "default", name: "Default" },
              { id: "plan", name: "Plan", native: "must-not-leak" },
              { id: "unsafe", name: "Unsafe" },
            ]
          : [],
        settings: {
          selected: {
            model: "model-a",
            effort: "medium",
            mode: "plan",
            serviceTier: "standard",
            native: "must-not-leak",
          },
          applicationStatus: "pending",
          current: {
            model: "model-a",
            effort: "high",
            mode: "default",
            serviceTier: "fast",
            policyId: "workspace",
          },
          defaults: { model: "model-a", effort: "medium", serviceTier: "standard" },
          writable: {
            model: true,
            effort: true,
            mode: collaborationModeWritable,
            serviceTier: true,
            policy: true,
          },
        },
        models: [
          {
            id: "model-a",
            name: "Model A",
            efforts: ["medium", "high"],
            defaultEffort: "medium",
            serviceTiers: ["standard", "fast", "priority"],
          },
        ],
        policies: [{ id: "workspace", name: "Workspace", native: { unsafe: true } }],
        serviceTiers: [
          { id: "standard", name: "Standard" },
          { id: "fast", name: "Fast", description: "Host-provided description" },
        ],
        native: { rpc: "must-not-leak" },
      };
    if (params.operation === "usage") {
      if (usageMode === "error") throw new Error("fixture usage read failed");
      if (usageMode === "empty") return { available: true, state: "stale" };
      return {
        available: true,
        revision: 7,
        tokenUsage: {
          total: { totalTokens: 12000 },
          last: { totalTokens: 3000 },
          modelContextWindow: 48000,
        },
        updatedAt: "2026-09-27T00:00:00Z",
      };
    }
    if (params.operation === "goal")
      return {
        available: true,
        revision: 7,
        goal: {
          objective: "Finish the safe fixture",
          status: "active",
          tokenBudget: 5000,
          tokensUsed: 100,
          timeUsedSeconds: 2,
          internal: "hidden",
        },
      };
    if (params.operation === "resources")
      return {
        revision: 7,
        skills: [{ id: "skill-safe", name: "Safe skill", path: "/private/skill" }],
        plugins: [{ id: "plugin-safe", name: "Safe plugin" }],
        apps: [{ id: "app-safe", name: "Safe app", available: false, reason: "signed_out" }],
        contextReferences: { supportedTypes: ["computerPath", "skill"] },
      };
    return {
      accepted: true,
      requestId: params.requestId,
      ...(params.operation === "settings" && {
        sessionId: params.sessionId,
        runtimeBootId: params.runtimeBootId,
      }),
    };
  });

  async function browser() {
    let cookie = "";
    let csrf = "";
    let bootId = "";
    const api = async (path: string, body?: unknown) => {
      const response = await fetch(`${origin}/api/web/v1/${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          ...(cookie ? { Cookie: cookie } : {}),
          ...(body === undefined
            ? {}
            : {
                Origin: origin,
                "Content-Type": "application/json",
                "X-CSRF-Token": csrf,
                "X-AgentKib-Protocol": "2",
              }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      cookie ||= response.headers.get("set-cookie")?.split(";")[0] ?? "";
      const data = await response.json();
      csrf ||= data.csrfToken ?? "";
      bootId ||= data.bootId ?? "";
      return { response, data };
    };
    await api("access");
    return {
      api,
      get bootId() {
        return bootId;
      },
      get cookie() {
        return cookie;
      },
    };
  }

  beforeEach(async () => {
    runtime.mockClear();
    usageMode = "live";
    collaborationModesAvailable = true;
    collaborationModeWritable = true;
    dataDir = await mkdtemp(join(tmpdir(), "agentkib-conversation-controls-"));
    workspaceDir = join(dataDir, "workspace");
    await mkdir(join(workspaceDir, "src"), { recursive: true });
    await writeFile(join(workspaceDir, "fixture.txt"), "safe fixture");
    await writeFile(join(workspaceDir, "src", "nested.txt"), "nested fixture");
    const listener = createServer();
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const port = (listener.address() as { port: number }).port;
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    origin = `http://127.0.0.1:${port}`;
    control = createWebControlState();
    service = new WebAccessService({
      dataDir,
      staticDir: dataDir,
      runtimeRequest: runtime,
      workspaceRequest: async () => [{ id: "workspace", name: "Workspace", path: workspaceDir }],
      verifiedCodex: true,
      sharedControl: control,
    });
    await service.initialize();
    await service.request({
      operation: "configure",
      enabled: true,
      port,
      externalOrigin: "",
      experimentalEnabled: true,
      allowedWorkspaceIds: ["workspace"],
    });
  });

  afterEach(async () => {
    await service.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  });

  async function fullBrowser() {
    const client = await browser();
    const code = (await service.request({ operation: "generate-code" })).code!.value;
    const paired = await client.api("pair", { code, name: "Phone" });
    expect(paired.response.status).toBe(200);
    return client;
  }

  it("projects native tier names and descriptions from the managed settings catalog", async () => {
    const paired = await fullBrowser();
    const read = runtime.getMockImplementation()!;
    const tier = { id: "priority", name: "Native Fast", description: "Native speed description" };
    await runtime.withImplementation(
      async (raw) => {
        const result = await read(raw);
        if ((raw as { operation: string }).operation !== "settings-state") return result;
        return {
          ...(result as object),
          serviceTiers: [],
          models: projectManagedModels({
            data: [{ model: "model-a", displayName: "Native Model A", serviceTiers: [tier] }],
          }),
        };
      },
      async () => {
        const { response, data } = await paired.api("managed/settings?sessionId=session");
        expect(response.status).toBe(200);
        expect(data.options.models).toMatchObject([
          { id: "model-a", name: "Native Model A", serviceTierIds: ["priority"] },
        ]);
        expect(data.options.serviceTiers).toEqual([tier]);
      },
    );
  });

  it.each(["empty", "error"] as const)(
    "projects history when the live usage read is %s",
    async (mode) => {
      usageMode = mode;
      const client = await fullBrowser();
      const settings = await client.api("codex/session-settings?sessionId=session");
      expect(settings.response.status).toBe(200);
      expect(settings.data.historicalSettings).toEqual({ modelId: "last-model", effort: "xhigh" });
      expect(settings.data.usage).toEqual({
        available: true,
        state: "stale",
        historical: true,
        usedTokens: 75000,
        contextWindow: 250000,
        updatedAt: "2026-09-26T00:00:00Z",
      });
      expect((await client.api("codex/session-settings?sessionId=outside")).response.status).toBe(
        403,
      );
    },
  );

  it("projects settings, usage and goals without native objects", async () => {
    const client = await fullBrowser();
    const settings = await client.api("codex/session-settings?sessionId=session");
    expect(settings.data).toMatchObject({
      sessionId: "session",
      revision: 7,
      selected: { modelId: "model-a", effort: "medium", mode: "plan", serviceTierId: "standard" },
      historicalSettings: { modelId: "last-model", effort: "xhigh" },
      applicationStatus: "pending",
      current: { modelId: "model-a", serviceTierId: "fast", policyId: "workspace" },
      defaults: { modelId: "model-a", effort: "medium", serviceTierId: "standard" },
      usage: { usedTokens: 3000, totalTokens: 12000, contextWindow: 48000, percent: 6.25 },
    });
    expect(settings.data.usage).not.toHaveProperty("historical");
    expect(settings.data.options.collaborationModes).toEqual([
      { id: "default", name: "Default" },
      { id: "plan", name: "Plan" },
    ]);
    expect(settings.data.options.models[0].serviceTierIds).toEqual([
      "standard",
      "fast",
      "priority",
    ]);
    expect(settings.data.options.serviceTiers).toEqual([
      { id: "standard", name: "Standard" },
      { id: "fast", name: "Fast", description: "Host-provided description" },
      { id: "priority", name: "Fast" },
    ]);
    expect(JSON.stringify(settings.data)).not.toContain("must-not-leak");
    expect(JSON.stringify(settings.data)).not.toContain("unsafe");

    const goals = await client.api("codex/goals?sessionId=session");
    expect(goals.data).toMatchObject({
      available: true,
      revision: 7,
      goal: {
        objective: "Finish the safe fixture",
        status: "active",
        tokenBudget: 5000,
        elapsedMs: 2000,
      },
      actions: { set: { available: true }, resume: { available: true } },
    });
    expect(JSON.stringify(goals.data)).not.toContain("internal");
  });

  it("validates setting ids and dispatches only the public projection", async () => {
    const client = await fullBrowser();
    const result = await client.api("codex/settings", {
      bootId: client.bootId,
      requestId: randomUUID(),
      sessionId: "session",
      expectedRevision: 7,
      model: "model-a",
      effort: "high",
      policyId: "workspace",
      serviceTierId: "fast",
      sandbox: { writableRoots: ["/"] },
      nativeRpc: { method: "danger" },
    });
    expect(result.response.status).toBe(200);
    const dispatched = runtime.mock.calls.find(
      ([value]) => (value as Record<string, unknown>).operation === "settings",
    )![0] as Record<string, unknown>;
    expect(dispatched).toMatchObject({
      model: "model-a",
      effort: "high",
      policyId: "workspace",
      serviceTier: "fast",
    });
    expect(dispatched).not.toHaveProperty("sandbox");
    expect(dispatched).not.toHaveProperty("nativeRpc");
    expect(dispatched).not.toHaveProperty("serviceTierId");
  });

  it("isolates settings to their session without releasing another session's mutation", async () => {
    const client = await fullBrowser();
    const normal = runtime.getMockImplementation()!;
    let releasePreflight!: () => void;
    const preflight = new Promise<void>((resolve) => {
      releasePreflight = resolve;
    });
    let finishSettings!: (value: unknown) => void;
    const settings = new Promise((resolve) => {
      finishSettings = resolve;
    });
    let finishSend!: (value: unknown) => void;
    const send = new Promise((resolve) => {
      finishSend = resolve;
    });
    const requestId = randomUUID();
    const input = {
      bootId: client.bootId,
      requestId,
      sessionId: "session",
      expectedRevision: 7,
      effort: "high",
    };
    runtime.mockImplementation(async (raw) => {
      const params = raw as { operation: string; sessionId?: string };
      if (params.operation === "catalog")
        return {
          sessions: [
            { id: "session", agent: "codex", workspace_id: "workspace" },
            { id: "other", agent: "codex", workspace_id: "workspace" },
          ],
        };
      if (params.operation === "settings-state" && params.sessionId === "session") await preflight;
      if (params.operation === "settings" && params.sessionId === "session") return settings;
      if (params.operation === "send" && params.sessionId === "other") return send;
      return normal(raw);
    });
    const held = client.api("codex/settings", input);
    try {
      await vi.waitFor(() =>
        expect(runtime).toHaveBeenCalledWith(
          expect.objectContaining({ operation: "settings-state", sessionId: "session" }),
        ),
      );
      expect((await client.api("live?sessionId=other")).response.status).toBe(200);
      const same = await client.api("codex/settings", { ...input, requestId: randomUUID() });
      expect(same.data).toMatchObject({
        error: "operation_busy",
        controlOutcome: "not-dispatched",
      });
      expect(
        (
          await client.api("codex/settings", {
            ...input,
            requestId: randomUUID(),
            sessionId: "other",
          })
        ).response.status,
      ).toBe(200);
      releasePreflight();
      await vi.waitFor(() =>
        expect(runtime).toHaveBeenCalledWith(
          expect.objectContaining({ operation: "settings", sessionId: "session", requestId }),
        ),
      );
      const duplicate = await client.api("codex/settings", input);
      expect(duplicate.data).toMatchObject({ error: "outcome_unknown", controlOutcome: "unknown" });
      const sendRequestId = randomUUID();
      const sent = client.api("send", {
        ...input,
        requestId: sendRequestId,
        sessionId: "other",
        text: "another session",
      });
      await vi.waitFor(() =>
        expect(runtime).toHaveBeenCalledWith(
          expect.objectContaining({
            operation: "send",
            sessionId: "other",
            requestId: sendRequestId,
          }),
        ),
      );
      finishSettings({ accepted: true, requestId, sessionId: "session", runtimeBootId: "runtime" });
      expect((await held).response.status).toBe(200);
      const liveDuringSend = await client.api("live?sessionId=other");
      expect(liveDuringSend.response.status).toBe(200);
      expect(liveDuringSend.data).toMatchObject({ revision: 7, sendEnabled: true });
      const concurrent = await client.api("send", {
        ...input,
        requestId: randomUUID(),
        sessionId: "other",
        text: "next message",
      });
      expect(concurrent.data).toMatchObject({
        error: "operation_busy",
        controlOutcome: "not-dispatched",
      });
      expect((await client.api("live?sessionId=session")).response.status).toBe(200);
      finishSend({ accepted: true, requestId: sendRequestId });
      expect((await sent).response.status).toBe(200);
      expect((await client.api("live?sessionId=other")).response.status).toBe(200);
      expect(
        runtime.mock.calls.filter(
          ([raw]) =>
            (raw as { operation: string; sessionId: string }).operation === "settings" &&
            (raw as { operation: string; sessionId: string }).sessionId === "session",
        ),
      ).toHaveLength(1);
    } finally {
      releasePreflight();
      finishSettings({ accepted: false });
      finishSend({ accepted: false });
      await held;
      runtime.mockImplementation(normal);
    }
  });

  it.each([
    ["accepted", { accepted: true }, true],
    ["not dispatched", { accepted: false, controlOutcome: "not-dispatched" }, true],
    ["wrong runtime", { accepted: true, runtimeBootId: "stale-runtime" }, false],
    ["wrong session", { accepted: true, sessionId: "other-session" }, false],
    ["wrong request", { accepted: true, requestId: "other-request" }, false],
    ["unknown", { accepted: false, controlOutcome: "unknown" }, false],
  ])(
    "settles a settings fence after the client times out only with a matching result (%s)",
    async (_label, result, settles) => {
      const client = await fullBrowser();
      const requestId = randomUUID();
      let finish!: (value: unknown) => void;
      let settingsStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        settingsStarted = resolve;
      });
      const normal = runtime.getMockImplementation()!;
      runtime.mockImplementation((input) =>
        (input as { operation: string }).operation === "settings"
          ? new Promise((resolve) => {
              finish = resolve;
              settingsStarted();
            })
          : normal(input),
      );
      try {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const pending = client.api("codex/settings", {
          bootId: client.bootId,
          requestId,
          sessionId: "session",
          expectedRevision: 7,
          policyId: "workspace",
        });
        await started;
        await vi.advanceTimersByTimeAsync(20_000);
        const timeout = await pending;
        expect(timeout.response.status).toBe(504);
        expect(timeout.data).toMatchObject({ error: "outcome_unknown", controlOutcome: "unknown" });
        finish({ requestId, sessionId: "session", runtimeBootId: "runtime", ...result });
        await new Promise<void>((resolve) => setImmediate(resolve));
        const live = await client.api("live?sessionId=session");
        expect(live.response.status).toBe(200);
        expect(live.data).toMatchObject({ status: "idle", sendEnabled: true });
        runtime.mockImplementation(normal);
        const second = await client.api("codex/settings", {
          bootId: client.bootId,
          requestId: randomUUID(),
          sessionId: "session",
          expectedRevision: 7,
          policyId: "workspace",
        });
        expect(second.response.status).toBe(200);
        expect(control.receiptObservation.get(requestId) === undefined).toBe(settles);
        expect(
          runtime.mock.calls.filter(
            ([input]) => (input as { operation: string }).operation === "settings",
          ),
        ).toHaveLength(2);
      } finally {
        runtime.mockImplementation(normal);
        vi.useRealTimers();
      }
    },
  );

  it("takes a Codex model only by its exact id", async () => {
    // Claude's `/model` matching (any case, full model ID) is not applied to Codex.
    const client = await fullBrowser();
    const result = await client.api("codex/settings", {
      bootId: client.bootId,
      requestId: randomUUID(),
      sessionId: "session",
      expectedRevision: 7,
      model: "MODEL-A",
    });
    expect(result.response.status).toBe(400);
    expect(result.data).toMatchObject({ error: "unsupported_model" });
    expect(
      runtime.mock.calls.some(
        ([value]) => (value as Record<string, unknown>).operation === "settings",
      ),
    ).toBe(false);
  });

  it.each([
    [{ serviceTierId: "fast" }, { serviceTier: "fast" }],
    [{ serviceTierId: null }, { serviceTier: null }],
    [{ effort: null }, { effort: null }],
  ])("forwards only the explicit model control fields in %j", async (fields, expected) => {
    const client = await fullBrowser();
    const result = await client.api("codex/settings", {
      bootId: client.bootId,
      requestId: randomUUID(),
      sessionId: "session",
      expectedRevision: 7,
      ...fields,
    });
    expect(result.response.status).toBe(200);
    const dispatched = runtime.mock.calls.find(
      ([value]) => (value as Record<string, unknown>).operation === "settings",
    )![0] as Record<string, unknown>;
    expect(dispatched).toMatchObject(expected);
    for (const field of ["model", "effort", "serviceTier", "mode", "policyId", "resetDefaults"])
      if (!(field in expected)) expect(dispatched).not.toHaveProperty(field);
  });

  it("dispatches goal changes through the normal request fence", async () => {
    const client = await fullBrowser();
    const requestId = randomUUID();
    const result = await client.api("codex/goal-set", {
      bootId: client.bootId,
      requestId,
      sessionId: "session",
      expectedRevision: 7,
      objective: "Complete the isolated fixture",
      tokenBudget: 4000,
      nativeGoal: { command: "hidden" },
    });
    expect(result.response.status).toBe(200);
    const dispatched = runtime.mock.calls.find(
      ([value]) => (value as Record<string, unknown>).operation === "goal-set",
    )![0] as Record<string, unknown>;
    expect(dispatched).toMatchObject({
      requestId,
      goal: { objective: "Complete the isolated fixture", tokenBudget: 4000 },
      expectedRevision: 7,
    });
    expect(dispatched).not.toHaveProperty("nativeGoal");
    expect(
      (
        await client.api("codex/goal-set", {
          bootId: client.bootId,
          requestId,
          sessionId: "session",
          expectedRevision: 7,
          objective: "Duplicate",
        })
      ).response.status,
    ).toBe(409);
  });

  it("preserves explicit goal update intent and null budget without accepting native status", async () => {
    const client = await fullBrowser();
    const result = await client.api("codex/goal-set", {
      bootId: client.bootId,
      requestId: randomUUID(),
      sessionId: "session",
      expectedRevision: 7,
      objective: "Edit without restarting",
      intent: "update",
      tokenBudget: null,
      status: "active",
    });
    expect(result.response.status).toBe(200);
    const dispatched = runtime.mock.calls.find(
      ([value]) => (value as Record<string, unknown>).operation === "goal-set",
    )![0] as Record<string, unknown>;
    expect(dispatched.goal).toEqual({
      objective: "Edit without restarting",
      intent: "update",
      tokenBudget: null,
    });
    const invalid = await client.api("codex/goal-set", {
      bootId: client.bootId,
      requestId: randomUUID(),
      sessionId: "session",
      expectedRevision: 7,
      objective: "test",
      intent: "arbitrary-rpc",
    });
    expect(invalid.response.status).toBe(400);
    expect(invalid.data.error).toBe("invalid_goal_intent");
  });

  it("allows only native listed collaboration modes", async () => {
    const client = await fullBrowser();
    const action = { bootId: client.bootId, sessionId: "session", expectedRevision: 7 };
    expect(
      (await client.api("codex/settings", { ...action, requestId: randomUUID(), mode: "plan" }))
        .response.status,
    ).toBe(200);
    expect(
      (await client.api("codex/settings", { ...action, requestId: randomUUID(), mode: "custom" }))
        .response.status,
    ).toBe(400);
  });

  it("forwards an explicit mode clear without a catalog using full access and the current revision", async () => {
    collaborationModesAvailable = false;
    const limited = await browser();
    await approveLegacyBrowser(service, limited.cookie, {
      send: true,
      settings: true,
      advancedControl: true,
    });
    const client = await fullBrowser();
    const clear = (target: typeof client, expectedRevision = 7) =>
      target.api("codex/settings", {
        bootId: target.bootId,
        sessionId: "session",
        requestId: randomUUID(),
        expectedRevision,
        mode: null,
      });
    expect((await clear(limited)).response.status).toBe(403);
    expect((await clear(client, 6)).response.status).toBe(409);
    collaborationModeWritable = false;
    const unavailable = await clear(client);
    expect(unavailable.response.status).toBe(409);
    expect(unavailable.data.error).toBe("setting_unavailable");
    collaborationModeWritable = true;
    expect((await clear(client)).response.status).toBe(200);

    const mutations = runtime.mock.calls
      .map(([value]) => value as Record<string, unknown>)
      .filter(({ operation }) => operation === "settings" || operation === "send");
    expect(mutations).toHaveLength(1);
    expect(mutations[0]).toMatchObject({ operation: "settings", mode: null, expectedRevision: 7 });
    for (const field of [
      "model",
      "effort",
      "serviceTier",
      "policyId",
      "permissionMode",
      "resetDefaults",
    ])
      expect(mutations[0]).not.toHaveProperty(field);
  });

  it("uses opaque resource ids and resolves them again before send", async () => {
    const client = await fullBrowser();
    const options = await client.api("codex/context-options?sessionId=session");
    expect(options.data.resources).toHaveLength(5);
    expect(JSON.stringify(options.data)).not.toContain("/private/skill");
    expect(JSON.stringify(options.data)).not.toContain("/etc/passwd");
    expect(
      options.data.resources.every((resource: { id: string }) =>
        /^[a-f0-9]{64}$/.test(resource.id),
      ),
    ).toBe(true);

    const skill = options.data.resources.find(
      (resource: { kind: string }) => resource.kind === "skill",
    );
    const file = options.data.resources.find(
      (resource: { name: string }) => resource.name === "fixture.txt",
    );
    const resourcesOnly = await client.api("send", {
      bootId: client.bootId,
      requestId: randomUUID(),
      sessionId: "session",
      expectedRevision: 7,
      text: "  ",
      resourceIds: [skill.id, file.id],
    });
    expect(resourcesOnly.response.status).toBe(400);
    expect(resourcesOnly.data.error).toBe("invalid_text");
    expect(
      runtime.mock.calls.some(([value]) => (value as Record<string, unknown>).operation === "send"),
    ).toBe(false);
    const sent = await client.api("send", {
      bootId: client.bootId,
      requestId: randomUUID(),
      sessionId: "session",
      expectedRevision: 7,
      text: "Use these",
      resourceIds: [skill.id, file.id],
      resourceRefs: [{ kind: "file", relativePath: "/etc/passwd" }],
    });
    expect(sent.response.status).toBe(200);
    const dispatched = runtime.mock.calls.find(
      ([value]) => (value as Record<string, unknown>).operation === "send",
    )![0] as Record<string, unknown>;
    expect(dispatched.resourceRefs).toEqual([
      { kind: "skill", id: "skill-safe" },
      { kind: "file", relativePath: "fixture.txt" },
    ]);
    expect(JSON.stringify(dispatched)).not.toContain("/etc/passwd");

    const directory = options.data.resources.find(
      (resource: { name: string }) => resource.name === "src",
    );
    const nested = await client.api(
      `codex/context-options?sessionId=session&directoryId=${encodeURIComponent(directory.navigationId)}`,
    );
    expect(nested.data.resources).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "nested.txt", kind: "file" })]),
    );

    const unavailable = options.data.resources.find(
      (resource: { kind: string }) => resource.kind === "app",
    );
    expect(
      (
        await client.api("send", {
          bootId: client.bootId,
          requestId: randomUUID(),
          sessionId: "session",
          expectedRevision: 7,
          text: "Unavailable app",
          resourceIds: [unavailable.id],
        })
      ).response.status,
    ).toBe(409);
  });

  it("rejects changed and deleted file candidates at dispatch time", async () => {
    const client = await fullBrowser();
    const before = await client.api("codex/context-options?sessionId=session");
    const file = before.data.resources.find(
      (resource: { name: string }) => resource.name === "fixture.txt",
    );
    await writeFile(join(workspaceDir, "fixture.txt"), "changed fixture");
    expect(
      (
        await client.api("send", {
          bootId: client.bootId,
          requestId: randomUUID(),
          sessionId: "session",
          expectedRevision: 7,
          text: "Changed",
          resourceIds: [file.id],
        })
      ).response.status,
    ).toBe(409);

    const after = await client.api("codex/context-options?sessionId=session");
    const changed = after.data.resources.find(
      (resource: { name: string }) => resource.name === "fixture.txt",
    );
    await unlink(join(workspaceDir, "fixture.txt"));
    expect(
      (
        await client.api("send", {
          bootId: client.bootId,
          requestId: randomUUID(),
          sessionId: "session",
          expectedRevision: 7,
          text: "Deleted",
          resourceIds: [changed.id],
        })
      ).response.status,
    ).toBe(404);
  });

  it("keeps the new surfaces unavailable to legacy grants", async () => {
    const client = await browser();
    await approveLegacyBrowser(service, client.cookie, {
      send: true,
      settings: true,
      advancedControl: true,
    });
    expect((await client.api("codex/session-settings?sessionId=session")).response.status).toBe(
      403,
    );
    expect((await client.api("codex/goals?sessionId=session")).response.status).toBe(403);
    expect((await client.api("codex/context-options?sessionId=session")).response.status).toBe(403);
    expect(
      (
        await client.api("codex/goal-set", {
          bootId: client.bootId,
          requestId: randomUUID(),
          sessionId: "session",
          expectedRevision: 7,
          objective: "not allowed",
        })
      ).response.status,
    ).toBe(403);
  });
});

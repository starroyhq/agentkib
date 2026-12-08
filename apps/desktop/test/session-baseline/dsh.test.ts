// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DSH_BRIDGE_PATHS,
  DSH_BRIDGE_PLUGIN_VERSION,
  DSH_BRIDGE_PROTOCOL,
  RUNTIME_METHODS,
  sessionRouteMessageLimit,
  type DshBridgeCommand,
  type DshBridgeDiscovery,
  type DshBridgeInteraction,
  type DshBridgeServices,
  type DshBridgeSessionState,
} from "@agentkib/runtime-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DshBridge } from "../../../../packages/backend/src/agents/dsh/dsh-bridge";
import { DshManagedRuntime } from "../../../../packages/backend/src/agents/dsh/dsh-managed-runtime";
import { DshSessionProvider } from "../../../../packages/backend/src/agents/dsh/session-provider";
import {
  claimManagedCommand,
  finishManagedCommand,
} from "../../../../packages/backend/src/managed-ledger";
import { BackendStore } from "../../../../packages/backend/src/store";
import { WebReadRequests } from "../../../../packages/backend/src/web-read";
import { discover, post } from "../../../../packages/dsh-bridge-plugin/client.js";
import { startBackend, startHost, type Rpc } from "./harness";

const agent = "deepseek-harness";
const nativeId = "session-baseline";
const model = "deepseek/deepseek-chat";
const reasoner = "deepseek/deepseek-reasoner";
const turn = 3;
const turnId = "dsh-turn-3";

async function startFakePlugin(agentkibHome: string, workspace: string, pid = process.pid) {
  const discovery = await vi.waitFor(async () => {
    const [entry] = (await discover([agentkibHome])) as DshBridgeDiscovery[];
    if (!entry) throw new Error("DSH bridge is not listening");
    return entry;
  });
  const services: DshBridgeServices = {
    sessionController: true,
    sessionQuery: false,
    turnScopedCancel: true,
    approvals: true,
    questions: true,
    modelCatalog: true,
    sessionModelSelection: true,
    createModelSelection: true,
    commands: true,
    permissions: true,
  };
  const runtimeId = randomUUID();
  const { token } = (await post(discovery.socketPath, DSH_BRIDGE_PATHS.register, {
    key: discovery.key,
    protocol: DSH_BRIDGE_PROTOCOL,
    pluginVersion: DSH_BRIDGE_PLUGIN_VERSION,
    dshVersion: "0.2.1-rc.5",
    runtimeId,
    pid,
    services,
  })) as { token: string };
  const selection = { provider: "deepseek", model: "deepseek-chat", reasoningEffort: "low" };
  const options = [
    { value: "workspace-write", name: "Workspace write", description: null },
    { value: "read-only", name: "Read only", description: null },
  ];
  let selected = { ...selection };
  let policy = "workspace-write";
  let interactions: DshBridgeInteraction[] = [];
  const commands: DshBridgeCommand[] = [];
  let promptGate: Promise<void> | undefined;
  const idleState = (sessionId: string): DshBridgeSessionState => ({
    sessionId,
    live: true,
    status: "idle",
    turn: null,
    cursor: -1,
    queue: [],
    streamText: "",
    streamTruncated: false,
    pending: 0,
    activity: null,
    goal: null,
  });
  const sessions = new Map([[nativeId, idleState(nativeId)]]);
  const stateFor = (sessionId: string) => {
    const state = sessions.get(sessionId);
    if (!state) throw new Error("Unknown fake DSH session: " + sessionId);
    return state;
  };
  const report = (extra: Record<string, unknown>) =>
    post(discovery.socketPath, DSH_BRIDGE_PATHS.report, { token, ...extra });
  const list = () =>
    [...sessions.keys()].map((sessionId) => ({
      sessionId,
      cwd: workspace,
      title: sessionId === nativeId ? "DSH baseline" : null,
      updatedAt: 1_700_000_000_000,
      running: false,
      live: true,
      blank: sessionId !== nativeId,
      parentSessionId: null,
      origin: null,
    }));
  await report({
    sessions: list(),
    states: [stateFor(nativeId)],
    commands: [
      { name: "permission", description: "Permission preset", hint: null, attachments: false },
    ],
  });

  // Model just the private plugin protocol. The real Host, RPC dispatcher, registry and
  // bridge translate the requests and persist receipts before the fake sees each command.
  async function execute(command: DshBridgeCommand) {
    // A post-turn history read checks quota independently of the control request.
    if (command.type !== "history") commands.push(command);
    switch (command.type) {
      case "create": {
        const state = idleState(command.sessionId);
        sessions.set(command.sessionId, state);
        await report({ sessions: list(), states: [state] });
        return {
          sessionId: command.sessionId,
          ...(command.modelSelection ? { selected: command.modelSelection } : {}),
        };
      }
      case "prompt": {
        const gate = promptGate;
        promptGate = undefined;
        if (gate) await gate;
        const state = stateFor(command.sessionId);
        if (state.status === "idle") {
          state.status = "running";
          state.turn = turn;
        } else {
          state.queue.push({
            id: "submission-" + state.queue.length,
            placement: command.mode === "steer" ? "steering" : "queued",
            text: command.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
            images: 0,
            rpcId: command.requestId,
          });
        }
        await report({ states: [state] });
        return { sessionId: command.sessionId };
      }
      case "cancel-turn": {
        const state = stateFor(command.sessionId);
        state.status = "idle";
        state.turn = null;
        state.queue = [];
        await report({ states: [state] });
        return { sessionId: command.sessionId, turn: command.turn, accepted: true };
      }
      case "answer":
        if (!interactions.some((item) => item.id === command.interactionId))
          return { found: false };
        interactions = interactions.filter((item) => item.id !== command.interactionId);
        await report({ interactions });
        return { found: true, settled: true };
      case "history":
        return {
          sessionId: command.sessionId,
          cwd: workspace,
          createdAt: null,
          cursor: -1,
          records: [],
          nextBefore: null,
        };
      case "models":
        return {
          models: [
            { model: "deepseek-chat", name: "DeepSeek Chat" },
            { model: "deepseek-reasoner", name: "DeepSeek Reasoner" },
          ].map((entry) => ({
            ...entry,
            provider: "deepseek",
            providerName: "DeepSeek",
            efforts: [
              { id: "low", name: "Low" },
              { id: "high", name: "High" },
            ],
            defaultEffort: "low",
          })),
          default: selection,
          selected: command.sessionId ? selected : null,
        };
      case "permissions":
        return { options, current: policy };
      case "command":
        policy = command.line.slice("/permission ".length);
        return { matched: true, running: false, ok: true, text: "" };
      case "selectModel":
        selected = {
          provider: command.provider,
          model: command.model,
          reasoningEffort: command.reasoningEffort ?? "low",
        };
        return { selected };
      default:
        throw new Error("Unexpected DSH bridge command: " + command.type);
    }
  }
  const abort = new AbortController();
  const pollOptions = { signal: abort.signal, timeoutMs: 30_000 };
  let pollError: unknown;
  const polling = (async () => {
    while (!abort.signal.aborted) {
      const { commands: pending } = (await post(
        discovery.socketPath,
        DSH_BRIDGE_PATHS.poll,
        { token },
        pollOptions,
      )) as { commands: DshBridgeCommand[] };
      for (const command of pending) {
        const value = await execute(command);
        await post(discovery.socketPath, DSH_BRIDGE_PATHS.result, {
          token,
          commandId: command.commandId,
          ok: true,
          value,
        });
      }
    }
  })().catch((error: unknown) => {
    if (!abort.signal.aborted) pollError = error;
  });
  return {
    runtimeId,
    enableLeadTools: () => report({ services: { ...services, leadTools: true } }),
    async sendWorkerTask(worker: string, text: string) {
      const reply = (await post(discovery.socketPath, DSH_BRIDGE_PATHS.leadCall, {
        token,
        sessionId: nativeId,
        name: "worker_send",
        input: { worker, text },
      })) as { text: string };
      return JSON.parse(reply.text);
    },
    commandCount: () => commands.length,
    drainCommands: () => commands.splice(0).map(({ commandId: _commandId, ...command }) => command),
    holdNextPrompt() {
      const { promise, resolve } = Promise.withResolvers<void>();
      promptGate = promise;
      return resolve;
    },
    async interact(interaction: DshBridgeInteraction) {
      const state = stateFor(interaction.sessionId);
      state.status = "running";
      state.turn = turn;
      interactions = [interaction];
      await report({ states: [state], interactions });
    },
    async close() {
      abort.abort();
      await polling;
      if (pollError) throw pollError;
    },
  };
}

it.skipIf(process.platform !== "darwin")(
  "starts background DSH on session creation despite the obsolete disabled preference",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "ak-baseline-dsh-start-")));
    const workspace = join(root, "workspace");
    const data = join(root, "data");
    const agentkibHome = join(root, ".agentkib");
    const launcher = join(root, "fake-dsh");
    const preferences = join(data, "preferences.json");
    const savedPreferences = JSON.stringify({
      session_index_enabled: false,
      dsh_auto_start: false,
    });
    let plugin: Awaited<ReturnType<typeof startFakePlugin>> | undefined;
    let backend: Awaited<ReturnType<typeof startBackend>> | undefined;
    let host: Awaited<ReturnType<typeof startHost>> | undefined;
    const start = DshManagedRuntime.prototype.start;
    const launch = vi
      .spyOn(DshManagedRuntime.prototype, "start")
      .mockImplementation(async function (this: DshManagedRuntime) {
        const pid = await start.call(this);
        plugin = await startFakePlugin(agentkibHome, workspace, pid);
        return pid;
      });
    const desktop = vi
      .spyOn(DshManagedRuntime.prototype, "desktopRunning")
      .mockResolvedValue(false);
    try {
      await mkdir(data);
      await mkdir(workspace);
      await writeFile(preferences, savedPreferences);
      const store = new BackendStore(join(data, "agentkib.db"));
      try {
        store.sql.run(
          "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
          "workspace",
          workspace,
          "Offline workspace",
          "healthy",
          "2026-11-20T00:00:00Z",
        );
      } finally {
        store.close();
      }
      await writeFile(
        launcher,
        '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 0.2.2-rc.5; exit 0; fi\nwhile read -r line; do :; done\n',
        { mode: 0o700 },
      );
      backend = await startBackend({
        data,
        workspace,
        reuseData: true,
        environment: {
          HOME: root,
          AGENTKIB_HOME: agentkibHome,
          AGENTKIB_DSH_PLUGIN_DIR: join(root, "plugin"),
          AGENTKIB_DSH_LAUNCHER: launcher,
          PATH: "/usr/bin:/bin",
        },
      });
      host = await startHost({ root, workspace, rpc: backend.rpc });

      expect(await host.http("/managed/options?agent=" + agent)).toMatchObject({ status: 200 });
      expect(launch).not.toHaveBeenCalled();
      expect(
        await host.http("/managed/create", {
          agent,
          bootId: host.bootId,
          workspaceId: "workspace",
          requestId: randomUUID(),
        }),
      ).toMatchObject({
        status: 200,
        body: { accepted: true, completed: true, controlOutcome: "accepted" },
      });
      expect(launch).toHaveBeenCalledTimes(1);
      expect(plugin?.drainCommands()).toContainEqual(
        expect.objectContaining({ type: "create", cwd: workspace }),
      );
      expect(await readFile(preferences, "utf8")).toBe(savedPreferences);
    } finally {
      const cleanup = await Promise.allSettled([
        host?.dispose(),
        plugin?.close(),
        backend?.close(),
      ]);
      launch.mockRestore();
      desktop.mockRestore();
      await rm(root, { recursive: true, force: true });
      const failed = cleanup.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
    }
  },
);

describe.skipIf(process.platform !== "darwin")("DeepSeek Harness HTTP behavior baseline", () => {
  let root: string;
  let workspace: string;
  let host: Awaited<ReturnType<typeof startHost>>;
  let plugin: Awaited<ReturnType<typeof startFakePlugin>>;
  let rpc: Rpc;
  let sessionId: string;
  let closeRuntime: () => Promise<void>;
  const cleanups: Array<() => Promise<unknown>> = [];

  async function openRuntime(reuseData = false) {
    const agentkibHome = join(root, ".agentkib");
    const backend = await startBackend({
      data: join(root, "data"),
      workspace,
      indexSessions: true,
      reuseData,
      environment: {
        HOME: root,
        USERPROFILE: root,
        AGENTKIB_HOME: agentkibHome,
        AGENTKIB_DSH_PLUGIN_DIR: "",
        CLAUDE_CONFIG_DIR: join(root, ".claude"),
        CODEX_HOME: join(root, ".codex"),
        DSH_HOME: join(root, ".dsh"),
        XDG_CONFIG_HOME: join(root, ".config"),
        XDG_DATA_HOME: join(root, ".local", "share"),
        DEVIN_SESSIONS_DIR: join(root, ".local", "share", "devin"),
        PATH: "/usr/bin:/bin",
      },
    });
    rpc = backend.rpc;
    try {
      plugin = await startFakePlugin(agentkibHome, workspace);
    } catch (error) {
      await backend.close();
      throw error;
    }
    closeRuntime = async () => {
      try {
        await plugin.close();
      } finally {
        await backend.close();
      }
    };
  }

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "ak-baseline-dsh-")));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    workspace = join(root, "workspace");
    await mkdir(workspace);
    await openRuntime();
    cleanups.push(() => closeRuntime());
    host = await startHost({ root, workspace, rpc: (method, params) => rpc(method, params) });
    cleanups.push(host.dispose);

    const catalog = (await rpc("web.request", { operation: "catalog" })) as {
      sessions: { id: string; agent: string }[];
    };
    const [session] = catalog.sessions;
    expect(session).toMatchObject({ agent });
    sessionId = session!.id;
  });

  afterEach(async () => {
    let failure: unknown;
    for (const cleanup of cleanups.splice(0).reverse()) {
      try {
        await cleanup();
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) throw failure;
  });

  const getLive = (id = sessionId) => host.http("/live?sessionId=" + id);
  const managedPath = (operation: string) =>
    "/managed/" + operation + "?agent=" + agent + "&sessionId=" + sessionId;

  async function mutate(
    operation: string,
    payload: Record<string, unknown>,
    nativeCommands: Record<string, unknown>[],
    expectedLive: Record<string, unknown>,
    targetSessionId = sessionId,
  ) {
    const sessionId = targetSessionId;
    const before = await getLive(sessionId);
    expect(before.status).toBe(200);
    const requestId = randomUUID();
    const dedicated = ["send", "stop", "approve", "answer"].includes(operation);
    const result = await host.http(dedicated ? "/" + operation : "/managed/action", {
      ...(dedicated ? {} : { agent, operation }),
      bootId: host.bootId,
      sessionId,
      expectedRevision: before.body.revision,
      requestId,
      ...payload,
    });
    expect(result).toMatchObject({
      status: 200,
      body: {
        accepted: true,
        completed: false,
        controlOutcome: "accepted",
        requestId,
        sessionId,
        runtimeBootId: before.body.runtimeBootId,
        ...(operation === "stop" ? { turnId } : {}),
        live: { sessionId, executionMode: "dsh-follower", ...expectedLive },
      },
    });
    expect(plugin.drainCommands()).toEqual(
      nativeCommands.map((command) =>
        ["prompt", "command"].includes(String(command.type)) ? { ...command, requestId } : command,
      ),
    );
    expect(host.calls).toContainEqual({
      method: "session.request",
      params: expect.objectContaining({
        operation,
        requestId,
        deviceId: host.deviceId,
        sessionId,
        expectedRevision: before.body.revision,
        runtimeBootId: before.body.runtimeBootId,
        experimentalEnabled: true,
        ...payload,
      }),
    });
    const receipt = await host.http("/requests/" + requestId);
    expect(receipt).toMatchObject({
      status: 200,
      body: {
        found: true,
        requestId,
        sessionId,
        workspaceId: "workspace",
        operation,
        executionMode: "dsh-follower",
        runtimeBootId: before.body.runtimeBootId,
        expectedRevision: before.body.revision,
        turnId: payload.turnId ?? null,
        status: "accepted",
        completionObserved: false,
        ack: result.body,
      },
    });
    expect(await getLive(sessionId)).toMatchObject({
      status: 200,
      body: { sessionId, executionMode: "dsh-follower", ...expectedLive },
    });
  }

  async function createBlankSession(prompt?: string) {
    const requestId = randomUUID();
    const result = await host.http("/managed/create", {
      agent,
      bootId: host.bootId,
      workspaceId: "workspace",
      requestId,
      model,
      effort: "high",
      ...(prompt === undefined ? {} : { prompt }),
    });
    expect(result).toEqual({
      status: 200,
      body: {
        accepted: true,
        completed: true,
        controlOutcome: "accepted",
        executionMode: "dsh-follower",
        requestId,
        runtimeBootId: expect.any(String),
        sessionId: expect.any(String),
      },
    });
    expect(host.calls).toContainEqual({
      method: "session.request",
      params: {
        operation: "provider-create",
        agent,
        requestId,
        deviceId: host.deviceId,
        workspaceId: "workspace",
        model,
        effort: "high",
      },
    });
    const resultId = String(result.body.sessionId);
    const live = await getLive(resultId);
    expect(live).toMatchObject({
      status: 200,
      body: {
        sessionId: resultId,
        sourceSessionId: expect.stringMatching(/^session-[a-f0-9-]{36}$/),
        workspaceId: "workspace",
        status: "idle",
        sendEnabled: true,
        turnId: null,
      },
    });
    expect(plugin.drainCommands()).toEqual([
      {
        type: "create",
        cwd: workspace,
        sessionId: live.body.sourceSessionId,
        modelSelection: { provider: "deepseek", model: "deepseek-chat", reasoningEffort: "high" },
      },
    ]);
    expect(await host.http("/requests/" + requestId)).toMatchObject({
      status: 200,
      body: {
        found: true,
        requestId,
        sessionId: resultId,
        workspaceId: "workspace",
        operation: "create",
        executionMode: "dsh-follower",
        status: "accepted",
        completionObserved: true,
        ack: result.body,
      },
    });
    return { id: resultId, nativeId: String(live.body.sourceSessionId) };
  }

  it.each([
    { title: "without a prompt" },
    { title: "with a prompt that the Host discards", prompt: "Initial browser message" },
  ])("creates a blank DSH session $title", async ({ prompt }) => {
    await createBlankSession(prompt);
  });

  it("uses the DSH connection generation when dispatching a task with Worker responsibilities", async () => {
    const worker = await createBlankSession();
    await plugin.enableLeadTools();
    const path = "/managed/project-agent";
    const assigned = await host.http(path, {
      sessionId,
      operation: "lead-assign-workers",
      workers: [worker.id],
    });
    expect(assigned).toMatchObject({
      status: 200,
      body: { lead: { workers: [{ sessionId: worker.id, name: "worker-1" }] } },
    });
    const role = { label: "Validation", description: "Check the fixture output." };
    expect(
      await host.http(path, { sessionId, operation: "worker-role", worker: worker.id, role }),
    ).toMatchObject({ status: 200 });

    const laneRead = vi.spyOn(WebReadRequests.prototype, "dshQueueLive");
    try {
      const sent = await plugin.sendWorkerTask("worker-1", "Run the checks.");
      expect(sent).toMatchObject({
        accepted: true,
        controlOutcome: "accepted",
        requestId: expect.any(String),
      });
      const read = laneRead.mock.calls.findIndex(([id]) => id === worker.id);
      expect(read).toBeGreaterThanOrEqual(0);
      const live = await laneRead.mock.results[read]!.value;
      expect(live).toMatchObject({
        workerRoleContextGeneration: plugin.runtimeId,
        connectionGeneration: plugin.runtimeId,
      });
      expect(live.runtimeBootId).not.toBe(plugin.runtimeId);
      expect(plugin.drainCommands().filter(({ type }) => type === "prompt")).toMatchObject([
        {
          type: "prompt",
          sessionId: worker.nativeId,
          requestId: sent.requestId,
          content: [
            {
              type: "text",
              text: `Worker role: "${role.label}"
${role.description}

Task from your Project Agent:
Run the checks.`,
            },
          ],
        },
      ]);
    } finally {
      laneRead.mockRestore();
    }
  });

  it("sends the composer’s first message to the session created by the preceding request", async () => {
    const created = await createBlankSession();
    const text = "Initial browser message";
    await mutate(
      "send",
      { text },
      [
        {
          type: "prompt",
          sessionId: created.nativeId,
          mode: "queue",
          content: [{ type: "text", text }],
          fullAccess: true,
        },
      ],
      { status: "running", turnId, queuedCount: 0 },
      created.id,
    );
    expect(await getLive()).toMatchObject({ status: 200, body: { status: "idle" } });
  });

  it("reads options, capabilities, inspect and live through the DSH provider", async () => {
    const options = await host.http("/managed/options?agent=" + agent + "&workspaceId=workspace");
    expect(options).toMatchObject({
      status: 200,
      body: {
        available: true,
        provider: {
          create: { mode: "empty", catalogScope: "workspace" },
          history: { readState: false },
        },
        models: [
          { id: model, name: "DeepSeek Chat", efforts: ["low", "high"] },
          { id: reasoner, name: "DeepSeek Reasoner", efforts: ["low", "high"] },
        ],
        defaults: { model, effort: "low" },
        workspaces: [{ id: "workspace", name: "Offline workspace" }],
      },
    });
    expect(plugin.drainCommands()).toEqual([{ type: "models" }]);

    const live = await getLive();
    const { messageTextLimitBytes, ...inspectLive } = live.body;
    expect(messageTextLimitBytes).toBe(sessionRouteMessageLimit("dsh-follower"));
    expect(live).toMatchObject({
      status: 200,
      body: {
        sessionId,
        sourceSessionId: nativeId,
        workspaceId: "workspace",
        executionMode: "dsh-follower",
        executionLocation: "external",
        status: "idle",
        turnId: null,
        sendEnabled: true,
        stopEnabled: false,
        queueEnabled: false,
        steerEnabled: false,
        queueEditEnabled: true,
        queuedCount: 0,
        approvals: [],
        questions: [],
      },
    });
    expect(await host.http(managedPath("capabilities"))).toMatchObject({
      status: 200,
      body: {
        sessionId,
        executionMode: "dsh-follower",
        status: "idle",
        features: {
          send: { available: true },
          stop: { available: false, reason: "operation-unavailable" },
          steer: { available: false, reason: "operation-unavailable" },
          "queue-add": { available: false, reason: "operation-unavailable" },
          approve: { available: false, reason: "operation-unavailable" },
          answer: { available: false, reason: "operation-unavailable" },
          settings: { available: true },
          inspect: { available: true },
        },
      },
    });
    expect(await host.http(managedPath("inspect"))).toMatchObject({
      status: 200,
      body: {
        sessionId,
        sourceSessionId: nativeId,
        workspaceId: "workspace",
        reconciled: false,
        live: inspectLive,
      },
    });
    expect(host.calls).toEqual(
      expect.arrayContaining([
        {
          method: "session.request",
          params: { operation: "provider-options", agent, workspaceId: "workspace" },
        },
        ...["capabilities", "inspect", "live"].map((operation) => ({
          method: "session.request",
          params: expect.objectContaining({ operation, sessionId, experimentalEnabled: true }),
        })),
      ]),
    );
    expect(plugin.drainCommands()).toEqual([]);
  });

  it("does not expose a reading receipt for a connected DSH session", async () => {
    const catalog = await host.http("/catalog");
    expect(catalog.status).toBe(200);
    const sessions = catalog.body.sessions as { id: string }[];
    const session = sessions.find(({ id }) => id === sessionId);
    expect(session).toMatchObject({ agent });
    expect(session).not.toHaveProperty("readState");

    const unsupported = { status: 404, body: { error: "read_state_unsupported" } };
    expect(await host.http("/read-state?sessionId=" + sessionId)).toMatchObject(unsupported);
    expect(
      await host.http("/read-state", { sessionId, expectedVersion: "seen", seenResultId: null }),
    ).toMatchObject(unsupported);
    expect(plugin.drainCommands()).toEqual([]);
  });

  it("sends, steers, enqueues and stops the current turn", async () => {
    const prompt = (text: string, mode: string) => ({
      type: "prompt",
      sessionId: nativeId,
      mode,
      content: [{ type: "text", text }],
      fullAccess: true,
    });
    await mutate("send", { text: "Start" }, [prompt("Start", "queue")], {
      status: "running",
      turnId,
      queuedCount: 0,
    });
    await mutate("steer", { text: "Interrupt", turnId }, [prompt("Interrupt", "steer")], {
      status: "running",
      turnId,
      queuedCount: 0,
    });
    await mutate("queue-add", { text: "Later" }, [prompt("Later", "queue")], {
      status: "running",
      turnId,
      queuedCount: 1,
    });
    await mutate("stop", { turnId }, [{ type: "cancel-turn", sessionId: nativeId, turn }], {
      status: "idle",
      turnId: null,
      queuedCount: 0,
    });
  });

  it("dispatches typed and legacy sends through the DSH provider and replays the typed receipt", async () => {
    const before = await getLive();
    expect(before).toMatchObject({
      status: 200,
      body: { runtimeBootId: expect.any(String), revision: expect.any(Number) },
    });
    const requestId = randomUUID();
    const request = {
      operation: "send",
      sessionId,
      requestId,
      deviceId: host.deviceId,
      runtimeBootId: before.body.runtimeBootId,
      expectedRevision: before.body.revision,
      experimentalEnabled: true,
      text: "Typed send",
    };
    const typedRequest = vi.spyOn(DshSessionProvider.prototype, "request");
    const legacyRequest = vi.spyOn(DshSessionProvider.prototype, "legacy");
    const bridgeRequest = vi.spyOn(DshBridge.prototype, "request");
    try {
      const result = await rpc(RUNTIME_METHODS.sessionRequest, request);
      expect(result).toMatchObject({
        operation: "send",
        result: {
          sessionId,
          requestId,
          runtimeBootId: request.runtimeBootId,
          accepted: true,
          completed: false,
          controlOutcome: "accepted",
        },
      });
      expect(typedRequest).toHaveBeenCalledExactlyOnceWith(request);
      expect(plugin.drainCommands()).toEqual([
        {
          type: "prompt",
          sessionId: nativeId,
          requestId,
          mode: "queue",
          content: [{ type: "text", text: request.text }],
        },
      ]);
      expect(await host.http("/requests/" + requestId)).toMatchObject({
        status: 200,
        body: {
          found: true,
          requestId,
          sessionId,
          workspaceId: "workspace",
          operation: "send",
          executionMode: "dsh-follower",
          runtimeBootId: request.runtimeBootId,
          expectedRevision: request.expectedRevision,
          status: "accepted",
          ack: { requestId, sessionId, accepted: true, completed: false },
        },
      });

      await expect(rpc(RUNTIME_METHODS.sessionRequest, request)).resolves.toEqual(result);
      expect(typedRequest).toHaveBeenCalledTimes(2);
      expect(plugin.drainCommands()).toEqual([]);
      expect(legacyRequest.mock.calls.filter(([operation]) => operation === "send")).toEqual([]);

      await mutate("stop", { turnId }, [{ type: "cancel-turn", sessionId: nativeId, turn }], {
        status: "idle",
        turnId: null,
        queuedCount: 0,
      });
      await mutate(
        "send",
        { text: "Legacy send" },
        [
          {
            type: "prompt",
            sessionId: nativeId,
            mode: "queue",
            content: [{ type: "text", text: "Legacy send" }],
            fullAccess: true,
          },
        ],
        { status: "running", turnId, queuedCount: 0 },
      );
      expect(legacyRequest.mock.calls.filter(([operation]) => operation === "send")).toEqual([
        ["send", expect.objectContaining({ sessionId, text: "Legacy send" })],
      ]);
      expect(typedRequest).toHaveBeenCalledTimes(2);
      expect(bridgeRequest.mock.calls.filter(([value]) => value.operation === "send")).toEqual([]);
    } finally {
      bridgeRequest.mockRestore();
      legacyRequest.mockRestore();
      typedRequest.mockRestore();
    }
  });

  async function receiptSend() {
    const { body: live } = await getLive();
    const request = {
      operation: "send",
      sessionId,
      requestId: randomUUID(),
      deviceId: host.deviceId,
      runtimeBootId: String(live.runtimeBootId),
      expectedRevision: live.revision,
      experimentalEnabled: true,
      text: "Receipt baseline",
    };
    return request;
  }

  const submit = (request: Record<string, unknown>) => rpc(RUNTIME_METHODS.sessionRequest, request);
  const findReceipt = (requestId: string, deviceId: string) =>
    rpc(RUNTIME_METHODS.controlReceipt, { requestId, deviceId });

  it("rejects reuse with different input or another device and only reveals the original receipt", async () => {
    const request = await receiptSend();
    const result = await submit(request);
    const receiptPath = "/requests/" + request.requestId;
    const receipt = await host.http(receiptPath);
    expect(receipt).toEqual({
      status: 200,
      body: {
        found: true,
        requestId: request.requestId,
        sessionId,
        workspaceId: "workspace",
        operation: "send",
        executionMode: "dsh-follower",
        runtimeBootId: request.runtimeBootId,
        expectedRevision: request.expectedRevision,
        turnId: null,
        status: "accepted",
        completionObserved: false,
        ack: expect.objectContaining({
          requestId: request.requestId,
          accepted: true,
          completed: false,
          controlOutcome: "accepted",
        }),
      },
    });
    expect(plugin.drainCommands()).toEqual([
      {
        type: "prompt",
        sessionId: nativeId,
        requestId: request.requestId,
        mode: "queue",
        content: [{ type: "text", text: request.text }],
      },
    ]);

    await expect(submit({ ...request, text: "Different input" })).rejects.toThrow(
      "request-id-reused-with-different-input",
    );
    const other = await startHost({
      root: join(root, "other"),
      workspace,
      rpc: (method, params) => rpc(method, params),
    });
    cleanups.push(other.dispose);
    expect(other.deviceId).not.toBe(host.deviceId);
    await expect(other.http(receiptPath)).resolves.toEqual({
      status: 200,
      body: { found: false, requestId: request.requestId },
    });
    await expect(submit({ ...request, deviceId: other.deviceId })).rejects.toThrow(
      "request-id-reused-with-different-input",
    );
    const reordered = Object.fromEntries(Object.entries(request).reverse());
    await expect(submit(reordered)).resolves.toEqual(result);
    await expect(host.http(receiptPath)).resolves.toEqual(receipt);
    expect(plugin.drainCommands()).toEqual([]);
  });

  it("does not dispatch a second prompt while its first reply is pending", async () => {
    const request = await receiptSend();
    const release = plugin.holdNextPrompt();
    const first = submit(request);
    // The RPC is awaited in finally, including when plugin delivery fails.
    void first.catch(() => undefined);
    try {
      await vi.waitFor(() => expect(plugin.commandCount()).toBe(1));
      const pending = {
        found: true,
        requestId: request.requestId,
        sessionId,
        workspaceId: "workspace",
        operation: "send",
        executionMode: "dsh-follower",
        runtimeBootId: request.runtimeBootId,
        expectedRevision: request.expectedRevision,
        turnId: null,
        status: "unknown",
        completionObserved: false,
        ack: null,
      };
      await vi.waitFor(async () => {
        await expect(findReceipt(request.requestId, host.deviceId)).resolves.toEqual(pending);
      });
      await expect(submit(request)).resolves.toMatchObject({
        operation: "send",
        result: {
          accepted: false,
          completed: false,
          requestId: request.requestId,
          controlOutcome: "unknown",
          reason: "control-outcome-unconfirmed",
        },
      });
      expect(plugin.drainCommands()).toEqual([
        {
          type: "prompt",
          sessionId: nativeId,
          requestId: request.requestId,
          mode: "queue",
          content: [{ type: "text", text: request.text }],
        },
      ]);
    } finally {
      release();
      await first;
    }
    await expect(submit(request)).resolves.toEqual(await first);
    // These plugin reads drain the same connection before we check for extra prompts.
    await expect(host.http(managedPath("settings"))).resolves.toMatchObject({ status: 200 });
    expect(plugin.drainCommands()).toEqual([
      { type: "models", sessionId: nativeId },
      { type: "permissions", sessionId: nativeId },
    ]);
  });

  it("retains send and create receipts across a backend restart", async () => {
    const send = await receiptSend();
    const create = {
      operation: "provider-create",
      agent,
      workspaceId: "workspace",
      deviceId: host.deviceId,
      requestId: randomUUID(),
      model,
      effort: "high",
    };
    const sent = await submit(send);
    const submitCreate = () => submit({ host: { request: create } });
    const created = await submitCreate();
    await expect(submitCreate()).resolves.toEqual(created);
    const paths = [send, create].map(({ requestId }) => "/requests/" + requestId);
    const receipts = await Promise.all(paths.map((path) => host.http(path)));
    expect(receipts).toMatchObject([
      {
        status: 200,
        body: { found: true, status: "accepted", operation: "send", completionObserved: false },
      },
      {
        status: 200,
        body: {
          found: true,
          status: "accepted",
          operation: "create",
          completionObserved: true,
          ack: { accepted: true, completed: true, sessionId: expect.any(String) },
        },
      },
    ]);
    expect(plugin.drainCommands().map(({ type }) => type)).toEqual(["prompt", "create"]);

    await closeRuntime();
    closeRuntime = async () => {};
    await openRuntime(true);
    const { body: live } = await getLive();
    expect(live.runtimeBootId).toBeTypeOf("string");
    expect(live.runtimeBootId).not.toBe(send.runtimeBootId);

    await expect(Promise.all(paths.map((path) => host.http(path)))).resolves.toEqual(receipts);
    await expect(submit({ ...send, runtimeBootId: live.runtimeBootId })).resolves.toEqual(sent);
    await expect(submitCreate()).resolves.toEqual(created);
    expect(plugin.drainCommands()).toEqual([]);
  });

  it("replays an existing DSH receipt with mixed-case question IDs", async () => {
    const live = (await getLive()).body;
    const dataDir = join(root, "data");
    const requestId = randomUUID();
    // Persist a fingerprint using the old DSH ordering. Code-point order puts B before a.
    const original = {
      answers: { a: ["A"], B: ["B"] },
      deviceId: host.deviceId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      operation: "answer",
      questionId: randomUUID(),
      requestId,
      sessionId,
      turnId,
    };
    const fingerprint = createHash("sha256").update(JSON.stringify(original)).digest("hex");
    const ack = {
      accepted: true,
      completed: false,
      controlOutcome: "accepted",
      requestId,
      sessionId,
      runtimeBootId: "previous-backend",
    };
    expect(
      claimManagedCommand(dataDir, requestId, sessionId, fingerprint, host.deviceId, {
        operation: "answer",
        workspaceId: "workspace",
        executionMode: "dsh-follower",
        runtimeBootId: ack.runtimeBootId,
        expectedRevision: original.expectedRevision,
        turnId,
      }),
    ).toBeNull();
    finishManagedCommand(dataDir, requestId, ack);

    await expect(
      submit({
        ...original,
        runtimeBootId: live.runtimeBootId,
        answers: { B: ["B"], a: ["A"] },
      }),
    ).resolves.toEqual({ operation: "answer", result: ack });
    await expect(host.http("/requests/" + requestId)).resolves.toMatchObject({
      status: 200,
      body: { found: true, status: "accepted", ack },
    });
    expect(plugin.drainCommands()).toEqual([]);
  });

  it("maps approvals and answers to the native interaction protocol", async () => {
    const approvalId = randomUUID();
    await plugin.interact({
      id: approvalId,
      sessionId: nativeId,
      createdAt: 1_700_000_000_000,
      kind: "approval",
      toolName: "read_file",
      callId: "tool-call",
      reason: null,
      displayReason: null,
      arguments: JSON.stringify({ path: "notes.txt" }),
    });
    expect(await getLive()).toMatchObject({
      status: 200,
      body: {
        status: "awaiting-approval",
        approvals: [
          {
            requestId: approvalId,
            turnId,
            method: "dsh/approval",
            availableDecisions: ["accept", "decline"],
            supported: true,
          },
        ],
      },
    });
    await mutate(
      "approve",
      { approvalId, turnId, decision: "accept" },
      [{ type: "answer", interactionId: approvalId, value: { outcome: "allowed-once" } }],
      { status: "running", approvals: [] },
    );

    const questionId = randomUUID();
    await plugin.interact({
      id: questionId,
      sessionId: nativeId,
      createdAt: 1_700_000_000_000,
      kind: "question",
      questions: [
        {
          id: "choice",
          question: "Which one?",
          header: null,
          detail: null,
          multiSelect: true,
          options: [{ label: "A", description: null }],
          intent: null,
        },
      ],
    });
    expect(await getLive()).toMatchObject({
      status: 200,
      body: {
        status: "waiting-input",
        questions: [
          {
            requestId: questionId,
            turnId,
            method: "dsh/question",
            supported: true,
            questions: [{ id: "choice", multiSelect: true, allowCustom: true }],
          },
        ],
      },
    });
    await mutate(
      "answer",
      { questionId, turnId, answers: { choice: ["A", "Other"] } },
      [
        {
          type: "answer",
          interactionId: questionId,
          value: { answers: [{ id: "choice", selected: ["A"], custom: "Other" }] },
        },
      ],
      { status: "running", questions: [] },
    );
  });

  it("sets the permission preset before selecting the session model and effort", async () => {
    const projections = [
      { type: "models", sessionId: nativeId },
      { type: "permissions", sessionId: nativeId },
    ];
    const before = await host.http(managedPath("settings"));
    expect(before).toMatchObject({
      status: 200,
      body: {
        sessionId,
        current: { modelId: model, effort: "low", policyId: "workspace-write" },
        writable: { model: { available: true }, policy: { available: true } },
      },
    });
    expect(plugin.drainCommands()).toEqual(projections);
    await mutate(
      "settings",
      { model: reasoner, effort: "high", policyId: "read-only" },
      [
        ...projections,
        { type: "command", sessionId: nativeId, line: "/permission read-only" },
        {
          type: "selectModel",
          sessionId: nativeId,
          provider: "deepseek",
          model: "deepseek-reasoner",
          reasoningEffort: "high",
        },
      ],
      { status: "idle", sendEnabled: true },
    );
    expect(await host.http(managedPath("settings"))).toMatchObject({
      status: 200,
      body: { sessionId, current: { modelId: reasoner, effort: "high", policyId: "read-only" } },
    });
    expect(plugin.drainCommands()).toEqual(projections);
  });
});

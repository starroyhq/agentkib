// @vitest-environment node
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  validateSessionActionSnapshot,
  type SessionActionSnapshot,
} from "../electron/main/web/session-control-reasons";
import { readRuntimeDiagnostics } from "../electron/main/runtime-diagnostics-report";
import {
  AcpUndispatchedError,
  AntigravityAcp,
} from "../../../packages/backend/src/agents/antigravity/antigravity-acp";
import { AntigravityLocalStore } from "../../../packages/backend/src/agents/antigravity/antigravity-local-store";
import { AntigravityManagedRunner } from "../../../packages/backend/src/agents/antigravity/antigravity-managed-runner";
import { AntigravitySessions } from "../../../packages/backend/src/agents/antigravity/antigravity-sessions";
import { AntigravitySessionProvider } from "../../../packages/backend/src/agents/antigravity/session-provider";
import { AntigravityTargets } from "../../../packages/backend/src/agents/antigravity/session-target";
import { projectAgentRoleAdapters } from "../../../packages/backend/src/agents/project-agent-role-adapters";
import { Commands } from "../../../packages/backend/src/commands";
import { readControlReceipt } from "../../../packages/backend/src/control-receipt";
import { startLocalRuntimeDiagnostics } from "../../../packages/backend/src/local-runtime-activity";
import {
  localRuntimeTracePaths,
  parseLocalRuntimeTraceRow,
} from "../../../packages/backend/src/local-runtime-trace";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
  openManagedLedger,
} from "../../../packages/backend/src/managed-ledger";
import { acquireManagedSessionLease } from "../../../packages/backend/src/managed-session-lock";
import {
  managedBindingHostId,
  readManagedBinding,
  registerManagedBinding,
  retireManagedBinding,
} from "../../../packages/backend/src/sessions/managed-bindings";
import {
  leadReportReceiptReader,
  LeadReportNotDispatched,
  MessageLeadReports,
} from "../../../packages/backend/src/message-lead-reports";
import {
  OrchestrationService,
  type LaneHost,
} from "../../../packages/backend/src/orchestration-service";
import { rememberWorkerTask } from "../../../packages/backend/src/orchestration-turn-sources";
import { workerObserver } from "../../../packages/backend/src/orchestration-worker-observer";
import { leadReportAttemptId } from "../../../packages/backend/src/orchestration/lead-report-identities";
import { reportFailure } from "../../../packages/backend/src/report-delivery";
import { SessionReaders } from "../../../packages/backend/src/session-readers";
import type { NativeSession } from "../../../packages/backend/src/session-store";
import {
  controlReceiptFingerprint,
  managedDeleteWithReceipt,
  stableJson,
} from "../../../packages/backend/src/sessions/control-receipts";
import { ProviderPolicy } from "../../../packages/backend/src/sessions/provider-policy";
import { BackendStore } from "../../../packages/backend/src/store";
import { WebReadRequests } from "../../../packages/backend/src/web-read";

vi.mock(import("../../../packages/backend/src/agents/acp/native-launch"), async (original) => ({
  ...(await original()),
  prepareAntigravityControlLaunch: vi.fn(async () => ({})),
  prepareAntigravityLaunch: vi.fn(async () => ({})),
}));

type Frame = {
  method?: string;
  id?: number;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
};
type View = Record<string, unknown>;
const deviceId = "local-test";
const workspaceId = "fixture";
const worker = { worker: "worker-1" };
const effortChoices = ["low", "medium", "high"].map((value) => ({ value, name: value }));

function matching<T>(items: T[], events: EventEmitter, predicate: (item: T) => boolean) {
  const current = items.find(predicate);
  if (current !== undefined) return Promise.resolve(current);
  return new Promise<T>((resolve) => {
    const listener = (item: T) => {
      if (!predicate(item)) return;
      events.off("message", listener);
      resolve(item);
    };
    events.on("message", listener);
  });
}

function acpPeer(
  options: ConstructorParameters<typeof AntigravityAcp>[2],
  nativeConfig: Record<string, string>,
  afterConfigure?: (id: string, config: Record<string, string>) => (() => void) | void,
  loadHistory = false,
  listSessions?: (cwd: unknown) => View[],
  resumeError?: () => Frame["error"],
  canLoadListedSessions = true,
) {
  const config = { ...nativeConfig };
  const configOptions = () =>
    Object.entries(config).map(([id, currentValue]) => ({
      id,
      type: "select",
      currentValue,
      options:
        id === "mode"
          ? ["request-review", "plan", "turbo"].map((value) => ({ value, name: value }))
          : id === "thought_level"
            ? effortChoices
            : [],
    }));
  const incoming = new PassThrough();
  const outgoing = new PassThrough().setEncoding("utf8");
  const client = new AntigravityAcp(incoming, outgoing, options);
  const frames: Frame[] = [];
  const events = new EventEmitter();
  const send = (frame: Frame) =>
    incoming.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  let buffered = "";
  outgoing.on("data", (data: string) => {
    buffered += data;
    let end: number;
    while ((end = buffered.indexOf("\n")) !== -1) {
      const frame = JSON.parse(buffered.slice(0, end)) as Frame;
      buffered = buffered.slice(end + 1);
      frames.push(frame);
      events.emit("message", frame);
      if (frame.method === "initialize")
        send({
          id: frame.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: "Antigravity ACP Server", version: "1.5.14" },
            agentCapabilities: {
              sessionCapabilities: { resume: {}, ...(listSessions && { list: {} }) },
              loadSession: loadHistory || (!!listSessions && canLoadListedSessions),
            },
          },
        });
      if (frame.method === "session/list" && listSessions)
        send({ id: frame.id, result: { sessions: listSessions(frame.params?.cwd) } });
      if (frame.method === "session/resume") {
        const error = resumeError?.();
        send({
          id: frame.id,
          ...(error
            ? { error }
            : {
                result: { sessionId: frame.params?.sessionId, configOptions: configOptions() },
              }),
        });
      }
      if (frame.method === "session/set_config_option") {
        const id = String(frame.params?.configId);
        config[id] = String(frame.params?.value);
        const afterReply = afterConfigure?.(id, config);
        send({ id: frame.id, result: { configOptions: configOptions() } });
        afterReply?.();
      }
    }
  });
  const prompts = () => frames.filter(({ method }) => method === "session/prompt");
  const sessionId = () =>
    String(frames.find(({ method }) => method === "session/resume")?.params?.sessionId);
  const update = (update: View) =>
    send({ method: "session/update", params: { sessionId: sessionId(), update } });
  return {
    client,
    frames,
    prompts,
    sessionId,
    prompt(index = 0) {
      return matching(frames, events, (item) => prompts()[index] === item);
    },
    update,
    permit(id: number, tool = "run_command") {
      send({
        method: "session/request_permission",
        id,
        params: {
          sessionId: sessionId(),
          toolCall: {
            sessionUpdate: "tool_call",
            toolCallId: `call-${id}`,
            name: tool,
            kind: tool === "run_command" ? "execute" : "other",
            title: "Fixture approval",
            rawInput: tool === "run_command" ? { CommandLine: "pwd" } : {},
          },
          options: [
            { optionId: "allow", name: "Allow once", kind: "allow_once" },
            { optionId: "deny", name: "Deny once", kind: "reject_once" },
          ],
        },
      });
    },
    replies(id: number) {
      return frames.filter((frame) => frame.id === id && frame.method === undefined);
    },
    finish(id: number | undefined, stopReason = "end_turn") {
      send({ id, result: { stopReason } });
    },
  };
}

type Peer = ReturnType<typeof acpPeer>;
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  } finally {
    vi.restoreAllMocks();
  }
});

async function fixture(
  leadFixture: boolean | { offlineLead: true; workerRef?: string } = false,
  loadHistory = false,
) {
  const offlineLead = typeof leadFixture === "object";
  const root = await realpath(await mkdtemp(join(tmpdir(), "agentkib-closed-acp-a3-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const store = new BackendStore(join(root, "test.sqlite"));
  cleanups.push(() => store.close());
  store.sql.run(
    "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
    workspaceId,
    workspace,
    "Fixture",
    "healthy",
    "2026-12-02T00:00:00Z",
  );
  const workerRef = offlineLead ? (leadFixture.workerRef ?? "test-worker") : "test-worker";
  const natives = ["test-lead", workerRef].map((ref, index): NativeSession => ({
    native_ref: ref,
    agent: offlineLead && index === 0 ? "codex" : "antigravity",
    title: ref,
    origin: "interactive",
    created_at: null,
    updated_at: null,
    message_count: 1,
    git_branch: null,
    archived: false,
    sidechain: false,
    availability: "readable",
  }));
  store.sessions.sync(workspaceId, "antigravity", offlineLead ? natives.slice(1) : natives);
  if (offlineLead) store.sessions.sync(workspaceId, "codex", natives.slice(0, 1));
  const ids = natives.map((native) => store.sessions.id(native.agent, native.native_ref));
  const [leadId, workerId] = ids;
  if (leadFixture === true) {
    // Keep the ACP lead transport fixtures available while the product permits only Workers.
    vi.spyOn(AntigravitySessionProvider.prototype, "leadCapable").mockImplementation(
      (sessionId) => sessionId === leadId,
    );
  }
  if (offlineLead) {
    vi.spyOn(WebReadRequests.prototype, "codexLeadReadiness").mockResolvedValue({
      canDesignate: true,
      toolsReady: true,
      requiresAdoption: false,
      workspaceId,
    });
  }
  const environment = {
    HOME: root,
    USERPROFILE: root,
    CODEX_HOME: join(root, "codex"),
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_DATA_HOME: join(root, "data"),
    AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1",
  };
  const commands = new Commands();
  cleanups.push(() => commands.close());
  const policy = new ProviderPolicy(root, environment);
  const readers = new SessionReaders(
    store.sessions,
    commands,
    environment,
    { profiles: () => [] },
    undefined,
    undefined,
    policy,
  );
  cleanups.push(() => readers.close());
  const outsideWriter = vi.spyOn(readers.antigravityWriter, "refusal").mockResolvedValue(null);
  const local = new AntigravityLocalStore(environment);
  const originalDefaultTrajectory = AntigravityLocalStore.prototype.defaultCliTrajectoryVersion;
  const trajectory = vi
    .spyOn(AntigravityLocalStore.prototype, "trajectoryVersion")
    .mockReturnValue({
      cli: "fixture-v1",
      cliDatabaseIdentity: "fixture-cli-db",
      appIde: null,
    });
  vi.spyOn(AntigravityLocalStore.prototype, "defaultCliTrajectoryVersion").mockImplementation(
    function (id) {
      return trajectory.getMockImplementation()
        ? this.trajectoryVersion(id)
        : originalDefaultTrajectory.call(this, id);
    },
  );
  vi.spyOn(readers, "antigravityControlExecutable").mockReturnValue(
    join(root, "unexecutable-fake-agy"),
  );
  let useNativeResolution = false;
  let listSessions: ((cwd: unknown) => View[]) | undefined;
  let canLoadListedSessions = true;
  const resolveNative = readers.resolve.bind(readers);
  vi.spyOn(readers, "resolve").mockImplementation(async (id) => {
    if (useNativeResolution) return resolveNative(id);
    const native = natives[ids.indexOf(id)];
    const summary = store.sessions.get(id);
    if (!native || !summary) throw new Error("unknown fixture session");
    return {
      summary,
      native,
      workspace,
      proof: "antigravity-default-cli",
      antigravityDefaultSource: {
        nativeRef: native.native_ref,
        workspace,
        library: local.defaultCliIdentity(),
        trajectory: local.trajectoryVersion(native.native_ref),
        launchRevision: policy.launchRevision("antigravity") ?? 0,
      },
    };
  });
  const peers: Peer[] = [];
  const nativeConfig: Record<string, string> = { model: "native-model", mode: "request-review" };
  let afterConfigure: Parameters<typeof acpPeer>[2];
  let resumeFailure: Frame["error"];
  vi.spyOn(AntigravityAcp, "spawn").mockImplementation((_ticket, _args, _cwd, _env, options) => {
    const peer = acpPeer(
      options,
      nativeConfig,
      afterConfigure,
      loadHistory,
      options?.deadline === undefined ? undefined : listSessions,
      () => resumeFailure,
      canLoadListedSessions,
    );
    peers.push(peer);
    return peer.client;
  });

  const makeRuntime = (boot: string, beforeWorkerControl?: (request: View) => Promise<void>) => {
    const views: Array<{ id: string; live: View }> = [];
    const events = new EventEmitter();
    const invalidations: Array<{ id: string; domains: unknown }> = [];
    const web = new WebReadRequests(
      store,
      readers,
      root,
      () => 0n,
      environment,
      (id, type, payload, live) => {
        if (type === "invalidate") invalidations.push({ id, domains: payload.domains });
        if (!live) return;
        const item = { id, live };
        views.push(item);
        events.emit("message", item);
      },
    );
    const live = (sessionId: string) =>
      web.request({ operation: "live", sessionId, experimentalEnabled: true }) as Promise<View>;
    const control = (value: View, restrictNativePolicy = false) =>
      web.managedControl(value, restrictNativePolicy) as Promise<View>;
    const queue = (sessionId: string) =>
      web.managedQueueList({ sessionId, limit: 10 }) as Promise<{ data: View[]; paused: boolean }>;
    const reports = new MessageLeadReports({
      dataDir: () => root,
      receipt: leadReportReceiptReader(() => root),
      live,
      queue,
      control,
    });
    const session: LaneHost["session"] = (id) => {
      const entry = store.sessions.get(id);
      return entry
        ? { agent: entry.agent, workspaceId: entry.workspace_id, title: entry.title }
        : null;
    };
    const roles = projectAgentRoleAdapters({
      session,
      antigravityEnabled: true,
      web: async (read) => await read(web),
    });
    const ended: Array<{ id: string; turnId: string; outcome: string }> = [];
    const endEvents = new EventEmitter();
    const orchestration = new OrchestrationService(
      root,
      boot,
      {
        projectAgentPlatform: "darwin",
        antigravityAcpEnabled: true,
        session,
        live: (id, intent) => (intent === "send" ? web.projectAgentWorkerSendLive(id) : live(id)),
        control: async (request, _intent, _interaction, check) => {
          if (beforeWorkerControl) await beforeWorkerControl(request);
          return web.managedControl(request, false, {
            delegated: true,
            beforeWorkerDispatch: check,
          });
        },
        projectAgentRole: roles,
        workspaces: () => [{ id: workspaceId, name: "Fixture" }],
        endedTurns: async () => [], // ACP v1 history has no durable terminal outcome.
        events: async () => [],
      },
      (id) => (offlineLead ? id === leadId : web.antigravityLeadCapable(id)),
      reports.send.bind(reports),
    );
    web.leadEndpoints((id) => orchestration.leadEndpoint(id));
    web.observeLanes({
      ...workerObserver(() => orchestration),
      turnEnded: (id, turnId, outcome, ...args) => {
        void orchestration.laneTurnEnded(id, turnId, outcome, ...args).then(() => {
          const item = { id, turnId, outcome };
          ended.push(item);
          endEvents.emit("message", item);
        });
      },
    });
    const close = async () => {
      await orchestration.close();
      await web.closeAsync();
    };
    cleanups.push(close);
    return {
      web,
      live,
      control,
      queue,
      orchestration,
      invalidations,
      close,
      waitLive: (id: string, predicate: (live: View) => boolean) =>
        matching(views, events, (item) => item.id === id && predicate(item.live)).then(
          (item) => item.live,
        ),
      waitEnd: (turnId: string) => matching(ended, endEvents, (item) => item.turnId === turnId),
      invoke: async (name: string, input: View) =>
        JSON.parse((await orchestration.call(leadId, name, input)).text) as View,
      async direct(sessionId: string, operation: string, body: View = {}, restricted = false) {
        const current = await live(sessionId);
        return control(
          {
            sessionId,
            operation,
            deviceId,
            experimentalEnabled: true,
            requestId: randomUUID(),
            runtimeBootId: current.runtimeBootId,
            expectedRevision: current.revision,
            ...body,
          },
          restricted,
        );
      },
      async assign() {
        if (!offlineLead) expect(await web.prepareAntigravityLead(leadId)).toBe(true);
        return orchestration.assignWorkers({
          deviceId,
          sessionId: leadId,
          workspaceId,
          workers: [workerId],
        });
      },
    };
  };
  return {
    setNativeConfig: (config: Record<string, string>) => {
      Object.assign(nativeConfig, config);
    },
    omitNativeOption: (id: string) => {
      delete nativeConfig[id];
    },
    afterNextAttachment: (after: (attached: AntigravityManagedRunner) => void | Promise<void>) => {
      const connect = AntigravityManagedRunner.connect.bind(AntigravityManagedRunner);
      vi.spyOn(AntigravityManagedRunner, "connect").mockImplementationOnce(async (...args) => {
        const attached = await connect(...args);
        await after(attached);
        return attached;
      });
    },
    useNativeResolution: () => {
      useNativeResolution = true;
      const listing = {
        sessions: [natives[1]!],
        incomplete: false,
      };
      const list = vi.spyOn(AntigravitySessions.prototype, "list").mockResolvedValue(listing);
      return { list, listing };
    },
    useDirectoryPeer: async ({ loadSession = true } = {}) => {
      useNativeResolution = true;
      canLoadListedSessions = loadSession;
      const executable = join(root, "agy");
      await writeFile(executable, "", { mode: 0o700 });
      vi.spyOn(AntigravitySessions.prototype, "optionalReadCommand").mockReturnValue({
        executable,
        args: ["acp"],
      });
      listSessions = (cwd) => (cwd === workspace ? [{ sessionId: "test-worker", cwd }] : []);
      return {
        setListing: (list: typeof listSessions) => {
          listSessions = list;
        },
        frames: () =>
          peers.flatMap((peer) => peer.frames.filter(({ method }) => method === "session/list")),
      };
    },
    updateCliVersion: (cli: string, cliDatabaseIdentity = "fixture-cli-db") =>
      trajectory.mockReturnValue({ cli, cliDatabaseIdentity, appIde: null }),
    setConfigureBehavior: (behavior: Parameters<typeof acpPeer>[2]) => {
      afterConfigure = behavior;
    },
    refuseResume(error?: Frame["error"]) {
      resumeFailure = error;
    },
    root,
    store,
    natives,
    trajectory,
    readers,
    leadId,
    workerId,
    makeRuntime,
    peers,
    outsideWriter,
    peer: (native: string) => peers.findLast((item) => item.sessionId() === native)!,
  };
}

function promptText(frame: Frame) {
  const prompt = frame.params?.prompt;
  return Array.isArray(prompt) ? String(prompt[0]?.text) : "";
}

function handoffFixture() {
  return { messages: [], compact_summary: null, omitted_tool_count: 0, warnings: [] };
}

function finishWithReply(lane: Peer, frame: Frame) {
  lane.update({
    sessionUpdate: "agent_message_chunk",
    messageId: "verified-worker-reply",
    content: { type: "text", text: "Worker finished the fixture" },
  });
  lane.finish(frame.id);
}

function commandRows(root: string) {
  const ledger = openManagedLedger(root)!;
  try {
    return ledger.prepare("SELECT request_id FROM managed_commands ORDER BY request_id").all();
  } finally {
    ledger.close();
  }
}

function receipt(root: string, requestId: unknown) {
  expect(typeof requestId).toBe("string");
  return readControlReceipt(root, { requestId: String(requestId), deviceId });
}

it("restores the model, thought level and mode after a cold attachment", async () => {
  const f = await fixture();
  f.setNativeConfig({ model: "original", mode: "request-review", thought_level: "high" });
  const before = f.makeRuntime("before");
  expect(
    await before.direct(f.workerId, "settings", {
      model: "first",
      permissionMode: "plan",
      effort: "low",
    }),
  ).toMatchObject({ accepted: true });
  await before.close();

  f.setNativeConfig({ model: "native", mode: "turbo", thought_level: "high" });
  const reopened = f.makeRuntime("after");
  const settings = await reopened.web.sessionProviderSettingsState({
    operation: "settings-state",
    sessionId: f.workerId,
  });
  expect(settings).toMatchObject({
    current: { model: "first", permissionMode: "plan", effort: "low" },
  });
  expect(
    f.peers
      .at(-1)
      ?.frames.filter(({ method }) => method === "session/set_config_option")
      .map(({ params }) => [params?.configId, params?.value]),
  ).toEqual([
    ["model", "first"],
    ["thought_level", "low"],
    ["mode", "plan"],
  ]);
  expect(f.peers.flatMap((peer) => peer.prompts())).toEqual([]);
});

it.each(["current_mode_update", "config_option_update"])(
  "follows a native permission change through %s, then restores it after restart",
  async (sessionUpdate) => {
    const f = await fixture();
    f.setNativeConfig({ model: "original", mode: "plan" });
    const run = f.makeRuntime("native-mode");
    expect(await run.direct(f.workerId, "send", { text: "Plan" })).toMatchObject({
      accepted: true,
    });
    const lane = f.peer("test-worker");
    const first = await lane.prompt();
    const active = await run.live(f.workerId);
    const applied = run.waitLive(
      f.workerId,
      (live) => Number(live.revision) > Number(active.revision),
    );
    lane.update(
      sessionUpdate === "current_mode_update"
        ? { sessionUpdate, currentModeId: "request-review" }
        : {
            sessionUpdate,
            configOptions: [{ id: "mode", type: "select", currentValue: "request-review" }],
          },
    );
    await applied;
    expect(
      JSON.parse(await readFile(join(f.root, "antigravity-session-settings.json"), "utf8")),
    ).toMatchObject({ "test-worker": { model: "original", mode: "request-review" } });
    lane.finish(first.id);
    await run.waitLive(f.workerId, (live) => live.completedTurnId === String(first.id));

    expect(await run.direct(f.workerId, "send", { text: "After plan" }, true)).toMatchObject({
      accepted: true,
    });
    expect(lane.prompts().map(promptText)).toEqual(["Plan", "After plan"]);
    lane.finish(lane.prompts()[1]!.id);
    await run.close();

    f.setNativeConfig({ model: "native-default", mode: "plan" });
    const after = f.makeRuntime("after-native-mode");
    expect(await after.direct(f.workerId, "send", { text: "After restart" }, true)).toMatchObject({
      accepted: true,
    });
    const reloaded = f.peer("test-worker");
    expect(reloaded.prompts().map(promptText)).toEqual(["After restart"]);
    expect(
      reloaded.frames
        .filter(({ method }) => method === "session/set_config_option")
        .map(({ params }) => [params?.configId, params?.value]),
    ).toEqual([
      ["model", "original"],
      ["mode", "request-review"],
    ]);
    reloaded.finish(reloaded.prompts()[0]!.id);
  },
);

it("reloads the last confirmed settings after a partial change fails readback", async () => {
  const f = await fixture();
  f.setNativeConfig({ mode: "plan" });
  f.setConfigureBehavior((id, config) => {
    if (id !== "mode") return;
    config.mode = "turbo";
    const notify = () =>
      f
        .peer("test-worker")
        .update({ sessionUpdate: "current_mode_update", currentModeId: "turbo" });
    notify();
    return notify;
  });
  const run = f.makeRuntime("mismatched-explicit-mode");
  const live = await run.live(f.workerId);
  const requestId = randomUUID();
  const request = {
    sessionId: f.workerId,
    operation: "settings",
    requestId,
    deviceId,
    experimentalEnabled: true,
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    model: "changed-model",
    permissionMode: "request-review",
  };
  const failed = await run.control(request);
  expect(failed).toMatchObject({
    accepted: false,
    controlOutcome: "unknown",
    reason: "session-unavailable",
  });
  const settingsFile = join(f.root, "antigravity-session-settings.json");
  expect(JSON.parse(await readFile(settingsFile, "utf8"))).toEqual({
    "test-worker": { model: "native-model", mode: "plan" },
  });
  const old = f.peer("test-worker");
  expect(
    old.frames
      .filter(({ method }) => method === "session/set_config_option")
      .map(({ params }) => [params?.configId, params?.value]),
  ).toEqual([
    ["model", "changed-model"],
    ["mode", "request-review"],
  ]);
  expect(old.prompts()).toEqual([]);
  expect(receipt(f.root, requestId)).toMatchObject({ status: "unknown", ack: failed });

  f.setConfigureBehavior(undefined);
  f.setNativeConfig({ model: "changed-model", mode: "turbo" });
  const next = await run.direct(f.workerId, "send", { text: "Use the last confirmed settings" });
  expect(next).toMatchObject({ accepted: true });
  expect(f.peers).toHaveLength(2);
  const reloaded = f.peer("test-worker");
  expect(
    reloaded.frames
      .filter(({ method }) => method === "session/set_config_option" || method === "session/prompt")
      .map(({ method, params }) => [method, params?.configId, params?.value]),
  ).toEqual([
    ["session/set_config_option", "model", "native-model"],
    ["session/set_config_option", "mode", "plan"],
    ["session/prompt", undefined, undefined],
  ]);
  expect(reloaded.prompts().map(promptText)).toEqual(["Use the last confirmed settings"]);
  const frameCount = reloaded.frames.length;
  await expect(run.control(request)).resolves.toEqual(failed);
  expect(reloaded.frames).toHaveLength(frameCount);
  expect(receipt(f.root, requestId)).toMatchObject({ status: "unknown", ack: failed });
  reloaded.finish(reloaded.prompts()[0]!.id);
});

it.each(["model", "mode"])("rejects a cold send when ACP omits %s", async (missing) => {
  const f = await fixture();
  f.omitNativeOption(missing);
  const run = f.makeRuntime(`missing-${missing}`);
  const requestId = randomUUID();
  await expect(
    run.direct(f.workerId, "send", { text: "Must not be written", requestId }, true),
  ).resolves.toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "session-unavailable",
  });
  expect(f.peers).toHaveLength(1);
  expect(f.peer("test-worker").prompts()).toEqual([]);
  expect(receipt(f.root, requestId)).toMatchObject({ found: false });
});

it.each([
  ["truncated settings", '{"test-lead":{"model":"saved-lead","mode":"plan"},"test-worker":'],
  ["a non-object settings file", "[]"],
])("preserves %s and refuses to attach", async (_label, contents) => {
  const f = await fixture();
  const settingsFile = join(f.root, "antigravity-session-settings.json");
  await writeFile(settingsFile, contents);
  const run = f.makeRuntime("damaged-settings");
  const requestId = randomUUID();
  await expect(
    run.direct(f.workerId, "send", { text: "Must not use native defaults", requestId }),
  ).resolves.toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "session-unavailable",
  });
  expect(f.peers).toHaveLength(0);
  expect(receipt(f.root, requestId)).toMatchObject({ found: false });
  expect(await readFile(settingsFile, "utf8")).toBe(contents);
});

it("refuses to attach when the settings path cannot be read as a file", async () => {
  const f = await fixture();
  const settingsFile = join(f.root, "antigravity-session-settings.json");
  await mkdir(settingsFile);
  const sentinel = join(settingsFile, "preserve");
  await writeFile(sentinel, "unchanged");
  const run = f.makeRuntime("unreadable-settings");
  await expect(
    run.direct(f.workerId, "send", { text: "Must not use native defaults" }),
  ).resolves.toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "session-unavailable",
  });
  expect(f.peers).toHaveLength(0);
  expect(await readFile(sentinel, "utf8")).toBe("unchanged");
});

it("refuses a warm send if the settings file becomes corrupt", async () => {
  const f = await fixture();
  const run = f.makeRuntime("warm-damaged-settings");
  expect(await run.direct(f.workerId, "settings", { permissionMode: "plan" })).toMatchObject({
    accepted: true,
  });
  const settingsFile = join(f.root, "antigravity-session-settings.json");
  const damaged = '{"test-worker":{"model":"native-model","mode":';
  await writeFile(settingsFile, damaged);
  const result = await run.direct(f.workerId, "send", { text: "Must not be written" });
  expect(result).toMatchObject({ controlOutcome: "not-dispatched", reason: "session-unavailable" });
  expect(receipt(f.root, result.requestId)).toMatchObject({ status: "not-dispatched" });
  expect(f.peer("test-worker").prompts()).toEqual([]);
  expect(await readFile(settingsFile, "utf8")).toBe(damaged);
});

it.each(["turbo", "auto", "default"])(
  "rejects a restricted cold send in native mode %s until switched to Request Review",
  async (mode) => {
    const f = await fixture();
    f.setNativeConfig({ mode });
    const run = f.makeRuntime("restricted");
    const send = () => run.direct(f.workerId, "send", { text: "Restricted input" }, true);
    const result = await send();
    expect(result).toMatchObject({
      accepted: false,
      completed: false,
      reason: "permission_denied",
      controlOutcome: "not-dispatched",
    });
    expect(receipt(f.root, result.requestId)).toMatchObject({ status: "not-dispatched" });
    const lane = f.peer("test-worker");
    expect(lane.prompts()).toEqual([]);
    expect(
      await run.direct(f.workerId, "settings", { permissionMode: "request-review" }, true),
    ).toMatchObject({ accepted: true });
    expect(await send()).toMatchObject({ accepted: true });
    expect(lane.prompts().map(promptText)).toEqual(["Restricted input"]);
    lane.finish(lane.prompts()[0]!.id);
  },
);

it("rechecks a native mode update at the actual prompt write", async () => {
  const f = await fixture();
  f.setNativeConfig({ mode: "plan" });
  const run = f.makeRuntime("native-update");
  await run.web.sessionProviderSettingsState({
    operation: "settings-state",
    sessionId: f.workerId,
  });
  const lane = f.peer("test-worker");
  const prompt = lane.client.prompt.bind(lane.client);
  vi.spyOn(lane.client, "prompt").mockImplementationOnce(async (...args) => {
    // An empty ACP poll can elapse before the runner applies the mode notification.
    const dispatching = await run.live(f.workerId);
    const applied = run.waitLive(
      f.workerId,
      (live) => Number(live.revision) > Number(dispatching.revision),
    );
    lane.update({
      sessionUpdate: "config_option_update",
      configOptions: [{ id: "mode", type: "select", currentValue: "turbo" }],
    });
    await applied;
    return prompt(...args);
  });
  expect(await run.direct(f.workerId, "send", { text: "Restricted input" }, true)).toMatchObject({
    accepted: false,
    reason: "permission_denied",
    controlOutcome: "not-dispatched",
  });
  expect(lane.prompts()).toEqual([]);
});

it("queues negotiated personal input behind a claimed ACP task before the native turn starts", async () => {
  const f = await fixture();
  const run = f.makeRuntime("claimed-fifo");
  await run.direct(f.workerId, "queue-add", { text: "Earlier" });
  const [schedule] = await run.web.serialScheduleList();
  const item = schedule!.next!;
  await run.web.serialSchedule({
    operation: "schedule-prepare",
    sessionId: f.workerId,
    expectedRevision: schedule!.revision,
    runtimeBootId: schedule!.runtimeBootId,
    itemId: item.itemId,
    requestId: item.requestId,
    deviceId: item.deviceId,
  });
  expect(await run.web.projectAgentWorkerSendLive(f.workerId)).toMatchObject({
    status: "idle",
    workerQueueBacklog: true,
  });
  const requestId = randomUUID();
  const result = await run.direct(f.workerId, "send", {
    text: "Later",
    allowQueue: true,
    requestId,
  });
  expect(result).toMatchObject({ status: "queued", queuedSubmission: { id: requestId } });
  expect((await run.queue(f.workerId)).data.map(({ text }) => text)).toEqual(["Earlier", "Later"]);
  expect(f.peers.flatMap((peer) => peer.prompts())).toEqual([]);
});

it("does not lend a queue owner's full access to another device's replacement input", async () => {
  const f = await fixture();
  f.setNativeConfig({ mode: "turbo" });
  const run = f.makeRuntime("restricted-queue");
  const added = await run.direct(f.workerId, "queue-add", { text: "Original full access input" });
  const item = (await run.queue(f.workerId)).data[0]!;
  expect(added).toMatchObject({ accepted: true });
  expect(
    await run.direct(
      f.workerId,
      "queue-update",
      {
        text: "Replacement",
        deviceId: "restricted-device",
        queuedSubmissionId: item.id,
      },
      true,
    ),
  ).toMatchObject({ accepted: true });
  const schedule = (await run.web.serialScheduleList())[0]!;
  expect(schedule.next).toMatchObject({
    deviceId,
    originDeviceId: deviceId,
    editedByDeviceId: "restricted-device",
  });
  const target = {
    sessionId: f.workerId,
    expectedRevision: schedule.revision,
    runtimeBootId: schedule.runtimeBootId,
    itemId: schedule.next!.itemId,
    requestId: schedule.next!.requestId,
    deviceId: schedule.next!.deviceId,
  };
  const previous = await run.web.serialSchedule({ ...target, operation: "schedule-prepare" });
  run.web.invalidateSerialSchedule("restricted-device", false);
  await expect(
    run.web.serialSchedule({
      ...target,
      operation: "schedule-dispatch",
      permitId: previous.permitId,
    }),
  ).rejects.toThrow("schedule-permit-unavailable");
  const prepared = await run.web.serialSchedule({ ...target, operation: "schedule-prepare" });
  expect(
    await run.web.serialSchedule({
      ...target,
      operation: "schedule-dispatch",
      permitId: prepared.permitId,
      restrictNativePolicy: false,
    }),
  ).toMatchObject({
    accepted: false,
    reason: "permission_denied",
    controlOutcome: "not-dispatched",
  });
  expect(f.peers.flatMap((peer) => peer.prompts())).toEqual([]);
  expect(await run.queue(f.workerId)).toMatchObject({
    paused: true,
    data: [{ text: "Replacement" }],
  });
});

describe("Antigravity Worker assignment", () => {
  const readOnly = "antigravity-acp-disabled";

  async function nativeWorker() {
    const workerRef = randomUUID();
    const f = await fixture({ offlineLead: true, workerRef });
    f.trajectory.mockRestore();
    const cli = join(f.root, ".gemini", "antigravity-cli", "conversations");
    const ide = join(f.root, ".gemini", "antigravity-ide", "conversations");
    await mkdir(cli, { recursive: true });
    await mkdir(ide, { recursive: true });
    await writeFile(join(cli, `${workerRef}.db`), "CLI");
    const addIde = () => writeFile(join(ide, `${workerRef}.pb`), "IDE");
    const run = f.makeRuntime("assignment");
    const options = () => run.orchestration.assignmentOptions(f.leadId, workspaceId, [f.workerId]);
    return { f, run, addIde, options };
  }

  it("refuses a native IDE row before probing its external writer or registering a Worker", async () => {
    const f = await fixture({
      offlineLead: true,
      workerRef: `antigravity-local-v1-ide-${randomUUID()}`,
    });
    const run = f.makeRuntime("ide");
    f.outsideWriter.mockResolvedValue("session-open-elsewhere");
    await expect(
      run.orchestration.assignmentOptions(f.leadId, workspaceId, [f.workerId]),
    ).resolves.toMatchObject({
      candidates: [
        {
          reason: readOnly,
          eligibility: {
            availability: { available: false, reason: readOnly },
            actions: { send: false },
          },
        },
      ],
    });
    await expect(run.assign()).rejects.toThrow(readOnly);
    expect(run.orchestration.status(f.leadId)).toBeNull();
    expect(f.outsideWriter).not.toHaveBeenCalled();
    expect(f.peers).toHaveLength(0);
  });

  it("refuses a raw UUID that gained IDE history after candidate lookup", async () => {
    const { f, run, addIde, options } = await nativeWorker();
    await expect(options()).resolves.toMatchObject({ candidates: [{ reason: null }] });
    await addIde();
    f.outsideWriter.mockResolvedValue("session-open-elsewhere");
    await expect(run.assign()).rejects.toThrow(readOnly);
    expect(run.orchestration.status(f.leadId)).toBeNull();
    expect(f.peers).toHaveLength(0);
  });

  it("does not mistake a readable running CLI connection for a writable IDE Worker", async () => {
    const { f, run, addIde, options } = await nativeWorker();
    await expect(run.direct(f.workerId, "send", { text: "Existing turn" })).resolves.toMatchObject({
      accepted: true,
    });
    const peer = f.peers[0]!;
    const prompt = await peer.prompt();
    await expect(options()).resolves.toMatchObject({ candidates: [{ reason: null }] });
    await addIde();
    await expect(run.live(f.workerId)).resolves.toMatchObject({ status: "running" });
    await expect(options()).resolves.toMatchObject({ candidates: [{ reason: readOnly }] });
    await expect(run.assign()).rejects.toThrow(readOnly);
    expect(run.orchestration.status(f.leadId)).toBeNull();
    expect(f.peers.flatMap((lane) => lane.prompts()).map(promptText)).toEqual(["Existing turn"]);
    peer.finish(prompt.id);
  });

  it("rejects an IDE surface appearing while preparing the lead, even with a cold catalog", async () => {
    const { f, run, addIde } = await nativeWorker();
    vi.spyOn(f.store.sessions, "nativeRefHint").mockReturnValue(undefined);
    const persist = vi.fn();
    await expect(
      run.orchestration.assignWorkers({
        sessionId: f.leadId,
        deviceId,
        workspaceId,
        workers: [f.workerId],
        prepareLead: async (register) => {
          await addIde();
          return register();
        },
        beforeRegistration: persist,
      }),
    ).rejects.toThrow(readOnly);
    expect(persist).not.toHaveBeenCalled();
    expect(run.orchestration.status(f.leadId)).toBeNull();
    expect(f.peers).toHaveLength(0);
  });

  it.each([false, true])(
    "only lets the original unbound turn stop after IDE history appears (bound=%s)",
    async (bound) => {
      const { f, run, addIde } = await nativeWorker();
      if (bound) registerDefaultWorker(f);
      await run.assign();
      const overview = () => run.orchestration.overview(f.leadId, workspaceId);
      await expect(
        run.invoke("worker_send", { ...worker, text: "Original" }),
      ).resolves.toMatchObject({
        accepted: true,
      });
      const peer = f.peers[0]!;
      const prompt = await peer.prompt();
      await expect(overview()).resolves.toMatchObject({
        workers: [{ stopEnabled: true, eligibility: { actions: { stop: true } } }],
      });
      await addIde();
      await expect(overview()).resolves.toMatchObject({
        workers: [
          {
            stopEnabled: !bound,
            eligibility: {
              availability: { available: false, reason: readOnly },
              actions: { send: false, stop: !bound },
            },
          },
        ],
      });
      await expect(
        run.invoke("worker_send", { ...worker, text: "Blocked" }),
      ).resolves.toMatchObject({
        accepted: false,
        reason: readOnly,
      });
      const stopped = await run.invoke("worker_stop", worker);
      expect(stopped).toMatchObject({
        accepted: !bound,
        controlOutcome: bound ? "not-dispatched" : "accepted",
      });
      expect(f.peers).toHaveLength(1);
      expect(peer.prompts().map(promptText)).toEqual(["Original"]);
      expect(peer.frames.filter((frame) => frame.method === "session/cancel")).toHaveLength(
        bound ? 0 : 1,
      );
      peer.finish(prompt.id, bound ? "end_turn" : "cancelled");
    },
  );

  it("does not extend the original stop to another turn, an unknown outcome or a disabled policy", async () => {
    let revision: number | undefined = 0;
    vi.spyOn(ProviderPolicy.prototype, "launchRevision").mockImplementation(() => revision);
    const { f, run, addIde } = await nativeWorker();
    await run.assign();
    await run.invoke("worker_send", { ...worker, text: "Original" });
    const peer = f.peers[0]!;
    const prompt = await peer.prompt();
    await addIde();
    const provider = run.web.antigravitySessionProvider() as AntigravitySessionProvider;
    const live = await run.live(f.workerId);
    const canStop = (changes: View = {}) =>
      provider.canStopUnboundTurn(f.workerId, { ...live, ...changes });
    expect(canStop()).toBe(true);
    expect(canStop({ runtimeBootId: "other" })).toBe(false);
    expect(canStop({ workspaceId: "other" })).toBe(false);
    expect(canStop({ turnId: "other" })).toBe(false);
    expect(canStop({ revision: Number(live.revision) - 1 })).toBe(false);
    expect(canStop({ status: "outcome-unknown" })).toBe(false);
    revision = undefined;
    expect(canStop()).toBe(false);
    expect(peer.frames.filter((frame) => frame.method === "session/cancel")).toHaveLength(0);
    peer.finish(prompt.id);
  });

  it("keeps an existing CLI Worker removable but marks it view-only once IDE history exists", async () => {
    const { f, run, addIde } = await nativeWorker();
    await run.assign();
    await addIde();
    await expect(run.orchestration.overview(f.leadId, workspaceId)).resolves.toMatchObject({
      workers: [
        {
          sessionId: f.workerId,
          eligibility: {
            availability: { available: false, reason: readOnly },
            actions: { send: false },
          },
        },
      ],
    });
    await expect(
      run.invoke("worker_send", { ...worker, text: "No native write" }),
    ).resolves.toMatchObject({ accepted: false, reason: readOnly });
    expect(f.peers).toHaveLength(0);
    run.orchestration.removeWorker(f.leadId, f.workerId);
    expect(run.orchestration.status(f.leadId)?.lanes).toHaveLength(0);
  });
});

it("keeps CLI Workers eligible while forbidding an Antigravity lead", async () => {
  const f = await fixture();
  const run = f.makeRuntime("worker-only");
  expect(run.web.antigravityLeadCapable(f.leadId)).toBe(false);
  await expect(run.web.prepareAntigravityLead(f.leadId)).resolves.toBe(false);
  await expect(run.web.antigravityWorkerRefusal(f.workerId)).resolves.toBeNull();
  expect(f.peers).toHaveLength(0);
});

it.each(["metadata-only", "missing", "readable"] as const)(
  "requires a readable native row before a settings read can attach and send (%s)",
  async (availability) => {
    const workerRef = "12345678-1234-1234-1234-123456789abc";
    const f = await fixture({ offlineLead: true, workerRef });
    const directory = await f.useDirectoryPeer({ loadSession: availability !== "metadata-only" });
    directory.setListing((cwd) =>
      availability === "missing" ? [] : [{ sessionId: workerRef, cwd }],
    );
    const run = f.makeRuntime("settings-read-proof");
    const frames = () => f.peers.map((peer) => peer.frames.map(({ method }) => method));
    expect(await run.web.workerSettingsObservation(f.workerId, "antigravity")).toMatchObject({
      available: false,
    });
    expect(frames()).toEqual([]);
    const settings = await run.web.sessionProviderSettingsState({
      operation: "settings-state",
      sessionId: f.workerId,
    });
    const list = ["initialize", "session/list"];
    expect(frames()).toEqual(
      availability === "readable" ? [list, ["initialize", "session/resume"]] : [list],
    );
    const outcome = await run.direct(f.workerId, "send", { text: "Verified input" });

    if (availability !== "readable") {
      expect({ settings, outcome }).toMatchObject({
        settings: { available: false, reason: "session-unavailable" },
        outcome: {
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: "session-unavailable",
        },
      });
      expect(frames()).toEqual([list, list, list]);
    } else {
      expect(settings).toMatchObject({ available: true });
      expect(outcome).toMatchObject({ accepted: true });
      expect(frames()).toEqual([list, ["initialize", "session/resume", "session/prompt"]]);
      expect(f.peers.flatMap((peer) => peer.prompts()).map(promptText)).toEqual(["Verified input"]);
      const peer = f.peer(workerRef);
      peer.finish(peer.prompts()[0]!.id);
    }
  },
);

it.each([
  ["settings read", false],
  ["settings read", true],
  ["send", true],
  ["settings", true],
  ["resident reload", true],
] as const)(
  "never acquires default CLI control from an App proof during %s (catalog hint: %s)",
  async (operation, withHint) => {
    const nativeId = randomUUID();
    const f = await fixture({ offlineLead: true, workerRef: nativeId });
    f.trajectory.mockRestore();
    const cwd = join(f.root, "workspace");
    const cli = join(f.root, ".gemini", "antigravity-cli", "conversations");
    await mkdir(cli, { recursive: true });
    const trajectory = join(cli, `${nativeId}.db`);
    await writeFile(trajectory, "Synthetic default CLI trajectory");
    const directory = await f.useDirectoryPeer();
    directory.setListing((cwd) => [{ sessionId: nativeId, cwd }]);
    const run = f.makeRuntime("default-cli-proof-surface");
    if (operation === "resident reload") {
      expect(await run.direct(f.workerId, "settings", { permissionMode: "plan" })).toMatchObject({
        accepted: true,
      });
      await writeFile(trajectory, "Changed CLI version requires reload");
    }
    const app = join(f.root, ".gemini", "antigravity");
    const conversations = join(app, "conversations");
    const appTrajectory = join(conversations, `${nativeId}.pb`);
    await mkdir(conversations, { recursive: true });
    const summaries = new DatabaseSync(join(app, "conversation_summaries.db"));
    try {
      summaries.exec(`CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,title TEXT,workspace_uris TEXT,last_modified_time TEXT,raw_summary BLOB);
        CREATE TABLE conversations_fts(conversation_id TEXT,chunk_index INTEGER,chunk_first_step INTEGER,chunk_last_step INTEGER,user_body TEXT,agent_body TEXT,user_step_byte_offsets BLOB,agent_step_byte_offsets BLOB)`);
      summaries
        .prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?)")
        .run(nativeId, "App title", JSON.stringify([pathToFileURL(cwd).href]), null, null);
      summaries
        .prepare("INSERT INTO conversations_fts VALUES(?,0,0,1,?,?,?,?)")
        .run(nativeId, "App question", "App reply", Buffer.from("[[0,0]]"), Buffer.from("[[1,0]]"));
    } finally {
      summaries.close();
    }
    const getHint = f.store.sessions.nativeRefHint.bind(f.store.sessions);
    let cachedHint = withHint;
    vi.spyOn(f.store.sessions, "nativeRefHint").mockImplementation((id) =>
      id === f.workerId && !cachedHint ? undefined : getHint(id),
    );
    // Start with a real, empty native list. A same-ID App row selected during
    // resolution may remain the only evidence even if its trajectory disappears.
    directory.setListing(() => []);
    const resolve = f.readers.resolve.getMockImplementation()!;
    let removals = 0;
    f.readers.resolve.mockImplementation(async (id, cursor) => {
      const appAppeared = id === f.workerId && (removals === 0 || operation === "settings");
      if (appAppeared) await writeFile(appTrajectory, "Synthetic App trajectory");
      const source = await resolve(id, cursor);
      if (appAppeared) {
        expect(source).toMatchObject({
          native: { native_ref: nativeId, availability: "readable" },
          proof: "antigravity-app-ide",
        });
        await rm(appTrajectory);
        removals++;
      }
      return source;
    });
    const count = () => f.peers.flatMap(({ frames }) => frames);
    const start = count().length;
    const control = (live: View) =>
      run.control({
        sessionId: f.workerId,
        operation: operation === "settings" ? "settings" : "send",
        deviceId,
        experimentalEnabled: true,
        requestId: randomUUID(),
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        text: "Must not reach native ACP",
        ...(operation === "settings" && { permissionMode: "plan" }),
      });
    if (operation === "settings read") {
      const settings = await run.web.sessionProviderSettingsState({ sessionId: f.workerId });
      expect(count().slice(start)).toEqual([]);
      cachedHint = true;
      const outcome = await run.direct(f.workerId, "send", { text: "No control from App history" });
      expect({ settings, outcome }).toMatchObject({
        settings: { available: false, reason: "session-read-only" },
        outcome: {
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: "session-unavailable",
        },
      });
    } else {
      // Obtain the observed revision without resolving the App candidate first.
      if (operation !== "resident reload")
        directory.setListing((cwd) => [{ sessionId: nativeId, cwd }]);
      const contested = f.readers.resolve.getMockImplementation()!;
      f.readers.resolve.mockImplementation(resolve);
      const live = await run.live(f.workerId);
      directory.setListing(() => []);
      f.readers.resolve.mockImplementation(contested);
      await expect(control(live)).resolves.toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "session-read-only",
      });
    }
    expect(removals).toBeGreaterThanOrEqual(1);
    const submitted = count()
      .slice(start)
      .map(({ method }) => method);
    expect(
      submitted.filter((method) => method !== "initialize" && method !== "session/list"),
    ).toEqual([]);
  },
);

it("revalidates the default CLI directory proof at the resume write", async () => {
  const nativeId = randomUUID();
  const f = await fixture({ offlineLead: true, workerRef: nativeId });
  const directory = await f.useDirectoryPeer();
  directory.setListing((cwd) => [{ sessionId: nativeId, cwd }]);
  const run = f.makeRuntime("default-cli-before-attach");
  const resume = AntigravityAcp.prototype.resumeSession;
  vi.spyOn(AntigravityAcp.prototype, "resumeSession").mockImplementationOnce(function (...args) {
    f.updateCliVersion("new-trajectory", "different-database");
    return resume.apply(this, args);
  });
  expect(
    await run.direct(f.workerId, "send", { text: "Do not send into a replaced store" }),
  ).toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "session-open-elsewhere",
  });
  expect(f.peers.map(({ frames }) => frames.map(({ method }) => method))).toEqual([
    ["initialize", "session/list"],
    ["initialize", "session/list"],
    ["initialize"],
  ]);
});

it.each(["settings read", "settings", "send", "resident reload"] as const)(
  "refuses an unhinted default CLI target replaced after the final native list during %s",
  async (operation) => {
    const nativeId = randomUUID();
    const f = await fixture({ offlineLead: true, workerRef: nativeId });
    f.trajectory.mockRestore();
    const dir = join(f.root, ".gemini", "antigravity-cli", "conversations");
    await mkdir(dir, { recursive: true });
    const trajectory = join(dir, `${nativeId}.db`);
    await writeFile(trajectory, "Initial trajectory");
    const directory = await f.useDirectoryPeer();
    directory.setListing((cwd) => [{ sessionId: nativeId, cwd }]);
    const run = f.makeRuntime("unhinted-source-fence");
    if (operation === "resident reload") {
      expect(await run.direct(f.workerId, "settings", { permissionMode: "plan" })).toMatchObject({
        accepted: true,
      });
      await writeFile(trajectory, "Resident needs reload");
    }
    const list = AntigravitySessions.prototype.list;
    let listed = 0;
    let replaced = false;
    const cut = operation === "settings read" ? 1 : operation === "settings" ? 3 : 2;
    vi.spyOn(AntigravitySessions.prototype, "list").mockImplementation(async function (...args) {
      const listing = await list.apply(this, args);
      if (++listed === cut) {
        expect(listing.sessions).toMatchObject([
          { native_ref: nativeId, availability: "readable" },
        ]);
        await writeFile(`${trajectory}.new`, "Replacement trajectory");
        await rename(`${trajectory}.new`, trajectory);
        replaced = true;
      }
      return listing;
    });
    const hint = f.store.sessions.nativeRefHint.bind(f.store.sessions);
    vi.spyOn(f.store.sessions, "nativeRefHint").mockImplementation((id) =>
      id === f.workerId ? undefined : hint(id),
    );
    const frames = () => f.peers.flatMap((peer) => peer.frames.map(({ method }) => method));
    const start = frames().length;
    const result =
      operation === "settings read"
        ? await run.web.sessionProviderSettingsState({ sessionId: f.workerId })
        : await run.direct(
            f.workerId,
            operation === "settings" ? "settings" : "send",
            operation === "settings"
              ? { permissionMode: "plan" }
              : { text: "Do not send on a replaced source" },
          );
    expect(replaced).toBe(true);
    expect(result).toMatchObject(
      operation === "settings read"
        ? { available: false }
        : { accepted: false, controlOutcome: "not-dispatched" },
    );
    expect(
      frames()
        .slice(start)
        .filter((method) => method !== "initialize" && method !== "session/list"),
    ).toEqual([]);
  },
);

it.each([false, true])(
  "revalidates unbound settings at the native write (resident=%s)",
  async (resident) => {
    const nativeId = randomUUID();
    const f = await fixture({ offlineLead: true, workerRef: nativeId });
    const directory = await f.useDirectoryPeer();
    directory.setListing((cwd) => [{ sessionId: nativeId, cwd }]);
    const run = f.makeRuntime("settings-target-at-write");
    if (resident)
      expect(await run.web.sessionProviderSettingsState({ sessionId: f.workerId })).toMatchObject({
        available: true,
      });
    const set = AntigravityAcp.prototype.setConfigOption;
    vi.spyOn(AntigravityAcp.prototype, "setConfigOption").mockImplementation(function (...args) {
      if (args[2] === "plan") {
        f.store.sessions.sync(workspaceId, "antigravity", [
          { ...f.natives[1]!, availability: "metadata-only" },
        ]);
        expect(f.store.sessions.get(f.workerId)?.availability).toBe("metadata-only");
      }
      return set.apply(this, args);
    });
    await expect(
      run.direct(f.workerId, "settings", { permissionMode: "plan" }),
    ).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
    });
    expect(
      f.peers.flatMap(({ frames }) =>
        frames.filter(({ method }) => method === "session/set_config_option"),
      ),
    ).toEqual([]);
  },
);

it("does not allow a metadata-only native list row to be assigned", async () => {
  const nativeId = randomUUID();
  const f = await fixture({ offlineLead: true, workerRef: nativeId });
  const directory = await f.useDirectoryPeer({ loadSession: false });
  directory.setListing((cwd) => [{ sessionId: nativeId, cwd }]);
  const run = f.makeRuntime("metadata-worker-eligibility");
  expect(
    await run.orchestration.assignmentOptions(f.leadId, workspaceId, [f.workerId]),
  ).toMatchObject({
    candidates: [
      { reason: "session-unavailable", eligibility: { availability: { available: false } } },
    ],
  });
  await expect(run.assign()).rejects.toThrow("session-unavailable");
  expect(run.orchestration.status(f.leadId)?.lanes ?? []).toEqual([]);
  expect(f.peers.flatMap(({ frames }) => frames.map(({ method }) => method))).toEqual([
    "initialize",
    "session/list",
    "initialize",
    "session/list",
  ]);
});

it.each(["healthy native lookup", "transient native lookup failure"] as const)(
  "sends once from a newly assigned Codex Lead with %s",
  async (lookup) => {
    const f = await fixture({ offlineLead: true });
    const { list, listing } = f.useNativeResolution();
    const run = f.makeRuntime("step6");
    await run.assign();
    await run.web.sessionProviderSettingsState({
      operation: "settings-state",
      sessionId: f.workerId,
    });
    expect(await run.invoke("worker_list", {})).toMatchObject({
      workers: [{ worker: "worker-1", agent: "antigravity", status: "idle" }],
    });
    if (lookup === "transient native lookup failure") {
      let readingEligibility = false;
      const refusal = run.web.antigravityWorkerRefusal.bind(run.web);
      vi.spyOn(run.web, "antigravityWorkerRefusal").mockImplementation(async (id, live) => {
        readingEligibility = true;
        try {
          return await refusal(id, live);
        } finally {
          readingEligibility = false;
        }
      });
      list.mockImplementation(async () => {
        if (readingEligibility) throw new Error("antigravity-cli-unavailable");
        return listing;
      });
    }

    const result = await run.invoke("worker_send", { ...worker, text: "Offline step 6 fixture" });
    expect(result.accepted, JSON.stringify(result)).toBe(true);
    expect(f.peers.flatMap((peer) => peer.prompts()).map(promptText)).toEqual([
      "Offline step 6 fixture",
    ]);
  },
);

it.each(["unavailable", "missing-cli", "incomplete", "not-matched"] as const)(
  "reports native directory result %s before a request is issued",
  async (result) => {
    const f = await fixture({ offlineLead: true });
    const { list } = f.useNativeResolution();
    const run = f.makeRuntime("step6-directory");
    await run.assign();
    list.mockClear();
    if (result === "unavailable") list.mockRejectedValue(new Error("private native response"));
    else
      list.mockResolvedValue({
        sessions: [],
        incomplete: result === "incomplete",
        ...(result === "missing-cli" && { noExecutable: true }),
      });

    const diagnostics = startLocalRuntimeDiagnostics(f.root);
    try {
      const refusal = await run.invoke("worker_send", { ...worker, text: "Private prompt" });
      expect(refusal).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: result === "not-matched" ? "session-unavailable" : "antigravity-acp-list",
      });
      expect(refusal.requestId).toBeUndefined();
      expect(list).toHaveBeenCalledTimes(1);
      expect(f.peers.flatMap((peer) => peer.prompts())).toEqual([]);
    } finally {
      await diagnostics.close();
    }

    const trace = await readFile(localRuntimeTracePaths(f.root)[0]!, "utf8");
    expect(trace).toContain('"stage":"eligibility"');
    expect(trace).not.toContain("private native response");
    expect(trace).not.toContain("Private prompt");
    expect(trace).not.toContain(f.workerId);
    expect(trace).not.toContain(f.root);
    const { recentAntigravityAdmissions } = await readRuntimeDiagnostics(f.root);
    expect(recentAntigravityAdmissions).toEqual([
      expect.objectContaining({
        stage: "eligibility",
        result: "refused",
        durationMs: expect.any(Number),
      }),
      expect.objectContaining({
        stage: "initial-live",
        result: "refused",
        durationMs: expect.any(Number),
      }),
      expect.objectContaining({
        stage: "native-list",
        result: result === "missing-cli" ? "unavailable" : result,
        durationMs: expect.any(Number),
      }),
    ]);
    const [row] = recentAntigravityAdmissions;
    expect(parseLocalRuntimeTraceRow({ ...row, sessionId: f.workerId, path: f.root })).toEqual(row);
    expect(
      parseLocalRuntimeTraceRow({ ...row, result: "private native response" }),
    ).toBeUndefined();
  },
);

function registerDefaultWorker(f: Awaited<ReturnType<typeof fixture>>, hostId?: string) {
  const workspace = f.store.workspacePath(workspaceId);
  f.store.sql.run("UPDATE conversation_sessions SET cwd=? WHERE id=?", workspace, f.workerId);
  const binding = {
    sessionId: f.workerId,
    nativeId: f.natives[1]!.native_ref,
    provider: "antigravity" as const,
    slotId: null,
    workspaceId,
    workspaceRoot: workspace,
    verifiedCwd: workspace,
    hostId: hostId ?? managedBindingHostId(f.store.sessions.identitySalt()),
    storageScope: "provider-default" as const,
    ownershipMode: "compat-default" as const,
  };
  expect(registerManagedBinding(f.root, binding).status).toBe("created");
  return binding;
}

it.each([
  [-32002, "session-unavailable"],
  [-32000, "antigravity-login-required"],
] as const)(
  "maps native attach failure %s without discarding a binding or sending a prompt",
  async (code, reason) => {
    const f = await fixture({ offlineLead: true });
    const directory = await f.useDirectoryPeer();
    const binding = registerDefaultWorker(f);
    const run = f.makeRuntime("bound-attach-error");
    f.refuseResume({ code, message: "Local detail should not be sent to the client" });
    expect(await run.direct(f.workerId, "send", { text: "Blocked" })).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason,
    });
    expect(readManagedBinding(f.root, binding).status).toBe("active");
    expect(f.store.sessions.get(f.workerId)).not.toBeNull();
    expect(directory.frames()).toEqual([]);
    expect(f.peers.flatMap((peer) => peer.prompts())).toEqual([]);
    f.refuseResume();
    expect(await run.direct(f.workerId, "send", { text: "Recovered" })).toMatchObject({
      accepted: true,
    });
    const peer = f.peers.at(-1)!;
    const input = await peer.prompt();
    expect(peer.frames.filter(({ method }) => method === "session/resume")).toHaveLength(1);
    expect(peer.prompts()).toHaveLength(1);
    peer.finish(input.id);
    await run.waitLive(f.workerId, (view) => view.completedTurnId === String(input.id));
  },
);

it("resumes the bound default Worker without listing, holding its lease until the runner closes", async () => {
  const f = await fixture({ offlineLead: true });
  const directory = await f.useDirectoryPeer();
  registerDefaultWorker(f);
  directory.setListing(() => []);
  const run = f.makeRuntime("bound-worker");
  await run.assign();

  expect(await run.invoke("worker_send", { ...worker, text: "Resume once" })).toMatchObject({
    accepted: true,
    controlOutcome: "accepted",
  });
  expect(directory.frames()).toEqual([]);
  const resident = f.peer("test-worker");
  expect(resident.frames.filter(({ method }) => method === "session/resume")).toHaveLength(1);
  const prompt = await resident.prompt();
  expect(resident.prompts()).toHaveLength(1);
  expect(() => acquireManagedSessionLease(f.root, f.workerId)).toThrow(
    "session-managed-by-another-runtime",
  );
  resident.finish(prompt.id);
  await run.waitLive(f.workerId, (view) => view.completedTurnId === String(prompt.id));
  await run.close();
  acquireManagedSessionLease(f.root, f.workerId)();
});

it("holds the existing lease across confirmed exit and bound deletion, then replays the original receipt", async () => {
  const f = await fixture({ offlineLead: true });
  await f.useDirectoryPeer();
  const binding = registerDefaultWorker(f);
  const run = f.makeRuntime("bound-delete");
  const exiting = Promise.withResolvers<void>();
  const exited = Promise.withResolvers<void>();
  const spawn = vi.mocked(AntigravityAcp.spawn);
  const makePeer = spawn.getMockImplementation()!;
  spawn.mockImplementationOnce((ticket, args, cwd, env, options) =>
    makePeer(ticket, args, cwd, env, {
      ...options,
      afterExit: () => {
        exiting.resolve();
        void exited.promise.then(() => options?.afterExit?.());
      },
    }),
  );
  expect(await run.web.sessionProviderSettingsState({ sessionId: f.workerId })).toMatchObject({
    available: true,
  });
  const current = await run.live(f.workerId);
  const request = {
    operation: "delete",
    sessionId: f.workerId,
    requestId: randomUUID(),
    deviceId,
    expectedRevision: current.revision,
    runtimeBootId: current.runtimeBootId,
    experimentalEnabled: true,
  };
  const remove = run.web.managedDelete(request);
  try {
    expect(await Promise.race([exiting.promise.then(() => "closing"), remove])).toBe("closing");
    expect(readManagedBinding(f.root, binding).status).toBe("active");
    expect(() => acquireManagedSessionLease(f.root, f.workerId)).toThrow(
      "session-managed-by-another-runtime",
    );
    const forget = f.store.sessions.forget.bind(f.store.sessions);
    vi.spyOn(f.store.sessions, "forget").mockImplementationOnce((ids) => {
      expect(readManagedBinding(f.root, binding).status).toBe("retired");
      expect(() => acquireManagedSessionLease(f.root, f.workerId)).toThrow(
        "session-managed-by-another-runtime",
      );
      forget(ids);
    });
  } finally {
    exited.resolve();
  }
  const result = await remove;
  expect(result).toMatchObject({ accepted: true, deleted: true, requestId: request.requestId });
  expect(await run.web.managedDelete(request)).toEqual(result);
  expect(f.store.sessions.get(f.workerId)).toBeNull();
  expect(f.peer("test-worker").frames.some(({ method }) => method === "session/delete")).toBe(
    false,
  );
  acquireManagedSessionLease(f.root, f.workerId)();
});

it("keeps the binding and the lease when the deleting runtime cannot confirm runner exit", async () => {
  const f = await fixture({ offlineLead: true });
  await f.useDirectoryPeer();
  const binding = registerDefaultWorker(f);
  const run = f.makeRuntime("bound-delete-unconfirmed-exit");
  const exited = Promise.withResolvers<void>();
  const spawn = vi.mocked(AntigravityAcp.spawn);
  const makePeer = spawn.getMockImplementation()!;
  spawn.mockImplementationOnce((ticket, args, cwd, env, options) =>
    makePeer(ticket, args, cwd, env, {
      ...options,
      afterExit: () => void exited.promise.then(() => options?.afterExit?.()),
    }),
  );
  try {
    expect(await run.web.sessionProviderSettingsState({ sessionId: f.workerId })).toMatchObject({
      available: true,
    });
    const current = await run.live(f.workerId);
    const request = {
      operation: "delete",
      sessionId: f.workerId,
      requestId: randomUUID(),
      deviceId,
      expectedRevision: current.revision,
      runtimeBootId: current.runtimeBootId,
      experimentalEnabled: true,
    };
    expect(await run.web.managedDelete(request)).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "session-unavailable",
    });
    expect(readManagedBinding(f.root, binding).status).toBe("active");
    expect(f.store.sessions.get(f.workerId)).not.toBeNull();
    expect(() => acquireManagedSessionLease(f.root, f.workerId)).toThrow(
      "session-managed-by-another-runtime",
    );
    expect(receipt(f.root, request.requestId)).toMatchObject({ status: "not-dispatched" });
  } finally {
    exited.resolve();
    await exited.promise;
  }
  acquireManagedSessionLease(f.root, f.workerId)();
});

it.each(["retry directly", "replay the original"] as const)(
  "allows an explicit deletion after a pre-commit interruption: %s",
  async (recovery) => {
    const f = await fixture({ offlineLead: true });
    await f.useDirectoryPeer();
    const binding = registerDefaultWorker(f);
    const previous = f.makeRuntime("bound-delete-before-commit");
    const before = await previous.live(f.workerId);
    const interrupted = {
      operation: "delete",
      sessionId: f.workerId,
      requestId: randomUUID(),
      deviceId,
      expectedRevision: before.revision,
      runtimeBootId: before.runtimeBootId,
      experimentalEnabled: true,
    };
    claimManagedCommand(
      f.root,
      interrupted.requestId,
      f.workerId,
      controlReceiptFingerprint(stableJson(interrupted)),
      deviceId,
      {
        operation: "delete",
        workspaceId,
        runtimeBootId: interrupted.runtimeBootId,
        expectedRevision: interrupted.expectedRevision,
        executionMode: "antigravity-acp-managed",
      },
    );
    await previous.close();

    const restarted = f.makeRuntime("bound-delete-after-interruption");
    const current = await restarted.live(f.workerId);
    if (recovery === "replay the original") {
      const release = acquireManagedSessionLease(f.root, f.workerId);
      try {
        expect(await restarted.web.managedDelete(interrupted)).toMatchObject({
          controlOutcome: "unknown",
        });
      } finally {
        release();
      }
      expect(await restarted.web.managedDelete(interrupted)).toMatchObject({
        controlOutcome: "not-dispatched",
        reason: "request-interrupted",
      });
    }
    expect(readManagedBinding(f.root, binding).status).toBe("active");
    const request = {
      ...interrupted,
      requestId: randomUUID(),
      runtimeBootId: current.runtimeBootId,
      expectedRevision: current.revision,
    };
    expect(await restarted.web.managedDelete(request)).toMatchObject({
      accepted: true,
      deleted: true,
    });
    expect(receipt(f.root, interrupted.requestId)).toMatchObject({ status: "not-dispatched" });
    expect(readManagedBinding(f.root, binding).status).toBe("retired");
  },
);

it("replays a settled deletion refusal after the session leaves the catalog", async () => {
  const f = await fixture({ offlineLead: true });
  await f.useDirectoryPeer();
  const binding = registerDefaultWorker(f);
  const run = f.makeRuntime("bound-delete-refusal-replay");
  const current = await run.live(f.workerId);
  const request = {
    operation: "delete",
    sessionId: f.workerId,
    requestId: randomUUID(),
    deviceId,
    expectedRevision: current.revision,
    runtimeBootId: current.runtimeBootId,
    experimentalEnabled: false,
  };

  const result = await run.web.managedDelete(request);
  expect(result).toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "stale-or-disabled-control",
  });
  expect(receipt(f.root, request.requestId)).toMatchObject({
    status: "not-dispatched",
    ack: result,
  });
  f.store.sessions.forget([f.workerId]);
  expect(f.store.sessions.get(f.workerId)).toBeNull();

  const replayWithoutProvider = (value: unknown) =>
    managedDeleteWithReceipt(
      f.root,
      value,
      () => undefined,
      (id) => !f.store.sessions.get(id),
    );
  await expect(replayWithoutProvider(request)).resolves.toEqual(result);
  await expect(run.web.managedDelete(request)).resolves.toEqual(result);
  await expect(replayWithoutProvider({ ...request, deviceId: "other-device" })).rejects.toThrow(
    "request-id-reused-with-different-input",
  );
  await expect(replayWithoutProvider({ ...request, experimentalEnabled: true })).rejects.toThrow(
    "request-id-reused-with-different-input",
  );
  expect(readManagedBinding(f.root, binding).status).toBe("active");
  expect(f.peers).toHaveLength(0);
});

it.each(["operation", "session", "device"] as const)(
  "does not replay a deletion refusal without matching %s evidence",
  async (mismatch) => {
    const f = await fixture({ offlineLead: true });
    const request = {
      operation: "delete",
      sessionId: f.workerId,
      requestId: randomUUID(),
      deviceId,
    };
    claimManagedCommand(
      f.root,
      request.requestId,
      mismatch === "session" ? randomUUID() : request.sessionId,
      controlReceiptFingerprint(stableJson(request)),
      mismatch === "device" ? "other-device" : request.deviceId,
      { operation: mismatch === "operation" ? "archive" : request.operation },
    );
    finishManagedCommand(f.root, request.requestId, {
      sessionId: request.sessionId,
      requestId: request.requestId,
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "stale-or-disabled-control",
    });

    await expect(
      managedDeleteWithReceipt(
        f.root,
        request,
        () => undefined,
        () => true,
      ),
    ).rejects.toThrow("unsupported-session-provider-operation");
  },
);

it("keeps a deletion refusal structured when its receipt cannot be settled", async () => {
  const f = await fixture({ offlineLead: true });
  await f.useDirectoryPeer();
  const binding = registerDefaultWorker(f);
  const run = f.makeRuntime("bound-delete-refusal-ledger-failure");
  const current = await run.live(f.workerId);
  const request = {
    operation: "delete",
    sessionId: f.workerId,
    requestId: randomUUID(),
    deviceId,
    expectedRevision: current.revision,
    runtimeBootId: current.runtimeBootId,
    experimentalEnabled: false,
  };
  const ledger = openManagedLedger(f.root, true)!;
  try {
    ledger.exec(`
      CREATE TRIGGER reject_deletion_receipt_update
      BEFORE UPDATE OF result ON managed_commands
      WHEN json_extract(OLD.evidence, '$.operation') = 'delete'
      BEGIN
        SELECT RAISE(ABORT, 'synthetic refusal settlement failure');
      END
    `);
  } finally {
    ledger.close();
  }
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

  await expect(run.web.managedDelete(request)).resolves.toMatchObject({
    accepted: false,
    completed: false,
    controlOutcome: "not-dispatched",
    reason: "stale-or-disabled-control",
    requestId: request.requestId,
  });
  expect(warn.mock.calls).toEqual([
    ["Antigravity bound session deletion: refusal receipt settlement failed"],
  ]);
  expect(receipt(f.root, request.requestId)).toMatchObject({
    found: true,
    status: "unknown",
    ack: null,
    operation: "delete",
  });
  f.store.sessions.forget([f.workerId]);
  await expect(run.web.managedDelete(request)).resolves.toMatchObject({
    controlOutcome: "unknown",
    reason: "request-interrupted",
  });
  expect(readManagedBinding(f.root, binding).status).toBe("active");
  expect(f.peers).toHaveLength(0);
});

it("keeps the accepted deletion receipt when directory cleanup is interrupted", async () => {
  const f = await fixture({ offlineLead: true });
  await f.useDirectoryPeer();
  const binding = registerDefaultWorker(f);
  const run = f.makeRuntime("bound-delete-projection-failure");
  const current = await run.live(f.workerId);
  const request = {
    operation: "delete",
    sessionId: f.workerId,
    requestId: randomUUID(),
    deviceId,
    expectedRevision: current.revision,
    runtimeBootId: current.runtimeBootId,
    experimentalEnabled: true,
  };
  vi.spyOn(f.store.sessions, "forget").mockImplementationOnce(() => {
    throw new Error("synthetic catalog write failure");
  });
  const result = await run.web.managedDelete(request);
  expect(result).toMatchObject({ accepted: true, deleted: true });
  expect(readManagedBinding(f.root, binding).status).toBe("retired");
  expect(f.store.sessions.get(f.workerId)).not.toBeNull();
  const restarted = f.makeRuntime("bound-delete-after-projection-failure");
  expect(await restarted.web.managedDelete(request)).toEqual(result);
  expect(await restarted.live(f.workerId)).toMatchObject({
    status: "unsupported",
    reason: "session-unavailable",
  });
  expect(f.peers).toHaveLength(0);
});

it("rejects bound deletion with queued work before closing the runner", async () => {
  const f = await fixture({ offlineLead: true });
  await f.useDirectoryPeer();
  const binding = registerDefaultWorker(f);
  const run = f.makeRuntime("bound-delete-queued");
  expect(await run.direct(f.workerId, "queue-add", { text: "Fixture queued input" })).toMatchObject(
    {
      accepted: true,
    },
  );
  const current = await run.live(f.workerId);
  const request = {
    operation: "delete",
    sessionId: f.workerId,
    requestId: randomUUID(),
    deviceId,
    expectedRevision: current.revision,
    runtimeBootId: current.runtimeBootId,
    experimentalEnabled: true,
  };
  expect(await run.web.managedDelete(request)).toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "session-busy",
  });
  expect(readManagedBinding(f.root, binding).status).toBe("active");
  expect(await run.queue(f.workerId)).toMatchObject({ data: [expect.anything()] });
  expect(f.peers.flatMap((peer) => peer.prompts())).toEqual([]);
});

it.each([
  "active-turn",
  "pending-receipt",
  "prepared-current-delete",
  "dispatched-previous-delete",
  "other-runtime",
  "unsettled-worker-task",
])("preserves the original binding if deletion meets %s", async (fence) => {
  const f = await fixture({ offlineLead: true });
  await f.useDirectoryPeer();
  const binding = registerDefaultWorker(f);
  const run = f.makeRuntime(`bound-delete-${fence}`);
  let release: (() => void) | undefined;
  if (fence === "active-turn") {
    expect(await run.direct(f.workerId, "send", { text: "Fixture active input" })).toMatchObject({
      accepted: true,
    });
    await f.peer("test-worker").prompt();
  } else if (fence === "pending-receipt") {
    const pending = randomUUID();
    claimManagedCommand(f.root, pending, f.workerId, pending, deviceId, { operation: "send" });
    dispatchManagedCommand(f.root, pending);
  } else if (fence === "prepared-current-delete" || fence === "dispatched-previous-delete") {
    const pending = randomUUID();
    const live = await run.live(f.workerId);
    const current = fence === "prepared-current-delete";
    claimManagedCommand(f.root, pending, f.workerId, pending, deviceId, {
      operation: "delete",
      workspaceId,
      executionMode: "antigravity-acp-managed",
      runtimeBootId: current ? live.runtimeBootId : "previous-boot",
    });
    if (!current) dispatchManagedCommand(f.root, pending);
  } else if (fence === "other-runtime") {
    release = acquireManagedSessionLease(f.root, f.workerId);
  } else {
    await run.assign();
    const owner = run.orchestration.registry.leadOfLane(f.workerId)!;
    const database = openManagedLedger(f.root)!;
    try {
      rememberWorkerTask(
        database,
        owner.lead.sessionId,
        owner.lane.id,
        randomUUID(),
        "worker-send",
      );
    } finally {
      database.close();
    }
  }
  try {
    const current = await run.live(f.workerId);
    const request = {
      operation: "delete",
      sessionId: f.workerId,
      requestId: randomUUID(),
      deviceId,
      expectedRevision: current.revision,
      runtimeBootId: current.runtimeBootId,
      experimentalEnabled: true,
    };
    const reason = {
      "active-turn": "session-busy",
      "pending-receipt": "control-outcome-unconfirmed",
      "prepared-current-delete": "control-outcome-unconfirmed",
      "dispatched-previous-delete": "control-outcome-unconfirmed",
      "other-runtime": "session-managed-by-another-runtime",
      "unsettled-worker-task": "session-busy",
    }[fence];
    expect(await run.web.managedDelete(request)).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason,
    });
    expect(readManagedBinding(f.root, binding).status).toBe("active");
    expect(f.store.sessions.get(f.workerId)).not.toBeNull();
    expect(f.peers.every(({ client }) => client.transportOpen)).toBe(true);
  } finally {
    release?.();
  }
});

it("does not hand the lease to another runtime before the old ACP exit is confirmed", async () => {
  const f = await fixture({ offlineLead: true });
  await f.useDirectoryPeer();
  registerDefaultWorker(f);
  const first = f.makeRuntime("bound-worker-first");
  const second = f.makeRuntime("bound-worker-second");
  await first.assign();
  const exiting = Promise.withResolvers<void>();
  const exited = Promise.withResolvers<void>();
  let closing: Promise<void> | undefined;
  const spawn = vi.mocked(AntigravityAcp.spawn);
  const peer = spawn.getMockImplementation()!;
  spawn.mockImplementationOnce((ticket, args, cwd, env, options) =>
    peer(ticket, args, cwd, env, {
      ...options,
      afterExit: () => {
        exiting.resolve();
        void exited.promise.then(() => options?.afterExit?.());
      },
    }),
  );
  try {
    expect(await first.web.sessionProviderSettingsState({ sessionId: f.workerId })).toMatchObject({
      available: true,
    });
    closing = first.close();
    expect(await Promise.race([exiting.promise.then(() => "closing"), closing])).toBe("closing");
    expect(f.peer("test-worker").client.transportOpen).toBe(false);
    expect(await second.invoke("worker_send", { ...worker, text: "Wait for exit" })).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "session-managed-by-another-runtime",
    });
    expect(f.peers).toHaveLength(1);
  } finally {
    exited.resolve();
    await closing;
  }
  expect(await second.invoke("worker_send", { ...worker, text: "After exit" })).toMatchObject({
    accepted: true,
    controlOutcome: "accepted",
  });
  expect(f.peers).toHaveLength(2);
  expect(f.peer("test-worker").prompts().map(promptText)).toEqual(["After exit"]);
});

it("refuses bound cold attachment while another runtime holds the session lease", async () => {
  const f = await fixture({ offlineLead: true });
  const directory = await f.useDirectoryPeer();
  registerDefaultWorker(f);
  const run = f.makeRuntime("bound-worker-busy");
  await run.assign();
  const release = acquireManagedSessionLease(f.root, f.workerId);
  try {
    expect(await run.invoke("worker_send", { ...worker, text: "Do not send" })).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "session-managed-by-another-runtime",
    });
    expect(directory.frames()).toEqual([]);
    expect(f.peers).toEqual([]);
  } finally {
    release();
  }
});

it.each(["retired", "other-host", "changed-registration", "removed-registration"] as const)(
  "does not fall back to native listing when the existing binding is %s",
  async (change) => {
    const f = await fixture({ offlineLead: true });
    const directory = await f.useDirectoryPeer();
    const binding = registerDefaultWorker(
      f,
      change === "other-host" ? "different-host" : undefined,
    );
    if (change === "retired") retireManagedBinding(f.root, binding);
    const run = f.makeRuntime("bound-worker-rejected");
    if (change !== "other-host" && change !== "retired") {
      await run.assign();
      if (change === "changed-registration")
        f.store.sql.run("UPDATE workspaces SET canonical_path=? WHERE id=?", f.root, workspaceId);
      else vi.spyOn(f.store.workspaces, "scopeRegistration").mockReturnValue(undefined);
    }
    expect(await run.live(f.workerId)).toMatchObject({
      status: "unsupported",
      reason: "session-unavailable",
    });
    expect(directory.frames()).toEqual([]);
    expect(f.peers).toEqual([]);
  },
);

it("checks the bound database version at the native resume write", async () => {
  const f = await fixture({ offlineLead: true });
  const directory = await f.useDirectoryPeer();
  registerDefaultWorker(f);
  const run = f.makeRuntime("bound-worker-before-resume");
  await run.assign();
  const resume = AntigravityAcp.prototype.resumeSession;
  vi.spyOn(AntigravityAcp.prototype, "resumeSession").mockImplementationOnce(function (
    this: AntigravityAcp,
    ...args
  ) {
    f.updateCliVersion("changed-before-write");
    return resume.apply(this, args);
  });

  expect(await run.invoke("worker_send", { ...worker, text: "Do not write" })).toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "session-open-elsewhere",
  });
  expect(directory.frames()).toEqual([]);
  expect(f.peers.flatMap(({ frames }) => frames.map(({ method }) => method))).toEqual([
    "initialize",
  ]);
  acquireManagedSessionLease(f.root, f.workerId)();
});

it("refuses a bound Worker before prompt if its binding retires during attachment", async () => {
  const f = await fixture({ offlineLead: true });
  const directory = await f.useDirectoryPeer();
  const binding = registerDefaultWorker(f);
  const run = f.makeRuntime("bound-worker-mid-attach");
  await run.assign();
  f.afterNextAttachment(() => {
    retireManagedBinding(f.root, binding);
  });
  expect(await run.invoke("worker_send", { ...worker, text: "Do not send" })).toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "session-unavailable",
  });
  expect(directory.frames()).toEqual([]);
  expect(f.peer("test-worker").prompts()).toEqual([]);
  acquireManagedSessionLease(f.root, f.workerId)();
});

it("lists twice for cold Worker dispatch, then sends again on the resident without listing", async () => {
  const f = await fixture({ offlineLead: true });
  const directory = await f.useDirectoryPeer();
  const run = f.makeRuntime("worker-native-directory");
  await run.assign();
  const before = directory.frames().length;

  const first = await run.invoke("worker_send", { ...worker, text: "Cold send" });
  expect(first).toMatchObject({ accepted: true, controlOutcome: "accepted" });
  const resident = f.peer("test-worker");
  const prompt = await resident.prompt();
  expect(prompt.params?.sessionId).toBe("test-worker");
  expect(directory.frames().map(({ params }) => params?.cwd)).toEqual(
    Array.from({ length: before + 2 }, () => f.store.workspacePath(workspaceId)),
  );
  resident.finish(prompt.id);
  await run.waitLive(f.workerId, (view) => view.completedTurnId === String(prompt.id));
  expect(directory.frames().length - before).toBe(2);

  directory.setListing(() => []);
  expect(await run.invoke("worker_send", { ...worker, text: "Warm send" })).toMatchObject({
    accepted: true,
    controlOutcome: "accepted",
  });
  expect(resident.prompts().map(promptText)).toEqual(["Cold send", "Warm send"]);
  expect(directory.frames().length - before).toBe(2);
  expect(f.peer("test-worker")).toBe(resident);
  resident.finish(resident.prompts()[1]!.id);
});

it.each([
  "CLI database identity",
  "CLI database version",
  "registered workspace",
  "catalog workdir",
  "catalog classification",
  "native hint",
  "launch policy",
] as const)(
  "rechecks the directory before dispatch when the resident's %s changes",
  async (change) => {
    let revision = 0;
    vi.spyOn(ProviderPolicy.prototype, "launchRevision").mockImplementation(() => revision);
    const f = await fixture({ offlineLead: true });
    const { list } = f.useNativeResolution();
    const run = f.makeRuntime("worker-directory-changed");
    await run.assign();
    await run.web.sessionProviderSettingsState({ sessionId: f.workerId });
    const resident = f.peer("test-worker");
    list.mockClear().mockResolvedValue({ sessions: [], incomplete: false });

    if (change === "CLI database identity") f.updateCliVersion("fixture-v1", "replacement");
    if (change === "CLI database version") f.updateCliVersion("fixture-v2");
    if (change === "launch policy") revision++;
    if (change === "native hint")
      vi.spyOn(f.store.sessions, "nativeRefHint").mockReturnValue(undefined);
    if (change === "catalog workdir")
      f.store.sql.run("UPDATE conversation_sessions SET cwd=? WHERE id=?", f.root, f.workerId);
    if (change === "catalog classification")
      f.store.sql.run("UPDATE conversation_sessions SET sidechain=1 WHERE id=?", f.workerId);
    if (change === "registered workspace") {
      // The old directory is now inside the new root, so mere containment still passes.
      f.store.sql.run("UPDATE workspaces SET canonical_path=? WHERE id=?", f.root, workspaceId);
    }

    expect(await run.invoke("worker_send", { ...worker, text: "Do not dispatch" })).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "session-unavailable",
    });
    expect(list).toHaveBeenCalledOnce();
    expect(resident.prompts()).toEqual([]);
  },
);

it.each(["missing", "present"] as const)(
  "rechecks a resident target's listing after the last local proof changes (%s)",
  async (listed) => {
    const f = await fixture({ offlineLead: true });
    const { list, listing } = f.useNativeResolution();
    const run = f.makeRuntime("worker-last-resident-check", async () => {
      let reads = 0;
      f.trajectory.mockImplementation(() => ({
        cli: ++reads <= 3 ? "fixture-v1" : "fixture-replaced",
        cliDatabaseIdentity: "fixture-cli-db",
        appIde: null,
      }));
    });
    await run.assign();
    await run.web.sessionProviderSettingsState({ sessionId: f.workerId });
    const resident = f.peer("test-worker");
    list
      .mockClear()
      .mockResolvedValue(listed === "present" ? listing : { sessions: [], incomplete: false });

    const result = await run.invoke("worker_send", {
      ...worker,
      text: "Send only after relisting",
    });
    expect.soft(list).toHaveBeenCalledOnce();
    expect(resident.prompts()).toEqual([]);
    const prompts = f.peers.flatMap((peer) => peer.prompts());
    if (listed === "missing") {
      expect.soft(prompts).toEqual([]);
      expect(result).toMatchObject({
        accepted: false,
        reason: "session-unavailable",
        controlOutcome: "not-dispatched",
      });
    } else {
      expect(result).toMatchObject({ accepted: true, controlOutcome: "accepted" });
      expect(prompts.map(promptText)).toEqual(["Send only after relisting"]);
      f.peer("test-worker").finish(prompts[0]!.id);
    }
  },
);

it.each(["matched", "metadata-only", "missing", "failed"] as const)(
  "requires this native listing before resolving or sending to a default CLI summary (%s)",
  async (listing) => {
    const id = "12345678-1234-1234-1234-123456789abc";
    const f = await fixture({ offlineLead: true, workerRef: id });
    f.trajectory.mockRestore();
    const root = join(f.root, ".gemini", "antigravity-cli");
    await mkdir(join(root, "conversations"), { recursive: true });
    const trajectory = new DatabaseSync(join(root, "conversations", id + ".db"));
    trajectory.exec("CREATE TABLE steps(uid TEXT PRIMARY KEY)");
    trajectory.close();
    const summaries = new DatabaseSync(join(root, "conversation_summaries.db"));
    try {
      summaries.exec(
        "CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, last_modified_time TEXT, raw_summary BLOB)",
      );
      summaries
        .prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?)")
        .run(
          id,
          "Local summary",
          JSON.stringify([pathToFileURL(join(f.root, "workspace")).href]),
          null,
          null,
        );
    } finally {
      summaries.close();
    }
    const { list, listing: native } = f.useNativeResolution();
    if (listing === "metadata-only")
      list.mockResolvedValue({
        sessions: native.sessions.map((row) => ({ ...row, availability: "metadata-only" })),
        incomplete: false,
      });
    if (listing === "missing") list.mockResolvedValue({ sessions: [], incomplete: false });
    if (listing === "failed") list.mockRejectedValue(new Error("Synthetic list failure"));
    const run = f.makeRuntime("default-cli-list-evidence");
    const result = await run.direct(f.workerId!, "send", { text: "Synthetic send" }, true);
    if (listing !== "matched") {
      const reason = listing === "failed" ? "antigravity-acp-list" : "session-unavailable";
      expect(result).toMatchObject({ accepted: false, controlOutcome: "not-dispatched", reason });
      if (listing !== "metadata-only")
        await expect(f.readers.events({ sessionId: f.workerId!, limit: 10 })).rejects.toThrow(
          reason,
        );
      expect(f.peers.flatMap(({ frames }) => frames)).toEqual([]);
    } else {
      expect(result).toMatchObject({ accepted: true });
      const peer = f.peer(id);
      expect(peer.prompts()).toHaveLength(1);
      peer.finish(peer.prompts()[0]!.id);
    }
  },
);

it("carries a structured refusal when the native database changes during listing", async () => {
  const f = await fixture();
  const targets = new AntigravityTargets(
    {
      store: f.store,
      sessions: f.readers,
      dataDir: f.root,
    },
    {
      enabled: () => true,
      runner: () => undefined,
      checkWritable: async () => {},
      checkTrajectory: vi
        .fn()
        .mockReturnValueOnce({ cli: "before", cliDatabaseIdentity: "fixture-db", appIde: null })
        .mockReturnValue({ cli: "after", cliDatabaseIdentity: "fixture-db", appIde: null }),
    },
  );

  const result = targets.lookup(f.workerId, false, "send");
  await expect(result).rejects.toBeInstanceOf(AcpUndispatchedError);
  await expect(result).rejects.toMatchObject({ reason: "session-open-elsewhere" });
  expect(f.peers).toEqual([]);
});

it.each([
  ["registration", "session-unavailable"],
  ["catalog workdir", "session-unavailable"],
  ["catalog classification", "session-unavailable"],
  ["CLI database identity", "session-open-elsewhere"],
  ["policy", "stale-or-disabled-control"],
  ["App trajectory", "request_failed"],
] as const)(
  "checks %s locally after resume and before accepting the runner",
  async (change, reason) => {
    let revision = 0;
    vi.spyOn(ProviderPolicy.prototype, "launchRevision").mockImplementation(() => revision);
    const f = await fixture({ offlineLead: true });
    const directory = await f.useDirectoryPeer();
    const run = f.makeRuntime("worker-cold-local-check");
    await run.assign();
    const before = directory.frames().length;
    let bindingCheck: Promise<unknown> | undefined;
    if (change === "policy") {
      const connect = AntigravityManagedRunner.connect.bind(AntigravityManagedRunner);
      vi.spyOn(AntigravityManagedRunner, "connect").mockImplementationOnce((...args) => {
        const options = args[8]!;
        const beforeConfigure = options.beforeConfigure!;
        options.beforeConfigure = (nativeId) => {
          revision++;
          bindingCheck = Promise.resolve().then(() => beforeConfigure(nativeId));
          return bindingCheck.then(() => undefined);
        };
        return connect(...args);
      });
    } else {
      f.afterNextAttachment(() => {
        if (change === "registration")
          f.store.sql.run("UPDATE workspaces SET canonical_path=? WHERE id=?", f.root, workspaceId);
        if (change === "catalog workdir")
          f.store.sql.run("UPDATE conversation_sessions SET cwd=? WHERE id=?", f.root, f.workerId);
        if (change === "catalog classification")
          f.store.sql.run("UPDATE conversation_sessions SET sidechain=1 WHERE id=?", f.workerId);
        if (change === "CLI database identity") f.updateCliVersion("fixture-v2", "replacement");
        if (change === "App trajectory")
          f.trajectory.mockReturnValue({
            cli: "fixture-v1",
            cliDatabaseIdentity: "fixture-cli-db",
            appIde: "fixture-pb",
          });
      });
    }
    expect(await run.invoke("worker_send", { ...worker, text: "Do not dispatch" })).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason,
    });

    if (change === "policy") {
      expect(bindingCheck).toBeDefined();
      await expect(bindingCheck).rejects.toBeInstanceOf(AcpUndispatchedError);
      await expect(bindingCheck).rejects.toMatchObject({ reason: "stale-or-disabled-control" });
    }
    expect(directory.frames().length - before).toBe(2);
    expect(f.peer("test-worker").prompts()).toEqual([]);
    expect(f.peer("test-worker").client.transportOpen).toBe(false);
  },
);

it("refuses a resident prompt if the registered workspace changes at the native write boundary", async () => {
  const f = await fixture({ offlineLead: true });
  const { list } = f.useNativeResolution();
  const run = f.makeRuntime("resident-write-binding-change");
  await run.assign();
  await run.web.sessionProviderSettingsState({ sessionId: f.workerId });
  const resident = f.peer("test-worker");

  list.mockClear();
  const prompt = resident.client.prompt.bind(resident.client);
  vi.spyOn(resident.client, "prompt").mockImplementationOnce((...args) => {
    f.store.sql.run("UPDATE workspaces SET canonical_path=? WHERE id=?", f.root, workspaceId);
    return prompt(...args);
  });

  const result = await run.invoke("worker_send", { ...worker, text: "Do not dispatch" });
  expect(result).toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "session-unavailable",
  });
  expect(receipt(f.root, result.requestId)).toMatchObject({ status: "not-dispatched" });
  expect(resident.prompts()).toEqual([]);
  expect(list).not.toHaveBeenCalled();
});

it("refuses before the prompt when the same listing failure happens during dispatch", async () => {
  const f = await fixture({ offlineLead: true });
  const { list } = f.useNativeResolution();
  const run = f.makeRuntime("step6-dispatch-directory", async () => {
    list.mockRejectedValue(new Error("antigravity-cli-unavailable"));
  });
  await run.assign();
  list.mockClear();
  const refusal = await run.invoke("worker_send", { ...worker, text: "Must not reach ACP" });
  expect(refusal).toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "antigravity-acp-list",
    requestId: expect.any(String),
  });
  expect(list).toHaveBeenCalledTimes(2);
  expect(f.peers.flatMap((peer) => peer.prompts())).toEqual([]);
});

it("checks for a newly opened App again after the next task passes eligibility", async () => {
  const f = await fixture({ offlineLead: true });
  const { list } = f.useNativeResolution();
  const run = f.makeRuntime("step6-late-app", async () => {
    f.outsideWriter.mockImplementation(async (fresh) => (fresh ? "session-open-elsewhere" : null));
  });
  await run.assign();
  await run.web.sessionProviderSettingsState({
    operation: "settings-state",
    sessionId: f.workerId,
  });
  list.mockClear();

  const diagnostics = startLocalRuntimeDiagnostics(f.root);
  try {
    const refusal = await run.invoke("worker_send", { ...worker, text: "Must not reach ACP" });
    expect(refusal).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "session-open-elsewhere",
      requestId: expect.any(String),
    });
    // The resident avoids enumeration, so the fresh writer check must still refuse it.
    expect(list).not.toHaveBeenCalled();
    expect(f.outsideWriter).toHaveBeenLastCalledWith(true);
    expect(f.peers.flatMap((peer) => peer.prompts())).toEqual([]);
  } finally {
    await diagnostics.close();
  }
  const { recentAntigravityAdmissions } = await readRuntimeDiagnostics(f.root);
  expect(recentAntigravityAdmissions.map(({ stage, result }) => [stage, result])).toEqual([
    ["dispatch-check", "refused"],
    ["eligibility", "ready"],
    ["initial-live", "read"],
  ]);
});

it("rejects the send before the first prompt if a later setter resets the confirmed model", async () => {
  const f = await fixture();
  const original = f.makeRuntime("before-reset");
  expect(
    await original.direct(f.workerId, "settings", {
      model: "saved-model",
      permissionMode: "plan",
    }),
  ).toMatchObject({ accepted: true });
  await original.close();

  f.setNativeConfig({ model: "default-model", mode: "request-review" });
  f.setConfigureBehavior((id, config) => {
    if (id === "mode") config.model = "default-model";
  });
  const after = f.makeRuntime("after-reset");
  const requestId = randomUUID();
  await expect(
    after.direct(f.workerId, "send", { text: "Must not be written", requestId }),
  ).resolves.toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "session-unavailable",
  });
  expect(
    f
      .peer("test-worker")
      .frames.filter(({ method }) => method === "session/set_config_option")
      .map(({ params }) => [params?.configId, params?.value]),
  ).toEqual([
    ["model", "saved-model"],
    ["mode", "plan"],
  ]);
  expect(f.peers.flatMap((peer) => peer.prompts())).toEqual([]);
  expect(receipt(f.root, requestId)).toMatchObject({ found: false });
});

it.each(["authorization", "target writer", "prompt writer", "prompt trajectory"] as const)(
  "settles an Antigravity report refused at %s without writing a prompt",
  async (refusal) => {
    const f = await fixture();
    const run = f.makeRuntime("report-boundary");
    await run.web.sessionProviderSettingsState({
      operation: "settings-state",
      sessionId: f.workerId,
    });
    const lane = f.peer("test-worker");
    let authorized = true;
    let writerOccupied = true;
    const reports = new MessageLeadReports({
      live: run.live,
      queue: run.queue,
      receipt: leadReportReceiptReader(() => f.root),
      control: (value, report?: { beforeDispatch(): void }) => {
        if (refusal === "authorization") authorized = false;
        if (refusal === "target writer" || refusal === "prompt writer")
          f.outsideWriter.mockImplementation(async (fresh) =>
            writerOccupied && fresh === (refusal === "prompt writer")
              ? "session-open-elsewhere"
              : null,
          );
        return run.web.managedControl(value, false, { report }) as Promise<View>;
      },
    });
    if (refusal === "prompt trajectory") {
      const prompt = lane.client.prompt.bind(lane.client);
      vi.spyOn(lane.client, "prompt").mockImplementationOnce((...args) => {
        f.updateCliVersion("external-update");
        return prompt(...args);
      });
    }
    const reportId = randomUUID();
    const send = () => reports.send(f.workerId, deviceId, "Report", () => authorized, reportId);
    const error = await send().catch((failure: unknown) => failure);
    expect(lane.prompts()).toEqual([]);
    expect(error).toBeInstanceOf(LeadReportNotDispatched);
    expect(reportFailure(error)).toMatchObject({
      code: refusal === "authorization" ? "report-authorization-changed" : "session-open-elsewhere",
    });
    expect(receipt(f.root, reportId)).toMatchObject(
      refusal === "target writer"
        ? { found: false }
        : {
            status: "not-dispatched",
            ack: {
              reason: refusal === "authorization" ? "access_changed" : "session-open-elsewhere",
            },
          },
    );
    if (refusal === "target writer") {
      writerOccupied = false;
      await expect(send()).resolves.toBe(false);
      await expect(send()).resolves.toBe(false);
      expect(receipt(f.root, reportId)).toMatchObject({ status: "accepted" });
      expect(receipt(f.root, leadReportAttemptId(reportId, 1))).toMatchObject({ found: false });
      expect(lane.prompts().map(promptText)).toEqual(["Report"]);
      lane.finish(lane.prompts()[0]!.id);
    }
  },
);

it("lets a Worker finish and report once when the App opens, but refuses the next task", async () => {
  const f = await fixture(true, true);
  const replay = vi.spyOn(AntigravitySessions.prototype, "readHandoff");
  const delivered = Promise.withResolvers<string>();
  // The fixture lead shares the fake AGY runtime. Use a separate report sink so the
  // global App guard applies only to the Worker, as it would for a Codex Lead.
  const sendReport = vi
    .spyOn(MessageLeadReports.prototype, "send")
    .mockImplementation(async (id, _device, report) => {
      expect(id).toBe(f.leadId);
      delivered.resolve(report);
      return false;
    });
  const run = f.makeRuntime("external-app");
  await run.assign();
  const first = await run.invoke("worker_send", { ...worker, text: "First" });
  expect(first).toMatchObject({ accepted: true });
  const lane = f.peer("test-worker");
  const frame = await lane.prompt();
  f.outsideWriter.mockResolvedValue("session-open-elsewhere");
  await expect(run.live(f.workerId)).resolves.toMatchObject({
    status: "running",
    stopEnabled: true,
  });
  await expect(run.web.antigravityWorkerRefusal(f.workerId)).resolves.toBe(
    "session-open-elsewhere",
  );

  finishWithReply(lane, frame);
  await run.waitEnd(String(first.requestId));
  expect(await delivered.promise).toContain("Worker finished the fixture");
  expect(replay).not.toHaveBeenCalled();
  await run.waitLive(
    f.workerId,
    (live) =>
      live.completedTurnId === String(frame.id) &&
      live.status === "idle" &&
      live.sendEnabled === true &&
      live.reason === null,
  );
  const commands = commandRows(f.root);
  const second = await run.invoke("worker_send", { ...worker, text: "While occupied" });
  expect(second).toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "session-open-elsewhere",
  });
  expect(second.requestId).toBeUndefined();
  expect(commandRows(f.root)).toEqual(commands);
  expect(lane.prompts().map(promptText)).toEqual(["First"]);
  await run.orchestration.catchUp();
  expect(sendReport).toHaveBeenCalledTimes(1);
});

it("delivers the terminal report after delayed history, when the Worker can accept another task", async () => {
  const f = await fixture(true, true);
  const historyStarted = Promise.withResolvers<void>();
  const history = Promise.withResolvers<ReturnType<typeof handoffFixture>>();
  vi.spyOn(AntigravitySessions.prototype, "readHandoff").mockImplementationOnce(() => {
    historyStarted.resolve();
    return history.promise;
  });
  const run = f.makeRuntime("delayed-history");
  await run.assign();
  const first = await run.invoke("worker_send", { ...worker, text: "First task" });
  expect(first).toMatchObject({ accepted: true });
  const lane = f.peer("test-worker");
  const frame = await lane.prompt();
  // Keep the report observable in the registry while the synthetic history reader is held.
  run.orchestration.pause(f.leadId);
  finishWithReply(lane, frame);
  try {
    await historyStarted.promise;
    await expect(run.live(f.workerId)).resolves.toMatchObject({
      status: "idle",
      sendEnabled: false,
      historySyncPending: true,
      reason: null,
    });
    await run.orchestration.catchUp();
    expect(run.orchestration.status(f.leadId)?.pendingReports).toEqual([]);
    run.orchestration.resume(f.leadId, deviceId);
    const early = await run.invoke("worker_send", { ...worker, text: "During history read" });
    expect(early).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "worker-busy",
    });
    expect(early.requestId).toBeUndefined();
  } finally {
    run.orchestration.resume(f.leadId, deviceId);
    history.resolve(handoffFixture());
  }

  await run.waitEnd(String(first.requestId));
  await run.waitLive(f.leadId, (live) => live.status === "running");
  const lead = f.peer("test-lead");
  const report = await lead.prompt();
  const followup = await run.invoke("worker_send", { ...worker, text: "Second task" });
  expect(followup).toMatchObject({ accepted: true, controlOutcome: "accepted" });
  expect(promptText(report)).toContain("Worker finished the fixture");
  expect(lane.prompts().map(promptText)).toEqual(["First task", "Second task"]);
  expect(lead.prompts()).toEqual([report]);
});

it("reports the observed terminal once when history recovery reaches its deadline", async () => {
  const f = await fixture(true, true);
  const historyStarted = Promise.withResolvers<void>();
  const history = Promise.withResolvers<ReturnType<typeof handoffFixture>>();
  vi.spyOn(AntigravitySessions.prototype, "readHandoff").mockImplementationOnce(() => {
    historyStarted.resolve();
    return history.promise;
  });
  const run = f.makeRuntime("history-deadline");
  await run.assign();
  const first = await run.invoke("worker_send", { ...worker, text: "Complete before timeout" });
  expect(first).toMatchObject({ accepted: true });
  const lane = f.peer("test-worker");
  const frame = await lane.prompt();
  run.orchestration.pause(f.leadId);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    finishWithReply(lane, frame);
    await historyStarted.promise;
    await vi.advanceTimersByTimeAsync(14_999);
    expect(run.orchestration.status(f.leadId)?.pendingReports).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await run.waitEnd(String(first.requestId));
    expect(run.orchestration.status(f.leadId)?.pendingReports).toEqual([
      expect.stringContaining("turn ended: completed"),
    ]);
  } finally {
    vi.useRealTimers();
    history.resolve(handoffFixture());
  }
  run.orchestration.resume(f.leadId, deviceId);
  const followup = await run.invoke("worker_send", { ...worker, text: "After history timeout" });
  expect(followup).toMatchObject({ accepted: true, controlOutcome: "accepted" });
  expect(f.peers.flatMap((peer) => peer.prompts()).map(promptText)).toContain(
    "After history timeout",
  );
});

describe("Antigravity A3 over isolated ACP", () => {
  it("reads idle live, capabilities and settings from the resident when the native list is unavailable", async () => {
    const f = await fixture();
    const { list } = f.useNativeResolution();
    const run = f.makeRuntime("resident-read");
    const settings = () =>
      run.web.sessionProviderSettingsState({
        operation: "settings-state",
        sessionId: f.workerId,
      });
    const mounted = await settings();
    const peers = [...f.peers];
    list.mockClear().mockRejectedValue(new Error("synthetic list timeout"));
    await expect(run.live(f.workerId)).resolves.toMatchObject({
      status: "idle",
      revision: mounted.revision,
    });
    await expect(
      run.web.managedQuery({
        operation: "capabilities",
        sessionId: f.workerId,
        experimentalEnabled: true,
      }),
    ).resolves.toMatchObject({ features: { "settings-state": { available: true } } });
    await expect(settings()).resolves.toEqual(mounted);
    await expect(run.web.antigravityWorkerRefusal(f.workerId)).resolves.toBeNull();
    await expect(run.web.antigravityWorkerEvents(f.workerId, 10)).resolves.toBeNull();
    await expect(
      (
        run.web.antigravitySessionProvider() as AntigravitySessionProvider
      ).workerSettingsObservation(f.workerId),
    ).resolves.toMatchObject({ current: { model: "native-model" } });
    expect(list).not.toHaveBeenCalled();
    expect(f.peers).toEqual(peers);
  });

  it.each([
    ["external writer", "session-open-elsewhere"],
    ["App or IDE trajectory", "session-read-only"],
    ["missing CLI database", "session-unavailable"],
  ])("preserves the resident read rejection for %s", async (change, reason) => {
    const f = await fixture();
    const { list } = f.useNativeResolution();
    const run = f.makeRuntime("resident-read-denial");
    const settings = () =>
      run.web.sessionProviderSettingsState({
        operation: "settings-state",
        sessionId: f.workerId,
      });
    await settings();
    if (change === "external writer") f.outsideWriter.mockResolvedValue("session-open-elsewhere");
    else
      f.trajectory.mockReturnValue({
        cli: change === "missing CLI database" ? null : "fixture-v1",
        cliDatabaseIdentity: change === "missing CLI database" ? null : "fixture-cli-db",
        appIde: change === "App or IDE trajectory" ? "fixture-pb" : null,
      });
    list.mockClear();
    await expect(run.live(f.workerId)).resolves.toMatchObject({
      status: "unsupported",
      reason,
      sendEnabled: false,
    });
    await expect(settings()).resolves.toMatchObject({ available: false, reason });
    expect(list).not.toHaveBeenCalled();
    expect(f.peers).toHaveLength(1);
  });

  it.each([
    "no hint",
    "different hint",
    "workspace moved",
    "failed runner",
    "new policy revision",
    "policy disabled",
  ])("does not skip the directory for a resident with %s", async (change) => {
    let revision: number | undefined = 0;
    vi.spyOn(ProviderPolicy.prototype, "launchRevision").mockImplementation(() => revision);
    const f = await fixture();
    const { list } = f.useNativeResolution();
    const run = f.makeRuntime("resident-fast-path-scope");
    await run.web.sessionProviderSettingsState({
      operation: "settings-state",
      sessionId: f.workerId,
    });
    switch (change) {
      case "no hint":
      case "different hint":
        vi.spyOn(f.store.sessions, "nativeRefHint").mockReturnValue(
          change === "no hint" ? undefined : "other-native",
        );
        break;
      case "workspace moved": {
        const newWorkspace = join(f.root, "moved");
        await mkdir(newWorkspace);
        f.store.sql.run(
          "UPDATE workspaces SET canonical_path=? WHERE id=?",
          newWorkspace,
          workspaceId,
        );
        break;
      }
      case "failed runner": {
        const snapshot = AntigravityManagedRunner.prototype.snapshot;
        vi.spyOn(AntigravityManagedRunner.prototype, "snapshot").mockImplementation(
          function (this: AntigravityManagedRunner) {
            return { ...snapshot.call(this), status: "failed" };
          },
        );
        break;
      }
      case "new policy revision":
        revision = 1;
        break;
      case "policy disabled":
        revision = undefined;
        break;
    }
    list.mockClear().mockResolvedValue({ sessions: [], incomplete: false });
    const provider = run.web.antigravitySessionProvider() as AntigravitySessionProvider;
    await expect(provider.live(f.workerId)).resolves.toMatchObject({
      status: "unsupported",
      reason: change === "policy disabled" ? "antigravity-acp-disabled" : "session-unavailable",
    });
    expect(list).toHaveBeenCalledTimes(change === "policy disabled" ? 0 : 1);
  });

  it("falls back to a fresh list when the checked runner disconnects before serving live", async () => {
    const f = await fixture();
    const { list } = f.useNativeResolution();
    const run = f.makeRuntime("resident-disconnect");
    await run.web.sessionProviderSettingsState({
      operation: "settings-state",
      sessionId: f.workerId,
    });
    const client = f.peer("test-worker").client;
    const snapshot = AntigravityManagedRunner.prototype.snapshot;
    vi.spyOn(AntigravityManagedRunner.prototype, "snapshot").mockImplementationOnce(
      function (this: AntigravityManagedRunner) {
        queueMicrotask(() => client.shutdown());
        return snapshot.call(this);
      },
    );
    list.mockClear().mockResolvedValue({ sessions: [], incomplete: false });
    const provider = run.web.antigravitySessionProvider() as AntigravitySessionProvider;
    await expect(provider.live(f.workerId)).resolves.toMatchObject({
      status: "unsupported",
      reason: "session-unavailable",
      sendEnabled: false,
    });
    expect(list).toHaveBeenCalledOnce();
  });

  it("falls back to a fresh list if the registered runner was replaced during the check", async () => {
    const f = await fixture();
    const { list } = f.useNativeResolution();
    const run = f.makeRuntime("resident-replaced");
    const provider = run.web.antigravitySessionProvider() as AntigravitySessionProvider;
    const settings = () => provider.settingsState({ sessionId: f.workerId });
    const first = await settings();
    const oldClient = f.peer("test-worker").client;
    // Keep the old transport observable to prove that checking connectivity alone is insufficient.
    const close = AntigravityManagedRunner.prototype.close;
    vi.spyOn(AntigravityManagedRunner.prototype, "close").mockImplementationOnce(
      function (this: AntigravityManagedRunner) {
        if (this.client !== oldClient) close.call(this);
      },
    );
    cleanups.push(() => oldClient.shutdown());
    const checked = Promise.withResolvers<string | null>();
    f.outsideWriter.mockReturnValueOnce(checked.promise);
    const read = provider.live(f.workerId);
    try {
      f.updateCliVersion("replacement", "replacement-database");
      const second = await settings();
      expect(second.settingsScope).not.toBe(first.settingsScope);
      expect(oldClient.transportOpen).toBe(true);
      list.mockClear().mockResolvedValue({ sessions: [], incomplete: false });
    } finally {
      checked.resolve(null);
    }
    await expect(read).resolves.toMatchObject({
      status: "unsupported",
      reason: "session-unavailable",
    });
    expect(list).toHaveBeenCalledOnce();
  });

  it("lists before the cold settings read and before replacing its runner after a database change", async () => {
    const f = await fixture();
    const { list } = f.useNativeResolution();
    const run = f.makeRuntime("settings-database-change");
    const settings = () =>
      run.web.sessionProviderSettingsState({
        operation: "settings-state",
        sessionId: f.workerId,
      });
    const first = await settings();
    expect(first.available).toBe(true);
    expect(list).toHaveBeenCalledOnce();
    expect(f.peers).toHaveLength(1);
    list.mockClear();
    f.updateCliVersion("new-file-stat", "different-database");
    const second = await settings();
    expect(second.available).toBe(true);
    expect(second.settingsScope).not.toBe(first.settingsScope);
    expect(f.peers).toHaveLength(2);
    expect(list).toHaveBeenCalledOnce();
  });

  it("skips lists on a resident send and keeps settings and active-runner controls", async () => {
    const f = await fixture();
    const { list } = f.useNativeResolution();
    const run = f.makeRuntime("resident-write-validation");
    await run.web.sessionProviderSettingsState({
      operation: "settings-state",
      sessionId: f.workerId,
    });
    list.mockClear();
    expect(await run.direct(f.workerId, "settings", { permissionMode: "plan" })).toMatchObject({
      accepted: true,
    });
    expect(list).toHaveBeenCalledTimes(2);
    list.mockClear();
    expect(await run.direct(f.workerId, "send", { text: "proven write" })).toMatchObject({
      accepted: true,
    });
    expect(list).not.toHaveBeenCalled();
    list.mockClear();
    const peer = f.peer("test-worker");
    await peer.prompt();
    peer.permit(9);
    const { turnId } = await run.waitLive(
      f.workerId,
      ({ status }) => status === "waiting-approval",
    );
    expect(
      await run.direct(f.workerId, "approve", { approvalId: "9", decision: "allow", turnId }),
    ).toMatchObject({ accepted: true });
    expect(list).toHaveBeenCalledTimes(2);
    list.mockClear();
    expect(await run.direct(f.workerId, "stop", { turnId })).toMatchObject({ accepted: true });
    expect(list).not.toHaveBeenCalled();
  });

  it("recovers one workspace list after three sessions observed a temporary failure", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const f = await fixture();
      const { list } = f.useNativeResolution();
      const run = f.makeRuntime("list-recovery");
      const sources = [f.natives[0]!, f.natives[1]!, { ...f.natives[1]!, native_ref: "third" }];
      f.store.sessions.sync(workspaceId, "antigravity", sources);
      const ids = sources.map(({ native_ref }) => f.store.sessions.id("antigravity", native_ref));
      list.mockResolvedValue({ sessions: [], incomplete: true });
      await Promise.all(
        ids.map((sessionId) =>
          expect(
            run.web.managedQuery({ operation: "capabilities", sessionId }),
          ).resolves.toMatchObject({
            status: "unsupported",
            reason: "antigravity-acp-list",
            features: {
              "settings-state": { available: false, reason: "antigravity-acp-list" },
              settings: { available: false, reason: "antigravity-acp-list" },
            },
          }),
        ),
      );
      expect(list).toHaveBeenCalledTimes(3);
      list.mockResolvedValue({ sessions: sources, incomplete: false });
      await vi.advanceTimersByTimeAsync(1_999);
      expect(list).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(list).toHaveBeenCalledTimes(4);
      expect(run.invalidations).toHaveLength(ids.length);
      for (const id of ids)
        expect(run.invalidations).toContainEqual({ id, domains: ["capabilities", "settings"] });
      await expect(
        run.web.managedQuery({ operation: "capabilities", sessionId: ids[0]! }),
      ).resolves.toMatchObject({
        features: { "settings-state": { available: true } },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["launch revision", "workspace path"] as const)(
    "replaces a pending list recovery when the %s changes",
    async (change) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        let revision = 0;
        vi.spyOn(ProviderPolicy.prototype, "launchRevision").mockImplementation(() => revision);
        const f = await fixture();
        const { list, listing } = f.useNativeResolution();
        const run = f.makeRuntime("replace-pending-directory-recovery");
        const read = (sessionId: string) =>
          run.web.sessionProviderSettingsState({ operation: "settings-state", sessionId });
        list.mockResolvedValue({ sessions: [], incomplete: true });
        await expect(read(f.leadId)).resolves.toMatchObject({ reason: "antigravity-acp-list" });
        await vi.advanceTimersByTimeAsync(1_000);
        const timers = vi.getTimerCount();
        if (change === "launch revision") revision++;
        else {
          const moved = join(f.root, "moved");
          await mkdir(moved);
          f.store.sql.run(
            "UPDATE workspaces SET canonical_path = ? WHERE id = ?",
            moved,
            workspaceId,
          );
        }
        await expect(read(f.workerId)).resolves.toMatchObject({ reason: "antigravity-acp-list" });
        expect(vi.getTimerCount()).toBe(timers);
        list.mockResolvedValue(listing);
        await vi.advanceTimersByTimeAsync(1_999);
        expect(list).toHaveBeenCalledTimes(2);
        expect(run.invalidations).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        expect(list).toHaveBeenCalledTimes(3);
        expect(list.mock.lastCall?.[0]).toBe(f.store.workspacePath(workspaceId));
        expect(run.invalidations).toEqual([
          { id: f.workerId, domains: ["capabilities", "settings"] },
        ]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("queues a new list recovery behind an obsolete in-flight read", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let revision = 0;
      vi.spyOn(ProviderPolicy.prototype, "launchRevision").mockImplementation(() => revision);
      const f = await fixture();
      const { list, listing } = f.useNativeResolution();
      const run = f.makeRuntime("replace-active-directory-recovery");
      const read = (sessionId: string) =>
        run.web.sessionProviderSettingsState({ operation: "settings-state", sessionId });
      list.mockResolvedValue({ sessions: [], incomplete: true });
      await expect(read(f.leadId)).resolves.toMatchObject({ reason: "antigravity-acp-list" });
      const started = Promise.withResolvers<void>();
      const old = Promise.withResolvers<typeof listing>();
      list.mockImplementationOnce(() => {
        started.resolve();
        return old.promise;
      });
      await vi.advanceTimersByTimeAsync(2_000);
      await started.promise;
      expect(list).toHaveBeenCalledTimes(2);
      revision++;
      await expect(read(f.workerId)).resolves.toMatchObject({ reason: "antigravity-acp-list" });
      list.mockResolvedValue(listing);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(list).toHaveBeenCalledTimes(3);
      expect(run.invalidations).toEqual([]);
      old.resolve(listing);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(list).toHaveBeenCalledTimes(3);
      expect(run.invalidations).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(list).toHaveBeenCalledTimes(4);
      expect(run.invalidations).toEqual([
        { id: f.workerId, domains: ["capabilities", "settings"] },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    "exhausted",
    "complete-miss",
    "closed before timer",
    "closed during read",
    "disabled after failure",
    "disabled during read",
  ] as const)("does not keep retrying or publish a stale invalidation for %s", async (scenario) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let revision: number | undefined = 0;
      vi.spyOn(ProviderPolicy.prototype, "launchRevision").mockImplementation(() => revision);
      const f = await fixture();
      const { list, listing } = f.useNativeResolution();
      const run = f.makeRuntime("bounded-directory-recovery");
      const completeMiss = scenario === "complete-miss";
      list.mockResolvedValue({ sessions: [], incomplete: !completeMiss });
      await expect(
        run.web.sessionProviderSettingsState({
          operation: "settings-state",
          sessionId: f.workerId,
        }),
      ).resolves.toMatchObject({
        available: false,
        reason: completeMiss ? "session-unavailable" : "antigravity-acp-list",
      });
      expect(list).toHaveBeenCalledOnce();
      if (scenario === "closed before timer") await run.close();
      if (scenario === "disabled after failure") revision = undefined;
      if (scenario === "exhausted") {
        for (const [index, delay] of [2_000, 6_000, 18_000].entries()) {
          await vi.advanceTimersByTimeAsync(delay - 1);
          expect(list).toHaveBeenCalledTimes(index + 1);
          await vi.advanceTimersByTimeAsync(1);
          expect(list).toHaveBeenCalledTimes(index + 2);
        }
      } else if (scenario.endsWith("during read")) {
        const started = Promise.withResolvers<void>();
        const result = Promise.withResolvers<typeof listing>();
        list.mockImplementationOnce(() => {
          started.resolve();
          return result.promise;
        });
        await vi.advanceTimersByTimeAsync(2_000);
        await started.promise;
        if (scenario === "closed during read") await run.close();
        else revision = undefined;
        result.resolve(listing);
      }
      await vi.advanceTimersByTimeAsync(40_000);
      expect(list).toHaveBeenCalledTimes(
        scenario === "exhausted" ? 4 : scenario.endsWith("during read") ? 2 : 1,
      );
      expect(run.invalidations).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
  it("rejects an unscoped old revision after an option is removed", async () => {
    const f = await fixture();
    const run = f.makeRuntime("direct-settings-removal");
    await run.web.sessionProviderSettingsState({
      operation: "settings-state",
      sessionId: f.workerId,
    });
    const peer = f.peer("test-worker");
    const updateModels = async (models: string[]) => {
      const current = await run.live(f.workerId);
      const advanced = run.waitLive(
        f.workerId,
        (live) => Number(live.revision) > Number(current.revision),
      );
      peer.update({
        sessionUpdate: "config_option_update",
        configOptions: [
          {
            id: "model",
            currentValue: "native-model",
            options: models.map((value) => ({ value })),
          },
          { id: "mode", currentValue: "request-review", options: [{ value: "request-review" }] },
        ],
      });
      return advanced;
    };
    const clicked = await updateModels(["native-model", "removed-model"]);
    await updateModels(["native-model"]);
    expect(
      await run.direct(f.workerId, "settings", {
        model: "removed-model",
        expectedRevision: clicked.revision,
      }),
    ).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "stale-or-disabled-control",
    });
    expect(peer.frames.filter(({ method }) => method === "session/set_config_option")).toEqual([]);
  });

  it("rejects a pre-restart settings revision even with the new boot and scope", async () => {
    const f = await fixture();
    const read = (run: ReturnType<typeof f.makeRuntime>) =>
      run.web.sessionProviderSettingsState({ operation: "settings-state", sessionId: f.workerId });
    const old = f.makeRuntime("settings-previous-runtime");
    const previous = await read(old);
    await old.close();

    const next = f.makeRuntime("settings-new-runtime");
    const current = await read(next);
    const peer = f.peer("test-worker");
    expect(current.runtimeBootId).not.toBe(previous.runtimeBootId);
    expect(current.settingsScope).not.toBe(previous.settingsScope);
    const writesAfterRead = peer.frames.length;
    const nativeWrites = () =>
      peer.frames
        .slice(writesAfterRead)
        .filter(({ method }) => method === "session/set_config_option");
    const submit = (expectedRevision: unknown) =>
      next.direct(f.workerId, "settings", {
        expectedRevision,
        expectedSettingsScope: current.settingsScope,
        permissionMode: "plan",
      });

    expect(await submit(previous.revision)).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "stale-or-disabled-control",
    });
    expect(nativeWrites()).toEqual([]);
    expect(await submit(current.revision)).toMatchObject({ accepted: true });
    expect(nativeWrites()).toHaveLength(1);
  });

  it("invalidates the old settings revision when assignment and release happen between reads", async () => {
    const f = await fixture(true);
    const run = f.makeRuntime("settings-role-roundtrip");
    const settings = await run.web.sessionProviderSettingsState({
      operation: "settings-state",
      sessionId: f.workerId,
    });
    const peer = f.peer("test-worker");
    expect(await run.assign()).toMatchObject({ designated: true });
    expect(await run.orchestration.release(f.leadId)).toBe(true);
    const advanced = run.waitLive(
      f.workerId,
      (live) => Number(live.revision) === Number(settings.revision) + 3,
    );
    peer.update({ sessionUpdate: "available_commands_update", availableCommands: [] });
    const result = await run.direct(f.workerId, "settings", {
      permissionMode: "plan",
      expectedRevision: settings.revision,
      expectedSettingsScope: settings.settingsScope,
    });
    expect(result).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "stale-or-disabled-control",
    });
    expect(peer.frames.filter(({ method }) => method === "session/set_config_option")).toEqual([]);
    await advanced;
  });

  it.each([
    "own confirmation",
    "model resets effort in a notification and response",
    "model resets effort in the response only",
    "native effort notification after model confirmation",
    "native effort in the response after model confirmation",
    "native conversation change",
    "native mode change",
    "native mode change in the setter response",
    "native conversation change during the last setter",
    "native model reverts after announcing target",
    "native trajectory change",
    "caller revokes permission after the first setter",
  ] as const)("rechecks every setter after %s", async (scenario) => {
    const f = await fixture();
    const resetsEffort = scenario.startsWith("model resets effort");
    const effortChangesAfterConfirmation = scenario.startsWith("native effort ");
    const includesEffort = resetsEffort || effortChangesAfterConfirmation;
    const changeInLastSetter = scenario === "native conversation change during the last setter";
    if (includesEffort) f.setNativeConfig({ thought_level: "high" });
    let revoked = false;
    const nativeOptions = (model: string, mode: string, effort?: string) => [
      ...(effort ? [{ id: "thought_level", currentValue: effort, options: effortChoices }] : []),
      {
        id: "model",
        currentValue: model,
        options: [{ value: "native-model" }, { value: "new-model" }],
      },
      {
        id: "mode",
        currentValue: mode,
        options: [{ value: "request-review" }, { value: "plan" }, { value: "turbo" }],
      },
    ];
    f.setConfigureBehavior((id, config) => {
      if (id !== (changeInLastSetter ? "mode" : "model") || config.model !== "new-model") return;
      const peer = f.peer("test-worker");
      const notifyOptions = () =>
        peer.update({
          sessionUpdate: "config_option_update",
          configOptions: nativeOptions(config.model, config.mode!, config.thought_level),
        });
      if (includesEffort) config.thought_level = "medium";
      if (scenario === "model resets effort in the response only") return;
      if (scenario === "native mode change in the setter response") {
        config.mode = "turbo";
        return;
      }
      if (scenario === "caller revokes permission after the first setter") revoked = true;
      if (scenario === "native conversation change" || changeInLastSetter)
        peer.update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Unrelated native output" },
        });
      else if (scenario === "native mode change")
        peer.update({ sessionUpdate: "current_mode_update", currentModeId: "turbo" });
      else if (scenario === "native model reverts after announcing target") {
        peer.update({ sessionUpdate: "current_model_update", currentModelId: "new-model" });
        peer.update({ sessionUpdate: "current_model_update", currentModelId: "native-model" });
      } else if (scenario === "native trajectory change") f.updateCliVersion("new-trajectory");
      else notifyOptions();
      if (effortChangesAfterConfirmation) {
        config.thought_level = "high";
        if (scenario === "native effort notification after model confirmation") notifyOptions();
      }
    });
    const run = f.makeRuntime("settings-per-write");
    const settings = await run.web.sessionProviderSettingsState({
      operation: "settings-state",
      sessionId: f.workerId,
    });
    const peer = f.peer("test-worker");
    const advanced = run.waitLive(
      f.workerId,
      (live) => Number(live.revision) > Number(settings.revision),
    );
    peer.update({
      sessionUpdate: "config_option_update",
      configOptions: nativeOptions(
        "native-model",
        "request-review",
        includesEffort ? "high" : undefined,
      ),
    });
    const clicked = await advanced;
    const requestId = randomUUID();
    const checkGrant = vi.fn(() => {
      if (revoked) throw new Error("permission_denied");
    });
    const result = await run.web.managedControl(
      {
        operation: "settings",
        sessionId: f.workerId,
        deviceId,
        experimentalEnabled: true,
        runtimeBootId: clicked.runtimeBootId,
        model: "new-model",
        ...(includesEffort && { effort: "low" }),
        permissionMode: "plan",
        requestId,
        expectedRevision: clicked.revision,
        expectedSettingsScope: settings.settingsScope,
      },
      true,
      { beforeWorkerDispatch: checkGrant },
    );
    const writes = peer.frames
      .filter(({ method }) => method === "session/set_config_option")
      .map(({ params }) => params?.configId);
    if (scenario === "own confirmation" || resetsEffort) {
      expect(result).toMatchObject({ accepted: true, completed: true });
      expect(writes).toEqual(resetsEffort ? ["model", "thought_level", "mode"] : ["model", "mode"]);
      const persisted = JSON.parse(
        await readFile(join(f.root, "antigravity-session-settings.json"), "utf8"),
      );
      expect(persisted["test-worker"]).toEqual({
        model: "new-model",
        ...(resetsEffort && { thought_level: "low" }),
        mode: "plan",
      });
    } else {
      expect(writes).toEqual(changeInLastSetter ? ["model", "mode"] : ["model"]);
      expect(result).toMatchObject({
        accepted: false,
        controlOutcome: "unknown",
        reason:
          scenario === "native trajectory change"
            ? "session-open-elsewhere"
            : revoked
              ? "permission_denied"
              : "stale-or-disabled-control",
      });
      expect(receipt(f.root, requestId)).toMatchObject({ status: "unknown", ack: result });
    }
    expect(checkGrant).toHaveBeenCalledTimes(writes.length + Number(revoked));
    expect(peer.prompts()).toEqual([]);
  });

  it.each([
    { announced: "new-model", replyModel: "new-model", rejection: undefined },
    {
      announced: "another-model",
      replyModel: "new-model",
      rejection: "stale-or-disabled-control",
    },
    { announced: "new-model", replyModel: "native-model", rejection: "session-unavailable" },
  ])(
    "handles a model-only write announcing $announced before the reply reports $replyModel",
    async ({ announced, replyModel, rejection }) => {
      const f = await fixture();
      f.setConfigureBehavior((id, config) => {
        if (id !== "model") return;
        f.peer("test-worker").update({
          sessionUpdate: "current_model_update",
          currentModelId: announced,
        });
        config.model = replyModel;
      });
      const run = f.makeRuntime("model-announcement");
      const requestId = randomUUID();
      const result = await run.direct(f.workerId, "settings", { model: "new-model", requestId });
      expect(result).toMatchObject(
        rejection
          ? { accepted: false, controlOutcome: "unknown", reason: rejection }
          : { accepted: true, completed: true },
      );
      const peer = f.peer("test-worker");
      expect(
        peer.frames
          .filter(({ method }) => method === "session/set_config_option")
          .map(({ params }) => [params?.configId, params?.value]),
      ).toEqual([["model", "new-model"]]);
      expect(peer.prompts()).toEqual([]);
      const persisted = JSON.parse(
        await readFile(join(f.root, "antigravity-session-settings.json"), "utf8"),
      );
      expect(persisted["test-worker"].model).toBe(rejection ? "native-model" : "new-model");
      if (rejection)
        expect(receipt(f.root, requestId)).toMatchObject({ status: "unknown", ack: result });
    },
  );

  it.each([true, false])(
    "keeps the restricted native policy with settings scope %s",
    async (scoped) => {
      const f = await fixture();
      const run = f.makeRuntime("restricted-native-settings");
      const settings = await run.web.sessionProviderSettingsState({
        operation: "settings-state",
        sessionId: f.workerId,
      });
      const result = await run.direct(
        f.workerId,
        "settings",
        {
          permissionMode: "turbo",
          expectedRevision: settings.revision,
          ...(scoped && { expectedSettingsScope: settings.settingsScope }),
        },
        true,
      );
      expect(result).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "permission_denied",
      });
      expect(
        f.peer("test-worker").frames.filter(({ method }) => method === "session/set_config_option"),
      ).toEqual([]);
    },
  );

  it("admits a settings click when the CLI WAL changes and reloads only for the next turn", async () => {
    const f = await fixture();
    const run = f.makeRuntime("settings-with-new-wal");
    const readSettings = () =>
      run.web.sessionProviderSettingsState({ operation: "settings-state", sessionId: f.workerId });
    const mounted = await readSettings();
    const resident = f.peer("test-worker");
    const choicesPublished = run.waitLive(
      f.workerId,
      (live) => Number(live.revision) > Number(mounted.revision),
    );
    resident.update({
      sessionUpdate: "config_option_update",
      configOptions: [
        {
          id: "model",
          currentValue: "native-model",
          options: [{ value: "native-model" }, { value: "new-model" }],
        },
        {
          id: "mode",
          currentValue: "request-review",
          options: [{ value: "request-review" }, { value: "plan" }],
        },
      ],
    });
    await choicesPublished;
    const form = await readSettings();
    const live = await run.live(f.workerId);
    expect(live.revision).toBe(form.revision);
    expect(live.status).toBe("idle");
    f.updateCliVersion("same-database-new-wal-stat");
    const admission = await readSettings();
    const body = { expectedRevision: form.revision, model: "new-model", permissionMode: "plan" };
    validateSessionActionSnapshot(
      { operation: "settings", body, workspaceId, sessionId: f.workerId },
      admission as unknown as SessionActionSnapshot,
      { available: true },
      "acp-managed",
    );
    expect(admission.settingsScope).toBe(form.settingsScope);
    expect(admission.settingsRevisionFloor).toBe(form.settingsRevisionFloor);
    expect(f.peers).toEqual([resident]);

    const result = await run.direct(f.workerId, "settings", {
      ...body,
      expectedSettingsScope: admission.settingsScope,
    });
    expect(result).toMatchObject({ accepted: true, completed: true });
    expect(
      resident.frames
        .filter(({ method }) => method === "session/set_config_option")
        .map(({ params }) => [params?.configId, params?.value]),
    ).toEqual([
      ["model", "new-model"],
      ["mode", "plan"],
    ]);
    expect(await readSettings()).toMatchObject({
      settingsScope: form.settingsScope,
      current: { model: "new-model", permissionMode: "plan" },
    });
    expect(f.peers).toEqual([resident]);

    expect(
      await run.direct(f.workerId, "send", { text: "First turn after settings" }),
    ).toMatchObject({
      accepted: true,
    });
    const reloaded = f.peer("test-worker");
    expect(reloaded).not.toBe(resident);
    expect(resident.prompts()).toEqual([]);
    expect(reloaded.prompts()).toHaveLength(1);
    reloaded.finish(reloaded.prompts()[0]!.id);
  });

  it.each([
    "display updates",
    "settings change",
    "target replacement",
    "target replacement without a settings scope",
    "completed turn",
    "Worker assignment",
    "external writer",
    "change before native write",
    "removed option before native write",
  ])("revalidates the assembled settings scope across %s", async (change) => {
    const f = await fixture(change === "Worker assignment");
    const run = f.makeRuntime("settings-admission");
    const readSettings = () =>
      run.web.sessionProviderSettingsState({
        operation: "settings-state",
        sessionId: f.workerId,
      });
    const settings = await readSettings();
    const initial = await run.live(f.workerId);
    expect(initial.revision).toBe(settings.revision);
    const lane = f.peer("test-worker");
    const sendOption = {
      permissionMode: "plan",
      expectedRevision: initial.revision,
      expectedSettingsScope: change.endsWith("without a settings scope")
        ? undefined
        : settings.settingsScope,
    };
    const update = async (update: View) => {
      const current = await run.live(f.workerId);
      const next = run.waitLive(
        f.workerId,
        (live) => Number(live.revision) > Number(current.revision),
      );
      lane.update(update);
      await next;
    };
    if (change === "display updates") {
      await update({ sessionUpdate: "available_commands_update", availableCommands: [] });
      await update({ sessionUpdate: "usage_update", used: 20, size: 500 });
      await update({ sessionUpdate: "current_mode_update", currentModeId: "request-review" });
    } else if (change === "settings change") {
      // A→B→A still invalidates the earlier request.
      await update({ sessionUpdate: "current_mode_update", currentModeId: "plan" });
      await update({ sessionUpdate: "current_mode_update", currentModeId: "request-review" });
    } else if (change.startsWith("target replacement")) {
      f.updateCliVersion("target-replaced", "replacement-cli-db");
      expect((await readSettings()).settingsScope).not.toBe(settings.settingsScope);
    } else if (change === "Worker assignment") {
      expect(await run.assign()).toMatchObject({ designated: true });
    } else if (change === "external writer") {
      f.outsideWriter.mockResolvedValue("session-open-elsewhere");
    } else if (change === "completed turn") {
      expect(await run.direct(f.workerId, "send", { text: "A newer fixture turn" })).toMatchObject({
        accepted: true,
      });
      const prompt = await lane.prompt();
      lane.finish(prompt.id);
      await run.waitLive(f.workerId, (live) => live.completedTurnId === String(prompt.id));
    }
    if (change.endsWith("before native write")) {
      f.outsideWriter.mockImplementation(async (fresh) => {
        if (fresh) {
          f.outsideWriter.mockResolvedValue(null);
          const next = run.waitLive(
            f.workerId,
            (live) => Number(live.revision) > Number(initial.revision),
          );
          lane.update(
            change === "removed option before native write"
              ? {
                  sessionUpdate: "config_option_update",
                  configOptions: [
                    { id: "model", currentValue: "native-model" },
                    {
                      id: "mode",
                      currentValue: "request-review",
                      options: [{ value: "request-review" }],
                    },
                  ],
                }
              : { sessionUpdate: "current_mode_update", currentModeId: "turbo" },
          );
          await next;
        }
        return null;
      });
    } else if (change === "external writer") {
      expect(await readSettings()).toMatchObject({
        available: false,
        reason: "session-open-elsewhere",
      });
    } else {
      expect((await readSettings()).revision).toBeGreaterThan(Number(initial.revision));
    }
    const setters = () =>
      f.peers.flatMap((peer) =>
        peer.frames.filter(({ method }) => method === "session/set_config_option"),
      );
    const beforeSubmit = setters().length;
    const result = await run.direct(f.workerId, "settings", sendOption);
    const writes = setters().slice(beforeSubmit);
    if (change === "display updates") {
      expect(result).toMatchObject({ accepted: true, completed: true });
      expect(writes.map(({ params }) => [params?.configId, params?.value])).toEqual([
        ["mode", "plan"],
      ]);
      expect(await readSettings()).toMatchObject({ current: { permissionMode: "plan" } });
    } else {
      expect(result).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason:
          change === "removed option before native write"
            ? "unsupported_permission_mode"
            : change === "external writer"
              ? "session-open-elsewhere"
              : "stale-or-disabled-control",
      });
      expect(writes).toEqual([]);
    }
    expect(f.peers.flatMap((peer) => peer.prompts())).toHaveLength(
      change === "completed turn" ? 1 : 0,
    );
  });

  it.each(["cold attachment", "warm reload"])(
    "dispatches a Worker task once after a %s emits multiple revisions",
    async (scenario) => {
      const f = await fixture(true);
      const run = f.makeRuntime(scenario);
      await run.assign();
      const warm = scenario === "warm reload";
      if (warm) {
        await run.web.sessionProviderSettingsState({
          operation: "settings-state",
          sessionId: f.workerId,
        });
        f.updateCliVersion("fixture-v2");
      }
      const before = await run.live(f.workerId);
      const advanced = Number(before.revision) + (warm ? 5 : 4);
      f.afterNextAttachment(async () => {
        const updated = run.waitLive(f.workerId, (live) => live.revision === advanced);
        const attached = f.peer("test-worker");
        for (let index = 0; index < 4; index++)
          attached.update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        await updated;
      });
      const result = await run.invoke("worker_send", { ...worker, text: "Run after loading" });
      expect(result).toMatchObject({ accepted: true, controlOutcome: "accepted" });
      expect(receipt(f.root, result.requestId)).toMatchObject({
        status: "accepted",
        expectedRevision: before.revision,
      });
      expect(f.peers).toHaveLength(warm ? 2 : 1);
      expect(f.peers.flatMap((peer) => peer.prompts()).map(promptText)).toEqual([
        "Run after loading",
      ]);
      const lane = f.peer("test-worker");
      lane.finish(lane.prompts()[0]!.id);
    },
  );

  it.each(["attaching", "after native write"] as const)(
    "shares the result of an identical replay %s",
    async (phase) => {
      const f = await fixture();
      const run = f.makeRuntime("concurrent-replay");
      const live = await run.live(f.workerId);
      const request = {
        operation: "send",
        sessionId: f.workerId,
        requestId: randomUUID(),
        deviceId,
        experimentalEnabled: true,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        text: "Send exactly once",
      };
      const waiting = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      if (phase === "attaching") {
        f.afterNextAttachment(async () => {
          const advanced = run.waitLive(
            f.workerId,
            (view) => view.revision === Number(live.revision) + 1,
          );
          f.peer("test-worker").update({
            sessionUpdate: "available_commands_update",
            availableCommands: [],
          });
          await advanced;
          waiting.resolve();
          await release.promise;
        });
      } else {
        const nativePrompt = AntigravityAcp.prototype.prompt;
        vi.spyOn(AntigravityAcp.prototype, "prompt").mockImplementationOnce(async function (
          this: AntigravityAcp,
          ...args
        ) {
          const id = await nativePrompt.apply(this, args);
          waiting.resolve();
          await release.promise;
          return id;
        });
      }

      const first = run.control(request);
      await waiting.promise;
      const replay = run.control({ ...request });
      const conflict = run.control({ ...request, text: "Conflicting input" });
      try {
        if (phase === "attaching")
          expect(receipt(f.root, request.requestId)).toMatchObject({ found: false });
        else expect(receipt(f.root, request.requestId)).toMatchObject({ status: "unknown" });
      } finally {
        release.resolve();
      }
      const [original, repeated] = await Promise.all([
        first,
        replay,
        expect(conflict).rejects.toThrow("request-id-reused-with-different-input"),
      ]);
      expect(original).toMatchObject({ accepted: true, requestId: request.requestId });
      expect(repeated).toEqual(original);
      expect(f.peers).toHaveLength(1);
      const lane = f.peer("test-worker");
      expect(lane.prompts().map(promptText)).toEqual([request.text]);
      expect(receipt(f.root, request.requestId)).toMatchObject({ status: "accepted" });
      lane.finish(lane.prompts()[0]!.id);
    },
  );

  it("does not adopt another control's revision after opening a Worker attachment", async () => {
    const f = await fixture(true);
    const run = f.makeRuntime("competing-setting");
    await run.assign();
    const beforePrompt = Promise.withResolvers<void>();
    const releasePrompt = Promise.withResolvers<void>();
    f.afterNextAttachment(() => {
      // Allow the post-attach writer check, then pause the fresh check for the prompt.
      f.outsideWriter.mockResolvedValueOnce(null).mockImplementationOnce(async () => {
        beforePrompt.resolve();
        await releasePrompt.promise;
        return null;
      });
    });
    const pending = run.invoke("worker_send", {
      ...worker,
      text: "Before someone else's settings",
    });
    await beforePrompt.promise;
    try {
      await expect(
        run.direct(f.workerId, "settings", { permissionMode: "plan" }),
      ).resolves.toMatchObject({ accepted: true });
    } finally {
      releasePrompt.resolve();
    }
    const result = await pending;
    expect(result).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "stale-or-disabled-control",
    });
    expect(receipt(f.root, result.requestId)).toMatchObject({ status: "not-dispatched" });
    const lane = f.peer("test-worker");
    expect(lane.prompts()).toEqual([]);
    expect(
      lane.frames
        .filter(({ method }) => method === "session/set_config_option")
        .map(({ params }) => [params?.configId, params?.value]),
    ).toEqual([["mode", "plan"]]);
  });

  it("reports a stale Worker send as not dispatched with no native prompt or receipt", async () => {
    const f = await fixture(true);
    const run = f.makeRuntime("stale-worker-send", async ({ operation, expectedRevision }) => {
      if (operation !== "send") return;
      const next = run.waitLive(
        f.workerId,
        (live) => live.revision === Number(expectedRevision) + 1,
      );
      f.peer("test-worker").update({
        sessionUpdate: "available_commands_update",
        availableCommands: [],
      });
      await next;
    });
    await run.assign();
    await run.web.sessionProviderSettingsState({
      operation: "settings-state",
      sessionId: f.workerId,
    });
    const result = await run.invoke("worker_send", { ...worker, text: "Must not be dispatched" });
    expect(result).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "stale-or-disabled-control",
    });
    expect(receipt(f.root, result.requestId)).toMatchObject({ found: false });
    expect(f.peers).toHaveLength(1);
    expect(f.peers[0]!.prompts()).toEqual([]);
  });

  it("uses only the designated lead tools after switching an ordinary connection, without writing on assignment", async () => {
    const f = await fixture(true);
    const run = f.makeRuntime("before-switch");
    const initial = await run.direct(f.leadId, "send", { text: "Ordinary turn" });
    expect(initial).toMatchObject({ accepted: true });
    const ordinary = f.peer("test-lead");
    const firstPrompt = await ordinary.prompt();
    ordinary.finish(firstPrompt.id);
    await run.waitLive(
      f.leadId,
      (live) => live.status === "idle" && live.completedTurnId === String(firstPrompt.id),
    );
    expect(
      ordinary.frames.find((frame) => frame.method === "session/resume")?.params?.mcpServers,
    ).toEqual([]);
    f.outsideWriter.mockResolvedValue("session-open-elsewhere");
    const blocked = await run.orchestration.assignmentOptions(f.leadId, workspaceId, [f.workerId]);
    expect(blocked).toMatchObject({
      candidates: [{ eligibility: { availability: { available: false } } }],
    });
    expect(f.peers).toHaveLength(1);
    f.outsideWriter.mockResolvedValue(null);
    expect(await run.assign()).toMatchObject({ designated: true });
    expect(f.peers).toHaveLength(1);
    expect((await run.orchestration.leadEndpoint(f.leadId))?.toolNames).not.toContain(
      "worker_approve",
    );
    const started = await run.direct(f.leadId, "send", { text: "Act as the Project Agent" });
    expect(started).toMatchObject({ accepted: true });
    const lead = f.peer("test-lead");
    expect(lead).not.toBe(ordinary);
    expect(
      lead.frames.find((frame) => frame.method === "session/resume")?.params?.mcpServers,
    ).toEqual([
      {
        type: "http",
        name: "agentkib_workers",
        url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/),
        headers: [],
      },
    ]);
    expect(lead.prompts().map(promptText)).toEqual(["Act as the Project Agent"]);
    lead.permit(710, "mcp_agentkib_workers_worker_list");
    await run.waitLive(f.leadId, (live) => live.status === "waiting-approval");
    expect(lead.replies(710)).toEqual([]);
    const first = await run.invoke("worker_send", { ...worker, text: "Run as the Worker" });
    expect(first).toMatchObject({ accepted: true });
    const lane = f.peer("test-worker");
    expect(
      lane.frames.find((frame) => frame.method === "session/resume")?.params?.mcpServers,
    ).toEqual([]);
    expect(lane.prompts().map(promptText)).toEqual(["Run as the Worker"]);
    expect(await run.orchestration.leadEndpoint(f.workerId)).toBeNull();
  });

  it("rechecks delegated approval at the native write and never answers one approval twice", async () => {
    const f = await fixture(true);
    const run = f.makeRuntime("approval");
    await run.assign();
    await run.orchestration.update({
      sessionId: f.leadId,
      deviceId,
      scope: { approvals: ["command"] },
    });
    expect((await run.orchestration.leadEndpoint(f.leadId))?.toolNames).toContain("worker_approve");
    const task = await run.invoke("worker_send", { ...worker, text: "Read fixture cwd" });
    expect(task).toMatchObject({ accepted: true });
    const lane = f.peer("test-worker");
    lane.permit(911);
    const waiting = (id: number) =>
      run.waitLive(
        f.workerId,
        (view) =>
          Array.isArray(view.approvals) &&
          view.approvals.some((approval) => approval.requestId === String(id)),
      );
    await waiting(911);
    const approve = (id: number) =>
      run.invoke("worker_approve", { ...worker, approval: String(id), decision: "accept" });
    const both = await Promise.all([approve(911), approve(911)]);
    expect(both.map(({ controlOutcome }) => controlOutcome).sort()).toEqual([
      "accepted",
      "not-dispatched",
    ]);
    expect(lane.replies(911)).toHaveLength(1);

    lane.permit(912);
    await waiting(912);
    let enter!: () => void;
    const atNativeCheck = new Promise<void>((resolve) => {
      enter = resolve;
    });
    let unblock!: () => void;
    const resume = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    f.outsideWriter.mockImplementation(async (fresh) => {
      if (fresh) {
        enter();
        await resume;
      }
      return null;
    });
    const late = approve(912);
    try {
      await atNativeCheck;
      await run.orchestration.update({ sessionId: f.leadId, deviceId, scope: { approvals: [] } });
    } finally {
      unblock();
    }
    expect(await late).toMatchObject({
      controlOutcome: "not-dispatched",
      reason: "approval-not-delegated",
    });
    expect(lane.replies(912)).toEqual([]);
    expect((await run.orchestration.leadEndpoint(f.leadId))?.toolNames).not.toContain(
      "worker_approve",
    );
  });

  it("cancels only its original turn, then dispatches queued Worker inputs and delivers reports in order", async () => {
    const f = await fixture(true);
    const run = f.makeRuntime("queue");
    await run.assign();
    const first = await run.invoke("worker_send", { ...worker, text: "Before cancel" });
    const lane = f.peer("test-worker");
    const firstPrompt = await lane.prompt();
    const firstLive = await run.live(f.workerId);
    lane.permit(620);
    await run.waitLive(f.workerId, (live) => live.status === "waiting-approval");
    for (const text of ["Queued B", "Queued C"])
      expect(await run.invoke("worker_send", { ...worker, text })).toMatchObject({
        accepted: true,
      });
    expect((await run.queue(f.workerId)).data.map((item) => item.text)).toEqual([
      "Queued B",
      "Queued C",
    ]);
    expect(await run.web.serialScheduleList()).toMatchObject([{ next: null }]);
    await run.waitLive(f.leadId, (live) => live.status === "running");
    const lead = f.peer("test-lead");
    const finishReport = async (index: number, text: string) => {
      const prompt = await lead.prompt(index);
      expect(promptText(prompt)).toContain(text);
      const active = await run.waitLive(f.leadId, (live) => live.turnId === String(prompt.id));
      lead.finish(prompt.id);
      await run.waitLive(
        f.leadId,
        (live) => live.status === "idle" && Number(live.revision) > Number(active.revision),
      );
    };
    await finishReport(0, "waiting for the user's approval");
    const stops = await Promise.all([
      run.invoke("worker_stop", worker),
      run.invoke("worker_stop", worker),
    ]);
    expect(stops.map(({ controlOutcome }) => controlOutcome).sort()).toEqual([
      "accepted",
      "not-dispatched",
    ]);
    expect(lane.frames.filter((frame) => frame.method === "session/cancel")).toHaveLength(1);
    expect(lane.replies(620)).toMatchObject([{ result: { outcome: { outcome: "cancelled" } } }]);
    lane.finish(firstPrompt.id, "cancelled");
    await run.waitEnd(String(first.requestId));
    await finishReport(1, "turn ended: cancelled");

    for (const [index, expected] of ["Queued B", "Queued C"].entries()) {
      const schedules = await run.web.serialScheduleList();
      const row = schedules[0]!;
      const next = row.next!;
      const target = {
        sessionId: f.workerId,
        runtimeBootId: row.runtimeBootId,
        expectedRevision: row.revision,
        requestId: next.requestId,
        deviceId: next.deviceId,
        itemId: next.itemId,
      };
      const prepared = await run.web.serialSchedule({ ...target, operation: "schedule-prepare" });
      const dispatched = await run.web.serialSchedule({
        ...target,
        operation: "schedule-dispatch",
        permitId: prepared.permitId,
        restrictNativePolicy: false,
      });
      expect(dispatched).toMatchObject({ accepted: true });
      const prompt = await lane.prompt(index + 1);
      expect(promptText(prompt)).toBe(expected);
      if (index === 0) {
        const stale = await run.direct(f.workerId, "stop", { turnId: firstLive.turnId });
        expect(stale).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
        expect(lane.frames.filter((frame) => frame.method === "session/cancel")).toHaveLength(1);
      }
      lane.update({
        sessionUpdate: "agent_message_chunk",
        messageId: `answer-${index}`,
        content: { type: "text", text: `Finished ${expected}` },
      });
      lane.finish(prompt.id);
      await run.waitEnd(next.requestId);
      await finishReport(index + 2, `Finished ${expected}`);
    }
    expect(lane.prompts().map(promptText)).toEqual(["Before cancel", "Queued B", "Queued C"]);
    expect((await run.queue(f.workerId)).data).toEqual([]);
    expect(lead.prompts()).toHaveLength(4);
  });

  it("keeps an unconfirmed command scoped to its original receipt across runtime restart", async () => {
    const f = await fixture(true);
    const before = f.makeRuntime("failed-transport");
    await before.assign();
    const nativePrompt = AntigravityAcp.prototype.prompt;
    vi.spyOn(AntigravityAcp.prototype, "prompt").mockImplementationOnce(async function (
      this: AntigravityAcp,
      ...args
    ) {
      await nativePrompt.apply(this, args);
      throw new Error("Synthetic loss of the write acknowledgment");
    });
    const live = await before.live(f.workerId);
    const request = {
      requestId: randomUUID(),
      deviceId,
      operation: "send",
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      sessionId: f.workerId,
      text: "Input with ambiguous delivery",
    };
    expect(await before.control(request)).toMatchObject({ controlOutcome: "unknown" });
    const lane = f.peer("test-worker");
    expect(lane.prompts().map(promptText)).toEqual([request.text]);
    const original = receipt(f.root, request.requestId);
    expect(original).toMatchObject({ status: "unknown" });

    await before.close();
    const after = f.makeRuntime("failed-transport-reopened");
    expect(await after.control(request)).toMatchObject({ controlOutcome: "unknown" });
    expect(receipt(f.root, request.requestId)).toEqual(original);
    expect(await after.live(f.workerId)).toMatchObject({ status: "outcome-unknown" });
    expect(f.peers).toEqual([lane]);
  });

  it("delivers a recorded terminal report once after a runtime restart", async () => {
    const f = await fixture(true);
    const before = f.makeRuntime("recorded-result");
    await before.assign();
    const task = await before.invoke("worker_send", { ...worker, text: "Complete before closing" });
    const lane = f.peer("test-worker");
    const prompt = await lane.prompt();
    before.orchestration.pause(f.leadId);
    lane.update({
      sessionUpdate: "agent_message_chunk",
      messageId: "recorded-reply",
      content: { type: "text", text: "Stored real terminal reply" },
    });
    lane.finish(prompt.id);
    await before.waitEnd(String(task.requestId));
    expect(before.orchestration.status(f.leadId)?.pendingReports).toHaveLength(1);
    expect(f.peers).toEqual([lane]);
    await before.close();

    const after = f.makeRuntime("recorded-result-reopened");
    expect(await after.web.prepareAntigravityLead(f.leadId)).toBe(true);
    await after.orchestration.catchUp();
    expect(f.peers).toEqual([lane]);
    after.orchestration.resume(f.leadId, deviceId);
    await after.waitLive(f.leadId, (live) => live.status === "running");
    const lead = f.peer("test-lead");
    const report = await lead.prompt();
    expect(promptText(report)).toContain("Stored real terminal reply");
    lead.finish(report.id);
    await after.waitLive(f.leadId, (live) => live.status === "idle" && Number(live.revision) > 1);
    await after.orchestration.catchUp();
    expect(lead.prompts()).toHaveLength(1);
    expect(f.peers).toEqual([lane, lead]);
  });

  it.each(["no response", "history pending"])(
    "reports an unconfirmed terminal outcome once after restart (%s)",
    async (scenario) => {
      const held = scenario === "history pending";
      const f = await fixture(true, held);
      const historyStarted = Promise.withResolvers<void>();
      const history = Promise.withResolvers<ReturnType<typeof handoffFixture>>();
      vi.spyOn(AntigravitySessions.prototype, "readHandoff")
        .mockImplementationOnce(() => {
          historyStarted.resolve();
          return history.promise;
        })
        .mockResolvedValue(handoffFixture());
      const before = f.makeRuntime("started-without-result");
      await before.assign();
      const text = "Started but has no terminal evidence";
      const task = await before.invoke("worker_send", { ...worker, text });
      expect(task).toMatchObject({ accepted: true });
      const lane = f.peer("test-worker");
      const prompt = await lane.prompt();
      const active = await before.live(f.workerId);
      lane.update({
        sessionUpdate: "user_message_chunk",
        messageId: "matched-user",
        content: { type: "text", text: promptText(prompt) },
      });
      await before.waitLive(f.workerId, (live) => Number(live.revision) > Number(active.revision));
      const registry = before.orchestration.registry;
      const [assigned] = registry.get(f.leadId)!.lanes;
      expect(registry.unreportedStartedTasks(f.leadId, assigned!.id)).toEqual([
        { requestId: task.requestId, turnId: task.requestId },
      ]);
      if (held) {
        lane.finish(prompt.id);
        await historyStarted.promise;
        expect(before.orchestration.status(f.leadId)?.pendingReports).toEqual([]);
      }
      try {
        await before.close();
      } finally {
        history.resolve(handoffFixture());
      }

      const after = f.makeRuntime("started-without-result-reopened");
      expect(await after.web.prepareAntigravityLead(f.leadId)).toBe(true);
      expect(await after.live(f.workerId)).toMatchObject({ status: "idle" });
      const now = Date.now();
      await after.orchestration.catchUp(now);
      expect(f.peers).toEqual([lane]);
      const clock = vi.spyOn(Date, "now").mockReturnValue(now + 16_000);
      try {
        await after.orchestration.catchUp(now + 16_000);
        await after.waitLive(f.leadId, (live) => live.status === "running");
        const lead = f.peer("test-lead");
        const report = await lead.prompt();
        expect(promptText(report)).toContain("turn ended: unknown");
        lead.finish(report.id);
        await after.waitLive(
          f.leadId,
          (live) =>
            live.status === "idle" && live.sendEnabled === true && Number(live.revision) > 1,
        );
        await after.orchestration.catchUp(now + 16_001);
        expect(lead.prompts()).toHaveLength(1);
        expect(lane.prompts()).toHaveLength(1);
        expect(f.peers).toEqual([lane, lead]);
        expect(registry.unreportedStartedTasks(f.leadId, assigned!.id)).toEqual([]);
      } finally {
        clock.mockRestore();
      }
    },
  );
});

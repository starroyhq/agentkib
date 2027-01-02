// @vitest-environment node
import { randomUUID } from "node:crypto";
import { prepareAntigravityControlLaunch } from "../../../packages/backend/src/agents/acp/native-launch";
import { EventEmitter } from "node:events";
import { copyFileSync, lstatSync, opendirSync, renameSync, writeFileSync } from "node:fs";
import { link, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  validateSessionActionSnapshot,
  type SessionActionSnapshot,
} from "../electron/main/web/session-control-reasons";
import { readRuntimeDiagnostics } from "../electron/main/runtime-diagnostics-report";
import { projectSettings } from "../electron/main/web/session-projection";
import {
  AcpUndispatchedError,
  AntigravityAcp,
} from "../../../packages/backend/src/agents/antigravity/antigravity-acp";
import { AntigravityActivityHistory } from "../../../packages/backend/src/agents/antigravity/activity-evidence";
import { AntigravityLocalStore } from "../../../packages/backend/src/agents/antigravity/antigravity-local-store";
import { AntigravityManagedRunner } from "../../../packages/backend/src/agents/antigravity/antigravity-managed-runner";
import { AntigravitySessions } from "../../../packages/backend/src/agents/antigravity/antigravity-sessions";
import { AntigravitySessionSettings } from "../../../packages/backend/src/agents/antigravity/session-settings-store";
import { AntigravitySessionProvider } from "../../../packages/backend/src/agents/antigravity/session-provider";
import { AntigravitySharedBindings } from "../../../packages/backend/src/agents/antigravity/shared-binding";
import { AntigravityTargets } from "../../../packages/backend/src/agents/antigravity/session-target";
import { watchAntigravityTurnActivity } from "../../../packages/backend/src/agents/antigravity/worker-turn-activity";
import { projectAgentRoleAdapters } from "../../../packages/backend/src/agents/project-agent-role-adapters";
import { Commands } from "../../../packages/backend/src/commands";
import { controlRequestFingerprint } from "../../../packages/backend/src/control-delivery-trace";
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
import * as managedLedger from "../../../packages/backend/src/managed-ledger";
import { pendingWorkerRestartLeases } from "../../../packages/backend/src/orchestration-worker-restart-recovery";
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
import { LeadRegistry } from "../../../packages/backend/src/orchestration-registry";
import { PROJECT_AGENT_LOCAL_OWNER } from "../../../packages/backend/src/orchestration-request";
import { rememberWorkerTask } from "../../../packages/backend/src/orchestration-turn-sources";
import { workerObserver } from "../../../packages/backend/src/orchestration-worker-observer";
import { projectLocalWorkerRecovery } from "../../../packages/backend/src/orchestration/cold-worker-recovery";
import { defaultLeadScope } from "../../../packages/backend/src/orchestration/lead-scope";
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

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, lstatSync: vi.fn(fs.lstatSync), opendirSync: vi.fn(fs.opendirSync) };
});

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
  listSessions?: (
    cwd: unknown,
    cursor: unknown,
  ) => View[] | { result: View } | { error: NonNullable<Frame["error"]> },
  resumeError?: () => Frame["error"],
  capabilities?: {
    loadSession: boolean;
    resume: boolean;
    promptCapabilities?: Record<string, unknown>;
  },
  onFrame?: (frame: Frame) => void,
  reply?: (request: Frame, sendResponse: () => void) => void,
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
  const respond = (request: Frame, response: Frame) => {
    if (reply) reply(request, () => send(response));
    else send(response);
  };
  let buffered = "";
  outgoing.on("data", (data: string) => {
    buffered += data;
    let end: number;
    while ((end = buffered.indexOf("\n")) !== -1) {
      const frame = JSON.parse(buffered.slice(0, end)) as Frame;
      buffered = buffered.slice(end + 1);
      frames.push(frame);
      onFrame?.(frame);
      events.emit("message", frame);
      if (frame.method === "initialize")
        respond(frame, {
          id: frame.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: "Antigravity ACP Server", version: "1.5.14" },
            agentCapabilities: {
              sessionCapabilities: {
                ...(capabilities?.resume !== false && { resume: {} }),
                ...(listSessions && { list: {} }),
              },
              ...(capabilities?.promptCapabilities && {
                promptCapabilities: capabilities.promptCapabilities,
              }),
              loadSession: capabilities?.loadSession ?? (loadHistory || !!listSessions),
            },
          },
        });
      if (frame.method === "session/list" && listSessions) {
        const reply = listSessions(frame.params?.cwd, frame.params?.cursor);
        send({ id: frame.id, ...(Array.isArray(reply) ? { result: { sessions: reply } } : reply) });
      }
      if (frame.method === "session/resume" || frame.method === "session/load") {
        const error = resumeError?.();
        respond(frame, {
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
        respond(frame, { id: frame.id, result: { configOptions: configOptions() } });
        afterReply?.();
      }
    }
  });
  const prompts = () => frames.filter(({ method }) => method === "session/prompt");
  const sessionId = () =>
    String(
      frames.find(({ method }) => method === "session/resume" || method === "session/load")?.params
        ?.sessionId,
    );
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
  const readers = new SessionReaders(
    store.sessions,
    commands,
    environment,
    { profiles: () => [] },
    undefined,
    undefined,
    new ProviderPolicy(root, environment),
  );
  cleanups.push(() => readers.close());
  const outsideWriter = vi.spyOn(readers.antigravityWriter, "refusal").mockResolvedValue(null);
  const defaultVersion = (id: string) => ({
    cli: "fixture-v1",
    cliDatabaseIdentity: id === "test-lead" ? "1:3" : "1:1",
    appIde: null,
  });
  const trajectory = vi
    .spyOn(AntigravityLocalStore.prototype, "trajectoryVersion")
    .mockImplementation(defaultVersion);
  vi.spyOn(readers, "antigravityControlExecutable").mockReturnValue(
    join(root, "unexecutable-fake-agy"),
  );
  let useNativeResolution = false;
  let listSessions: Parameters<typeof acpPeer>[4];
  const resolveNative = readers.resolve.bind(readers);
  vi.spyOn(readers, "resolve").mockImplementation(async (id, completeSource) => {
    if (useNativeResolution) return resolveNative(id, completeSource);
    const native = natives[ids.indexOf(id)];
    const summary = store.sessions.get(id);
    if (!native || !summary) throw new Error("unknown fixture session");
    return { summary, native, workspace };
  });
  const peers: Peer[] = [];
  const wire: string[] = [];
  let directoryCapabilities: Parameters<typeof acpPeer>[6];
  let controlCapabilities: Parameters<typeof acpPeer>[6];
  const nativeConfig: Record<string, string> = { model: "native-model", mode: "request-review" };
  let afterConfigure: Parameters<typeof acpPeer>[2];
  let holdTargetResponse: Parameters<typeof acpPeer>[8];
  let resumeFailure: Frame["error"];
  let observeWrite: NonNullable<ConstructorParameters<typeof AntigravityAcp>[2]>["observeD4Write"];
  vi.spyOn(AntigravityAcp, "spawn").mockImplementation((_ticket, _args, _cwd, _env, options) => {
    const role = options?.deadline === undefined ? "target" : "directory";
    const reply = role === "target" ? holdTargetResponse : undefined;
    if (reply) holdTargetResponse = undefined;
    wire.push(`start:${role}`);
    const peer = acpPeer(
      {
        ...options,
        observeD4Write(event) {
          options?.observeD4Write?.(event);
          observeWrite?.(event);
        },
      },
      nativeConfig,
      afterConfigure,
      loadHistory,
      options?.deadline === undefined ? undefined : listSessions,
      () => resumeFailure,
      role === "directory" ? directoryCapabilities : controlCapabilities,
      ({ method }) => {
        if (method) wire.push(`${role}:${method}`);
      },
      reply,
    );
    peers.push(peer);
    return peer.client;
  });

  const makeRuntime = (boot: string, beforeWorkerControl?: (request: View) => Promise<void>) => {
    const views: Array<{ id: string; type: string; live: View }> = [];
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
        const item = { id, type, live };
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
      control: (value, report) => web.managedControl(value, false, { report }) as Promise<View>,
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
        acpWorkerRuntimeBootId: () => web.runtimeBootId,
        session,
        live: (id, intent) => (intent === "send" ? web.projectAgentWorkerSendLive(id) : live(id)),
        control: async (request, _intent, _interaction, check) => {
          if (beforeWorkerControl) await beforeWorkerControl(request);
          return web.managedControl(request, false, {
            delegated: true,
            beforeWorkerDispatch: check,
          });
        },
        reconcileWorkerRestart: (lease) => web.reconcileWorkerRestart(lease),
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
      snapshots: (id: string) => views.filter((item) => item.id === id && item.type === "snapshot"),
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
      restoreLegacyAssignment() {
        // Model a lane already persisted before M2. Its unbound session still has to
        // pass the production dispatch, attachment and writer checks on every action.
        orchestration.registry.registerWorkers(
          leadId,
          () => [
            {
              id: randomUUID(),
              name: "worker-1",
              sessionId: workerId,
              agent: "antigravity",
              workspaceId,
              policyId: null,
              title: null,
              createdAt: new Date().toISOString(),
              reportedTurns: [],
              lastReport: null,
            },
          ],
          null,
          () => ({
            sessionId: leadId,
            deviceId,
            createdAt: new Date().toISOString(),
            paused: false,
            reason: null,
            scope: defaultLeadScope([workspaceId]),
          }),
        );
      },
    };
  };
  return {
    holdTargetReply(match: (frame: Frame) => boolean) {
      const held = Promise.withResolvers<() => void>();
      let captured = false;
      holdTargetResponse = (frame, send) => {
        if (!captured && match(frame)) {
          captured = true;
          held.resolve(send);
        } else send();
      };
      return held.promise;
    },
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
    useDirectoryPeer: async () => {
      useNativeResolution = true;
      const executable = join(root, "agy");
      await writeFile(executable, "", { mode: 0o700 });
      vi.spyOn(AntigravitySessions.prototype, "optionalReadCommand").mockReturnValue({
        executable,
        args: ["acp"],
      });
      listSessions = (cwd) => (cwd === workspace ? [{ sessionId: workerRef, cwd }] : []);
      return {
        setCapabilities: (
          list: typeof directoryCapabilities,
          target?: typeof controlCapabilities,
        ) => {
          directoryCapabilities = list;
          controlCapabilities = target;
        },
        setListing: (list: typeof listSessions) => {
          listSessions = list;
        },
        frames: () =>
          peers.flatMap((peer) => peer.frames.filter(({ method }) => method === "session/list")),
      };
    },
    updateCliVersion: (cli: string, cliDatabaseIdentity = "1:1") =>
      trajectory.mockImplementation((id) =>
        id === "test-lead" ? defaultVersion(id) : { cli, cliDatabaseIdentity, appIde: null },
      ),
    setConfigureBehavior: (behavior: Parameters<typeof acpPeer>[2]) => {
      afterConfigure = behavior;
    },
    refuseResume(error?: Frame["error"]) {
      resumeFailure = error;
    },
    root,
    environment,
    store,
    natives,
    trajectory,
    readers,
    leadId,
    workerId,
    makeRuntime,
    peers,
    wire,
    outsideWriter,
    observeWrite(callback: typeof observeWrite) {
      observeWrite = callback;
    },
    peer: (native: string) => peers.findLast((item) => item.sessionId() === native)!,
  };
}

function promptText(frame: Frame) {
  const prompt = frame.params?.prompt;
  return Array.isArray(prompt) ? String(prompt[0]?.text) : "";
}

it("enumerates reply evidence by content, identity, native acceptance and current attempt", async () => {
  const shapes = [
    { chunks: ["Working"], meaningful: true },
    { chunks: [" "], meaningful: false },
    { chunks: ["", "Working"], meaningful: true },
    { chunks: ["\n", "Working"], meaningful: true },
    { chunks: [" ", "Working"], meaningful: true },
    { chunks: ["\nWorking"], meaningful: true },
  ];
  const identities = ["new", "previous item", "native history", "unidentified", "tool"] as const;
  let checked = 0;
  for (const { chunks, meaningful } of shapes)
    for (const identity of identities)
      for (const accepted of [false, true])
        for (const current of [false, true]) {
          const id = identity === "unidentified" ? undefined : "reply";
          const items = new Map<string, View>();
          const history = new AntigravityActivityHistory(true);
          if (identity === "native history") history.observe("assistant", id!);
          if (identity === "previous item" || identity === "tool")
            items.set(id!, {
              kind: identity === "tool" ? "tool-call" : "agent-message",
              content: " ",
            });
          const acceptance = Promise.withResolvers<boolean>();
          const refresh = vi.fn();
          const activity = watchAntigravityTurnActivity(
            acceptance.promise,
            () => current,
            refresh,
          )!;
          let qualified = false;
          for (const text of chunks) {
            const reply = {
              sessionUpdate: "agent_message_chunk",
              messageId: id,
              content: { type: "text", text },
            };
            const evidence = activity.replyEvidence(reply, items, history);
            if (id)
              items.set(id, {
                kind: "agent-message",
                content: String(items.get(id)?.content ?? "") + text,
              });
            if (evidence) {
              expect(qualified).toBe(false);
              qualified = true;
              activity.observe();
            }
          }
          expect(qualified).toBe(meaningful && identity === "new");
          expect(refresh).not.toHaveBeenCalled();
          acceptance.resolve(accepted);
          await acceptance.promise;
          expect(refresh).toHaveBeenCalledTimes(qualified && accepted && current ? 1 : 0);
          checked++;
        }
  expect(checked).toBe(120);
});

it.each([
  ["direct echo", "cached refusal"],
  ["direct echo", "in-flight refusal"],
  ["queue echo", "cached refusal"],
  ["direct approval", "cached refusal"],
  ...(["direct reply", "queue reply"] as const).flatMap((evidence) =>
    (["cached refusal", "in-flight refusal"] as const).flatMap((prior) =>
      [undefined, "", "\n", " "].map((firstChunk) => [evidence, prior, firstChunk] as const),
    ),
  ),
] as const)(
  "shows the stoppable Worker turn after a person's %s despite a %s (reply prefix %j)",
  async (evidence, prior, firstChunk?: string) => {
    const f = await fixture({ offlineLead: true });
    registerAssignableWorker(f);
    const run = f.makeRuntime("admission-person-turn");
    const { orchestration } = run;
    const provider = run.web.antigravitySessionProvider() as AntigravitySessionProvider;
    orchestration.lanes.observe = (id) => provider.workerLive(id);
    orchestration.lanes.workerTurnCurrent = (id, requestId) =>
      provider.workerTurnCurrent(id, requestId);
    orchestration.lanes.workerRecovery = {
      antigravity: (...args) => provider.recheckAssignedWorker(...args),
    };
    await run.assign();

    const epoch = Date.now();
    let elapsed = 0;
    vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    vi.spyOn(Date, "now").mockImplementation(() => epoch + elapsed);
    const overview = () => orchestration.overview(f.leadId, workspaceId);
    f.outsideWriter.mockResolvedValue("session-open-elsewhere");
    for (let sample = 0; sample < 10; sample++) {
      const row = await overview();
      expect(row).toMatchObject({
        workers: [
          { status: "unavailable", stopEnabled: false, admissionRetryAt: expect.any(Number) },
        ],
      });
      const [worker] = row!.workers as View[];
      if (sample < 9) elapsed = Number(worker!.admissionRetryAt) - epoch;
    }
    const backedOff = await overview();
    const [before] = backedOff!.workers as View[];
    const retryAt = Number(before!.admissionRetryAt);
    expect(retryAt - Date.now()).toBe(300_000);

    elapsed += 10_000;
    orchestration.workerTaskStarted(f.workerId, randomUUID());
    orchestration.workerTaskStarted(f.workerId, randomUUID(), "stale-worker-turn");
    orchestration.workerTaskStarted(f.leadId, randomUUID(), "another-turn");
    expect(await overview()).toMatchObject({
      workers: [{ status: "unavailable", stopEnabled: false, admissionRetryAt: retryAt }],
    });
    expect(f.peers).toHaveLength(0);

    const release = Promise.withResolvers<void>();
    let previous: ReturnType<typeof overview> | undefined;
    if (prior === "in-flight refusal") {
      const sampled = Promise.withResolvers<void>();
      const read = orchestration.lanes.projectAgentRole!;
      vi.spyOn(orchestration.lanes, "projectAgentRole").mockImplementationOnce(async (...args) => {
        const refusal = await read(...args);
        sampled.resolve();
        await release.promise;
        return refusal;
      });
      elapsed = retryAt - epoch;
      previous = overview();
      await sampled.promise;
    }

    const taskStarted = vi.spyOn(orchestration, "workerTaskStarted");
    try {
      f.outsideWriter.mockResolvedValue(null);
      const text = "The person starts the Worker";
      const origin = randomUUID();
      let attempt = origin;
      if (evidence === "queue echo" || evidence === "queue reply") {
        expect(
          await run.direct(f.workerId, "queue-add", { text, requestId: origin }),
        ).toMatchObject({
          accepted: true,
        });
        const [schedule] = await run.web.serialScheduleList();
        const next = schedule!.next!;
        attempt = next.requestId;
        expect(attempt).not.toBe(origin);
        const target = {
          sessionId: f.workerId,
          runtimeBootId: schedule!.runtimeBootId,
          expectedRevision: schedule!.revision,
          itemId: next.itemId,
          requestId: attempt,
          deviceId: next.deviceId,
        };
        const prepared = await run.web.serialSchedule({ ...target, operation: "schedule-prepare" });
        expect(prepared).toMatchObject({ permitId: expect.any(String) });
        expect(
          await run.web.serialSchedule({
            ...target,
            operation: "schedule-dispatch",
            permitId: prepared.permitId,
            restrictNativePolicy: false,
          }),
        ).toMatchObject({ accepted: true });
      } else {
        const idle = await run.live(f.workerId);
        const accepted = await provider.request({
          sessionId: f.workerId,
          operation: "send",
          text,
          requestId: attempt,
          experimentalEnabled: true,
          deviceId,
          runtimeBootId: idle.runtimeBootId,
          expectedRevision: idle.revision,
        });
        expect(accepted.result).toMatchObject({ accepted: true });
      }

      if (prior === "cached refusal")
        expect(await overview()).toMatchObject({
          workers: [{ status: "unavailable", stopEnabled: false, admissionRetryAt: retryAt }],
        });

      const lane = f.peer("test-worker");
      const prompt = await lane.prompt();
      const reply = evidence === "direct reply" || evidence === "queue reply";
      const replyId = "observed-person-reply";
      if (reply) {
        const revision = (await run.live(f.workerId)).revision;
        lane.update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Unidentified frame" },
        });
        await run.waitLive(f.workerId, (live) => Number(live.revision) > Number(revision));
        if (firstChunk !== undefined) {
          const revision = (await run.live(f.workerId)).revision;
          lane.update({
            sessionUpdate: "agent_message_chunk",
            messageId: replyId,
            content: { type: "text", text: firstChunk },
          });
          await run.waitLive(f.workerId, (live) => Number(live.revision) > Number(revision));
        }
        if (prior === "cached refusal") {
          expect(await overview()).toMatchObject({
            workers: [{ status: "unavailable", stopEnabled: false, admissionRetryAt: retryAt }],
          });
        }
        expect(taskStarted).not.toHaveBeenCalled();
      }
      const active = await run.live(f.workerId);
      if (evidence === "direct approval") lane.permit(880);
      else if (reply)
        lane.update({
          sessionUpdate: "agent_message_chunk",
          messageId: replyId,
          content: { type: "text", text: "Working on the fixture" },
        });
      else
        lane.update({
          sessionUpdate: "user_message_chunk",
          messageId: "observed-person-prompt",
          content: { type: "text", text: promptText(prompt) },
        });
      await run.waitLive(f.workerId, (live) => Number(live.revision) > Number(active.revision));
      const status = evidence === "direct approval" ? "waiting-approval" : "running";
      expect(await provider.workerLive(f.workerId)).toMatchObject({ status, stopEnabled: true });
      expect(provider.workerTurnCurrent(f.workerId, attempt)).toBe(true);
      if (attempt !== origin) expect(provider.workerTurnCurrent(f.workerId, origin)).toBe(false);
      if (evidence === "direct approval" || reply) expect(taskStarted).not.toHaveBeenCalled();
      else expect(taskStarted.mock.calls[0]?.slice(0, 3)).toEqual([f.workerId, origin, attempt]);

      const row = {
        sessionId: f.workerId,
        status,
        stopEnabled: true,
        eligibility: { actions: { stop: true } },
      };
      const local = projectLocalWorkerRecovery(
        orchestration,
        { sessionId: f.leadId, workspaceId, deviceId: PROJECT_AGENT_LOCAL_OWNER },
        overview,
      );
      const paired = orchestration.overview(f.leadId, workspaceId, [workspaceId]);
      release.resolve();
      for (const result of await Promise.all([local, paired])) {
        expect(result).toMatchObject({ workers: [row] });
        expect((result!.workers as View[])[0]).not.toHaveProperty("admissionRetryAt");
      }
      if (previous) {
        await previous;
        expect(await overview()).toMatchObject({ workers: [row] });
      }
      expect(lane.prompts()).toHaveLength(1);
      expect(await run.invoke("worker_stop", worker)).toMatchObject({ accepted: true });
      expect(lane.frames.filter(({ method }) => method === "session/cancel")).toHaveLength(1);
      lane.finish(prompt.id, "cancelled");
    } finally {
      release.resolve();
    }
  },
);

it.each(["old attempt", "removed and reassigned"] as const)(
  "keeps the current Worker admission refusal despite native activity from %s",
  async (previous) => {
    const f = await fixture({ offlineLead: true });
    registerAssignableWorker(f);
    const run = f.makeRuntime("admission-previous-turn");
    const { orchestration } = run;
    const provider = run.web.antigravitySessionProvider() as AntigravitySessionProvider;
    orchestration.lanes.observe = (id) => provider.workerLive(id);
    orchestration.lanes.workerTurnCurrent = (id, attemptId) =>
      provider.workerTurnCurrent(id, attemptId);
    await run.assign();

    const oldRequest = randomUUID();
    expect(
      await run.direct(f.workerId, "send", { text: "First turn", requestId: oldRequest }),
    ).toMatchObject({ accepted: true });
    const lane = f.peer("test-worker");
    const first = await lane.prompt();
    const update = {
      sessionUpdate: "agent_message_chunk",
      messageId: "native-first-turn",
      content: { type: "text", text: "First reply" },
    };

    let pending = first;
    let currentRequest = oldRequest;
    if (previous === "old attempt") {
      const revision = (await run.live(f.workerId)).revision;
      lane.update(update);
      await run.waitLive(f.workerId, (live) => Number(live.revision) > Number(revision));
      lane.finish(first.id);
      await run.waitEnd(oldRequest);
      currentRequest = randomUUID();
      expect(
        await run.direct(f.workerId, "send", { text: "Second turn", requestId: currentRequest }),
      ).toMatchObject({ accepted: true });
      pending = await lane.prompt(1);
      expect(provider.workerTurnCurrent(f.workerId, oldRequest)).toBe(false);
    } else {
      const previousLane = orchestration.registry.leadOfLane(f.workerId)?.lane.id;
      orchestration.removeWorker(f.leadId, f.workerId);
      await run.assign();
      expect(orchestration.registry.leadOfLane(f.workerId)?.lane.id).not.toBe(previousLane);
    }

    const overview = () => orchestration.overview(f.leadId, workspaceId);
    const blocked = {
      status: "unavailable",
      stopEnabled: false,
      admissionRetryAt: expect.any(Number),
    };
    // Deliver an older passive sample while the native peer already has a live turn.
    vi.spyOn(orchestration.lanes, "observe").mockResolvedValueOnce({
      status: "unavailable",
      reason: "session-open-elsewhere",
    });
    f.outsideWriter.mockResolvedValue("session-open-elsewhere");
    expect(await overview()).toMatchObject({ workers: [blocked] });
    f.outsideWriter.mockResolvedValue(null);

    if (previous === "old attempt") {
      const revision = (await run.live(f.workerId)).revision;
      lane.update({ ...update, content: { type: "text", text: "\n" } });
      await run.waitLive(f.workerId, (live) => Number(live.revision) > Number(revision));
      expect(await overview()).toMatchObject({ workers: [blocked] });
    }
    const played = await run.live(f.workerId);
    const observed = run.waitLive(
      f.workerId,
      (live) => Number(live.revision) > Number(played.revision),
    );
    lane.update(update);
    await observed;
    expect(provider.workerTurnCurrent(f.workerId, currentRequest)).toBe(true);
    expect(await overview()).toMatchObject({ workers: [blocked] });
    if (previous === "old attempt") {
      const revision = (await run.live(f.workerId)).revision;
      lane.update({ ...update, messageId: "native-second-turn" });
      await run.waitLive(f.workerId, (live) => Number(live.revision) > Number(revision));
      expect(await overview()).toMatchObject({
        workers: [
          { status: "running", stopEnabled: true, eligibility: { actions: { stop: true } } },
        ],
      });
    }
    expect(lane.prompts()).toHaveLength(previous === "old attempt" ? 2 : 1);
    expect(lane.frames.filter(({ method }) => method === "session/cancel")).toHaveLength(0);
    lane.finish(pending.id, "cancelled");
  },
);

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
    const f = await fixture({ offlineLead: true });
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

  async function nativeWorker(bound = true) {
    const workerRef = randomUUID();
    const f = await fixture({ offlineLead: true, workerRef });
    f.trajectory.mockRestore();
    const cli = join(f.root, ".gemini", "antigravity-cli", "conversations");
    const ide = join(f.root, ".gemini", "antigravity-ide", "conversations");
    await mkdir(cli, { recursive: true });
    await mkdir(ide, { recursive: true });
    await writeFile(join(cli, `${workerRef}.db`), "CLI");
    const addIde = () => writeFile(join(ide, `${workerRef}.pb`), "IDE");
    if (bound) registerAssignableWorker(f);
    const run = f.makeRuntime("assignment");
    const options = () => run.orchestration.assignmentOptions(f.leadId, workspaceId, [f.workerId]);
    return { f, run, addIde, options };
  }

  it("propagates the real AGY assignment probe into worker eligibility", async () => {
    const { f, options } = await nativeWorker();
    expect(await options()).toMatchObject({
      candidates: [
        {
          sessionId: f.workerId,
          reason: null,
          eligibility: { availability: { available: true } },
        },
      ],
    });
  });

  it.each(["missing", "compat-default"] as const)(
    "rejects a new Worker assignment with %s binding without starting ACP",
    async (binding) => {
      const { f, options, run } = await nativeWorker(false);
      if (binding === "compat-default") registerDefaultWorker(f);

      await expect(run.assign()).rejects.toThrow("session-unavailable");
      expect(run.orchestration.status(f.leadId)).toBeNull();
      expect(await options()).toMatchObject({
        candidates: [{ sessionId: f.workerId, reason: "session-unavailable" }],
      });
      expect(f.wire).toEqual([]);
    },
  );

  it("keeps an unknown worker_send from the production entry after a claim-id mutation", async () => {
    const { f, run } = await nativeWorker();
    await run.assign();
    const realClaimManagedCommand = managedLedger.claimManagedCommand;
    const claim = vi
      .spyOn(managedLedger, "claimManagedCommand")
      .mockImplementation((dataDir, requestId, sessionId, fingerprint, deviceId, evidence) =>
        realClaimManagedCommand(dataDir, randomUUID(), sessionId, fingerprint, deviceId, evidence),
      );
    try {
      const result = await run.invoke("worker_send", { ...worker, text: "P6 claim mutation" });
      expect(result).toMatchObject({ accepted: false, controlOutcome: "unknown" });
      expect(claim).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("retains unknown dispatch debt beyond the production history limit", async () => {
    const { f, run } = await nativeWorker();
    await run.assign();
    const realClaimManagedCommand = managedLedger.claimManagedCommand;
    const claim = vi
      .spyOn(managedLedger, "claimManagedCommand")
      .mockImplementation((dataDir, _requestId, sessionId, fingerprint, deviceId, evidence) =>
        realClaimManagedCommand(dataDir, randomUUID(), sessionId, fingerprint, deviceId, evidence),
      );
    try {
      const first = await run.invoke("worker_send", { ...worker, text: "unknown-0" });
      expect(first).toMatchObject({ accepted: false, controlOutcome: "unknown" });
      for (let start = 1; start <= 2_000; start += 100) {
        const results = await Promise.all(
          Array.from({ length: 100 }, (_, offset) =>
            run.invoke("worker_send", { ...worker, text: `unknown-${start + offset}` }),
          ),
        );
        expect(
          results.every(
            (result) => result.accepted === false && result.controlOutcome === "unknown",
          ),
        ).toBe(true);
      }
      expect(claim).toHaveBeenCalledTimes(2_001);
      const database = openManagedLedger(f.root)!;
      try {
        expect(
          database
            .prepare("SELECT COUNT(*) AS count FROM worker_dispatches WHERE status='unknown'")
            .get().count,
        ).toBe(2_001);
      } finally {
        database.close();
      }
    } finally {
      vi.restoreAllMocks();
    }
  }, 180_000);

  it("keeps a production worker_read unknown when reconciled identity is incomplete", async () => {
    const { f, run } = await nativeWorker();
    await run.assign();
    const realClaimManagedCommand = managedLedger.claimManagedCommand;
    const claim = vi
      .spyOn(managedLedger, "claimManagedCommand")
      .mockImplementation((dataDir, requestId, sessionId, fingerprint, deviceId, evidence) =>
        realClaimManagedCommand(dataDir, requestId, sessionId, fingerprint, deviceId, {
          ...evidence,
          runtimeBootId: undefined,
        }),
      );
    try {
      const sent = await run.invoke("worker_send", { ...worker, text: "incomplete identity" });
      expect(sent).toMatchObject({ accepted: false, requestId: expect.any(String) });
      expect(claim).toHaveBeenCalledTimes(1);
      const database = openManagedLedger(f.root)!;
      try {
        const command = database
          .prepare(
            "SELECT result,preservation_state,settlement_state FROM managed_commands WHERE request_id=?",
          )
          .get(sent.requestId) as {
          result: string | null;
          preservation_state: string;
          settlement_state: string;
        };
        expect(command).toMatchObject({
          result: null,
          preservation_state: "not-applicable",
          settlement_state: "pending",
        });
      } finally {
        database.close();
      }
      expect(
        await run.invoke("worker_read", { ...worker, requestId: sent.requestId }),
      ).toMatchObject({
        receipt: { requestId: sent.requestId, controlOutcome: "unknown" },
      });
    } finally {
      vi.restoreAllMocks();
    }
  });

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
      const { f, run, addIde } = await nativeWorker(bound);
      if (bound) await run.assign();
      else run.restoreLegacyAssignment();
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
    const { f, run, addIde } = await nativeWorker(false);
    run.restoreLegacyAssignment();
    expect(await run.invoke("worker_send", { ...worker, text: "Original" })).toMatchObject({
      accepted: true,
    });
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

it.each(["new managed assignment", "restored lane with transient directory failure"] as const)(
  "sends once from a Codex Lead with a %s",
  async (scenario) => {
    const f = await fixture({ offlineLead: true });
    const { list, listing } = f.useNativeResolution();
    const run = f.makeRuntime("step6");
    if (scenario === "new managed assignment") {
      registerAssignableWorker(f);
      await run.assign();
    } else run.restoreLegacyAssignment();
    await run.web.sessionProviderSettingsState({
      operation: "settings-state",
      sessionId: f.workerId,
    });
    expect(await run.invoke("worker_list", {})).toMatchObject({
      workers: [{ worker: "worker-1", agent: "antigravity", status: "idle" }],
    });
    if (scenario === "restored lane with transient directory failure") {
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
    run.restoreLegacyAssignment();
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
      expect.objectContaining({
        stage: "binding-evidence",
        result: "missing",
        check: "initial-live",
      }),
      expect.objectContaining({ stage: "target-scope", result: "default", check: "initial-live" }),
    ]);
    const [row] = recentAntigravityAdmissions;
    expect(parseLocalRuntimeTraceRow({ ...row, sessionId: f.workerId, path: f.root })).toEqual(row);
    expect(
      parseLocalRuntimeTraceRow({ ...row, result: "private native response" }),
    ).toBeUndefined();
  },
);

function registerDefaultWorker(
  f: Awaited<ReturnType<typeof fixture>>,
  hostId?: string,
  ownershipMode: "agentkib-managed" | "compat-default" = "compat-default",
) {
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
    ownershipMode,
  };
  expect(registerManagedBinding(f.root, binding).status).toBe("created");
  return binding;
}

function registerAssignableWorker(f: Awaited<ReturnType<typeof fixture>>) {
  return registerDefaultWorker(f, undefined, "agentkib-managed");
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
  registerAssignableWorker(f);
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

it.each(["bound", "unbound", "resume refused"] as const)(
  "records default-library frames for the %s Worker request",
  async (scenario) => {
    const f = await fixture({ offlineLead: true });
    if (scenario === "unbound") f.useNativeResolution();
    else {
      await f.useDirectoryPeer();
      registerAssignableWorker(f);
    }
    const run = f.makeRuntime("default-frame-evidence");
    if (scenario === "unbound") run.restoreLegacyAssignment();
    else await run.assign();
    const rejected = scenario === "resume refused";
    if (rejected) f.refuseResume({ code: -32002, message: "private resume failure" });
    const diagnostics = startLocalRuntimeDiagnostics(f.root);
    let requestId: unknown;
    try {
      const outcome = await run.invoke("worker_send", {
        ...worker,
        text: "Private default prompt",
      });
      expect(outcome).toMatchObject({ accepted: !rejected, requestId: expect.any(String) });
      requestId = outcome.requestId;
      if (!rejected) {
        const peer = f.peer("test-worker");
        const input = await peer.prompt();
        peer.finish(input.id);
        await run.waitLive(f.workerId, (live) => live.completedTurnId === String(input.id));
      }
    } finally {
      await diagnostics.close();
    }
    const native = f.peers
      .flatMap((peer) => peer.frames)
      .filter(({ method }) => method === "session/resume" || method === "session/prompt");
    expect(native.map(({ method }) => method)).toEqual(
      rejected ? ["session/resume"] : ["session/resume", "session/prompt"],
    );
    const trace = await readFile(localRuntimeTracePaths(f.root)[0]!, "utf8");
    const rows = trace
      .trimEnd()
      .split("\n")
      .map((line) => parseLocalRuntimeTraceRow(JSON.parse(line)))
      .filter(
        (row) =>
          row?.kind === "antigravity-worker-admission" &&
          row.requestFingerprint === controlRequestFingerprint(requestId) &&
          (row.stage === "business-frame" || row.stage === "management-frame"),
      );
    expect(rows.map((row) => row && "result" in row && [row.stage, row.result])).toEqual([
      ["management-frame", "possibly-written"],
      ["management-frame", "acknowledged"],
      ...(rejected
        ? []
        : [
            ["business-frame", "possibly-written"],
            ["business-frame", "acknowledged"],
          ]),
    ]);
    expect(trace).not.toContain("Private default prompt");
    expect(trace).not.toContain("private resume failure");
    expect(trace).not.toContain(String(requestId));
  },
);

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
  const binding =
    fence === "unsettled-worker-task" ? registerAssignableWorker(f) : registerDefaultWorker(f);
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
  registerAssignableWorker(f);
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
  registerAssignableWorker(f);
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
    const changesRegistration =
      change === "changed-registration" || change === "removed-registration";
    const binding = changesRegistration
      ? registerAssignableWorker(f)
      : registerDefaultWorker(f, change === "other-host" ? "different-host" : undefined);
    if (change === "retired") retireManagedBinding(f.root, binding);
    const run = f.makeRuntime("bound-worker-rejected");
    if (changesRegistration) {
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
  registerAssignableWorker(f);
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
  const binding = registerAssignableWorker(f);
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
  run.restoreLegacyAssignment();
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
    run.restoreLegacyAssignment();
    await run.web.sessionProviderSettingsState({ sessionId: f.workerId });
    const resident = f.peer("test-worker");
    list.mockClear().mockResolvedValue({ sessions: [], incomplete: false });

    if (change === "CLI database identity") f.updateCliVersion("fixture-v1", "1:2");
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
        cliDatabaseIdentity: "1:1",
        appIde: null,
      }));
    });
    run.restoreLegacyAssignment();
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
  ["App trajectory", "antigravity-acp-disabled"],
] as const)(
  "checks %s locally after resume and before accepting the runner",
  async (change, reason) => {
    let revision = 0;
    vi.spyOn(ProviderPolicy.prototype, "launchRevision").mockImplementation(() => revision);
    const f = await fixture({ offlineLead: true });
    const directory = await f.useDirectoryPeer();
    const run = f.makeRuntime("worker-cold-local-check");
    run.restoreLegacyAssignment();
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
        if (change === "CLI database identity") f.updateCliVersion("fixture-v2", "1:2");
        if (change === "App trajectory")
          f.trajectory.mockReturnValue({
            cli: "fixture-v1",
            cliDatabaseIdentity: "1:1",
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
  registerAssignableWorker(f);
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
  run.restoreLegacyAssignment();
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
  registerAssignableWorker(f);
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
    expect(f.outsideWriter).toHaveBeenLastCalledWith(true, "dispatch-check");
    expect(f.peers.flatMap((peer) => peer.prompts())).toEqual([]);
  } finally {
    await diagnostics.close();
  }
  const { recentAntigravityAdmissions } = await readRuntimeDiagnostics(f.root);
  expect(
    recentAntigravityAdmissions
      .filter(({ stage }) => stage !== "binding-evidence")
      .map(({ stage, result }) => [stage, result]),
  ).toEqual([
    ["dispatch-check", "refused"],
    ["command-claim", "claimed"],
    ["runner-path", "resident"],
    ["target-scope", "default"],
    ["eligibility", "ready"],
    ["initial-live", "read"],
    ["target-scope", "default"],
  ]);
  expect(recentAntigravityAdmissions.filter(({ stage }) => stage === "binding-evidence")).toEqual(
    expect.arrayContaining(
      ["initial-live", "eligibility", "dispatch-check"].map((check) =>
        expect.objectContaining({ check, result: "verified" }),
      ),
    ),
  );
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
      await expect(send()).rejects.toThrow("control-outcome-unconfirmed");
      expect(receipt(f.root, reportId)).toMatchObject({ status: "unknown" });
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
  registerAssignableWorker(f);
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
  registerAssignableWorker(f);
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
  registerAssignableWorker(f);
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
  it("exposes only direct conversation in shallow support and rejects queue/control paths", async () => {
    const f = await fixture();
    const run = f.makeRuntime("shallow-support");
    f.environment.AGENTKIB_ENABLE_ANTIGRAVITY_ACP = "1";
    f.environment.AGENTKIB_ANTIGRAVITY_SUPPORT = "shallow";
    const capabilities = await run.web.managedQuery({
      operation: "capabilities",
      sessionId: f.workerId,
      experimentalEnabled: true,
    });
    expect(capabilities).toMatchObject({ features: { send: { available: true } } });
    expect(capabilities.features.stop).toMatchObject({ available: false });
    await expect(
      run.web.managedControl({
        operation: "queue-add",
        sessionId: f.workerId,
        requestId: randomUUID(),
        runtimeBootId: "shallow-support",
        expectedRevision: 0,
        experimentalEnabled: true,
        text: "queued",
      }),
    ).rejects.toThrow("shallow-support-operation-disabled");
  });
  it("rejects shallow ACP attachments before the native prompt frame", async () => {
    const f = await fixture();
    const run = f.makeRuntime("shallow-attachments");
    f.environment.AGENTKIB_ANTIGRAVITY_SUPPORT = "shallow";
    const attachmentRoot = join(f.root, "attachments");
    await mkdir(attachmentRoot);
    const attachmentId = randomUUID();
    const attachmentBytes = Buffer.from("abc");
    const attachmentVersion = await import("node:crypto").then(({ createHash }) =>
      createHash("sha256").update(attachmentBytes).digest("hex"),
    );
    await writeFile(join(attachmentRoot, attachmentId), attachmentBytes);
    const directory = await f.useDirectoryPeer();
    directory.setCapabilities(
      { loadSession: true, resume: true },
      { loadSession: true, resume: true, promptCapabilities: { resourceLink: true } },
    );
    const sent = await run.direct(f.workerId, "send", { text: "plain text" });
    expect(sent).toMatchObject({ accepted: true });
    const peer = f.peer("test-worker");
    const first = await peer.prompt();
    peer.finish(first.id);
    await vi.waitFor(async () => {
      await expect(run.live(f.workerId)).resolves.toMatchObject({ status: "idle" });
    });
    const before = peer.prompts().length;
    const refused = await run.direct(f.workerId, "send", {
      text: "with attachment",
      input: [
        { type: "text", text: "with attachment" },
        {
          type: "acpAttachment",
          id: attachmentId,
          name: "note.txt",
          mime: "text/plain",
          size: attachmentBytes.length,
          version: attachmentVersion,
        },
      ],
    });
    expect(refused).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "shallow-support-operation-disabled",
    });
    expect(peer.prompts()).toHaveLength(before);
  });
  it("keeps shallow capability projection and recovery paths closed", async () => {
    const f = await fixture();
    const run = f.makeRuntime("shallow-recovery");
    f.environment.AGENTKIB_ANTIGRAVITY_SUPPORT = "shallow";
    const send = await run.direct(f.workerId, "send", { text: "running" });
    expect(send).toMatchObject({ accepted: true });
    const peer = f.peer("test-worker");
    const frame = await peer.prompt();
    const capabilities = await run.web.managedQuery({
      operation: "capabilities",
      sessionId: f.workerId,
      experimentalEnabled: true,
    });
    expect(capabilities).toMatchObject({
      supportTier: "shallow",
      features: {
        stop: { available: false, reason: "shallow-support-operation-disabled" },
        approve: { available: false, reason: "shallow-support-operation-disabled" },
        attachments: { available: false, reason: "shallow-support-operation-disabled" },
        settings: { available: false, reason: "shallow-support-operation-disabled" },
        resume: { available: false, reason: "shallow-support-operation-disabled" },
      },
    });
    const provider = run.web.antigravitySessionProvider() as AntigravitySessionProvider;
    expect(await provider.recheckAssignedWorker(f.workerId, workspaceId, () => true, {})).toEqual({
      status: "blocked",
      blocker: { reason: "shallow-support-operation-disabled" },
    });
    const live = await run.live(f.workerId);
    await expect(
      provider.restartWorker(
        {
          sessionId: f.workerId,
          workspaceId,
          requestId: randomUUID(),
          deviceId,
          runtimeBootId: live.runtimeBootId,
          expectedRevision: live.revision,
          turnId: live.turnId,
          experimentalEnabled: true,
        },
        vi.fn(),
      ),
    ).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "shallow-support-operation-disabled",
    });
    expect(
      await provider.reconcileWorkerRestart({
        requestId: randomUUID(),
        sessionId: f.workerId,
        deviceId,
        workspaceId,
        runtimeBootId: live.runtimeBootId,
        executionMode: "antigravity-acp-managed",
        phase: "prepared",
        evidence: "{}",
        result: null,
      }),
    ).toBe(false);
    peer.finish(frame.id);
  });
  it("keeps a persisted shallow restart lease fenced through the real worker scan", async () => {
    const f = await fixture({ offlineLead: true });
    registerAssignableWorker(f);
    const run = f.makeRuntime("shallow-recovery-scan");
    await run.assign();
    f.environment.AGENTKIB_ANTIGRAVITY_SUPPORT = "shallow";
    const requestId = randomUUID();
    const oldBoot = "shallow-recovery-old-boot";
    claimManagedCommand(f.root, requestId, f.workerId, "recovery-probe", deviceId, {
      operation: "worker-restart",
      workspaceId,
      runtimeBootId: oldBoot,
      executionMode: "antigravity-acp-managed",
    });
    const lane = run.orchestration
      .status(f.leadId)
      ?.lanes.find((candidate) => candidate.sessionId === f.workerId);
    expect(lane).toBeDefined();
    run.orchestration.registry.reserveWorkerRestart(f.leadId, lane!, deviceId, requestId);
    const custody = vi
      .spyOn(AntigravitySharedBindings.prototype, "withBindingCustody")
      .mockImplementation(() => true);
    const recovery = vi.spyOn(WebReadRequests.prototype, "reconcileWorkerRestart");
    const beforeWire = f.wire.length;
    await run.orchestration.catchUp();
    expect(recovery).toHaveBeenCalledOnce();
    expect(recovery).toHaveBeenCalledWith(
      expect.objectContaining({ requestId, sessionId: f.workerId, phase: "prepared" }),
    );
    expect(custody).not.toHaveBeenCalled();
    expect(f.wire.slice(beforeWire)).toEqual([]);
    expect(run.orchestration.registry.workerRestartWindow(f.workerId).pending).toMatchObject({
      requestId,
    });
    expect(pendingWorkerRestartLeases(f.root, "shallow-recovery-scan")).toEqual(
      expect.arrayContaining([expect.objectContaining({ requestId, phase: "prepared" })]),
    );
  });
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
        cliDatabaseIdentity: change === "missing CLI database" ? null : "1:1",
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

  it("keeps the initial-read phase when a replaced runner requires a fresh list", async () => {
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
    const diagnostics = startLocalRuntimeDiagnostics(f.root);
    const checked = Promise.withResolvers<string | null>();
    f.outsideWriter.mockReturnValueOnce(checked.promise);
    const read = run.web.projectAgentWorkerSendLive(f.workerId);
    try {
      try {
        f.updateCliVersion("replacement", "1:2");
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
    } finally {
      await diagnostics.close();
    }
    const { recentAntigravityAdmissions } = await readRuntimeDiagnostics(f.root);
    expect(recentAntigravityAdmissions.slice(0, 4)).toMatchObject([
      { stage: "initial-live", result: "refused" },
      { stage: "native-list", result: "not-matched" },
      { stage: "binding-evidence", check: "initial-live", result: "missing" },
      { stage: "target-scope", check: "initial-live", result: "default" },
    ]);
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
    f.updateCliVersion("new-file-stat", "1:2");
    const second = await settings();
    expect(second.available).toBe(true);
    expect(second.settingsScope).not.toBe(first.settingsScope);
    expect(f.peers).toHaveLength(2);
    expect(list).toHaveBeenCalledOnce();
  });

  const queryFrames = ["start:directory", "directory:initialize", "directory:session/list"];
  const attachFrames = [
    "start:target",
    "target:initialize",
    "target:session/resume",
    "target:session/set_config_option",
    "target:session/set_config_option",
  ];

  async function settingsSourceFixture(
    mount = true,
    nativeId = randomUUID(),
    fileStem = nativeId.toLowerCase(),
  ) {
    const f = await fixture({ offlineLead: true, workerRef: nativeId });
    f.trajectory.mockRestore();
    const directory = await f.useDirectoryPeer();
    const root = join(f.root, ".gemini", "antigravity-cli", "conversations");
    const file = join(root, fileStem + ".db");
    await mkdir(root, { recursive: true });
    let replacements = 0;
    const replace = async () => {
      if (replacements) await rename(file, join(root, `previous-${replacements}.db`));
      replacements++;
      const db = new DatabaseSync(file);
      try {
        db.exec("CREATE TABLE fixture(id INTEGER)");
      } finally {
        db.close();
      }
      return new AntigravityLocalStore({ HOME: f.root }).trajectoryVersion(nativeId);
    };
    const firstSource = await replace();
    const sibling = async (source: "app" | "ide") => {
      const folder = join(
        f.root,
        ".gemini",
        source === "app" ? "antigravity" : "antigravity-ide",
        "conversations",
      );
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, nativeId + ".pb"), "fixture read-only trajectory");
    };
    const run = f.makeRuntime("settings-database-source");
    const settings = (runtime = run) =>
      runtime.web.sessionProviderSettingsState({
        operation: "settings-state",
        sessionId: f.workerId,
      });
    const first = mount ? await settings() : undefined;
    if (first) {
      expect(first.available).toBe(true);
      expect(f.wire).toEqual([...queryFrames, ...attachFrames.slice(0, 3)]);
      f.wire.length = 0;
      expect(await settings()).toEqual(first);
      expect(f.wire).toEqual([]);
    }
    return {
      f,
      run,
      settings,
      first,
      directory,
      nativeId,
      firstSource,
      replace,
      sibling,
      root,
      file,
    };
  }

  it.each(["inaccessible root", "inaccessible directory", "non-directory"] as const)(
    "projects a stable cold settings refusal with %s",
    async (failure) => {
      const { f, settings, root } = await settingsSourceFixture(false);
      vi.spyOn(f.store.sessions, "nativeRefHint").mockReturnValue(undefined);
      const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
      const denied = (file: string) =>
        Object.assign(new Error(`EACCES: fixture path '${file}'`), { code: "EACCES" });
      const stat = vi.mocked(lstatSync);
      const open = vi.mocked(opendirSync);
      if (failure === "non-directory") {
        await rename(root, `${root}-saved`);
        await writeFile(root, "fixture");
      } else if (failure === "inaccessible root") {
        stat.mockImplementation(((file, options) => {
          if (file === join(root, "..")) throw denied(file);
          return actual.lstatSync(file, options);
        }) as typeof lstatSync);
      } else {
        open.mockImplementation((file, options) => {
          if (file === root) throw denied(file);
          return actual.opendirSync(file, options);
        });
      }
      try {
        const result = await settings();
        expect(f.peers).toHaveLength(0);
        expect(f.wire).toEqual([]);
        expect.soft(result).toMatchObject({ available: false, reason: "session-unavailable" });
        expect(JSON.stringify(result)).not.toContain(f.root);
        for (const fullAccess of [false, true]) {
          const projection = projectSettings(result, undefined, fullAccess);
          expect
            .soft(projection)
            .toMatchObject({ available: false, reason: "session-unavailable" });
          expect(JSON.stringify(projection)).not.toContain(f.root);
        }
      } finally {
        stat.mockImplementation(actual.lstatSync);
        open.mockImplementation(actual.opendirSync);
      }
    },
  );

  it.each(["complete", "partial", "metadata"] as const)(
    "reuses verified resident settings with no catalog hint when the directory becomes %s",
    async (coverage) => {
      const { f, directory, nativeId } = await settingsSourceFixture(false);
      const reopened = new BackendStore(join(f.root, "test.sqlite"));
      cleanups.push(() => reopened.close());
      const commands = new Commands();
      cleanups.push(() => commands.close());
      const readers = new SessionReaders(
        reopened.sessions,
        commands,
        f.environment,
        { profiles: () => [] },
        undefined,
        undefined,
        new ProviderPolicy(f.root, f.environment),
      );
      vi.spyOn(readers.antigravityWriter, "refusal").mockResolvedValue(null);
      vi.spyOn(readers, "antigravityControlExecutable").mockReturnValue(
        join(f.root, "unexecutable-fake-agy"),
      );
      cleanups.push(() => readers.close());
      const web = new WebReadRequests(reopened, readers, f.root, () => 0n, f.environment);
      cleanups.push(() => web.closeAsync());
      const settings = () =>
        web.sessionProviderSettingsState({ operation: "settings-state", sessionId: f.workerId });
      expect(reopened.sessions.get(f.workerId)?.availability).toBe("readable");
      expect(reopened.sessions.nativeRefHint(f.workerId)).toBeUndefined();
      const first = await settings();
      expect(first, JSON.stringify({ first, wire: f.wire })).toMatchObject({ available: true });
      expect(f.wire).toEqual([...queryFrames, ...attachFrames.slice(0, 3)]);
      if (coverage === "partial")
        directory.setListing((cwd) => [{ sessionId: nativeId, cwd }, { cwd }]);
      if (coverage === "metadata") directory.setCapabilities({ loadSession: false, resume: true });
      f.wire.length = 0;
      for (let repeat = 0; repeat < 3; repeat++) {
        expect.soft(await settings()).toEqual(first);
        expect(await web.workerSettingsObservation(f.workerId, "antigravity")).toMatchObject({
          available: true,
        });
        expect.soft(f.wire).toEqual([]);
        f.wire.length = 0;
      }
      expect(f.peers).toHaveLength(2);
    },
  );

  function reopenSettingsRuntime(f: Awaited<ReturnType<typeof fixture>>) {
    const store = new BackendStore(join(f.root, "test.sqlite"));
    const commands = new Commands();
    const readers = new SessionReaders(
      store.sessions,
      commands,
      f.environment,
      { profiles: () => [] },
      undefined,
      undefined,
      new ProviderPolicy(f.root, f.environment),
    );
    vi.spyOn(readers.antigravityWriter, "refusal").mockResolvedValue(null);
    vi.spyOn(readers, "antigravityControlExecutable").mockReturnValue(
      join(f.root, "unexecutable-fake-agy"),
    );
    const web = new WebReadRequests(store, readers, f.root, () => 0n, f.environment);
    cleanups.push(
      () => {
        readers.close();
        commands.close();
        store.close();
      },
      () => web.closeAsync(),
    );
    return {
      store,
      readers,
      web,
      settings: (sessionId: string) =>
        web.sessionProviderSettingsState({ operation: "settings-state", sessionId }),
    };
  }

  const lowercaseId = "a6d1b011-b14e-4ac2-8fcb-fa09bdaaf110";
  const uppercaseId = lowercaseId.toUpperCase();
  const mixedId = "A6D1b011-b14e-4ac2-8fcb-fa09bdaaf110";

  async function sameIdConflict(root: string, file: string, stem: string) {
    const conflictingName = stem + ".db";
    const conflictPath = join(root, conflictingName);
    let fixturePath = conflictPath;
    if (lstatSync(conflictPath, { throwIfNoEntry: false })) {
      // On a folding filesystem, expose the second inode under the colliding name via fs mocks.
      fixturePath = join(root, "other-library-fixture");
      const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
      vi.mocked(lstatSync).mockImplementation(((name, options) =>
        fs.lstatSync(name === conflictPath ? fixturePath : name, options)) as typeof lstatSync);
      vi.mocked(opendirSync).mockImplementation((name, options) => {
        const dir = fs.opendirSync(name, options);
        if (name === root) {
          const read = dir.readSync.bind(dir);
          vi.spyOn(dir, "readSync").mockImplementation(() => {
            const entry = read();
            if (entry?.name === "other-library-fixture") entry.name = conflictingName;
            return entry;
          });
        }
        return dir;
      });
      cleanups.push(() => {
        vi.mocked(lstatSync).mockImplementation(fs.lstatSync);
        vi.mocked(opendirSync).mockImplementation(fs.opendirSync);
      });
    }
    return {
      fixturePath,
      addConflict: () => {
        writeFileSync(fixturePath, "independent fixture trajectory", { flag: "wx" });
        expect(lstatSync(conflictPath).ino).not.toBe(lstatSync(file).ino);
      },
    };
  }

  it.each(
    (["resume", "load"] as const).flatMap((method) =>
      (["send", "settings"] as const).flatMap((operation) =>
        (["writer check", "ACP queue", "unrelated library", "same inode"] as const).map(
          (stage) => ({
            method,
            operation,
            stage,
          }),
        ),
      ),
    ),
  )(
    "checks $method $operation at the $stage after publishing",
    async ({ method, operation, stage }) => {
      const { f, run, root, directory, nativeId, file } = await settingsSourceFixture(
        false,
        lowercaseId,
      );
      directory.setCapabilities(
        { loadSession: true, resume: true },
        { loadSession: true, resume: method === "resume" },
      );
      f.setNativeConfig({ thought_level: "high" });
      const { addConflict, fixturePath } = await sameIdConflict(root, file, mixedId);
      const conflict = stage === "writer check" || stage === "ACP queue";
      // Adding a hard link changes ctime even though the physical library is the same.
      // Establish its baseline before the request so this case does not waive the version fence.
      if (stage === "same inode") {
        await link(file, fixturePath);
        expect(lstatSync(join(root, mixedId + ".db")).ino).toBe(lstatSync(file).ino);
      }
      const source = new AntigravityLocalStore(f.environment);
      const original = source.trajectoryVersion(nativeId);
      const reached = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const wait = async () => {
        reached.resolve();
        await release.promise;
      };
      if (stage === "writer check") {
        f.outsideWriter.mockImplementation(async (fresh) => {
          if (fresh && run.snapshots(f.workerId).length === 1) await wait();
          return null;
        });
      } else if (operation === "send") {
        const prompt = AntigravityAcp.prototype.prompt;
        vi.spyOn(AntigravityAcp.prototype, "prompt").mockImplementationOnce(async function (
          this: AntigravityAcp,
          ...args
        ) {
          await wait();
          return prompt.apply(this, args);
        });
      } else {
        const configure = AntigravityAcp.prototype.setConfigOption;
        vi.spyOn(AntigravityAcp.prototype, "setConfigOption").mockImplementationOnce(
          async function (this: AntigravityAcp, ...args) {
            await wait();
            return configure.apply(this, args);
          },
        );
      }
      const requestId = randomUUID();
      const changes = { model: "fresh", effort: "low", permissionMode: "plan" };
      const live = await run.live(f.workerId);
      f.wire.length = 0;
      const pending = run.control({
        operation,
        sessionId: f.workerId,
        deviceId,
        requestId,
        experimentalEnabled: true,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        ...(operation === "send" ? { text: "Fixture prompt" } : changes),
      });
      const safePrefix = [
        ...queryFrames,
        "start:target",
        "target:initialize",
        `target:session/${method}`,
      ];
      const settingsPath = join(f.root, "antigravity-session-settings.json");
      let saved: string;
      try {
        await Promise.race([
          reached.promise,
          pending.then(() => {
            throw new Error("Fixture never reached the explicit write");
          }),
        ]);
        expect(f.wire).toEqual(safePrefix);
        expect(run.snapshots(f.workerId).length).toBeGreaterThan(0);
        saved = await readFile(settingsPath, "utf8");
        if (stage === "unrelated library")
          writeFileSync(join(root, `${randomUUID()}.db`), "fixture");
        else if (conflict) {
          addConflict();
          expect(() => source.trajectoryVersion(nativeId, true, true)).toThrow(
            "session-unavailable",
          );
        }
        expect(source.trajectoryVersion(nativeId)).toEqual(original);
      } finally {
        release.resolve();
      }
      const result = await pending;
      const expectedFrames =
        operation === "send"
          ? ["target:session/prompt"]
          : Array<string>(3).fill("target:session/set_config_option");
      const targetFrames = () =>
        f.wire.slice(safePrefix.length).filter((frame) => frame.startsWith("target:"));
      if (!conflict) {
        expect(result).toMatchObject({ accepted: true, requestId });
        expect(targetFrames()).toEqual(expectedFrames);
      } else {
        expect
          .soft(result)
          .toMatchObject({ accepted: false, controlOutcome: "not-dispatched", requestId });
        expect.soft(receipt(f.root, requestId)).toMatchObject({ status: "not-dispatched" });
        expect.soft(f.wire).toEqual(safePrefix);
        expect.soft(await readFile(settingsPath, "utf8")).toBe(saved);
        if (result.accepted) return;
        await rm(fixturePath);
        const retry = await run.direct(
          f.workerId,
          operation,
          operation === "send" ? { text: "Independent prompt" } : changes,
        );
        expect(retry).toMatchObject({ accepted: true });
        expect(targetFrames()).toEqual(expectedFrames);
      }
      const target = f.peers.find((peer) => peer.sessionId() === nativeId)!;
      const writes = target.frames.filter(
        ({ method }) => method === "session/prompt" || method === "session/set_config_option",
      );
      expect(writes).toHaveLength(expectedFrames.length);
      for (const frame of writes) expect(frame.params?.sessionId).toBe(nativeId);
      for (const frame of target.prompts()) target.finish(frame.id);
    },
  );

  it.each(
    (["resume", "load"] as const).flatMap((method) =>
      (["scoped mode", "model", "thought_level", "mode", "same-file append"] as const).map(
        (stage) => ({ method, stage }),
      ),
    ),
  )("keeps the verified settings baseline for $method at $stage", async ({ method, stage }) => {
    const { f, run, settings, root, directory, file, nativeId } = await settingsSourceFixture(
      false,
      lowercaseId,
    );
    directory.setCapabilities(
      { loadSession: true, resume: true },
      { loadSession: true, resume: method === "resume" },
    );
    f.setNativeConfig({ thought_level: "high" });
    const { addConflict } = await sameIdConflict(root, file, mixedId);
    const held =
      stage === "scoped mode"
        ? null
        : f.holdTargetReply(
            (frame) =>
              frame.method === "session/set_config_option" &&
              frame.params?.configId === (stage === "same-file append" ? "mode" : stage),
          );
    const current = await settings();
    expect(current).toMatchObject({ available: true, settingsScope: expect.any(String) });
    const offset = f.wire.length;
    const target = f.peers.at(-1)!;
    const settingsPath = join(f.root, "antigravity-session-settings.json");
    const saved = await readFile(settingsPath, "utf8");
    const requestId = randomUUID();
    const reached = Promise.withResolvers<() => void>();
    if (!held) {
      const release = Promise.withResolvers<void>();
      f.outsideWriter.mockImplementation(async (fresh) => {
        if (fresh) {
          reached.resolve(release.resolve);
          await release.promise;
        }
        return null;
      });
    }
    const pending = run.direct(f.workerId, "settings", {
      requestId,
      ...(stage === "scoped mode"
        ? { permissionMode: "plan", expectedSettingsScope: current.settingsScope }
        : { model: "fresh", effort: "low", permissionMode: "plan" }),
    });
    const release = await Promise.race([
      held ?? reached.promise,
      pending.then(() => {
        throw new Error(`Fixture never reached ${stage}`);
      }),
    ]);
    try {
      if (stage === "same-file append") {
        const db = new DatabaseSync(file);
        try {
          db.exec("INSERT INTO fixture VALUES (1)");
        } finally {
          db.close();
        }
      } else addConflict();
    } finally {
      release();
    }
    const result = await pending;
    const prefix =
      stage === "scoped mode" ? 0 : stage === "model" ? 1 : stage === "thought_level" ? 2 : 3;
    const remaining = target.frames.filter(({ method }) => method === "session/set_config_option");
    expect
      .soft(f.wire.slice(offset).filter((frame) => frame.startsWith("target:")))
      .toEqual(Array<string>(prefix).fill("target:session/set_config_option"));
    expect
      .soft(remaining.map(({ params }) => params?.configId))
      .toEqual(["model", "thought_level", "mode"].slice(0, prefix));
    expect.soft(receipt(f.root, requestId)).toMatchObject({
      status: prefix === 0 ? "not-dispatched" : prefix === 3 ? "accepted" : "unknown",
    });
    expect.soft(result).toMatchObject(
      prefix === 3
        ? { accepted: true, completed: true, requestId }
        : {
            accepted: false,
            controlOutcome: prefix === 0 ? "not-dispatched" : "unknown",
            requestId,
          },
    );
    const after = await readFile(settingsPath, "utf8");
    if (stage === "same-file append")
      expect(JSON.parse(after)[nativeId]).toEqual({
        model: "fresh",
        thought_level: "low",
        mode: "plan",
      });
    else expect.soft(after).toBe(saved);
  });

  it.each([
    ["lowercase exact", lowercaseId, lowercaseId],
    ["uppercase alias", uppercaseId, lowercaseId],
    ["uppercase exact", uppercaseId, uppercaseId],
    ["mixed exact", mixedId, mixedId],
    ["mixed alias", mixedId, lowercaseId],
    ["lowercase alias for uppercase file", lowercaseId, uppercaseId],
  ])(
    "cold settings keep the exact native identifier with a %s filename",
    async (kind, nativeId, stem) => {
      const { f, firstSource, file } = await settingsSourceFixture(false, nativeId, stem);
      const { store, settings } = reopenSettingsRuntime(f);
      const source = lstatSync(file, { bigint: true });
      expect(store.sessions.nativeRefHint(f.workerId)).toBeUndefined();
      const accessible =
        kind !== "lowercase alias for uppercase file" ||
        lstatSync(
          join(f.root, ".gemini", "antigravity-cli", "conversations", lowercaseId + ".db"),
          { bigint: true, throwIfNoEntry: false },
        )?.ino === source.ino;
      const result = await settings(f.workerId);
      expect(result).toMatchObject({ available: accessible });
      if (!accessible) {
        expect(f.wire).toEqual(queryFrames);
        return;
      }
      expect(firstSource.cliDatabaseIdentity).toBe(`${source.dev}:${source.ino}`);
      expect(f.wire).toEqual([...queryFrames, ...attachFrames.slice(0, 3)]);
      expect(
        f.peer(nativeId).frames.find(({ method }) => method === "session/resume")?.params,
      ).toMatchObject({ sessionId: nativeId, cwd: join(f.root, "workspace") });
      const frames = f.wire.length;
      expect(await settings(f.workerId)).toEqual(result);
      expect(f.wire).toHaveLength(frames);
    },
  );

  it.each([
    ["indexed hint", uppercaseId],
    ["during native listing", mixedId],
    ["during launch preparation", uppercaseId],
    ["after target spawn", uppercaseId],
    ["after target handshake", mixedId],
  ] as const)(
    "refuses a same-ID physical conflict %s even with one native directory row",
    async (stage, conflictingStem) => {
      const { f, nativeId, root, directory, file } = await settingsSourceFixture(
        false,
        lowercaseId,
      );
      const { addConflict, fixturePath } = await sameIdConflict(root, file, conflictingStem);
      const run = reopenSettingsRuntime(f);
      if (stage === "indexed hint") {
        run.store.sessions.sync(workspaceId, "antigravity", [f.natives[1]!]);
        expect(run.store.sessions.nativeRefHint(f.workerId)).toBe(nativeId);
        addConflict();
      } else {
        expect(run.store.sessions.nativeRefHint(f.workerId)).toBeUndefined();
      }
      if (stage === "during native listing")
        directory.setListing((cwd) => {
          addConflict();
          return [{ sessionId: nativeId, cwd }];
        });
      if (stage === "during launch preparation")
        vi.mocked(prepareAntigravityControlLaunch).mockImplementationOnce(async () => {
          addConflict();
          return {} as Awaited<ReturnType<typeof prepareAntigravityControlLaunch>>;
        });
      if (stage === "after target spawn" || stage === "after target handshake") {
        const spawn = vi.mocked(AntigravityAcp.spawn);
        const original = spawn.getMockImplementation()!;
        spawn.mockImplementation((...args) => {
          const client = original(...args);
          if (args[4]?.deadline === undefined && stage === "after target spawn") addConflict();
          if (args[4]?.deadline === undefined && stage === "after target handshake") {
            const initialize = client.initialize.bind(client);
            vi.spyOn(client, "initialize").mockImplementationOnce(async (...input) => {
              const reply = await initialize(...input);
              addConflict();
              return reply;
            });
          }
          return client;
        });
      }

      const prepare = vi.mocked(prepareAntigravityControlLaunch);
      const preparationsBefore = prepare.mock.calls.length;
      const result = await run.settings(f.workerId);
      expect.soft(result).toMatchObject({ available: false, reason: "session-unavailable" });
      if (stage === "indexed hint" || stage === "during native listing")
        expect.soft(prepare).toHaveBeenCalledTimes(preparationsBefore);
      const lastSafeFrames =
        stage === "after target handshake"
          ? ["start:target", "target:initialize"]
          : stage === "after target spawn"
            ? ["start:target"]
            : [];
      expect(f.wire).toEqual([...queryFrames, ...lastSafeFrames]);
      if (stage === "indexed hint") {
        await rm(fixturePath);
        f.wire.length = 0;
        expect(await run.settings(f.workerId)).toMatchObject({ available: true });
        expect(f.wire).toEqual([...queryFrames, ...attachFrames.slice(0, 3)]);
      }
    },
  );

  it.each([
    "same page",
    "reverse rows",
    "reverse targets",
    "indexed hints",
    "later page",
    "distinct libraries",
    "scoped only",
    "concurrent scoped runtimes",
    "scoped hard-linked files",
    "distinct case files",
  ] as const)("isolates default CLI database ownership with %s", async (kind) => {
    const { f, directory, root } = await settingsSourceFixture(false, lowercaseId);
    const firstWorkspace = join(f.root, "workspace");
    const secondWorkspace = join(f.root, "second");
    await mkdir(secondWorkspace);
    const distinct = kind === "distinct libraries";
    const hardLink = kind === "scoped hard-linked files";
    const distinctCase = kind === "distinct case files";
    const secondNative = distinct || hardLink ? randomUUID() : uppercaseId;
    if (hardLink) await link(join(root, lowercaseId + ".db"), join(root, secondNative + ".db"));
    if (distinctCase) {
      const alias = lstatSync(join(root, uppercaseId + ".db"), { throwIfNoEntry: false });
      if (alias) {
        expect(alias.ino).toBe(lstatSync(join(root, lowercaseId + ".db")).ino);
        return;
      }
    }
    if (distinct || distinctCase) {
      const db = new DatabaseSync(join(root, secondNative + ".db"));
      try {
        db.exec("CREATE TABLE fixture(id INTEGER)");
      } finally {
        db.close();
      }
    }
    const physical = new AntigravityLocalStore(f.environment);
    if (distinctCase) {
      expect(lstatSync(join(root, lowercaseId + ".db")).ino).not.toBe(
        lstatSync(join(root, uppercaseId + ".db")).ino,
      );
    } else {
      expect(
        physical.trajectoryVersion(lowercaseId).cliDatabaseIdentity ===
          physical.trajectoryVersion(secondNative).cliDatabaseIdentity,
      ).toBe(!distinct);
    }
    const first = { sessionId: lowercaseId, cwd: firstWorkspace };
    const second = { sessionId: secondNative, cwd: secondWorkspace };
    const scoped = kind === "scoped only" || kind === "concurrent scoped runtimes" || hardLink;
    directory.setListing((cwd, cursor) => {
      if (scoped) return [cwd === firstWorkspace ? first : second];
      if (kind === "later page")
        return {
          result: { sessions: [cursor ? second : first], nextCursor: cursor ? null : "two" },
        };
      return kind === "reverse rows" ? [second, first] : [first, second];
    });
    const secondWorkspaceId = "fixture-second";
    f.store.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
      secondWorkspaceId,
      secondWorkspace,
      "Second workspace",
      "healthy",
      "2026-12-02T00:00:00Z",
    );
    // This compatibility fixture seeds the pre-existing ACP control directory.
    const control = { antigravityResolve: { hint: undefined, requireCompleteSource: true } };
    const aListing = await f.readers.list("antigravity", firstWorkspace, control);
    const bListing = await f.readers.list("antigravity", secondWorkspace, control);
    expect(aListing.sessions.map((row) => row.native_ref)).toEqual([lowercaseId]);
    expect(bListing.sessions.map((row) => row.native_ref)).toEqual([secondNative]);
    f.store.sessions.sync(workspaceId, "antigravity", aListing.sessions);
    f.store.sessions.sync(secondWorkspaceId, "antigravity", bListing.sessions);
    const run = reopenSettingsRuntime(f);
    const other = run.store.sessions.id("antigravity", secondNative);
    expect(other).not.toBe(f.workerId);
    if (kind === "indexed hints") {
      run.store.sessions.sync(workspaceId, "antigravity", aListing.sessions);
      run.store.sessions.sync(secondWorkspaceId, "antigravity", bListing.sessions);
      expect(run.store.sessions.nativeRefHint(other)).toBe(secondNative);
    }
    f.wire.length = 0;
    const query = kind === "later page" ? [...queryFrames, "directory:session/list"] : queryFrames;
    if (kind === "concurrent scoped runtimes") {
      const otherRun = reopenSettingsRuntime(f);
      const [left, right] = await Promise.all([run.settings(f.workerId), otherRun.settings(other)]);
      expect([left.available, right.available].filter(Boolean)).toHaveLength(1);
      expect(left.available ? right.reason : left.reason).toBe("session-open-elsewhere");
      const winner = left.available ? run : otherRun;
      const loser = left.available ? otherRun : run;
      const before = f.wire.length;
      expect(f.wire.filter((frame) => frame === "target:session/resume")).toHaveLength(1);
      await winner.web.closeAsync();
      expect(await loser.settings(left.available ? other : f.workerId)).toMatchObject({
        available: true,
      });
      expect(f.wire.slice(before)).toEqual([...queryFrames, ...attachFrames.slice(0, 3)]);
      return;
    }
    const order = kind === "reverse targets" ? [other, f.workerId] : [f.workerId, other];
    for (const [index, sessionId] of order.entries()) {
      const offset = f.wire.length;
      const result = await run.settings(sessionId);
      const available = distinct || (scoped && index === 0);
      expect.soft(result).toMatchObject(
        available
          ? { available }
          : {
              available,
              reason: scoped ? "session-open-elsewhere" : "antigravity-acp-list",
            },
      );
      expect
        .soft(f.wire.slice(offset))
        .toEqual(available ? [...query, ...attachFrames.slice(0, 3)] : query);
    }
    expect(f.peers.flatMap((peer) => peer.prompts())).toEqual([]);
  });

  it.each([
    "legacy uppercase",
    "modern lowercase",
    "ambiguous case",
    "replaced during lookup",
  ] as const)(
    "verifies canonical trajectory filenames independently of ACP identifiers: %s",
    async (scenario) => {
      const nativeId = "a6d1b011-b14e-4ac2-8fcb-fa09bdaaf110";
      const id =
        scenario === "modern lowercase" || scenario === "ambiguous case"
          ? nativeId
          : nativeId.toUpperCase();
      const { f, settings, directory, replace } = await settingsSourceFixture(false, id);
      vi.spyOn(f.store.sessions, "nativeRefHint").mockReturnValue(undefined);
      if (scenario === "ambiguous case")
        directory.setListing((cwd) => [
          { sessionId: nativeId.toUpperCase(), cwd },
          { sessionId: nativeId, cwd },
        ]);
      if (scenario === "replaced during lookup") {
        const list = AntigravitySessions.prototype.list;
        vi.spyOn(AntigravitySessions.prototype, "list").mockImplementationOnce(async function (
          ...args
        ) {
          const response = await list.apply(this, args);
          await replace();
          return response;
        });
      }
      const result = await settings();
      if (scenario === "ambiguous case" || scenario === "replaced during lookup") {
        expect(result).toMatchObject({ available: false });
        expect(f.wire).toEqual(queryFrames);
        return;
      }
      expect(result).toMatchObject({ available: true });
      expect(f.wire).toEqual([...queryFrames, ...attachFrames.slice(0, 3)]);
      expect(
        f.peer(id).frames.find(({ method }) => method === "session/resume")?.params,
      ).toMatchObject({ sessionId: id, cwd: join(f.root, "workspace") });
    },
  );

  it.each(["late target", "candidate limit", "entry limit", "absent target"] as const)(
    "distinguishes physical candidates, directory noise and exhausted scans: %s",
    async (scenario) => {
      const { f, settings, root, nativeId, file } = await settingsSourceFixture(false);
      vi.spyOn(f.store.sessions, "nativeRefHint").mockReturnValue(undefined);
      if (scenario === "absent target") await rm(file);
      const open = (await vi.importActual<typeof import("node:fs")>("node:fs")).opendirSync;
      let returned = 0;
      const limit = scenario === "entry limit" ? 40_001 : 10_001;
      const mock = vi.mocked(opendirSync).mockImplementation((...args) => {
        const dir = open(...args);
        if (args[0] === root) {
          const read = dir.readSync.bind(dir);
          vi.spyOn(dir, "readSync").mockImplementation(() => {
            if (returned === limit) return read();
            const stem = `10000000-0000-0000-0000-${(++returned).toString(16).padStart(12, "0")}`;
            const name = scenario === "candidate limit" ? `${stem}.db` : `${stem}.db-wal`;
            return { name, isFile: () => true } as ReturnType<typeof dir.readSync>;
          });
        }
        return dir;
      });
      try {
        const result = await settings();
        if (scenario === "candidate limit" || scenario === "entry limit") {
          expect(returned).toBe(scenario === "candidate limit" ? 10_001 : 40_001);
          expect.soft(result).toMatchObject({ available: false, reason: "antigravity-acp-list" });
          expect(f.wire).toEqual([]);
          expect(f.peers).toHaveLength(0);
        } else if (scenario === "late target") {
          expect(returned).toBe(limit);
          expect(result).toMatchObject({ available: true });
          expect(f.wire).toEqual([...queryFrames, ...attachFrames.slice(0, 3)]);
          expect(f.peer(nativeId).frames.some(({ method }) => method === "session/resume")).toBe(
            true,
          );
        } else {
          expect(returned).toBe(limit);
          expect(result).toMatchObject({ available: false, reason: "session-unavailable" });
          expect(f.wire).toEqual(queryFrames);
        }
      } finally {
        mock.mockImplementation(open);
      }
    },
  );

  it.each([
    "empty",
    "partial with target",
    "neighbor",
    "error",
    "App",
    "IDE",
    "metadata",
    "metadata without resume",
  ] as const)(
    "refuses unbound reattachment before target startup with %s directory evidence",
    async (scenario) => {
      const { f, settings, directory, nativeId, firstSource, replace, sibling } =
        await settingsSourceFixture();
      const replacement = await replace();
      expect(replacement.cliDatabaseIdentity).not.toBe(firstSource.cliDatabaseIdentity);
      if (scenario === "App" || scenario === "IDE")
        await sibling(scenario === "App" ? "app" : "ide");
      if (scenario.startsWith("metadata"))
        directory.setCapabilities(
          { loadSession: false, resume: true },
          { loadSession: false, resume: scenario === "metadata" },
        );
      const listed = vi.spyOn(AntigravitySessions.prototype, "list");
      directory.setListing((cwd) => {
        if (scenario === "error") return { error: { code: -32603, message: "Fixture error" } };
        if (scenario === "partial with target") return [{ sessionId: nativeId, cwd }, { cwd }];
        if (scenario === "neighbor") return [{ sessionId: randomUUID(), cwd }];
        if (scenario.startsWith("metadata")) return [{ sessionId: nativeId, cwd }];
        return [];
      });

      const starts = f.peers.length;
      const result = await settings();
      if (scenario === "partial with target")
        await expect(listed.mock.results[0]?.value).resolves.toMatchObject({
          incomplete: true,
          sessions: [{ native_ref: nativeId, availability: "readable" }],
          issues: [{ scope: "workspace" }],
        });
      if (scenario.startsWith("metadata"))
        await expect(listed.mock.results[0]?.value).resolves.toMatchObject({
          incomplete: false,
          sessions: [{ native_ref: nativeId, availability: "metadata-only" }],
        });
      expect.soft(result.available).toBe(false);
      if (scenario === "App" || scenario === "IDE") {
        expect(result.reason).toBe("session-read-only");
        expect(f.wire).toEqual([]);
        expect(f.peers).toHaveLength(starts);
      } else {
        expect.soft(f.wire).toEqual(queryFrames);
        expect(f.peers).toHaveLength(starts + 1);
      }
    },
  );

  it.each(["healthy", "swapped", "swapped without hint", "App appeared"] as const)(
    "holds startup until the original unbound directory proof is delivered: %s",
    async (scenario) => {
      const { f, settings, directory, nativeId, first, firstSource, replace, sibling } =
        await settingsSourceFixture();
      const replacement = await replace();
      expect(replacement.cliDatabaseIdentity).not.toBe(firstSource.cliDatabaseIdentity);
      if (scenario.endsWith("without hint"))
        vi.spyOn(f.store.sessions, "nativeRefHint").mockReturnValue(undefined);
      const probeStarted = Promise.withResolvers<void>();
      const writable = Promise.withResolvers<null>();
      f.outsideWriter.mockImplementationOnce(() => {
        probeStarted.resolve();
        return writable.promise;
      });
      const listed = Promise.withResolvers<void>();
      const deliver = Promise.withResolvers<void>();
      const list = AntigravitySessions.prototype.list;
      vi.spyOn(AntigravitySessions.prototype, "list").mockImplementationOnce(async function (
        ...args
      ) {
        const response = await list.apply(this, args);
        expect(response).toMatchObject({ incomplete: false, sessions: [{ native_ref: nativeId }] });
        listed.resolve();
        await deliver.promise;
        return response;
      });
      const starts = f.peers.length;
      const pending = settings();
      try {
        await probeStarted.promise;
        expect(f.wire).toEqual([]);
        expect(f.peers).toHaveLength(starts);
        writable.resolve(null);
        await listed.promise;
        expect(f.wire).toEqual(queryFrames);
        expect(f.peers).toHaveLength(starts + 1);
        if (scenario.startsWith("swapped")) {
          const latest = await replace();
          expect(latest.cliDatabaseIdentity).not.toBe(replacement.cliDatabaseIdentity);
          directory.setListing(() => []);
        } else if (scenario === "App appeared") await sibling("app");
      } finally {
        writable.resolve(null);
        deliver.resolve();
      }
      const result = await pending;
      if (scenario === "healthy") {
        expect(result.available).toBe(true);
        expect(result.settingsScope).not.toBe(first!.settingsScope);
        expect(f.wire).toEqual([...queryFrames, ...attachFrames]);
        expect(f.peers).toHaveLength(starts + 2);
      } else {
        expect.soft(result.available).toBe(false);
        expect.soft(f.wire).toEqual(queryFrames);
        expect(f.peers).toHaveLength(starts + 1);
      }
    },
  );

  it.each(["same file", "replaced while listing"] as const)(
    "verifies the cold physical store without a resident or catalog hint: %s",
    async (scenario) => {
      const { f, settings, nativeId, replace } = await settingsSourceFixture(false);
      vi.spyOn(f.store.sessions, "nativeRefHint").mockReturnValue(undefined);
      const list = AntigravitySessions.prototype.list;
      vi.spyOn(AntigravitySessions.prototype, "list").mockImplementationOnce(async function (
        ...args
      ) {
        const response = await list.apply(this, args);
        expect(response.sessions).toMatchObject([
          { native_ref: nativeId, availability: "readable" },
        ]);
        if (scenario === "replaced while listing") await replace();
        return response;
      });
      const result = await settings();
      if (scenario === "same file") {
        expect(result.available).toBe(true);
        expect(f.wire).toEqual([...queryFrames, ...attachFrames.slice(0, 3)]);
      } else {
        expect(result).toMatchObject({ available: false, reason: "session-open-elsewhere" });
        expect(f.wire).toEqual(queryFrames);
      }
    },
  );

  it("checks the proven source again after preparing the target executable", async () => {
    const { f, settings, replace } = await settingsSourceFixture();
    await replace();
    const preparing = Promise.withResolvers<void>();
    const launch =
      Promise.withResolvers<Awaited<ReturnType<typeof prepareAntigravityControlLaunch>>>();
    const prepare = vi.mocked(prepareAntigravityControlLaunch);
    prepare.mockImplementationOnce(() => {
      preparing.resolve();
      return launch.promise;
    });
    const pending = settings();
    try {
      await Promise.race([
        preparing.promise,
        pending.then(() => {
          throw new Error("fixture never reached target launch preparation");
        }),
      ]);
      expect(f.wire).toEqual(queryFrames);
      await replace();
    } finally {
      launch.resolve({} as Awaited<ReturnType<typeof prepareAntigravityControlLaunch>>);
    }
    expect(await pending).toMatchObject({ available: false, reason: "session-open-elsewhere" });
    expect(f.wire).toEqual(queryFrames);
  });

  it("rechecks the physical source before each restored setting on an unbound target", async () => {
    const { f, settings, nativeId, replace } = await settingsSourceFixture();
    await replace();
    // Use real file identities for the directory and replace the file synchronously between frames.
    const file = join(f.root, ".gemini", "antigravity-cli", "conversations", nativeId + ".db");
    f.setConfigureBehavior((id) => {
      if (id !== "model") return;
      return () => {
        renameSync(file, file + ".old");
        copyFileSync(file + ".old", file);
      };
    });
    const result = await settings();
    expect(result).toMatchObject({ available: false, reason: "session-open-elsewhere" });
    expect(f.wire).toEqual([...queryFrames, ...attachFrames.slice(0, 4)]);
  });

  it.each(
    (["resume", "load"] as const).flatMap((method) =>
      (
        [
          "handshake",
          "attachment",
          "model",
          "mode",
          "first attachment",
          "publication",
          "same-file append",
        ] as const
      ).flatMap((stage) =>
        (stage === "same-file append" ? [false] : [true, false]).map((conflict) => ({
          method,
          stage,
          conflict,
        })),
      ),
    ),
  )(
    "rechecks a held $method reply at $stage (same ID: $conflict)",
    async ({ method, stage, conflict }) => {
      const cold = stage === "first attachment";
      const { f, run, settings, directory, replace, root, file } = await settingsSourceFixture(
        !cold,
        lowercaseId,
      );
      if (!cold) await replace();
      directory.setCapabilities(
        { loadSession: true, resume: true },
        { loadSession: true, resume: method === "resume" },
      );
      f.setNativeConfig({ model: "replacement-default", mode: "plan" });
      const { addConflict, fixturePath } = await sameIdConflict(root, file, mixedId);
      const source = new AntigravityLocalStore(f.environment);
      const previous = source.trajectoryVersion(lowercaseId);
      const priorSnapshots = run.snapshots(f.workerId).length;
      const settingsPath = join(f.root, "antigravity-session-settings.json");
      const readSettingsFile = () =>
        readFile(settingsPath, "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return null;
        });
      const previousSettings = await readSettingsFile();
      const save = vi.spyOn(AntigravitySessionSettings.prototype, "save");
      const attachMethod = `session/${method}`;
      const held =
        stage === "publication"
          ? (() => {
              const ready = Promise.withResolvers<() => void>();
              const proceed = Promise.withResolvers<void>();
              f.afterNextAttachment(() => {
                ready.resolve(proceed.resolve);
                return proceed.promise;
              });
              return ready.promise;
            })()
          : f.holdTargetReply((frame) => {
              if (stage === "handshake") return frame.method === "initialize";
              if (stage === "attachment" || cold || stage === "same-file append")
                return frame.method === attachMethod;
              return (
                frame.method === "session/set_config_option" && frame.params?.configId === stage
              );
            });
      const pending = settings();
      const sendReply = await Promise.race([
        held,
        pending.then(() => {
          throw new Error(`Fixture never reached ${stage}`);
        }),
      ]);
      const startFrames = [...queryFrames, "start:target", "target:initialize"];
      const afterAttach = [...startFrames, `target:${attachMethod}`];
      const configurationFrame = "target:session/set_config_option";
      const expectedSettings = ["model", "mode"];
      const writtenSettings = () =>
        f.peers
          .at(-1)!
          .frames.filter(({ method }) => method === "session/set_config_option")
          .map(({ params }) => params?.configId);
      const acknowledgedSettings =
        stage === "model" ? 1 : stage === "mode" || stage === "publication" ? 2 : 0;
      const beforeReply =
        stage === "handshake"
          ? startFrames
          : [
              ...afterAttach,
              ...expectedSettings.slice(0, acknowledgedSettings).map(() => configurationFrame),
            ];
      try {
        expect(f.wire).toEqual(beforeReply);
        expect.soft(run.snapshots(f.workerId)).toHaveLength(priorSnapshots);
        if (conflict) addConflict();
        else if (stage === "same-file append") {
          const db = new DatabaseSync(file);
          try {
            db.exec("INSERT INTO fixture VALUES (1)");
          } finally {
            db.close();
          }
        } else writeFileSync(join(root, `${randomUUID()}.db`), "unrelated fixture");
        const current = source.trajectoryVersion(lowercaseId);
        if (stage === "same-file append") {
          expect(current.cliDatabaseIdentity).toBe(previous.cliDatabaseIdentity);
          expect(current.cli).not.toBe(previous.cli);
        } else expect(current).toEqual(previous);
      } finally {
        sendReply();
      }
      const result = await pending;
      if (conflict) {
        expect.soft(f.wire).toEqual(beforeReply);
        expect.soft(writtenSettings()).toEqual(expectedSettings.slice(0, acknowledgedSettings));
        expect.soft(result).toMatchObject({ available: false, reason: "session-unavailable" });
        expect.soft(run.snapshots(f.workerId)).toHaveLength(priorSnapshots);
        expect.soft(save).not.toHaveBeenCalled();
        expect.soft(await readSettingsFile()).toEqual(previousSettings);
        expect(await run.web.workerSettingsObservation(f.workerId, "antigravity")).toMatchObject({
          available: false,
        });
        expect(f.wire).toEqual(beforeReply);
        expect(f.peers.at(-1)?.client.transportOpen).toBe(false);
        if (stage === "mode") {
          await rm(fixturePath);
          f.wire.length = 0;
          expect(await settings()).toMatchObject({ available: true });
          expect(f.wire).toEqual([...afterAttach, configurationFrame, configurationFrame]);
        }
      } else {
        expect(result).toMatchObject({ available: true });
        expect(writtenSettings()).toEqual(cold ? [] : expectedSettings);
        expect(save).toHaveBeenCalledOnce();
        expect(run.snapshots(f.workerId).slice(priorSnapshots)).toHaveLength(1);
        expect(f.wire).toEqual(
          cold ? afterAttach : [...afterAttach, configurationFrame, configurationFrame],
        );
        const finalFrames = [...f.wire];
        expect(await settings()).toEqual(result);
        expect(f.wire).toEqual(finalFrames);
      }
    },
  );

  it.each(["warm", "cold with target", "cold with empty directory", "cold without hint"] as const)(
    "observes worker settings without starting ACP: %s",
    async (scenario) => {
      const { f, run, nativeId, directory, replace } = await settingsSourceFixture();
      let runtime = run;
      if (scenario.startsWith("cold")) {
        await run.close();
        await replace();
        runtime = f.makeRuntime("cold-settings-observation");
      }
      if (scenario.endsWith("without hint"))
        vi.spyOn(f.store.sessions, "nativeRefHint").mockReturnValue(undefined);
      directory.setListing((cwd) =>
        scenario.endsWith("empty directory") ? [] : [{ sessionId: nativeId, cwd }],
      );
      const starts = f.peers.length;
      const result = await runtime.web.workerSettingsObservation(f.workerId, "antigravity");
      if (scenario === "warm") expect(result).toMatchObject({ current: { model: "native-model" } });
      else expect(result).toMatchObject({ available: false });
      expect(f.wire).toEqual([]);
      expect(f.peers).toHaveLength(starts);
    },
  );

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
    expect(list).toHaveBeenCalledOnce();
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
    // Active control uses the already matched attachment, avoiding a second lookup.
    expect(list).toHaveBeenCalledOnce();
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
    registerAssignableWorker(f);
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
    "a different unresolved command appears after the first setter",
    "the current command identity changes after the first setter",
  ] as const)("rechecks every setter after %s", async (scenario) => {
    const f = await fixture();
    const resetsEffort = scenario.startsWith("model resets effort");
    const effortChangesAfterConfirmation = scenario.startsWith("native effort ");
    const includesEffort = resetsEffort || effortChangesAfterConfirmation;
    const changeInLastSetter = scenario === "native conversation change during the last setter";
    const otherCommand =
      scenario === "a different unresolved command appears after the first setter";
    const changedClaim = scenario === "the current command identity changes after the first setter";
    const requestId = randomUUID();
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
      if (otherCommand) {
        const other = randomUUID();
        claimManagedCommand(f.root, other, f.workerId, other, deviceId, { operation: "settings" });
        dispatchManagedCommand(f.root, other);
      }
      if (changedClaim) {
        const ledger = openManagedLedger(f.root)!;
        try {
          expect(
            ledger
              .prepare("UPDATE managed_commands SET device_id=? WHERE request_id=?")
              .run("different-device", requestId).changes,
          ).toBe(1);
        } finally {
          ledger.close();
        }
      }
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
            : otherCommand || changedClaim
              ? "control-outcome-unconfirmed"
              : revoked
                ? "permission_denied"
                : "stale-or-disabled-control",
      });
      if (changedClaim) {
        const ledger = openManagedLedger(f.root)!;
        try {
          expect(
            ledger
              .prepare("SELECT phase, result FROM managed_commands WHERE request_id=?")
              .get(requestId),
          ).toEqual({ phase: "dispatched", result: null });
        } finally {
          ledger.close();
        }
      } else expect(receipt(f.root, requestId)).toMatchObject({ status: "unknown", ack: result });
    }
    const refusedAtWrite =
      revoked || scenario === "native trajectory change" || otherCommand || changedClaim;
    expect(checkGrant).toHaveBeenCalledTimes(writes.length + Number(refusedAtWrite));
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
    if (change === "Worker assignment") registerAssignableWorker(f);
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
      f.updateCliVersion("target-replaced", "1:2");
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
      registerAssignableWorker(f);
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
      const updated = run.waitLive(f.workerId, (live) => live.revision === advanced);
      f.afterNextAttachment(() => {
        const attached = f.peer("test-worker");
        for (let index = 0; index < 4; index++)
          attached.update({ sessionUpdate: "available_commands_update", availableCommands: [] });
      });
      const result = await run.invoke("worker_send", { ...worker, text: "Run after loading" });
      expect(result).toMatchObject({ accepted: true, controlOutcome: "accepted" });
      await updated;
      expect(receipt(f.root, result.requestId)).toMatchObject({
        status: "unknown",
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
        f.afterNextAttachment(() => {
          f.peer("test-worker").update({
            sessionUpdate: "available_commands_update",
            availableCommands: [],
          });
          waiting.resolve();
          return release.promise;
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
      expect(receipt(f.root, request.requestId)).toMatchObject({ status: "unknown" });
      lane.finish(lane.prompts()[0]!.id);
    },
  );

  it("does not adopt another control's revision after opening a Worker attachment", async () => {
    const f = await fixture(true);
    registerAssignableWorker(f);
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
    registerAssignableWorker(f);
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
    registerAssignableWorker(f);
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
      candidates: [
        { eligibility: { availability: { available: false, reason: "session-open-elsewhere" } } },
      ],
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

  it("answers one delegated approval only once at the native write", async () => {
    const f = await fixture(true);
    registerAssignableWorker(f);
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
  });

  it("withholds the native approval reply after delegation is revoked", async () => {
    const f = await fixture(true);
    registerAssignableWorker(f);
    const run = f.makeRuntime("approval");
    await run.assign();
    await run.orchestration.update({
      sessionId: f.leadId,
      deviceId,
      scope: { approvals: ["command"] },
    });
    const sent = await run.invoke("worker_send", { ...worker, text: "Read fixture cwd" });
    expect(sent).toMatchObject({ accepted: true });
    const lane = f.peer("test-worker");
    lane.permit(912);
    await run.waitLive(
      f.workerId,
      (view) =>
        Array.isArray(view.approvals) &&
        view.approvals.some((approval) => approval.requestId === "912"),
    );
    const leads = new LeadRegistry(f.root, "approval");
    let revoked = false;
    f.observeWrite(({ phase, method }) => {
      if (phase !== "permit-consumed" || method !== "unknown") return;
      leads.update(f.leadId, (lead) => {
        lead.scope.approvals = [];
        revoked = true;
      });
    });
    const refusal = await run.invoke("worker_approve", {
      ...worker,
      approval: "912",
      decision: "accept",
    });
    expect(revoked).toBe(true);
    expect(leads.get(f.leadId)?.scope.approvals).toEqual([]);
    expect(
      { replies: lane.replies(912), outcome: refusal.controlOutcome, reason: refusal.reason },
      "withhold-native-approval-reply",
    ).toEqual({ replies: [], outcome: "not-dispatched", reason: "approval-not-delegated" });
    expect((await run.orchestration.leadEndpoint(f.leadId))?.toolNames).not.toContain(
      "worker_approve",
    );
  });

  it("cancels only its original turn, then dispatches queued Worker inputs and delivers reports in order", async () => {
    const f = await fixture(true);
    registerAssignableWorker(f);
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
    registerAssignableWorker(f);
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
    registerAssignableWorker(f);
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
      registerAssignableWorker(f);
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

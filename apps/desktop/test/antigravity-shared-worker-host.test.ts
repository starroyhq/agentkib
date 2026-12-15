// @vitest-environment node
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  renameSync,
  rmSync,
  existsSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { expect, it, vi, onTestFinished } from "vitest";
import { parseAcpJson, stringifyAcpJson } from "../../../packages/backend/src/acp-json";
import { traceAntigravityFrame } from "../../../packages/backend/src/agents/antigravity/admission-trace";
import { projectAgentRoleAdapters } from "../../../packages/backend/src/agents/project-agent-role-adapters";
import { AntigravityAcp } from "../../../packages/backend/src/agents/antigravity/antigravity-acp";
import { AntigravityHistory } from "../../../packages/backend/src/agents/antigravity/antigravity-history";
import { AntigravitySharedProcess } from "../../../packages/backend/src/agents/antigravity/shared-process";
import * as processHost from "../../../packages/backend/src/agents/antigravity/shared-process-host";
import { AntigravitySharedBindings } from "../../../packages/backend/src/agents/antigravity/shared-binding";
import {
  activateSharedSlotLease,
  beginSharedSlotLease,
  readSharedSlotLease,
  retireSharedSlotLease,
} from "../../../packages/backend/src/sessions/shared-slot-leases";
import * as processIdentity from "../../../packages/backend/src/mac-owned-process-tree";
import { Commands } from "../../../packages/backend/src/commands";
import {
  controlRequestFingerprint,
  currentWorkerSendRequestId,
  withWorkerSendTrace,
} from "../../../packages/backend/src/control-delivery-trace";
import { startLocalRuntimeDiagnostics } from "../../../packages/backend/src/local-runtime-activity";
import {
  localRuntimeTracePaths,
  parseLocalRuntimeTraceRow,
  type AntigravityAdmissionTrace,
} from "../../../packages/backend/src/local-runtime-trace";
import { openManagedLedger } from "../../../packages/backend/src/managed-ledger";
import { OrchestrationService } from "../../../packages/backend/src/orchestration-service";
import { readControlReceipt } from "../../../packages/backend/src/control-receipt";
import {
  ActiveTurnHistoryBusy,
  streamHistoryForLive,
} from "../../../packages/backend/src/session-stream-reconciliation";
import {
  SessionSnapshotHistory,
  snapshotHistoryFromPage,
} from "../../../packages/backend/src/session-snapshot-history";
import { SessionStreamHub } from "../../../packages/backend/src/session-stream";
import { SessionReaders } from "../../../packages/backend/src/session-readers";
import { ProviderPolicy } from "../../../packages/backend/src/sessions/provider-policy";
import {
  managedBindingHostId,
  readManagedBinding,
  retireManagedBinding,
} from "../../../packages/backend/src/sessions/managed-bindings";
import {
  AntigravityWriter,
  antigravityWriterPresent,
} from "../../../packages/backend/src/agents/antigravity/antigravity-writer";
import { BackendStore } from "../../../packages/backend/src/store";
import { WebReadRequests } from "../../../packages/backend/src/web-read";
import { projectSettings } from "../electron/main/web/session-projection";
import { readRuntimeDiagnostics } from "../electron/main/runtime-diagnostics-report";

type Frame = { id: bigint; method: string; params: { cwd: string; sessionId: string } };
const workspaceId = "work";
const deviceId = "desktop-local";

function fixture(
  invalidWorkspace = false,
  resetOnResume = false,
  efforts?: Record<string, string[]>,
  realWriter = false,
) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "ak-agy-worker-host-")));
  const home = path.join(root, "home");
  const workspace = path.join(root, "work");
  const data = path.join(root, "data");
  for (const dir of [path.join(home, ".gemini"), workspace, data])
    mkdirSync(dir, { recursive: true });
  const env = { HOME: home, USERPROFILE: home, AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1" };
  const commands = new Commands();
  const store = new BackendStore(path.join(data, "catalog.sqlite"));
  store.sql.run(
    "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
    workspaceId,
    workspace,
    "Synthetic",
    "healthy",
    "2026-12-12T00:00:00Z",
  );
  const policy = new ProviderPolicy(data, env);
  const readers = new SessionReaders(
    store.sessions,
    commands,
    env,
    { profiles: () => [] },
    undefined,
    undefined,
    policy,
  );
  if (!realWriter) vi.spyOn(readers.antigravityWriter, "sharedRefusal").mockResolvedValue(null);
  vi.spyOn(AntigravityHistory.prototype, "controlExecutable").mockReturnValue(
    realpathSync(process.execPath),
  );
  vi.spyOn(AntigravitySharedBindings.prototype, "supportsCreate", "get").mockReturnValue(true);
  const hostId = managedBindingHostId(store.sessions.identitySalt());
  const binding = (sessionId: string) =>
    readManagedBinding(data, { hostId, sessionId, provider: "antigravity" });
  const writes: Frame[] = [];
  const commitsAtPrompt: string[] = [];
  const confirmed = new Set<string>();
  const promptReplies = new Map<string, Frame>();
  const publish = vi.fn();
  let owner: AntigravitySharedProcess | undefined;
  let closeOwner: (() => boolean) | undefined;
  let disconnect: (() => void) | undefined;
  let nextNativeId: string | undefined;
  let respond!: (value: unknown) => void;
  let launches = 0;
  let slotDir = "";
  let duringResume: ((id: string) => void) | undefined;
  let holdLoad: ((release: () => void) => void) | undefined;
  const choices = [
    {
      id: "model",
      name: "Model",
      type: "select",
      currentValue: "synthetic",
      options: [
        { value: "synthetic", name: "Synthetic" },
        { value: "second", name: "Second" },
      ],
    },
    {
      id: "thought_level",
      name: "Reasoning",
      type: "select",
      currentValue: "low",
      options: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
      ],
    },
    {
      id: "mode",
      name: "Mode",
      type: "select",
      currentValue: "default",
      options: [
        { value: "default", name: "Default" },
        { value: "request-review", name: "Review" },
      ],
    },
  ];
  if (efforts) {
    choices[0].options = Object.keys(efforts).map((value) => ({ value, name: value }));
    choices[2].options.push({ value: "auto", name: "Auto" });
  }
  vi.spyOn(processHost, "antigravitySharedProcess").mockImplementation(
    (options) =>
      (owner ??= new AntigravitySharedProcess(options, {
        lock: () => ({ unlock: () => {}, ownershipExisted: false }),
        scanOwnership: () => {},
        inspect: () => ({
          kind: "live",
          pid: 100,
          pgid: 100,
          executable: options.executable,
          startTime: "1797000000:000001",
        }),
        terminate: async () => true,
        now: () => 1_797_000_000_000,
        wait: async () => {},
        async spawn(_options, slot, onExit) {
          launches++;
          closeOwner = onExit;
          slotDir = slot;
          mkdirSync(path.join(slot, "conversations"), { recursive: true });
          const summary = new DatabaseSync(path.join(slot, "conversation_summaries.db"));
          summary.exec(
            "CREATE TABLE IF NOT EXISTS conversation_summaries(conversation_id TEXT PRIMARY KEY, workspace_uris TEXT)",
          );
          const selections = new Map<string, Record<string, string>>();
          const optionsFor = (nativeId: string) => {
            const selected = selections.get(nativeId);
            const levels = efforts?.[selected?.model ?? "synthetic"];
            return choices.flatMap((option) => {
              const currentValue = selected?.[option.id] ?? option.currentValue;
              if (option.id !== "thought_level" || !levels) return [{ ...option, currentValue }];
              if (!levels.length) return [];
              return [
                {
                  ...option,
                  currentValue: levels.includes(currentValue) ? currentValue : levels[0],
                  options: levels.map((value) => ({ value, name: value })),
                },
              ];
            });
          };
          const input = new PassThrough();
          respond = (frame: unknown) =>
            input.write(stringifyAcpJson({ jsonrpc: "2.0", ...(frame as object) }) + "\n");
          const sink = new Writable({
            write(chunk, _encoding, done) {
              const frame = parseAcpJson(chunk) as Frame;
              const { id, method, params } = frame;
              writes.push(frame);
              if (!method) return done();
              switch (method) {
                case "initialize":
                  respond({
                    id,
                    result: {
                      protocolVersion: 1n,
                      agentInfo: { name: "Antigravity ACP Server", version: "1.5.27" },
                      agentCapabilities: {
                        loadSession: true,
                        sessionCapabilities: { resume: {}, close: {} },
                      },
                    },
                  });
                  break;
                case "session/new": {
                  const sessionId = nextNativeId ?? randomUUID();
                  nextNativeId = undefined;
                  const trajectory = new DatabaseSync(
                    path.join(slot, "conversations", sessionId + ".db"),
                  );
                  trajectory.exec("CREATE TABLE IF NOT EXISTS proof(id INT)");
                  trajectory.close();
                  summary
                    .prepare("INSERT OR REPLACE INTO conversation_summaries VALUES(?,?)")
                    .run(
                      sessionId,
                      JSON.stringify([pathToFileURL(invalidWorkspace ? home : params.cwd).href]),
                    );
                  respond({ id, result: { sessionId, configOptions: optionsFor(sessionId) } });
                  break;
                }
                case "session/prompt": {
                  const session = store.sessions.id("antigravity", params.sessionId);
                  commitsAtPrompt.push(binding(session).status);
                  expect(store.sessions.get(session)?.workspace_id).toBe(workspaceId);
                  confirmed.delete(params.sessionId);
                  promptReplies.set(params.sessionId, frame);
                  break;
                }
                case "session/load": {
                  respond({
                    method: "session/update",
                    params: {
                      sessionId: params.sessionId,
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "Stored shared reply" },
                      },
                    },
                  });
                  const reply = () =>
                    respond({ id, result: { configOptions: optionsFor(params.sessionId) } });
                  if (holdLoad) holdLoad(reply);
                  else reply();
                  holdLoad = undefined;
                  break;
                }
                case "session/close":
                  respond({ id, result: { configOptions: choices } });
                  break;
                case "session/resume":
                  duringResume?.(params.sessionId);
                  respond({
                    id,
                    result: {
                      configOptions: resetOnResume
                        ? choices.map((option) =>
                            option.id === "mode"
                              ? { ...option, currentValue: "unverified-default" }
                              : option,
                          )
                        : optionsFor(params.sessionId),
                    },
                  });
                  break;
                case "session/set_config_option": {
                  const { configId, value } = params as typeof params & {
                    configId: string;
                    value: string;
                  };
                  const available = optionsFor(params.sessionId).find(
                    (option) => option.id === configId,
                  )?.options;
                  if (
                    efforts &&
                    (!available?.some((choice) => choice.value === value) ||
                      (configId === "model" && value === "removed"))
                  ) {
                    respond({ id, error: { code: -32602n, message: "not offered" } });
                    break;
                  }
                  expect(available).toContainEqual(expect.objectContaining({ value }));
                  selections.set(params.sessionId, {
                    ...selections.get(params.sessionId),
                    [configId]: value,
                  });
                  respond({ id, result: { configOptions: optionsFor(params.sessionId) } });
                  break;
                }
                case "session/cancel":
                  respond({
                    id: promptReplies.get(params.sessionId)?.id,
                    result: { stopReason: "cancelled" },
                  });
                  break;
                default:
                  respond({ id, error: { code: -32601, message: "Unexpected synthetic method" } });
              }
              done();
            },
          });
          const acp = new AntigravityAcp(input, sink, {
            sharedSessions: {},
            timeout: 500,
            traceRequest: traceAntigravityFrame,
          });
          disconnect = () => acp.shutdown();
          vi.spyOn(acp, "childPid", "get").mockReturnValue(100);
          input.once("close", () => summary.close());
          return acp;
        },
      })),
  );
  const web = new WebReadRequests(
    store,
    readers,
    data,
    () => 0n,
    env,
    publish,
    undefined,
    undefined,
    policy,
  );
  onTestFinished(async () => {
    try {
      await web.closeAsync();
      closeOwner?.();
      readers.close();
      commands.close();
      store.close();
      rmSync(root, { recursive: true, force: true });
    } finally {
      vi.restoreAllMocks();
    }
  });
  const create = () =>
    web.sessionProviderCreate("antigravity", {
      requestId: randomUUID(),
      deviceId,
      workspaceId,
      prompt: "Synthetic first turn",
    }) as Promise<{ sessionId: string; accepted: boolean }>;
  const live = (sessionId: string) =>
    web.request({ operation: "live", experimentalEnabled: true, sessionId }) as Promise<{
      status: string;
      revision: number;
      runtimeBootId: string;
      turnId: string | null;
    }>;
  const reply = (sessionId: string, content: string) => {
    respond({
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: content } },
      },
    });
  };
  const done = (sessionId: string) => {
    expect(confirmed.has(sessionId)).toBe(false);
    confirmed.add(sessionId);
    respond({ id: promptReplies.get(sessionId)?.id, result: { stopReason: "end_turn" } });
  };
  const nativeId = (sessionId: string) => store.sessions.nativeRefHint(sessionId)!;
  return {
    create,
    data,
    store,
    duringResume(callback: (id: string) => void) {
      duringResume = callback;
    },
    tool(sessionId: string, toolCallId: string) {
      respond({
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "tool_call", toolCallId, status: "completed" },
        },
      });
    },
    addLocalTrajectory(id: string, surface: "app" | "ide") {
      const dir = path.join(
        home,
        ".gemini",
        surface === "app" ? "antigravity" : "antigravity-ide",
        "conversations",
      );
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, id + ".pb"), "Synthetic local trajectory");
    },
    replaceTrajectory(id: string) {
      const file = path.join(slotDir, "conversations", id + ".db");
      renameSync(file, file + ".previous");
      copyFileSync(file + ".previous", file);
    },
    permission: (sessionId: string, id = 900n) => {
      const toolCall = {
        sessionUpdate: "tool_call",
        toolCallId: "fixture-tool",
        name: "mcp_fixture_lookup",
        kind: "other",
        title: "Fixture lookup",
        status: "pending",
        args: { query: "fixture" },
        rawInput: { query: "fixture" },
      };
      respond({ method: "session/update", params: { sessionId, update: toolCall } });
      respond({
        method: "session/request_permission",
        id,
        params: {
          sessionId,
          toolCall,
          options: [{ optionId: "deny", name: "Deny", kind: "reject_once" }],
        },
      });
    },
    async awaitApproval(sessionId: string, id: bigint) {
      const waiting = Promise.withResolvers<void>();
      publish.mockImplementation((target, _type, _payload, live) => {
        if (target === sessionId && live?.status === "waiting-approval") waiting.resolve();
      });
      this.permission(nativeId(sessionId), id);
      await waiting.promise;
    },
    badPromptReply: (sessionId: string) =>
      respond({
        jsonrpc: "1.0",
        id: promptReplies.get(sessionId)?.id,
        result: { stopReason: "end_turn" },
      }),
    confirmExit: () => closeOwner?.(),
    disconnect: () => disconnect?.(),
    holdNextLoad: () => {
      const started = Promise.withResolvers<() => void>();
      holdLoad = started.resolve;
      return started.promise;
    },
    appendTrajectory(id: string) {
      const db = new DatabaseSync(path.join(slotDir, "conversations", id + ".db"));
      try {
        db.exec("INSERT INTO proof VALUES(1)");
      } finally {
        db.close();
      }
    },
    removeTrajectory: (id: string) => rmSync(path.join(slotDir, "conversations", id + ".db")),
    settings: (sessionId: string) =>
      web.sessionProviderSettingsState({ operation: "settings-state", sessionId }),
    async finishTurn(sessionId: string) {
      const idle = Promise.withResolvers<void>();
      publish.mockImplementation((id, type, _payload, live) => {
        if (id === sessionId && type === "snapshot" && live.status === "idle") idle.resolve();
      });
      done(nativeId(sessionId));
      await idle.promise;
    },
    isRecoverableWriter: (identity: { pid: number; pgid: number; startTime: string }) => {
      const executable = realpathSync(process.execPath);
      vi.spyOn(processIdentity, "macProcessExecutableIdentity").mockReturnValue({
        ...identity,
        executable,
      });
      return new AntigravitySharedBindings({
        dataDir: data,
        environment: env,
        store,
        sessions: readers,
      }).recoverableProcess(identity.pid, executable);
    },
    leaveStaleIntent: (
      slotId: string,
      process?: { pid: number; pgid: number; startTime: string },
    ) => {
      const request = {
        authBase: path.join(home, ".gemini"),
        slotId,
        hostInstanceId: "interrupted-host",
        bindingHostId: hostId,
      };
      const reservation = beginSharedSlotLease(data, request);
      if (reservation.status !== "reserved") throw new Error("fixture lease not reserved");
      if (process) {
        expect(activateSharedSlotLease(data, reservation.lease, process)).toBe(true);
        expect(retireSharedSlotLease(data, { ...reservation.lease, state: "active" })).toBe(true);
      }
      return () => readSharedSlotLease(data, request.authBase);
    },
    reuseNextNativeId: (id: string) => {
      nextNativeId = id;
    },
    receipt: (requestId: string) => readControlReceipt(data, { requestId, deviceId }),
    done,
    live,
    reply,
    web,
    nativeId,
    binding,
    readers,
    writes,
    publish,
    commitsAtPrompt,
    launches: () => launches,
    hasTrajectory: (id: string) => existsSync(path.join(slotDir, "conversations", id + ".db")),
  };
}

it("reports a busy first turn on expiry and replay without resending when capacity returns", async () => {
  const f = fixture();
  const a = await f.create();
  const b = await f.create();
  const third = randomUUID();
  f.reuseNextNativeId(third);
  const request = { requestId: randomUUID(), deviceId, workspaceId, prompt: "Third turn" };
  const create = () => f.web.sessionProviderCreate("antigravity", request);
  const refusal = {
    requestId: request.requestId,
    accepted: false,
    completed: false,
    controlOutcome: "not-dispatched",
    reason: "session-busy",
  };
  expect(await create()).toMatchObject(refusal);
  expect(f.receipt(request.requestId)).toMatchObject({
    operation: "create",
    status: "not-dispatched",
    ack: refusal,
  });
  expect(f.writes.filter(({ method }) => method === "session/close")).toMatchObject([
    { params: { sessionId: third } },
  ]);
  await f.finishTurn(a.sessionId);
  await f.finishTurn(b.sessionId);
  expect(await create()).toMatchObject(refusal);
  expect(f.writes.filter(({ method }) => method === "session/new")).toHaveLength(3);
  expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(2);
});

it("admits a busy first turn when the running peer finishes beside a pending approval", async () => {
  const f = fixture();
  const a = await f.create();
  const b = await f.create();
  await f.awaitApproval(a.sessionId, 901n);
  const queued = Promise.withResolvers<void>();
  const prompt = AntigravityAcp.prototype.prompt;
  vi.spyOn(AntigravityAcp.prototype, "prompt").mockImplementationOnce(function (
    this: AntigravityAcp,
    ...args
  ) {
    const pending = prompt.apply(this, args);
    queued.resolve();
    return pending;
  });
  const third = f.create();
  expect(await Promise.race([queued.promise, third])).toBeUndefined();
  expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(2);
  await f.finishTurn(b.sessionId);
  const c = await third;
  expect(c.accepted).toBe(true);
  expect(
    f.writes
      .filter(({ method }) => method === "session/prompt")
      .map(({ params }) => params.sessionId),
  ).toEqual([a, b, c].map(({ sessionId }) => f.nativeId(sessionId)));
  expect((await f.live(a.sessionId)).status).toBe("waiting-approval");
});

it("refuses a busy first turn before session/new only when every slot awaits approval", async () => {
  const f = fixture();
  const a = await f.create();
  await f.awaitApproval(a.sessionId, 901n);
  const b = await f.create();
  expect(b.accepted).toBe(true);
  await f.awaitApproval(b.sessionId, 902n);
  expect(await f.create()).toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "session-busy",
  });
  expect(f.writes.filter(({ method }) => method === "session/new")).toHaveLength(2);
  expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(2);
  expect(f.writes.some(({ method }) => method === "session/close")).toBe(false);
  expect((await f.live(a.sessionId)).status).toBe("waiting-approval");
  expect((await f.live(b.sessionId)).status).toBe("waiting-approval");
  await f.finishTurn(b.sessionId);
  expect((await f.create()).accepted).toBe(true);
});

it("registers both Workers before their first prompt and closes or restarts only the selected session", async () => {
  const f = fixture();
  const a = await f.create();
  const b = await f.create();
  expect(
    [a, b],
    JSON.stringify({ a, b, methods: f.writes.map(({ method }) => method) }),
  ).toMatchObject([{ accepted: true }, { accepted: true }]);
  const aId = f.nativeId(a.sessionId);
  const bId = f.nativeId(b.sessionId);
  expect(f.commitsAtPrompt).toEqual(["active", "active"]);
  f.reply(aId, "A synthetic progress");
  f.done(bId);
  await vi.waitFor(async () => expect(await f.live(b.sessionId)).toMatchObject({ status: "idle" }));
  expect(await f.live(a.sessionId)).toMatchObject({ status: "running" });
  expect(
    f.publish.mock.calls.some(([id, type]) => id === a.sessionId && type === "text-delta"),
  ).toBe(true);
  const { runtimeBootId, revision, turnId } = await f.live(b.sessionId);
  const authorize = vi.fn();
  expect(
    await f.web.sessionProviders.restartWorker(
      "antigravity",
      {
        sessionId: b.sessionId,
        workspaceId,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId,
        expectedRevision: revision,
        turnId,
        experimentalEnabled: true,
      },
      authorize,
    ),
  ).toMatchObject({ controlOutcome: "accepted" });
  expect(authorize).toHaveBeenCalled();
  expect(await f.live(a.sessionId)).toMatchObject({ status: "running" });
  const ready = await f.live(b.sessionId);
  const beforeDispatch = vi.fn();
  expect(
    await f.web.managedControl(
      {
        operation: "send",
        sessionId: b.sessionId,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId,
        expectedRevision: ready.revision,
        experimentalEnabled: true,
        text: "Synthetic Worker dispatch",
      },
      false,
      { delegated: true, beforeWorkerDispatch: beforeDispatch },
    ),
  ).toMatchObject({ accepted: true });
  expect(beforeDispatch).toHaveBeenCalledTimes(1);
  const running = await f.live(b.sessionId);
  expect(
    await f.web.managedControl(
      {
        operation: "stop",
        sessionId: b.sessionId,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId,
        expectedRevision: running.revision,
        experimentalEnabled: true,
        turnId: running.turnId,
      },
      false,
      { delegated: true },
    ),
  ).toMatchObject({ accepted: true });
  await vi.waitFor(async () => expect(await f.live(b.sessionId)).toMatchObject({ status: "idle" }));
  const now = await f.live(b.sessionId);
  expect(
    await f.web.antigravitySessionProvider().managedDelete!({
      operation: "delete",
      sessionId: b.sessionId,
      requestId: randomUUID(),
      deviceId,
      runtimeBootId,
      expectedRevision: now.revision,
      experimentalEnabled: true,
    }),
  ).toMatchObject({ accepted: true });
  expect(f.binding(b.sessionId).status).toBe("retired");
  expect(f.hasTrajectory(bId)).toBe(true);
  expect(await f.live(a.sessionId)).toMatchObject({ status: "running" });
  f.done(aId);
  await vi.waitFor(async () => expect(await f.live(a.sessionId)).toMatchObject({ status: "idle" }));
  expect(f.launches()).toBe(1);
  expect(f.writes.filter(({ method }) => method === "session/list")).toHaveLength(0);
  expect(
    f.writes
      .filter(({ method }) => method === "session/close")
      .map(({ params }) => params.sessionId),
  ).toEqual([bId, bId]);
  expect(
    f.writes
      .filter(({ method }) => method === "session/resume")
      .map(({ params }) => params.sessionId),
  ).toEqual([bId]);
});

it("lets the writer gate pass a positively identified retired worker to the startup fence", () => {
  const f = fixture();
  const evidence = { pid: 7001, pgid: 7001, startTime: "old-start" };
  const readLease = f.leaveStaleIntent("prior-slot", evidence);
  expect(readLease()).toMatchObject({ state: "retired", process: evidence });
  expect(f.isRecoverableWriter(evidence)).toBe(true);
  expect(f.isRecoverableWriter({ ...evidence, startTime: "reused" })).toBe(false);
});

it("lets explicit deletion settle a stale intent without reopening the shared session", async () => {
  const f = fixture();
  const created = await f.create();
  expect(created.accepted).toBe(true);
  const nativeId = f.nativeId(created.sessionId);
  const active = f.binding(created.sessionId);
  if (active.status !== "active" || !active.binding.slotId)
    throw new Error("expected a shared binding");
  f.confirmExit();
  const readLease = f.leaveStaleIntent(active.binding.slotId);
  expect(readLease()?.state).toBe("intent");
  const live = await f.live(created.sessionId);

  await expect(
    f.web.antigravitySessionProvider().managedDelete!({
      operation: "delete",
      sessionId: created.sessionId,
      requestId: randomUUID(),
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
    }),
  ).resolves.toMatchObject({ accepted: true });
  expect(readLease()).toMatchObject({ state: "retired", process: null });
  expect(f.binding(created.sessionId).status).toBe("retired");
  expect(f.hasTrajectory(nativeId)).toBe(true);
  expect(f.launches()).toBe(1);
});

it("refuses a native ID reused by session/new before sending its first prompt", async () => {
  const f = fixture();
  const old = await f.create();
  expect(old.accepted).toBe(true);
  const native = f.nativeId(old.sessionId);
  // Lose the in-memory ID fence without changing the durable binding.
  f.confirmExit();
  expect(f.binding(old.sessionId).status).toBe("active");
  f.reuseNextNativeId(native);

  await expect(f.create()).resolves.toMatchObject({
    accepted: false,
    reason: "session-unavailable",
  });
  expect(f.binding(old.sessionId).status).toBe("active");
  expect(f.writes.filter(({ method }) => method === "session/new")).toHaveLength(2);
  expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(1);
});

it("records both shared turns as unknown on a bad ACP frame and resumes their original sessions without replay", async () => {
  const f = fixture();
  const a = await f.create();
  const b = await f.create();
  expect([a, b]).toMatchObject([{ accepted: true }, { accepted: true }]);
  const sessions = [a.sessionId, b.sessionId];
  const nativeIds = sessions.map(f.nativeId);
  const prompts = () => f.writes.filter(({ method }) => method === "session/prompt");
  expect(prompts().map(({ params }) => params.sessionId)).toEqual(nativeIds);
  expect(f.launches()).toBe(1);

  const observeStatuses = (status: string) => {
    const pending = new Set(sessions);
    return new Promise<void>((resolve, reject) => {
      f.publish.mockImplementation((sessionId, _type, _payload, live) => {
        if (!live || !pending.delete(sessionId)) return;
        if (live.status !== status)
          reject(new Error(`Expected ${status}, got ${String(live.status)}`));
        else if (pending.size === 0) resolve();
      });
    });
  };
  const unknown = observeStatuses("outcome-unknown");
  f.badPromptReply(nativeIds[0]);
  await unknown;
  for (const sessionId of sessions)
    expect(await f.live(sessionId)).toMatchObject({
      status: "outcome-unknown",
      sendEnabled: false,
      reason: "control-outcome-unconfirmed",
    });
  expect(f.confirmExit()).toBe(true);
  expect(prompts()).toHaveLength(2);

  for (const [index, sessionId] of sessions.entries()) {
    const { runtimeBootId, revision } = await f.live(sessionId);
    const receipt = await f.web.managedControl(
      {
        operation: "send",
        sessionId,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId,
        expectedRevision: revision,
        experimentalEnabled: true,
        text: `New work ${index + 1}`,
      },
      false,
      { delegated: true, beforeWorkerDispatch: () => {} },
    );
    expect(receipt, JSON.stringify(receipt)).toMatchObject({ accepted: true });
  }

  expect(f.launches()).toBe(2);
  expect(
    f.writes
      .filter(({ method }) => method === "session/resume")
      .map(({ params }) => params.sessionId),
  ).toEqual(nativeIds);
  expect(f.writes.filter(({ method }) => method === "session/new")).toHaveLength(2);
  expect(prompts()).toHaveLength(4);
  for (const [index, nativeId] of nativeIds.entries())
    expect(prompts()[index + 2].params).toMatchObject({
      sessionId: nativeId,
      prompt: [{ type: "text", text: `New work ${index + 1}` }],
    });

  const completed = observeStatuses("idle");
  for (const nativeId of nativeIds) f.done(nativeId);
  await completed;
  for (const sessionId of sessions)
    expect(await f.live(sessionId)).toMatchObject({ status: "idle" });
});

it("refuses the first prompt when the slot identifies a different workspace", async () => {
  const f = fixture(true);
  expect(await f.create()).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
  expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(0);
});

it("reads the idle session through the shared transport while leaving the running neighbor alone", async () => {
  const f = fixture(false, true);
  const a = await f.create();
  const b = await f.create();
  expect([a, b]).toMatchObject([{ accepted: true }, { accepted: true }]);
  f.done(f.nativeId(b.sessionId));
  await vi.waitFor(async () => expect(await f.live(b.sessionId)).toMatchObject({ status: "idle" }));
  const page = await f.readers.events({ sessionId: b.sessionId, limit: 10 });
  expect(page.events).toMatchObject([{ kind: "agent-message", content: "Stored shared reply" }]);
  expect(
    f.writes
      .filter(({ method }) => method === "session/set_config_option")
      .map(({ params }) => params),
  ).toMatchObject([{ sessionId: f.nativeId(b.sessionId), configId: "mode", value: "default" }]);
  // A failed/busy history read cannot close the running session.
  await expect(f.readers.events({ sessionId: a.sessionId, limit: 10 })).rejects.toThrow(
    "session-busy",
  );
  expect(await f.live(a.sessionId)).toMatchObject({ status: "running" });
  expect(
    f.writes
      .filter(({ method }) => method === "session/close")
      .map(({ params }) => params.sessionId),
  ).toEqual([f.nativeId(b.sessionId), f.nativeId(b.sessionId)]);
  expect(f.launches()).toBe(1);
});

it("reopens a waiting Worker with live controls when native history would interrupt its turn", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  const waiting = Promise.withResolvers<void>();
  f.publish.mockImplementation((id, _type, _payload, live) => {
    if (id === sessionId && live?.status === "waiting-approval") waiting.resolve();
  });
  f.reply(f.nativeId(sessionId), "Synthetic progress");
  f.permission(f.nativeId(sessionId));
  await waiting.promise;
  const live = await f.live(sessionId);
  expect(live).toMatchObject({
    status: "waiting-approval",
    approvals: [{ requestId: "900", supported: true }],
  });
  const history = async () => {
    await f.web.request({
      operation: "events",
      sessionId,
      cursor: null,
      limit: 100,
      retainCursor: false,
    });
    return { items: [], completeItems: true };
  };
  const hub = new SessionStreamHub(
    live.runtimeBootId,
    async () => ({
      live,
      ...(await streamHistoryForLive(live, history, (page) =>
        snapshotHistoryFromPage(page, f.web.dataDir, sessionId),
      )),
    }),
    vi.fn(),
  );
  onTestFinished(() => hub.close());
  const [subscription, settings] = await Promise.all([
    hub.subscribe(sessionId),
    f.settings(sessionId),
  ]);
  expect(projectSettings(settings, undefined, true)).toMatchObject({
    options: composerChoices,
    writable: { model: { available: false } },
  });
  expect(subscription.events).toMatchObject([
    {
      type: "snapshot",
      payload: {
        items: expect.arrayContaining([
          expect.objectContaining({ content: "Synthetic progress", turn_id: live.turnId }),
        ]),
        replaceItems: false,
        preserveItemsOutsideCoverage: true,
        live: { status: "waiting-approval", approvals: [{ requestId: "900", supported: true }] },
      },
    },
  ]);
  expect(f.writes.map((frame) => frame.method)).not.toContain("session/close");
  const decision = {
    operation: "approve",
    sessionId,
    requestId: randomUUID(),
    deviceId,
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    turnId: live.turnId,
    experimentalEnabled: true,
    approvalId: "900",
    decision: "deny",
  };
  expect(await f.web.managedControl(decision, false)).toMatchObject({ accepted: true });
  expect(f.writes.filter((frame) => frame.id === 900n)).toMatchObject([
    { result: { outcome: { outcome: "selected", optionId: "deny" } } },
  ]);
  f.done(f.nativeId(sessionId));
});

it("reopens only this turn, retaining its input and the newest 99 rows on overflow", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  const id = f.nativeId(sessionId);
  f.reply(id, "previous reply");
  await f.finishTurn(sessionId);
  const { runtimeBootId, revision } = await f.live(sessionId);
  expect(
    await f.web.managedControl(
      {
        operation: "send",
        sessionId,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId,
        expectedRevision: revision,
        experimentalEnabled: true,
        text: "current input",
      },
      false,
      { delegated: true, beforeWorkerDispatch: () => {} },
    ),
  ).toMatchObject({ accepted: true });
  const live = await f.live(sessionId);
  const reopen = async () => {
    const project = (page: unknown) => snapshotHistoryFromPage(page, f.web.dataDir, sessionId);
    const snapshot = await streamHistoryForLive(
      live,
      async () => project(await f.readers.events({ sessionId, limit: 100 })),
      project,
    );
    expect(snapshot.completeItems).toBe(false);
    return snapshot.items;
  };
  const input = { turn_id: live.turnId, kind: "user-message", content: "current input" };
  expect(await reopen()).toMatchObject([input]);
  const end = Promise.withResolvers<void>();
  f.publish.mockImplementation((key, type) => {
    if (key === sessionId && type === "text-delta") end.resolve();
  });
  for (let i = 0; i < 100; i++) f.tool(id, `tool-${i}`);
  f.reply(id, "latest reply");
  await end.promise;
  const items = await reopen();
  expect(items).toHaveLength(100);
  expect(items[0]).toMatchObject(input);
  expect(items[1]).toMatchObject({ id: "tool-2" });
  expect(items.at(-1)).toMatchObject({ content: "latest reply" });
  expect(items.every((item) => item.turn_id === live.turnId)).toBe(true);
});

it("reopens a timed-out turn read-only with its last verified progress and no native replay", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  const id = f.nativeId(sessionId);
  const text = Promise.withResolvers<void>();
  const unknown = Promise.withResolvers<void>();
  f.publish.mockImplementation((key, type, _data, live) => {
    if (key !== sessionId) return;
    if (type === "text-delta") text.resolve();
    if (live?.status === "outcome-unknown") unknown.resolve();
  });
  f.reply(id, "Confirmed before silence");
  await text.promise;
  const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 301_000);
  // Wake the event pump after the deadline without fabricating a prompt reply.
  f.reply(id, "");
  await unknown.promise;
  clock.mockRestore();
  const live = await f.live(sessionId);
  expect(live).toMatchObject({
    status: "outcome-unknown",
    sendEnabled: false,
    stopEnabled: false,
    approvals: [],
  });
  const project = (page: unknown) => snapshotHistoryFromPage(page, f.web.dataDir, sessionId);
  const read = async () =>
    project(
      await f.web.request({
        operation: "events",
        sessionId,
        cursor: null,
        limit: 100,
        retainCursor: false,
      }),
    );
  await expect(read()).rejects.toMatchObject({ reason: "session-busy" });
  const snapshot = await streamHistoryForLive(live, read, project);
  expect(snapshot).toMatchObject({
    completeItems: false,
    stateOnly: true,
    items: expect.arrayContaining([
      expect.objectContaining({ content: "Confirmed before silence", turn_id: live.turnId }),
    ]),
  });
  expect(
    f.writes.map((frame) => frame.method).filter((name) => name?.startsWith("session/")),
  ).toEqual(["session/new", "session/prompt"]);
});

it("never substitutes live controls for another turn, an idle session or an unverified read", async () => {
  const busy = new ActiveTurnHistoryBusy("42");
  const live = { status: "running", turnId: "42" };
  await expect(
    streamHistoryForLive(live, async () => {
      throw busy;
    }),
  ).resolves.toMatchObject({
    stateOnly: true,
    completeItems: false,
  });
  for (const stale of [
    { ...live, turnId: "43" },
    { ...live, status: "idle" },
  ]) {
    await expect(
      streamHistoryForLive(stale, async () => {
        throw busy;
      }),
    ).rejects.toBe(busy);
  }
  for (const error of [new Error("session-busy"), new Error("session-unavailable")]) {
    await expect(
      streamHistoryForLive(live, async () => {
        throw error;
      }),
    ).rejects.toBe(error);
  }
});

it("does not detach a resident idle Worker on every subscription poll and rechecks native evidence", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  const nativeId = f.nativeId(sessionId);
  const cache = new SessionSnapshotHistory();
  const version = async () => {
    const provider = f.web.sessionProviders.require("antigravity");
    return provider.snapshotHistoryVersion?.(sessionId, await f.live(sessionId), 0n) ?? null;
  };
  const read = () =>
    cache.read(sessionId, version, async () =>
      snapshotHistoryFromPage(
        await f.web.request({
          operation: "events",
          sessionId,
          cursor: null,
          limit: 100,
          retainCursor: false,
        }),
        f.web.dataDir,
        sessionId,
      ),
    );
  expect(await version()).toBeNull();
  await f.finishTurn(sessionId);
  const first = await read();
  expect(first.items).toMatchObject([{ content: "Stored shared reply" }]);
  for (let n = 0; n < 4; n++) expect(await read()).toEqual(first);
  const loads = () => f.writes.filter((frame) => frame.method === "session/load");
  expect(loads()).toHaveLength(1);
  f.appendTrajectory(nativeId);
  await read();
  expect(loads()).toHaveLength(2);
  f.removeTrajectory(nativeId);
  await expect(read()).rejects.toThrow("session-unavailable");
  expect(loads()).toHaveLength(2);
});

it("invalidates idle history on revision, launch or database identity changes", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const live = await f.live(sessionId);
  const provider = f.web.sessionProviders.require("antigravity");
  const version = (snapshot = live) => provider.snapshotHistoryVersion!(sessionId, snapshot, 0n);
  const initial = version();
  expect(initial).toEqual(expect.any(String));
  expect(version({ ...live, revision: live.revision + 1 })).toBeNull();

  const launch = vi.spyOn(ProviderPolicy.prototype, "launchRevision").mockReturnValue(42);
  expect(version()).toBeNull();
  launch.mockRestore();
  expect(version()).toBe(initial);

  f.replaceTrajectory(f.nativeId(sessionId));
  expect(version()).toBeNull();
});

it("rejects the prior idle snapshot when the original binding is retired", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const live = await f.live(sessionId);
  const provider = f.web.sessionProviders.require("antigravity");
  const version = () => provider.snapshotHistoryVersion!(sessionId, live, 0n);
  expect(version()).toEqual(expect.any(String));
  const current = f.binding(sessionId);
  if (current.status !== "active") throw new Error("Expected active binding");
  expect(retireManagedBinding(f.web.dataDir, current.binding).status).toBe("retired");
  expect(version).toThrow("session-unavailable");
});

it.each([false, true])(
  "rechecks the first dispatch after an overlapping idle replay (revoked=%s)",
  async (revoked) => {
    const f = fixture(false, true);
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const { runtimeBootId, revision } = await f.live(sessionId);
    const started = f.holdNextLoad();
    const reading = f.readers.events({ sessionId, limit: 10 });
    const release = await started;
    const revalidate = vi.fn();
    const pending = f.web.managedControl(
      {
        operation: "send",
        sessionId,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId,
        expectedRevision: revision,
        experimentalEnabled: true,
        text: "dispatch during replay",
      },
      false,
      { delegated: true, beforeWorkerDispatch: revalidate },
    );
    // The synthetic transport still holds this session while the host handles another one.
    const other = await f.create();
    expect(other.accepted).toBe(true);
    expect(revalidate).not.toHaveBeenCalled();
    if (revoked)
      vi.mocked(f.readers.antigravityWriter.sharedRefusal).mockResolvedValue(
        "session-open-elsewhere",
      );
    release();
    await reading;
    const result = await pending;
    expect(result).toMatchObject(
      revoked
        ? { accepted: false, controlOutcome: "not-dispatched", reason: "session-open-elsewhere" }
        : { accepted: true },
    );
    expect(revalidate).toHaveBeenCalledTimes(revoked ? 0 : 1);
    expect(
      f.writes.filter(
        (frame) =>
          frame.method === "session/prompt" && frame.params.sessionId === f.nativeId(sessionId),
      ),
    ).toHaveLength(revoked ? 1 : 2);
    if (!revoked) await f.finishTurn(sessionId);
    await f.finishTurn(other.sessionId);
  },
);

it("refuses a stalled replay before dispatch and never sends when it later completes", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const { runtimeBootId, revision } = await f.live(sessionId);
  const started = f.holdNextLoad();
  const reading = f.readers.events({ sessionId, limit: 10 });
  const release = await started;
  const revalidate = vi.fn();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const pending = f.web.managedControl(
      {
        operation: "send",
        sessionId,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId,
        expectedRevision: revision,
        experimentalEnabled: true,
        text: "stalled replay",
      },
      false,
      { delegated: true, beforeWorkerDispatch: revalidate },
    );
    await vi.advanceTimersByTimeAsync(251);
    await expect(pending).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "operation-busy",
    });
  } finally {
    vi.useRealTimers();
    release();
    await reading;
  }
  expect(revalidate).not.toHaveBeenCalled();
  expect(f.writes.filter((frame) => frame.method === "session/prompt")).toHaveLength(1);
});

it("dispatches the first task to B after its history refresh restores the same control state", async () => {
  const f = fixture(false, true);
  const [a, b] = [await f.create(), await f.create()];
  expect([a, b]).toMatchObject([{ accepted: true }, { accepted: true }]);
  const bId = f.nativeId(b.sessionId);
  const idle = Promise.withResolvers<void>();
  const aIdle = Promise.withResolvers<void>();
  f.publish.mockImplementation((id, type, _payload, live) => {
    if (type !== "snapshot" || live.status !== "idle") return;
    if (id === b.sessionId) idle.resolve();
    if (id === a.sessionId) aIdle.resolve();
  });
  const priorTurn = await f.live(b.sessionId);
  expect(priorTurn.status).toBe("running");
  f.done(bId);
  await idle.promise;
  const sampled = await f.web.projectAgentWorkerSendLive(b.sessionId);
  const request = {
    operation: "send",
    sessionId: b.sessionId,
    requestId: randomUUID(),
    deviceId,
    runtimeBootId: sampled.runtimeBootId,
    expectedRevision: sampled.revision,
    experimentalEnabled: true,
    text: "Synthetic first delegated task for B",
  };

  // The UI opens B after the dispatch snapshot and restores its settings before admission.
  await expect(f.readers.events({ sessionId: b.sessionId, limit: 10 })).resolves.toMatchObject({
    events: [{ kind: "agent-message", content: "Stored shared reply" }],
  });
  expect(await f.live(a.sessionId)).toMatchObject({ status: "running" });
  f.done(f.nativeId(a.sessionId));
  await aIdle.promise;
  const revalidate = vi.fn();
  const delegated = { delegated: true, beforeWorkerDispatch: revalidate };
  await expect(
    f.web.managedControl(
      { ...request, requestId: randomUUID(), expectedRevision: priorTurn.revision },
      false,
      delegated,
    ),
  ).resolves.toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "stale-or-disabled-control",
  });
  expect(revalidate).not.toHaveBeenCalled();
  const receipt = await f.web.managedControl(request, false, delegated);
  expect(receipt, JSON.stringify(receipt)).toMatchObject({ accepted: true });
  expect(revalidate).toHaveBeenCalledOnce();
  expect(
    f.writes
      .filter(({ method }) => method === "session/prompt")
      .map(({ params }) => params.sessionId),
  ).toEqual([f.nativeId(a.sessionId), bId, bId]);
  expect(f.launches()).toBe(1);
});

it("permits the App and positively identified orphan only for shared-storage writers", () => {
  const app = "101 1 /Applications/Antigravity.app/Contents/MacOS/Antigravity";
  const owner = "102 1 /usr/local/bin/agy";
  const unrelated = "103 1 /usr/local/bin/agy";
  const scoped = (pid: number, exe: string) => pid === 102 && exe === "/usr/local/bin/agy";
  expect(antigravityWriterPresent(app, () => false)).toBe(true);
  expect(antigravityWriterPresent(app, () => false, true)).toBe(false);
  expect(antigravityWriterPresent([app, owner].join("\n"), () => false, true, scoped)).toBe(false);
  expect(
    antigravityWriterPresent([app, owner, unrelated].join("\n"), () => false, true, scoped),
  ).toBe(true);
});

const composerChoices = {
  models: [
    { id: "synthetic", efforts: ["low", "high"] },
    { id: "second", efforts: ["low", "high"] },
  ],
  permissionModes: [{ id: "default" }, { id: "request-review" }],
};

it("keeps shared Worker choices after the turn and applies settings for the next turn", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  expect(projectSettings(await f.settings(sessionId), undefined, true)).toMatchObject({
    options: composerChoices,
    writable: { model: { available: false } },
  });
  await f.finishTurn(sessionId);
  const settings = await f.settings(sessionId);
  expect(projectSettings(settings, undefined, true)).toMatchObject({
    available: true,
    options: composerChoices,
    writable: {
      model: { available: true },
      effort: { available: true },
      permissionMode: { available: true },
    },
  });
  expect(
    await f.web.managedControl(
      {
        operation: "settings",
        sessionId,
        deviceId,
        requestId: randomUUID(),
        experimentalEnabled: true,
        runtimeBootId: settings.runtimeBootId,
        expectedRevision: settings.revision,
        expectedSettingsScope: settings.settingsScope,
        model: "second",
        effort: "high",
        permissionMode: "request-review",
      },
      true,
    ),
  ).toMatchObject({ accepted: true, completed: true, appliesTo: "next-turn" });
  expect(
    f.writes
      .filter((frame) => frame.method === "session/set_config_option")
      .map((frame) => frame.params),
  ).toMatchObject([
    { sessionId: f.nativeId(sessionId), configId: "model", value: "second" },
    { sessionId: f.nativeId(sessionId), configId: "thought_level", value: "high" },
    { sessionId: f.nativeId(sessionId), configId: "mode", value: "request-review" },
  ]);
  const updated = await f.settings(sessionId);
  expect(projectSettings(updated, undefined, true)).toMatchObject({
    options: composerChoices,
    current: { modelId: "second", effort: "high", permissionMode: "request-review" },
  });
  expect(
    await f.web.managedControl(
      {
        operation: "send",
        sessionId,
        deviceId,
        requestId: randomUUID(),
        experimentalEnabled: true,
        runtimeBootId: updated.runtimeBootId,
        expectedRevision: updated.revision,
        text: "Next synthetic turn",
      },
      false,
    ),
  ).toMatchObject({ accepted: true });
  expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(2);
  expect(f.writes.some(({ method }) => method === "session/resume")).toBe(false);
});

it("rejects resident settings when the shared Worker database disappears", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  f.removeTrajectory(f.nativeId(sessionId));
  expect(await f.settings(sessionId)).toMatchObject({
    available: false,
    reason: "session-unavailable",
  });
});

it.each(["history first", "history during attach"] as const)(
  "reads shared Worker choices during a cold history load (%s)",
  async (order) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    expect(f.confirmExit()).toBe(true);
    const started = f.holdNextLoad();
    const attach = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<null>();
    let initial: ReturnType<typeof f.settings> | undefined;
    if (order === "history during attach") {
      // Let target lookup finish, then stop the cold attach at its writer check.
      vi.mocked(f.readers.antigravityWriter.sharedRefusal)
        .mockResolvedValueOnce(null)
        .mockImplementationOnce(() => {
          attach.resolve();
          return proceed.promise;
        });
      initial = f.settings(sessionId);
      await attach.promise;
    }
    const history = f.readers.events({ sessionId, limit: 10 });
    const release = await started;
    const settings = initial ?? f.settings(sessionId);
    proceed.resolve(null);
    const neighbor = await f.create();
    expect(neighbor.accepted).toBe(true);
    release();
    await history;
    for (const result of [await settings, await f.settings(sessionId)]) {
      expect(projectSettings(result, undefined, true)).toMatchObject({
        available: true,
        options: composerChoices,
        writable: { model: { available: true } },
      });
    }
    expect(f.writes.filter(({ method }) => method === "session/resume")).toHaveLength(1);
  },
);

it("rechecks the writer before exposing shared settings after a resident history replay", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const started = f.holdNextLoad();
  const history = f.readers.events({ sessionId, limit: 10 });
  const release = await started;
  const settings = f.settings(sessionId);
  const other = await f.create();
  expect(projectSettings(await f.settings(other.sessionId), undefined, true)).toMatchObject({
    options: composerChoices,
  });
  vi.mocked(f.readers.antigravityWriter.sharedRefusal).mockResolvedValue("session-open-elsewhere");
  release();
  await history;
  expect(await settings).toMatchObject({ available: false, reason: "session-open-elsewhere" });
});

const levelsByModel = {
  synthetic: ["low", "medium", "high", "xhigh"],
  automatic: [],
  second: ["low", "medium", "high"],
};

it("reads per-model efforts in one throwaway session without changing the creation defaults", async () => {
  const f = fixture(false, false, levelsByModel);
  const read = () => f.web.sessionProviderOptions("antigravity");
  const [catalog, concurrent] = await Promise.all([read(), read()]);
  expect(catalog).toMatchObject({
    available: true,
    defaults: { model: "synthetic", effort: "low", permissionMode: "default" },
    models: Object.entries(levelsByModel).map(([id, efforts]) => ({ id, efforts })),
    permissionModes: expect.arrayContaining([
      expect.objectContaining({ id: "auto", name: "Auto" }),
    ]),
  });
  expect(concurrent).toEqual(catalog);
  expect(await read()).toEqual(catalog);
  expect(f.writes.map(({ method }) => method)).toEqual([
    "initialize",
    "session/new",
    "session/set_config_option",
    "session/set_config_option",
    "session/close",
  ]);
  expect(f.writes.slice(2, 4).map(({ params }) => params)).toMatchObject([
    { configId: "model", value: "automatic" },
    { configId: "model", value: "second" },
  ]);
});

const createWithAuto = (effort: string) => ({
  requestId: randomUUID(),
  deviceId,
  workspaceId,
  prompt: "Synthetic first turn",
  model: "second",
  effort,
  permissionMode: "auto",
});

it("refuses an unoffered effort before writing it or Auto and replays the refusal without a prompt", async () => {
  const f = fixture(false, false, levelsByModel);
  const request = createWithAuto("xhigh");
  for (let i = 0; i < 2; i++) {
    expect(await f.web.sessionProviderCreate("antigravity", request)).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "unsupported-effort",
    });
  }
  expect(f.writes.map(({ method }) => method)).toEqual([
    "initialize",
    "session/new",
    "session/set_config_option",
    "session/close",
  ]);
  expect(f.writes[2].params).toMatchObject({ configId: "model", value: "second" });
});

it("applies a valid effort and native Auto in order before the first prompt", async () => {
  const f = fixture(false, false, levelsByModel);
  expect(await f.web.sessionProviderCreate("antigravity", createWithAuto("high"))).toMatchObject({
    accepted: true,
  });
  expect(
    f.writes
      .filter(({ method }) => method === "session/set_config_option")
      .map(({ params }) => params),
  ).toMatchObject([
    { configId: "model", value: "second" },
    { configId: "thought_level", value: "high" },
    { configId: "mode", value: "auto" },
  ]);
  expect(f.commitsAtPrompt).toEqual(["active"]);
});

it("drops a model refused by the CLI without losing later models", async () => {
  const f = fixture(false, false, {
    synthetic: levelsByModel.synthetic,
    removed: ["high"],
    second: levelsByModel.second,
  });
  expect(await f.web.sessionProviderOptions("antigravity")).toMatchObject({
    available: true,
    models: [
      { id: "synthetic", efforts: levelsByModel.synthetic },
      { id: "second", efforts: levelsByModel.second },
    ],
  });
  expect(f.writes.at(-1)?.method).toBe("session/close");
});

it("stops probing if the writer changes and never caches the incomplete catalog", async () => {
  const f = fixture(false, false, levelsByModel);
  const neighbor = await f.create();
  const initial = f.writes.length;
  vi.mocked(f.readers.antigravityWriter.sharedRefusal).mockImplementation(async () => {
    const switched = f.writes
      .slice(initial)
      .some(({ method }) => method === "session/set_config_option");
    return switched ? "session-open-elsewhere" : null;
  });
  expect(await f.web.sessionProviderOptions("antigravity")).toMatchObject({
    available: false,
    reason: "session-open-elsewhere",
  });
  expect(f.writes.slice(initial).map(({ method }) => method)).toEqual([
    "session/new",
    "session/set_config_option",
    "session/close",
  ]);
  vi.mocked(f.readers.antigravityWriter.sharedRefusal).mockResolvedValue(null);
  expect(await f.web.sessionProviderOptions("antigravity")).toMatchObject({ available: true });
  expect(f.writes.slice(initial).filter(({ method }) => method === "session/new")).toHaveLength(2);
  expect(await f.live(neighbor.sessionId)).toMatchObject({ status: "running" });
  expect(f.commitsAtPrompt).toEqual(["active"]);
});

it("never probes a reused native ID after losing the in-memory session registry", async () => {
  const f = fixture(false, false, levelsByModel);
  const original = await f.create();
  const id = f.nativeId(original.sessionId);
  const binding = f.binding(original.sessionId);
  expect(binding.status).toBe("active");
  expect(f.confirmExit()).toBe(true);
  f.reuseNextNativeId(id);
  const start = f.writes.length;
  const result = await f.web.sessionProviderOptions("antigravity");
  expect(f.writes.slice(start).map(({ method }) => method)).toEqual([
    "initialize",
    "session/new",
    "session/close",
  ]);
  expect(result).toMatchObject({ available: false, reason: "session-unavailable" });
  expect(f.binding(original.sessionId)).toEqual(binding);
});

function readRequestTrace(data: string, requestId: string) {
  const raw = readFileSync(localRuntimeTracePaths(data)[0]!, "utf8");
  const fingerprint = controlRequestFingerprint(requestId);
  expect(raw).not.toContain(requestId);
  return raw
    .trimEnd()
    .split("\n")
    .map((line) => parseLocalRuntimeTraceRow(JSON.parse(line)))
    .filter((row) => row && "requestFingerprint" in row && row.requestFingerprint === fingerprint);
}

function readAdmissionTrace(data: string, requestId: string) {
  return readRequestTrace(data, requestId).filter(
    (row): row is AntigravityAdmissionTrace & { v: 1; at: number } =>
      row?.kind === "antigravity-worker-admission",
  );
}

async function assignedWorker(
  f: ReturnType<typeof fixture>,
  sessionId: string,
  phase: AsyncLocalStorage<"initial-live" | "eligibility" | "control">,
  beforeControl?: () => void,
  authorId?: string,
) {
  const lead = "fixture-lead";
  const session = (id: string) =>
    id === sessionId || id === authorId
      ? { workspaceId, agent: "antigravity", title: null }
      : id === lead
        ? { workspaceId, agent: "codex", title: null }
        : null;
  const role = projectAgentRoleAdapters({
    session,
    antigravityEnabled: true,
    web: async (read) => read(f.web),
  });
  let traceId: string | undefined;
  const control = vi.fn<OrchestrationService["lanes"]["control"]>(
    (request, _intent, _interaction, beforeWorkerDispatch) => {
      beforeControl?.();
      return phase.run("control", () =>
        f.web.managedControl(request, false, { delegated: true, beforeWorkerDispatch }),
      );
    },
  );
  const service = new OrchestrationService(
    f.data,
    "fixture-boot",
    {
      session,
      antigravityAcpEnabled: true,
      workspaces: () => [{ id: workspaceId, name: "Synthetic" }],
      managed: async () => true,
      events: async () => [],
      live: async (id, intent) => {
        if (id !== sessionId && id !== authorId) return { status: "idle", workspaceId };
        if (intent !== "send") return f.live(id);
        if (id === sessionId) traceId = currentWorkerSendRequestId() ?? traceId;
        return phase.run("initial-live", () => f.web.projectAgentWorkerSendLive(id));
      },
      projectAgentRole: (id, who, snapshot, purpose) =>
        id === lead
          ? Promise.resolve({ executionSide: "agentkib" })
          : phase.run("eligibility", () => role(id, who, snapshot, purpose)),
      control,
    },
    (id) => id === lead,
  );
  onTestFinished(() => service.close());
  const workers = authorId ? [sessionId, authorId] : [sessionId];
  await service.assignWorkers({ sessionId: lead, deviceId, workspaceId, workers });
  const [lane, author] = service.status(lead).lanes;
  expect(lane?.sessionId).toBe(sessionId);
  const worker = lane!.name;
  return {
    control,
    traceId() {
      if (!traceId) throw new Error("missing worker send trace");
      return traceId;
    },
    async send() {
      const reply = await service.call(lead, "worker_send", {
        worker,
        text: "Synthetic trace task",
      });
      return JSON.parse(reply.text);
    },
    async review() {
      if (!author) throw new Error("missing fixture review author");
      const reply = await service.call(lead, "worker_review", {
        reviewer: worker,
        author: author.name,
        subject: "Synthetic review subject",
        text: "Synthetic trace task",
      });
      expect(reply.isError).toBeFalsy();
      expect(JSON.parse(reply.text)).toMatchObject({
        accepted: true,
        exchange: expect.any(String),
      });
      await service.catchUp();
    },
    async read(requestId: string) {
      const reply = await service.call(lead, "worker_read", { worker, requestId });
      return JSON.parse(reply.text);
    },
  };
}

it.each([
  { review: false, cold: false, disconnect: false },
  { review: false, cold: false, disconnect: true },
  { review: false, cold: true, disconnect: false },
  { review: false, cold: true, disconnect: true },
  { review: true, cold: false, disconnect: false },
  { review: true, cold: false, disconnect: true },
  { review: true, cold: true, disconnect: false },
  { review: true, cold: true, disconnect: true },
])(
  "keeps the late ACP result linked to its original dispatch (review=$review, cold=$cold, disconnect=$disconnect)",
  async ({ review, cold, disconnect }) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const author = review ? await f.create() : undefined;
    if (author) await f.finishTurn(author.sessionId);
    const worker = await assignedWorker(
      f,
      sessionId,
      new AsyncLocalStorage(),
      undefined,
      author?.sessionId,
    );
    if (cold) expect(f.confirmExit()).toBe(true);
    const start = f.writes.length;
    const diagnostics = startLocalRuntimeDiagnostics(f.data);
    let requestId: string;
    try {
      if (review) await worker.review();
      else await expect(worker.send()).resolves.toMatchObject({ accepted: true });
      requestId = worker.traceId();
      expect(worker.control).toHaveBeenCalledOnce();
      expect(worker.control.mock.calls[0]?.[0]).toMatchObject({ requestId, sessionId });
      expect(requestId.at(14)).toBe(review ? "8" : "4");
      expect(await worker.read(requestId)).toMatchObject({
        receipt: { controlOutcome: "accepted" },
      });
      if (disconnect) f.disconnect();
      else await f.finishTurn(sessionId);
    } finally {
      await diagnostics.close();
    }
    expect(
      f.writes
        .slice(start)
        .filter(({ method }) => method === "session/prompt")
        .map(({ params }) => params.sessionId),
    ).toEqual([f.nativeId(sessionId)]);
    expect(await worker.read(requestId)).toMatchObject({ receipt: { controlOutcome: "accepted" } });
    const fingerprint = createHash("sha256").update(requestId).digest("hex").slice(0, 16);
    const raw = readFileSync(localRuntimeTracePaths(f.data)[0]!, "utf8");
    const exported = await readRuntimeDiagnostics(f.data);
    for (const trace of [raw, JSON.stringify(exported)]) {
      expect(trace).not.toContain(requestId);
      expect(trace).not.toContain("Synthetic trace task");
    }
    const businessFrames = (rows: typeof exported.recentAntigravityAdmissions) =>
      rows
        .filter(({ stage }) => stage === "business-frame")
        .map(({ requestFingerprint, result }) => [requestFingerprint, result]);
    const expected = [
      [fingerprint, "possibly-written"],
      [fingerprint, disconnect ? "unconfirmed" : "acknowledged"],
    ];
    expect(businessFrames(exported.recentAntigravityAdmissions.toReversed())).toEqual(expected);
    expect(
      businessFrames(
        raw
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
      ),
    ).toEqual(expected);
  },
);

async function tracedWorkerSend(
  f: ReturnType<typeof fixture>,
  sessionId: string,
  beforeEligibility?: () => void,
  control: (run: () => Promise<unknown>) => Promise<unknown> = (run) => run(),
) {
  const requestId = currentWorkerSendRequestId();
  if (!requestId) throw new Error("missing worker send trace");
  const live = await f.web.projectAgentWorkerSendLive(sessionId);
  beforeEligibility?.();
  const reason = await f.web.antigravityWorkerRefusal(sessionId, live);
  if (reason) return { accepted: false, reason, controlOutcome: "not-dispatched" };
  return control(() =>
    f.web.managedControl(
      {
        operation: "send",
        sessionId,
        requestId,
        deviceId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        text: "Synthetic trace task",
      },
      false,
      { delegated: true, beforeWorkerDispatch: () => {} },
    ),
  );
}

it.each([
  ["replaced file", "identity-changed", "session-open-elsewhere"],
  ["missing file", "unverified", "session-unavailable"],
  ["same file", "unchanged", null],
] as const)(
  "records cold resume's %s at the check that decides dispatch",
  async (scenario, evidence, reason) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    expect(f.confirmExit()).toBe(true);
    const nativeId = f.nativeId(sessionId);
    f.duringResume((id) => {
      expect(id).toBe(nativeId);
      if (scenario === "replaced file") f.replaceTrajectory(id);
      if (scenario === "missing file") f.removeTrajectory(id);
      if (scenario === "same file") f.appendTrajectory(id);
    });
    const diagnostics = startLocalRuntimeDiagnostics(f.data);
    let requestId: string | undefined;
    const start = f.writes.length;
    try {
      const outcome = await withWorkerSendTrace(() => {
        requestId = currentWorkerSendRequestId();
        return tracedWorkerSend(f, sessionId);
      });
      expect(outcome).toMatchObject(
        reason ? { accepted: false, reason, controlOutcome: "not-dispatched" } : { accepted: true },
      );
      if (!reason) await f.finishTurn(sessionId);
    } finally {
      await diagnostics.close();
    }
    const frames = f.writes.slice(start);
    expect(
      frames
        .filter(({ method }) => method === "session/resume")
        .map(({ params }) => params.sessionId),
    ).toEqual([nativeId]);
    expect(
      frames
        .filter(({ method }) => method === "session/prompt")
        .map(({ params }) => params.sessionId),
    ).toEqual(reason ? [] : [nativeId]);
    if (!requestId) throw new Error("missing worker send trace");
    const trace = readAdmissionTrace(f.data, requestId);
    expect(trace).toContainEqual(
      expect.objectContaining({
        stage: "store-evidence",
        result: evidence,
        check: "dispatch-check",
      }),
    );
    expect(trace).toContainEqual(
      expect.objectContaining({ stage: "management-frame", result: "acknowledged" }),
    );
  },
);

it("retains the rejected claim phase when the AGY command transaction fails", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  let requestId: string | undefined;
  const ledger = openManagedLedger(f.data)!;
  onTestFinished(() => ledger.close());
  const diagnostics = startLocalRuntimeDiagnostics(f.data);
  const start = f.writes.length;
  try {
    await expect(
      withWorkerSendTrace(() => {
        requestId = currentWorkerSendRequestId();
        ledger.exec(`CREATE TRIGGER reject_worker_claim BEFORE INSERT ON managed_commands
          WHEN NEW.request_id='${requestId}' BEGIN SELECT RAISE(ABORT,'private claim error'); END`);
        return tracedWorkerSend(f, sessionId);
      }),
    ).rejects.toThrow();
    expect(f.writes.slice(start)).toEqual([]);
    if (!requestId) throw new Error("missing worker send trace");
    expect(f.receipt(requestId)).toMatchObject({ found: false });
  } finally {
    await diagnostics.close();
  }
  const trace = readAdmissionTrace(f.data, requestId);
  expect(
    trace.filter(({ stage }) => stage === "command-claim").map(({ result }) => result),
  ).toEqual(["unverified"]);
  expect(readFileSync(localRuntimeTracePaths(f.data)[0]!, "utf8")).not.toContain(
    "private claim error",
  );
});

it.each(["eligibility read", "retired at write", "unreadable at write"] as const)(
  "records the final binding evidence when it is %s",
  async (scenario) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const binding = f.binding(sessionId);
    if (binding.status !== "active") throw new Error("missing fixture binding");
    let requestId: string | undefined;
    const failLookup = () =>
      vi.spyOn(f.store.sessions, "identitySalt").mockImplementation(() => {
        throw new Error("private binding read failed");
      });
    if (scenario !== "eligibility read") {
      const prompt = AntigravityAcp.prototype.prompt;
      vi.spyOn(AntigravityAcp.prototype, "prompt").mockImplementationOnce(function (...args) {
        if (scenario === "retired at write")
          expect(retireManagedBinding(f.data, binding.binding).status).toBe("retired");
        else failLookup();
        return prompt.apply(this, args);
      });
    }
    const start = f.writes.length;
    const diagnostics = startLocalRuntimeDiagnostics(f.data);
    try {
      const outcome = await withWorkerSendTrace(() => {
        requestId = currentWorkerSendRequestId();
        return tracedWorkerSend(
          f,
          sessionId,
          scenario === "eligibility read" ? failLookup : undefined,
        );
      });
      expect(outcome).toMatchObject({
        accepted: false,
        reason: "session-unavailable",
        controlOutcome: "not-dispatched",
      });
    } finally {
      await diagnostics.close();
    }
    expect(f.writes.slice(start)).toEqual([]);
    const stage = scenario === "eligibility read" ? "eligibility" : "dispatch-check";
    const result = scenario === "retired at write" ? "changed" : "unverified";
    if (!requestId) throw new Error("missing worker send trace");
    const bindingTrace = readAdmissionTrace(f.data, requestId).filter(
      ({ stage }) => stage === "binding-evidence",
    );
    expect(bindingTrace.at(-1)).toMatchObject({ check: stage, result });
    expect(readFileSync(localRuntimeTracePaths(f.data)[0]!, "utf8")).not.toContain(
      "private binding read failed",
    );
  },
);

it.each(["eligibility", "last initial-live read"] as const)(
  "records binding evidence in order when %s fails before control",
  async (failure) => {
    const f = fixture(false, false, undefined, true);
    vi.spyOn(AntigravityWriter, "supported").mockReturnValue(true);
    const phase = new AsyncLocalStorage<"initial-live" | "eligibility" | "control">();
    let checking = false;
    let sampledInitial = false;
    vi.spyOn(Commands.prototype, "run").mockImplementation(async (command) => {
      expect(command).toBe("/bin/ps");
      if (checking && phase.getStore() === "initial-live") sampledInitial = true;
      return { success: true, truncated: false, bytes: Buffer.from("1 0 /system/init") };
    });
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const worker = await assignedWorker(f, sessionId, phase);
    const identity = f.store.sessions.identitySalt.bind(f.store.sessions);
    vi.spyOn(f.store.sessions, "identitySalt").mockImplementation(() => {
      if (
        failure === "eligibility"
          ? phase.getStore() === "eligibility"
          : phase.getStore() === "initial-live" && sampledInitial
      )
        throw new Error("Synthetic binding read failure");
      return identity();
    });
    checking = true;
    const diagnostics = startLocalRuntimeDiagnostics(f.data);
    const start = f.writes.length;
    try {
      await expect(worker.send()).resolves.toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "session-unavailable",
      });
    } finally {
      await diagnostics.close();
    }
    expect(worker.control).not.toHaveBeenCalled();
    expect(f.writes.slice(start)).toEqual([]);
    const timeline = readAdmissionTrace(f.data, worker.traceId())
      .filter(({ stage }) => ["binding-evidence", "initial-live", "eligibility"].includes(stage))
      .map(({ stage, check, result }) => [stage, check, result]);
    expect(timeline).toEqual([
      ["binding-evidence", "initial-live", "verified"],
      ...(failure === "eligibility"
        ? [
            ["binding-evidence", "initial-live", "verified"],
            ["initial-live", undefined, "read"],
            ["binding-evidence", "eligibility", "unverified"],
          ]
        : [
            ["binding-evidence", "initial-live", "unverified"],
            ["initial-live", undefined, "refused"],
          ]),
      ["eligibility", undefined, "refused"],
    ]);
  },
);

it.each([
  { scenario: "only App", probe: 0, evidence: "clear", reason: null },
  {
    scenario: "bundled CLI before claim",
    probe: 1,
    evidence: "ownership-unverified",
    reason: "session-open-elsewhere",
  },
  {
    scenario: "bundled CLI after claim",
    probe: 2,
    evidence: "ownership-unverified",
    reason: "session-open-elsewhere",
  },
  {
    scenario: "truncated processes before claim",
    probe: 1,
    evidence: "process-table-unverified",
    reason: "session-unavailable",
  },
  {
    scenario: "truncated processes after claim",
    probe: 2,
    evidence: "process-table-unverified",
    reason: "session-unavailable",
  },
] as const)(
  "links actual writer evidence to the delegated receipt: $scenario",
  async ({ probe, evidence, reason }) => {
    const f = fixture(false, false, undefined, true);
    vi.spyOn(AntigravityWriter, "supported").mockReturnValue(true);
    const phase = new AsyncLocalStorage<"initial-live" | "eligibility" | "control">();
    let dispatchProbes = 0;
    vi.spyOn(Commands.prototype, "run").mockImplementation(async (command) => {
      expect(command).toBe("/bin/ps");
      const inject = phase.getStore() === "control" && ++dispatchProbes === probe;
      const executable =
        inject && evidence === "ownership-unverified"
          ? "/fixture/Antigravity.app/Contents/Resources/bin/agy"
          : "/fixture/Antigravity.app/Contents/MacOS/Antigravity";
      return {
        success: true,
        truncated: inject && evidence === "process-table-unverified",
        bytes: Buffer.from("1 0 /system/init\n208 1 " + executable),
      };
    });
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const worker = await assignedWorker(f, sessionId, phase);
    const outcome = reason ? "not-dispatched" : "accepted";
    const start = f.writes.length;
    const diagnostics = startLocalRuntimeDiagnostics(f.data);
    try {
      const reply = await worker.send();
      expect(reply).toMatchObject(
        reason
          ? { accepted: false, reason, controlOutcome: outcome }
          : { accepted: true, controlOutcome: outcome },
      );
      expect(reply.requestId).toBe(worker.traceId());
      await expect(worker.read(reply.requestId)).resolves.toMatchObject({
        receipt: { requestId: reply.requestId, controlOutcome: outcome },
      });
      if (!reason) await f.finishTurn(sessionId);
    } finally {
      await diagnostics.close();
    }
    expect(
      f.writes
        .slice(start)
        .filter(({ method }) => method === "session/prompt")
        .map(({ params }) => params.sessionId),
    ).toEqual(reason ? [] : [f.nativeId(sessionId)]);
    const trace = readAdmissionTrace(f.data, worker.traceId());
    expect(trace).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ stage: "initial-live", result: "read" }),
        expect.objectContaining({
          stage: "writer-evidence",
          check: "initial-live",
          result: "clear",
        }),
        expect.objectContaining({ stage: "eligibility", result: "ready" }),
        expect.objectContaining({
          stage: "writer-evidence",
          check: "eligibility",
          result: "clear",
        }),
        expect.objectContaining({
          stage: "writer-evidence",
          check: "dispatch-check",
          result: evidence,
        }),
      ]),
    );
    expect(
      trace.filter(({ stage }) => stage === "business-frame").map(({ result }) => result),
    ).toEqual(reason ? [] : ["possibly-written", "acknowledged"]);
    expect(readRequestTrace(f.data, worker.traceId())).toContainEqual(
      expect.objectContaining({
        kind: "control-delivery",
        stage: "worker-receipt",
        state: outcome,
        evidence: probe === 1 ? "orchestration-refusal" : "ledger",
      }),
    );
    expect(readFileSync(localRuntimeTracePaths(f.data)[0]!, "utf8")).not.toMatch(
      /fixture\/Antigravity|Synthetic trace task/,
    );
  },
);

it.each([
  "app on resume",
  "ide on resume",
  "app replaces CLI on resume",
  "app after claim",
] as const)(
  "keeps read-only evidence and reason with the original request: %s",
  async (scenario) => {
    const f = fixture(false, false, undefined, true);
    vi.spyOn(AntigravityWriter, "supported").mockReturnValue(true);
    const phase = new AsyncLocalStorage<"initial-live" | "eligibility" | "control">();
    let dispatchProbes = 0;
    let nativeId: string;
    vi.spyOn(Commands.prototype, "run").mockImplementation(async (command) => {
      expect(command).toBe("/bin/ps");
      if (
        phase.getStore() === "control" &&
        ++dispatchProbes === 2 &&
        scenario === "app after claim"
      )
        f.addLocalTrajectory(nativeId, "app");
      return { success: true, truncated: false, bytes: Buffer.from("1 0 /system/init") };
    });
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    nativeId = f.nativeId(sessionId);
    const worker = await assignedWorker(f, sessionId, phase);
    const cold = scenario !== "app after claim";
    if (cold) {
      expect(f.confirmExit()).toBe(true);
      f.duringResume((id) => {
        expect(id).toBe(nativeId);
        if (scenario === "app replaces CLI on resume") f.removeTrajectory(id);
        f.addLocalTrajectory(id, scenario === "ide on resume" ? "ide" : "app");
      });
    }
    const start = f.writes.length;
    const diagnostics = startLocalRuntimeDiagnostics(f.data);
    try {
      const reply = await worker.send();
      expect(reply).toMatchObject({
        accepted: false,
        reason: "antigravity-acp-disabled",
        controlOutcome: "not-dispatched",
        requestId: worker.traceId(),
      });
      await expect(worker.read(reply.requestId)).resolves.toMatchObject({
        receipt: { requestId: reply.requestId, controlOutcome: "not-dispatched" },
      });
    } finally {
      await diagnostics.close();
    }
    const trace = readAdmissionTrace(f.data, worker.traceId());
    expect(trace).toContainEqual(
      expect.objectContaining({
        stage: "store-evidence",
        result: scenario === "app replaces CLI on resume" ? "read-only" : "source-conflict",
        check: "dispatch-check",
      }),
    );
    expect(readRequestTrace(f.data, worker.traceId())).toContainEqual(
      expect.objectContaining({
        kind: "control-delivery",
        stage: "worker-receipt",
        state: "not-dispatched",
        evidence: cold ? "orchestration-refusal" : "ledger",
      }),
    );
    expect(f.writes.slice(start).map(({ method }) => method)).toEqual(
      cold ? ["initialize", "session/resume"] : [],
    );
  },
);

it.each(["unchanged", "identity-changed", "version-changed"] as const)(
  "records %s at the resident reuse decision, before any reattachment",
  async (change) => {
    const f = fixture(false, false, undefined, true);
    vi.spyOn(AntigravityWriter, "supported").mockReturnValue(true);
    vi.spyOn(Commands.prototype, "run").mockImplementation(async (command) => {
      expect(command).toBe("/bin/ps");
      return { success: true, truncated: false, bytes: Buffer.from("1 0 /system/init") };
    });
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const nativeId = f.nativeId(sessionId);
    const phase = new AsyncLocalStorage<"initial-live" | "eligibility" | "control">();
    const worker = await assignedWorker(f, sessionId, phase, () => {
      if (change === "identity-changed") f.replaceTrajectory(nativeId);
      if (change === "version-changed") f.appendTrajectory(nativeId);
    });
    const start = f.writes.length;
    const diagnostics = startLocalRuntimeDiagnostics(f.data);
    try {
      const reply = await worker.send();
      expect(reply).toMatchObject({
        accepted: true,
        controlOutcome: "accepted",
        requestId: worker.traceId(),
      });
      await expect(worker.read(reply.requestId)).resolves.toMatchObject({
        receipt: { requestId: reply.requestId, controlOutcome: "accepted" },
      });
      await f.finishTurn(sessionId);
    } finally {
      await diagnostics.close();
    }
    const frames = f.writes.slice(start);
    expect(frames.map(({ method }) => method)).toEqual(
      change === "unchanged"
        ? ["session/prompt"]
        : [
            "session/close",
            "session/resume",
            "session/set_config_option",
            "session/set_config_option",
            "session/prompt",
          ],
    );
    expect(frames.every(({ params }) => params.sessionId === nativeId)).toBe(true);
    const trace = readAdmissionTrace(f.data, worker.traceId());
    const evidence = trace.filter(({ stage }) => stage === "store-evidence");
    expect(evidence.map(({ check, result }) => [check, result])).toEqual(
      change === "unchanged"
        ? [["dispatch-check", "unchanged"]]
        : [
            ["dispatch-check", change],
            ["reattach-check", change],
            ["dispatch-check", "unchanged"],
            ["dispatch-check", "unchanged"],
          ],
    );
    if (change !== "unchanged") {
      expect(evidence[0]).toMatchObject({ check: "dispatch-check" });
      expect(trace.indexOf(evidence[0]!)).toBeLessThan(
        trace.findIndex(
          ({ stage, result }) => stage === "management-frame" && result === "possibly-written",
        ),
      );
    }
  },
);

it.each([1, 2] as const)(
  "records binding loss when the %s workspace lookup after the writer sample fails",
  async (lookup) => {
    const f = fixture(false, false, undefined, true);
    vi.spyOn(AntigravityWriter, "supported").mockReturnValue(true);
    const phase = new AsyncLocalStorage<"initial-live" | "eligibility" | "control">();
    let sampled = false;
    vi.spyOn(Commands.prototype, "run").mockImplementation(async (command) => {
      expect(command).toBe("/bin/ps");
      sampled ||= phase.getStore() === "initial-live";
      return { success: true, truncated: false, bytes: Buffer.from("1 0 /system/init") };
    });
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const worker = await assignedWorker(f, sessionId, phase);
    const workspacePath = f.store.workspacePath.bind(f.store);
    let checks = 0;
    vi.spyOn(f.store, "workspacePath").mockImplementation((id) => {
      if (sampled && phase.getStore() === "initial-live" && ++checks === lookup)
        return workspacePath("unregistered-workspace");
      return workspacePath(id);
    });
    const start = f.writes.length;
    const diagnostics = startLocalRuntimeDiagnostics(f.data);
    try {
      await expect(worker.send()).resolves.toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: lookup === 1 ? "worker-not-controllable" : "session-unavailable",
      });
    } finally {
      await diagnostics.close();
    }
    expect(checks).toBe(lookup);
    expect(worker.control).not.toHaveBeenCalled();
    expect(f.writes.slice(start)).toEqual([]);
    expect(
      readAdmissionTrace(f.data, worker.traceId())
        .filter(({ stage }) => stage === "binding-evidence" || stage === "initial-live")
        .map(({ stage, check, result }) => [stage, check, result]),
    ).toEqual([
      ["binding-evidence", "initial-live", "verified"],
      ["binding-evidence", "initial-live", "unverified"],
      ["initial-live", undefined, "refused"],
    ]);
  },
);

it.each([
  ["file replaced before first turn settles", "identity-changed"],
  ["launch revision and replaced file", "identity-changed"],
  ["launch revision and updated database", "version-changed"],
  ["App appeared after target lookup", "source-conflict"],
  ["IDE appeared after target lookup", "source-conflict"],
  ["database lost after target lookup", "unverified"],
] as const)(
  "traces the last store evidence when a resident send must reattach: %s",
  async (scenario, evidence) => {
    const f = fixture(false, false, undefined, true);
    vi.spyOn(AntigravityWriter, "supported").mockReturnValue(true);
    vi.spyOn(Commands.prototype, "run").mockImplementation(async (command) => {
      expect(command).toBe("/bin/ps");
      return { success: true, truncated: false, bytes: Buffer.from("1 0 /system/init") };
    });
    const { sessionId } = await f.create();
    const nativeId = f.nativeId(sessionId);
    if (scenario === "file replaced before first turn settles") f.replaceTrajectory(nativeId);
    await f.finishTurn(sessionId);
    const phase = new AsyncLocalStorage<"initial-live" | "eligibility" | "control">();
    const losesSource = scenario.endsWith("after target lookup");
    const worker = await assignedWorker(f, sessionId, phase, () => {
      if (scenario.startsWith("launch revision")) {
        vi.spyOn(ProviderPolicy.prototype, "launchRevision").mockReturnValue(42);
        if (evidence === "identity-changed") f.replaceTrajectory(nativeId);
      }
      if (evidence === "version-changed" || losesSource) f.appendTrajectory(nativeId);
    });
    const executable = f.readers.antigravityControlExecutable.bind(f.readers);
    let changedAfterLookup = false;
    vi.spyOn(f.readers, "antigravityControlExecutable").mockImplementation(() => {
      if (losesSource && phase.getStore() === "control" && !changedAfterLookup) {
        changedAfterLookup = true;
        if (scenario.startsWith("App")) f.addLocalTrajectory(nativeId, "app");
        else if (scenario.startsWith("IDE")) f.addLocalTrajectory(nativeId, "ide");
        else f.removeTrajectory(nativeId);
      }
      return executable();
    });
    const start = f.writes.length;
    const diagnostics = startLocalRuntimeDiagnostics(f.data);
    try {
      const result = await worker.send();
      expect(result).toMatchObject(
        losesSource
          ? {
              accepted: false,
              controlOutcome: "not-dispatched",
              reason:
                evidence === "unverified" ? "session-unavailable" : "antigravity-acp-disabled",
            }
          : { accepted: true, controlOutcome: "accepted" },
      );
      expect(result.requestId).toBe(worker.traceId());
      await expect(worker.read(result.requestId)).resolves.toMatchObject({
        receipt: { requestId: result.requestId, controlOutcome: result.controlOutcome },
      });
      if (!losesSource) await f.finishTurn(sessionId);
    } finally {
      await diagnostics.close();
    }
    const frames = f.writes.slice(start);
    expect(frames.map(({ method }) => method)).toEqual(
      losesSource
        ? []
        : [
            "session/close",
            "session/resume",
            "session/set_config_option",
            "session/set_config_option",
            "session/prompt",
          ],
    );
    expect(frames.every(({ params }) => params.sessionId === nativeId)).toBe(true);
    const trace = readAdmissionTrace(f.data, worker.traceId());
    const observed = trace.findIndex(
      ({ stage, check, result }) =>
        stage === "store-evidence" && check === "reattach-check" && result === evidence,
    );
    expect(observed).toBeGreaterThanOrEqual(0);
    const boundary = trace.findIndex(({ stage, result }) =>
      losesSource
        ? stage === "dispatch-check" && result === "refused"
        : stage === "management-frame" && result === "possibly-written",
    );
    expect(observed).toBeLessThan(boundary);
  },
);

it.each(["during send", "after receipt"] as const)(
  "records truncated writer evidence %s as observation after the prompt writes",
  async (timing) => {
    const f = fixture(false, false, undefined, true);
    vi.spyOn(AntigravityWriter, "supported").mockReturnValue(true);
    const phase = new AsyncLocalStorage<"initial-live" | "eligibility" | "control">();
    let promptStart = Infinity;
    const sampled = Promise.withResolvers<void>();
    const releaseProbe = Promise.withResolvers<void>();
    const observed = Promise.withResolvers<void>();
    const promptWritten = () =>
      f.writes.slice(promptStart).some(({ method }) => method === "session/prompt");
    vi.spyOn(Commands.prototype, "run").mockImplementation(async (command) => {
      expect(command).toBe("/bin/ps");
      const afterWrite = phase.getStore() === "control" && promptWritten();
      if (afterWrite) {
        sampled.resolve();
        if (timing === "after receipt") await releaseProbe.promise;
      }
      return { success: true, truncated: afterWrite, bytes: Buffer.from("1 0 /system/init") };
    });
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const worker = await assignedWorker(f, sessionId, phase);
    const original = f.readers.antigravityWriter.sharedRefusal.bind(f.readers.antigravityWriter);
    vi.spyOn(f.readers.antigravityWriter, "sharedRefusal").mockImplementation(async (...args) => {
      const afterWrite = phase.getStore() === "control" && promptWritten();
      const result = await original(...args);
      if (afterWrite) observed.resolve();
      return result;
    });
    promptStart = f.writes.length;
    const diagnostics = startLocalRuntimeDiagnostics(f.data);
    try {
      const sending = worker.send();
      await sampled.promise;
      const result = await sending;
      expect(result).toMatchObject({ accepted: true, controlOutcome: "accepted" });
      await expect(worker.read(result.requestId)).resolves.toMatchObject({
        receipt: { requestId: result.requestId, controlOutcome: "accepted" },
      });
      releaseProbe.resolve();
      await observed.promise;
      await f.finishTurn(sessionId);
    } finally {
      releaseProbe.resolve();
      await diagnostics.close();
    }
    expect(f.writes.slice(promptStart).map(({ method }) => method)).toEqual(["session/prompt"]);
    expect(
      readAdmissionTrace(f.data, worker.traceId())
        .filter(
          ({ stage, result }) =>
            stage === "business-frame" ||
            (stage === "writer-evidence" && result === "process-table-unverified"),
        )
        .map(({ stage, check, result }) => [stage, check, result]),
    ).toEqual([
      ["business-frame", undefined, "possibly-written"],
      ["writer-evidence", "post-dispatch", "process-table-unverified"],
      ["business-frame", undefined, "acknowledged"],
    ]);
  },
);

it.each(["removed", "unreadable", "temporarily missing"] as const)(
  "records the result of the initial resident catalog recheck when the row is %s",
  async (change) => {
    const f = fixture(false, false, undefined, true);
    vi.spyOn(AntigravityWriter, "supported").mockReturnValue(true);
    const phase = new AsyncLocalStorage<"initial-live" | "eligibility" | "control">();
    let sessionId: string;
    const defaultWriter = vi.spyOn(f.readers.antigravityWriter, "refusal");
    let sampled = false;
    vi.spyOn(Commands.prototype, "run").mockImplementation(async (command) => {
      expect(command).toBe("/bin/ps");
      if (phase.getStore() === "initial-live" && !sampled) {
        sampled = true;
        if (change === "removed") f.store.sessions.forget([sessionId]);
        else if (change === "unreadable")
          f.store.sql.run(
            "UPDATE conversation_sessions SET availability=? WHERE id=?",
            "private-invalid-catalog-value",
            sessionId,
          );
      }
      return { success: true, truncated: false, bytes: Buffer.from("1 0 /system/init") };
    });
    const created = await f.create();
    expect(created).toMatchObject({ accepted: true });
    sessionId = created.sessionId;
    await f.finishTurn(sessionId);
    const worker = await assignedWorker(f, sessionId, phase);
    defaultWriter.mockClear();
    const get = f.store.sessions.get.bind(f.store.sessions);
    let missed = false;
    if (change === "temporarily missing")
      vi.spyOn(f.store.sessions, "get").mockImplementation((id) => {
        if (sampled && !missed && phase.getStore() === "initial-live" && id === sessionId) {
          missed = true;
          return null;
        }
        return get(id);
      });
    const start = f.writes.length;
    const diagnostics = startLocalRuntimeDiagnostics(f.data);
    try {
      const result = await worker.send();
      expect(sampled).toBe(true);
      expect(f.binding(sessionId).status).toBe("active");
      if (change === "temporarily missing") {
        expect(missed).toBe(true);
        expect(result).toMatchObject({ accepted: true, controlOutcome: "accepted" });
        expect(worker.control).toHaveBeenCalledOnce();
        expect(f.writes.slice(start)).toMatchObject([
          { method: "session/prompt", params: { sessionId: f.nativeId(sessionId) } },
        ]);
        await f.finishTurn(sessionId);
      } else {
        expect(result).toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: change === "removed" ? "session-workspace-mismatch" : "worker-probe-failed",
        });
        expect(worker.control).not.toHaveBeenCalled();
        expect(f.writes.slice(start)).toEqual([]);
      }
      expect(defaultWriter).not.toHaveBeenCalled();
    } finally {
      await diagnostics.close();
    }
    const timeline = readAdmissionTrace(f.data, worker.traceId())
      .filter(
        ({ stage, check }) =>
          stage === "initial-live" || (stage === "binding-evidence" && check === "initial-live"),
      )
      .map(({ stage, result }) => [stage, result]);
    if (change === "temporarily missing") {
      expect(timeline[0]).toEqual(["binding-evidence", "verified"]);
      expect(timeline.slice(1, -1)).toContainEqual(["binding-evidence", "verified"]);
      expect(timeline.at(-1)).toEqual(["initial-live", "read"]);
      expect(timeline).not.toContainEqual(["binding-evidence", "unverified"]);
    } else {
      expect(timeline).toEqual([
        ["binding-evidence", "verified"],
        ["binding-evidence", "unverified"],
        ["initial-live", "refused"],
      ]);
    }
    expect(readFileSync(localRuntimeTracePaths(f.data)[0]!, "utf8")).not.toContain(
      "private-invalid-catalog-value",
    );
  },
);

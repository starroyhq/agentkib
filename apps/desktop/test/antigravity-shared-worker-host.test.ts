import { OrchestrationService } from "../../../packages/backend/src/orchestration-service";
import { projectAgentRoleAdapters } from "../../../packages/backend/src/agents/project-agent-role-adapters";
// @vitest-environment node
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { expect, it, vi, onTestFinished } from "vitest";
import { parseAcpJson, stringifyAcpJson } from "../../../packages/backend/src/acp-json";
import { AntigravityAcp } from "../../../packages/backend/src/agents/antigravity/antigravity-acp";
import { AntigravityManagedRunner } from "../../../packages/backend/src/agents/antigravity/antigravity-managed-runner";
import { AntigravityCreationCapacity } from "../../../packages/backend/src/agents/antigravity/creation-capacity";
import { AntigravityHistory } from "../../../packages/backend/src/agents/antigravity/antigravity-history";
import { AntigravitySessionSettings } from "../../../packages/backend/src/agents/antigravity/session-settings-store";
import { AntigravitySharedProcess } from "../../../packages/backend/src/agents/antigravity/shared-process";
import * as processHost from "../../../packages/backend/src/agents/antigravity/shared-process-host";
import { AntigravitySharedBindings } from "../../../packages/backend/src/agents/antigravity/shared-binding";
import {
  AntigravityRecoveryLedger,
  readAntigravityUpgradeHandoff,
  recordAntigravityUpgradeHandoff,
} from "../../../packages/backend/src/agents/antigravity/recovery-ledger";
import { hasUnaccountedAntigravityWork } from "../../../packages/backend/src/agents/antigravity/upgrade-handoff";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
  openManagedLedger,
} from "../../../packages/backend/src/managed-ledger";
import { acquireManagedSessionLease } from "../../../packages/backend/src/managed-session-lock";
import {
  defaultLeadScope,
  LeadRegistry,
} from "../../../packages/backend/src/orchestration-registry";
import {
  activateSharedSlotLease,
  beginSharedSlotLease,
  readSharedSlotLease,
  retireSharedSlotLease,
} from "../../../packages/backend/src/sessions/shared-slot-leases";
import * as processIdentity from "../../../packages/backend/src/mac-owned-process-tree";
import { Commands } from "../../../packages/backend/src/commands";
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
import { readSessionHistory } from "../../../packages/backend/src/session-history-errors";
import { SessionReaders } from "../../../packages/backend/src/session-readers";
import {
  readSessionRequest,
  restrictSessionCommands,
} from "../../../packages/backend/src/sessions/routing";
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
import {
  createDesktopConversationAdapter,
  type DesktopConversationBridge,
} from "../src/core/conversation-bridge";
import { projectSettings } from "../electron/main/web/session-projection";

type Frame = { id: bigint; method: string; params: { cwd: string; sessionId: string } };
const workspaceId = "work";
const deviceId = "desktop-local";

function fixture(
  invalidWorkspace = false,
  resetOnResume = false,
  efforts?: Record<string, string[]>,
  timeout = 500,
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
  vi.spyOn(readers.antigravityWriter, "sharedRefusal").mockResolvedValue(null);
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
  let nextNativeId: string | undefined;
  let respond!: (value: unknown) => void;
  let launches = 0;
  let nativeProcessPresent = false;
  let slotDir = "";
  let nextClose: ((id: string) => boolean) | undefined;
  let skipResumeReply = false;
  let holdClose: ((release: () => void) => void) | undefined;
  let holdPromptWrite: ((release: () => void) => void) | undefined;
  let holdLoad: ((reply: (result?: unknown) => void) => void) | undefined;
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
        inspect: () =>
          nativeProcessPresent
            ? {
                kind: "live",
                pid: 100,
                pgid: 100,
                executable: options.executable,
                startTime: "1797000000:000001",
              }
            : { kind: "gone" },
        terminate: async () => true,
        now: () => 1_797_000_000_000,
        wait: async () => {},
        async spawn(_options, slot, onExit, _retire, start) {
          start(() => launches++);
          nativeProcessPresent = true;
          closeOwner = () => {
            nativeProcessPresent = false;
            return onExit();
          };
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
                  if (holdPromptWrite) {
                    const hold = holdPromptWrite;
                    holdPromptWrite = undefined;
                    return hold(done);
                  }
                  break;
                }
                case "session/load": {
                  respond({
                    method: "session/update",
                    params: {
                      sessionId: params.sessionId,
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: {
                          type: "text",
                          text: holdLoad ? "Unconfirmed replay" : "Stored shared reply",
                        },
                      },
                    },
                  });
                  const reply = (
                    result: unknown = { configOptions: optionsFor(params.sessionId) },
                  ) => respond({ id, result });
                  if (holdLoad) holdLoad(reply);
                  else reply();
                  holdLoad = undefined;
                  break;
                }
                case "session/close": {
                  const close = nextClose;
                  nextClose = undefined;
                  if (close?.(params.sessionId) !== false) {
                    const confirm = () => respond({ id, result: { configOptions: choices } });
                    if (holdClose) {
                      const hold = holdClose;
                      holdClose = undefined;
                      hold(confirm);
                    } else confirm();
                  }
                  break;
                }
                case "session/resume":
                  if (skipResumeReply) {
                    skipResumeReply = false;
                    break;
                  }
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
                  respond({
                    id,
                    error: { code: -32601, message: "Unexpected synthetic method" },
                  });
              }
              done();
            },
          });
          const acp = new AntigravityAcp(input, sink, { sharedSessions: {}, timeout });
          vi.spyOn(acp, "childPid", "get").mockReturnValue(100);
          input.once("close", () => summary.close());
          return acp;
        },
      })),
  );
  const makeWeb = () =>
    new WebReadRequests(store, readers, data, () => 0n, env, publish, undefined, undefined, policy);
  let web = makeWeb();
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
  const create = (requestId = randomUUID()) =>
    web.sessionProviderCreate("antigravity", {
      requestId,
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
    tool(sessionId: string, toolCallId: string) {
      respond({
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "tool_call", toolCallId, status: "completed" },
        },
      });
    },
    replaceTrajectory(id: string, separateProcess = false) {
      const file = path.join(slotDir, "conversations", id + ".db");
      if (separateProcess) {
        const script = `const fs = require("node:fs"), file = process.argv[1];
          fs.renameSync(file, file + ".previous"); fs.copyFileSync(file + ".previous", file);`;
        const child = spawnSync(process.execPath, ["-e", script, file], { timeout: 2_000 });
        expect(child.status, child.stderr?.toString()).toBe(0);
      } else {
        renameSync(file, file + ".previous");
        copyFileSync(file + ".previous", file);
      }
      return () => renameSync(file + ".previous", file);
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
    holdNextPromptWrite: () => {
      const started = Promise.withResolvers<() => void>();
      holdPromptWrite = started.resolve;
      return started.promise;
    },
    holdNextClose: () => {
      const started = Promise.withResolvers<() => void>();
      holdClose = started.resolve;
      return started.promise;
    },
    holdNextLoad: () => {
      const started = Promise.withResolvers<(value?: unknown) => void>();
      holdLoad = started.resolve;
      return started.promise;
    },
    onNextClose: (close: typeof nextClose) => {
      nextClose = close;
    },
    skipNextResumeReply: () => {
      skipResumeReply = true;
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
        runtimeBootId: "",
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
    activeLease: () => readSharedSlotLease(data, path.join(home, ".gemini")),
    receipt: (requestId: string) => readControlReceipt(data, { requestId, deviceId }),
    done,
    live,
    reply,
    get web() {
      return web;
    },
    async restartAfterExit(retainOldActiveLease = false) {
      const previous = readSharedSlotLease(data, path.join(home, ".gemini"));
      expect(closeOwner?.()).toBe(true);
      await web.closeAsync();
      owner = undefined;
      if (retainOldActiveLease) {
        if (!previous?.process) throw new Error("expected an original process identity");
        // Simulate process-group exit before the old host persisted retirement.
        const db = openManagedLedger(data)!;
        try {
          expect(
            db
              .prepare(
                "UPDATE managed_shared_slot_leases SET state='active' WHERE lease_epoch=? AND slot_id=? AND state='retired'",
              )
              .run(previous.leaseEpoch, previous.slotId).changes,
          ).toBe(1);
        } finally {
          db.close();
        }
      }
      web = makeWeb();
    },
    nativeId,
    sessionForNative: (native: string) => store.sessions.id("antigravity", native),
    binding,
    readers,
    writes,
    publish,
    commitsAtPrompt,
    launches: () => launches,
    hasTrajectory: (id: string) => existsSync(path.join(slotDir, "conversations", id + ".db")),
  };
}

it.each(["running", "mixed", "approval"] as const)(
  "refuses a full shared owner before creating or sending (%s)",
  async (occupancy) => {
    const f = fixture();
    const a = await f.create();
    const b = await f.create();
    if (occupancy !== "running") await f.awaitApproval(a.sessionId, 901n);
    if (occupancy === "approval") await f.awaitApproval(b.sessionId, 902n);
    const third = randomUUID();
    f.reuseNextNativeId(third);
    const request = { requestId: randomUUID(), deviceId, workspaceId, prompt: "Third turn" };
    const create = () => f.web.sessionProviderCreate("antigravity", request);
    const refusal = {
      requestId: request.requestId,
      accepted: false,
      completed: false,
      controlOutcome: "not-dispatched",
      reason: "antigravity-capacity-busy",
    };
    const start = f.writes.length;
    expect(await create()).toMatchObject(refusal);
    expect(f.receipt(request.requestId)).toMatchObject({
      operation: "create",
      status: "not-dispatched",
      ack: refusal,
    });
    expect(f.writes.slice(start)).toEqual([]);
    expect(f.hasTrajectory(third)).toBe(false);
    await f.finishTurn(b.sessionId);
    const afterDrain = f.writes.length;
    expect(await create()).toMatchObject(refusal);
    expect(f.writes.slice(afterDrain)).toEqual([]);
    expect((await f.create()).accepted).toBe(true);
    expect(f.writes.filter(({ method }) => method === "session/new")).toHaveLength(3);
    expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(3);
  },
);

it("atomically holds the last shared seat across session creation and first prompt", async () => {
  const f = fixture();
  await f.create();
  const entered = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const create = AntigravityAcp.prototype.newSession;
  vi.spyOn(AntigravityAcp.prototype, "newSession").mockImplementationOnce(async function (
    this: AntigravityAcp,
    ...args
  ) {
    entered.resolve();
    await proceed.promise;
    return create.apply(this, args);
  });
  const first = f.create();
  try {
    await entered.promise;
    const before = f.writes.length;
    expect(await f.create()).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "antigravity-capacity-busy",
    });
    expect(f.writes.slice(before)).toEqual([]);
  } finally {
    proceed.resolve();
    await first;
  }
  expect(await first).toMatchObject({ accepted: true });
  expect(f.writes.filter(({ method }) => method === "session/new")).toHaveLength(2);
  expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(2);
});

it("expires a reserved create before session/new and lets a fresh request take that seat", async () => {
  const f = fixture();
  await f.create();
  const entered = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const create = AntigravityAcp.prototype.newSession;
  vi.spyOn(AntigravityAcp.prototype, "newSession").mockImplementationOnce(async function (
    this: AntigravityAcp,
    ...args
  ) {
    entered.resolve();
    await proceed.promise;
    return create.apply(this, args);
  });
  const first = f.create();
  await entered.promise;
  const seen = f.writes.length;
  const now = performance.now.bind(performance);
  const late = vi.spyOn(performance, "now").mockImplementation(() => now() + 20_001);
  try {
    proceed.resolve();
    expect(await first).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "operation-busy",
    });
    expect(f.writes.slice(seen)).toEqual([]);
  } finally {
    late.mockRestore();
  }
  expect(await f.create()).toMatchObject({ accepted: true });
  expect(f.writes.filter(({ method }) => method === "session/new")).toHaveLength(2);
  expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(2);
});

it("settles an expired first prompt as unsent and preserves the created session under the original request", async () => {
  const f = fixture();
  const nativeId = randomUUID();
  f.reuseNextNativeId(nativeId);
  const request = {
    requestId: randomUUID(),
    deviceId,
    workspaceId,
    prompt: "Expired first prompt",
  };
  const create = () => f.web.sessionProviderCreate("antigravity", request);
  const consume = AntigravityCreationCapacity.prototype.consumePrompt;
  vi.spyOn(AntigravityCreationCapacity.prototype, "consumePrompt").mockImplementationOnce(function (
    this: AntigravityCreationCapacity,
    ticket,
    ...rest
  ) {
    const elapsed = vi.spyOn(performance, "now").mockReturnValue(ticket.deadline + 1);
    try {
      return consume.call(this, ticket, ...rest);
    } finally {
      elapsed.mockRestore();
    }
  });
  const outcome = await create();
  expect(outcome).toMatchObject({
    accepted: false,
    completed: false,
    controlOutcome: "not-dispatched",
    reason: "session-busy",
    requestId: request.requestId,
    sessionId: expect.any(String),
  });
  expect(f.nativeId(outcome.sessionId)).toBe(nativeId);
  expect(f.binding(outcome.sessionId).status).toBe("active");
  expect(f.receipt(request.requestId)).toMatchObject({
    status: "not-dispatched",
    ack: { requestId: request.requestId, sessionId: outcome.sessionId, reason: "session-busy" },
  });
  expect(await create()).toEqual(outcome);
  expect(f.writes.filter(({ method }) => method === "session/new")).toHaveLength(1);
  expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(0);
  expect(await f.create()).toMatchObject({ accepted: true });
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
  // Delegation is checked again under the final write gate.
  expect(beforeDispatch).toHaveBeenCalledTimes(4);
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

it.each([false, true])(
  "protects an AGY first prompt with a lost receipt after host restart=%s",
  async (replaceHost) => {
    const f = fixture();
    const requestId = randomUUID();
    const ledger = openManagedLedger(f.web.dataDir, true)!;
    onTestFinished(() => ledger.close());
    ledger.exec(`CREATE TRIGGER fail_create_receipt BEFORE UPDATE OF result ON managed_commands
    WHEN NEW.request_id='${requestId}' BEGIN SELECT RAISE(ABORT,'create receipt unavailable'); END`);

    await expect(f.create(requestId)).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "unknown",
    });
    const prompts = f.writes.filter(({ method }) => method === "session/prompt");
    expect(prompts).toHaveLength(1);
    const nativeId = prompts[0]!.params.sessionId;
    const sessionId = f.sessionForNative(nativeId);
    const binding = f.binding(sessionId);
    const lease = f.activeLease();
    if (binding.status !== "active" || lease?.state !== "active")
      throw new Error("first prompt must have the original binding and lease");
    const command = ledger
      .prepare("SELECT session_id,phase,result,evidence FROM managed_commands WHERE request_id=?")
      .get(requestId)!;
    expect(command).toMatchObject({
      session_id: "antigravity-create:" + requestId,
      phase: "dispatched",
      result: null,
    });
    const live = await f.live(sessionId);
    expect(JSON.parse(String(command.evidence))).toMatchObject({
      agyCreateSessionId: sessionId,
      runtimeBootId: live.runtimeBootId,
      workspaceId,
      agySlot: {
        nativeId,
        hostInstanceId: lease.hostInstanceId,
        leaseEpoch: lease.leaseEpoch,
        bindingCreatedAt: binding.binding.createdAt,
        bindingHostId: lease.bindingHostId,
        slotId: lease.slotId,
      },
    });
    expect(
      hasUnaccountedAntigravityWork(
        { dataDir: f.web.dataDir, runtimeBootId: randomUUID() },
        { binding: binding.binding },
      ),
    ).toBe(true);
    const start = f.writes.length;
    if (replaceHost) await f.restartAfterExit();
    else expect(f.confirmExit()).toBe(true);
    const afterRestart = await f.live(sessionId);
    expect(afterRestart.runtimeBootId === live.runtimeBootId).toBe(!replaceHost);
    if (replaceHost)
      expect(afterRestart).toMatchObject({ status: "outcome-unknown", sendEnabled: false });
    await expect(f.create(requestId)).resolves.toMatchObject({ controlOutcome: "unknown" });
    await expect(sendDuringSharedReload(f, sessionId, afterRestart)).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "control-outcome-unconfirmed",
    });
    const launches = f.launches();
    // Starting a sibling could recover the uncertain old prompt before any ACP frame is sent.
    await expect(f.create()).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "control-outcome-unconfirmed",
    });
    expect(f.launches()).toBe(launches);
    expect(f.writes.slice(start)).toEqual([]);
  },
);

it("rechecks the entire reused slot after startup preparation and before spawning", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  await f.restartAfterExit();
  const live = await f.live(sessionId);
  // Model a previous host's late ledger evidence without assuming that its work stopped.
  const ledger = openManagedLedger(f.web.dataDir, true)!;
  onTestFinished(() => ledger.close());
  ledger
    .prepare(`UPDATE managed_commands SET evidence=json_set(evidence,'$.runtimeBootId',?)
    WHERE json_extract(evidence,'$.agyCreateSessionId')=?`)
    .run(live.runtimeBootId, sessionId);
  const original = AntigravityRecoveryLedger.prototype.submitWrite;
  const guarded = vi
    .spyOn(AntigravityRecoveryLedger.prototype, "submitWrite")
    .mockImplementationOnce(function <T>(this: AntigravityRecoveryLedger, check, write: () => T) {
      const oldRequestId = randomUUID();
      claimManagedCommand(
        f.web.dataDir,
        oldRequestId,
        sessionId,
        "during-native-preparation",
        deviceId,
        {
          operation: "send",
          executionMode: "antigravity-acp-managed",
          runtimeBootId: randomUUID(),
          workspaceId,
        },
      );
      dispatchManagedCommand(f.web.dataDir, oldRequestId);
      return original.call(this, check, write) as T;
    });
  const start = f.writes.length;
  const launches = f.launches();
  await expect(f.create()).resolves.toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "control-outcome-unconfirmed",
  });
  expect(guarded).toHaveBeenCalledTimes(1);
  expect(f.launches()).toBe(launches);
  expect(f.writes.slice(start)).toEqual([]);
});

it.each(["device", "epoch"] as const)(
  "rechecks a first prompt's exact command %s just before writing",
  async (changed) => {
    const f = fixture();
    const requestId = randomUUID();
    const ledger = openManagedLedger(f.web.dataDir, true)!;
    onTestFinished(() => ledger.close());
    const claim = ledger.prepare("SELECT * FROM managed_commands WHERE request_id=?");
    let changedClaim: ReturnType<typeof claim.get>;
    const submit = AntigravityRecoveryLedger.prototype.submitWrite;
    const guarded = vi
      .spyOn(AntigravityRecoveryLedger.prototype, "submitWrite")
      .mockImplementationOnce(submit)
      .mockImplementationOnce(function (this: AntigravityRecoveryLedger, check, write) {
        const evidence = ledger.prepare("SELECT phase FROM managed_commands WHERE request_id=?");
        expect(evidence.get(requestId)).toMatchObject({ phase: "dispatched" });
        ledger
          .prepare(
            changed === "device"
              ? "UPDATE managed_commands SET device_id='another-device' WHERE request_id=?"
              : "UPDATE managed_commands SET evidence=json_set(evidence,'$.agySlot.leaseEpoch',999) WHERE request_id=?",
          )
          .run(requestId);
        changedClaim = claim.get(requestId);
        return submit.call(this, check, write);
      });
    await expect(f.create(requestId)).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "unknown",
      reason: "control-outcome-unconfirmed",
    });
    expect(guarded).toHaveBeenCalledTimes(3);
    expect(f.writes.filter(({ method }) => method === "session/prompt")).toEqual([]);
    expect(claim.get(requestId)).toEqual(changedClaim);
  },
);

it.each(["device_id", "leaseEpoch"] as const)(
  "keeps a conflicting direct send claim out of the native stream (%s)",
  async (field) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const live = await f.live(sessionId);
    const requestId = randomUUID();
    const ledger = openManagedLedger(f.web.dataDir, true)!;
    onTestFinished(() => ledger.close());
    const claim = ledger.prepare("SELECT * FROM managed_commands WHERE request_id=?");
    let changedClaim: ReturnType<typeof claim.get>;
    const submit = AntigravityRecoveryLedger.prototype.submitWrite;
    vi.spyOn(AntigravityRecoveryLedger.prototype, "submitWrite").mockImplementationOnce(
      function (this: AntigravityRecoveryLedger, check, write) {
        expect(
          ledger.prepare("SELECT phase FROM managed_commands WHERE request_id=?").get(requestId),
        ).toMatchObject({ phase: "dispatched" });
        const sql =
          field === "device_id"
            ? "UPDATE managed_commands SET device_id='another-device' WHERE request_id=?"
            : "UPDATE managed_commands SET evidence=json_set(evidence,'$.agySlot.leaseEpoch',999) WHERE request_id=?";
        ledger.prepare(sql).run(requestId);
        changedClaim = claim.get(requestId);
        return submit.call(this, check, write);
      },
    );
    const before = f.writes.length;
    await expect(
      f.web.managedControl({
        operation: "send",
        sessionId,
        requestId,
        deviceId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        text: "Fixture direct send",
      }),
    ).resolves.toMatchObject({ accepted: false, controlOutcome: "unknown" });
    expect(f.writes.slice(before)).toEqual([]);
    expect(claim.get(requestId)).toEqual(changedClaim);
  },
);

it("does not send the first prompt if its original claim cannot be bound", async () => {
  const f = fixture();
  const ledger = openManagedLedger(f.web.dataDir, true)!;
  onTestFinished(() => ledger.close());
  ledger.exec(`CREATE TRIGGER fail_create_evidence BEFORE UPDATE OF evidence ON managed_commands
    WHEN OLD.session_id='antigravity-create:' || OLD.request_id
    BEGIN SELECT RAISE(ABORT,'create evidence unavailable'); END`);
  await expect(f.create()).resolves.toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
  });
  expect(f.writes.filter(({ method }) => method === "session/new")).toHaveLength(1);
  expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(0);
});

it.each(["same workspace", "unrelated workspace", "different known target", "prepared"] as const)(
  "scopes a legacy unfinished first prompt with %s evidence",
  async (scenario) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const binding = f.binding(sessionId);
    if (binding.status !== "active") throw new Error("fixture must be bound");
    const requestId = randomUUID();
    const dataDir = f.web.dataDir;
    claimManagedCommand(
      dataDir,
      requestId,
      "antigravity-create:" + requestId,
      "old create",
      deviceId,
      {
        operation: "create",
        runtimeBootId: randomUUID(),
        workspaceId: scenario === "unrelated workspace" ? "another-workspace" : workspaceId,
        executionMode: "antigravity-acp-managed",
        ...(scenario === "different known target" && { agyCreateSessionId: "another-session" }),
      },
    );
    if (scenario !== "prepared") dispatchManagedCommand(dataDir, requestId);
    expect(
      hasUnaccountedAntigravityWork(
        { dataDir, runtimeBootId: (await f.live(sessionId)).runtimeBootId },
        { binding: binding.binding },
      ),
    ).toBe(scenario === "same workspace");
  },
);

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

it.each(["before subscription", "after subscription"] as const)(
  "recovers automatically from a 110-second history blackout %s while the Worker stays live",
  async (when) => {
    const f = fixture();
    const { sessionId } = await f.create();
    const nativeId = f.nativeId(sessionId);
    const started = await f.live(sessionId);
    expect(started).toMatchObject({ status: "running", turnId: expect.any(String) });
    const originalBinding = f.binding(sessionId);
    const originalLease = f.activeLease();
    const writesBeforeRead = f.writes.map(({ method }) => method);
    let blocked = when === "before subscription";
    const nativeHistory = AntigravitySharedProcess.prototype.history;
    const reads = vi
      .spyOn(AntigravitySharedProcess.prototype, "history")
      .mockImplementation(function (this: AntigravitySharedProcess, target) {
        if (blocked && target.nativeId === nativeId)
          return Promise.reject(new Error("session-unavailable"));
        return nativeHistory.call(this, target);
      });
    const notify = vi.fn();
    vi.useFakeTimers({
      toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
    });
    const hub = new SessionStreamHub(
      started.runtimeBootId,
      async () => {
        const live = await f.live(sessionId);
        const project = (page: unknown) => snapshotHistoryFromPage(page, f.web.dataDir, sessionId);
        return {
          live,
          ...(await streamHistoryForLive(
            live,
            async () =>
              project(
                await f.web.request({
                  operation: "events",
                  sessionId,
                  cursor: null,
                  limit: 100,
                  retainCursor: false,
                }),
              ),
            project,
          )),
        };
      },
      notify,
    );
    onTestFinished(() => {
      hub.close();
      reads.mockRestore();
      vi.useRealTimers();
    });
    const desktopReady = vi.fn();
    const desktopError = vi.fn();
    if (when === "before subscription") {
      const bridge: DesktopConversationBridge = {
        request: vi.fn(),
        upload: vi.fn(),
        subscribe: (id, cursor) =>
          hub.subscribe(id, cursor) as ReturnType<DesktopConversationBridge["subscribe"]>,
        unsubscribe: async (id) => {
          hub.unsubscribe(id);
        },
        acknowledge: async () => {},
        onEvent: (receive) => {
          notify.mockImplementation(receive);
          return () => notify.mockReset();
        },
        onUnavailable: () => () => {},
        onControlChanged: () => () => {},
      };
      const stop = createDesktopConversationAdapter(() => bridge).stream(sessionId, {
        open: desktopReady,
        event: () => {},
        error: desktopError,
      });
      // Keep the simulated Desktop's reconnect loop active even while first
      // snapshot acquisition fails. Don't reopen the component to manufacture recovery.
      onTestFinished(stop);
      await vi.advanceTimersByTimeAsync(0);
      expect(desktopError).toHaveBeenCalledOnce();
    } else {
      await expect(hub.subscribe(sessionId)).resolves.toMatchObject({
        events: [{ type: "snapshot", payload: { live: { status: "running" } } }],
      });
      blocked = true;
    }
    const failuresBefore = reads.mock.calls.length;
    for (const elapsed of [20_000, 30_000, 60_000]) {
      await vi.advanceTimersByTimeAsync(elapsed);
      await expect(hub.subscribe(sessionId)).rejects.toThrow("session-unavailable");
      expect(await f.live(sessionId)).toMatchObject({ status: "running", turnId: started.turnId });
      expect(f.writes.map(({ method }) => method)).toEqual(writesBeforeRead);
      expect(f.launches()).toBe(1);
    }
    expect(reads.mock.calls.length - failuresBefore).toBeGreaterThanOrEqual(3);
    if (when === "before subscription") {
      expect(desktopError.mock.calls.length).toBeGreaterThan(3);
      expect(desktopReady).not.toHaveBeenCalled();
      expect(hub.hasSubscribers(sessionId)).toBe(false);
    } else
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "snapshot",
          payload: expect.objectContaining({
            live: expect.objectContaining({
              status: "outcome-unknown",
              reason: "session-unavailable",
            }),
          }),
        }),
      );
    expect(f.binding(sessionId)).toEqual(originalBinding);
    expect(f.activeLease()).toEqual(originalLease);

    // The synthetic fault lifts on its own. The same mounted view must recover
    // before any new subscribe, restart, close or prompt is attempted.
    blocked = false;
    notify.mockClear();
    const readsBeforeRecovery = reads.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads.mock.calls.length - readsBeforeRecovery).toBeGreaterThan(0);
    if (when === "before subscription") expect(desktopReady).toHaveBeenCalledOnce();
    else
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "snapshot",
          payload: expect.objectContaining({
            live: expect.objectContaining({ status: "running", turnId: started.turnId }),
          }),
        }),
      );
    expect(f.writes.map(({ method }) => method)).toEqual(writesBeforeRead);
    const stable = f.binding(sessionId);
    await f.finishTurn(sessionId);
    notify.mockClear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "snapshot",
        payload: expect.objectContaining({
          items: expect.arrayContaining([
            expect.objectContaining({ content: "Stored shared reply" }),
          ]),
        }),
      }),
    );
    expect(f.binding(sessionId)).toEqual(stable);
    expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(1);
    expect(f.launches()).toBe(1);
  },
);

async function expiredColdHistory(f = fixture()) {
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const nativeId = f.nativeId(sessionId);
  const binding = f.binding(sessionId);
  expect(f.confirmExit()).toBe(true);
  const neighbor = await f.create();
  const neighborId = f.nativeId(neighbor.sessionId);
  const neighborTurn = (await f.live(neighbor.sessionId)).turnId;
  const lease = f.activeLease();
  const targetWrites = () =>
    f.writes.filter(({ params }) => params.sessionId === nativeId).map(({ method }) => method);
  const started = targetWrites().length;
  const protectedWrites = () =>
    f.writes.filter(
      ({ method, params }) =>
        method === "session/prompt" ||
        (method?.startsWith("session/") && params.sessionId === neighborId),
    );
  const before = { protectedWrites: protectedWrites(), launches: f.launches() };
  const read = () => f.readers.events({ sessionId, limit: 10 });
  const held = f.holdNextLoad();
  const first = read().catch((error: unknown) => error);
  const late = await held;
  const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 20_000);
  try {
    f.reply(neighborId, "Neighbor continued during history timeout");
    expect(await first).toBeInstanceOf(Error);
  } finally {
    clock.mockRestore();
  }
  let pulse = 0;
  const pollNeighbor = async () => {
    const marker = `Neighbor continues ${++pulse}`;
    const progressed = Promise.withResolvers<void>();
    f.publish.mockImplementation((id, type, payload) => {
      if (id === neighbor.sessionId && type === "text-delta" && payload.text === marker)
        progressed.resolve();
    });
    f.reply(neighborId, marker);
    await progressed.promise;
  };
  const verifyNeighbor = async () => {
    expect(await f.live(neighbor.sessionId)).toMatchObject({
      status: "running",
      turnId: neighborTurn,
    });
    expect(f.binding(sessionId)).toEqual(binding);
    expect(f.activeLease()).toEqual(lease);
    expect(f.launches()).toBe(before.launches);
    expect(protectedWrites()).toEqual(before.protectedWrites);
  };
  if (binding.status !== "active") throw new Error("fixture has no binding");
  const attempts = () =>
    new AntigravityRecoveryLedger(f.web.dataDir)
      .list({ bindingHostId: binding.binding.hostId })
      .entries.flatMap(({ attempts }) => attempts.map(({ status }) => status));
  return {
    f,
    sessionId,
    nativeId,
    read,
    late,
    pollNeighbor,
    verifyNeighbor,
    lease,
    attempts,
    writes: () => targetWrites().slice(started),
  };
}

it("can read a cold target again after its first native history load times out on a healthy shared root", async () => {
  const { f, sessionId, read, late, pollNeighbor, verifyNeighbor, attempts, writes } =
    await expiredColdHistory();
  for (let retry = 0; retry < 3; retry++)
    await expect(read()).rejects.toThrow("session-unavailable");
  expect(writes()).toEqual(["session/load"]);
  expect(attempts()).toEqual([]);
  late(null);
  await pollNeighbor();
  await expect(read()).rejects.toThrow("session-unavailable");
  expect(writes()).toEqual(["session/load"]);
  // Once the mounted subscriber has hit closing, wait for its own retry loop.
  // The late success settles the old RPC but is never published as history.
  vi.useFakeTimers({
    toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
  });
  const jitter = vi.spyOn(Math, "random").mockReturnValue(0);
  const notify = vi.fn();
  const hub = new SessionStreamHub(
    (await f.live(sessionId)).runtimeBootId,
    async () => ({
      live: await f.live(sessionId),
      ...snapshotHistoryFromPage(await read(), f.web.dataDir, sessionId),
    }),
    notify,
  );
  const received = vi.fn();
  const connected = vi.fn();
  const disconnected = vi.fn();
  const bridge: DesktopConversationBridge = {
    request: vi.fn(),
    upload: vi.fn(),
    subscribe: (id, cursor) =>
      hub.subscribe(id, cursor) as ReturnType<DesktopConversationBridge["subscribe"]>,
    unsubscribe: async (id) => {
      hub.unsubscribe(id);
    },
    acknowledge: async () => {},
    onEvent: (receive) => {
      notify.mockImplementation(receive);
      return () => notify.mockReset();
    },
    onUnavailable: () => () => {},
    onControlChanged: () => () => {},
  };
  const stop = createDesktopConversationAdapter(() => bridge).stream(sessionId, {
    open: connected,
    event: received,
    error: disconnected,
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(disconnected).toHaveBeenCalledOnce();
    expect(connected).not.toHaveBeenCalled();
    late();
    await pollNeighbor();
    f.onNextClose(() => {
      expect(attempts()).toEqual(["reserved"]);
      return true;
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(connected).toHaveBeenCalledOnce();
    expect(received).toHaveBeenCalledWith(
      "session-event",
      expect.stringContaining("Stored shared reply"),
      expect.any(String),
    );
    expect(JSON.stringify(received.mock.calls)).not.toContain("Unconfirmed replay");
    expect(writes()).toEqual(["session/load", "session/close", "session/load", "session/close"]);
    expect(attempts()).toEqual(["closed"]);
  } finally {
    stop();
    hub.close();
    jitter.mockRestore();
    vi.useRealTimers();
  }
  await verifyNeighbor();
});

it.each([
  "ledger unavailable",
  "different database",
  "writer present",
  "target dispatched",
  "close unconfirmed",
  "late close, ledger unavailable",
] as const)("rechecks a timed-out cold history load when %s", async (scenario) => {
  const { f, nativeId, sessionId, read, late, pollNeighbor, verifyNeighbor, attempts, writes } =
    await expiredColdHistory();
  late();
  await pollNeighbor();
  if (scenario === "ledger unavailable")
    vi.spyOn(AntigravityRecoveryLedger.prototype, "reserve").mockImplementationOnce(() => {
      throw new Error("injected ledger error");
    });
  if (scenario === "different database") f.replaceTrajectory(nativeId);
  if (scenario === "writer present")
    vi.mocked(f.readers.antigravityWriter.sharedRefusal).mockResolvedValue(
      "session-open-elsewhere",
    );
  if (scenario === "target dispatched") {
    const request = randomUUID();
    claimManagedCommand(f.web.dataDir, request, sessionId, "held cold target", deviceId, {
      operation: "send",
    });
    dispatchManagedCommand(f.web.dataDir, request);
  }
  if (scenario === "close unconfirmed" || scenario === "late close, ledger unavailable") {
    const held = f.holdNextClose();
    const reading = read().catch((error: unknown) => error);
    const confirm = await Promise.race([
      held,
      reading.then((error) => {
        throw new Error("Read completed before close was sent", { cause: error });
      }),
    ]);
    const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 20_000);
    try {
      f.reply(nativeId, "Expired history frame");
      expect(await reading).toBeInstanceOf(Error);
    } finally {
      clock.mockRestore();
    }
    expect(attempts()).toEqual(["unknown"]);
    await expect(read()).rejects.toThrow("control-outcome-unconfirmed");
    expect(writes()).toEqual(["session/load", "session/close"]);
    if (scenario === "late close, ledger unavailable")
      vi.spyOn(AntigravityRecoveryLedger.prototype, "settle").mockImplementationOnce(() => false);
    confirm();
    await pollNeighbor();
    if (scenario === "late close, ledger unavailable") {
      await expect(read()).rejects.toThrow("control-outcome-unconfirmed");
      expect(attempts()).toEqual(["unknown"]);
      expect(writes()).toEqual(["session/load", "session/close"]);
    } else {
      expect(attempts()).toEqual(["closed"]);
      await expect(read()).resolves.toMatchObject({
        events: [{ kind: "agent-message", content: "Stored shared reply" }],
      });
      expect(writes()).toEqual(["session/load", "session/close", "session/load", "session/close"]);
    }
  } else {
    await expect(read()).rejects.toThrow(
      {
        "ledger unavailable": "control-outcome-unconfirmed",
        "different database": "session-unavailable",
        "writer present": "session-open-elsewhere",
        "target dispatched": "control-outcome-unconfirmed",
      }[scenario],
    );
    expect(attempts()).toEqual([]);
    expect(writes()).toEqual(["session/load"]);
  }
  await verifyNeighbor();
});

it.each(["database", "lease", "writer", "dispatched"] as const)(
  "keeps cold history fenced after the repair close confirms with a changed %s",
  async (changed) => {
    const {
      f,
      sessionId,
      nativeId,
      lease,
      read,
      late,
      pollNeighbor,
      verifyNeighbor,
      attempts,
      writes,
    } = await expiredColdHistory();
    late();
    await pollNeighbor();
    const held = f.holdNextClose();
    const reading = read().catch((error: unknown) => error);
    const confirm = await held;
    let restore: (() => unknown) | undefined;
    if (changed === "database") restore = f.replaceTrajectory(nativeId);
    if (changed === "lease") {
      if (lease?.state !== "active") throw new Error("fixture lease is not active");
      expect(retireSharedSlotLease(f.web.dataDir, lease)).toBe(true);
    }
    if (changed === "writer") {
      const writer = vi.mocked(f.readers.antigravityWriter.sharedRefusal);
      writer.mockResolvedValue("session-open-elsewhere");
      restore = () => writer.mockResolvedValue(null);
    }
    if (changed === "dispatched") {
      const request = randomUUID();
      claimManagedCommand(f.web.dataDir, request, sessionId, "held after close", deviceId, {
        operation: "send",
      });
      dispatchManagedCommand(f.web.dataDir, request);
      restore = () =>
        finishManagedCommand(f.web.dataDir, request, {
          accepted: false,
          completed: false,
          controlOutcome: "not-dispatched",
        });
    }
    confirm();
    const first = await reading;
    expect(first).toBeInstanceOf(Error);
    for (let retry = 0; retry < 3; retry++) await expect(read()).rejects.toThrow();
    expect(writes()).toEqual(["session/load", "session/close"]);
    expect(attempts()).toEqual(["closed"]);
    if (restore) {
      restore();
      await expect(read()).resolves.toMatchObject({
        events: [{ kind: "agent-message", content: "Stored shared reply" }],
      });
      expect(writes()).toEqual(["session/load", "session/close", "session/load", "session/close"]);
      expect(attempts()).toEqual(["closed"]);
      await verifyNeighbor();
    }
  },
);

it.each(["database", "lease", "dispatched"] as const)(
  "does not write a cold repair close when %s changes after reserving it",
  async (changed) => {
    const { f, sessionId, nativeId, lease, read, late, pollNeighbor, attempts, writes } =
      await expiredColdHistory();
    late();
    await pollNeighbor();
    const reserve = AntigravityRecoveryLedger.prototype.reserve;
    vi.spyOn(AntigravityRecoveryLedger.prototype, "reserve").mockImplementationOnce(function (
      this: AntigravityRecoveryLedger,
      ...args: Parameters<typeof reserve>
    ) {
      const held = reserve.apply(this, args);
      expect(held.status).toBe("reserved");
      if (changed === "database") f.replaceTrajectory(nativeId);
      if (changed === "lease") {
        if (lease?.state !== "active") throw new Error("fixture lease is not active");
        expect(retireSharedSlotLease(f.web.dataDir, lease)).toBe(true);
      }
      if (changed === "dispatched") {
        const request = randomUUID();
        claimManagedCommand(f.web.dataDir, request, sessionId, "held before close", deviceId, {
          operation: "send",
        });
        dispatchManagedCommand(f.web.dataDir, request);
      }
      return held;
    });
    for (let retry = 0; retry < 3; retry++) await expect(read()).rejects.toThrow();
    expect(writes()).toEqual(["session/load"]);
    expect(attempts()).toEqual(["not-started"]);
    await pollNeighbor();
  },
);

it("does not publish a recovered history page after the lease is retired during the final close", async () => {
  const { f, lease, read, late, pollNeighbor, attempts, writes } = await expiredColdHistory();
  late();
  await pollNeighbor();
  const held = f.holdNextLoad();
  const reading = read().catch((error: unknown) => error);
  const loaded = await held;
  const closing = f.holdNextClose();
  loaded();
  const confirm = await closing;
  if (lease?.state !== "active") throw new Error("fixture lease is not active");
  expect(retireSharedSlotLease(f.web.dataDir, lease)).toBe(true);
  confirm();
  expect(await reading).toBeInstanceOf(Error);
  await expect(read()).rejects.toThrow();
  expect(writes()).toEqual(["session/load", "session/close", "session/load", "session/close"]);
  expect(attempts()).toEqual(["closed"]);
  await pollNeighbor();
});

it("keeps the original source when a completed recovery load cannot write its cleanup close", async () => {
  const { f, nativeId, read, late, pollNeighbor, verifyNeighbor, attempts, writes } =
    await expiredColdHistory();
  late();
  await pollNeighbor();
  const started = f.holdNextLoad();
  const reading = read().catch((error: unknown) => error);
  const loaded = await started;
  const restore = f.replaceTrajectory(nativeId);
  loaded();
  expect(await reading).toBeInstanceOf(Error);
  for (let retry = 0; retry < 3; retry++) await expect(read()).rejects.toThrow();
  expect(writes()).toEqual(["session/load", "session/close", "session/load"]);
  restore();
  await expect(read()).resolves.toMatchObject({
    events: [{ kind: "agent-message", content: "Stored shared reply" }],
  });
  expect(writes()).toEqual([
    "session/load",
    "session/close",
    "session/load",
    "session/close",
    "session/load",
    "session/close",
  ]);
  expect(attempts()).toEqual(["closed"]);
  await verifyNeighbor();
});

it("does not renew an unwritten cold repair on another history read", async () => {
  const { read, late, pollNeighbor, verifyNeighbor, attempts, writes } = await expiredColdHistory();
  late();
  await pollNeighbor();
  const clock = vi.spyOn(performance, "now");
  const reserve = AntigravityRecoveryLedger.prototype.reserve;
  vi.spyOn(AntigravityRecoveryLedger.prototype, "reserve").mockImplementationOnce(function (
    this: AntigravityRecoveryLedger,
    ...args: Parameters<typeof reserve>
  ) {
    const held = reserve.apply(this, args);
    expect(held.status).toBe("reserved");
    clock.mockReturnValue(performance.now() + 20_000);
    return held;
  });
  let failure;
  try {
    failure = await read().catch((error: unknown) => error);
  } finally {
    clock.mockRestore();
  }
  expect(writes()).toEqual(["session/load"]);
  expect(failure).toMatchObject({ message: "operation-busy" });
  expect(attempts()).toEqual(["not-started"]);
  for (let retry = 0; retry < 3; retry++)
    await expect(read()).rejects.toThrow("control-outcome-unconfirmed");
  expect(writes()).toEqual(["session/load"]);
  expect(attempts()).toEqual(["not-started"]);
  await verifyNeighbor();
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
    expect(revalidate).toHaveBeenCalledTimes(revoked ? 0 : 4);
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
  expect(revalidate).toHaveBeenCalledTimes(4);
  expect(
    f.writes
      .filter(({ method }) => method === "session/prompt")
      .map(({ params }) => params.sessionId),
  ).toEqual([f.nativeId(a.sessionId), bId, bId]);
  expect(f.launches()).toBe(1);
});

function sendDuringSharedReload(
  f: ReturnType<typeof fixture>,
  sessionId: string,
  live: { runtimeBootId: string; revision: number },
  beforeWorkerDispatch = () => {},
) {
  return f.web.managedControl(
    {
      operation: "send",
      sessionId,
      requestId: randomUUID(),
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      text: "New authorized task after the old turn",
    },
    false,
    { delegated: true, beforeWorkerDispatch },
  );
}

it.each(["history", "web events"] as const)(
  "does not let %s detach a session with a reserved send",
  async (source) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const live = await f.live(sessionId);
    const granted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const reserve = AntigravitySharedProcess.prototype.reserveSend;
    vi.spyOn(AntigravitySharedProcess.prototype, "reserveSend").mockImplementationOnce(
      async function (this: AntigravitySharedProcess, ...args: Parameters<typeof reserve>) {
        const seat = await reserve.apply(this, args);
        granted.resolve();
        await release.promise;
        return seat;
      },
    );
    const start = f.writes.length;
    const sending = sendDuringSharedReload(f, sessionId, live);
    await granted.promise;
    const read = () =>
      source === "history"
        ? f.readers.events({ sessionId, limit: 10 })
        : f.web.request({ operation: "events", sessionId, cursor: null, limit: 10 });
    try {
      await expect(read()).rejects.toThrow("operation-busy");
      expect(f.writes.slice(start)).toEqual([]);
    } finally {
      release.resolve();
      await sending;
    }
    await expect(sending).resolves.toMatchObject({ accepted: true });
    expect(f.writes.slice(start).map(({ method }) => method)).toEqual(["session/prompt"]);
    await f.finishTurn(sessionId);
  },
);

it.each(["paused", "authorization"] as const)(
  "checks %s before recording a full shared owner refusal",
  async (blocked) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const a = await f.create();
    const b = await f.create();
    const state = await f.live(sessionId);
    if (blocked === "paused") {
      await expect(
        f.web.managedControl({
          operation: "queue-pause",
          sessionId,
          requestId: randomUUID(),
          deviceId,
          runtimeBootId: state.runtimeBootId,
          expectedRevision: state.revision,
          experimentalEnabled: true,
        }),
      ).resolves.toMatchObject({ accepted: true });
    }
    const live = await f.live(sessionId);
    const reject = vi.fn(() => {
      if (blocked === "authorization") throw new Error("access_changed");
    });
    const start = f.writes.length;
    await expect(sendDuringSharedReload(f, sessionId, live, reject)).resolves.toMatchObject({
      controlOutcome: "not-dispatched",
      reason: blocked === "paused" ? "session-busy" : "access_changed",
    });
    expect(reject).toHaveBeenCalled();
    expect(f.writes.slice(start)).toEqual([]);
    expect(await f.live(a.sessionId)).toMatchObject({ status: "running" });
    expect(await f.live(b.sessionId)).toMatchObject({ status: "running" });
  },
);

it.each(["running", "mixed", "approval"] as const)(
  "rejects a full owner before detaching the idle Worker or spending its recovery budget (%s)",
  async (occupancy) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const binding = f.binding(sessionId);
    if (binding.status !== "active") throw new Error("fixture has no binding");
    const readAttempts = () =>
      new AntigravityRecoveryLedger(f.web.dataDir)
        .list({ bindingHostId: binding.binding.hostId })
        .entries.flatMap(({ attempts }) => attempts.map(({ status }) => status));
    const a = await f.create();
    const b = await f.create();
    if (occupancy !== "running") await f.awaitApproval(b.sessionId, 901n);
    if (occupancy === "approval") await f.awaitApproval(a.sessionId, 902n);
    const nativeId = f.nativeId(sessionId);
    const before = f.writes.length;
    const live = await f.live(sessionId);
    const request = {
      operation: "send",
      sessionId,
      requestId: randomUUID(),
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      text: "Do not reload while both neighbors occupy the slots",
    };
    const dispatch = (value: typeof request) =>
      f.web.managedControl(value, false, { delegated: true });
    for (let attempt = 0; attempt < 3; attempt++) {
      f.appendTrajectory(nativeId);
      request.requestId = randomUUID();
      await expect(dispatch(request)).resolves.toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "antigravity-capacity-busy",
      });
      expect(f.writes.slice(before)).toEqual([]);
      expect(readAttempts()).toEqual([]);
    }
    expect(await f.live(a.sessionId)).toMatchObject({
      status: occupancy === "approval" ? "waiting-approval" : "running",
    });
    expect(await f.live(b.sessionId)).toMatchObject({
      status: occupancy === "running" ? "running" : "waiting-approval",
    });
    if (occupancy !== "running") {
      const approval = await f.live(b.sessionId);
      await expect(
        f.web.managedControl({
          operation: "approve",
          sessionId: b.sessionId,
          requestId: randomUUID(),
          runtimeBootId: approval.runtimeBootId,
          expectedRevision: approval.revision,
          turnId: approval.turnId,
          approvalId: "901",
          decision: "deny",
          experimentalEnabled: true,
          deviceId,
        }),
      ).resolves.toMatchObject({ accepted: true });
    }
    await f.finishTurn(b.sessionId);
    const afterRelease = f.writes.length;
    await expect(dispatch(request)).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "antigravity-capacity-busy",
    });
    expect(f.writes.slice(afterRelease)).toEqual([]);
    await expect(dispatch({ ...request, requestId: randomUUID() })).resolves.toMatchObject({
      accepted: true,
    });
    expect(
      f.writes
        .slice(afterRelease)
        .filter(({ method }) => method !== "session/set_config_option")
        .map(({ method }) => method),
    ).toEqual(["session/close", "session/resume", "session/prompt"]);
    expect(readAttempts()).toEqual(["confirmed"]);
    await f.finishTurn(sessionId);
  },
);

it("reloads the same shared database after the old reference flushes on close", async () => {
  const f = fixture();
  const neighbor = await f.create();
  const { sessionId } = await f.create();
  const nativeId = f.nativeId(sessionId);
  const originalBinding = f.binding(sessionId);
  await f.finishTurn(sessionId);
  f.appendTrajectory(nativeId);
  const live = await f.web.projectAgentWorkerSendLive(sessionId);
  f.onNextClose((id) => {
    expect(id).toBe(nativeId);
    f.appendTrajectory(id);
    return true;
  });
  const start = f.writes.length;
  const result = await sendDuringSharedReload(f, sessionId, {
    runtimeBootId: String(live.runtimeBootId),
    revision: Number(live.revision),
  });
  expect(result, JSON.stringify(result)).toMatchObject({ accepted: true, completed: false });
  expect(
    f.writes
      .slice(start)
      .filter(({ method }) => method !== "session/set_config_option")
      .map(({ method, params }) => [method, params.sessionId]),
  ).toEqual([
    ["session/close", nativeId],
    ["session/resume", nativeId],
    ["session/prompt", nativeId],
  ]);
  expect(f.binding(sessionId)).toEqual(originalBinding);
  expect(await f.live(neighbor.sessionId)).toMatchObject({ status: "running" });
  expect(f.launches()).toBe(1);
  await f.finishTurn(sessionId);
  await f.finishTurn(neighbor.sessionId);
});

it.each([
  "physical replacement",
  "writer arrives",
  "authorization revoked",
  "close unconfirmed",
] as const)("does not attach or write after %s during shared reload", async (failure) => {
  const f = fixture();
  const { sessionId } = await f.create();
  const nativeId = f.nativeId(sessionId);
  await f.finishTurn(sessionId);
  f.appendTrajectory(nativeId);
  const live = await f.live(sessionId);
  let authorized = true;
  f.onNextClose((id) => {
    if (failure === "physical replacement") f.replaceTrajectory(id);
    if (failure === "writer arrives")
      vi.mocked(f.readers.antigravityWriter.sharedRefusal).mockResolvedValue(
        "session-open-elsewhere",
      );
    if (failure === "authorization revoked") authorized = false;
    return failure !== "close unconfirmed";
  });
  const start = f.writes.length;
  await expect(
    sendDuringSharedReload(f, sessionId, live, () => {
      if (!authorized) throw new Error("authorization-changed");
    }),
  ).resolves.toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
  });
  expect(f.writes.slice(start).map(({ method }) => method)).toEqual(["session/close"]);
  expect(f.launches()).toBe(1);
  if (failure === "close unconfirmed") {
    const blocked = await f.live(sessionId);
    expect(blocked).toMatchObject({ status: "outcome-unknown", sendEnabled: false });
    await expect(sendDuringSharedReload(f, sessionId, blocked)).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "control-outcome-unconfirmed",
    });
    const beforeRestart = vi.fn();
    await expect(
      f.web.sessionProviders.restartWorker(
        "antigravity",
        {
          sessionId,
          workspaceId,
          deviceId,
          requestId: randomUUID(),
          runtimeBootId: blocked.runtimeBootId,
          expectedRevision: blocked.revision,
          turnId: blocked.turnId,
          experimentalEnabled: true,
        },
        beforeRestart,
      ),
    ).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "control-outcome-unconfirmed",
    });
    expect(beforeRestart).not.toHaveBeenCalled();
    const history = await readSessionHistory(() =>
      f.readers.events({ sessionId, limit: 10 }),
    ).catch((error: unknown) => error);
    expect(f.writes.slice(start).map(({ method }) => method)).toEqual(["session/close"]);
    expect(history).toBeInstanceOf(Error);
  }
});

it.each(["database", "lease", "dispatched", "authorization", "send ticket expires"] as const)(
  "does not write a resident repair close when %s changes after reserving it",
  async (changed) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const nativeId = f.nativeId(sessionId);
    const binding = f.binding(sessionId);
    if (binding.status !== "active") throw new Error("fixture binding is not active");
    const lease = f.activeLease();
    f.appendTrajectory(nativeId);
    const live = await f.live(sessionId);
    const start = f.writes.length;
    let authorized = true;
    const now = performance.now();
    const clock = vi.spyOn(performance, "now").mockReturnValue(now);
    const reserveSend = AntigravitySharedProcess.prototype.reserveSend;
    let ticketDeadline = Infinity;
    vi.spyOn(AntigravitySharedProcess.prototype, "reserveSend").mockImplementationOnce(
      async function (this: AntigravitySharedProcess, ...args: Parameters<typeof reserveSend>) {
        const held = await reserveSend.apply(this, args);
        ticketDeadline = held.ticket.deadline;
        if (changed === "send ticket expires") clock.mockReturnValue(ticketDeadline - 1);
        return held;
      },
    );
    const reserve = AntigravityRecoveryLedger.prototype.reserve;
    vi.spyOn(AntigravityRecoveryLedger.prototype, "reserve").mockImplementationOnce(function (
      this: AntigravityRecoveryLedger,
      ...args: Parameters<typeof reserve>
    ) {
      const held = reserve.apply(this, args);
      expect(held.status).toBe("reserved");
      if (changed === "database") f.replaceTrajectory(nativeId);
      if (changed === "lease") {
        if (lease?.state !== "active") throw new Error("fixture lease is not active");
        expect(retireSharedSlotLease(f.web.dataDir, lease)).toBe(true);
      }
      if (changed === "dispatched") {
        const request = randomUUID();
        claimManagedCommand(f.web.dataDir, request, sessionId, "held before close", deviceId, {
          operation: "send",
        });
        dispatchManagedCommand(f.web.dataDir, request);
      }
      if (changed === "authorization") authorized = false;
      if (changed === "send ticket expires") clock.mockReturnValue(ticketDeadline);
      return held;
    });
    try {
      await expect(
        sendDuringSharedReload(f, sessionId, live, () => {
          if (!authorized) throw new Error("authorization-changed");
        }),
      ).resolves.toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
    } finally {
      clock.mockRestore();
    }
    expect(f.writes.slice(start)).toEqual([]);
    expect(
      new AntigravityRecoveryLedger(f.web.dataDir)
        .list({ bindingHostId: binding.binding.hostId })
        .entries.flatMap(({ attempts }) => attempts.map(({ status }) => status)),
    ).toEqual(["not-started"]);
  },
);

it.each(["authorization", "ledger"] as const)(
  "does not write a repair close when the send ticket expires during final %s",
  async (phase) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    f.appendTrajectory(f.nativeId(sessionId));
    const live = await f.live(sessionId);
    const binding = f.binding(sessionId);
    if (binding.status !== "active") throw new Error("fixture binding is not active");
    const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now());
    const reserveSend = AntigravitySharedProcess.prototype.reserveSend;
    let deadline = Infinity;
    vi.spyOn(AntigravitySharedProcess.prototype, "reserveSend").mockImplementationOnce(
      async function (this: AntigravitySharedProcess, ...args: Parameters<typeof reserveSend>) {
        const held = await reserveSend.apply(this, args);
        deadline = held.ticket.deadline;
        clock.mockReturnValue(deadline - 1);
        return held;
      },
    );
    const reserve = AntigravityRecoveryLedger.prototype.reserve;
    let reserved = false;
    vi.spyOn(AntigravityRecoveryLedger.prototype, "reserve").mockImplementationOnce(function (
      this: AntigravityRecoveryLedger,
      ...args: Parameters<typeof reserve>
    ) {
      const result = reserve.apply(this, args);
      reserved = result.status === "reserved";
      return result;
    });
    const pending = AntigravityRecoveryLedger.prototype.pendingForBinding;
    vi.spyOn(AntigravityRecoveryLedger.prototype, "pendingForBinding").mockImplementation(function (
      this: AntigravityRecoveryLedger,
      ...args: Parameters<typeof pending>
    ) {
      const result = pending.apply(this, args);
      if (args[1] && phase === "ledger") clock.mockReturnValue(deadline);
      return result;
    });
    const start = f.writes.length;
    try {
      await expect(
        sendDuringSharedReload(f, sessionId, live, () => {
          if (reserved && phase === "authorization") clock.mockReturnValue(deadline);
        }),
      ).resolves.toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "operation-busy",
      });
    } finally {
      clock.mockRestore();
    }
    expect(reserved).toBe(true);
    expect(f.writes.slice(start)).toEqual([]);
    expect(
      new AntigravityRecoveryLedger(f.web.dataDir)
        .list({ bindingHostId: binding.binding.hostId })
        .entries.flatMap(({ attempts }) => attempts.map(({ status }) => status)),
    ).toEqual(["not-started"]);
  },
);

const competingLedgerWriter = `
  const { DatabaseSync } = require("node:sqlite");
  const [data, kind, sessionId] = process.argv.slice(1);
  const db = new DatabaseSync(require("node:path").join(data, "codex-managed", "executions.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
    if (kind === "probe") {
      db.exec("ROLLBACK");
    } else {
      const changed = kind === "lease"
        ? db.prepare("UPDATE managed_shared_slot_leases SET state='retired' WHERE state='active'").run()
        : db.prepare("INSERT INTO managed_commands(request_id,session_id,fingerprint,phase) VALUES('competing',?,?,?)").run(sessionId, "fixture", kind === "prepared" ? "prepared" : "dispatched");
      if (changed.changes !== 1) process.exit(2);
      db.exec("COMMIT");
    }
    process.stdout.write("available");
  } catch (error) {
    if (error.errcode !== 5) throw error;
    process.stdout.write("locked");
  } finally {
    db.close();
  }
`;

it.each(["cold", "resident"] as const)(
  "keeps the ledger writer locked through the %s close submission",
  async (kind) => {
    // Process startup is not the deadline under test. The history fixture
    // still expires its original load with the controlled clock.
    const f = fixture(false, false, undefined, 5_000);
    const history = kind === "cold" ? await expiredColdHistory(f) : undefined;
    const sessionId = history?.sessionId ?? (await f.create()).sessionId;
    if (history) {
      history.late();
      await history.pollNeighbor();
    } else {
      await f.finishTurn(sessionId);
      f.appendTrajectory(f.nativeId(sessionId));
    }
    const live = await f.live(sessionId);
    const pending = AntigravityRecoveryLedger.prototype.pendingForBinding;
    const competing = (operation: "lease" | "command" | "probe") => {
      const child = spawnSync(
        process.execPath,
        ["-e", competingLedgerWriter, f.web.dataDir, operation, sessionId],
        { encoding: "utf8", timeout: 2_000 },
      );
      expect(child.status, child.stderr || child.error?.message).toBe(0);
      return child.stdout;
    };
    let duringLookup: string | undefined;
    let duringSubmit: string | undefined;
    vi.spyOn(AntigravityRecoveryLedger.prototype, "pendingForBinding").mockImplementation(function (
      this: AntigravityRecoveryLedger,
      ...args: Parameters<typeof pending>
    ) {
      const result = pending.apply(this, args);
      if (args[1]) duringLookup = competing("command");
      return result;
    });
    f.onNextClose(() => {
      duringSubmit = competing("lease");
      return true;
    });
    const held = f.holdNextClose();
    const result = history ? history.read() : sendDuringSharedReload(f, sessionId, live);
    const confirm = await Promise.race([
      held,
      result.then(() => {
        throw new Error("Close was not submitted");
      }),
    ]);
    try {
      expect(duringLookup).toBe("locked");
      expect(duringSubmit).toBe("locked");
      expect(competing("probe")).toBe("available");
    } finally {
      confirm();
      await result.catch(() => undefined);
    }
    if (history) {
      await expect(result).resolves.toMatchObject({ events: [{ kind: "agent-message" }] });
      await history.verifyNeighbor();
    } else {
      await expect(result).resolves.toMatchObject({ accepted: true });
      await f.finishTurn(sessionId);
    }
  },
);

it.each(["cold", "resident"] as const)(
  "refuses the %s close when another process replaces the database during the ticket lookup",
  async (kind) => {
    // Process startup is not the deadline under test. The history fixture
    // still expires its original load with the controlled clock.
    const f = fixture(false, false, undefined, 5_000);
    const history = kind === "cold" ? await expiredColdHistory(f) : undefined;
    const sessionId = history?.sessionId ?? (await f.create()).sessionId;
    if (history) {
      history.late();
      await history.pollNeighbor();
    } else {
      await f.finishTurn(sessionId);
      f.appendTrajectory(f.nativeId(sessionId));
    }
    const live = await f.live(sessionId);
    const pending = AntigravityRecoveryLedger.prototype.pendingForBinding;
    let replaced = false;
    vi.spyOn(AntigravityRecoveryLedger.prototype, "pendingForBinding").mockImplementation(function (
      this: AntigravityRecoveryLedger,
      ...args: Parameters<typeof pending>
    ) {
      const result = pending.apply(this, args);
      if (args[1] && !replaced) {
        f.replaceTrajectory(f.nativeId(sessionId), true);
        replaced = true;
      }
      return result;
    });
    const start = f.writes.length;
    if (history) await expect(history.read()).rejects.toThrow("session-unavailable");
    else
      await expect(sendDuringSharedReload(f, sessionId, live)).resolves.toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
      });
    expect(replaced).toBe(true);
    expect(f.writes.slice(start)).toEqual([]);
    if (history) {
      expect(history.writes()).toEqual(["session/load"]);
      expect(history.attempts()).toEqual(["not-started"]);
      await history.pollNeighbor();
    }
  },
);

function competingRecoveryWrite(
  f: ReturnType<typeof fixture>,
  sessionId: string,
  operation: "lease" | "prepared" | "dispatched",
) {
  const child = spawnSync(
    process.execPath,
    ["-e", competingLedgerWriter, f.web.dataDir, operation, sessionId],
    { encoding: "utf8", timeout: 2_000 },
  );
  expect(child.status, child.stderr || child.error?.message).toBe(0);
  return child.stdout;
}

it.each(["prepared", "dispatched"] as const)(
  "does not reconnect the resident after another %s command arrives during the close",
  async (phase) => {
    const f = fixture(false, false, undefined, 5_000);
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const neighbor = await f.create();
    f.appendTrajectory(f.nativeId(sessionId));
    const live = await f.live(sessionId);
    const start = f.writes.length;
    const close = f.holdNextClose();
    const sending = sendDuringSharedReload(f, sessionId, live);
    const confirm = await Promise.race([
      close,
      sending.then(() => {
        throw new Error("Close was not submitted");
      }),
    ]);
    try {
      expect(competingRecoveryWrite(f, sessionId, phase)).toBe("available");
    } finally {
      confirm();
    }
    await expect(sending).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "control-outcome-unconfirmed",
    });
    expect(f.writes.slice(start).map(({ method }) => method)).toEqual(["session/close"]);
    expect(await f.live(neighbor.sessionId)).toMatchObject({ status: "running" });
  },
);

it.each([
  ["session/load", "lease"],
  ["session/load", "command"],
  ["session/close", "lease"],
  ["session/close", "command"],
] as const)(
  "does not submit a recovered %s after a competing %s change",
  async (method, change) => {
    const { f, sessionId, nativeId, read, late, pollNeighbor, attempts, writes } =
      await expiredColdHistory(fixture(false, false, undefined, 5_000));
    late();
    await pollNeighbor();
    const pending = AntigravityRecoveryLedger.prototype.pendingForBinding;
    const framesThen = method === "session/load" ? 2 : 3;
    let atFrame = false;
    const load = AntigravityAcp.prototype.loadSession;
    const close = AntigravityAcp.prototype.closeSession;
    vi.spyOn(AntigravityAcp.prototype, "loadSession").mockImplementation(function (
      this: AntigravityAcp,
      ...args: Parameters<typeof load>
    ) {
      atFrame = method === "session/load" && args[0] === nativeId && writes().length === framesThen;
      return load.apply(this, args);
    });
    vi.spyOn(AntigravityAcp.prototype, "closeSession").mockImplementation(function (
      this: AntigravityAcp,
      ...args: Parameters<typeof close>
    ) {
      atFrame =
        method === "session/close" && args[0] === nativeId && writes().length === framesThen;
      return close.apply(this, args);
    });
    let injected = false;
    vi.spyOn(AntigravityRecoveryLedger.prototype, "pendingForBinding").mockImplementation(function (
      this: AntigravityRecoveryLedger,
      ...args: Parameters<typeof pending>
    ) {
      const result = pending.apply(this, args);
      if (
        atFrame &&
        !injected &&
        !args[1] &&
        !args[2] &&
        args[0].target.nativeId === nativeId &&
        writes().length === framesThen
      ) {
        injected = true;
        expect(
          competingRecoveryWrite(f, sessionId, change === "lease" ? "lease" : "dispatched"),
        ).toBe("available");
      }
      return result;
    });
    await expect(read()).rejects.toThrow();
    expect(injected).toBe(true);
    expect(writes()).toEqual(
      method === "session/load"
        ? ["session/load", "session/close"]
        : ["session/load", "session/close", "session/load"],
    );
    expect(attempts()).toEqual(["closed"]);
    await pollNeighbor();
  },
);

it.each(["settings", "prompt"] as const)(
  "stops before %s when another command arrives after resume",
  async (stage) => {
    const f = fixture(false, false, undefined, 5_000);
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    f.appendTrajectory(f.nativeId(sessionId));
    const live = await f.live(sessionId);
    const start = f.writes.length;
    const compete = () =>
      expect(competingRecoveryWrite(f, sessionId, "dispatched")).toBe("available");
    const configure = AntigravityAcp.prototype.setConfigOption;
    const prompt = AntigravityAcp.prototype.prompt;
    if (stage === "settings") {
      vi.spyOn(AntigravityAcp.prototype, "setConfigOption").mockImplementationOnce(function (
        this: AntigravityAcp,
        ...args: Parameters<typeof configure>
      ) {
        compete();
        return configure.apply(this, args);
      });
    } else {
      vi.spyOn(AntigravityAcp.prototype, "prompt").mockImplementationOnce(function (
        this: AntigravityAcp,
        ...args: Parameters<typeof prompt>
      ) {
        compete();
        return prompt.apply(this, args);
      });
    }
    await expect(sendDuringSharedReload(f, sessionId, live)).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "control-outcome-unconfirmed",
    });
    expect(f.writes.slice(start).map(({ method }) => method)).toEqual(
      stage === "settings"
        ? ["session/close", "session/resume"]
        : [
            "session/close",
            "session/resume",
            "session/set_config_option",
            "session/set_config_option",
          ],
    );
  },
);

it.each([
  ["session/resume", -1, true],
  ["session/resume", 0, false],
  ["session/resume", 1, false],
  ["session/set_config_option", -1, true],
  ["session/set_config_option", 0, false],
  ["session/set_config_option", 1, false],
] as const)(
  "checks the send ticket at %s (offset=%s, accepted=%s)",
  async (method, offset, accepted) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    f.appendTrajectory(f.nativeId(sessionId));
    const live = await f.live(sessionId);
    const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now());
    const reserve = AntigravitySharedProcess.prototype.reserveSend;
    let deadline = Infinity;
    vi.spyOn(AntigravitySharedProcess.prototype, "reserveSend").mockImplementationOnce(
      async function (this: AntigravitySharedProcess, ...args: Parameters<typeof reserve>) {
        const held = await reserve.apply(this, args);
        deadline = held.ticket.deadline;
        clock.mockReturnValue(deadline - 1);
        return held;
      },
    );
    let stage = "";
    const resume = AntigravityAcp.prototype.resumeSession;
    const configure = AntigravityAcp.prototype.setConfigOption;
    vi.spyOn(AntigravityAcp.prototype, "resumeSession").mockImplementation(function (
      this: AntigravityAcp,
      ...args: Parameters<typeof resume>
    ) {
      stage = "session/resume";
      return resume.apply(this, args).finally(() => {
        stage = "";
      });
    });
    vi.spyOn(AntigravityAcp.prototype, "setConfigOption").mockImplementation(function (
      this: AntigravityAcp,
      ...args: Parameters<typeof configure>
    ) {
      stage = "session/set_config_option";
      return configure.apply(this, args).finally(() => {
        stage = "";
      });
    });
    const start = f.writes.length;
    try {
      await expect(
        sendDuringSharedReload(f, sessionId, live, () => {
          if (stage === method) clock.mockReturnValue(deadline + offset);
        }),
      ).resolves.toMatchObject(
        accepted
          ? { accepted: true }
          : { accepted: false, controlOutcome: "not-dispatched", reason: "operation-busy" },
      );
    } finally {
      clock.mockRestore();
    }
    expect(f.writes.slice(start).map(({ method }) => method)).toEqual(
      accepted
        ? [
            "session/close",
            "session/resume",
            "session/set_config_option",
            "session/set_config_option",
            "session/prompt",
          ]
        : method === "session/resume"
          ? ["session/close"]
          : ["session/close", "session/resume"],
    );
    const binding = f.binding(sessionId);
    if (binding.status !== "active") throw new Error("fixture binding is not active");
    expect(
      new AntigravityRecoveryLedger(f.web.dataDir)
        .list({ bindingHostId: binding.binding.hostId })
        .entries.flatMap(({ attempts }) => attempts.map(({ status }) => status)),
    ).toEqual([accepted ? "confirmed" : method === "session/resume" ? "closed" : "unknown"]);
    if (accepted) await f.finishTurn(sessionId);
  },
);

it.each([
  ["expired ticket", "operation-busy"],
  ["retired lease", "session-open-elsewhere"],
  ["settings save failure", "session-unavailable"],
] as const)(
  "checks cleanup authority after successful settings readback and %s",
  async (failure, reason) => {
    const f = fixture(false, false, undefined, 5_000);
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const neighbor = await f.create();
    const neighborId = f.nativeId(neighbor.sessionId);
    const neighborTurn = (await f.live(neighbor.sessionId)).turnId;
    expect(neighborTurn).not.toBeNull();
    f.appendTrajectory(f.nativeId(sessionId));
    const live = await f.live(sessionId);
    const binding = f.binding(sessionId);
    if (binding.status !== "active") throw new Error("fixture binding is not active");

    const clock = vi.spyOn(performance, "now");
    const reserveSend = AntigravitySharedProcess.prototype.reserveSend;
    let deadline: number | undefined;
    vi.spyOn(AntigravitySharedProcess.prototype, "reserveSend").mockImplementationOnce(
      async function (this: AntigravitySharedProcess, ...args: Parameters<typeof reserveSend>) {
        const held = await reserveSend.apply(this, args);
        deadline = held.ticket.deadline;
        return held;
      },
    );
    const start = f.writes.length;
    const frames = () => f.writes.slice(start).map(({ method }) => method);
    const initialized = [
      "session/close",
      "session/resume",
      "session/set_config_option",
      "session/set_config_option",
    ];
    const connect = AntigravityManagedRunner.connect;
    vi.spyOn(AntigravityManagedRunner, "connect").mockImplementationOnce(async (...args) => {
      const runner = await connect.apply(AntigravityManagedRunner, args);
      expect(frames()).toEqual(initialized);
      if (failure === "expired ticket") {
        if (deadline === undefined) throw new Error("fixture did not reserve a send ticket");
        clock.mockReturnValue(deadline);
      } else if (failure === "retired lease") {
        expect(competingRecoveryWrite(f, sessionId, "lease")).toBe("available");
        expect(f.activeLease()?.state).toBe("retired");
      } else {
        vi.spyOn(AntigravitySessionSettings.prototype, "save").mockImplementationOnce(() => {
          throw new Error("session-unavailable");
        });
      }
      return runner;
    });

    try {
      await expect(sendDuringSharedReload(f, sessionId, live)).resolves.toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason,
      });
    } finally {
      clock.mockRestore();
    }
    const progressed = Promise.withResolvers<void>();
    f.publish.mockImplementation((id, type, payload) => {
      if (
        id === neighbor.sessionId &&
        type === "text-delta" &&
        payload.text === "Neighbor still runs"
      )
        progressed.resolve();
    });
    f.reply(neighborId, "Neighbor still runs");
    await progressed.promise;
    expect(await f.live(neighbor.sessionId)).toMatchObject({
      status: "running",
      turnId: neighborTurn,
    });
    expect(f.launches()).toBe(1);
    expect(frames()).toEqual(
      failure === "settings save failure" ? [...initialized, "session/close"] : initialized,
    );
    expect(f.binding(sessionId)).toEqual(binding);
    expect(
      new AntigravityRecoveryLedger(f.web.dataDir)
        .list({ bindingHostId: binding.binding.hostId })
        .entries.flatMap(({ attempts }) => attempts.map(({ status }) => status)),
    ).toEqual(["unknown"]);
    const acquire = () => acquireManagedSessionLease(f.web.dataDir, sessionId)();
    if (failure === "settings save failure") expect(acquire).not.toThrow();
    else expect(acquire).toThrow("session-managed-by-another-runtime");
  },
);

it("does not renew an unwritten close on a fresh request ID alone", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const nativeId = f.nativeId(sessionId);
  f.appendTrajectory(nativeId);
  const binding = f.binding(sessionId);
  if (binding.status !== "active") throw new Error("missing fixture binding");
  const progress = () =>
    new AntigravityRecoveryLedger(f.web.dataDir)
      .list({ bindingHostId: binding.binding.hostId })
      .entries.flatMap(({ attempts }) => attempts.map(({ status }) => status));
  const start = f.writes.length;
  const clock = vi.spyOn(performance, "now");
  const reserve = AntigravityRecoveryLedger.prototype.reserve;
  vi.spyOn(AntigravityRecoveryLedger.prototype, "reserve").mockImplementationOnce(function (
    this: AntigravityRecoveryLedger,
    ...args: Parameters<typeof reserve>
  ) {
    const result = reserve.apply(this, args);
    expect(result.status).toBe("reserved");
    clock.mockReturnValue(performance.now() + 20_000);
    return result;
  });
  try {
    const live = await f.live(sessionId);
    await expect(sendDuringSharedReload(f, sessionId, live)).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
    });
  } finally {
    clock.mockRestore();
  }
  expect(f.writes.slice(start)).toEqual([]);
  expect(progress()).toEqual(["not-started"]);
  await expect(
    sendDuringSharedReload(f, sessionId, await f.live(sessionId)),
  ).resolves.toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "control-outcome-unconfirmed",
  });
  expect(f.writes.slice(start)).toEqual([]);
  expect(progress()).toEqual(["not-started"]);
});

it("reconciles the resident after the original late close without retrying the failed send", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  const nativeId = f.nativeId(sessionId);
  await f.finishTurn(sessionId);
  const neighbor = await f.create();
  f.appendTrajectory(nativeId);
  const live = await f.live(sessionId);
  const start = f.writes.length;
  const held = f.holdNextClose();
  const sending = sendDuringSharedReload(f, sessionId, live);
  const confirm = await Promise.race([
    held,
    sending.then(() => {
      throw new Error("The close never reached ACP");
    }),
  ]);
  const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 20_000);
  try {
    f.reply(f.nativeId(neighbor.sessionId), "wake the response reader");
    await expect(sending).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
    });
  } finally {
    clock.mockRestore();
  }
  expect(await f.live(sessionId)).toMatchObject({ status: "outcome-unknown" });
  expect(f.writes.slice(start).map(({ method }) => method)).toEqual(["session/close"]);
  confirm();
  // This peer update is later on the same stream as the acknowledgement for the close.
  f.reply(f.nativeId(neighbor.sessionId), "after the close");
  await f.finishTurn(neighbor.sessionId);
  const recovered = await f.live(sessionId);
  expect(recovered).toMatchObject({ status: "idle", sendEnabled: true });
  expect(f.writes.slice(start).map(({ method }) => method)).toEqual(["session/close"]);
  await expect(sendDuringSharedReload(f, sessionId, recovered)).resolves.toMatchObject({
    accepted: true,
  });
  expect(
    f.writes
      .slice(start)
      .filter(({ method }) => method !== "session/set_config_option")
      .map(({ method }) => method),
  ).toEqual(["session/close", "session/resume", "session/prompt"]);
});

it.each([
  "ledger busy",
  "same version",
  "flush on close",
  "unconfirmed close",
  "unconfirmed resume",
] as const)(
  "reserves the same-library repair before its first ACP write (%s)",
  async (scenario) => {
    const f = fixture();
    const { sessionId } = await f.create();
    const id = f.nativeId(sessionId);
    await f.finishTurn(sessionId);
    f.appendTrajectory(id);
    const live = await f.live(sessionId);
    const binding = f.binding(sessionId);
    if (binding.status !== "active") throw new Error("fixture has no binding");
    const progress = () =>
      new AntigravityRecoveryLedger(f.web.dataDir).list({ bindingHostId: binding.binding.hostId })
        .entries;
    let recordedAtClose = false;
    const error = scenario === "ledger busy" || scenario.startsWith("unconfirmed");
    if (scenario === "unconfirmed resume") f.skipNextResumeReply();
    f.onNextClose(() => {
      recordedAtClose = progress().some(({ attempts }) =>
        attempts.some(({ status }) => status === "reserved"),
      );
      if (scenario === "flush on close") f.appendTrajectory(id);
      return scenario !== "unconfirmed close";
    });
    const observe = vi.spyOn(AntigravityRecoveryLedger.prototype, "reserve");
    if (scenario === "ledger busy")
      observe.mockImplementationOnce(() => {
        throw new Error("injected ledger error");
      });
    const start = f.writes.length;
    const result = await sendDuringSharedReload(f, sessionId, live);
    expect(result).toMatchObject(
      error
        ? {
            accepted: false,
            controlOutcome: "not-dispatched",
          }
        : { accepted: true },
    );
    if (scenario === "ledger busy") {
      expect(result).toMatchObject({ reason: "control-outcome-unconfirmed" });
      expect(f.writes.slice(start)).toEqual([]);
      expect(progress()).toEqual([]);
      return;
    }
    expect(recordedAtClose).toBe(true);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(f.writes.slice(start).filter(({ method }) => method === "session/resume")).toHaveLength(
      scenario === "unconfirmed close" ? 0 : 1,
    );
    expect(progress()).toMatchObject([
      {
        fault: { target: { sessionId, nativeId: id } },
        attempts: [{ status: error ? "unknown" : "confirmed" }],
      },
    ]);
    if (error) {
      expect(f.writes.slice(start).filter(({ method }) => method === "session/prompt")).toEqual([]);
      f.confirmExit();
      expect(await f.live(sessionId)).toMatchObject({ sendEnabled: false });
      return;
    }
    await f.finishTurn(sessionId);
  },
);

it.each([
  ["history", "close", false],
  ["shutdown", "close", false],
  ["delete", "close", false],
  ["history", "resume", false],
  ["shutdown", "resume", false],
  ["delete", "resume", false],
  ["delete", "resume", true],
] as const)(
  "keeps %s fenced after unconfirmed %s (group exit confirmed: %s)",
  async (action, pending, exited) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const binding = f.binding(sessionId);
    if (binding.status !== "active") throw new Error("fixture has no binding");
    const progress = () =>
      new AntigravityRecoveryLedger(f.web.dataDir)
        .list({ bindingHostId: binding.binding.hostId })
        .entries.flatMap(({ attempts }) => attempts.map(({ status }) => status));
    f.appendTrajectory(f.nativeId(sessionId));
    const start = f.writes.length;
    const writes = () => f.writes.slice(start).map(({ method }) => method);
    if (pending === "close") f.onNextClose(() => false);
    else f.skipNextResumeReply();
    const firstFrames =
      pending === "close" ? ["session/close"] : ["session/close", "session/resume"];
    await expect(
      sendDuringSharedReload(f, sessionId, await f.live(sessionId)),
    ).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
    });
    expect(progress()).toEqual(["unknown"]);
    expect(writes()).toEqual(firstFrames);
    if (exited) expect(f.confirmExit()).toBe(true);
    if (action === "history") {
      await expect(
        readSessionHistory(() => f.readers.events({ sessionId, limit: 10 })),
      ).rejects.toThrow("history-read-failed");
    } else if (action === "delete") {
      const live = await f.live(sessionId);
      const requestId = randomUUID();
      await expect(
        f.web.antigravitySessionProvider().managedDelete!({
          operation: "delete",
          sessionId,
          requestId,
          runtimeBootId: live.runtimeBootId,
          expectedRevision: live.revision,
          experimentalEnabled: true,
          deviceId,
        }),
      ).resolves.toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "control-outcome-unconfirmed",
      });
      expect(f.receipt(requestId)).toMatchObject({
        status: "not-dispatched",
        ack: { reason: "control-outcome-unconfirmed" },
      });
    } else {
      f.web.prepareAntigravityUpgrade();
      await f.web.closeAsync();
    }
    expect(writes()).toEqual(firstFrames);
    expect(progress()).toEqual(["unknown"]);
    expect(f.binding(sessionId)).toEqual(binding);
  },
);

it.each([
  ["stop", false],
  ["approve", false],
  ["settings", false],
  ["stop", true],
  ["approve", true],
  ["settings", true],
] as const)(
  "rechecks %s after a precisely fenced old dispatch (another conflict=%s)",
  async (operation, addConflict) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const binding = f.binding(sessionId);
    const lease = f.activeLease();
    if (binding.status !== "active" || lease?.state !== "active")
      throw new Error("Expected an active binding");
    const oldBoot = randomUUID();
    const oldRequestId = randomUUID();
    const slot = {
      slotId: lease.slotId,
      hostInstanceId: lease.hostInstanceId,
      bindingCreatedAt: binding.binding.createdAt,
      bindingHostId: lease.bindingHostId,
      leaseEpoch: lease.leaseEpoch,
    };
    claimManagedCommand(f.web.dataDir, oldRequestId, sessionId, "old-send", deviceId, {
      operation: "send",
      runtimeBootId: oldBoot,
      executionMode: "antigravity-acp-managed",
      workspaceId,
      agySlot: slot,
    });
    dispatchManagedCommand(f.web.dataDir, oldRequestId);
    expect(
      recordAntigravityUpgradeHandoff(
        f.web.dataDir,
        {
          ...slot,
          upgradeId: oldBoot,
          runtimeBootId: oldBoot,
          requestId: oldRequestId,
          sessionId,
          nativeId: binding.binding.nativeId,
          workspaceId,
          deviceId,
          turnId: null,
        },
        {
          kind: "drained",
          admissionFrozen: true,
          originalWorkVerified: true,
          terminalConfirmed: true,
          descendantsVerified: true,
        },
      ),
    ).toBe(true);
    await expect(
      sendDuringSharedReload(f, sessionId, await f.live(sessionId)),
    ).resolves.toMatchObject({ accepted: true });
    if (operation === "approve") await f.awaitApproval(sessionId, 903n);
    if (operation === "settings") await f.finishTurn(sessionId);
    const live = await f.live(sessionId);
    const before = f.writes.length;
    const control = {
      operation,
      sessionId,
      deviceId,
      requestId: randomUUID(),
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      ...(operation !== "settings" && { turnId: live.turnId }),
      ...(operation === "approve" && { approvalId: "903", decision: "deny" }),
      ...(operation === "settings" && { model: "second" }),
    };
    if (addConflict) {
      const another = randomUUID();
      const submit = AntigravityRecoveryLedger.prototype.submitWrite;
      vi.spyOn(AntigravityRecoveryLedger.prototype, "submitWrite").mockImplementationOnce(
        function (this: AntigravityRecoveryLedger, check, write) {
          claimManagedCommand(f.web.dataDir, another, sessionId, "another-send", deviceId, {
            operation: "send",
            runtimeBootId: oldBoot,
            executionMode: "antigravity-acp-managed",
            workspaceId,
            agySlot: slot,
          });
          dispatchManagedCommand(f.web.dataDir, another);
          return submit.call(this, check, write);
        },
      );
      await expect(f.web.managedControl(control)).resolves.toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "control-outcome-unconfirmed",
      });
      expect(f.writes.slice(before)).toEqual([]);
      finishManagedCommand(f.web.dataDir, another, {
        accepted: false,
        controlOutcome: "not-dispatched",
      });
      const ready = await f.live(sessionId);
      // A refused stop must leave the live turn stoppable and a refused approval stays answerable.
      await expect(
        f.web.managedControl({
          ...control,
          requestId: randomUUID(),
          expectedRevision: ready.revision,
        }),
      ).resolves.toMatchObject({ accepted: true });
    } else {
      await expect(f.web.managedControl(control)).resolves.toMatchObject({ accepted: true });
    }
    const frames = f.writes.slice(before);
    if (operation === "approve") expect(frames).toMatchObject([{ id: 903n }]);
    else
      expect(frames.map(({ method }) => method)).toEqual([
        operation === "stop" ? "session/cancel" : "session/set_config_option",
      ]);
    expect(f.receipt(oldRequestId)).toMatchObject({ status: "unknown" });
  },
);

it.each([
  "accepted",
  "dispatched with handoff",
  "missing command",
  "queued",
  "queued then started",
  "released",
  "direct",
  "legacy direct",
  "queued attempt",
  "not dispatched",
  "terminal report only",
] as const)(
  "rechecks prior-host Worker work with %s evidence and an idle native session",
  async (evidence) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const lease = f.activeLease();
    const binding = f.binding(sessionId);
    if (binding.status !== "active" || lease?.state !== "active")
      throw new Error("unbound fixture");
    const oldBoot = randomUUID();
    const registry = new LeadRegistry(f.web.dataDir, oldBoot);
    const leadId = "old-lead";
    const assigned = evidence !== "direct" && evidence !== "legacy direct";
    if (assigned)
      registry.create({
        sessionId: leadId,
        createdAt: "2026-12-14T00:00:00Z",
        deviceId,
        paused: false,
        reason: null,
        scope: defaultLeadScope([workspaceId]),
      });
    const lane = {
      id: "old-lane",
      name: "worker-5",
      sessionId,
      agent: "antigravity" as const,
      workspaceId,
      createdAt: "2026-12-14T00:00:00Z",
      policyId: null,
      title: null,
      reportedTurns: [],
      lastReport: null,
    };
    if (assigned) registry.registerWorkers(leadId, () => [lane], null);
    const requestId = randomUUID();
    if (assigned) registry.rememberWorkerTask(leadId, lane.id, requestId, undefined, "worker-send");
    const slot = {
      hostInstanceId: lease.hostInstanceId,
      leaseEpoch: lease.leaseEpoch,
      bindingCreatedAt: binding.binding.createdAt,
      bindingHostId: lease.bindingHostId,
      slotId: lease.slotId,
    };
    if (evidence !== "missing command") {
      claimManagedCommand(f.web.dataDir, requestId, sessionId, "prior-turn", deviceId, {
        operation: "send",
        ...(evidence !== "legacy direct" && { agySlot: slot }),
        runtimeBootId: oldBoot,
        executionMode: "antigravity-acp-managed",
        workspaceId,
      });
      if (evidence === "dispatched with handoff") {
        dispatchManagedCommand(f.web.dataDir, requestId);
      } else
        finishManagedCommand(f.web.dataDir, requestId, {
          accepted: evidence !== "not dispatched",
          completed: false,
          requestId,
          sessionId,
          runtimeBootId: oldBoot,
          ...(evidence === "not dispatched" && { controlOutcome: "not-dispatched" }),
          ...(evidence.startsWith("queued")
            ? {
                queuedSubmission: {
                  id: "prior-queue-item",
                  requestId: "prior-queue-execution",
                  clientUserMessageId: requestId,
                  status: "queued",
                },
              }
            : {}),
        });
    }
    if (evidence === "queued attempt") {
      claimManagedCommand(f.web.dataDir, "prior-queue-execution", sessionId, "attempt", deviceId, {
        operation: "send",
        agySlot: slot,
        runtimeBootId: oldBoot,
        executionMode: "antigravity-acp-managed",
        workspaceId,
      });
      finishManagedCommand(f.web.dataDir, "prior-queue-execution", {
        accepted: true,
        completed: false,
        requestId: "prior-queue-execution",
        sessionId,
        runtimeBootId: oldBoot,
      });
    }
    if (evidence === "queued then started")
      expect(registry.taskStarted(sessionId, requestId, "prior-native-turn")).toBe(true);
    if (evidence === "missing command" || evidence === "accepted")
      registry.updateReports(leadId, (lead, keys) =>
        keys.rememberDurable(lead.lanes[0]!, "task-unknown:" + requestId),
      );
    if (evidence === "terminal report only")
      registry.updateReports(leadId, (lead, keys) =>
        keys.rememberDurable(lead.lanes[0]!, "task-terminal:" + requestId),
      );
    if (evidence === "released")
      registry.update(leadId, (lead) => {
        lead.lanes = [];
      });
    const live = await f.live(sessionId);
    if (evidence === "queued" || evidence === "not dispatched") {
      expect(live).toMatchObject({ status: "idle", sendEnabled: true });
      return;
    }
    expect(live).toMatchObject({ status: "outcome-unknown", sendEnabled: false });
    const start = f.writes.length;
    const blocked = {
      operation: "send",
      sessionId,
      requestId: randomUUID(),
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      text: "Task requested before the old write authority was verified",
    };
    const sendBlocked = () =>
      f.web.managedControl(blocked, false, {
        delegated: true,
        beforeWorkerDispatch: () => {},
      });
    await expect(sendBlocked()).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "control-outcome-unconfirmed",
    });
    expect(f.writes.slice(start)).toEqual([]);
    if (evidence === "direct") {
      expect((await f.settings(sessionId)).available).toBe(true);
      expect(f.writes.slice(start)).toEqual([]);
      expect(f.confirmExit()).toBe(true);
      const launches = f.launches();
      await expect(f.settings(sessionId)).resolves.toMatchObject({
        available: false,
        reason: "control-outcome-unconfirmed",
      });
      expect(f.writes.slice(start)).toEqual([]);
      expect(f.launches()).toBe(launches);
    }
    if (evidence !== "accepted" && evidence !== "dispatched with handoff") return;
    const handoff = {
      upgradeId: oldBoot,
      runtimeBootId: oldBoot,
      sessionId,
      workspaceId,
      deviceId,
      turnId: null,
      requestId,
      nativeId: binding.binding.nativeId,
      bindingCreatedAt: binding.binding.createdAt,
      slotId: lease.slotId,
      leaseEpoch: lease.leaseEpoch,
      hostInstanceId: lease.hostInstanceId,
      bindingHostId: lease.bindingHostId,
      leadId,
      leadCreatedAt: lane.createdAt,
      laneId: lane.id,
    };
    const proved = {
      kind: "drained" as const,
      admissionFrozen: true,
      originalWorkVerified: true,
      terminalConfirmed: true,
      descendantsVerified: true,
    };
    // The qualified evidence source must attest the previous lease and original work together.
    expect(
      recordAntigravityUpgradeHandoff(
        f.web.dataDir,
        { ...handoff, leaseEpoch: lease.leaseEpoch + 1 },
        proved,
      ),
    ).toBe(true);
    expect(await f.live(sessionId)).toMatchObject({ sendEnabled: false });
    expect(recordAntigravityUpgradeHandoff(f.web.dataDir, handoff, proved)).toBe(true);
    expect(await f.live(sessionId)).toMatchObject({ status: "idle", sendEnabled: true });
    if (evidence === "dispatched with handoff") {
      await expect(sendBlocked()).resolves.toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "control-outcome-unconfirmed",
      });
      expect(f.writes.slice(start)).toEqual([]);
      const ready = await f.live(sessionId);
      await expect(sendDuringSharedReload(f, sessionId, ready)).resolves.toMatchObject({
        accepted: true,
      });
      expect(f.writes.slice(start)).toMatchObject([
        { method: "session/prompt", params: { sessionId: binding.binding.nativeId } },
      ]);
      expect(f.receipt(requestId)).toMatchObject({ status: "unknown", ack: null });
      await f.finishTurn(sessionId);
      expect(f.receipt(requestId)).toMatchObject({ status: "unknown", ack: null });
      return;
    }
    expect(f.writes.slice(start)).toEqual([]);
  },
);

it("freezes new AGY writes and records only the exact positively drained work for upgrade", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const { runtimeBootId, revision } = await f.live(sessionId);
  const binding = f.binding(sessionId);
  const lease = f.activeLease();
  if (binding.status !== "active" || lease?.state !== "active") throw new Error("unbound fixture");
  const known = randomUUID();
  const missing = randomUUID();
  for (const requestId of [known, missing]) {
    claimManagedCommand(f.web.dataDir, requestId, sessionId, "upgrade", deviceId, {
      operation: "send",
      runtimeBootId,
      executionMode: "antigravity-acp-managed",
      workspaceId,
    });
  }
  finishManagedCommand(f.web.dataDir, known, {
    requestId: known,
    sessionId,
    runtimeBootId,
    accepted: false,
    completed: false,
    controlOutcome: "not-dispatched",
  });
  f.web.prepareAntigravityUpgrade();
  const identity = {
    upgradeId: runtimeBootId,
    runtimeBootId,
    sessionId,
    workspaceId,
    deviceId,
    turnId: null,
    requestId: known,
    nativeId: binding.binding.nativeId,
    bindingCreatedAt: binding.binding.createdAt,
    slotId: lease.slotId,
    leaseEpoch: lease.leaseEpoch,
    hostInstanceId: lease.hostInstanceId,
    bindingHostId: lease.bindingHostId,
  };
  expect(readAntigravityUpgradeHandoff(f.web.dataDir, identity)).toBe("drained");
  expect(
    readAntigravityUpgradeHandoff(f.web.dataDir, { ...identity, requestId: missing }),
  ).toBeNull();
  const start = f.writes.length;
  await expect(
    sendDuringSharedReload(f, sessionId, { runtimeBootId, revision }),
  ).resolves.toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
  });
  expect(await f.create()).toMatchObject({ accepted: false });
  expect(f.writes.slice(start)).toEqual([]);
});

it("refuses second database drift at resume and cold-attaches the original ID on a new request", async () => {
  const f = fixture();
  const neighbor = await f.create();
  const { sessionId } = await f.create();
  const id = f.nativeId(sessionId);
  const binding = f.binding(sessionId);
  await f.finishTurn(sessionId);
  f.appendTrajectory(id);
  const before = await f.live(sessionId);
  f.onNextClose((closed) => {
    expect(closed).toBe(id);
    f.appendTrajectory(id);
    return true;
  });
  const resume = AntigravityAcp.prototype.resumeSession;
  vi.spyOn(AntigravityAcp.prototype, "resumeSession").mockImplementationOnce(function (
    this: AntigravityAcp,
    ...args
  ) {
    expect(args[0]).toBe(id);
    f.appendTrajectory(id);
    return resume.apply(this, args);
  });
  const start = f.writes.length;
  await expect(sendDuringSharedReload(f, sessionId, before)).resolves.toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "session-open-elsewhere",
  });
  expect(f.writes.slice(start).map(({ method }) => method)).toEqual(["session/close"]);
  if (binding.status !== "active") throw new Error("fixture has no binding");
  expect(
    new AntigravityRecoveryLedger(f.web.dataDir).list({ bindingHostId: binding.binding.hostId })
      .entries,
  ).toMatchObject([{ attempts: [{ status: "closed" }] }]);
  const after = await f.live(sessionId);
  await expect(sendDuringSharedReload(f, sessionId, after)).resolves.toMatchObject({
    accepted: true,
  });
  expect(
    f.writes
      .slice(start)
      .filter(({ method }) => method !== "session/set_config_option")
      .map(({ method, params }) => [method, params.sessionId]),
  ).toEqual([
    ["session/close", id],
    ["session/resume", id],
    ["session/prompt", id],
  ]);
  expect(f.binding(sessionId)).toEqual(binding);
  expect(f.launches()).toBe(1);
  expect(await f.live(neighbor.sessionId)).toMatchObject({ status: "running" });
  await f.finishTurn(sessionId);
  await f.finishTurn(neighbor.sessionId);
});

it("classifies history during a paused reattach as busy and reads it normally afterwards", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  const native = f.nativeId(sessionId);
  await f.finishTurn(sessionId);
  f.appendTrajectory(native);
  const live = await f.live(sessionId);
  const started = f.holdNextClose();
  const sending = sendDuringSharedReload(f, sessionId, live);
  const release = await started;
  const read = () => readSessionHistory(() => f.readers.events({ sessionId, limit: 10 }));
  try {
    await expect(read()).rejects.toThrow("operation_busy");
    expect(f.writes.filter(({ method }) => method === "session/load")).toEqual([]);
  } finally {
    release();
    expect(await sending).toMatchObject({ accepted: true });
  }
  await f.finishTurn(sessionId);
  await expect(read()).resolves.toMatchObject({
    events: [{ kind: "agent-message", content: "Stored shared reply" }],
  });
  expect(f.launches()).toBe(1);
});

it("checks the original database identity before closing an idle shared reference", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  const live = await f.live(sessionId);
  f.replaceTrajectory(f.nativeId(sessionId));
  const start = f.writes.length;
  await expect(sendDuringSharedReload(f, sessionId, live)).resolves.toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "session-open-elsewhere",
  });
  expect(f.writes.slice(start)).toEqual([]);
});

it.each(["reservation", "sibling", "spawn", "cold resume"] as const)(
  "replays the refused send after evidence arrives at %s",
  async (stage) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    let neighbor: Awaited<ReturnType<typeof f.create>> | undefined;
    if (stage === "sibling") {
      neighbor = await f.create();
      await f.finishTurn(neighbor.sessionId);
    }
    if (stage !== "reservation") expect(f.confirmExit()).toBe(true);
    if (stage === "cold resume") {
      neighbor = await f.create();
      expect(neighbor.accepted).toBe(true);
    }
    const live = await f.live(sessionId);
    const requestId = randomUUID();
    const request = {
      operation: "send",
      sessionId,
      requestId,
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      text: "Fixture cold send",
    };
    const oldRequestId = randomUUID();
    const target = stage === "sibling" ? neighbor!.sessionId : sessionId;
    const leaveOldWork = () => {
      claimManagedCommand(f.web.dataDir, oldRequestId, target, "late-old-evidence", deviceId, {
        operation: "send",
        executionMode: "antigravity-acp-managed",
        runtimeBootId: randomUUID(),
        workspaceId,
      });
      dispatchManagedCommand(f.web.dataDir, oldRequestId);
    };
    if (stage === "reservation") {
      const reserve = AntigravitySharedProcess.prototype.reserveSend;
      vi.spyOn(AntigravitySharedProcess.prototype, "reserveSend").mockImplementationOnce(function (
        this: AntigravitySharedProcess,
        ...args: Parameters<typeof reserve>
      ) {
        leaveOldWork();
        return reserve.apply(this, args);
      });
    } else if (stage === "sibling") {
      leaveOldWork();
    } else {
      const original = AntigravityRecoveryLedger.prototype.submitWrite;
      vi.spyOn(AntigravityRecoveryLedger.prototype, "submitWrite").mockImplementationOnce(
        function (this: AntigravityRecoveryLedger, check, write) {
          leaveOldWork();
          return original.call(this, check, write);
        },
      );
    }
    const start = f.writes.length;
    const launches = f.launches();
    const send = (value = request) =>
      f.web.managedControl(value, false, {
        delegated: stage === "reservation" || stage === "spawn",
        ...(stage === "reservation" || stage === "spawn" ? { beforeWorkerDispatch: () => {} } : {}),
      });
    const refused = {
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "control-outcome-unconfirmed",
    };
    await expect(send()).resolves.toMatchObject(refused);
    expect(f.writes.slice(start)).toEqual([]);
    if (stage === "cold resume")
      expect(await f.live(neighbor!.sessionId)).toMatchObject({ status: "running" });
    expect(f.receipt(oldRequestId)).toMatchObject({ status: "unknown" });
    expect(f.receipt(requestId)).toMatchObject({ status: "not-dispatched" });
    // The prior work is independently settled. The new submission's refusal still replays.
    finishManagedCommand(f.web.dataDir, oldRequestId, {
      accepted: false,
      controlOutcome: "not-dispatched",
    });
    await expect(send()).resolves.toMatchObject(refused);
    await expect(send()).resolves.toMatchObject(refused);
    await expect(send({ ...request, text: "Changed request" })).rejects.toThrow(
      "request-id-reused",
    );
    expect(f.launches()).toBe(launches);
    expect(f.writes.slice(start)).toEqual([]);
    if (stage === "cold resume") await f.finishTurn(neighbor!.sessionId);
  },
);

it("refuses a cold Worker while the writer process listing is truncated", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  expect(f.confirmExit()).toBe(true);
  vi.mocked(f.readers.antigravityWriter.sharedRefusal).mockRestore();
  const platform = vi.spyOn(AntigravityWriter, "supported").mockReturnValue(true);
  const run = Commands.prototype.run;
  let truncated = true;
  const processList = vi.spyOn(Commands.prototype, "run").mockImplementation(function (
    this: Commands,
    ...args: Parameters<typeof run>
  ) {
    if (args[0] !== "/bin/ps") return run.apply(this, args);
    return Promise.resolve({
      bytes: Buffer.from("1 0 /sbin/launchd\n"),
      error: "",
      exitCode: 0,
      success: true,
      truncated,
    });
  });
  const start = f.writes.length;
  const eligibility = async () =>
    f.web.antigravityWorkerRefusal(sessionId, await f.web.projectAgentWorkerSendLive(sessionId));
  try {
    await expect(eligibility()).resolves.toBe("session-unavailable");
    expect(f.launches()).toBe(1);
    expect(f.writes.slice(start)).toEqual([]);

    await expect(
      readSessionHistory(() => f.readers.events({ sessionId, limit: 10 })),
    ).resolves.toMatchObject({
      events: [{ kind: "agent-message", content: "Stored shared reply" }],
    });
    expect(f.launches()).toBe(2);
    expect(f.writes.slice(start).map(({ method }) => method)).toEqual([
      "initialize",
      "session/load",
      "session/close",
    ]);
    await expect(eligibility()).resolves.toBe("session-unavailable");
    expect(f.writes.slice(start)).toHaveLength(3);

    truncated = false;
    await expect(eligibility()).resolves.toBeNull();
    await expect(
      sendDuringSharedReload(f, sessionId, await f.live(sessionId)),
    ).resolves.toMatchObject({ accepted: true });
    expect(
      f.writes
        .slice(start + 3)
        .map(({ method }) => method)
        .filter((method) => method !== "session/set_config_option"),
    ).toEqual(["session/resume", "session/prompt"]);
    expect(f.launches()).toBe(2);
    await f.finishTurn(sessionId);
  } finally {
    processList.mockRestore();
    platform.mockRestore();
  }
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

async function realWorkerOrchestration(f: ReturnType<typeof fixture>, sessionId: string) {
  const leadId = "assigned-lead";
  const createdAt = "2026-12-14T00:00:00Z";
  const session = (id: string) =>
    id === leadId || id === sessionId
      ? {
          agent: id === leadId ? ("codex" as const) : ("antigravity" as const),
          workspaceId,
          title: "Fixture",
        }
      : undefined;
  const service = new OrchestrationService(
    f.web.dataDir,
    (await f.live(sessionId)).runtimeBootId,
    {
      antigravityAcpEnabled: true,
      projectAgentPlatform: "darwin",
      session,
      live: (id, intent) => (intent === "send" ? f.web.projectAgentWorkerSendLive(id) : f.live(id)),
      control: (request, _intent, _interaction, check) =>
        f.web.managedControl(request, false, { delegated: true, beforeWorkerDispatch: check }),
      sessionSettings: async (params) => {
        const { request } = readSessionRequest(params);
        const provider = f.web.sessionProviders.typed(
          "antigravity",
          request.operation === "settings-prepare"
            ? undefined
            : async (value) =>
                value.operation === "settings-state"
                  ? f.web.sessionProviderSettingsState(value)
                  : f.web.managedControl(value),
        );
        if (!provider) throw new Error("Expected typed Antigravity settings");
        const result = await provider.request(
          request,
          request.operation === "settings-state" ? "worker" : undefined,
        );
        return restrictSessionCommands(request, result).result;
      },
      projectAgentRole: projectAgentRoleAdapters({
        session,
        antigravityEnabled: true,
        web: async (read) => await read(f.web),
      }),
      workspaces: () => [{ id: workspaceId, name: "Fixture" }],
      endedTurns: async () => [],
      events: async () => [],
    },
    (id) => id === leadId,
  );
  onTestFinished(() => service.close());
  service.registry.create({
    sessionId: leadId,
    createdAt,
    deviceId,
    paused: false,
    reason: null,
    scope: defaultLeadScope([workspaceId]),
  });
  const laneId = "assigned-worker";
  service.registry.registerWorkers(
    leadId,
    () => [
      {
        id: laneId,
        name: "worker-1",
        sessionId,
        agent: "antigravity",
        workspaceId,
        createdAt,
        policyId: null,
        title: null,
        reportedTurns: [],
        lastReport: null,
      },
    ],
    null,
  );
  return { service, leadId, laneId };
}

it.each(["resident", "cold", "retired", "active"] as const)(
  "sends a real delegated task through the final shared-slot transaction (%s)",
  async (mode) => {
    const f = fixture();
    const requestId = randomUUID();
    const { sessionId } = await f.create(requestId);
    await f.finishTurn(sessionId);
    const old = await f.live(sessionId);
    const original = f.binding(sessionId);
    const lease = f.activeLease();
    if (original.status !== "active" || lease?.state !== "active")
      throw new Error("missing fixture binding");
    const { binding } = original;
    const oldHost = mode === "retired" || mode === "active";
    if (oldHost) {
      // An exact synthetic handoff exercises the host guard after evidence verification.
      expect(
        recordAntigravityUpgradeHandoff(
          f.web.dataDir,
          {
            slotId: lease.slotId,
            bindingHostId: lease.bindingHostId,
            leaseEpoch: lease.leaseEpoch,
            hostInstanceId: lease.hostInstanceId,
            upgradeId: old.runtimeBootId,
            runtimeBootId: old.runtimeBootId,
            sessionId,
            nativeId: binding.nativeId,
            bindingCreatedAt: binding.createdAt,
            workspaceId,
            deviceId,
            turnId: null,
            requestId,
          },
          {
            kind: "drained",
            admissionFrozen: true,
            originalWorkVerified: true,
            terminalConfirmed: true,
            descendantsVerified: true,
          },
        ),
      ).toBe(true);
      await f.restartAfterExit(mode === "active");
      expect(f.activeLease()?.state).toBe(mode);
    } else if (mode === "cold") {
      expect(f.confirmExit()).toBe(true);
    }
    const { service, leadId } = await realWorkerOrchestration(f, sessionId);
    const start = f.writes.length;
    const reply = await service.call(leadId, "worker_send", {
      worker: "worker-1",
      text: "Independent delegated task",
    });
    const result = JSON.parse(reply.text);
    expect(result).toMatchObject({ accepted: true, controlOutcome: "accepted" });
    expect(f.receipt(result.requestId)).toMatchObject({ status: "accepted", sessionId });
    const frames = f.writes.slice(start);
    const prompts = frames.filter(({ method }) => method === "session/prompt");
    expect(prompts.map(({ params }) => params.sessionId)).toEqual([binding.nativeId]);
    expect(
      frames
        .filter(({ method }) => method === "session/resume")
        .map(({ params }) => params.sessionId),
    ).toEqual(mode === "resident" ? [] : [binding.nativeId]);
    expect(frames.some(({ method }) => method === "session/new")).toBe(false);
    await f.finishTurn(sessionId);
  },
);

it.each([
  "none",
  "early pause",
  "user pause",
  "authorization",
  "assignment",
  "workspace",
  "provider",
  "lead generation",
  "lead device",
  "registration",
] as const)(
  "rechecks the actual worker queue execution at the prompt before writing (%s)",
  async (change) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const { service, leadId, laneId } = await realWorkerOrchestration(f, sessionId);
    const live = await f.live(sessionId);
    const queued = randomUUID();
    service.registry.rememberWorkerTask(leadId, laneId, queued, undefined, "worker-send");
    const enqueue = await f.web.managedControl(
      {
        operation: "queue-add",
        sessionId,
        requestId: queued,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        deviceId,
        experimentalEnabled: true,
        text: "Scheduled task",
      },
      false,
      { delegated: true },
    );
    expect(enqueue).toMatchObject({ accepted: true });
    const schedule = (await f.web.serialScheduleList())[0];
    if (!schedule?.next) throw new Error("missing queued task");
    const target = {
      sessionId,
      expectedRevision: schedule.revision,
      runtimeBootId: schedule.runtimeBootId,
      itemId: schedule.next.itemId,
      requestId: schedule.next.requestId,
      deviceId: schedule.next.deviceId,
    };
    const ready = await f.web.serialSchedule({ ...target, operation: "schedule-prepare" });
    expect(ready).toMatchObject({ accepted: true, permitId: expect.any(String) });
    if (change === "early pause") service.pause(leadId);
    else if (change !== "none") {
      const original = AntigravityRecoveryLedger.prototype.submitWrite;
      vi.spyOn(AntigravityRecoveryLedger.prototype, "submitWrite").mockImplementationOnce(function <
        T,
      >(this: AntigravityRecoveryLedger, check, write: () => T) {
        if (change === "registration")
          service.registry.discardUnstartedWorkerTask(leadId, laneId, queued);
        else if (change === "user pause" || change === "authorization")
          service.pause(
            leadId,
            change === "authorization" ? "authorization-changed" : "user-paused",
          );
        else if (change === "lead device") service.resume(leadId, "another-device");
        else
          service.registry.update(leadId, (lead) => {
            if (change === "assignment") lead.lanes = [];
            if (change === "workspace") lead.lanes[0].workspaceId = "another-workspace";
            if (change === "provider") lead.lanes[0].agent = "codex";
            if (change === "lead generation") lead.createdAt = "2026-12-15T00:00:01Z";
          });
        return original.call(this, check, write) as T;
      });
    }
    const start = f.writes.length;
    const result = await f.web.serialSchedule({
      operation: "schedule-dispatch",
      ...target,
      permitId: ready.permitId,
      restrictNativePolicy: false,
    });
    if (change === "none") {
      expect(result).toMatchObject({ accepted: true });
      expect(
        f.writes
          .slice(start)
          .filter(({ method }) => method === "session/prompt")
          .map(({ params }) => params.sessionId),
      ).toEqual([f.nativeId(sessionId)]);
      expect(f.receipt(target.requestId)).toMatchObject({ status: "accepted" });
      await f.finishTurn(sessionId);
    } else {
      expect(result).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
      expect(f.writes.slice(start)).toEqual([]);
      if (change !== "early pause")
        expect(f.receipt(target.requestId)).toMatchObject({ status: "not-dispatched" });
      if (change === "lead device") {
        const retry = (await f.web.serialScheduleList())[0];
        if (!retry?.next) throw new Error("the same Lead generation lost its queued task");
        const next = {
          ...target,
          expectedRevision: retry.revision,
          requestId: retry.next.requestId,
        };
        const retried = await f.web.serialSchedule({ ...next, operation: "schedule-prepare" });
        expect(retried).toMatchObject({ accepted: true, permitId: expect.any(String) });
        expect(
          await f.web.serialSchedule({
            ...next,
            operation: "schedule-dispatch",
            permitId: retried.permitId,
            restrictNativePolicy: false,
          }),
        ).toMatchObject({ accepted: true });
        expect(
          f.writes.slice(start).filter(({ method }) => method === "session/prompt"),
        ).toHaveLength(1);
        await f.finishTurn(sessionId);
      }
    }
  },
);

it.each([
  ["resident", "registered"],
  ["resident", "removed"],
  ["cold", "registered"],
  ["cold", "removed"],
  ["cold", "paused"],
] as const)(
  "checks delegated work at its first irreversible step (%s, %s)",
  async (connection, registration) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    if (connection === "cold") expect(f.confirmExit()).toBe(true);
    const { service, leadId, laneId } = await realWorkerOrchestration(f, sessionId);
    const db = openManagedLedger(f.web.dataDir, true)!;
    onTestFinished(() => db.close());
    const start = f.writes.length;
    const launches = f.launches();
    const original = AntigravityRecoveryLedger.prototype.submitWrite;
    let reachedGate = false;
    vi.spyOn(AntigravityRecoveryLedger.prototype, "submitWrite").mockImplementationOnce(function <
      T,
    >(this: AntigravityRecoveryLedger, check, write: () => T) {
      reachedGate = true;
      const task = db
        .prepare(
          "SELECT request_id,turn_id FROM orchestration_worker_tasks WHERE lead_id=? AND lane_id=?",
        )
        .get(leadId, laneId);
      expect(task).toMatchObject({ request_id: expect.any(String), turn_id: null });
      if (registration === "removed")
        service.registry.discardUnstartedWorkerTask(leadId, laneId, String(task?.request_id));
      if (registration === "paused") service.pause(leadId);
      return original.call(this, check, write) as T;
    });
    const response = await service.call(leadId, "worker_send", {
      worker: "worker-1",
      text: "Independent delegated task",
    });
    expect(reachedGate).toBe(true);
    const result = JSON.parse(response.text);
    if (registration === "registered") {
      expect(result).toMatchObject({ accepted: true, controlOutcome: "accepted" });
      expect(
        f.writes.slice(start).filter(({ method }) => method === "session/prompt"),
      ).toHaveLength(1);
      expect(f.launches() - launches).toBe(connection === "cold" ? 1 : 0);
      await f.finishTurn(sessionId);
    } else {
      expect(f.writes.slice(start)).toEqual([]);
      expect(f.launches()).toBe(launches);
      expect(result).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: registration === "paused" ? "delegation-paused" : "access_changed",
      });
    }
  },
);

it.each([
  ["stop", "unchanged"],
  ["stop", "paused"],
  ["stop", "unassigned"],
  ["settings", "unchanged"],
  ["settings", "paused"],
  ["settings", "unassigned"],
] as const)(
  "rechecks delegated %s at the ACP write after becoming %s",
  async (operation, change) => {
    const f = fixture();
    const { sessionId } = await f.create();
    if (operation === "settings") await f.finishTurn(sessionId);
    const { service, leadId } = await realWorkerOrchestration(f, sessionId);
    const submit = AntigravityRecoveryLedger.prototype.submitWrite;
    const writes = vi.spyOn(AntigravityRecoveryLedger.prototype, "submitWrite");
    writes.mockImplementationOnce(function (check, write) {
      if (change === "paused") service.pause(leadId);
      else if (change === "unassigned")
        service.registry.update(leadId, (lead) => {
          lead.lanes = [];
        });
      return submit.call(this, check, write);
    });
    const before = f.writes.length;
    const endpoint = await service.call(leadId, `worker_${operation}`, {
      worker: "worker-1",
      ...(operation === "settings" && { modelId: "second" }),
    });
    expect(writes).toHaveBeenCalledTimes(1);
    if (change === "unchanged") {
      expect(JSON.parse(endpoint.text)).toMatchObject({ accepted: true });
      expect(f.writes.slice(before).map(({ method }) => method)).toEqual([
        operation === "stop" ? "session/cancel" : "session/set_config_option",
      ]);
      return;
    }
    expect(JSON.parse(endpoint.text)).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: change === "paused" ? "delegation-paused" : "worker-not-assigned",
    });
    expect(f.writes.slice(before)).toEqual([]);
    if (operation !== "stop") return;
    const current = await f.live(sessionId);
    expect(current).toMatchObject({ status: "running" });
    await expect(
      f.web.managedControl({
        operation: "stop",
        sessionId,
        requestId: randomUUID(),
        runtimeBootId: current.runtimeBootId,
        expectedRevision: current.revision,
        experimentalEnabled: true,
        deviceId,
        turnId: current.turnId,
      }),
    ).resolves.toMatchObject({ accepted: true });
    expect(f.writes.slice(before).map(({ method }) => method)).toEqual(["session/cancel"]);
  },
);

it.each(["unchanged", "lost lease", "old work appeared"] as const)(
  "settles the written stop and separately authorizes the pending approval answer (%s)",
  async (change) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.awaitApproval(sessionId, 919n);
    const binding = f.binding(sessionId);
    const lease = f.activeLease();
    if (binding.status !== "active" || lease?.state !== "active")
      throw new Error("Expected an active shared slot");
    const live = await f.live(sessionId);
    const requestId = randomUUID();
    const before = f.writes.length;
    const submit = AntigravityRecoveryLedger.prototype.submitWrite;
    const writes = vi
      .spyOn(AntigravityRecoveryLedger.prototype, "submitWrite")
      .mockImplementationOnce(function (check, write) {
        const result = submit.call(this, check, write);
        expect(f.writes.slice(before).map(({ method }) => method)).toEqual(["session/cancel"]);
        if (change === "lost lease") {
          const database = openManagedLedger(f.web.dataDir, true)!;
          try {
            expect(
              database
                .prepare(
                  "UPDATE managed_shared_slot_leases SET state='retired' WHERE slot_id=? AND lease_epoch=?",
                )
                .run(lease.slotId, lease.leaseEpoch).changes,
            ).toBe(1);
          } finally {
            database.close();
          }
        } else if (change === "old work appeared") {
          const old = randomUUID();
          claimManagedCommand(f.web.dataDir, old, sessionId, "old-send", deviceId, {
            operation: "send",
            runtimeBootId: randomUUID(),
            executionMode: "antigravity-acp-managed",
            workspaceId,
            agySlot: {
              slotId: lease.slotId,
              hostInstanceId: lease.hostInstanceId,
              bindingCreatedAt: binding.binding.createdAt,
              bindingHostId: lease.bindingHostId,
              leaseEpoch: lease.leaseEpoch,
            },
          });
          dispatchManagedCommand(f.web.dataDir, old);
          expect(f.receipt(old)?.status).toBe("unknown");
        }
        return result;
      });
    const stop = {
      operation: "stop",
      sessionId,
      requestId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      deviceId,
      turnId: live.turnId,
    };
    await expect(f.web.managedControl(stop)).resolves.toMatchObject({ accepted: true });
    expect(writes).toHaveBeenCalledTimes(2);
    const frames = f.writes.slice(before);
    expect(frames[0]).toMatchObject({ method: "session/cancel" });
    if (change === "unchanged")
      expect(frames[1]).toMatchObject({ id: 919n, result: { outcome: { outcome: "cancelled" } } });
    expect(frames).toHaveLength(change === "unchanged" ? 2 : 1);
    expect(f.receipt(requestId)?.status).toBe("accepted");
    await expect(f.web.managedControl(stop)).resolves.toMatchObject({ accepted: true });
    expect(f.writes.slice(before)).toEqual(frames);
  },
);

it.each(["stop", "approve", "settings"] as const)(
  "keeps the original %s preflight refusal after exact handoff clears the conflict",
  async (operation) => {
    const f = fixture();
    const { sessionId } = await f.create();
    if (operation === "settings") await f.finishTurn(sessionId);
    if (operation === "approve") await f.awaitApproval(sessionId, 904n);
    const live = await f.live(sessionId);
    const original = f.binding(sessionId);
    const lease = f.activeLease();
    if (original.status !== "active" || lease?.state !== "active")
      throw new Error("Expected an active binding");
    const { binding } = original;
    const oldRequestId = randomUUID();
    const oldBoot = randomUUID();
    const slot = {
      slotId: lease.slotId,
      hostInstanceId: lease.hostInstanceId,
      leaseEpoch: lease.leaseEpoch,
      bindingHostId: lease.bindingHostId,
      bindingCreatedAt: binding.createdAt,
    };
    claimManagedCommand(f.web.dataDir, oldRequestId, sessionId, "old-send", deviceId, {
      operation: "send",
      runtimeBootId: oldBoot,
      executionMode: "antigravity-acp-managed",
      workspaceId,
      agySlot: slot,
    });
    dispatchManagedCommand(f.web.dataDir, oldRequestId);
    const control = {
      operation,
      sessionId,
      deviceId,
      requestId: randomUUID(),
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      ...(operation !== "settings" && { turnId: live.turnId }),
      ...(operation === "approve" && { approvalId: "904", decision: "deny" }),
      ...(operation === "settings" && { model: "second" }),
    };
    const before = f.writes.length;
    const refused = await f.web.managedControl(control);
    expect(refused).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "control-outcome-unconfirmed",
    });
    expect(f.writes.slice(before)).toEqual([]);

    expect(
      recordAntigravityUpgradeHandoff(
        f.web.dataDir,
        {
          ...slot,
          upgradeId: oldBoot,
          runtimeBootId: oldBoot,
          requestId: oldRequestId,
          sessionId,
          nativeId: binding.nativeId,
          workspaceId,
          deviceId,
          turnId: null,
        },
        {
          kind: "drained",
          admissionFrozen: true,
          originalWorkVerified: true,
          terminalConfirmed: true,
          descendantsVerified: true,
        },
      ),
    ).toBe(true);
    expect(await f.web.managedControl(control)).toEqual(refused);
    expect(f.receipt(control.requestId)).toMatchObject({ status: "not-dispatched" });
    expect(f.writes.slice(before)).toEqual([]);
    await expect(
      f.web.managedControl({ ...control, requestId: randomUUID() }),
    ).resolves.toMatchObject({ accepted: true });
    expect(f.writes.slice(before)).toMatchObject([
      operation === "approve"
        ? { id: 904n }
        : { method: operation === "stop" ? "session/cancel" : "session/set_config_option" },
    ]);
  },
);

it.each([
  ["create", "boolean epoch"],
  ["send", "boolean epoch"],
  ["create", "settled receipt"],
  ["send", "settled receipt"],
  ["create", "different device"],
  ["send", "different device"],
] as const)(
  "%s leaves a changed claim untouched at the final write point (%s)",
  async (operation, change) => {
    const f = fixture();
    const sessionId = operation === "send" ? (await f.create()).sessionId : undefined;
    if (sessionId) await f.finishTurn(sessionId);
    const live = sessionId ? await f.live(sessionId) : undefined;
    const requestId = randomUUID();
    const db = openManagedLedger(f.web.dataDir, true)!;
    onTestFinished(() => db.close());
    const claim = () =>
      db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(requestId);
    const submit = AntigravityRecoveryLedger.prototype.submitWrite;
    const spy = vi.spyOn(AntigravityRecoveryLedger.prototype, "submitWrite");
    // A create first uses the transaction for the new attachment, before its first prompt.
    if (operation === "create") spy.mockImplementationOnce(submit);
    let changed: ReturnType<typeof claim>;
    let before = -1;
    spy.mockImplementationOnce(function (this: AntigravityRecoveryLedger, check, write) {
      expect(claim()).toMatchObject({ phase: "dispatched", result: null, device_id: deviceId });
      before = f.writes.length;
      if (change === "different device")
        db.prepare("UPDATE managed_commands SET device_id=? WHERE request_id=?").run(
          "another-device",
          requestId,
        );
      else if (change === "settled receipt")
        finishManagedCommand(f.web.dataDir, requestId, {
          requestId,
          ...(sessionId && { sessionId }),
          controlOutcome: "not-dispatched",
          accepted: false,
          completed: false,
          reason: "access-changed",
        });
      else
        db.prepare(`UPDATE managed_commands
          SET evidence=json_set(evidence,'$.agySlot.leaseEpoch',json('true'))
          WHERE request_id=? AND json_extract(evidence,'$.agySlot.leaseEpoch')=1`).run(requestId);
      changed = claim();
      return submit.call(this, check, write);
    });
    const outcome =
      sessionId && live
        ? await f.web.managedControl(
            {
              operation: "send",
              sessionId,
              requestId,
              deviceId,
              runtimeBootId: live.runtimeBootId,
              expectedRevision: live.revision,
              experimentalEnabled: true,
              text: "Independent authorized task",
            },
            false,
            { delegated: true, beforeWorkerDispatch: () => {} },
          )
        : await f.create(requestId);
    expect(before).toBeGreaterThanOrEqual(0);
    expect(f.writes.slice(before).filter(({ method }) => method === "session/prompt")).toEqual([]);
    expect(claim()).toEqual(changed);
    expect(outcome).toMatchObject({
      accepted: false,
      controlOutcome: change === "settled receipt" ? "not-dispatched" : "unknown",
      reason: change === "settled receipt" ? "access-changed" : "control-outcome-unconfirmed",
    });
  },
);

it.each(["valid release", "malformed release", "changed claim"] as const)(
  "settles a submitted prompt against its original identity after %s",
  async (change) => {
    const f = fixture();
    const createRequestId = randomUUID();
    const { sessionId } = await f.create(createRequestId);
    await f.finishTurn(sessionId);
    const runtimeBootId = (await f.live(sessionId)).runtimeBootId;
    const original = f.binding(sessionId);
    const lease = f.activeLease();
    if (original.status !== "active" || lease?.state !== "active")
      throw new Error("Expected an active binding");
    const { binding } = original;
    const { service, leadId, laneId } = await realWorkerOrchestration(f, sessionId);
    const leadCreatedAt = service.registry.get(leadId)!.createdAt;
    const db = openManagedLedger(f.web.dataDir, true)!;
    onTestFinished(() => db.close());
    const claim = db.prepare(`SELECT phase,result,request_id,evidence FROM managed_commands
      WHERE session_id=? AND json_extract(evidence,'$.operation')='send'`);
    const before = f.writes.length;
    const written = f.holdNextPromptWrite();
    const task = service.call(leadId, "worker_send", {
      worker: "worker-1",
      text: "Synthetic task before withdrawal",
    });
    const complete = await written;
    let observed: ReturnType<typeof claim.get>;
    try {
      expect(claim.get(sessionId)).toMatchObject({ phase: "dispatched", result: null });
      service.registry.update(leadId, (lead) => {
        lead.lanes = [];
      });
      const released = claim.get(sessionId);
      expect(released).toBeDefined();
      expect(JSON.parse(String(released!.evidence)).releasedWorkerAssignment).toMatchObject({
        leadId,
        laneId: "assigned-worker",
        turnId: null,
      });
      if (change === "malformed release")
        db.prepare(`UPDATE managed_commands SET evidence=json_set(evidence,'$.releasedWorkerAssignment',1)
          WHERE request_id=?`).run(released!.request_id);
      if (change === "changed claim")
        db.prepare(`UPDATE managed_commands SET evidence=json_set(evidence,'$.turnId','wrong-turn')
          WHERE request_id=?`).run(released!.request_id);
      observed = claim.get(sessionId);
    } finally {
      complete();
    }
    const result = JSON.parse((await task).text);
    expect(f.writes.slice(before).map(({ method }) => method)).toEqual(["session/prompt"]);
    if (change === "valid release") {
      expect(result).toMatchObject({ accepted: true, controlOutcome: "accepted" });
      expect(claim.get(sessionId)).toMatchObject({
        phase: "resolved",
        evidence: observed?.evidence,
      });
    } else {
      expect(result).toMatchObject({ accepted: false, controlOutcome: "unknown" });
      expect(claim.get(sessionId)).toEqual(observed);
    }
    await f.finishTurn(sessionId);
    const handoff = {
      upgradeId: runtimeBootId,
      runtimeBootId,
      sessionId,
      nativeId: binding.nativeId,
      bindingCreatedAt: binding.createdAt,
      slotId: lease.slotId,
      leaseEpoch: lease.leaseEpoch,
      bindingHostId: lease.bindingHostId,
      hostInstanceId: lease.hostInstanceId,
      workspaceId,
      deviceId,
      turnId: null,
    };
    const proof = {
      kind: "drained",
      admissionFrozen: true,
      originalWorkVerified: true,
      terminalConfirmed: true,
      descendantsVerified: true,
    } as const;
    expect(
      recordAntigravityUpgradeHandoff(
        f.web.dataDir,
        { ...handoff, requestId: createRequestId },
        proof,
      ),
    ).toBe(true);
    expect(
      recordAntigravityUpgradeHandoff(
        f.web.dataDir,
        { ...handoff, requestId: String(observed?.request_id), leadId, laneId, leadCreatedAt },
        proof,
      ),
    ).toBe(true);
    await f.restartAfterExit();
    expect((await f.live(sessionId)).status).toBe(
      change === "malformed release" ? "outcome-unknown" : "idle",
    );
  },
);

// @vitest-environment node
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
import { readControlReceipt } from "../../../packages/backend/src/control-receipt";
import { antigravityActivityOwner } from "../../../packages/backend/src/sessions/activity-identities";
import { readManagedActivity } from "../../../packages/backend/src/sessions/activity-ledger";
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
import { antigravityWriterPresent } from "../../../packages/backend/src/agents/antigravity/antigravity-writer";
import * as runtimeActivity from "../../../packages/backend/src/local-runtime-activity";
import { workerControlResult } from "../../../packages/backend/src/orchestration-tool-results";
import { BackendStore } from "../../../packages/backend/src/store";
import { WebReadRequests } from "../../../packages/backend/src/web-read";
import { projectSettings } from "../electron/main/web/session-projection";

type Frame = { id: bigint; method: string; params: { cwd: string; sessionId: string } };
const workspaceId = "work";
const deviceId = "desktop-local";

function fixture(
  invalidWorkspace = false,
  resetOnResume = false,
  efforts?: Record<string, string[]>,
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
  let slotDir = "";
  let holdLoad: ((release: () => void) => void) | undefined;
  let storedReplyId: string | undefined;
  let historyFailure: "load" | "close" | undefined;
  let closeAfterHistory = false;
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
                        ...(storedReplyId && { messageId: storedReplyId }),
                        content: { type: "text", text: "Stored shared reply" },
                      },
                    },
                  });
                  const reply = () => {
                    if (historyFailure === "load") {
                      historyFailure = undefined;
                      respond({ id, error: { code: -32603n, message: "Fixture load failed" } });
                    } else {
                      closeAfterHistory = historyFailure === "close";
                      respond({ id, result: { configOptions: optionsFor(params.sessionId) } });
                    }
                  };
                  if (holdLoad) holdLoad(reply);
                  else reply();
                  holdLoad = undefined;
                  break;
                }
                case "session/close":
                  if (closeAfterHistory) {
                    closeAfterHistory = false;
                    historyFailure = undefined;
                    respond({ id, error: { code: -32603n, message: "Fixture close failed" } });
                  } else respond({ id, result: { configOptions: choices } });
                  break;
                case "session/resume":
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
          const acp = new AntigravityAcp(input, sink, { sharedSessions: {}, timeout: 500 });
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
  const reply = (sessionId: string, content: string, messageId?: string) => {
    respond({
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          ...(messageId && { messageId }),
          content: { type: "text", text: content },
        },
      },
    });
  };
  const done = (sessionId: string, stopReason = "end_turn") => {
    expect(confirmed.has(sessionId)).toBe(false);
    confirmed.add(sessionId);
    respond({ id: promptReplies.get(sessionId)?.id, result: { stopReason } });
  };
  const nativeId = (sessionId: string) => store.sessions.nativeRefHint(sessionId)!;
  const requestPermission = (
    sessionId: string,
    id: bigint,
    toolCall: Record<string, unknown>,
    kind: string,
  ) =>
    respond({
      method: "session/request_permission",
      id,
      params: {
        sessionId,
        toolCall,
        options: [{ optionId: "deny", name: "Deny", kind }],
      },
    });
  return {
    create,
    recordedActivity(sessionId: string) {
      const current = binding(sessionId);
      if (current.status !== "active") throw new Error("expected an active shared binding");
      return readManagedActivity(data, store.sessions.identitySalt(), [
        antigravityActivityOwner(current.binding),
      ])[0];
    },
    async activityAt(sessionId: string) {
      const catalog = (await web.request({ operation: "catalog" })) as {
        sessions: { id: string; updated_at: string | null }[];
      };
      return Date.parse(catalog.sessions.find(({ id }) => id === sessionId)?.updated_at ?? "");
    },
    observeUpdate(sessionId: string, send: () => void, status?: string) {
      const observed = Promise.withResolvers<void>();
      publish.mockImplementation((target, type, _payload, live) => {
        if (target === sessionId && type === "snapshot" && (!status || status === live.status))
          observed.resolve();
      });
      send();
      return observed.promise;
    },
    echo(sessionId: string, messageId: string, text: string) {
      respond({
        method: "session/update",
        params: {
          sessionId: nativeId(sessionId),
          update: {
            sessionUpdate: "user_message_chunk",
            messageId,
            content: { type: "text", text },
          },
        },
      });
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
    replaceTrajectory(id: string) {
      const file = path.join(slotDir, "conversations", id + ".db");
      renameSync(file, file + ".previous");
      copyFileSync(file + ".previous", file);
    },
    update(sessionId: string, update: Record<string, unknown>) {
      respond({ method: "session/update", params: { sessionId: nativeId(sessionId), update } });
    },
    storeReplyIdentity(id: string) {
      storedReplyId = id;
    },
    failNextHistoryAt(phase: "load" | "close") {
      historyFailure = phase;
    },
    requestPermission,
    permission: (
      sessionId: string,
      id = 900n,
      kind = "reject_once",
      toolCallId = "fixture-tool",
      described = true,
    ) => {
      const toolCall = {
        sessionUpdate: "tool_call",
        toolCallId,
        ...(described && {
          name: "mcp_fixture_lookup",
          kind: "other",
          title: "Fixture lookup",
          status: "pending",
          args: { query: "fixture" },
          rawInput: { query: "fixture" },
        }),
      };
      respond({ method: "session/update", params: { sessionId, update: toolCall } });
      requestPermission(sessionId, id, toolCall, kind);
    },
    async awaitApproval(
      sessionId: string,
      id: bigint,
      kind?: string,
      toolCallId?: string,
      described?: boolean,
    ) {
      const waiting = Promise.withResolvers<void>();
      publish.mockImplementation((target, _type, _payload, live) => {
        if (
          target === sessionId &&
          Array.isArray(live?.approvals) &&
          live.approvals.some((approval) => approval.requestId === String(id))
        )
          waiting.resolve();
      });
      this.permission(nativeId(sessionId), id, kind, toolCallId, described);
      await waiting.promise;
    },
    badPromptReply: (sessionId: string) =>
      respond({
        jsonrpc: "1.0",
        id: promptReplies.get(sessionId)?.id,
        result: { stopReason: "end_turn" },
      }),
    beginRetirement: () => {
      const retire = owner?.beforeLoginRetirement();
      expect(retire).toBeTypeOf("function");
      retire?.();
    },
    confirmExit: () => closeOwner?.(),
    retireSlotLease() {
      const lease = readSharedSlotLease(data, path.join(home, ".gemini"));
      if (lease?.state !== "active") throw new Error("expected an active shared lease");
      expect(retireSharedSlotLease(data, lease)).toBe(true);
    },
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
    async finishTurn(sessionId: string, stopReason?: string) {
      const idle = Promise.withResolvers<void>();
      publish.mockImplementation((id, type, _payload, live) => {
        if (id === sessionId && type === "snapshot" && live.status === "idle") idle.resolve();
      });
      done(nativeId(sessionId), stopReason);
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
    ledgerFile: path.join(data, "codex-managed", "executions.sqlite"),
    receipt: (requestId: string) => readControlReceipt(data, { requestId, deviceId }),
    workerResult: (request: Parameters<typeof workerControlResult>[1], reply: unknown) =>
      workerControlResult(data, request, reply),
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

it("advances directory activity for a delegated shared turn only on native opening and settlement", async () => {
  const f = fixture();
  const createdAt = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(createdAt);
  const { sessionId } = await f.create();
  await f.observeUpdate(sessionId, () =>
    f.reply(f.nativeId(sessionId), "Old reply", "previous-reply"),
  );
  await f.finishTurn(sessionId);
  expect(await f.activityAt(sessionId)).toBe(createdAt);

  clock.mockReturnValue(createdAt + 100);
  const live = await f.live(sessionId);
  const text = "Start this task";
  const requestId = randomUUID();
  await expect(
    f.web.managedControl(
      {
        operation: "send",
        sessionId,
        requestId,
        deviceId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        text,
      },
      false,
      { delegated: true, beforeWorkerDispatch: () => {} },
    ),
  ).resolves.toMatchObject({ accepted: true });
  expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(2);
  expect(await f.activityAt(sessionId)).toBe(createdAt);
  await f.observeUpdate(sessionId, () =>
    f.reply(f.nativeId(sessionId), "Delayed old reply chunk", "previous-reply"),
  );
  await f.observeUpdate(sessionId, () =>
    f.reply(f.nativeId(sessionId), "Another chunk of the same old reply", "previous-reply"),
  );
  expect(await f.activityAt(sessionId)).toBe(createdAt);

  clock.mockReturnValue(createdAt + 200);
  await f.observeUpdate(sessionId, () => f.echo(sessionId, "opening-message", text));
  expect(f.recordedActivity(sessionId)).toBe(createdAt + 200);
  expect(await f.activityAt(sessionId)).toBe(createdAt + 200);

  clock.mockReturnValue(createdAt + 300);
  await f.observeUpdate(sessionId, () => f.reply(f.nativeId(sessionId), "Still running"));
  await f.observeUpdate(sessionId, () => f.tool(f.nativeId(sessionId), "fixture-tool"));
  expect(await f.activityAt(sessionId)).toBe(createdAt + 200);

  clock.mockReturnValue(createdAt + 400);
  await f.finishTurn(sessionId);
  expect(await f.activityAt(sessionId)).toBe(createdAt + 400);
  clock.mockReturnValue(createdAt + 500);
  await expect(f.readers.events({ sessionId, limit: 10 })).resolves.toMatchObject({
    events: [{ kind: "agent-message", content: "Stored shared reply" }],
  });
  expect(await f.activityAt(sessionId)).toBe(createdAt + 400);
});

it("counts native approvals and proven decisions without using the local permission write", async () => {
  const f = fixture();
  const createdAt = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(createdAt);
  const { sessionId } = await f.create();
  clock.mockReturnValue(createdAt + 100);
  await f.observeUpdate(sessionId, () =>
    f.echo(sessionId, "opening-message", "Synthetic first turn"),
  );
  expect(await f.activityAt(sessionId)).toBe(createdAt + 100);

  clock.mockReturnValue(createdAt + 200);
  await f.awaitApproval(sessionId, 900n);
  expect(await f.activityAt(sessionId)).toBe(createdAt + 200);

  clock.mockReturnValue(createdAt + 300);
  const live = await f.live(sessionId);
  await expect(
    f.web.managedControl({
      operation: "approve",
      sessionId,
      requestId: randomUUID(),
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      turnId: live.turnId,
      approvalId: "900",
      decision: "deny",
    }),
  ).resolves.toMatchObject({ accepted: true });
  expect(await f.activityAt(sessionId)).toBe(createdAt + 200);

  clock.mockReturnValue(createdAt + 400);
  await f.observeUpdate(sessionId, () => f.reply(f.nativeId(sessionId), "Unattributed text"));
  expect(await f.activityAt(sessionId)).toBe(createdAt + 200);

  clock.mockReturnValue(createdAt + 450);
  await f.observeUpdate(sessionId, () =>
    f.update(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "fixture-tool",
      status: "failed",
    }),
  );
  expect(await f.activityAt(sessionId)).toBe(createdAt + 450);

  clock.mockReturnValue(createdAt + 500);
  await f.observeUpdate(
    sessionId,
    () => f.badPromptReply(f.nativeId(sessionId)),
    "outcome-unknown",
  );
  expect(await f.activityAt(sessionId)).toBe(createdAt + 450);
});

async function sendActivityPrompt(f: ReturnType<typeof fixture>, sessionId: string) {
  const live = await f.live(sessionId);
  await expect(
    f.web.managedControl({
      operation: "send",
      sessionId,
      requestId: randomUUID(),
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      text: "Independent new work",
    }),
  ).resolves.toMatchObject({ accepted: true });
}

function expectActivity(f: ReturnType<typeof fixture>, sessionId: string, at: number) {
  expect(f.recordedActivity(sessionId)).toBe(at);
  return expect(f.activityAt(sessionId)).resolves.toBe(at);
}

it.each([
  ["load", false],
  ["load", true],
  ["close", false],
] as const)(
  "keeps verified history exclusion after %s failure (process replaced: %s)",
  async (phase, reattach) => {
    const f = fixture();
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const { sessionId: a } = await f.create();
    clock.mockReturnValue(start + 100);
    await f.finishTurn(a);
    await expectActivity(f, a, start + 100);

    clock.mockReturnValue(start + 150);
    f.storeReplyIdentity("seen-only-in-history");
    f.failNextHistoryAt(phase);
    const beforeRead = f.writes.length;
    await expect(f.readers.events({ sessionId: a, limit: 10 })).rejects.toThrow();
    const historyMethods = f.writes.slice(beforeRead).map(({ method }) => method);
    expect(historyMethods).toContain("session/load");
    if (phase === "close") {
      const load = historyMethods.indexOf("session/load");
      expect(historyMethods.slice(load + 1)).toContain("session/close");
    }
    if (reattach) expect(f.confirmExit()).toBe(true);

    clock.mockReturnValue(start + 200);
    const { sessionId: b } = await f.create();
    await sendActivityPrompt(f, a);
    clock.mockReturnValue(start + 300);
    await f.observeUpdate(b, () => f.reply(f.nativeId(b), "B began", "b-live"));
    await expectActivity(f, a, start + 100);
    await expectActivity(f, b, start + 300);

    clock.mockReturnValue(start + 400);
    await f.observeUpdate(a, () =>
      f.reply(f.nativeId(a), "Stored shared reply", "seen-only-in-history"),
    );
    await expectActivity(f, a, start + 100);
    await expectActivity(f, b, start + 300);

    clock.mockReturnValue(start + 600);
    await f.finishTurn(a, "refusal");
    await expectActivity(f, a, start + 100);
    await expectActivity(f, b, start + 300);
    expect(f.writes.filter(({ method }) => method === "session/prompt")).toHaveLength(3);
    await f.finishTurn(b);
  },
);

it.each(["", "   "])(
  "keeps the first reply pending until same-ID text arrives (%j)",
  async (empty) => {
    const f = fixture();
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const { sessionId: a } = await f.create();
    clock.mockReturnValue(start + 100);
    await f.finishTurn(a);
    clock.mockReturnValue(start + 200);
    const { sessionId: b } = await f.create();
    await sendActivityPrompt(f, a);
    clock.mockReturnValue(start + 300);
    await f.observeUpdate(b, () => f.reply(f.nativeId(b), "B began", "b-live"));

    const update = async (delta: number, text: string, expected: number) => {
      clock.mockReturnValue(start + delta);
      await f.observeUpdate(a, () => f.reply(f.nativeId(a), text, "first-a-reply"));
      await expectActivity(f, a, start + expected);
      await expectActivity(f, b, start + 300);
    };
    await update(400, empty, 100);
    await update(500, "First valid text", 500);
    await update(550, " Continued text", 500);
    clock.mockReturnValue(start + 600);
    await f.finishTurn(a);
    await expectActivity(f, a, start + 600);
    await expectActivity(f, b, start + 300);
    await f.finishTurn(b);
  },
);

it.each([
  { toolStatus: undefined, cardStatus: undefined, kind: "reject_once" },
  { toolStatus: undefined, cardStatus: undefined, kind: "allow_always" },
  { toolStatus: undefined, cardStatus: "pending", kind: "reject_once" },
  { toolStatus: "pending", cardStatus: "in_progress", kind: "reject_once" },
] as const)(
  "counts approval blocking and same-tool progress ($toolStatus, $cardStatus, $kind)",
  async ({ toolStatus, cardStatus, kind }) => {
    const f = fixture();
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const { sessionId } = await f.create();
    const tool = {
      toolCallId: "identified-tool",
      name: "mcp_fixture_lookup",
      title: "Fixture lookup",
      kind: "other",
      rawInput: { query: "fixture" },
    };
    clock.mockReturnValue(start + 100);
    await f.observeUpdate(sessionId, () => f.echo(sessionId, "live-user", "Synthetic first turn"));
    clock.mockReturnValue(start + 150);
    await f.observeUpdate(sessionId, () =>
      f.update(sessionId, {
        ...tool,
        sessionUpdate: "tool_call",
        ...(toolStatus === undefined ? {} : { status: toolStatus }),
      }),
    );
    await expectActivity(f, sessionId, start + 100);

    clock.mockReturnValue(start + 200);
    await f.observeUpdate(
      sessionId,
      () =>
        f.requestPermission(
          f.nativeId(sessionId),
          900n,
          { ...tool, ...(cardStatus === undefined ? {} : { status: cardStatus }) },
          kind,
        ),
      "waiting-approval",
    );
    const live = await f.live(sessionId);
    expect(live).toMatchObject({
      approvals: [{ requestId: "900", supported: kind === "reject_once" }],
    });
    await expectActivity(f, sessionId, start + 200);
    if (kind === "allow_always") {
      expect(f.writes.filter(({ id }) => id === 900n)).toEqual([]);
      await f.finishTurn(sessionId);
      return;
    }

    clock.mockReturnValue(start + 300);
    await expect(
      f.web.managedControl({
        operation: "approve",
        sessionId,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        turnId: live.turnId,
        approvalId: "900",
        decision: "deny",
      }),
    ).resolves.toMatchObject({ accepted: true });
    expect(f.writes.filter(({ id }) => id === 900n)).toHaveLength(1);
    await expectActivity(f, sessionId, start + 200);

    const progress = (status?: string) =>
      f.observeUpdate(sessionId, () =>
        f.update(sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId: tool.toolCallId,
          ...(status === undefined ? {} : { status }),
        }),
      );
    clock.mockReturnValue(start + 400);
    await progress(cardStatus);
    await expectActivity(f, sessionId, start + 200);
    clock.mockReturnValue(start + 500);
    await progress("completed");
    await expectActivity(f, sessionId, start + 500);
    clock.mockReturnValue(start + 550);
    await progress("completed");
    await expectActivity(f, sessionId, start + 500);
    await f.finishTurn(sessionId);
  },
);

it("keeps activity unchanged when an approval's operation conflicts with the same-ID tool", async () => {
  const f = fixture();
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  const { sessionId } = await f.create();
  clock.mockReturnValue(start + 100);
  await f.observeUpdate(sessionId, () => f.echo(sessionId, "live-user", "Synthetic first turn"));
  const tool = {
    toolCallId: "identified-tool",
    name: "mcp_fixture_lookup",
    title: "Fixture lookup",
    kind: "other",
    rawInput: { query: "target A" },
    status: "pending",
  };
  clock.mockReturnValue(start + 150);
  await f.observeUpdate(sessionId, () =>
    f.update(sessionId, { ...tool, sessionUpdate: "tool_call" }),
  );

  clock.mockReturnValue(start + 200);
  await f.observeUpdate(
    sessionId,
    () =>
      f.requestPermission(
        f.nativeId(sessionId),
        900n,
        { ...tool, rawInput: { query: "target B" } },
        "reject_once",
      ),
    "waiting-approval",
  );
  await expect(f.live(sessionId)).resolves.toMatchObject({ approvals: [{ requestId: "900" }] });
  await expectActivity(f, sessionId, start + 100);
  await f.finishTurn(sessionId);
});

it.each([
  "history reply",
  "unidentified replay",
  "reattached reply",
  "reattached user echo",
  "reattached tool",
  "empty tool ID",
  "tool without state",
])("does not treat %s as evidence that a shared prompt ran", async (stale) => {
  const f = fixture();
  const createdAt = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(createdAt);
  const { sessionId } = await f.create();
  const native = f.nativeId(sessionId);
  const firstText = "Synthetic first turn";
  const oldTool = {
    sessionUpdate: "tool_call",
    toolCallId: "old-tool",
    kind: "read",
    status: "completed",
  };

  clock.mockReturnValue(createdAt + 100);
  await f.observeUpdate(sessionId, () => f.echo(sessionId, "old-user", firstText));
  await f.observeUpdate(sessionId, () => f.reply(native, "old reply", "old-reply"));
  await f.observeUpdate(sessionId, () => f.update(sessionId, oldTool));
  clock.mockReturnValue(createdAt + 200);
  await f.finishTurn(sessionId);

  if (stale === "history reply" || stale === "unidentified replay") {
    if (stale === "history reply") f.storeReplyIdentity("from-history");
    await expect(f.readers.events({ sessionId, limit: 10 })).resolves.toMatchObject({
      events: [{ kind: "agent-message", content: "Stored shared reply" }],
    });
  }
  if (stale.startsWith("reattached")) expect(f.confirmExit()).toBe(true);

  clock.mockReturnValue(createdAt + 300);
  const live = await f.live(sessionId);
  await expect(
    f.web.managedControl(
      {
        operation: "send",
        sessionId,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        text: stale === "reattached user echo" ? firstText : "next real task",
      },
      false,
      { delegated: true, beforeWorkerDispatch: () => {} },
    ),
  ).resolves.toMatchObject({ accepted: true });

  clock.mockReturnValue(createdAt + 400);
  await f.observeUpdate(sessionId, () => {
    switch (stale) {
      case "history reply":
      case "unidentified replay":
        f.reply(native, "Stored shared reply", "from-history");
        break;
      case "reattached reply":
        f.reply(native, "old reply", "old-reply");
        break;
      case "reattached user echo":
        f.echo(sessionId, "old-user", firstText);
        break;
      case "reattached tool":
        f.update(sessionId, oldTool);
        break;
      case "empty tool ID":
        f.update(sessionId, { ...oldTool, toolCallId: " ", status: "not-a-state" });
        break;
      case "tool without state":
        f.update(sessionId, { sessionUpdate: "tool_call", toolCallId: "no-state" });
        break;
    }
  });
  expect(f.recordedActivity(sessionId)).toBe(createdAt + 200);
  expect(await f.activityAt(sessionId)).toBe(createdAt + 200);

  clock.mockReturnValue(createdAt + 500);
  await f.finishTurn(sessionId, "refusal");
  expect(f.recordedActivity(sessionId)).toBe(createdAt + 200);
});

it.each(["reply", "tool"])(
  "lets the first verified native %s open a reattached prompt once",
  async (kind) => {
    const f = fixture();
    const createdAt = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(createdAt);
    const { sessionId } = await f.create();
    clock.mockReturnValue(createdAt + 100);
    await f.finishTurn(sessionId);
    expect(f.confirmExit()).toBe(true);

    clock.mockReturnValue(createdAt + 200);
    const live = await f.live(sessionId);
    await expect(
      f.web.managedControl(
        {
          operation: "send",
          sessionId,
          requestId: randomUUID(),
          deviceId,
          runtimeBootId: live.runtimeBootId,
          expectedRevision: live.revision,
          experimentalEnabled: true,
          text: "new activity",
        },
        false,
        { delegated: true, beforeWorkerDispatch: () => {} },
      ),
    ).resolves.toMatchObject({ accepted: true });
    expect(f.recordedActivity(sessionId)).toBe(createdAt + 100);

    clock.mockReturnValue(createdAt + 300);
    await f.observeUpdate(sessionId, () => {
      if (kind === "reply") f.reply(f.nativeId(sessionId), "First real reply", "new-reply");
      else
        f.update(sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: "new-tool",
          kind: "read",
          status: "in_progress",
        });
    });
    expect(f.recordedActivity(sessionId)).toBe(createdAt + 300);

    clock.mockReturnValue(createdAt + 400);
    await f.observeUpdate(sessionId, () =>
      f.reply(f.nativeId(sessionId), "No extra directory activity", "another-message"),
    );
    expect(f.recordedActivity(sessionId)).toBe(createdAt + 300);
    await f.finishTurn(sessionId);
  },
);

it.each([false, true])(
  "binds native approval progress to its tool (other card: %s)",
  async (other) => {
    const f = fixture();
    const createdAt = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(createdAt);
    const { sessionId } = await f.create();
    clock.mockReturnValue(createdAt + 100);
    await f.observeUpdate(sessionId, () =>
      f.echo(sessionId, "opening-message", "Synthetic first turn"),
    );
    clock.mockReturnValue(createdAt + 200);
    await f.awaitApproval(sessionId, 900n);

    if (other) {
      clock.mockReturnValue(createdAt + 250);
      await f.awaitApproval(sessionId, 901n, "reject_once", "other-tool");
    }
    const previous = createdAt + (other ? 250 : 200);
    clock.mockReturnValue(createdAt + 300);
    const live = await f.live(sessionId);
    await expect(
      f.web.managedControl({
        operation: "approve",
        sessionId,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        turnId: live.turnId,
        approvalId: "900",
        decision: "deny",
      }),
    ).resolves.toMatchObject({ accepted: true });
    expect(f.recordedActivity(sessionId)).toBe(previous);

    clock.mockReturnValue(createdAt + 400);
    await f.observeUpdate(sessionId, () => {
      f.update(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: other ? "other-tool" : "fixture-tool",
        kind: "other",
        status: "pending",
      });
    });
    expect(f.recordedActivity(sessionId)).toBe(previous);

    clock.mockReturnValue(createdAt + 500);
    await f.observeUpdate(sessionId, () =>
      f.update(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "fixture-tool",
        status: "failed",
      }),
    );
    expect(f.recordedActivity(sessionId)).toBe(createdAt + 500);
    await f.finishTurn(sessionId);
  },
);

it("records the native waiting state even when no local approval option is supported", async () => {
  const f = fixture();
  const createdAt = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(createdAt);
  const { sessionId } = await f.create();
  clock.mockReturnValue(createdAt + 100);
  await f.observeUpdate(sessionId, () =>
    f.echo(sessionId, "opening-message", "Synthetic first turn"),
  );
  clock.mockReturnValue(createdAt + 200);
  await f.awaitApproval(sessionId, 900n, "allow_always");

  expect(await f.live(sessionId)).toMatchObject({
    status: "waiting-approval",
    approvals: [{ requestId: "900", supported: false }],
  });
  expect(f.recordedActivity(sessionId)).toBe(createdAt + 200);
  expect(await f.activityAt(sessionId)).toBe(createdAt + 200);
  await f.finishTurn(sessionId);
});

it("does not turn an unidentifiable approval tool into opening evidence", async () => {
  const f = fixture();
  const createdAt = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(createdAt);
  const { sessionId } = await f.create();
  clock.mockReturnValue(createdAt + 100);
  await f.awaitApproval(sessionId, 900n, "reject_once", "bare-tool", false);

  expect(await f.live(sessionId)).toMatchObject({ status: "waiting-approval" });
  expect(await f.activityAt(sessionId)).toBe(createdAt);
  expect(f.recordedActivity(sessionId)).toBeUndefined();
  await f.finishTurn(sessionId, "refusal");
});

it("accepts a matching terminal as shared-turn evidence when no streaming update was received", async () => {
  const f = fixture();
  const createdAt = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(createdAt);
  const { sessionId } = await f.create();
  expect(await f.activityAt(sessionId)).toBe(createdAt);
  clock.mockReturnValue(createdAt + 100);
  await f.finishTurn(sessionId);
  expect(f.recordedActivity(sessionId)).toBe(createdAt + 100);
  expect(await f.activityAt(sessionId)).toBe(createdAt + 100);
});

it("does not advance activity from a native report after the shared lease was retired", async () => {
  const f = fixture();
  const createdAt = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(createdAt);
  const { sessionId } = await f.create();
  clock.mockReturnValue(createdAt + 100);
  await f.observeUpdate(sessionId, () =>
    f.echo(sessionId, "opening-message", "Synthetic first turn"),
  );
  expect(f.recordedActivity(sessionId)).toBe(createdAt + 100);

  clock.mockReturnValue(createdAt + 200);
  f.retireSlotLease();
  await f.finishTurn(sessionId);
  expect(f.recordedActivity(sessionId)).toBe(createdAt + 100);
});

it("separates shared-turn activity when a new runner reuses a native prompt RPC ID", async () => {
  const f = fixture();
  const createdAt = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(createdAt);
  const { sessionId } = await f.create();
  clock.mockReturnValue(createdAt + 100);
  await f.finishTurn(sessionId);
  expect(f.recordedActivity(sessionId)).toBe(createdAt + 100);
  for (const step of [200, 400]) {
    expect(f.confirmExit()).toBe(true);
    clock.mockReturnValue(createdAt + step);
    const live = await f.live(sessionId);
    await expect(
      f.web.managedControl(
        {
          operation: "send",
          sessionId,
          requestId: randomUUID(),
          deviceId,
          runtimeBootId: live.runtimeBootId,
          expectedRevision: live.revision,
          experimentalEnabled: true,
          text: "Run again with the same native session",
        },
        false,
        { delegated: true, beforeWorkerDispatch: () => {} },
      ),
    ).resolves.toMatchObject({ accepted: true });
    expect(f.recordedActivity(sessionId)).toBe(createdAt + step - 100);

    clock.mockReturnValue(createdAt + step + 100);
    await f.finishTurn(sessionId);
    expect(f.recordedActivity(sessionId)).toBe(createdAt + step + 100);
  }
  const prompts = f.writes.filter(({ method }) => method === "session/prompt");
  expect(f.launches()).toBe(3);
  expect(prompts).toHaveLength(3);
  expect(prompts[2].id).toBe(prompts[1].id);
});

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

it("reports a closing shared connection through the delegated send acknowledgement", async () => {
  const f = fixture();
  const trace = vi.spyOn(runtimeActivity, "recordLocalRuntimeTrace");
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  f.beginRetirement();
  const { runtimeBootId, revision } = await f.live(sessionId);
  const request = { operation: "send", requestId: randomUUID(), sessionId, deviceId } as const;
  const before = f.writes.slice();
  const revalidate = vi.fn();

  try {
    const ack = await f.web.managedControl(
      {
        ...request,
        runtimeBootId,
        expectedRevision: revision,
        experimentalEnabled: true,
        text: "private fixture prompt",
      },
      false,
      { delegated: true, beforeWorkerDispatch: revalidate },
    );

    expect(ack).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      requestId: request.requestId,
      reason: "operation_busy",
      reasonDetail: "session-retiring",
    });
    expect(f.workerResult(request, ack)).toEqual({
      accepted: false,
      controlOutcome: "not-dispatched",
      requestId: request.requestId,
      reason: "operation_busy",
      reasonDetail: "session-retiring",
    });
    expect(trace).toHaveBeenCalledWith({
      kind: "antigravity-worker-admission",
      stage: "dispatch-refusal",
      result: "connection-closing",
      durationMs: expect.any(Number),
    });
    expect(revalidate).not.toHaveBeenCalled();
    expect(f.writes).toEqual(before);
    expect(f.launches()).toBe(1);
  } finally {
    f.confirmExit();
  }
});

it.each([
  ["still closing", "operation_busy", "connection-closing"],
  ["retirement unconfirmed", "session-unavailable", "slot-retirement-unconfirmed"],
  ["retired", "stale-or-disabled-control", undefined],
  ["lease changed", "stale-or-disabled-control", undefined],
  ["authorization revoked", "authorization-changed", undefined],
] as const)(
  "settles the original delegated send when the resident connection is %s after claim",
  async (stage, reason, category) => {
    const f = fixture();
    const trace = vi.spyOn(runtimeActivity, "recordLocalRuntimeTrace");
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const { runtimeBootId, revision } = await f.live(sessionId);
    const request = { operation: "send", requestId: randomUUID(), sessionId, deviceId } as const;
    const before = f.writes.slice();
    const launches = f.launches();
    const guard = vi.fn(() => {
      if (stage === "authorization revoked") throw new Error("authorization-changed");
    });
    let beganClosing = false;
    vi.mocked(f.readers.antigravityWriter.sharedRefusal).mockImplementation(async () => {
      if (beganClosing) return null;
      const database = new DatabaseSync(f.ledgerFile, {
        readOnly: true,
      });
      try {
        if (
          database
            .prepare("SELECT phase FROM managed_commands WHERE request_id=?")
            .get(request.requestId)?.phase !== "prepared"
        )
          return null;
      } finally {
        database.close();
      }
      beganClosing = true;
      f.beginRetirement();
      if (stage === "retired") expect(f.confirmExit()).toBe(true);
      if (stage === "lease changed") {
        const changed = new DatabaseSync(f.ledgerFile);
        try {
          changed.exec("UPDATE managed_shared_slot_leases SET lease_epoch=lease_epoch+1");
        } finally {
          changed.close();
        }
      }
      if (stage === "retirement unconfirmed") {
        const hold = new DatabaseSync(f.ledgerFile);
        try {
          hold.exec("BEGIN IMMEDIATE");
          expect(f.confirmExit()).toBe(false);
        } finally {
          hold.close();
        }
      }
      return null;
    });

    try {
      const ack = await f.web.managedControl(
        {
          ...request,
          runtimeBootId,
          expectedRevision: revision,
          experimentalEnabled: true,
          text: "offered task remains unsent",
        },
        false,
        { delegated: true, beforeWorkerDispatch: guard },
      );
      expect(beganClosing, JSON.stringify(ack)).toBe(true);
      const refusal = {
        accepted: false,
        controlOutcome: "not-dispatched",
        requestId: request.requestId,
        reason,
        ...(category && { reasonDetail: "session-retiring" }),
      };
      expect(ack).toMatchObject(refusal);
      expect(f.workerResult(request, ack)).toEqual(refusal);
      expect(f.receipt(request.requestId)).toMatchObject({
        found: true,
        status: "not-dispatched",
        ack: refusal,
      });
      if (category) {
        expect(trace).toHaveBeenCalledWith(
          expect.objectContaining({
            stage: "dispatch-refusal",
            result: category,
          }),
        );
      } else {
        expect(ack).not.toHaveProperty("reasonDetail");
      }
      expect(f.writes).toEqual(before);
      expect(f.launches()).toBe(launches);
    } finally {
      f.confirmExit();
    }
  },
  10_000,
);

it("records the pending approval that blocks a shared send before the native write", async () => {
  const f = fixture();
  const trace = vi.spyOn(runtimeActivity, "recordLocalRuntimeTrace");
  const { sessionId } = await f.create();
  await f.awaitApproval(sessionId, 900n);
  const { runtimeBootId, revision } = await f.live(sessionId);
  const request = { operation: "send", requestId: randomUUID(), sessionId, deviceId } as const;
  const before = f.writes.slice();

  await expect(
    f.web.managedControl(
      {
        ...request,
        runtimeBootId,
        expectedRevision: revision,
        experimentalEnabled: true,
        text: "private fixture prompt",
      },
      false,
      { delegated: true },
    ),
  ).resolves.toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    requestId: request.requestId,
    reason: "session-busy",
  });
  expect(trace).toHaveBeenCalledWith({
    kind: "antigravity-worker-admission",
    stage: "dispatch-refusal",
    result: "approval-blocked",
    durationMs: expect.any(Number),
  });
  expect(f.writes).toEqual(before);
});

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
      reason: "operation_busy",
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

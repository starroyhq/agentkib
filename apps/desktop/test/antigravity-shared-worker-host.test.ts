// @vitest-environment node
import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  writeFileSync,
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
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { expect, it, vi, onTestFinished } from "vitest";
import { parseAcpJson, stringifyAcpJson } from "../../../packages/backend/src/acp-json";
import { AcpSessionCommandQueue } from "../../../packages/backend/src/agents/antigravity/acp-shared-sessions";
import { AntigravityAcp } from "../../../packages/backend/src/agents/antigravity/antigravity-acp";
import { AntigravitySessions } from "../../../packages/backend/src/agents/antigravity/antigravity-sessions";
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
import { readHistorySearchSource } from "../../../packages/backend/src/history-search-source";
import { CONTENT_SEARCH_BUDGET } from "../../../packages/backend/src/history-search-store";
import { HistorySearchWorker } from "../../../packages/backend/src/history-search-worker";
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
import { UNRETAINED_CURSOR } from "../../../packages/backend/src/session-paging";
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

type Frame = { id: bigint; method: string; params: { cwd: string; sessionId: string } };
type SettingFrame = Frame["params"] & { configId: string; value: string };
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
  let pageHistory = false;
  let closeChanges: ((id: string) => void) | undefined;
  let holdCloseWrite: ((release: () => void) => void) | undefined;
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
        async spawn(_options, slot, onExit, _retire, beforeSpawn) {
          if (beforeSpawn) await beforeSpawn();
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
                  if (pageHistory)
                    respond({
                      method: "session/update",
                      params: {
                        sessionId: params.sessionId,
                        update: {
                          sessionUpdate: "user_message_chunk",
                          content: { type: "text", text: "Stored shared question" },
                        },
                      },
                    });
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
                  closeChanges?.(params.sessionId);
                  respond({ id, result: { configOptions: choices } });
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
                  const { configId, value } = params as SettingFrame;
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
              if (method === "session/close" && holdCloseWrite) {
                const release = holdCloseWrite;
                holdCloseWrite = undefined;
                release(done);
                return;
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
  vi.spyOn(processHost, "existingAntigravitySharedProcess").mockImplementation(() => owner);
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
    workspace,
    searchInput: (sessionId: string) => ({
      sessionId,
      summary: store.sessions.get(sessionId)!,
      workspacePath: workspace,
      environment: { ...env, PATH: home },
      providerPolicyDataDir: data,
      identitySalt: store.sessions.identitySalt(),
      profiles: [],
    }),
    searchCachePath: path.join(data, "fixture-search.sqlite"),
    addAppSearchBody(id: string) {
      const root = path.join(home, ".gemini", "antigravity", "conversations");
      mkdirSync(root, { recursive: true });
      writeFileSync(path.join(root, id + ".pb"), "Synthetic App trajectory");
      const db = new DatabaseSync(path.join(root, "..", "conversation_summaries.db"));
      try {
        db.exec(`CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT,
          workspace_uris TEXT, last_modified_time TEXT, raw_summary BLOB);
          CREATE TABLE conversations_fts(conversation_id TEXT, chunk_index INTEGER,
            chunk_first_step INTEGER, chunk_last_step INTEGER, user_body TEXT, agent_body TEXT,
            user_step_byte_offsets BLOB, agent_step_byte_offsets BLOB);`);
        db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,NULL)").run(
          id,
          "App duplicate",
          JSON.stringify([pathToFileURL(workspace).href]),
          "2026-12-12T00:00:00Z",
        );
        db.prepare("INSERT INTO conversations_fts VALUES(?,0,0,1,?,?,?,?)").run(
          id,
          "App question",
          "App reply",
          Buffer.from("[[0,0]]"),
          Buffer.from("[[1,0]]"),
        );
      } finally {
        db.close();
      }
    },
    updateSharedIndex(change: string, replace = false) {
      const file = path.join(slotDir, "conversation_summaries.db");
      if (replace) {
        renameSync(file, file + ".previous");
        copyFileSync(file + ".previous", file);
      }
      const db = new DatabaseSync(file);
      try {
        db.exec(change);
      } finally {
        db.close();
      }
    },
    addSharedSearchBody(id: string) {
      const db = new DatabaseSync(path.join(slotDir, "conversation_summaries.db"));
      try {
        db.exec(`CREATE TABLE IF NOT EXISTS conversations_fts(conversation_id TEXT, chunk_index INTEGER,
          chunk_first_step INTEGER, chunk_last_step INTEGER, user_body TEXT, agent_body TEXT,
          user_step_byte_offsets BLOB, agent_step_byte_offsets BLOB)`);
        db.prepare("INSERT INTO conversations_fts VALUES(?,0,0,1,?,?,?,?)").run(
          id,
          "Original question",
          "Original reply",
          Buffer.from("[[0,0]]"),
          Buffer.from("[[1,0]]"),
        );
      } finally {
        db.close();
      }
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
    paginateHistory() {
      pageHistory = true;
    },
    addAppTrajectory(id: string) {
      const root = path.join(home, ".gemini", "antigravity", "conversations");
      mkdirSync(root, { recursive: true });
      writeFileSync(path.join(root, id + ".pb"), "Synthetic App trajectory");
    },
    damageIdeTrajectory(id: string) {
      mkdirSync(path.join(home, ".gemini", "antigravity-ide", "conversations", id + ".pb"), {
        recursive: true,
      });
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
    changeOnClose(callback: (id: string) => void) {
      closeChanges = callback;
    },
    holdNextCloseWrite: () => {
      const started = Promise.withResolvers<() => void>();
      holdCloseWrite = started.resolve;
      return started.promise;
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

it.each([false, true])(
  "refuses shared history management frames without write evidence (cold=%s)",
  async (cold) => {
    for (const conflict of ["same native ID in the App", "external writer"] as const) {
      const f = fixture();
      const { sessionId } = await f.create();
      await f.finishTurn(sessionId);
      if (cold) expect(f.confirmExit()).toBe(true);
      const nativeId = f.nativeId(sessionId);
      if (conflict === "same native ID in the App") f.addAppTrajectory(nativeId);
      else
        vi.mocked(f.readers.antigravityWriter.sharedRefusal).mockResolvedValue(
          "session-open-elsewhere",
        );
      const start = f.writes.length;
      await expect(f.readers.events({ sessionId, limit: 10 })).rejects.toThrow(
        conflict === "external writer" ? "session-open-elsewhere" : "session-read-only",
      );
      expect(f.writes.slice(start)).toEqual([]);
    }
  },
);

it.each([false, true])(
  "browses the proven shared index with no native frames when the same ID is in the App (cold=%s)",
  async (cold) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const nativeId = f.nativeId(sessionId);
    f.addSharedSearchBody(nativeId);
    f.addAppSearchBody(nativeId);
    if (cold) expect(f.confirmExit()).toBe(true);
    const probe = vi.mocked(f.readers.antigravityWriter.sharedRefusal);
    probe.mockClear().mockResolvedValue("session-unavailable");
    const start = f.writes.length;
    const read = (cursor?: string) => f.readers.events({ sessionId, limit: 1, cursor });
    const first = await read();
    expect(first).toMatchObject({
      events: [{ content: "Original reply" }],
      warnings: ["history.warning.partial"],
      next_cursor: expect.any(String),
    });
    await expect(read(first.next_cursor!)).resolves.toMatchObject({
      events: [{ content: "Original question" }],
      next_cursor: null,
    });
    await expect(f.readers.document(sessionId)).resolves.toMatchObject({
      turns: [
        { role: "user", blocks: [{ text: "Original question" }] },
        { role: "assistant", blocks: [{ text: "Original reply" }] },
      ],
      losses: expect.arrayContaining([{ code: "source-content-truncated", count: 1 }]),
    });
    expect(probe).not.toHaveBeenCalled();
    expect(f.writes.slice(start)).toEqual([]);
    f.updateSharedIndex(changeIndexReply, cold);
    await expect(read(first.next_cursor!)).rejects.toThrow("TRANSCRIPT_CURSOR_STALE");
    const refreshed = await read();
    expect(refreshed).toMatchObject({
      events: [{ content: "Updated original slot reply" }],
      next_cursor: expect.any(String),
    });
    f.replaceTrajectory(nativeId);
    await expect(read(refreshed.next_cursor!)).rejects.toThrow("TRANSCRIPT_CURSOR_STALE");
    expect(f.writes.slice(start)).toEqual([]);
  },
);

const changeIndexReply = "UPDATE conversations_fts SET agent_body='Updated original slot reply'";

it.each([
  { read: "events", cold: false, change: "replace" },
  { read: "events", cold: true, change: "replace" },
  { read: "document", cold: false, change: "replace" },
  { read: "events", cold: false, change: "update" },
  { read: "document", cold: false, change: "update" },
] as const)(
  "rejects $read when the shared index changes after initial resolution ($change, cold=$cold)",
  async ({ read, cold, change }) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    f.addSharedSearchBody(f.nativeId(sessionId));
    if (cold) expect(f.confirmExit()).toBe(true);
    const start = f.writes.length;
    const task =
      read === "events"
        ? f.readers.events({ sessionId, limit: 10 })
        : f.readers.document(sessionId);
    f.updateSharedIndex(changeIndexReply, change === "replace");
    await expect(task).rejects.toThrow("history-source-unavailable");
    await expect(f.readers.events({ sessionId, limit: 10 })).resolves.toMatchObject({
      events: [{ content: "Original question" }, { content: "Updated original slot reply" }],
    });
    expect(f.writes.slice(start)).toEqual([]);
  },
);

it.each([false, true])(
  "invalidates a subscription's cached index page after an index change (replace=%s)",
  async (replace) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    f.addSharedSearchBody(f.nativeId(sessionId));
    const cache = new SessionSnapshotHistory();
    const provider = f.web.sessionProviders.require("antigravity");
    const live = await f.live(sessionId);
    const version = async () => provider.snapshotHistoryVersion!(sessionId, live, 0n);
    const load = vi.fn(async () =>
      snapshotHistoryFromPage(
        await f.readers.events({ sessionId, limit: 10, retainCursor: false }),
        f.web.dataDir,
        sessionId,
      ),
    );
    const read = () => cache.read(sessionId, version, load);
    const start = f.writes.length;
    const first = await read();
    expect(first.items).toMatchObject([
      { content: "Original question" },
      { content: "Original reply" },
    ]);
    await expect(read()).resolves.toEqual(first);
    expect(load).toHaveBeenCalledTimes(1);
    f.updateSharedIndex(changeIndexReply, replace);
    await expect(read()).resolves.toMatchObject({
      items: [{ content: "Original question" }, { content: "Updated original slot reply" }],
    });
    expect(load).toHaveBeenCalledTimes(2);
    expect(f.writes.slice(start)).toEqual([]);
  },
);

it.each([
  { empty: "text", cold: false, denied: false },
  { empty: "offsets", cold: false, denied: false },
  { empty: "offsets", cold: true, denied: false },
  { empty: "text", cold: false, denied: true },
] as const)(
  "treats an index without $empty as uncovered history (cold=$cold, denied=$denied)",
  async ({ empty, cold, denied }) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    f.addSharedSearchBody(f.nativeId(sessionId));
    if (cold) expect(f.confirmExit()).toBe(true);
    f.updateSharedIndex(
      empty === "text"
        ? "UPDATE conversations_fts SET user_body='',agent_body=''"
        : "UPDATE conversations_fts SET user_step_byte_offsets='[]',agent_step_byte_offsets='[]'",
    );
    const probe = vi.mocked(f.readers.antigravityWriter.sharedRefusal);
    probe.mockClear();
    if (denied) probe.mockResolvedValue("session-open-elsewhere");
    const start = f.writes.length;
    const result = f.readers.events({ sessionId, limit: 10 });
    if (denied) {
      await expect(result).rejects.toThrow("session-open-elsewhere");
      await expect(f.readers.document(sessionId)).rejects.toThrow("session-open-elsewhere");
      expect(f.writes.slice(start)).toEqual([]);
      return;
    }
    await expect(result).resolves.toMatchObject({
      events: [{ content: "Stored shared reply" }],
    });
    await expect(f.readers.document(sessionId)).resolves.toMatchObject({
      turns: [{ blocks: [{ text: "Stored shared reply" }] }],
    });
    expect(probe).toHaveBeenCalled();
    expect(f.writes.slice(start).filter(({ method }) => method === "session/load")).toHaveLength(2);
    expect(f.writes.slice(start).some(({ method }) => method === "session/prompt")).toBe(false);
  },
);

it("rechecks write proof at a cold history startup before spawning ACP", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  expect(f.confirmExit()).toBe(true);
  const prior = f.writes.length;
  const probe = vi.mocked(f.readers.antigravityWriter.sharedRefusal);
  probe
    .mockReset()
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(null)
    .mockImplementationOnce(async () => {
      f.addAppTrajectory(f.nativeId(sessionId));
      return null;
    });
  await expect(f.readers.events({ sessionId, limit: 10 })).rejects.toThrow("session-read-only");
  expect(f.launches()).toBe(1);
  expect(f.writes.slice(prior)).toEqual([]);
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

it.each(["events", "document"] as const)(
  "pins the shared trajectory before %s leaves initial resolution",
  async (method) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const before = f.writes.length;
    const result =
      method === "events"
        ? f.readers.events({ sessionId, limit: 10 })
        : f.readers.document(sessionId);
    // Initial resolve has already verified the binding and physical DB synchronously.
    f.replaceTrajectory(f.nativeId(sessionId));
    await expect(result).rejects.toThrow("session-unavailable");
    expect(f.writes.slice(before)).toEqual([]);
  },
);

it("keeps a shared-history cursor on its original physical database", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  f.paginateHistory();
  const first = await f.readers.events({ sessionId, limit: 1 });
  expect(first.events).toMatchObject([{ content: "Stored shared reply" }]);
  expect(first.next_cursor).not.toBeNull();

  const readOlder = () => f.readers.events({ sessionId, cursor: first.next_cursor, limit: 1 });
  expect((await readOlder()).events).toMatchObject([{ content: "Stored shared question" }]);
  f.replaceTrajectory(f.nativeId(sessionId));
  await expect(readOlder()).rejects.toThrow(REMOTE_ERROR_CODES.transcriptCursorStale);
  expect(f.writes.filter(({ method }) => method === "session/load")).toHaveLength(1);
});

it("does not resolve or replay the default source with a shared cursor after binding loss", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  f.paginateHistory();
  const first = await f.readers.events({ sessionId, limit: 1 });
  expect(first.events).toMatchObject([{ content: "Stored shared reply" }]);
  expect(first.next_cursor).not.toBeNull();

  const original = await f.readers.resolve(sessionId);
  vi.spyOn(f.readers.antigravityWriter, "refusal").mockResolvedValue(null);
  vi.spyOn(AntigravitySessions.prototype, "optionalReadCommand").mockReturnValue({
    executable: "synthetic",
    args: ["acp"],
  });
  const list = vi
    .spyOn(AntigravitySessions.prototype, "list")
    .mockResolvedValue({ sessions: [original.native], incomplete: false });
  const replay = vi.spyOn(AntigravitySessions.prototype, "readReplay").mockResolvedValue({
    session: {
      id: f.nativeId(sessionId),
      workspace: original.workspace,
      title: null,
      created_at: null,
      updated_at: null,
    },
    updates: [
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Other source" } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Other reply" } },
    ],
  });
  const ledger = path.join(f.web.dataDir, "codex-managed", "executions.sqlite");
  renameSync(ledger, ledger + ".held");
  try {
    await expect(
      f.readers.events({ sessionId, cursor: first.next_cursor, limit: 1 }),
    ).rejects.toThrow(REMOTE_ERROR_CODES.transcriptCursorStale);
    expect(list).not.toHaveBeenCalled();
    expect(replay).not.toHaveBeenCalled();
  } finally {
    renameSync(ledger + ".held", ledger);
  }
});

it("keeps a shared cursor across background reads which retain no cursor", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  await f.finishTurn(sessionId);
  f.paginateHistory();
  const first = await f.readers.events({ sessionId, limit: 1 });
  expect(first.next_cursor).not.toBeNull();
  for (let i = 0; i < 4; i++) {
    const transient = await f.readers.events({ sessionId, limit: 1, retainCursor: false });
    expect(transient.next_cursor).toBe(UNRETAINED_CURSOR);
  }
  await expect(
    f.readers.events({ sessionId, cursor: first.next_cursor, limit: 1 }),
  ).resolves.toMatchObject({ events: [{ content: "Stored shared question" }] });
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

it.each(["App file", "damaged IDE file", "unknown writer"] as const)(
  "keeps the verified subscription snapshot for a same-ID conflict or failed write probe: %s",
  async (conflict) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const snapshot = await f.live(sessionId);
    const provider = f.web.sessionProviders.require("antigravity");
    const cache = new SessionSnapshotHistory();
    const read = () =>
      cache.read(
        sessionId,
        async () => provider.snapshotHistoryVersion!(sessionId, snapshot, 0n),
        async () =>
          snapshotHistoryFromPage(
            await f.web.request({
              operation: "events",
              sessionId,
              limit: 100,
              retainCursor: false,
            }),
            f.web.dataDir,
            sessionId,
          ),
      );
    const original = await read();
    expect(original.items).toMatchObject([{ content: "Stored shared reply" }]);
    const start = f.writes.length;
    if (conflict === "App file") f.addAppTrajectory(f.nativeId(sessionId));
    if (conflict === "damaged IDE file") f.damageIdeTrajectory(f.nativeId(sessionId));
    const probe = vi.mocked(f.readers.antigravityWriter.sharedRefusal);
    probe.mockClear().mockResolvedValue("session-unavailable");
    expect(await read()).toEqual(original);
    expect(probe).not.toHaveBeenCalled();
    expect(f.writes.slice(start)).toEqual([]);
  },
);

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
    const afterLoad = f.writes.length;
    const settledRead = revoked
      ? expect(reading).rejects.toThrow("session-open-elsewhere")
      : reading;
    release();
    await settledRead;
    if (revoked) expect(f.writes.slice(afterLoad)).toEqual([]);
    const result = await pending;
    expect(result).toMatchObject(
      revoked
        ? { accepted: false, controlOutcome: "not-dispatched", reason: "operation-busy" }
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
  const afterLoad = f.writes.length;
  const refused = expect(history).rejects.toThrow("session-open-elsewhere");
  release();
  await refused;
  expect(f.writes.slice(afterLoad)).toEqual([]);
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

it.each(["original slot", "same-ID App", "owner exited"] as const)(
  "searches shared history only through the original owner: %s",
  async (scenario) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const id = f.nativeId(sessionId);
    if (scenario === "same-ID App") f.addAppSearchBody(id);
    if (scenario === "owner exited") expect(f.confirmExit()).toBe(true);
    vi.spyOn(AntigravityWriter.prototype, "refusal").mockResolvedValue(null);
    vi.spyOn(AntigravityWriter.prototype, "sharedRefusal").mockResolvedValue(null);
    vi.spyOn(AntigravitySessions.prototype, "optionalReadCommand").mockReturnValue({
      executable: "synthetic",
      args: ["acp"],
    });
    const defaultReplay = vi.spyOn(AntigravitySessions.prototype, "readReplay").mockResolvedValue({
      session: { id, workspace: f.workspace, title: null, created_at: null, updated_at: null },
      updates: [
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Default reply" } },
      ],
    });
    const before = f.writes.length;
    const records: string[] = [];
    const search = readHistorySearchSource(f.searchInput(sessionId), ({ content }) => {
      records.push(content);
    });
    if (scenario === "original slot") {
      await expect(search).resolves.toMatchObject({ recordCount: 1 });
      expect(records).toEqual(["Stored shared reply"]);
      expect(
        f.writes.slice(before).filter(({ method }) => method === "session/load"),
      ).toMatchObject([{ params: { sessionId: id } }]);
    } else {
      await expect(search).rejects.toThrow("history-source-unavailable");
      expect(records).toEqual([]);
      expect(f.writes.slice(before)).toEqual([]);
    }
    expect(defaultReplay).not.toHaveBeenCalled();
    expect(f.launches()).toBe(1);
  },
);

it.each([false, true])(
  "the packaged search worker only indexes a verified shared text source (indexed=%s)",
  async (indexed) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const nativeId = f.nativeId(sessionId);
    f.addAppSearchBody(nativeId);
    if (indexed) f.addSharedSearchBody(nativeId);
    const worker = new HistorySearchWorker(f.searchCachePath, true, CONTENT_SEARCH_BUDGET, {
      workerFilename: path.resolve("dist-electron/backend-history-search.cjs"),
    });
    onTestFinished(() => worker.close());
    await worker.request("init", {});
    const session = {
      sessionId,
      workspaceId,
      agent: "antigravity",
      title: "Synthetic bound session",
      updatedAt: null,
      archived: false,
      ownerKey: "synthetic owner",
    };
    const before = f.writes.length;
    const index = worker.request("index", { source: f.searchInput(sessionId), session });
    if (indexed) {
      await index;
      await expect(
        worker.request("query", {
          allowedSessionIds: [sessionId],
          owners: [session],
          query: { query: "Original reply" },
        }),
      ).resolves.toMatchObject({ hits: [{ snippet: "Original reply", location: { sessionId } }] });
    } else await expect(index).rejects.toThrow("history-source-unavailable");
    await expect(
      worker.request("query", {
        allowedSessionIds: [sessionId],
        owners: [session],
        query: { query: "App reply" },
      }),
    ).resolves.toMatchObject({ hits: [] });
    expect(f.writes.slice(before)).toEqual([]);
    expect(f.launches()).toBe(1);
  },
);

it.each(["running", "waiting-approval"] as const)(
  "opens and reopens the current shared turn with an older index present (%s)",
  async (status) => {
    const f = fixture();
    const { sessionId } = await f.create();
    const nativeId = f.nativeId(sessionId);
    f.reply(nativeId, "Previous turn");
    await f.finishTurn(sessionId);
    f.addSharedSearchBody(nativeId);

    const idle = await f.live(sessionId);
    await expect(
      f.web.managedControl(
        {
          operation: "send",
          sessionId,
          requestId: randomUUID(),
          deviceId,
          runtimeBootId: idle.runtimeBootId,
          expectedRevision: idle.revision,
          experimentalEnabled: true,
          text: "Current input",
        },
        false,
        { delegated: true, beforeWorkerDispatch: () => {} },
      ),
    ).resolves.toMatchObject({ accepted: true });
    const textArrived = Promise.withResolvers<void>();
    f.publish.mockImplementation((id, type) => {
      if (id === sessionId && type === "text-delta") textArrived.resolve();
    });
    f.reply(nativeId, "Current reply");
    await textArrived.promise;
    if (status === "waiting-approval") await f.awaitApproval(sessionId, 919n);

    const live = await f.live(sessionId);
    expect(live).toMatchObject({ status, turnId: expect.any(String) });
    const before = f.writes.length;
    const project = (page: unknown) => snapshotHistoryFromPage(page, f.web.dataDir, sessionId);
    const snapshot = async () => ({
      live,
      ...(await streamHistoryForLive(
        live,
        async () => project(await f.readers.events({ sessionId, limit: 100, retainCursor: false })),
        project,
      )),
    });
    for (const _connection of ["fresh", "reconnect"]) {
      const hub = new SessionStreamHub(live.runtimeBootId, snapshot, vi.fn());
      try {
        const subscription = await hub.subscribe(sessionId);
        expect(subscription.events[0]).toMatchObject({
          type: "snapshot",
          payload: {
            items: expect.arrayContaining([
              expect.objectContaining({ content: "Current input", turn_id: live.turnId }),
              expect.objectContaining({ content: "Current reply", turn_id: live.turnId }),
            ]),
            replaceItems: false,
            preserveItemsOutsideCoverage: true,
            live:
              status === "waiting-approval"
                ? { status, approvals: [{ requestId: "919", supported: true }] }
                : { status, approvals: [] },
          },
        });
      } finally {
        hub.close();
      }
    }

    expect(f.writes.slice(before)).toEqual([]);
    await f.finishTurn(sessionId);
  },
);

it.each([
  ["resident", "one change"],
  ["resident", "unstable"],
  ["cold", "one change"],
  ["cold", "unstable"],
] as const)(
  "refuses a shared native history write after unproven database churn (%s / %s)",
  async (owner, change) => {
    const f = fixture(false, true);
    const { sessionId } = await f.create();
    const nativeId = f.nativeId(sessionId);
    await f.finishTurn(sessionId);
    if (owner === "cold") expect(f.confirmExit()).toBe(true);
    const before = f.writes.length;
    let samples = 0;
    const writer = vi.mocked(f.readers.antigravityWriter.sharedRefusal);
    writer.mockImplementation(async () => {
      if (++samples === 1 || change === "unstable") f.appendTrajectory(nativeId);
      return null;
    });
    await expect(f.readers.events({ sessionId, limit: 10 })).rejects.toThrow("session-unavailable");
    expect(samples).toBeGreaterThan(0);
    expect(f.writes.slice(before)).toEqual([]);
    if (change === "unstable") {
      await expect(f.readers.events({ sessionId, limit: 10 })).rejects.toThrow(
        "session-unavailable",
      );
      expect(f.writes.slice(before)).toEqual([]);
    }
    writer.mockResolvedValue(null);
    await expect(f.readers.events({ sessionId, limit: 10 })).resolves.toMatchObject({
      events: expect.arrayContaining([expect.objectContaining({ content: "Stored shared reply" })]),
    });
    expect(f.writes.slice(before).map(({ method }) => method)).toEqual(
      owner === "cold"
        ? ["initialize", "session/load", "session/close"]
        : [
            "session/close",
            "session/load",
            "session/close",
            "session/resume",
            "session/set_config_option",
          ],
    );
  },
);

it("rechecks the same trajectory after an acknowledged shared history close", async () => {
  const f = fixture(false, true);
  const { sessionId } = await f.create();
  const nativeId = f.nativeId(sessionId);
  await f.finishTurn(sessionId);
  const before = f.writes.length;
  f.changeOnClose((id) => {
    expect(id).toBe(nativeId);
    f.appendTrajectory(id);
  });
  await expect(f.readers.events({ sessionId, limit: 10 })).resolves.toMatchObject({
    events: [expect.objectContaining({ content: "Stored shared reply" })],
  });
  expect(f.writes.slice(before).map(({ method }) => method)).toEqual([
    "session/close",
    "session/load",
    "session/close",
    "session/resume",
    "session/set_config_option",
  ]);
});

it("does not reuse a confirmed close to adopt a later unproven trajectory change", async () => {
  const f = fixture(false, true);
  const { sessionId } = await f.create();
  const nativeId = f.nativeId(sessionId);
  await f.finishTurn(sessionId);
  const before = f.writes.length;
  const writer = vi.mocked(f.readers.antigravityWriter.sharedRefusal);
  let changed = false;
  writer.mockImplementation(async () => {
    if (!changed && f.writes.slice(before).some(({ method }) => method === "session/close")) {
      changed = true;
      f.appendTrajectory(nativeId);
    }
    return null;
  });
  await expect(f.readers.events({ sessionId, limit: 10 })).rejects.toThrow("session-unavailable");
  expect(changed).toBe(true);
  expect(f.writes.slice(before).map(({ method }) => method)).toEqual(["session/close"]);
});

it("rejects the other session's history close when the writer changes while its frame waits", async () => {
  const f = fixture();
  const a = (await f.create()).sessionId;
  await f.finishTurn(a);
  const b = (await f.create()).sessionId;
  await f.finishTurn(b);
  const start = f.writes.length;
  const writer = vi.mocked(f.readers.antigravityWriter.sharedRefusal);
  const queued = Promise.withResolvers<void>();
  const original = AcpSessionCommandQueue.prototype.run;
  vi.spyOn(AcpSessionCommandQueue.prototype, "run").mockImplementation(
    function (this: AcpSessionCommandQueue, scope, deadline, operation, options) {
      const result = original.call(this, scope, deadline, operation, options);
      if (!options.event && scope === f.nativeId(b)) queued.resolve();
      return result;
    },
  );
  const beforeRelease = f.holdNextCloseWrite();
  const read = (sessionId: string) =>
    f.readers.events({ sessionId, limit: 10 }).catch((error: Error) => error.message);
  const firstRead = read(a);
  const release = await beforeRelease;
  const secondRead = read(b);
  try {
    expect(await Promise.race([queued.promise, secondRead])).toBeUndefined();
    expect(f.writes.slice(start).map(({ method, params }) => [method, params.sessionId])).toEqual([
      ["session/close", f.nativeId(a)],
    ]);
    writer.mockResolvedValue("session-open-elsewhere");
  } finally {
    release();
  }
  expect(await firstRead).toBe("session-open-elsewhere");
  expect(await secondRead).toBe("session-open-elsewhere");
  expect(f.writes.slice(start).map(({ method, params }) => [method, params.sessionId])).toEqual([
    ["session/close", f.nativeId(a)],
  ]);
});

it("rechecks the writer before queued cold history can load on a new connection", async () => {
  const f = fixture();
  const { sessionId } = await f.create();
  const nativeId = f.nativeId(sessionId);
  await f.finishTurn(sessionId);
  expect(f.confirmExit()).toBe(true);
  const before = f.writes.length;
  const gate = Promise.withResolvers<void>();
  const queued = Promise.withResolvers<void>();
  const commands = AcpSessionCommandQueue.prototype.run;
  let held = false;
  vi.spyOn(AcpSessionCommandQueue.prototype, "run").mockImplementation(
    function (this: AcpSessionCommandQueue, scope, deadline, operation, options) {
      if (!held && scope === nativeId && !options.event) {
        held = true;
        void commands.call(this, null, Infinity, () => gate.promise, {
          event: false,
          reserved: 0,
        });
        const result = commands.call(this, scope, deadline, operation, options);
        queued.resolve();
        return result;
      }
      return commands.call(this, scope, deadline, operation, options);
    },
  );
  const writer = vi.mocked(f.readers.antigravityWriter.sharedRefusal);
  const outcome = expect(f.readers.events({ sessionId, limit: 10 })).rejects.toThrow(
    "session-open-elsewhere",
  );
  try {
    await Promise.race([queued.promise, outcome]);
    expect(held).toBe(true);
    expect(f.writes.slice(before).map(({ method }) => method)).toEqual(["initialize"]);
    writer.mockResolvedValue("session-open-elsewhere");
  } finally {
    gate.resolve();
  }
  await outcome;
  expect(f.writes.slice(before).map(({ method }) => method)).toEqual(["initialize"]);
  writer.mockResolvedValue(null);
  await expect(f.readers.events({ sessionId, limit: 10 })).resolves.toMatchObject({
    events: [expect.objectContaining({ content: "Stored shared reply" })],
  });
  expect(f.writes.slice(before).map(({ method }) => method)).toEqual([
    "initialize",
    "session/load",
    "session/close",
  ]);
  expect(f.writes.slice(before + 1).every(({ params }) => params.sessionId === nativeId)).toBe(
    true,
  );
});

it.each([
  { cold: false, losesAt: "load", next: "read" },
  { cold: true, losesAt: "load", next: "read" },
  { cold: false, losesAt: "settings", next: "read" },
  { cold: false, losesAt: "load", next: "send" },
  { cold: true, losesAt: "load", next: "send" },
] as const)(
  "revalidates and clears only the retained native history attachment ($cold, $losesAt, $next)",
  async ({ cold, losesAt, next }) => {
    const f = fixture(false, true);
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    if (cold) expect(f.confirmExit()).toBe(true);
    const nativeId = f.nativeId(sessionId);
    const start = f.writes.length;
    const methods = () => f.writes.slice(start).map(({ method }) => method);
    const writer = vi.mocked(f.readers.antigravityWriter.sharedRefusal);
    const read = () => f.readers.events({ sessionId, limit: 10 });
    if (losesAt === "settings")
      writer.mockImplementation(async () =>
        methods().includes("session/resume") ? "session-open-elsewhere" : null,
      );
    const latch = losesAt === "load" ? f.holdNextLoad() : undefined;
    const failed = expect(read()).rejects.toThrow("session-open-elsewhere");
    if (latch) {
      const complete = await latch;
      writer.mockResolvedValue("session-open-elsewhere");
      complete();
    }
    await failed;
    expect(methods()).toEqual(
      cold
        ? ["initialize", "session/load"]
        : losesAt === "load"
          ? ["session/close", "session/load"]
          : ["session/close", "session/load", "session/close", "session/resume"],
    );
    const refused = f.writes.length;
    await expect(read()).rejects.toThrow("session-open-elsewhere");
    expect(f.writes.slice(refused)).toEqual([]);
    writer.mockResolvedValue(null);
    if (next === "read") {
      await expect(read()).resolves.toMatchObject({
        events: expect.arrayContaining([
          expect.objectContaining({ content: "Stored shared reply" }),
        ]),
      });
      const later = f.writes.slice(refused);
      expect(later.map(({ method }) => method)).toEqual([
        "session/close",
        "session/load",
        "session/close",
      ]);
      expect(later.every(({ params }) => params.sessionId === nativeId)).toBe(true);
      await expect(read()).resolves.toMatchObject({ events: expect.any(Array) });
    }
    const live = await f.live(sessionId);
    const prior = f.writes.length;
    await expect(
      f.web.managedControl({
        operation: "send",
        sessionId,
        requestId: randomUUID(),
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        deviceId,
        text: "Independent synthetic input",
      }),
    ).resolves.toMatchObject({ accepted: true });
    expect(f.writes.slice(prior).filter(({ method }) => method === "session/prompt")).toMatchObject(
      [{ params: { sessionId: nativeId } }],
    );
    if (next === "send") {
      const nextFrames = f.writes.slice(prior);
      expect(nextFrames.map(({ method }) => method)).toEqual([
        "session/close",
        "session/resume",
        "session/set_config_option",
        "session/set_config_option",
        "session/prompt",
      ]);
      expect(nextFrames.every(({ params }) => params.sessionId === nativeId)).toBe(true);
    }
    await f.finishTurn(sessionId);
  },
);

it.each(
  [false, true].flatMap((cold) =>
    (["settings", "send"] as const).flatMap((operation) =>
      (
        [
          "resume",
          "resume-unverified",
          "first setting",
          "acknowledged close changes file",
          "later version change",
        ] as const
      ).map((change) => ({ cold, operation, change })),
    ),
  ),
)(
  "revalidates retained history before $operation after $change (cold=$cold)",
  async ({ cold, operation, change }) => {
    const f = fixture(false, true);
    const { sessionId } = await f.create();
    const nativeId = f.nativeId(sessionId);
    await f.finishTurn(sessionId);
    if (cold) expect(f.confirmExit()).toBe(true);
    const read = () => f.readers.events({ sessionId, limit: 10 });
    const writable = vi.mocked(f.readers.antigravityWriter.sharedRefusal);
    const load = f.holdNextLoad();
    const interrupted = expect(read()).rejects.toThrow("session-open-elsewhere");
    const releaseLoad = await load;
    writable.mockResolvedValue("session-open-elsewhere");
    releaseLoad();
    await interrupted;
    const start = f.writes.length;
    await expect(read()).rejects.toThrow("session-open-elsewhere");
    expect(f.writes.slice(start)).toEqual([]);
    writable.mockRestore();

    const frames = () => f.writes.slice(start).map(({ method }) => method);
    const changedAfterClose = change === "later version change";
    const changedInClose = change === "acknowledged close changes file";
    const sourceChanged = changedAfterClose || changedInClose;
    const refusal =
      change === "resume-unverified" ? "session-unavailable" : "session-open-elsewhere";
    let changed = false;
    let refuse = !sourceChanged;
    vi.spyOn(AntigravityWriter, "supported").mockReturnValue(true);
    if (changedInClose)
      f.changeOnClose((id) => {
        if (changed) return;
        expect(id).toBe(nativeId);
        f.appendTrajectory(nativeId);
        changed = true;
      });
    vi.spyOn(Commands.prototype, "run").mockImplementation(async (command) => {
      expect(command).toBe("/bin/ps");
      if (changedAfterClose && !changed && frames().includes("session/close")) {
        f.appendTrajectory(nativeId);
        changed = true;
      }
      const deny =
        refuse &&
        frames().includes(
          change === "first setting" ? "session/set_config_option" : "session/resume",
        );
      return {
        success: true,
        truncated: deny && change === "resume-unverified",
        bytes: Buffer.from(
          deny && change !== "resume-unverified"
            ? "1 0 /system/init\n908821 1 /usr/local/bin/agy"
            : "1 0 /system/init",
        ),
      };
    });
    const perform = async () => {
      if (operation === "settings") return f.settings(sessionId);
      const live = await f.live(sessionId);
      return f.web.managedControl({
        operation: "send",
        sessionId,
        requestId: randomUUID(),
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        deviceId,
        text: "Independent input after recovering the retained attachment",
      });
    };
    const result = await perform();
    if (changedInClose) {
      expect(result).toMatchObject(
        operation === "settings" ? { available: true } : { accepted: true },
      );
      const allowed = [
        "session/close",
        "session/resume",
        "session/set_config_option",
        "session/set_config_option",
      ];
      expect(frames()).toEqual(operation === "settings" ? allowed : [...allowed, "session/prompt"]);
      if (operation === "send") await f.finishTurn(sessionId);
    } else {
      expect(result).toMatchObject(
        operation === "settings"
          ? { available: false, reason: refusal }
          : {
              accepted: false,
              controlOutcome: "not-dispatched",
              reason: refusal,
            },
      );
      expect(frames()).toEqual(
        changedAfterClose
          ? ["session/close"]
          : change === "first setting"
            ? ["session/close", "session/resume", "session/set_config_option"]
            : ["session/close", "session/resume"],
      );
      if (!changedAfterClose) {
        const refused = f.writes.length;
        const second = await perform();
        expect(second).toMatchObject(
          operation === "settings" ? { available: false } : { accepted: false },
        );
        expect(f.writes.slice(refused)).toEqual([]);
        refuse = false;
        const recovered = await perform();
        expect(recovered).toMatchObject(
          operation === "settings" ? { available: true } : { accepted: true },
        );
        expect(f.writes.slice(refused).map(({ method }) => method)).toEqual(
          operation === "settings"
            ? [
                "session/close",
                "session/resume",
                "session/set_config_option",
                "session/set_config_option",
              ]
            : [
                "session/close",
                "session/resume",
                "session/set_config_option",
                "session/set_config_option",
                "session/prompt",
              ],
        );
        if (operation === "send") await f.finishTurn(sessionId);
      }
    }
    expect(f.binding(sessionId).status).toBe("active");
    expect(f.writes.slice(start).every(({ params }) => params.sessionId === nativeId)).toBe(true);
  },
);

it("quarantines a recovered session if an explicit settings change loses authority mid-batch", async () => {
  const f = fixture(false, true);
  const { sessionId } = await f.create();
  const nativeId = f.nativeId(sessionId);
  await f.finishTurn(sessionId);
  const read = () => f.readers.events({ sessionId, limit: 10 });
  const writer = vi.mocked(f.readers.antigravityWriter.sharedRefusal);
  const load = f.holdNextLoad();
  const interrupted = expect(read()).rejects.toThrow("session-open-elsewhere");
  const release = await load;
  writer.mockResolvedValue("session-open-elsewhere");
  release();
  await interrupted;
  const start = f.writes.length;
  writer.mockRestore();
  let denyAfterFirstWrite = true;
  vi.spyOn(AntigravityWriter, "supported").mockReturnValue(true);
  vi.spyOn(Commands.prototype, "run").mockImplementation(async (command) => {
    expect(command).toBe("/bin/ps");
    const deny =
      denyAfterFirstWrite &&
      f.writes
        .slice(start)
        .some(
          ({ method, params }) =>
            method === "session/set_config_option" && (params as SettingFrame).value === "second",
        );
    return {
      success: true,
      truncated: false,
      bytes: Buffer.from(
        deny ? "1 0 /system/init\n908821 1 /usr/local/bin/agy" : "1 0 /system/init",
      ),
    };
  });
  const control = async (operation: "settings" | "send") => {
    const live = await f.live(sessionId);
    return f.web.managedControl({
      operation,
      sessionId,
      requestId: randomUUID(),
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      deviceId,
      ...(operation === "settings" ? { model: "second", effort: "high" } : { text: "Fresh input" }),
    });
  };
  await expect(control("settings")).resolves.toMatchObject({
    accepted: false,
    controlOutcome: "unknown",
    reason: "session-open-elsewhere",
  });
  expect(
    f.writes.slice(start).map(({ method, params }) => [method, (params as SettingFrame).value]),
  ).toEqual([
    ["session/close", undefined],
    ["session/resume", undefined],
    ["session/set_config_option", "synthetic"],
    ["session/set_config_option", "default"],
    ["session/set_config_option", "second"],
  ]);
  const refused = f.writes.length;
  await expect(control("send")).resolves.toMatchObject({ accepted: false });
  expect(f.writes.slice(refused)).toEqual([]);
  denyAfterFirstWrite = false;
  const recovered = await control("send");
  expect(recovered, JSON.stringify(recovered)).toMatchObject({ accepted: true });
  expect(f.writes.slice(refused).map(({ method }) => method)).toEqual([
    "session/close",
    "session/resume",
    "session/set_config_option",
    "session/set_config_option",
    "session/prompt",
  ]);
  expect(f.writes.slice(start).every(({ params }) => params.sessionId === nativeId)).toBe(true);
  await f.finishTurn(sessionId);
});

it.each(
  [false, true].flatMap((borrowed) =>
    (["replacement", "retired binding", "App trajectory", "external writer"] as const).map(
      (conflict) => ({ borrowed, conflict }),
    ),
  ),
)(
  "guards original shared connection cleanup after $conflict (borrowed=$borrowed)",
  async ({ borrowed, conflict }) => {
    const f = fixture(false, true);
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const nativeId = f.nativeId(sessionId);
    const read = () => f.readers.events({ sessionId, limit: 10 });
    if (borrowed)
      await expect(read()).resolves.toMatchObject({
        events: [{ content: "Stored shared reply" }],
      });
    const binding = f.binding(sessionId);
    expect(binding.status).toBe("active");
    if (binding.status !== "active") throw new Error("missing fixture binding");

    const start = f.writes.length;
    const frames = () => f.writes.slice(start);
    let injected = false;
    let retiredStatus: string | undefined;
    let writerPresent = false;
    vi.mocked(f.readers.antigravityWriter.sharedRefusal).mockRestore();
    vi.spyOn(AntigravityWriter, "supported").mockReturnValue(true);
    vi.spyOn(Commands.prototype, "run").mockImplementation(async (command) => {
      expect(command).toBe("/bin/ps");
      if (
        !injected &&
        frames().some(
          ({ method, params }) =>
            method === "session/set_config_option" && (params as SettingFrame).value === "second",
        )
      ) {
        injected = true;
        if (conflict === "replacement") f.replaceTrajectory(nativeId);
        else if (conflict === "retired binding") {
          const { retiredAt: _, createdAt: __, ...identity } = binding.binding;
          retiredStatus = retireManagedBinding(f.web.dataDir, identity).status;
        } else if (conflict === "App trajectory") f.addAppTrajectory(nativeId);
        else writerPresent = true;
      }
      return {
        success: true,
        truncated: false,
        bytes: Buffer.from(
          writerPresent ? "1 0 /system/init\n908821 1 /usr/local/bin/agy" : "1 0 /system/init",
        ),
      };
    });

    const settingsRequestId = randomUUID();
    const run = async (operation: "settings" | "send", requestId = randomUUID()) => {
      const live = await f.live(sessionId);
      return f.web.managedControl({
        operation,
        sessionId,
        requestId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        deviceId,
        ...(operation === "settings"
          ? { model: "second", effort: "high" }
          : { text: "Independent input" }),
      });
    };
    await expect(run("settings", settingsRequestId)).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "unknown",
    });
    expect(injected).toBe(true);
    if (conflict === "retired binding") {
      expect(retiredStatus).toBe("retired");
      expect(f.binding(sessionId).status).toBe("retired");
    }
    expect(frames()).toMatchObject([
      {
        method: "session/set_config_option",
        params: { sessionId: nativeId, configId: "model", value: "second" },
      },
    ]);
    expect(f.receipt(settingsRequestId)).toMatchObject({ found: true, status: "unknown" });

    if (conflict !== "external writer") return;
    await expect(read()).rejects.toThrow("session-open-elsewhere");
    await expect(run("send")).resolves.toMatchObject({ controlOutcome: "not-dispatched" });
    expect(frames()).toHaveLength(1);

    writerPresent = false;
    await expect(read()).resolves.toMatchObject({
      events: [{ content: "Stored shared reply" }],
    });
    await expect(run("send")).resolves.toMatchObject({ accepted: true });
    expect(frames().map(({ method }) => method)).toEqual([
      "session/set_config_option",
      "session/close",
      "session/load",
      "session/close",
      "session/resume",
      "session/set_config_option",
      "session/set_config_option",
      "session/prompt",
    ]);
    expect(frames().every(({ params }) => params.sessionId === nativeId)).toBe(true);
    expect(f.receipt(settingsRequestId)).toMatchObject({ found: true, status: "unknown" });
    expect(f.launches()).toBe(1);
    await f.finishTurn(sessionId);
  },
);

it.each(["writer", "replaced trajectory", "new launch generation", "valid close"] as const)(
  "rechecks the original reference before a shared runner reload (%s)",
  async (conflict) => {
    const f = fixture();
    const { sessionId } = await f.create();
    await f.finishTurn(sessionId);
    const nativeId = f.nativeId(sessionId);
    if (conflict === "new launch generation")
      vi.spyOn(ProviderPolicy.prototype, "launchRevision").mockReturnValue(1);
    else f.appendTrajectory(nativeId);
    const start = f.writes.length;
    const hold = Promise.withResolvers<void>();
    const queued = Promise.withResolvers<void>();
    const commands = AcpSessionCommandQueue.prototype.run;
    let held = false;
    vi.spyOn(AcpSessionCommandQueue.prototype, "run").mockImplementation(
      function (this: AcpSessionCommandQueue, scope, deadline, run, options) {
        if (scope === nativeId && !options.event && !held) {
          held = true;
          void commands.call(this, null, Infinity, () => hold.promise, { event: true });
          queued.resolve();
        }
        return commands.call(this, scope, deadline, run, options);
      },
    );
    const send = async () => {
      const live = await f.live(sessionId);
      return f.web.managedControl({
        sessionId,
        operation: "send",
        deviceId,
        requestId: randomUUID(),
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        text: "Independent input after reload",
      });
    };
    const request = send();
    try {
      expect(await Promise.race([queued.promise, request])).toBeUndefined();
      if (conflict === "writer")
        vi.mocked(f.readers.antigravityWriter.sharedRefusal).mockResolvedValue(
          "session-open-elsewhere",
        );
      else if (conflict === "replaced trajectory") f.replaceTrajectory(nativeId);
      else f.changeOnClose(() => f.appendTrajectory(nativeId));
    } finally {
      hold.resolve();
    }
    const frames = () =>
      f.writes.slice(start).map(({ method, params }) => [method, params.sessionId]);
    if (conflict === "writer" || conflict === "replaced trajectory") {
      await expect(request).resolves.toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
      });
      expect(frames()).toEqual([]);
      if (conflict === "replaced trajectory") return;
      vi.mocked(f.readers.antigravityWriter.sharedRefusal).mockResolvedValue(null);
      await expect(send()).resolves.toMatchObject({ accepted: true });
    } else await expect(request).resolves.toMatchObject({ accepted: true });
    expect(frames()).toEqual([
      ["session/close", nativeId],
      ["session/resume", nativeId],
      ["session/set_config_option", nativeId],
      ["session/set_config_option", nativeId],
      ["session/prompt", nativeId],
    ]);
    expect(f.launches()).toBe(1);
    await f.finishTurn(sessionId);
  },
);

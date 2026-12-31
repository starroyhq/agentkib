import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { afterEach, vi } from "vitest";
import {
  CodexAppServerError,
  CodexAppServerSession,
} from "../../../../packages/backend/src/agents/codex/codex-app-server";
import { CodexFollowerBridge } from "../../../../packages/backend/src/agents/codex/codex-follower-bridge";
import { CodexDesktopApp } from "../../../../packages/backend/src/agents/codex/codex-desktop-app";
import { CodexRuntimePreflight } from "../../../../packages/backend/src/agents/codex/codex-runtime-preflight";
import { SessionReaders } from "../../../../packages/backend/src/session-readers";
import { CodexSessions } from "../../../../packages/backend/src/agents/codex/codex-sessions";
import { Commands } from "../../../../packages/backend/src/commands";
import { BackendStore } from "../../../../packages/backend/src/store";
import { WebReadRequests } from "../../../../packages/backend/src/web-read";
import { chatgptAccount } from "./codex-account-protocol";

export const nativeId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
export const forkId = "aaaaaaaa-bbbb-4ccc-8ddd-ffffffffffff";
export const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

export function fixture(
  compressedHistory = false,
  registeredRoot?: string,
  runtimeEnvironment: NodeJS.ProcessEnv = {},
  publishConversationEvent?: (
    sessionId: string,
    type: "state" | "text-delta" | "item-upsert" | "snapshot",
    payload: Record<string, unknown>,
    live: Record<string, unknown>,
  ) => void,
  codexHomeDirectory?: string,
  userDelegationPaused?: (sessionId: string) => boolean,
) {
  const prefix = codexHomeDirectory === undefined ? "agentkib-codex-auto-" : "ak-codex-";
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, codexHomeDirectory ?? "home"),
    workspace = registeredRoot === "home" ? root : (registeredRoot ?? path.join(root, "project"));
  mkdirSync(home);
  mkdirSync(workspace, { recursive: true });
  let executionCwd = workspace;
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  const executable = path.join(bin, process.platform === "win32" ? "codex.exe" : "codex");
  writeFileSync(executable, "fixture executable");
  chmodSync(executable, 0o700);
  const store = new BackendStore(path.join(root, "agentkib.db"));
  cleanups.push(() => store.close());
  store.sql.run(
    "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
    "workspace",
    workspace,
    "Fixture",
    "healthy",
    "2026-10-19T00:00:00Z",
  );
  const summary = {
    id: "indexed-session",
    workspace_id: "workspace",
    agent: "codex",
    title: "Original",
    sidechain: false,
    archived: false,
    availability: "readable" as const,
  };
  const transcript = path.join(home, "sessions", `rollout-${nativeId}.jsonl`);
  const history =
    [
      { type: "session_meta", payload: { id: nativeId, cwd: workspace, source: "cli" } },
      { type: "event_msg", payload: { type: "user_message", message: "Earlier user input" } },
      { type: "event_msg", payload: { type: "agent_message", message: "Earlier answer" } },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n") + "\n";
  let readers: SessionReaders;
  if (compressedHistory) {
    mkdirSync(path.dirname(transcript), { recursive: true });
    writeFileSync(`${transcript}.zst`, zstdCompressSync(history));
    const nativeDb = new DatabaseSync(path.join(home, "state_5.sqlite"));
    try {
      nativeDb.exec(
        "CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,cwd TEXT,title TEXT,source TEXT,archived INTEGER)",
      );
      nativeDb
        .prepare("INSERT INTO threads VALUES(?,?,?,?,?,?)")
        .run(nativeId, transcript, workspace, summary.title, "cli", 0);
    } finally {
      nativeDb.close();
    }
    const environment = { CODEX_HOME: home, HOME: root, PATH: bin };
    const listing = new CodexSessions(environment).list(workspace);
    store.sessions.sync(
      "workspace",
      "codex",
      listing.sessions.map((item) => item.session),
    );
    summary.id = store.sessions.id("codex", nativeId);
    readers = new SessionReaders(store.sessions, {} as Commands, environment, {
      profiles: async () => [],
    });
    cleanups.push(() => readers.close());
  } else {
    vi.spyOn(store.sessions, "get").mockImplementation((id) =>
      id === summary.id ? (summary as ReturnType<typeof store.sessions.get>) : undefined,
    );
    readers = {
      codexHome: () => home,
      resolve: vi.fn(async () => ({
        summary,
        native: { agent: "codex", native_ref: nativeId },
        workspace,
      })),
      verifiedCodexControlIds: () => new Set([nativeId]),
      verifiedCodexControlDirectory: () => ({ id: nativeId, cwd: executionCwd }),
    } as unknown as SessionReaders;
  }
  const version = vi
    .spyOn(CodexRuntimePreflight.prototype, "check")
    .mockResolvedValue({ executable, reason: null });
  const follower = vi
    .spyOn(CodexFollowerBridge, "connect")
    .mockRejectedValue(new Error("must-not-follow-desktop"));
  // Never look for, or open anything in, the machine's real Codex app.
  vi.spyOn(CodexDesktopApp.prototype, "running").mockResolvedValue(false);
  vi.spyOn(CodexDesktopApp.prototype, "openThread").mockResolvedValue(false);
  let nativeFailure: unknown;
  let turnFailure: unknown;
  // What `account/rateLimits/read` answers; an API-key login has no ChatGPT limits to read.
  let rateLimits: unknown = new Error("account-rate-limits-unavailable");
  const methods: string[] = [];
  const requests: Array<{ method: string; params: unknown }> = [];
  let broadSandbox = false;
  let sandboxRootsOverride: { value: unknown } | undefined;
  let policyReply: Record<string, unknown> = {};
  let readCwd: string | undefined;
  let readTurns: unknown[] | undefined;
  let wrongReplyCwd: "top" | "thread" | undefined;
  let sourceModel: string | null = "model-a";
  let sourceEffort: string | null = "low";
  let configuredModel = "model-a";
  let models: Array<Record<string, unknown>> = [
    { model: "model-a", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "low" }] },
  ];
  // The presets CLI 0.163.0 lists (CollaborationModeMask rows).
  let collaborationModes: unknown = {
    data: [
      { name: "Plan", mode: "plan", model: null, reasoning_effort: "medium" },
      { name: "Default", mode: "default", model: null, reasoning_effort: null },
    ],
  };
  let queueSupported = true;
  let exitOn: string | undefined;
  let serverUserAgent: string | null = null;
  let deleteFailure: unknown;
  let startThreadId = nativeId;
  /** Answers a request first when it returns anything; an Error is thrown. */
  let intercept:
    | ((method: string, params: Record<string, unknown>, server: OfflineServer) => unknown)
    | undefined;
  let beforeNativeDispatch:
    | ((method: string, server: OfflineServer) => Promise<void> | undefined)
    | undefined;
  const deletes: Array<{ server: number; othersOpen: number }> = [];
  const servers: OfflineServer[] = [];
  class OfflineServer extends EventEmitter {
    connected = true;
    closed = false;
    userAgent = serverUserAgent;
    closeFailure?: Error;
    #turnCount = 0;
    #defaultTurn = "new-turn";
    async request(method: string, params: unknown, dispatch?: () => void): Promise<unknown> {
      const incoming = dispatch ? beforeNativeDispatch?.(method, this) : undefined;
      if (incoming) await incoming;
      dispatch?.();
      methods.push(method);
      requests.push({ method, params });
      const intercepted = intercept?.(method, (params ?? {}) as Record<string, unknown>, this);
      if (intercepted instanceof Error) throw intercepted;
      if (intercepted !== undefined) return intercepted;
      if (method === exitOn) {
        // The CLI exits before it answers.
        this.connected = false;
        this.emit("close");
        throw new Error("app-server exited");
      }
      if (method === "thread/resume" && nativeFailure) throw nativeFailure;
      if (method === "model/list") return { data: models, nextCursor: null };
      if (method === "collaborationMode/list") {
        if (collaborationModes instanceof Error) throw collaborationModes;
        return collaborationModes;
      }
      if (method === "thread/goal/get") return { goal: null };
      if (method === "account/read") return chatgptAccount("fixture-user");
      if (method === "account/rateLimits/read") {
        if (rateLimits instanceof Error) throw rateLimits;
        return rateLimits;
      }
      if (method === "skills/list") return { data: [] };
      if (method === "thread/read")
        return {
          thread: {
            id: (params as { threadId?: string }).threadId ?? nativeId,
            cwd: readCwd ?? executionCwd,
            model: sourceModel,
            reasoningEffort: sourceEffort,
            status: { type: "idle" },
            turns: readTurns ?? [{ id: "finished-turn", status: "completed", items: [] }],
          },
        };
      if (method === "turn/start") {
        if (turnFailure) throw turnFailure;
        if (this.#turnCount++) this.#defaultTurn = randomUUID();
        return { turn: { id: this.#defaultTurn, status: "inProgress" } };
      }
      if (method === "turn/steer") return { turnId: this.#defaultTurn };
      if (method === "thread/backgroundTerminals/clean") return {};
      if (method === "thread/delete") {
        deletes.push({
          server: servers.indexOf(this),
          othersOpen: servers.filter((server) => server !== this && !server.closed).length,
        });
        if (deleteFailure) throw deleteFailure;
        // CLI 0.163.0 answers {} and removes the rollout and the state row.
        return {};
      }
      if (method === "thread/compact/start") {
        // CLI 0.163.0 answers first, then starts the compaction's own turn.
        setTimeout(
          () =>
            this.emit("notification", {
              method: "turn/started",
              params: { threadId: nativeId, turn: { id: "compact-turn", status: "inProgress" } },
            }),
          30,
        );
        return {};
      }
      if (method === "thread/queue/add")
        return {
          queuedSubmission: {
            id: "queued",
            clientUserMessageId: (params as Record<string, unknown>).clientUserMessageId,
          },
        };
      if (method === "thread/queue/list") {
        // CLI 0.147.0's answer; the connection stays open.
        if (!queueSupported)
          throw new CodexAppServerError({
            code: -32600,
            message: "Invalid request: unknown variant `thread/queue/list`, expected one of …",
          });
        return { data: [], nextCursor: null };
      }
      if (["thread/resume", "thread/start", "thread/fork", "thread/unarchive"].includes(method))
        return {
          thread: {
            id:
              method === "thread/fork"
                ? forkId
                : ((params as { threadId?: string }).threadId ?? startThreadId),
            cwd: wrongReplyCwd === "thread" ? workspace : executionCwd,
            status: { type: "idle" },
            turns: [],
          },
          cwd: wrongReplyCwd === "top" ? workspace : executionCwd,
          model: (params as Record<string, unknown>).model ?? configuredModel,
          reasoningEffort:
            (params as { config?: Record<string, unknown> }).config?.model_reasoning_effort ?? null,
          serviceTier: (params as Record<string, unknown>).serviceTier ?? null,
          approvalPolicy: (params as Record<string, unknown>).approvalPolicy,
          approvalsReviewer: (params as Record<string, unknown>).approvalsReviewer,
          sandbox:
            (params as Record<string, unknown>).sandbox === "danger-full-access"
              ? { type: "dangerFullAccess" }
              : {
                  type: "workspaceWrite",
                  writableRoots: sandboxRootsOverride
                    ? sandboxRootsOverride.value
                    : broadSandbox
                      ? [workspace]
                      : [],
                  networkAccess: false,
                  excludeTmpdirEnvVar:
                    (params as { config?: Record<string, unknown> }).config?.[
                      "sandbox_workspace_write.exclude_tmpdir_env_var"
                    ] === true,
                  excludeSlashTmp:
                    (params as { config?: Record<string, unknown> }).config?.[
                      "sandbox_workspace_write.exclude_slash_tmp"
                    ] === true,
                },
          ...policyReply,
        };
      throw new Error(`unexpected-native-method:${method}`);
    }
    async close() {
      this.connected = false;
      if (this.closeFailure) throw this.closeFailure;
      this.closed = true;
      this.emit("close");
    }
    respond() {}
    complete(turn: Record<string, unknown> = {}) {
      this.emit("notification", {
        method: "turn/completed",
        params: {
          threadId: nativeId,
          turn: { id: this.#defaultTurn, status: "completed", ...turn },
        },
      });
    }
    activateGoal() {
      this.emit("notification", {
        method: "thread/goal/updated",
        params: { threadId: nativeId, goal: { objective: "Continue the task", status: "active" } },
      });
    }
  }
  const start = vi
    .spyOn(CodexAppServerSession, "start")
    .mockImplementation(
      async (_executable, _workspace, _home, _environment, _notification, onStarted) => {
        const server = new OfflineServer();
        onStarted?.(server as unknown as CodexAppServerSession);
        servers.push(server);
        return server as unknown as CodexAppServerSession;
      },
    );
  let observed = true;
  const catalogChanged = vi.fn();
  let workerSendAdmission: "ready" | "revoked" = "ready";
  const web = new WebReadRequests(
    store,
    readers,
    root,
    () => 0n,
    { CODEX_HOME: home, HOME: root, PATH: bin, ...runtimeEnvironment },
    publishConversationEvent,
    () => observed,
    undefined,
    catalogChanged,
    undefined,
    undefined,
    undefined,
    undefined,
    userDelegationPaused && {
      checkDeferredCodexSend: () => workerSendAdmission,
      deferredCodexSendResult: () => undefined,
      userDelegationPaused,
    },
  );
  cleanups.push(() => web.closeAsync());
  const live = () =>
    web.request({ operation: "live", sessionId: summary.id, experimentalEnabled: true });
  const sendWithState = (
    state: Awaited<ReturnType<typeof live>>,
    fields: Record<string, unknown> = {},
    restrictNativePolicy?: boolean,
  ) =>
    web.managedControl(
      {
        operation: "send",
        sessionId: summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: state.runtimeBootId,
        expectedRevision: state.revision,
        experimentalEnabled: true,
        text: "Continue",
        ...fields,
      },
      restrictNativePolicy,
    );
  const send = async (fields: Record<string, unknown> = {}) => sendWithState(await live(), fields);
  return {
    root,
    revokeWorkerSend: () => {
      workerSendAdmission = "revoked";
    },
    home,
    bin,
    workspace,
    summary,
    store,
    readers,
    compressedTranscript: `${transcript}.zst`,
    history,
    web,
    live,
    send,
    sendWithState,
    methods,
    requests,
    servers,
    version,
    follower,
    start,
    catalogChanged,
    intercept: (
      value: (method: string, params: Record<string, unknown>, server: OfflineServer) => unknown,
    ) => {
      intercept = value;
    },
    beforeNativeDispatch: (
      value: (method: string, server: OfflineServer) => Promise<void> | undefined,
    ) => {
      beforeNativeDispatch = value;
    },
    setCwd: (cwd: string) => {
      executionCwd = cwd;
    },
    setReadCwd: (cwd: string) => {
      readCwd = cwd;
    },
    setReadTurns: (turns: unknown[]) => {
      readTurns = turns;
    },
    setSourceSettings: (model: string | null, effort: string | null) => {
      sourceModel = model;
      sourceEffort = effort;
    },
    setConfiguredModel: (model: string) => {
      configuredModel = model;
    },
    setModels: (value: Array<Record<string, unknown>>) => {
      models = value;
    },
    setCollaborationModes: (value: unknown) => {
      collaborationModes = value;
    },
    withoutQueue: () => {
      queueSupported = false;
    },
    setRateLimits: (value: unknown) => {
      rateLimits = value;
    },
    exitOn: (method: string | undefined) => {
      exitOn = method;
    },
    deletes,
    setDeleteFailure: (error: unknown) => {
      deleteFailure = error;
    },
    mismatchReply: (field: "top" | "thread") => {
      wrongReplyCwd = field;
    },
    widenSandbox: () => {
      broadSandbox = true;
    },
    setSandboxRoots: (value: unknown) => {
      sandboxRootsOverride = { value };
    },
    setPolicyReply: (value: Record<string, unknown>) => {
      policyReply = value;
    },
    setFailure: (error: unknown) => {
      nativeFailure = error;
    },
    setServerUserAgent: (value: string | null) => {
      serverUserAgent = value;
    },
    setStartThreadId: (value: string) => {
      startThreadId = value;
    },
    setTurnFailure: (error: unknown) => {
      turnFailure = error;
    },
    leave: () => {
      observed = false;
    },
    observe: () => {
      observed = true;
    },
  };
}

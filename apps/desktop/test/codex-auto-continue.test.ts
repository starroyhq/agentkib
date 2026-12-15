import { unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createRequire } from "node:module";
import {
  chmodSync,
  closeSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os, { homedir, tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createConversationState,
  mergeNativeCoverage,
  mergeOrderedPersistedHistory,
  reduceSessionStreamEvent,
  type ConversationEvent,
  removeSupersededHistoryRows,
} from "@agentkib/conversation-state";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { ClaudeHostScheduler } from "../electron/main/web/claude-scheduler";
import { validateEmbeddedControl } from "@agentkib/backend/session-control-validation";
import {
  validateSessionActionSnapshot,
  type SessionActionSnapshot,
} from "../electron/main/web/session-control-reasons";
import {
  CodexAppServerError,
  CodexAppServerSession,
  CodexAppServerTimeout,
} from "../../../packages/backend/src/agents/codex/codex-app-server";
import { expandSqliteUserHome } from "../../../packages/backend/src/agents/codex/codex-account-activity";
import { CodexCatalogCache } from "../../../packages/backend/src/agents/codex/codex-catalog-cache";
import { CodexFollowerBridge } from "../../../packages/backend/src/agents/codex/codex-follower-bridge";
import {
  CodexTitleThreads,
  parseThreadTitle,
  threadTitleModel,
  threadTitlePrompt,
} from "../../../packages/backend/src/agents/codex/codex-thread-title";
import {
  CodexDesktopConnectionError,
  CodexFollowerConnection,
} from "../../../packages/backend/src/agents/codex/codex-follower-connection";
import { CodexFollowerState } from "../../../packages/backend/src/agents/codex/codex-follower-state";
import { CodexDesktopApp } from "../../../packages/backend/src/agents/codex/codex-desktop-app";
import { ClaudeHostStateStore } from "../../../packages/backend/src/agents/claude/claude-host-state";
import { AUTO_CONTINUE_TEXT } from "../../../packages/backend/src/usage-limit";
import * as codexFollowerLocks from "../../../packages/backend/src/agents/codex/codex-follower-operation-lock";
import { CodexRuntimePreflight } from "../../../packages/backend/src/agents/codex/codex-runtime-preflight";
import { CodexSessionProvider } from "../../../packages/backend/src/agents/codex/session-provider";
import { CodexUsageLimits } from "../../../packages/backend/src/agents/codex/usage-limits";
import { withPersonStop } from "../../../packages/backend/src/sessions/person-stop";
import { readControlReceipt } from "../../../packages/backend/src/control-receipt";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  managedSessionHasUnknownCommands,
  observeManagedCommandResolutions,
  openManagedLedger,
  readManagedEvents,
  readManagedRecord,
  readManagedUsageLimit,
  readUnknownManagedCommands,
  saveManagedRecord,
  withManagedLedgerReader,
} from "../../../packages/backend/src/managed-ledger";
import {
  accountBlocking,
  withAccountLaunch,
} from "../../../packages/backend/src/sessions/account-blocking";
import { ManagedCodexState } from "../../../packages/backend/src/agents/codex/managed-codex-state";
import { ManagedCodexEventBridge } from "../../../packages/backend/src/agents/codex/managed-codex-event-bridge";
import * as runtimeActivity from "../../../packages/backend/src/local-runtime-activity";
import { parseLocalRuntimeTraceRow } from "../../../packages/backend/src/local-runtime-trace";
import {
  acquireManagedSessionLease,
  acquirePortableFileLease,
} from "../../../packages/backend/src/managed-session-lock";
import * as managedSessionLocks from "../../../packages/backend/src/managed-session-lock";
import { SessionReaders } from "../../../packages/backend/src/session-readers";
import { snapshotHistoryFromPage } from "../../../packages/backend/src/session-snapshot-history";
import { SessionStreamHub } from "../../../packages/backend/src/session-stream";
import { CodexSessions } from "../../../packages/backend/src/agents/codex/codex-sessions";
import { requestProviderAccount } from "../../../packages/backend/src/sessions/providers";
import * as accountTerminal from "../../../packages/backend/src/sessions/interactive-terminal";
import { Commands } from "../../../packages/backend/src/commands";
import { nativeBindings } from "../../../packages/backend/src/native-files";
import { BackendStore } from "../../../packages/backend/src/store";
import { WebReadRequests } from "../../../packages/backend/src/web-read";
import { TypeScriptBackend } from "../../../packages/backend/src/index";
import { McpHub } from "../../../packages/backend/src/mcp-hub";
import { RemoteAgent } from "../../../packages/backend/src/remote-agent";
import { OrchestrationService } from "../../../packages/backend/src/orchestration-service";
import { workerObserver } from "../../../packages/backend/src/orchestration-worker-observer";
import {
  defaultLeadScope,
  LeadRegistry,
} from "../../../packages/backend/src/orchestration-registry";
import { createLeadCallerWait } from "../../../packages/backend/src/orchestration/caller-wait";
import {
  DSH_BRIDGE_PLUGIN_VERSION,
  DSH_BRIDGE_PROTOCOL,
} from "../../../packages/runtime-protocol/src/dsh-bridge";
import { ClaudeManagedReadOwner } from "../../../packages/backend/src/agents/claude/claude-managed-read";
import { claudeProjectAgentBridge } from "../../../packages/backend/src/agents/claude/claude-project-agent-bridge";
import { DshBridge } from "../../../packages/backend/src/agents/dsh/dsh-bridge";
import { DSH_BRIDGE_PATHS } from "../../../packages/dsh-bridge-plugin/bridge.js";
import { post as postDshBridge } from "../../../packages/dsh-bridge-plugin/client.js";
import * as reportDelivery from "../../../packages/backend/src/report-delivery";
import {
  leadReportAttemptId,
  leadReportWithdrawalId,
} from "../../../packages/backend/src/orchestration/lead-report-identities";
import {
  LeadReportNotDispatched,
  MessageLeadReports,
  leadReportReceiptReader,
} from "../../../packages/backend/src/message-lead-reports";
import { CodexOwnerWait } from "../../../packages/backend/src/agents/codex/owner-wait";
import { createClaudeBridgeFixture } from "./fixtures/claude-bridge";
import { projectAgentFixture } from "./fixtures/project-agent";
import { reserveColdWorkerRestart } from "./fixtures/worker-restart-lease";

const nativeId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const forkId = "aaaaaaaa-bbbb-4ccc-8ddd-ffffffffffff";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function commandOperations(root: string, sessionId: string) {
  const database = openManagedLedger(root)!;
  try {
    return database
      .prepare(
        "SELECT json_extract(evidence,'$.operation') AS operation FROM managed_commands WHERE session_id=? ORDER BY rowid",
      )
      .all(sessionId)
      .map((row) => row.operation);
  } finally {
    database.close();
  }
}

function hasOwnerWait(root: string, sessionId: string): boolean {
  const database = openManagedLedger(root)!;
  try {
    return (
      Boolean(
        database.prepare("SELECT 1 FROM sqlite_master WHERE name='codex_owner_wait'").get(),
      ) &&
      Boolean(database.prepare("SELECT 1 FROM codex_owner_wait WHERE session_id=?").get(sessionId))
    );
  } finally {
    database.close();
  }
}

function dispatchLegacyAdoption(f: ReturnType<typeof fixture>) {
  const requestId = randomUUID();
  saveManagedRecord(f.root, {
    id: f.summary.id,
    workspace_id: "workspace",
    workspace: f.workspace,
    cwd: f.workspace,
    home: f.home,
    native_id: nativeId,
    title: f.summary.title,
    created_at: "2026-10-19T00:00:00Z",
    policy_id: "workspace-write-on-request",
    adopted: true,
    released: false,
    archived: false,
    snapshot: { status: "outcome-unknown", reason: "control-outcome-unconfirmed", revision: 1 },
  });
  claimManagedCommand(f.root, requestId, f.summary.id, "legacy-adopt", "fixture", {
    operation: "adopt",
    workspaceId: "workspace",
    executionMode: "codex-managed",
  });
  dispatchManagedCommand(f.root, requestId);
  return requestId;
}

function fixture(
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
      if (method === "model/list") return { data: models };
      if (method === "collaborationMode/list") {
        if (collaborationModes instanceof Error) throw collaborationModes;
        return collaborationModes;
      }
      if (method === "thread/goal/get") return { goal: null };
      if (method === "account/read") return { account: { type: "chatgpt" } };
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
        return { turn: { id: "new-turn", status: "inProgress" } };
      }
      if (method === "turn/steer") return { turnId: "new-turn" };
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
        params: { threadId: nativeId, turn: { id: "new-turn", status: "completed", ...turn } },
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

describe("Codex Worker terminal evidence", () => {
  const end = Date.parse("2026-12-01T10:00:59Z");

  it.each(
    (["thread/queue/start", "turn/start"] as const).flatMap((rpc) =>
      (["none", "missing", "null", "late"] as const).map((notification) => ({ rpc, notification })),
    ),
  )(
    "retains the hosted $rpc reply start with $notification start notification",
    async ({ rpc, notification }) => {
      const f = fixture();
      f.setServerUserAgent(rpc === "turn/start" ? "agentkib/0.147.0" : "agentkib/0.167.0");
      if (rpc === "turn/start") f.withoutQueue();
      const provider = f.web.codexSessionProvider() as CodexSessionProvider;
      expect(await f.send()).toMatchObject({ accepted: true });
      for (const text of ["Inverted clock", "Valid clock"])
        expect(await f.send({ operation: "queue-add", text })).toMatchObject({ accepted: true });
      const writer = f.servers.at(-1)!;
      writer.complete();
      const firstEnd = Math.floor(Date.now() / 1000) - 2;
      const ended = vi.fn();
      f.web.observeLanes({ turnEnded: ended, waiting: () => {} });
      for (const offset of [0, 2]) {
        const [row] = await provider.ownerWaitScheduleList();
        expect(row).toMatchObject({ hostQueue: true, next: { kind: "queue" } });
        const { itemId, requestId, deviceId } = row!.next!;
        const request = {
          agent: "codex",
          hostQueue: true,
          sessionId: row!.sessionId,
          runtimeBootId: row!.runtimeBootId,
          expectedRevision: row!.revision,
          itemId,
          requestId,
          deviceId,
        };
        const permit = await provider.ownerWaitSchedule({
          ...request,
          operation: "schedule-prepare",
        });
        expect(permit).toMatchObject({ accepted: true });
        const turn = { id: "host-turn-" + offset, status: "inProgress", startedAt: firstEnd + 1 };
        const notify = () =>
          writer.emit("notification", {
            method: "turn/started",
            params: {
              threadId: nativeId,
              turn: {
                id: turn.id,
                status: turn.status,
                ...(notification === "null" && { startedAt: null }),
              },
            },
          });
        f.intercept((method) => {
          if (method !== rpc) return;
          if (notification === "missing" || notification === "null") notify();
          return { turn };
        });
        expect(
          await provider.ownerWaitSchedule({
            ...request,
            operation: "schedule-dispatch",
            permitId: permit.permitId,
          }),
        ).toMatchObject({ accepted: true });
        const signal = Promise.withResolvers<unknown[]>();
        ended.mockImplementation((...args: unknown[]) => {
          if (args[1] === turn.id) signal.resolve(args);
        });
        if (notification === "late") notify();
        writer.complete({ id: turn.id, completedAt: firstEnd + offset });
        const args = await signal.promise;
        expect(args[8]).toEqual(
          offset === 0
            ? undefined
            : {
                turnId: turn.id,
                outcome: "completed",
                source: "native",
                atMs: (firstEnd + 2) * 1000,
                precisionMs: 1000,
              },
        );
      }
    },
  );

  it.each([
    { notification: "missing", sameBatch: false },
    { notification: "null", sameBatch: false },
    { notification: "late", sameBatch: false },
    { notification: "conflicting", sameBatch: false },
    { notification: "missing", sameBatch: true },
    { notification: "null", sameBatch: true },
    { notification: "conflicting", sameBatch: true },
  ])(
    "checks the direct reply start with $notification notification (same batch: $sameBatch)",
    async ({ notification, sameBatch }) => {
      const f = fixture();
      const start = Math.floor(Date.now() / 1000) - 2;
      for (const delta of [-1, 1]) {
        const id = "direct-turn-" + delta;
        const notified = (server: (typeof f.servers)[number]) =>
          server.emit("notification", {
            method: "turn/started",
            params: {
              threadId: nativeId,
              turn: {
                id,
                status: "inProgress",
                ...(notification === "null" && { startedAt: null }),
                ...(notification === "conflicting" && { startedAt: start - 2 }),
              },
            },
          });
        f.intercept((method, _, server) => {
          if (method !== "turn/start") return;
          if (notification !== "late") notified(server);
          // The transport can resolve the RPC and emit its terminal frame in
          // one stdout callback, before the send continuation observes the reply.
          if (sameBatch) queueMicrotask(() => server.complete({ id, completedAt: start + delta }));
          return { turn: { id, status: "inProgress", startedAt: start } };
        });
        const signal = Promise.withResolvers<unknown[]>();
        const ended = vi.fn((...args: unknown[]) => {
          if (args[1] === id) signal.resolve(args);
        });
        f.web.observeLanes({
          turnEnded: ended,
          waiting: () => {},
        });
        expect(await f.send()).toMatchObject({ accepted: true });
        const writer = f.servers.at(-1)!;
        if (notification === "late") notified(writer);
        if (!sameBatch) writer.complete({ id, completedAt: start + delta });
        expect((await signal.promise)[8]).toEqual(
          delta < 0 || notification === "conflicting"
            ? undefined
            : {
                turnId: id,
                outcome: "completed",
                source: "native",
                precisionMs: 1000,
                atMs: (start + delta) * 1000,
              },
        );
        expect(await f.live()).toMatchObject({ status: "idle", turnId: null });
        expect(ended).toHaveBeenCalledTimes(1);
      }
    },
  );

  const hostedEvidenceCases = [
    "inverted",
    "inverted-null",
    "reply-conflict",
    "terminal-conflict",
    "valid",
    "same-second",
  ] as const;
  const sharedEvidenceCases = [
    "reassigned",
    "late-closed-before-reply",
    "late-closed-after-reply",
  ] as const;
  it.each(
    (["direct", "fallback", "atomic"] as const).flatMap((pathway) =>
      (pathway === "direct"
        ? sharedEvidenceCases
        : [...hostedEvidenceCases, ...sharedEvidenceCases]
      ).map((evidence) => ({ pathway, evidence })),
    ),
  )("binds $pathway terminal evidence when $evidence", async ({ pathway, evidence }) => {
    const f = fixture();
    const hosted = pathway !== "direct";
    const lateClosed = evidence.startsWith("late-closed");
    if (pathway === "fallback") f.withoutQueue();
    if (hosted)
      f.setServerUserAgent(pathway === "fallback" ? "agentkib/0.147.0" : "agentkib/0.167.0");
    if (hosted || lateClosed) {
      expect(await f.send()).toMatchObject({ accepted: true });
      if (hosted)
        expect(await f.send({ operation: "queue-add", text: "Next" })).toMatchObject({
          accepted: true,
        });
      f.servers.at(-1)!.complete();
      expect(await f.live()).toMatchObject({ status: "idle", turnId: null });
    }

    const id = "clock-target";
    const start = Math.floor(Date.now() / 1000) - 2;
    const completedAt = evidence.startsWith("inverted")
      ? start - 1
      : start + Number(evidence !== "same-second");
    const notificationStart =
      evidence === "inverted"
        ? undefined
        : evidence === "inverted-null"
          ? null
          : evidence === "reply-conflict"
            ? start - 2
            : start;
    const terminalStart = evidence === "terminal-conflict" ? start - 2 : undefined;
    let owner = "assigned-before-write";
    const signal = Promise.withResolvers<unknown[]>();
    const ended = vi.fn((...args: unknown[]) => {
      if (args[1] === id) signal.resolve(args);
    });
    f.web.observeLanes({ terminalOwner: () => owner, turnEnded: ended, waiting: () => {} });

    const target = pathway === "atomic" ? "thread/queue/start" : "turn/start";
    const startFrame = (turnId: string, startedAt: number | null | undefined) => ({
      method: "turn/started",
      params: { threadId: nativeId, turn: { id: turnId, status: "inProgress", startedAt } },
    });
    f.intercept((method, params, server) => {
      if (method !== target) return;
      const stdout = new EventEmitter();
      const write = (...frames: unknown[]) =>
        stdout.emit(
          "data",
          Buffer.from(frames.map((frame) => JSON.stringify(frame) + "\n").join("")),
        );
      const stdin = Object.assign(new EventEmitter(), {
        writable: true,
        write: (bytes: Buffer) => {
          const { id: rpcId } = JSON.parse(bytes.toString());
          if (evidence === "reassigned") owner = "assigned-after-write";
          setImmediate(() => {
            write(startFrame(id, notificationStart));
            setImmediate(() => {
              const reply = {
                id: rpcId,
                result: { turn: { id, status: "inProgress", startedAt: start } },
              };
              const old = startFrame("new-turn", start - 10);
              const terminal = {
                method: "turn/completed",
                params: {
                  threadId: nativeId,
                  turn: { id, status: "completed", startedAt: terminalStart, completedAt },
                },
              };
              if (evidence === "late-closed-before-reply") write(old, reply, terminal);
              else if (evidence === "late-closed-after-reply") write(reply, old, terminal);
              else if (evidence === "terminal-conflict") {
                write(reply);
                setImmediate(() => write(terminal));
              } else write(reply, terminal);
            });
          });
          return true;
        },
      });
      const child = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        exitCode: null,
        signalCode: null,
      });
      const session: CodexAppServerSession = Reflect.construct(CodexAppServerSession, [child]);
      session.on("notification", (frame) => server.emit("notification", frame));
      return session.request(method, params);
    });

    if (hosted) {
      const provider = f.web.codexSessionProvider() as CodexSessionProvider;
      const [row] = await provider.ownerWaitScheduleList();
      expect(row).toMatchObject({ hostQueue: true, next: { kind: "queue" } });
      const { itemId, requestId, deviceId } = row!.next!;
      const request = {
        agent: "codex",
        hostQueue: true,
        sessionId: row!.sessionId,
        runtimeBootId: row!.runtimeBootId,
        expectedRevision: row!.revision,
        itemId,
        requestId,
        deviceId,
      };
      const permit = await provider.ownerWaitSchedule({
        ...request,
        operation: "schedule-prepare",
      });
      expect(permit).toMatchObject({ accepted: true });
      expect(
        await provider.ownerWaitSchedule({
          ...request,
          operation: "schedule-dispatch",
          permitId: permit.permitId,
        }),
      ).toMatchObject({ accepted: true });
    } else {
      expect(await f.send()).toMatchObject({ accepted: true });
    }

    const args = await signal.promise;
    expect(await f.live()).toMatchObject({ status: "idle", turnId: null });
    expect(ended).toHaveBeenCalledTimes(1);
    expect(args[8]).toEqual(
      lateClosed || evidence === "valid" || evidence === "same-second"
        ? {
            turnId: id,
            outcome: "completed",
            source: "native",
            precisionMs: 1000,
            atMs: completedAt * 1000,
          }
        : undefined,
    );
  });

  it.each([
    ...(["internal error", "missing row"] as const).flatMap((error) =>
      (
        [
          { assignment: "after start", notice: "none", history: "active", clock: false },
          { assignment: "after start", notice: "late", history: "active", clock: false },
          { assignment: "same", notice: "early", history: "active", clock: true },
          { assignment: "before start", notice: "none", history: "active", clock: false },
          { assignment: "before start", notice: "early", history: "active", clock: false },
          { assignment: "before start", notice: "late", history: "completed", clock: false },
          { assignment: "after start", notice: "late", history: "completed", clock: false },
          { assignment: "same", notice: "early", history: "completed", clock: true },
          { assignment: "same", notice: "during add", history: "completed", clock: true },
          { assignment: "before start", notice: "during add", history: "completed", clock: false },
          { assignment: "same", notice: "late", history: "conflicting start", clock: false },
          { assignment: "same", notice: "late", history: "conflicting end", clock: false },
          { assignment: "same", notice: "late", history: "failed", clock: false },
          {
            assignment: "after start",
            notice: "after neighbor",
            history: "completed",
            clock: false,
          },
          { assignment: "same", notice: "after neighbor", history: "completed", clock: true },
          {
            assignment: "after start",
            notice: "before recovery",
            history: "completed",
            clock: false,
          },
          {
            assignment: "after start",
            notice: "after recovery",
            history: "completed",
            clock: false,
          },
          { assignment: "same", notice: "after recovery", history: "completed", clock: true },
          { assignment: "same", notice: "before recovery", history: "completed", clock: true },
        ] as const
      ).map((entry) => ({ error, ...entry })),
    ),
    { error: null, assignment: "before start", notice: "late", history: "active", clock: true },
  ] as const)(
    "binds hosted Codex ordering to its own start evidence ($error, $assignment, $notice, $history)",
    async ({ error, assignment, notice, history, clock }) => {
      const f = fixture();
      f.setServerUserAgent("agentkib/0.167.0");
      const provider = f.web.codexSessionProvider() as CodexSessionProvider;
      const workerId = f.summary.id;
      const leadId = "project-agent";
      const lead = new OrchestrationService(
        f.root,
        "fixture-boot",
        {
          control: (request) => provider.workerTurnSend(request),
          live: f.live,
          events: async () => [],
          session: (id) =>
            id === workerId ? { agent: "codex", workspaceId: "workspace", title: null } : null,
          managed: async () => true,
          workspaces: () => [{ id: "workspace", name: "Fixture" }],
        },
        (id) => id === leadId,
      );
      cleanups.push(() => lead.close());
      const assign = () =>
        lead.assignWorkers({
          sessionId: leadId,
          deviceId: "fixture",
          workspaceId: "workspace",
          workers: [workerId],
        });
      await assign();
      expect(await f.send()).toMatchObject({ accepted: true });
      expect(await f.send({ operation: "queue-add", text: "Next" })).toMatchObject({
        accepted: true,
      });
      const writer = f.servers.at(-1)!;
      writer.complete();
      expect(await f.live()).toMatchObject({ status: "idle", turnId: null });

      const [row] = await provider.ownerWaitScheduleList();
      expect(row).toMatchObject({ hostQueue: true, next: { kind: "queue" } });
      const { itemId, requestId, deviceId } = row!.next!;
      const request = {
        agent: "codex",
        hostQueue: true,
        sessionId: row!.sessionId,
        runtimeBootId: row!.runtimeBootId,
        expectedRevision: row!.revision,
        itemId,
        requestId,
        deviceId,
      };
      const permit = await provider.ownerWaitSchedule({
        ...request,
        operation: "schedule-prepare",
      });
      expect(permit).toMatchObject({ accepted: true });

      const id = "recovered-turn";
      const startedAt = Math.floor(Date.now() / 1000) - 2;
      const completedAt = startedAt + 1;
      const turn = { id, status: "inProgress", startedAt };
      const observed = workerObserver(() => lead);
      const owner = observed.terminalOwner!(workerId);
      expect(owner).toEqual(expect.any(String));
      type End = Parameters<typeof observed.turnEnded>;
      const terminal = Promise.withResolvers<End>();
      const turnEnded = vi.fn((...args: End) => {
        if (args[1] === id) terminal.resolve(args);
      });
      f.web.observeLanes({ ...observed, turnEnded });
      const notifyStarted = () =>
        writer.emit("notification", {
          method: "turn/started",
          params: { threadId: nativeId, turn },
        });

      const written = Promise.withResolvers<void>();
      const added = Promise.withResolvers<void>();
      const addition = Promise.withResolvers<unknown>();
      const response = Promise.withResolvers<unknown>();
      const recovery: string[] = [];
      const unknownFirst = notice === "before recovery" || notice === "after recovery";
      let historyAvailable = !unknownFirst;
      f.intercept((method, params) => {
        if (
          method === "thread/queue/add" &&
          (assignment === "before start" || notice === "during add")
        ) {
          added.resolve();
          return addition.promise;
        }
        if (method === "thread/queue/start") {
          recovery.push(method);
          written.resolve();
          return response.promise;
        }
        if (method === "thread/queue/delete") {
          recovery.push(method);
          return { deleted: false };
        }
        if (method === "thread/read" && recovery.length > 0 && params.includeTurns === true) {
          recovery.push(method);
          if (!historyAvailable) return { thread: { id: nativeId, turns: [] } };
          return {
            thread: {
              id: nativeId,
              turns: [
                {
                  ...turn,
                  ...(history !== "active" && {
                    status: history === "failed" ? "failed" : "completed",
                    startedAt: history === "conflicting start" ? startedAt - 2 : startedAt,
                    completedAt: history === "conflicting end" ? startedAt : completedAt,
                  }),
                  itemsView: "full",
                  items: [{ id: "native-input", type: "userMessage", clientId: requestId }],
                },
              ],
            },
          };
        }
      });
      const dispatch = provider.ownerWaitSchedule({
        ...request,
        operation: "schedule-dispatch",
        permitId: permit.permitId,
      });
      const beforeSettlement = (signal: Promise<void>) =>
        Promise.race([
          signal,
          dispatch.then(() => {
            throw new Error("Host queue settled before its expected write");
          }),
        ]);
      const reassign = async () => {
        lead.removeWorker(leadId, workerId);
        await assign();
        expect(observed.terminalOwner!(workerId)).not.toBe(owner);
      };
      try {
        if (assignment === "before start" || notice === "during add") {
          await beforeSettlement(added.promise);
          if (assignment === "before start") await reassign();
          if (notice === "during add") {
            notifyStarted();
            writer.complete({ id, startedAt, completedAt });
            expect(await f.live()).toMatchObject({ status: "idle", turnId: null });
            expect(turnEnded).toHaveBeenCalledTimes(1);
          }
          addition.resolve({ queuedSubmission: { id: "queued", clientUserMessageId: requestId } });
        }
        await beforeSettlement(written.promise);
        if (notice === "early") {
          notifyStarted();
          expect(await f.live()).toMatchObject({ status: "running", turnId: id });
        }
        if (assignment === "after start") await reassign();
      } finally {
        addition.resolve({ queuedSubmission: { id: "queued", clientUserMessageId: requestId } });
        if (error)
          response.reject(
            new CodexAppServerError(
              error === "internal error"
                ? { code: -32603, message: "Internal error" }
                : { code: -32600, message: "queued submission not found: queued" },
            ),
          );
        else response.resolve({ turn });
      }
      expect(await dispatch).toMatchObject({
        accepted: !unknownFirst,
        controlOutcome: unknownFirst ? "unknown" : "accepted",
      });
      expect(recovery).toEqual([
        "thread/queue/start",
        ...(error === "internal error" ? ["thread/queue/delete"] : []),
        ...(error ? ["thread/read"] : []),
      ]);
      expect(f.requests.filter(({ method }) => method === "thread/queue/add")).toMatchObject([
        { params: { clientUserMessageId: requestId } },
      ]);
      if (notice === "after neighbor") {
        const other = { id: "independent-turn", status: "inProgress", startedAt: completedAt };
        f.intercept((method) => (method === "turn/start" ? { turn: other } : undefined));
        expect(await f.send()).toMatchObject({ accepted: true });
        writer.complete({ id: other.id, startedAt: completedAt, completedAt });
        expect(await f.live()).toMatchObject({ status: "idle", turnId: null });
        expect(turnEnded.mock.calls[0]?.[8]).toMatchObject({
          turnId: other.id,
          atMs: completedAt * 1000,
        });
      }
      const reconcile = async () => {
        historyAvailable = true;
        await provider.ownerWaitScheduleList();
        expect(recovery.at(-1)).toBe("thread/read");
        expect(recovery.filter((method) => method === "thread/read")).toHaveLength(2);
        expect(
          await f.web.managedQueueList({ operation: "queue-list", sessionId: workerId }),
        ).toMatchObject({ data: [] });
      };
      if (notice === "after recovery") await reconcile();
      if (notice !== "during add") {
        if (["late", "after neighbor", "before recovery", "after recovery"].includes(notice))
          notifyStarted();
        expect(await f.live()).toMatchObject({ status: "running", turnId: id });
        writer.complete({ id, startedAt, completedAt });
      }
      const args = await terminal.promise;
      expect(await f.live()).toMatchObject({ status: "idle", turnId: null });
      if (notice === "before recovery") await reconcile();
      expect(turnEnded).toHaveBeenCalledTimes(notice === "after neighbor" ? 2 : 1);
      expect(args.slice(0, 3)).toEqual([workerId, id, "completed"]);
      expect(args[8]).toEqual(
        clock
          ? {
              turnId: id,
              outcome: "completed",
              source: "native",
              precisionMs: 1000,
              atMs: completedAt * 1000,
            }
          : undefined,
      );
    },
  );

  it.each([
    "same block",
    "new end later",
    "old start later",
    "new start later",
    "no replay",
  ] as const)(
    "preserves the next native turn's clock after a hydrated turn closes (%s)",
    async (timing) => {
      const f = fixture();
      f.setServerUserAgent("agentkib/0.168.0");
      const previous = "resumed-turn";
      const next = "native-queue-turn";
      const time = Math.floor(Date.now() / 1000) - 6;
      f.setPolicyReply({
        thread: { id: nativeId, cwd: f.workspace, status: { type: "active" }, turns: [] },
        initialTurnsPage: {
          data: [{ id: previous, status: "inProgress", startedAt: time, items: [] }],
          nextCursor: "older-turns",
        },
      });
      const turnEnded = vi.fn();
      f.web.observeLanes({ terminalOwner: () => "assigned", turnEnded, waiting: () => {} });
      expect(await f.send()).toMatchObject({
        accepted: false,
        error: "session-busy",
        controlOutcome: "not-dispatched",
      });
      expect(await f.live()).toMatchObject({ status: "running", turnId: previous });
      expect(
        await f.send({ operation: "queue-add", text: "Next", turnId: previous }),
      ).toMatchObject({
        accepted: true,
      });

      const writer = f.servers.at(-1)!;
      const started = (id: string, startedAt: number) =>
        writer.emit("notification", {
          method: "turn/started",
          params: { threadId: nativeId, turn: { id, status: "inProgress", startedAt } },
        });
      writer.complete({ id: previous, startedAt: time, completedAt: time + 1 });
      if (timing === "new start later")
        expect(await f.live()).toMatchObject({ status: "idle", turnId: null });
      started(next, time + 2);
      if (timing === "old start later")
        expect(await f.live()).toMatchObject({ status: "running", turnId: next });
      if (timing !== "no replay") started(previous, time);
      if (timing === "new end later")
        expect(await f.live()).toMatchObject({ status: "running", turnId: next });
      writer.complete({ id: next, startedAt: time + 2, completedAt: time + 3 });

      expect(await f.live()).toMatchObject({ status: "idle", turnId: null });
      expect(turnEnded.mock.calls.map((args) => [args[1], args[2], args[8]])).toEqual([
        [previous, "completed", undefined],
        [
          next,
          "completed",
          {
            turnId: next,
            outcome: "completed",
            source: "native",
            atMs: (time + 3) * 1000,
            precisionMs: 1000,
          },
        ],
      ]);
      expect(f.methods.filter((method) => method === "thread/queue/add")).toHaveLength(1);
      expect(f.methods).not.toContain("turn/start");
    },
  );

  it("keeps the native end separate from dispatch time when a verified terminal arrives late", async () => {
    const f = fixture(true);
    const signal = Promise.withResolvers<unknown[]>();
    f.web.observeLanes({ turnEnded: (...args) => signal.resolve(args), waiting: () => {} });
    expect(await f.send()).toMatchObject({ accepted: true });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(end + 2_000);
      f.servers[0]!.complete({
        startedAt: (end - 8_000) / 1000,
        completedAt: end / 1000,
        durationMs: 8_000,
      });
      expect(await signal.promise).toEqual([
        f.summary.id,
        "new-turn",
        "completed",
        8_000,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          turnId: "new-turn",
          outcome: "completed",
          atMs: end,
          precisionMs: 1000,
          source: "native",
        },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { completedAt: end / 1000, startedAt: end / 1000 + 1 },
    { completedAt: end / 1000 + 3 },
    { completedAt: end / 1000 + 0.123 },
    { completedAt: String(end / 1000) },
    { completedAt: 1e20 },
  ])("keeps the completion without forwarding a suspect clock %j", async (terminal) => {
    const f = fixture(true);
    const signal = Promise.withResolvers<unknown[]>();
    f.web.observeLanes({ turnEnded: (...args) => signal.resolve(args), waiting: () => {} });
    expect(await f.send()).toMatchObject({ accepted: true });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(end + 2_000);
      f.servers[0]!.complete({ ...terminal, durationMs: 8_000 });
      expect(await signal.promise).toEqual([f.summary.id, "new-turn", "completed", 8_000]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the original control arguments after reassignment of a running turn", async () => {
    const f = fixture(true);
    const signal = Promise.withResolvers<unknown[]>();
    let owner = "first";
    f.web.observeLanes({
      terminalOwner: () => owner,
      turnEnded: (...args) => signal.resolve(args),
      waiting: () => {},
    });
    expect(await f.send()).toMatchObject({ accepted: true });
    owner = "second";
    f.servers[0]!.complete({ completedAt: end / 1000, durationMs: 8_000 });
    expect(await signal.promise).toEqual([f.summary.id, "new-turn", "completed", 8_000]);
  });
});

describe("cold Codex Worker dispatch from an HTTP lead bridge", () => {
  const deviceId = "agentkib-local-owner";
  const input = { worker: "worker-1", text: "Synthetic task", title: "Task" };

  async function expectRefusalAfterDisconnect(
    f: ReturnType<typeof fixture>,
    leadId: string,
    send: (signal: AbortSignal) => Promise<unknown>,
  ) {
    const accountRead = Promise.withResolvers<void>();
    const accountReply = Promise.withResolvers<{ account: { type: string } }>();
    f.intercept((method) => {
      if (method !== "account/read") return;
      accountRead.resolve();
      return accountReply.promise;
    });

    const call = OrchestrationService.prototype.call;
    const finished = Promise.withResolvers<Awaited<ReturnType<typeof call>>>();
    vi.spyOn(OrchestrationService.prototype, "call").mockImplementation(async function (
      this: OrchestrationService,
      ...args
    ) {
      const reply = await call.apply(this, args);
      if (args[0] === leadId && args[1] === "worker_send") finished.resolve(reply);
      return reply;
    });

    const disconnected = Promise.withResolvers<boolean>();
    const requests = channel("http.server.request.start");
    const observe = (event: unknown) => {
      const { request, response } = event as { request: IncomingMessage; response: ServerResponse };
      if (request.url === "/v1/lead-call")
        response.once("close", () => disconnected.resolve(response.writableFinished));
    };
    requests.subscribe(observe);

    const caller = new AbortController();
    const response = send(caller.signal);
    try {
      await Promise.race([
        accountRead.promise,
        response.then((reply) => {
          throw new Error(`Lead call ended before account/read: ${JSON.stringify(reply)}`);
        }),
      ]);
      caller.abort();
      await expect(response).rejects.toMatchObject({ code: "ABORT_ERR" });
      expect(await disconnected.promise).toBe(false);
      accountReply.resolve({ account: { type: "chatgpt" } });

      const result = JSON.parse((await finished.promise).text);
      expect(f.methods).not.toContain("turn/start");
      expect(result).toMatchObject({
        accepted: false,
        reason: "lead-unavailable",
        controlOutcome: "not-dispatched",
      });
      expect(readControlReceipt(f.root, { requestId: result.requestId, deviceId })).toMatchObject({
        status: "not-dispatched",
      });
      const registry = new LeadRegistry(f.root, "fixture-observer");
      const lead = registry.get(leadId)!;
      expect(registry.pendingWorkerTaskRequestIds(leadId, lead.lanes[0]!.id)).toEqual([]);
      expect(lead.records.at(-1)).toMatchObject({ outcome: "refused" });
    } finally {
      caller.abort();
      accountReply.resolve({ account: { type: "chatgpt" } });
      requests.unsubscribe(observe);
    }
  }

  it("passes the DSH bridge disconnect through to the native write boundary", async () => {
    const f = fixture(true, undefined, {}, undefined, "home");
    await f.web.closeAsync();
    writeFileSync(
      path.join(f.root, "preferences.json"),
      JSON.stringify({ session_index_enabled: false, session_content_search_enabled: false }),
    );
    vi.spyOn(McpHub.prototype, "start").mockResolvedValue();
    vi.spyOn(RemoteAgent.prototype, "start").mockResolvedValue();
    vi.spyOn(DshBridge.prototype, "supported", "get").mockReturnValue(true);
    const backend = new TypeScriptBackend({
      HOME: f.root,
      USERPROFILE: f.root,
      AGENTKIB_HOME: f.root,
      AGENTKIB_DSH_PLUGIN_DIR: "",
      CLAUDE_CONFIG_DIR: path.join(f.root, ".claude"),
      CODEX_HOME: f.home,
      DSH_HOME: path.join(f.root, ".dsh"),
      PATH: f.bin,
    });
    cleanups.push(() => backend.closeAsync());
    const leadNativeId = "fixture-dsh-lead";
    const leadId = f.store.sessions.id("deepseek-harness", leadNativeId);
    const registry = new LeadRegistry(f.root, "fixture-setup");
    const createdAt = new Date().toISOString();
    registry.registerWorkers(
      leadId,
      () => [
        {
          id: "fixture-lane",
          name: "worker-1",
          sessionId: f.summary.id,
          workspaceId: f.summary.workspace_id,
          agent: "codex",
          policyId: null,
          title: null,
          createdAt,
          reportedTurns: [],
          lastReport: null,
        },
      ],
      null,
      () => ({
        sessionId: leadId,
        deviceId,
        createdAt,
        paused: false,
        reason: null,
        scope: defaultLeadScope([f.summary.workspace_id]),
      }),
    );
    const initialize = await backend.handleAsync({
      jsonrpc: "2.0",
      id: randomUUID(),
      method: "backend.initialize",
      params: { dataDir: f.root },
    });
    expect(initialize.error).toBeUndefined();
    const discoveryFile = path.join(f.root, "dsh-bridge", "discovery-v1.json");
    const { key, socketPath } = await vi.waitFor(() =>
      JSON.parse(readFileSync(discoveryFile, "utf8")),
    );
    const { token } = await postDshBridge(socketPath, DSH_BRIDGE_PATHS.register, {
      key,
      protocol: DSH_BRIDGE_PROTOCOL,
      pluginVersion: DSH_BRIDGE_PLUGIN_VERSION,
      dshVersion: "0.2.3-alpha.3",
      runtimeId: randomUUID(),
      pid: process.pid,
      services: {
        sessionController: true,
        sessionQuery: true,
        approvals: true,
        questions: true,
        leadTools: true,
      },
    });
    await postDshBridge(socketPath, DSH_BRIDGE_PATHS.report, {
      token,
      sessions: [
        {
          sessionId: leadNativeId,
          cwd: f.workspace,
          title: "Synthetic DSH lead",
          updatedAt: Date.now(),
          running: false,
          live: true,
          blank: false,
          parentSessionId: null,
          origin: null,
        },
      ],
      states: [
        {
          sessionId: leadNativeId,
          live: true,
          status: "idle",
          turn: null,
          cursor: -1,
          queue: [],
          streamText: "",
          streamTruncated: false,
          pending: 0,
        },
      ],
    });
    await expectRefusalAfterDisconnect(f, leadId, (signal) =>
      postDshBridge(
        socketPath,
        DSH_BRIDGE_PATHS.leadCall,
        { token, sessionId: leadNativeId, name: "worker_send", input },
        { signal },
      ),
    );
  });

  it("passes the Claude bridge disconnect through to the native write boundary", async () => {
    const f = fixture(true, undefined, {}, undefined, undefined, () => false);
    const leadId = "indexed-session";
    const provider = f.web.codexSessionProvider() as CodexSessionProvider;
    const service = new OrchestrationService(
      f.root,
      "fixture-boot",
      {
        control: (value) => f.web.managedControl(value),
        deferCodexSend: (...args) => provider.deferCodexSend(...args),
        live: (id, intent) => provider.workerLive(id, true, intent),
        events: async () => [],
        session: (id) =>
          id === f.summary.id
            ? { agent: "codex", workspaceId: f.summary.workspace_id, title: null }
            : null,
        managed: async () => true,
        workspaces: () => [{ id: f.summary.workspace_id, name: "Fixture" }],
      },
      (id) => id === leadId,
    );
    cleanups.push(() => service.close());
    await service.assignWorkers({
      sessionId: leadId,
      deviceId,
      workspaceId: f.summary.workspace_id,
      workers: [f.summary.id],
    });
    const owner = new ClaudeManagedReadOwner(f.store, f.readers, new Commands(), f.root, {
      HOME: f.root,
      CLAUDE_CONFIG_DIR: path.join(f.root, ".claude"),
      PATH: f.bin,
    });
    cleanups.push(() => owner.shutdown());
    const bridgeCleanups: Array<() => Promise<void>> = [];
    cleanups.push(async () => {
      for (const cleanup of bridgeCleanups.reverse()) await cleanup();
    });
    const { post } = await createClaudeBridgeFixture(bridgeCleanups)(
      1000,
      claudeProjectAgentBridge(owner, () => service),
    );
    expect(
      await post("/v1/commands", { afterCommandId: null, waitMs: 0, leadTools: true }),
    ).toMatchObject({ status: 200 });
    await expectRefusalAfterDisconnect(f, leadId, (signal) =>
      post("/v1/lead-call", { name: "worker_send", input }, signal),
    );
  });
});

describe("cold Codex Worker dispatch account preflight", () => {
  async function leadWithColdWorker(review = false) {
    const f = fixture(false, undefined, {}, undefined, undefined, () => false);
    const provider = f.web.codexSessionProvider() as CodexSessionProvider;
    const leadId = "fixture-lead";
    const deviceId = "fixture";
    const authorId = "fixture-review-author";
    const service = new OrchestrationService(
      f.root,
      "fixture-boot",
      {
        control: (value) => f.web.managedControl(value),
        deferCodexSend: (...args) => provider.deferCodexSend(...args),
        live: (id, intent) => provider.workerLive(id, true, intent),
        events: async () => [],
        session: (id) =>
          id === f.summary.id || (review && id === authorId)
            ? { agent: "codex", workspaceId: f.summary.workspace_id, title: null }
            : null,
        managed: async () => true,
        workspaces: () => [{ id: f.summary.workspace_id, name: "Fixture" }],
      },
      (id) => id === leadId,
    );
    cleanups.push(() => service.close());
    await service.assignWorkers({
      sessionId: leadId,
      deviceId,
      workspaceId: f.summary.workspace_id,
      workers: review ? [f.summary.id, authorId] : [f.summary.id],
    });
    return { f, service, leadId, deviceId, lane: service.status(leadId)!.lanes[0]! };
  }

  async function connectLead(service: OrchestrationService, leadId: string) {
    const requireBackend = createRequire(
      new URL("../../../packages/backend/package.json", import.meta.url),
    );
    const { Client } = requireBackend("@modelcontextprotocol/sdk/client/index.js");
    const { StreamableHTTPClientTransport } = requireBackend(
      "@modelcontextprotocol/sdk/client/streamableHttp.js",
    );
    const endpoint = await service.leadEndpoint(leadId);
    const client = new Client({ name: "cold-worker-timeout-fixture", version: "0" });
    const transport = new StreamableHTTPClientTransport(new URL(endpoint!.url));
    cleanups.push(() => client.close());
    await client.connect(transport);
    return { client, transport };
  }

  const sendTask = {
    name: "worker_send",
    arguments: { worker: "worker-1", text: "Synthetic task", title: "Task" },
  };

  it.each([
    ["routing ready", { authMode: "chatgpt", reason: "workspaceRoutingReady" }, true],
    ["missing update reason", { authMode: "chatgpt" }, false],
    ["unknown update reason", { authMode: "chatgpt", reason: "unknown" }, false],
    ["replaced credentials", { authMode: "chatgpt", reason: "workspaceRoutingReady" }, false],
  ] as const)(
    "checks the cold Worker's account after %s before the read reply",
    async (scenario, update, accepted) => {
      const { f, service, leadId, deviceId } = await leadWithColdWorker();
      const { client } = await connectLead(service, leadId);
      const auth = path.join(f.home, "auth.json");
      writeFileSync(auth, "initial synthetic credentials");
      const trace = vi.spyOn(runtimeActivity, "recordLocalRuntimeTrace");
      f.intercept((method, params, server) => {
        if (method !== "account/read") return;
        expect(params).toEqual({ refreshToken: false });
        server.emit("notification", { method: "account/updated", params: update });
        if (scenario === "replaced credentials") writeFileSync(auth, "new synthetic credentials");
        return { account: { type: "chatgpt" }, requiresOpenaiAuth: true };
      });

      const reply = JSON.parse((await client.callTool(sendTask)).content[0].text);
      const outcome = accepted ? "accepted" : "not-dispatched";
      expect(reply).toMatchObject({
        accepted,
        controlOutcome: outcome,
        ...(!accepted && { reason: "account_unavailable" }),
      });
      expect(f.methods.filter((method) => method === "account/read")).toHaveLength(1);
      expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(accepted ? 1 : 0);
      expect(readControlReceipt(f.root, { requestId: reply.requestId, deviceId })).toMatchObject({
        status: outcome,
      });
      const diagnostics = trace.mock.calls
        .map(([event]) => event)
        .filter((event) => event.kind === "codex-account-read");
      expect(diagnostics).toMatchObject(
        accepted
          ? []
          : [
              {
                attempt: 1,
                outcome: "failed",
                reason: "credentials-changed",
                startupProbe: "worker-send",
              },
            ],
      );
    },
  );

  it.each([
    ["no OpenAI login required", { account: null, requiresOpenaiAuth: false }, null],
    ["login required", { account: null, requiresOpenaiAuth: true }, "not-logged-in"],
    ["missing requirement", { account: null }, "not-logged-in"],
    ["malformed requirement", { account: null, requiresOpenaiAuth: "false" }, "not-logged-in"],
    ["null requirement", { account: null, requiresOpenaiAuth: null }, "not-logged-in"],
    ["zero requirement", { account: null, requiresOpenaiAuth: 0 }, "not-logged-in"],
    ["empty requirement", { account: null, requiresOpenaiAuth: "" }, "not-logged-in"],
    ["credentials change", { account: null, requiresOpenaiAuth: false }, "credentials-changed"],
  ] as const)(
    "checks the hot Worker's account before a delegated send with %s",
    async (kind, account, reason) => {
      const { f, service, leadId, deviceId } = await leadWithColdWorker();
      expect(await f.send()).toMatchObject({ accepted: true });
      const runner = f.servers.at(-1)!;
      runner.complete();
      expect(await f.live()).toMatchObject({ status: "idle" });
      const trace = vi.spyOn(runtimeActivity, "recordLocalRuntimeTrace");
      const read = vi.fn((method, params, server) => {
        if (method !== "account/read") return;
        expect(server).toBe(runner);
        expect(params).toEqual({ refreshToken: false });
        if (kind === "credentials change")
          writeFileSync(path.join(f.home, "auth.json"), "replacement fixture credentials");
        return account;
      });
      f.intercept(read);
      const { client } = await connectLead(service, leadId);
      const reply = JSON.parse((await client.callTool(sendTask)).content[0].text);
      const reads = read.mock.calls.filter(([method]) => method === "account/read");
      expect(reads).toHaveLength(1);
      const starts = f.methods.filter((method) => method === "turn/start").length;
      const diagnostics = trace.mock.calls
        .map(([event]) => parseLocalRuntimeTraceRow({ v: 1, at: 1, ...event }))
        .filter((row) => row?.kind === "codex-account-read");
      if (reason) {
        expect(reply).toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: "account_unavailable",
        });
        expect(diagnostics).toMatchObject([{ attempt: 1, outcome: "failed", reason }]);
        expect(starts).toBe(1);
        expect(readControlReceipt(f.root, { requestId: reply.requestId, deviceId })).toMatchObject({
          status: "not-dispatched",
        });
      } else {
        expect(reply).toMatchObject({
          accepted: true,
          controlOutcome: "accepted",
          operation: "send",
        });
        expect(diagnostics).toEqual([]);
        expect(starts).toBe(2);
        expect(readControlReceipt(f.root, { requestId: reply.requestId, deviceId })).toMatchObject({
          status: "accepted",
        });
      }
    },
  );

  it.each(["before native write", "after native write"] as const)(
    "preserves the native write boundary when the MCP caller stops waiting %s",
    async (timing) => {
      const { f, service, leadId, deviceId, lane } = await leadWithColdWorker();
      const { client, transport } = await connectLead(service, leadId);
      const trace = vi.spyOn(runtimeActivity, "recordLocalRuntimeTrace");

      const notification = Promise.withResolvers<void>();
      const send = transport.send.bind(transport);
      vi.spyOn(transport, "send").mockImplementation(async (message: unknown) => {
        await send(message);
        if (
          message &&
          typeof message === "object" &&
          "method" in message &&
          message.method === "notifications/cancelled"
        )
          notification.resolve();
      });
      const finished = Promise.withResolvers<Awaited<ReturnType<typeof service.call>>>();
      const call = service.call.bind(service);
      vi.spyOn(service, "call").mockImplementation(async (...args) => {
        const result = await call(...args);
        if (args[1] === "worker_send") finished.resolve(result);
        return result;
      });
      const retryEntered = Promise.withResolvers<void>();
      const retry = Promise.withResolvers<unknown>();
      const writeEntered = Promise.withResolvers<void>();
      const nativeReply = Promise.withResolvers<unknown>();
      let reads = 0;
      f.intercept((method) => {
        if (method === "account/read") {
          if (++reads === 1) throw new CodexAppServerTimeout();
          retryEntered.resolve();
          return retry.promise;
        }
        if (method === "turn/start") {
          writeEntered.resolve();
          return nativeReply.promise;
        }
      });
      const countStarts = () => f.methods.filter((method) => method === "turn/start").length;
      const controller = new AbortController();
      const outcome = client
        .callTool(sendTask, undefined, {
          timeout: timing === "before native write" ? 1_000 : 10_000,
          signal: controller.signal,
        })
        .then(
          () => "unexpected MCP success",
          (error: Error) => error.message,
        );
      await retryEntered.promise;
      expect(countStarts()).toBe(0);
      if (timing === "after native write") {
        retry.resolve({ account: { type: "chatgpt" } });
        await writeEntered.promise;
        expect(countStarts()).toBe(1);
        controller.abort(new Error("caller cancelled after native write"));
      }
      expect(await outcome).toMatch(/Request timed out|caller cancelled after native write/);
      await notification.promise;
      retry.resolve({ account: { type: "chatgpt" } });
      nativeReply.resolve({ turn: { id: "new-turn", status: "inProgress", items: [] } });

      const result = JSON.parse((await finished.promise).text);
      const expected = timing === "before native write" ? "not-dispatched" : "accepted";
      expect(countStarts()).toBe(timing === "before native write" ? 0 : 1);
      expect(readControlReceipt(f.root, { requestId: result.requestId, deviceId })).toMatchObject({
        status: expected,
      });
      if (timing === "before native write") {
        expect(result).toMatchObject({
          accepted: false,
          reason: "lead-unavailable",
          controlOutcome: expected,
        });
        expect(service.registry.pendingWorkerTaskRequestIds(leadId, lane.id)).toEqual([]);
        expect(service.status(leadId)?.records.at(-1)).toMatchObject({ outcome: "refused" });
        expect(trace).toHaveBeenCalledWith(
          expect.objectContaining({
            stage: "worker-caller-abandoned",
            reason: "lead-unavailable",
          }),
        );
      } else {
        expect(trace).not.toHaveBeenCalledWith(
          expect.objectContaining({
            stage: "worker-caller-abandoned",
          }),
        );
      }
    },
  );

  it("does not accept an owner wait after the MCP caller abandons the task", async () => {
    const { f, service, leadId, deviceId, lane } = await leadWithColdWorker();
    const provider = f.web.codexSessionProvider() as CodexSessionProvider;
    vi.spyOn(CodexFollowerConnection, "supported").mockReturnValue(false);
    const locks = path.join(f.home, "thread-writer-locks");
    mkdirSync(locks, { recursive: true });
    const release = acquirePortableFileLease(path.join(locks, `${nativeId}.lock`));
    cleanups.push(release);
    const { client, transport } = await connectLead(service, leadId);
    const cancelled = Promise.withResolvers<void>();
    const send = transport.send.bind(transport);
    vi.spyOn(transport, "send").mockImplementation(async (message: { method?: string }) => {
      await send(message);
      if (message.method === "notifications/cancelled") cancelled.resolve();
    });
    const entered = Promise.withResolvers<void>();
    const read = Promise.withResolvers<void>();
    const workerLive = provider.workerLive.bind(provider);
    vi.spyOn(provider, "workerLive").mockImplementation(async (...args) => {
      const live = await workerLive(...args);
      if (args[2] === "send") {
        entered.resolve();
        await read.promise;
      }
      return live;
    });
    const resolved: string[] = [];
    cleanups.push(observeManagedCommandResolutions(f.root, (id) => resolved.push(id)));
    const finished = Promise.withResolvers<Awaited<ReturnType<typeof service.call>>>();
    const call = service.call.bind(service);
    vi.spyOn(service, "call").mockImplementation(async (...args) => {
      const result = await call(...args);
      if (args[1] === "worker_send") finished.resolve(result);
      return result;
    });
    const controller = new AbortController();
    const outcome = client
      .callTool(sendTask, undefined, { timeout: 10_000, signal: controller.signal })
      .catch((error: Error) => error.message);
    try {
      await entered.promise;
      controller.abort(new Error("caller cancelled before owner wait"));
      expect(await outcome).toMatch(/caller cancelled before owner wait/);
      await cancelled.promise;
    } finally {
      read.resolve();
    }
    const result = JSON.parse((await finished.promise).text);
    expect(result).toMatchObject({
      accepted: false,
      reason: "lead-unavailable",
      controlOutcome: "not-dispatched",
    });
    expect(readControlReceipt(f.root, { requestId: result.requestId, deviceId })).toMatchObject({
      status: "not-dispatched",
      ack: { reason: "lead-unavailable" },
    });
    expect(resolved.filter((id) => id === result.requestId)).toHaveLength(1);
    expect(await provider.ownerWaitScheduleList()).toEqual([]);
    expect(service.registry.pendingWorkerTaskRequestIds(leadId, lane.id)).toEqual([]);
    expect(service.status(leadId)?.records.at(-1)).toMatchObject({ outcome: "refused" });
    release();
    expect(f.methods).not.toContain("turn/start");
  });

  it("reads a hot Worker's timed-out account once even when the caller is waiting", async () => {
    const f = fixture(false, undefined, {}, undefined, undefined, () => false);
    const provider = f.web.codexSessionProvider() as CodexSessionProvider;
    expect(await f.send()).toMatchObject({ accepted: true });
    f.servers.at(-1)!.complete();
    const state = await provider.workerLive(f.summary.id, true, "send");
    expect(state).toMatchObject({ status: "idle" });
    let reads = 0;
    f.intercept((method) => {
      if (method !== "account/read") return;
      if (++reads === 1) throw new CodexAppServerTimeout();
      return { account: { type: "chatgpt" } };
    });
    const requestId = randomUUID();
    const result = await provider.deferCodexSend(
      {
        operation: "send",
        sessionId: f.summary.id,
        requestId,
        deviceId: "fixture",
        runtimeBootId: state.runtimeBootId,
        expectedRevision: state.revision,
        experimentalEnabled: true,
        text: "Worker task",
      },
      {
        leadId: "lead",
        laneId: "worker",
        sessionId: f.summary.id,
        workspaceId: f.summary.workspace_id,
        deviceId: "fixture",
      },
      false,
      { callerWait: createLeadCallerWait() },
    );
    expect(reads).toBe(1);
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
    expect(result).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      error: "account_unavailable",
    });
    expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
      status: "not-dispatched",
    });
  });

  it("sends an accepted owner wait after the MCP caller disconnects and the owner releases", async () => {
    const { f, service, leadId, deviceId } = await leadWithColdWorker();
    vi.spyOn(CodexFollowerConnection, "supported").mockReturnValue(false);
    const locks = path.join(f.home, "thread-writer-locks");
    mkdirSync(locks, { recursive: true });
    const release = acquirePortableFileLease(path.join(locks, `${nativeId}.lock`));
    cleanups.push(release);
    const { client } = await connectLead(service, leadId);
    const reply = JSON.parse((await client.callTool(sendTask)).content[0].text);
    expect(reply).toMatchObject({ accepted: true, status: "waiting-for-owner" });
    expect(f.methods).not.toContain("turn/start");
    const delivered = Promise.withResolvers<void>();
    cleanups.push(
      observeManagedCommandResolutions(f.root, (id) => {
        if (id === reply.requestId) delivered.resolve();
      }),
    );
    await client.close();
    release();
    await delivered.promise;
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
    expect(readControlReceipt(f.root, { requestId: reply.requestId, deviceId })).toMatchObject({
      status: "accepted",
      ack: { status: "sent" },
    });
  });

  it("retries the account read for an internally delivered review", async () => {
    const { f, service, leadId, lane } = await leadWithColdWorker(true);
    let reads = 0;
    f.intercept((method) => {
      if (method !== "account/read") return;
      if (++reads === 1) throw new CodexAppServerTimeout();
      return { account: { type: "chatgpt" } };
    });
    const result = await service.call(leadId, "worker_review", {
      reviewer: lane.name,
      author: "worker-2",
      subject: "Synthetic review",
      text: "Review the change",
    });
    expect(result.isError).toBeFalsy();
    await service.catchUp();
    expect(reads).toBe(2);
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
  });

  it.each([
    "verified",
    "timed out again",
    "logged out",
    "assignment revoked",
    "no caller",
  ] as const)("checks login before any native write when the account is %s", async (outcome) => {
    const f = fixture(false, undefined, {}, undefined, undefined, () => false);
    const provider = f.web.codexSessionProvider() as CodexSessionProvider;
    const state = await provider.workerLive(f.summary.id, true, "send");
    expect(state).toMatchObject({ status: "idle" });
    const requests: object[] = [];
    f.intercept((method, params, server) => {
      if (method !== "account/read") return;
      expect(params).toEqual({ refreshToken: false });
      requests.push(server);
      if (outcome === "logged out") return { account: null };
      if (requests.length === 1 || outcome === "timed out again") throw new CodexAppServerTimeout();
      if (outcome === "assignment revoked") f.revokeWorkerSend();
      return { account: { type: "chatgpt" } };
    });
    const requestId = randomUUID();
    const result = await provider.deferCodexSend(
      {
        operation: "send",
        sessionId: f.summary.id,
        requestId,
        deviceId: "fixture",
        runtimeBootId: state.runtimeBootId,
        expectedRevision: state.revision,
        experimentalEnabled: true,
        text: "Worker task",
      },
      {
        leadId: "lead",
        laneId: "worker",
        sessionId: f.summary.id,
        workspaceId: f.summary.workspace_id,
        deviceId: "fixture",
      },
      false,
      outcome === "no caller" ? undefined : { callerWait: createLeadCallerWait() },
    );
    expect(requests).toHaveLength(outcome === "logged out" || outcome === "no caller" ? 1 : 2);
    expect(new Set(requests).size).toBe(1);
    expect(f.methods).toContain("thread/resume");
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(
      outcome === "verified" ? 1 : 0,
    );
    expect(f.methods).not.toContain("thread/queue/add");
    if (outcome === "verified") expect(result).toMatchObject({ accepted: true, requestId });
    else {
      expect(result).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        error:
          outcome === "assignment revoked"
            ? REMOTE_ERROR_CODES.accessChanged
            : "account_unavailable",
      });
      expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
        status: "not-dispatched",
      });
    }
  });
});

describe("Codex account launch guard", () => {
  function managedThread(f: ReturnType<typeof fixture>) {
    return {
      id: f.summary.id,
      workspace_id: f.summary.workspace_id,
      workspace: f.workspace,
      home: f.home,
      native_id: nativeId,
      title: f.summary.title,
      created_at: new Date().toISOString(),
      adopted: true,
      released: false,
      archived: false,
    };
  }

  function writer(f: ReturnType<typeof fixture>, id = nativeId) {
    const locks = path.join(f.home, "thread-writer-locks");
    mkdirSync(locks, { recursive: true });
    const lock = path.join(locks, id + ".lock");
    const release = acquirePortableFileLease(lock);
    cleanups.push(release);
    return release;
  }

  function externalTurn(f: ReturnType<typeof fixture>, id = nativeId) {
    const file = path.join(f.home, "sessions", `rollout-${id}.jsonl`);
    writeFileSync(
      file,
      f.history.replace(nativeId, id) +
        JSON.stringify({
          timestamp: new Date().toISOString(),
          type: "event_msg",
          payload: { type: "task_started", turn_id: "external-turn" },
        }) +
        "\n",
    );
    const db = new DatabaseSync(path.join(f.home, "state_5.sqlite"));
    try {
      db.prepare("INSERT OR IGNORE INTO threads VALUES(?,?,?,?,?,?)").run(
        id,
        file,
        f.workspace,
        "active",
        "cli",
        0,
      );
    } finally {
      db.close();
    }
  }

  it("blocks an external turn in the same profile without launching or resuming a thread", async () => {
    const f = fixture(true);
    writer(f);
    externalTurn(f);
    await expect(f.web.codexSessionProvider().accountBlock!()).resolves.toEqual({
      reason: "running-turn",
      count: 1,
    });
    expect(f.servers).toHaveLength(0);
    saveManagedRecord(f.root, { ...managedThread(f), archived: true });
    await expect(f.web.codexSessionProvider().accountBlock!()).resolves.toBeUndefined();
    expect(f.servers).toHaveLength(0);
  });

  it.each(["active", "locked", "idle", "removed"] as const)(
    "uses the preferred index for login when its row is %s",
    async (current) => {
      const f = fixture(true);
      writer(f);
      externalTurn(f);
      const file = path.join(f.home, "sessions", `rollout-${nativeId}.jsonl`);
      const older = path.join(f.home, "sessions", "previous.jsonl");
      writeFileSync(older, f.history);
      if (current === "idle") writeFileSync(file, f.history);
      const old = new DatabaseSync(path.join(f.home, "state_1.sqlite"));
      try {
        old.exec("CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT)");
        old.prepare("INSERT INTO threads VALUES(?, ?)").run(nativeId, older);
      } finally {
        old.close();
      }
      const selected = new DatabaseSync(path.join(f.home, "state_5.sqlite"));
      const provider = f.web.codexSessionProvider();
      try {
        if (current === "locked") selected.exec("BEGIN EXCLUSIVE");
        if (current === "removed") selected.prepare("DELETE FROM threads WHERE id=?").run(nativeId);
        const result = provider.accountBlock!();
        if (current === "locked") await expect(result).rejects.toThrow("account_unavailable");
        else
          await expect(result).resolves.toEqual(
            current === "active" ? { reason: "running-turn", count: 1 } : undefined,
          );
        expect(f.servers).toHaveLength(0);
      } finally {
        if (current === "locked") selected.exec("ROLLBACK");
        selected.close();
      }
    },
  );

  it.each(["empty", "new entry", "unconfirmed"] as const)(
    "rechecks an early native queue after the batch when it becomes %s",
    async (firstQueue) => {
      const f = fixture(true);
      const record = managedThread(f);
      saveManagedRecord(f.root, record);
      saveManagedRecord(f.root, { ...record, id: randomUUID(), native_id: randomUUID() });
      f.setServerUserAgent("agentkib/0.167.0");
      let first: string | undefined;
      let secondObserved = false;
      const reads: string[] = [];
      f.intercept((method, params) => {
        if (method !== "thread/queue/list") return;
        const id = String(params.threadId);
        expect(params.limit).toBe(1);
        first ??= id;
        reads.push(id);
        if (id !== first) secondObserved = true;
        if (id !== first || !secondObserved || firstQueue === "empty")
          return { data: [], nextCursor: null };
        if (firstQueue === "unconfirmed") throw new CodexAppServerTimeout();
        return { data: [{ id: "new-queue-item" }], nextCursor: null };
      });
      const result = f.web.codexSessionProvider().accountBlock!();
      if (firstQueue === "new entry") {
        await expect(result).resolves.toEqual({ reason: "codex-native-queue" });
        expect(reads).toHaveLength(3);
      } else {
        if (firstQueue === "empty") await expect(result).resolves.toBeUndefined();
        else await expect(result).rejects.toThrow("account_unavailable");
        expect(reads).toHaveLength(4);
      }
      expect(reads[2]).toBe(first);
      expect(f.methods).not.toContain("thread/resume");
      expect(f.servers).toHaveLength(1);
    },
  );

  function accountFixture(f: ReturnType<typeof fixture>, launch: () => Promise<void>) {
    const provider = f.web.codexSessionProvider();
    vi.spyOn(accountTerminal, "launchAccountTerminal").mockImplementation(
      async (_commands, _environment, prepare, protect) => {
        const handoff = async () => {
          await prepare();
          await launch();
          return { terminal: "fixture" };
        };
        return protect ? protect(handoff) : handoff();
      },
    );
    return (action: "login" | "status") =>
      requestProviderAccount(
        { agent: "codex", action },
        {
          commands: new Commands(),
          runtime: provider,
          policy: { dataDir: f.root, isEnabled: () => true, launchRevision: () => 1 },
          environment: { PATH: f.bin, CODEX_HOME: f.home, HOME: f.home },
          launchClaude: async () => undefined,
        },
      );
  }

  it.each([
    ["environment", "running"],
    ["config", "running"],
    ["config overrides environment", "running"],
    ["environment", "idle"],
    ["config", "idle"],
    ["config", "unreadable"],
    ["config", "missing index"],
    ["environment", "running in the previous store"],
    ["environment", "starts while checking queues"],
  ] as const)("checks the %s SQLite location with a %s writer", async (location, activity) => {
    const sqliteHome = mkdtempSync(path.join(tmpdir(), "agentkib-codex-state-"));
    cleanups.push(() => rmSync(sqliteHome, { recursive: true, force: true }));
    const ignored = path.join(sqliteHome, "ignored");
    const f = fixture(
      true,
      undefined,
      location === "config"
        ? {}
        : { CODEX_SQLITE_HOME: location === "environment" ? sqliteHome : ignored },
    );
    if (location === "config overrides environment") {
      mkdirSync(ignored);
      writeFileSync(path.join(ignored, "state_5.sqlite"), "not SQLite");
    }
    if (location !== "environment") {
      writeFileSync(
        path.join(f.home, "config.toml"),
        `sqlite_home = ${JSON.stringify(sqliteHome)}\n`,
      );
    }
    writer(f);
    externalTurn(f);
    const rollout = path.join(f.home, "sessions", `rollout-${nativeId}.jsonl`);
    const idle = path.join(f.home, "sessions", "idle.jsonl");
    writeFileSync(idle, f.history);
    const lateStart = activity === "starts while checking queues";
    const runningHistory = readFileSync(rollout, "utf8");
    if (lateStart) {
      writeFileSync(rollout, f.history);
      f.setServerUserAgent("agentkib/0.167.0");
      saveManagedRecord(f.root, managedThread(f));
    }
    const previousStoreRunning = activity === "running in the previous store";
    if (!previousStoreRunning) {
      const old = new DatabaseSync(path.join(f.home, "state_5.sqlite"));
      try {
        old.prepare("UPDATE threads SET rollout_path=?").run(idle);
      } finally {
        old.close();
      }
    }
    const index = path.join(sqliteHome, "state_5.sqlite");
    if (activity === "unreadable") writeFileSync(index, "not SQLite");
    else if (activity !== "missing index") {
      const db = new DatabaseSync(index);
      try {
        db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT)");
        db.prepare("INSERT INTO threads VALUES(?, ?)").run(
          nativeId,
          activity === "running" || lateStart ? rollout : idle,
        );
      } finally {
        db.close();
      }
    }

    const launch = vi.fn(async () => undefined);
    const request = accountFixture(f, launch);
    const status = await request("status");
    if (lateStart) {
      f.intercept((method) => {
        if (method === "thread/queue/list") writeFileSync(rollout, runningHistory);
      });
    }
    if (activity === "idle") {
      await expect(request("login")).resolves.toEqual({ started: "terminal" });
      expect(status).toMatchObject({ loginAvailable: true });
      expect(launch).toHaveBeenCalledOnce();
    } else {
      await expect(request("login")).rejects.toThrow(
        activity === "running" || previousStoreRunning || lateStart
          ? "running-turn"
          : "account_unavailable",
      );
      expect(status).toMatchObject({ loginAvailable: lateStart });
      expect(launch).not.toHaveBeenCalled();
    }
  });

  it.each(["~/data", "~\\data"])(
    "expands Windows SQLite path %s using the OS profile despite an overridden HOME",
    (configured) => {
      const profile = String.raw`C:\profile`;
      const home = String.raw`D:\service`;
      vi.spyOn(os, "userInfo").mockReturnValue({ ...os.userInfo(), homedir: profile });
      expect(
        expandSqliteUserHome(configured, { HOME: home, USERPROFILE: String.raw`E:\env` }, "win32"),
      ).toBe(String.raw`C:\profile\data`);
    },
  );

  it("uses the Codex service HOME for Unix SQLite paths when it differs from the OS profile", () => {
    vi.spyOn(os, "userInfo").mockReturnValue({ ...os.userInfo(), homedir: "/os-home" });
    expect(expandSqliteUserHome("~/data", { HOME: "/service-home" }, "linux")).toBe(
      "/service-home/data",
    );
  });

  it.each([
    ["TOML", "~/data"],
    ["environment", "~/data"],
  ] as const)(
    "checks the %s SQLite directory %s relative to the native user's home",
    async (source, configured) => {
      const f = fixture(
        true,
        undefined,
        source === "environment" ? { CODEX_SQLITE_HOME: configured } : {},
      );
      vi.spyOn(os, "userInfo").mockReturnValue({
        ...os.userInfo(),
        homedir: process.platform === "win32" ? f.root : path.join(f.root, "system-profile"),
      });
      if (source === "TOML")
        writeFileSync(
          path.join(f.home, "config.toml"),
          `sqlite_home = ${JSON.stringify(configured)}\n`,
        );

      const release = writer(f);
      externalTurn(f);
      const rollout = path.join(f.home, "sessions", `rollout-${nativeId}.jsonl`);
      const running = readFileSync(rollout, "utf8");
      const idle = path.join(f.home, "sessions", "idle.jsonl");
      writeFileSync(idle, f.history);
      const defaultIndex = new DatabaseSync(path.join(f.home, "state_5.sqlite"));
      try {
        defaultIndex.prepare("UPDATE threads SET rollout_path=?").run(idle);
      } finally {
        defaultIndex.close();
      }
      const sqliteHome = path.join(f.root, "data");
      mkdirSync(sqliteHome);
      const index = new DatabaseSync(path.join(sqliteHome, "state_5.sqlite"));
      try {
        index.exec("CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT)");
        index.prepare("INSERT INTO threads VALUES(?, ?)").run(nativeId, rollout);
      } finally {
        index.close();
      }

      const launch = vi.fn(async () => undefined);
      const request = accountFixture(f, launch);
      writeFileSync(rollout, f.history);
      expect(await request("status")).toMatchObject({ loginAvailable: true });
      await expect(request("login")).resolves.toEqual({ started: "terminal" });
      expect(launch).toHaveBeenCalledOnce();

      launch.mockClear();
      writeFileSync(rollout, running);
      expect(await request("status")).toMatchObject({
        loginAvailable: false,
        blocking: { reason: "running-turn", count: 1 },
      });
      await expect(request("login")).rejects.toThrow("running-turn");
      expect(launch).not.toHaveBeenCalled();

      release();
      expect(await request("status")).toMatchObject({ loginAvailable: true });
      await expect(request("login")).resolves.toEqual({ started: "terminal" });
      expect(launch).toHaveBeenCalledOnce();
    },
  );

  it("checks an external writer despite a same-thread archived record", async () => {
    const f = fixture(true);
    writer(f);
    externalTurn(f);
    const record = managedThread(f);
    saveManagedRecord(f.root, record);
    saveManagedRecord(f.root, {
      ...record,
      id: randomUUID(),
      native_id: nativeId.toUpperCase(),
      archived: true,
    });
    f.setServerUserAgent("agentkib/0.167.0");
    const launch = vi.fn(async () => undefined);
    const request = accountFixture(f, launch);
    const status = await request("status");
    await expect(request("login")).rejects.toThrow("running-turn");
    expect(status).toMatchObject({
      loginAvailable: false,
      blocking: { reason: "running-turn", count: 1 },
    });
    expect(launch).not.toHaveBeenCalled();
  });

  it.each(["exact ID", "different case", "different thread"] as const)(
    "checks competing managed owners by native identity (%s)",
    async (ownership) => {
      const f = fixture(true);
      const record = managedThread(f);
      saveManagedRecord(f.root, record);
      saveManagedRecord(f.root, {
        ...record,
        id: randomUUID(),
        native_id:
          ownership === "exact ID"
            ? nativeId
            : ownership === "different case"
              ? nativeId.toUpperCase()
              : randomUUID(),
      });
      f.setServerUserAgent("agentkib/0.167.0");
      const launch = vi.fn(async () => undefined);
      const request = accountFixture(f, launch);
      const status = await request("status");
      if (ownership === "different thread") {
        await expect(request("login")).resolves.toEqual({ started: "terminal" });
        expect(status).toMatchObject({ loginAvailable: true });
        expect(launch).toHaveBeenCalledOnce();
      } else {
        await expect(request("login")).rejects.toThrow("account_unavailable");
        expect(status).toMatchObject({ loginAvailable: false });
        expect(launch).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["observed", "missed by the last read", "empty"] as const)(
    "applies Codex login queue evidence when the other client's entry is %s",
    async (outcome) => {
      const f = fixture(true);
      const record = managedThread(f);
      saveManagedRecord(f.root, record);
      saveManagedRecord(f.root, { ...record, id: randomUUID(), native_id: randomUUID() });
      f.setServerUserAgent("agentkib/0.167.0");

      const queuePath = path.join(f.home, "queue_1.sqlite");
      const external = new DatabaseSync(queuePath);
      cleanups.push(() => external.close());
      external.exec("PRAGMA journal_mode=WAL; CREATE TABLE pending_input(thread_id TEXT, id TEXT)");
      const queue = new DatabaseSync(queuePath, { readOnly: true });
      cleanups.push(() => queue.close());
      const reads: string[] = [];
      const finalRead = Promise.withResolvers<void>();
      const releaseFinalRead = Promise.withResolvers<void>();
      f.intercept((method, params) => {
        if (method !== "thread/queue/list") return;
        const id = String(params.threadId);
        const read = () => ({
          data: queue.prepare("SELECT id FROM pending_input WHERE thread_id = ?").all(id),
          nextCursor: null,
        });
        reads.push(id);
        if (reads.length !== 4) return read();
        finalRead.resolve();
        return releaseFinalRead.promise.then(read);
      });
      const launch = vi.fn(async () => undefined);
      const request = accountFixture(f, launch);
      const account = request("login");
      try {
        await Promise.race([
          finalRead.promise,
          account.then(() => {
            throw new Error("Login finished before the final queue read");
          }),
        ]);
        if (outcome !== "empty") {
          // In the original reverse review, the other client wrote to the thread
          // read second, which was also the thread just reviewed in the third read.
          const other = outcome === "observed" ? reads[1]! : reads[2]!;
          if (outcome === "missed by the last read") expect(other).not.toBe(reads[3]);
          external.prepare("INSERT INTO pending_input VALUES (?, ?)").run(other, "new-item");
          expect(queue.prepare("SELECT id FROM pending_input").get()).toMatchObject({
            id: "new-item",
          });
        }
      } finally {
        releaseFinalRead.resolve();
      }
      if (outcome === "observed") {
        await expect(account).rejects.toThrow("codex-native-queue");
        expect(launch).not.toHaveBeenCalled();
      } else {
        await expect(account).resolves.toEqual({ started: "terminal" });
        expect(launch).toHaveBeenCalledOnce();
      }
      expect(f.methods).not.toContain("thread/resume");
      if (outcome === "empty")
        await expect(request("status")).resolves.toEqual({
          state: "signed-in",
          loginAvailable: true,
        });
    },
  );

  it.each([
    "complete empty",
    "error",
    "temporary error",
    "ambiguous cursor",
    "known pending",
    "known pending after a damaged empty page",
  ] as const)("uses every candidate's queue response for Codex login (%s)", async (result) => {
    const f = fixture(true);
    const record = managedThread(f);
    const another = randomUUID();
    saveManagedRecord(f.root, record);
    saveManagedRecord(f.root, { ...record, id: randomUUID(), native_id: another });
    f.setServerUserAgent("agentkib/0.167.0");
    let firstRead = true;
    let sawDamagedPage = false;
    const pending =
      result === "known pending" || result === "known pending after a damaged empty page";
    f.intercept((method, params) => {
      if (method !== "thread/queue/list") return;
      if (result === "known pending after a damaged empty page" && !sawDamagedPage) {
        sawDamagedPage = true;
        return { data: [] };
      }
      if (params.threadId === another) {
        if (result === "error" || result === "known pending") return new CodexAppServerTimeout();
        if (result === "temporary error" && firstRead) {
          firstRead = false;
          return new CodexAppServerTimeout();
        }
        if (result === "ambiguous cursor") return { data: [], nextCursor: "more" };
      }
      if (pending) return { data: [{ id: "queued" }], nextCursor: null };
      return { data: [], nextCursor: null };
    });
    const launch = vi.fn(async () => undefined);
    const request = accountFixture(f, launch);
    const login = request("login");
    if (result === "complete empty") {
      await expect(login).resolves.toEqual({ started: "terminal" });
      expect(launch).toHaveBeenCalledOnce();
    } else {
      await expect(login).rejects.toThrow(pending ? "codex-native-queue" : "account_unavailable");
      expect(launch).not.toHaveBeenCalled();
    }
    expect(f.methods).not.toContain("thread/resume");
  });

  it.each([
    ["explicit empty with an extension", { data: [], nextCursor: null, extra: true }, null],
    ["empty without a cursor", { data: [] }, "account_unavailable"],
    ["empty with undefined", { data: [], nextCursor: undefined }, "account_unavailable"],
    [
      "empty with an inherited null",
      Object.assign(Object.create({ nextCursor: null }), { data: [] }),
      "account_unavailable",
    ],
    ["empty with an empty cursor", { data: [], nextCursor: "" }, "account_unavailable"],
    ["empty with a continuation", { data: [], nextCursor: "more" }, "account_unavailable"],
    ["empty with the wrong cursor type", { data: [], nextCursor: false }, "account_unavailable"],
    [
      "one item on the last page",
      { data: [{ id: "queued" }], nextCursor: null },
      "codex-native-queue",
    ],
    [
      "one item with a continuation",
      { data: [{ id: "queued" }], nextCursor: "more" },
      "codex-native-queue",
    ],
    ["one item without a cursor", { data: [{ id: "queued" }] }, "codex-native-queue"],
    [
      "one item with undefined",
      { data: [{ id: "queued" }], nextCursor: undefined },
      "account_unavailable",
    ],
    [
      "one item with an empty cursor",
      { data: [{ id: "queued" }], nextCursor: "" },
      "account_unavailable",
    ],
    [
      "one item with the wrong cursor type",
      { data: [{ id: "queued" }], nextCursor: 0 },
      "account_unavailable",
    ],
    [
      "too many items",
      { data: [{ id: "one" }, { id: "two" }], nextCursor: null },
      "account_unavailable",
    ],
    ["a missing item", { data: [null], nextCursor: null }, "account_unavailable"],
    ["a blank item ID", { data: [{ id: " " }], nextCursor: null }, "account_unavailable"],
    [
      "an inherited item ID",
      { data: [Object.create({ id: "queued" })], nextCursor: null },
      "account_unavailable",
    ],
    ["an absent result", null, "account_unavailable"],
    ["missing data", { nextCursor: null }, "account_unavailable"],
    [
      "inherited data",
      Object.assign(Object.create({ data: [] }), { nextCursor: null }),
      "account_unavailable",
    ],
    ["the wrong data type", { data: {}, nextCursor: null }, "account_unavailable"],
  ] as const)("classifies a Codex login queue reply with %s", async (_case, page, reason) => {
    const f = fixture(true);
    saveManagedRecord(f.root, managedThread(f));
    f.setServerUserAgent("agentkib/0.167.0");
    f.intercept((method, params) => {
      if (method !== "thread/queue/list") return;
      expect(params).toEqual({ threadId: nativeId, limit: 1 });
      return page;
    });
    const launch = vi.fn(async () => undefined);
    const request = accountFixture(f, launch);
    const status = await request("status");
    if (reason) {
      await expect(request("login")).rejects.toThrow(reason);
      expect(launch).not.toHaveBeenCalled();
    } else {
      await expect(request("login")).resolves.toEqual({ started: "terminal" });
      expect(launch).toHaveBeenCalledOnce();
    }
    expect(status).toMatchObject({ loginAvailable: reason === null });
    if (reason === "codex-native-queue") expect(status).toHaveProperty("blocking.reason", reason);
    else expect(status).not.toHaveProperty("blocking");
  });

  it.each(["first read", "repeat read"] as const)(
    "invalidates a batch when only its %s omits the empty cursor",
    async (phase) => {
      const f = fixture(true);
      const record = managedThread(f);
      saveManagedRecord(f.root, record);
      saveManagedRecord(f.root, { ...record, id: randomUUID(), native_id: randomUUID() });
      f.setServerUserAgent("agentkib/0.167.0");
      let reads = 0;
      const missingAt = phase === "first read" ? 1 : 3;
      let omitCursor = false;
      f.intercept((method) => {
        if (method !== "thread/queue/list") return;
        if (++reads === missingAt && omitCursor) return { data: [] };
        return { data: [], nextCursor: null };
      });
      const launch = vi.fn(async () => undefined);
      const request = accountFixture(f, launch);
      await expect(request("status")).resolves.toMatchObject({ loginAvailable: true });
      expect(reads).toBe(4);
      omitCursor = true;
      reads = 0;
      await expect(request("login")).rejects.toThrow("account_unavailable");
      expect(reads).toBe(4);
      expect(launch).not.toHaveBeenCalled();
      omitCursor = false;
      reads = 0;
      await expect(request("login")).resolves.toEqual({ started: "terminal" });
      expect(reads).toBe(4);
      expect(launch).toHaveBeenCalledOnce();
    },
  );

  it.each([
    "add a target",
    "change the profile config",
    "change the launch executable",
    "fail to start the reader",
    "fail to close the reader",
  ] as const)("refuses Codex login on a scope or reader failure (%s)", async (change) => {
    const f = fixture(true);
    const config = path.join(f.home, "config.toml");
    const record = managedThread(f);
    saveManagedRecord(f.root, record);
    f.setServerUserAgent("agentkib/0.167.0");
    if (change === "fail to start the reader")
      f.start.mockRejectedValue(new Error("reader did not start"));
    f.intercept((method, _params, server) => {
      if (method !== "thread/queue/list") return;
      if (change === "add a target") {
        saveManagedRecord(f.root, { ...record, id: randomUUID(), native_id: randomUUID() });
      } else if (change === "change the profile config") {
        writeFileSync(config, 'sqlite_home = "reconfigured-queue"\n');
      } else if (change === "change the launch executable") {
        writeFileSync(
          path.join(f.bin, process.platform === "win32" ? "codex.exe" : "codex"),
          "changed fixture executable",
        );
      } else {
        server.closeFailure = new Error("reader did not close");
      }
      return { data: [], nextCursor: null };
    });
    const launch = vi.fn(async () => undefined);
    await expect(accountFixture(f, launch)("login")).rejects.toThrow("account_unavailable");
    expect(launch).not.toHaveBeenCalled();
  });

  it.each([
    "both empty",
    "cold pending",
    "cold failure",
    "cold missing cursor",
    "warm missing cursor",
    "warm disconnected",
    "warm CLI predates queues",
    "binding changed",
  ] as const)(
    "separately verifies a warm and cold Codex target with the same native ID (%s)",
    async (scenario) => {
      const f = fixture(true);
      f.setServerUserAgent("agentkib/0.167.0");
      expect(await f.send()).toMatchObject({ accepted: true });
      const warm = f.servers[0]!;
      warm.complete();
      await f.live();
      if (scenario === "warm CLI predates queues") warm.userAgent = "agentkib/0.147.0";
      const reads = new Set<typeof warm>();
      f.intercept((method, _params, server) => {
        if (method !== "thread/queue/list") return;
        reads.add(server);
        if (server !== warm) {
          if (scenario === "cold pending") return { data: [{ id: "pending" }], nextCursor: null };
          if (scenario === "cold failure") return new CodexAppServerTimeout();
          if (scenario === "cold missing cursor") return { data: [] };
          if (scenario === "warm disconnected") warm.connected = false;
          if (scenario === "binding changed") {
            const binding = readManagedRecord(f.root, f.summary.id)!;
            saveManagedRecord(f.root, { ...binding, native_id: randomUUID() });
          }
        } else if (scenario === "warm missing cursor") return { data: [] };
        return { data: [], nextCursor: null };
      });
      const launch = vi.fn(async () => undefined);
      const login = accountFixture(f, launch)("login");
      if (scenario === "both empty") {
        await expect(login).resolves.toEqual({ started: "terminal" });
        expect(launch).toHaveBeenCalledOnce();
      } else {
        await expect(login).rejects.toThrow(
          scenario === "cold pending" ? "codex-native-queue" : "account_unavailable",
        );
        expect(launch).not.toHaveBeenCalled();
      }
      expect(reads.size).toBe(scenario === "warm CLI predates queues" ? 1 : 2);
      expect(reads.has(warm)).toBe(scenario !== "warm CLI predates queues");
    },
  );

  it.each([
    ["an invalid home", { home: "relative-home" }],
    ["an unresolved workspace", { workspace_id: "missing-workspace" }],
    ["a blank native ID", { native_id: "" }],
  ])("refuses a Codex handoff with %s in the managed ledger", async (_scenario, fields) => {
    const f = fixture(true);
    saveManagedRecord(f.root, { ...managedThread(f), ...fields });
    const launch = vi.fn(async () => undefined);
    const request = accountFixture(f, launch);
    await expect(request("login")).rejects.toThrow("account_unavailable");
    expect(launch).not.toHaveBeenCalled();
  });

  it("holds Codex creation until a first-use account handoff finishes", async () => {
    const f = fixture(true);
    const handedOff = Promise.withResolvers<void>();
    const finishHandoff = Promise.withResolvers<void>();
    const request = accountFixture(f, async () => {
      handedOff.resolve();
      await finishHandoff.promise;
    });
    const create = () =>
      f.web.codexSessionProvider().create({
        operation: "create",
        workspaceId: f.summary.workspace_id,
        requestId: randomUUID(),
        deviceId: "fixture",
        policyId: "workspace-write-on-request",
        model: "model-a",
      });
    const login = request("login");
    try {
      await Promise.race([handedOff.promise, login]);
      await expect(create()).rejects.toThrow("operation_busy");
      await expect(request("login")).rejects.toThrow("login-in-progress");
      expect(f.methods).not.toContain("thread/start");
    } finally {
      finishHandoff.resolve();
    }
    await expect(login).resolves.toEqual({ started: "terminal" });
    await expect(create()).resolves.toMatchObject({ accepted: true });
  });

  it.each(["released lock", "absent index row"] as const)(
    "rechecks the %s without reusing a recent empty observation",
    async (prior) => {
      const f = fixture(true);
      const provider = f.web.codexSessionProvider();
      const release = writer(f);
      if (prior === "released lock") release();
      else {
        const db = new DatabaseSync(path.join(f.home, "state_5.sqlite"));
        try {
          db.exec("DELETE FROM threads");
        } finally {
          db.close();
        }
      }
      // Populate the separate directory observer's negative cache as well.
      await provider.externalTurnsBySession([], new Map(), false);
      await expect(provider.accountBlock!()).resolves.toBeUndefined();
      if (prior === "released lock") writer(f);
      externalTurn(f);
      await expect(provider.accountBlock!()).resolves.toEqual({
        reason: "running-turn",
        count: 1,
      });
    },
  );

  it.each(["lock directory", "writer lock", "database", "rollout"])(
    "refuses a failed %s observation instead of treating it as idle",
    async (failure) => {
      const f = fixture(true);
      const provider = f.web.codexSessionProvider();
      if (failure === "lock directory")
        writeFileSync(path.join(f.home, "thread-writer-locks"), "not a directory");
      else {
        writer(f);
        if (failure === "writer lock")
          vi.spyOn(managedSessionLocks, "existingFileLeaseBusy").mockImplementation(() => {
            throw new Error("EIO");
          });
        if (failure === "database")
          writeFileSync(path.join(f.home, "state_5.sqlite"), "not SQLite");
        if (failure === "rollout") unlinkSync(f.compressedTranscript);
      }
      await expect(provider.accountBlock!()).rejects.toThrow("account_unavailable");
    },
  );

  it.each(["cold", "connected"])(
    "checks fresh external activity after the %s queue reply",
    async (source) => {
      const f = fixture(true);
      if (source === "cold") saveManagedRecord(f.root, managedThread(f));
      else {
        expect(await f.send()).toMatchObject({ accepted: true });
        f.servers[0]!.complete();
        await f.live();
      }
      const provider = f.web.codexSessionProvider();
      f.intercept((method, params) => {
        if (method !== "thread/queue/list") return;
        expect(params).toEqual({ threadId: nativeId, limit: 1 });
        writer(f, forkId);
        externalTurn(f, forkId);
        return { data: [], nextCursor: null };
      });
      await expect(provider.accountBlock!()).resolves.toEqual({ reason: "running-turn", count: 1 });
      expect(f.servers[0]?.closed).toBe(source === "cold");
    },
  );

  it("observes a queued native submission after the runner closed without resuming any thread", async () => {
    const f = fixture(true);
    const record = managedThread(f);
    saveManagedRecord(f.root, record);
    for (const fields of [
      { archived: true },
      { released: true },
      { home: f.workspace },
      { snapshot: { unwrittenNativeThread: true } },
    ])
      saveManagedRecord(f.root, {
        ...record,
        ...fields,
        id: randomUUID(),
        native_id: randomUUID(),
      });
    const other = randomUUID();
    saveManagedRecord(f.root, { ...record, id: randomUUID(), native_id: other });
    const provider = f.web.codexSessionProvider();
    f.intercept((method, params) =>
      method === "thread/queue/list" && params.threadId === nativeId
        ? { data: [{ id: "queued", input: "do not expose" }], nextCursor: null }
        : undefined,
    );
    await expect(provider.accountBlock!()).resolves.toEqual({ reason: "codex-native-queue" });
    expect(f.servers).toHaveLength(1);
    expect(f.servers[0]?.closed).toBe(true);
    expect(f.requests.map(({ method }) => method)).toEqual([
      "thread/queue/list",
      "thread/queue/list",
    ]);
    expect(f.requests.map(({ params }) => (params as { threadId: string }).threadId)).toEqual([
      other,
      nativeId,
    ]);
    f.setServerUserAgent("agentkib/0.147.0 (Mac OS 26.0.0; arm64) fixture");
    await expect(provider.accountBlock!()).rejects.toThrow("account_unavailable");
    expect(f.requests).toHaveLength(2);
  });

  it("allows an explicitly empty queue when only the connected runner owns the write lock", async () => {
    const f = fixture(true);
    expect(await f.send()).toMatchObject({ accepted: true });
    f.servers[0]!.complete();
    await f.live();
    const provider = f.web.codexSessionProvider();
    const serverCount = f.servers.length;
    f.intercept((method) =>
      method === "thread/queue/list" ? { data: [], nextCursor: null } : undefined,
    );
    writer(f);
    externalTurn(f);
    // A managed runner's own writer lock is not evidence of a second turn.
    await expect(provider.accountBlock!()).resolves.toBeUndefined();
    expect(f.servers.slice(serverCount).every((server) => server.closed)).toBe(true);
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
  });
});

describe("restarting an AgentKib Codex worker", () => {
  async function runningWorker() {
    const f = fixture(true);
    f.setServerUserAgent("agentkib/0.167.0 (Mac OS 26.0.0; arm64) fixture");
    const provider = f.web.codexSessionProvider();
    if (!(provider instanceof CodexSessionProvider)) throw new Error("missing Codex provider");
    expect(await f.send()).toMatchObject({ accepted: true });
    const live = await f.live();
    const request = {
      sessionId: f.summary.id,
      workspaceId: f.summary.workspace_id,
      deviceId: "project-owner",
      requestId: randomUUID(),
      runtimeBootId: String(live.runtimeBootId),
      expectedRevision: Number(live.revision),
      turnId: String(live.turnId),
      experimentalEnabled: true as const,
    };
    return { f, provider, request };
  }

  it("recovers a stalled worker on the same native thread without replaying its turn", async () => {
    const { f, provider, request } = await runningWorker();
    const old = f.servers[0]!;
    const pending = { id: "pending", input: [{ type: "text", text: "Queued user message" }] };
    f.intercept((method, _params, server) => {
      if (method === "turn/interrupt") {
        // Native completion follows the acknowledgment on a later tick.
        setTimeout(() => server.complete({ status: "interrupted" }), 40);
        return {};
      }
      if (method === "thread/resume") expect(old.closed).toBe(true);
      if (method === "thread/queue/list") return { data: [pending], nextCursor: null };
    });
    const check = vi.fn();
    const resumeCount = f.requests.filter(({ method }) => method === "thread/resume").length;
    await expect(provider.restartWorker(request, check)).resolves.toMatchObject({
      accepted: true,
      controlOutcome: "accepted",
    });
    await expect(provider.restartWorker(request, check)).resolves.toMatchObject({
      accepted: true,
      controlOutcome: "accepted",
    });
    expect(check).toHaveBeenCalledTimes(2);
    expect(f.requests.filter(({ method }) => method === "turn/interrupt")).toEqual([
      { method: "turn/interrupt", params: { threadId: nativeId, turnId: "new-turn" } },
    ]);
    expect(
      f.requests.filter(({ method }) => method === "thread/resume").slice(resumeCount),
    ).toEqual([
      { method: "thread/resume", params: expect.objectContaining({ threadId: nativeId }) },
    ]);
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
    expect(
      readControlReceipt(f.root, { requestId: request.requestId, deviceId: request.deviceId }),
    ).toMatchObject({ operation: "worker-restart", status: "accepted" });
    expect(old.closed).toBe(true);
    expect(f.servers[1]?.connected).toBe(true);
    expect(f.start).toHaveBeenCalledTimes(2);
    await expect(f.live()).resolves.toMatchObject({ status: "idle", turnId: null });
    await expect(
      f.web.managedQueueList({ operation: "queue-list", sessionId: request.sessionId }),
    ).resolves.toMatchObject({ data: [pending] });
    await expect(
      f.readers.events({ sessionId: request.sessionId, limit: 25 }),
    ).resolves.toMatchObject({
      events: expect.arrayContaining([expect.objectContaining({ content: "Earlier answer" })]),
    });
  });

  it("leaves the current runner untouched when its native queue cannot be verified", async () => {
    const { f, provider, request } = await runningWorker();
    f.intercept((method) => {
      if (method === "thread/queue/list") return new CodexAppServerError({ code: -32601 });
    });
    const check = vi.fn();
    await expect(provider.restartWorker(request, check)).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "worker-restart-native-queue-unconfirmed",
    });
    expect(check).not.toHaveBeenCalled();
    expect(f.methods).not.toContain("turn/interrupt");
    expect(f.start).toHaveBeenCalledTimes(1);
    expect(f.servers[0]?.connected).toBe(true);
  });

  it("keeps a concurrent queue write out of the interrupt preflight", async () => {
    const { f, provider, request } = await runningWorker();
    const live = await f.live();
    const ready = Promise.withResolvers<void>();
    const queue = Promise.withResolvers<{ data: []; nextCursor: null }>();
    f.intercept((method) => {
      if (method === "thread/queue/list" && f.servers.length === 1) {
        ready.resolve();
        return queue.promise;
      }
      if (method === "turn/interrupt") return new Error("test interrupts no turn");
    });
    const restart = provider.restartWorker(request, vi.fn());
    try {
      await ready.promise;
      await expect(f.sendWithState(live, { operation: "queue-add" })).rejects.toThrow(
        "worker-restart-in-progress",
      );
      expect(f.methods).not.toContain("thread/queue/add");
    } finally {
      queue.resolve({ data: [], nextCursor: null });
      await restart;
    }
  });

  it("keeps a failed resume uncertain even when the interruption is confirmed", async () => {
    const { f, provider, request } = await runningWorker();
    const previousResumes = f.methods.filter((method) => method === "thread/resume").length;
    f.intercept((method, _params, server) => {
      if (method === "turn/interrupt") {
        server.complete({ status: "interrupted" });
        return {};
      }
    });
    f.exitOn("thread/resume");
    const check = vi.fn();
    for (let attempt = 0; attempt < 2; attempt++)
      await expect(provider.restartWorker(request, check)).resolves.toMatchObject({
        accepted: false,
        controlOutcome: "unknown",
      });
    expect(f.servers[0]?.closed).toBe(true);
    expect(f.start).toHaveBeenCalledTimes(2);
    expect(f.methods.filter((method) => method === "turn/interrupt")).toHaveLength(1);
    expect(f.methods.filter((method) => method === "thread/resume")).toHaveLength(
      previousResumes + 1,
    );
    expect(
      readControlReceipt(f.root, { requestId: request.requestId, deviceId: request.deviceId }),
    ).toMatchObject({ operation: "worker-restart", status: "unknown" });
  });

  it("retires only the abandoned restart after the exact Codex writer releases its lock", async () => {
    const f = fixture();
    const sessionId = f.summary.id;
    const transcript = path.join(f.home, "sessions", `rollout-${nativeId}.jsonl`);
    mkdirSync(path.dirname(transcript), { recursive: true });
    writeFileSync(transcript, f.history);
    f.readers.verifiedCodexReadTranscript = () => transcript;
    saveManagedRecord(f.root, {
      id: sessionId,
      native_id: nativeId,
      workspace_id: "workspace",
      workspace: f.workspace,
      home: f.home,
      cwd: f.workspace,
      created_at: "2026-10-19T00:00:00Z",
      released: false,
      adopted: true,
      archived: false,
      title: "Fixture restart",
      snapshot: { status: "idle", revision: 1 },
    });
    const { lease, registry } = reserveColdWorkerRestart(f.root, sessionId, "codex");
    const provider = f.web.codexSessionProvider();
    // Seed after Provider construction to exercise only the Worker recovery path.
    const rename = randomUUID();
    claimManagedCommand(f.root, rename, sessionId, rename, "fixture", {
      operation: "rename",
      executionMode: "codex-follower",
      runtimeBootId: "previous-boot",
    });
    dispatchManagedCommand(f.root, rename);
    const locks = path.join(f.home, "thread-writer-locks");
    mkdirSync(locks, { recursive: true });
    const release = acquirePortableFileLease(path.join(locks, `${nativeId}.lock`));
    try {
      expect(await provider.reconcileWorkerRestart(lease)).toBe(false);
      expect(registry.workerRestartWindow(sessionId).pending?.requestId).toBe(lease.requestId);
    } finally {
      release();
    }
    expect(await provider.reconcileWorkerRestart({ ...lease, deviceId: "another-device" })).toBe(
      false,
    );
    expect(await provider.reconcileWorkerRestart(lease)).toBe(true);
    expect(registry.workerRestartWindow(sessionId).pending).toBeNull();
    expect(readUnknownManagedCommands(f.root, sessionId).map(({ requestId }) => requestId)).toEqual(
      [rename],
    );
    expect(
      readControlReceipt(f.root, { requestId: lease.requestId, deviceId: lease.deviceId }),
    ).toMatchObject({
      status: "unknown",
      operation: "worker-restart",
      ack: { recovery: "worker-restart-writer-released" },
    });
    expect(f.start).not.toHaveBeenCalled();
    expect(f.methods).not.toContain("turn/interrupt");
  });

  it("leaves the idle process running when it cannot prove a safe retirement", async () => {
    const { f, provider, request } = await runningWorker();
    f.servers[0]!.complete();
    await expect.poll(async () => (await f.live()).status).toBe("idle");
    const check = vi.fn();
    await expect(
      provider.restartWorker({ ...request, turnId: null }, check),
    ).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "worker-restart-unsupported",
    });
    expect(check).not.toHaveBeenCalled();
    expect(f.servers[0]?.connected).toBe(true);
  });

  it("rejects a restart if its delegation changed before dispatch", async () => {
    const { f, provider, request } = await runningWorker();
    await expect(
      provider.restartWorker(request, () => {
        throw new Error("delegation-paused");
      }),
    ).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "delegation-paused",
    });
    expect(f.methods).not.toContain("turn/interrupt");
  });

  it("replays an uncertain interrupt receipt without dispatching again", async () => {
    const { f, provider, request } = await runningWorker();
    f.exitOn("turn/interrupt");
    const check = vi.fn();
    for (let attempt = 0; attempt < 2; attempt++)
      await expect(provider.restartWorker(request, check)).resolves.toMatchObject({
        accepted: false,
        controlOutcome: "unknown",
      });
    expect(check).toHaveBeenCalledTimes(1);
    expect(f.methods.filter((method) => method === "turn/interrupt")).toHaveLength(1);
  });
});

describe("a Codex Project Agent's thread", () => {
  async function queuedWorker(
    change: (server: EventEmitter, turnId: string) => void,
    observedBootId?: string,
  ) {
    const f = fixture();
    expect(await f.send()).toMatchObject({ accepted: true });
    expect(await f.sendWithState(await f.live(), { operation: "queue-add" })).toMatchObject({
      accepted: true,
    });
    const worker = f.summary.id;
    const server = f.servers.at(-1)!;
    const turnId = "queued-turn";
    server.complete();
    server.emit("notification", {
      method: "turn/started",
      params: { threadId: nativeId, turn: { id: turnId, status: "inProgress" } },
    });
    const before = await f.live();
    expect(before).toMatchObject({ status: "running", turnId });

    const provider = f.web.codexSessionProvider() as CodexSessionProvider;
    const lead = new OrchestrationService(
      f.root,
      "fixture-boot",
      {
        control: async (request, intent) => {
          expect(intent).toBe("codex-worker-turn");
          expect(request.expectedRevision).toBe(before.revision);
          expect(request.turnId).toBe(turnId);
          expect(request.runtimeBootId).toBe(observedBootId ?? before.runtimeBootId);
          change(server, turnId);
          await f.live();
          return provider.workerTurnSend(request);
        },
        workerReceipt: (receipt, deviceId) => provider.receipt(receipt, deviceId),
        live: observedBootId
          ? async () => ({ ...(await f.live()), runtimeBootId: observedBootId })
          : f.live,
        events: async () => [],
        session: (sessionId) =>
          sessionId === worker ? { agent: "codex", workspaceId: "workspace", title: null } : null,
        managed: async () => true,
        workspaces: () => [{ id: "workspace", name: "Fixture" }],
      },
      (id) => id === "project-agent",
      () => false,
    );
    cleanups.push(() => lead.close());
    await lead.assignWorkers({
      sessionId: "project-agent",
      deviceId: "fixture",
      workspaceId: "workspace",
      workers: [worker],
    });
    return { f, lead, server, turnId, before };
  }

  function workerUsage(server: EventEmitter, turnId: string, totalTokens = 10) {
    server.emit("notification", {
      method: "thread/tokenUsage/updated",
      params: { threadId: nativeId, turnId, tokenUsage: { total: { totalTokens } } },
    });
  }

  describe.each([
    ["steer", "steer", "turn/steer"],
    ["queue", "queue-add", "thread/queue/add"],
  ] as const)("Project Agent %s of a native queued turn", (mode, operation, nativeMethod) => {
    it("refuses a logged-out follow-up before writing and rechecks on a new attempt", async () => {
      const { f, lead } = await queuedWorker(workerUsage);
      let verified = false;
      f.intercept((method, params) => {
        if (method === "account/read") return { account: verified ? { type: "apiKey" } : null };
        if (method === "turn/steer") return { turnId: params.expectedTurnId };
      });
      const request = { worker: "worker-1", mode, text: "New instruction" };
      const sent = () => f.methods.filter((method) => method === nativeMethod).length;
      const before = sent();
      const refused = await lead.call("project-agent", "worker_send", request);
      expect(JSON.parse(refused.text)).toMatchObject({
        accepted: false,
        reason: "account_unavailable",
        operation,
      });
      expect(sent()).toBe(before);
      verified = true;
      const live = await f.live();
      const provider = f.web.codexSessionProvider() as CodexSessionProvider;
      const accepted = await provider.workerTurnSend({
        operation,
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        turnId: live.turnId,
        experimentalEnabled: true,
        text: request.text,
      });
      expect(accepted).toMatchObject({ accepted: true });
      expect(f.methods.filter((method) => method === "account/read")).toHaveLength(2);
      expect(sent()).toBe(before + 1);
    });

    it("accepts same-turn usage and streamed output updates across admission and dispatch", async () => {
      const { f, lead, server, turnId, before } = await queuedWorker(workerUsage);
      server.emit("notification", {
        method: "item/commandExecution/terminalInteraction",
        params: { threadId: nativeId, turnId, itemId: "running-command" },
      });
      expect(await f.live()).toMatchObject({ revision: before.revision, turnId });
      f.beforeNativeDispatch((method, current) => {
        if (method !== nativeMethod) return;
        workerUsage(current, turnId, 20);
        current.emit("notification", {
          method: "item/agentMessage/delta",
          params: { threadId: nativeId, turnId, delta: "Worker output" },
        });
        return f.live().then(() => undefined);
      });
      f.intercept((method, params) => {
        if (method === "model/list") return new Error("model list unavailable");
        if (method === "turn/steer") return { turnId: params.expectedTurnId };
      });
      const priorCalls = f.methods.filter((method) => method === nativeMethod).length;
      const result = await lead.call("project-agent", "worker_send", {
        worker: "worker-1",
        mode,
        text: "New instruction",
      });
      const live = await f.live();
      expect(live).toMatchObject({ turnId, status: "running", streamText: "Worker output" });
      expect(live.revision).toBeGreaterThan(before.revision);
      expect(JSON.parse(result.text), result.text).toMatchObject({ accepted: true, operation });
      expect(f.methods.filter((method) => method === nativeMethod)).toHaveLength(priorCalls + 1);
      if (mode === "steer")
        expect(f.requests.findLast(({ method }) => method === nativeMethod)?.params).toMatchObject({
          threadId: nativeId,
          expectedTurnId: turnId,
        });
    });

    it.each(["turn", "settings", "goal", "identity"] as const)(
      "rejects a change to the worker's %s before native dispatch",
      async (change) => {
        const { f, lead, turnId } = await queuedWorker(workerUsage);
        const record = readManagedRecord(f.root, f.summary.id)!;
        let changed = false;
        f.beforeNativeDispatch((method, server) => {
          if (method !== nativeMethod) return;
          changed = true;
          if (change === "identity") {
            saveManagedRecord(f.root, { ...record, native_id: forkId });
            return;
          } else if (change === "turn") {
            server.complete({ id: turnId });
            server.emit("notification", {
              method: "turn/started",
              params: { threadId: nativeId, turn: { id: "replacement", status: "inProgress" } },
            });
          } else if (change === "settings") {
            for (const settings of [
              { ...(record.native_settings as object), effort: "high" },
              record.native_settings,
            ])
              server.emit("notification", {
                method: "thread/settings/updated",
                params: { threadId: nativeId, threadSettings: settings },
              });
          } else {
            server.activateGoal();
            server.emit("notification", {
              method: "thread/goal/cleared",
              params: { threadId: nativeId },
            });
          }
          return f.live().then(() => undefined);
        });
        const priorCalls = f.methods.filter((method) => method === nativeMethod).length;
        const result = await lead.call("project-agent", "worker_send", {
          worker: "worker-1",
          mode,
          text: "Do not dispatch this instruction",
        });
        expect(changed).toBe(true);
        expect(JSON.parse(result.text), result.text).toMatchObject({
          accepted: false,
          operation,
          controlOutcome: "not-dispatched",
          reason: change === "identity" ? "session-unavailable" : "stale-or-disabled-control",
        });
        expect(f.methods.filter((method) => method === nativeMethod)).toHaveLength(priorCalls);
      },
    );

    it("records an undispatched receipt when the turn changes before the command is claimed", async () => {
      const { f, lead } = await queuedWorker((server, turnId) => {
        server.emit("notification", {
          method: "turn/started",
          params: { threadId: nativeId, turn: { id: "replacement-turn", status: "inProgress" } },
        });
        server.complete({ id: turnId });
      });
      const priorCalls = f.methods.filter((method) => method === nativeMethod).length;
      const result = JSON.parse(
        (
          await lead.call("project-agent", "worker_send", {
            worker: "worker-1",
            mode,
            text: "This instruction was admitted against the previous turn.",
          })
        ).text,
      );
      expect(result).toMatchObject({
        accepted: false,
        operation,
        controlOutcome: "not-dispatched",
        reason: "stale-or-disabled-control",
      });
      expect(
        readControlReceipt(f.root, { requestId: result.requestId, deviceId: "fixture" }),
      ).toMatchObject({ status: "not-dispatched", operation });
      expect(f.methods.filter((method) => method === nativeMethod)).toHaveLength(priorCalls);
    });

    it("records an undispatched receipt when the worker's observed boot has expired", async () => {
      const previousBoot = "previous-boot";
      const { f, lead, before } = await queuedWorker(() => {}, previousBoot);
      expect(before.runtimeBootId).not.toBe(previousBoot);
      const priorCalls = [...f.methods];
      const reply = await lead.call("project-agent", "worker_send", {
        worker: "worker-1",
        mode,
        text: "This instruction was based on the previous runtime boot.",
      });
      const result = JSON.parse(reply.text);
      expect(result, reply.text).toMatchObject({
        accepted: false,
        operation,
        controlOutcome: "not-dispatched",
        reason: "stale-or-disabled-control",
      });
      expect(
        readControlReceipt(f.root, { requestId: result.requestId, deviceId: "fixture" }),
      ).toMatchObject({ status: "not-dispatched", operation });
      expect(f.methods).toEqual(priorCalls);
    });

    it("keeps strict public revision checks for a direct control", async () => {
      const { f, server, turnId, before } = await queuedWorker(() => {});
      workerUsage(server, turnId);
      expect((await f.live()).revision).toBeGreaterThan(before.revision);
      const priorCalls = f.methods.filter((method) => method === nativeMethod).length;
      const direct = f.sendWithState(before, { operation, turnId });
      if (operation === "queue-add") {
        await expect(direct).resolves.toMatchObject({
          accepted: false,
          reason: REMOTE_ERROR_CODES.staleState,
          controlOutcome: "not-dispatched",
        });
      } else {
        await expect(direct).rejects.toThrow("stale-or-disabled-control");
      }
      expect(f.methods.filter((method) => method === nativeMethod)).toHaveLength(priorCalls);
    });
  });

  it.each(["queued", "already started", "assignment removed"] as const)(
    "checks a lost Worker queue acknowledgement when %s",
    async (evidence) => {
      const { f, lead } = await queuedWorker(() => {});
      let submitted: unknown;
      const transcript = path.join(f.root, "queue-proof.jsonl");
      f.readers.verifiedCodexReadTranscript = () =>
        evidence === "already started" ? transcript : null;
      writeFileSync(transcript, f.history);

      let visible = false;
      const unrelated = randomUUID();
      f.intercept((method, params) => {
        if (method === "thread/queue/add") {
          submitted = params.clientUserMessageId;
          return new Error("queue response lost");
        }
        if (method === "thread/queue/list") {
          if (visible && evidence === "assignment removed")
            lead.removeWorker("project-agent", f.summary.id);
          return {
            data: [{ id: "native-queued", clientUserMessageId: visible ? submitted : unrelated }],
            nextCursor: null,
          };
        }
      });
      const result = JSON.parse(
        (
          await lead.call("project-agent", "worker_send", {
            worker: "worker-1",
            text: "Queued Worker follow-up",
          })
        ).text,
      );
      expect(result).toMatchObject({
        accepted: false,
        controlOutcome: "unknown",
        operation: "queue-add",
      });
      expect(submitted).toBe(result.requestId);
      const before = f.methods.filter((method) => method === "thread/queue/add").length;
      const inspect = (requestId: string) =>
        lead.call("project-agent", "worker_read", {
          worker: "worker-1",
          requestId,
        });
      expect(await inspect(unrelated)).toMatchObject({ isError: true });
      expect(JSON.parse((await inspect(result.requestId)).text)).toEqual({
        worker: "worker-1",
        receipt: { requestId: result.requestId, controlOutcome: "unknown" },
      });

      if (evidence !== "already started") visible = true;
      else
        writeFileSync(
          transcript,
          f.history +
            JSON.stringify({
              type: "event_msg",
              payload: {
                type: "item_completed",
                thread_id: nativeId,
                turn_id: "later-turn",
                item: { type: "UserMessage", client_id: result.requestId },
              },
            }) +
            "\n",
        );
      const checked = await inspect(result.requestId);
      if (evidence === "assignment removed") {
        expect(checked).toMatchObject({ isError: true });
        expect(JSON.parse(checked.text)).not.toHaveProperty("receipt");
      } else {
        expect(JSON.parse(checked.text)).toEqual({
          worker: "worker-1",
          receipt: { requestId: result.requestId, controlOutcome: "accepted" },
        });
        expect(
          readControlReceipt(f.root, { requestId: result.requestId, deviceId: "fixture" }),
        ).toMatchObject({ status: "accepted", operation: "queue-add", ack: { reconciled: true } });
      }
      expect(f.methods.filter((method) => method === "thread/queue/add")).toHaveLength(before);
    },
  );

  it.each(["idle retirement", "backend shutdown", "account replacement"] as const)(
    "starts the first assigned Worker task after %s closes its unwritten native thread",
    async (retirement) => {
      const f = fixture(true);
      const auth = path.join(f.home, "auth.json");
      if (retirement === "account replacement") writeFileSync(auth, "original login");
      const emptyThreadId = "11111111-bbbb-4ccc-8ddd-eeeeeeeeeeee";
      const replacementId = "22222222-bbbb-4ccc-8ddd-eeeeeeeeeeee";
      f.setStartThreadId(emptyThreadId);
      const created = await f.web.sessionProviderCreate("codex", {
        requestId: randomUUID(),
        deviceId: "fixture",
        workspaceId: "workspace",
        policyId: "workspace-write-on-request",
        model: "model-a",
      });
      expect(created).toMatchObject({ accepted: true });
      const worker = created.sessionId as string;
      expect(f.methods).not.toContain("turn/start");
      const initialServer = f.servers.at(-1)!;
      let web = f.web;
      if (retirement === "idle retirement") {
        f.leave();
        await vi.waitFor(() => expect(initialServer.closed).toBe(true), { timeout: 3_000 });
      } else if (retirement === "account replacement") {
        writeFileSync(auth, "replacement login");
        await web.request({ operation: "live", sessionId: worker, experimentalEnabled: true });
        expect(initialServer.closed).toBe(true);
        expect(readManagedRecord(f.root, worker)?.snapshot).toMatchObject({
          unwrittenNativeThread: true,
        });
      } else {
        await f.web.closeAsync();
        expect(initialServer.closed).toBe(true);
        web = new WebReadRequests(f.store, f.readers, f.root, () => 0n, {
          HOME: f.root,
          CODEX_HOME: f.home,
          PATH: f.bin,
        });
        cleanups.push(() => web.closeAsync());
      }

      // Codex writes a thread with its first message. The server that allocated this
      // transient ID is gone, and the new server cannot resume it.
      f.intercept((method, params) =>
        method === "thread/resume" && params.threadId === emptyThreadId
          ? new CodexAppServerError({ code: -32600, message: "thread not found" })
          : undefined,
      );
      f.setStartThreadId(replacementId);
      const delivered: string[] = [];
      const lead = new OrchestrationService(
        f.root,
        "fixture-boot",
        {
          control: (request) => web.managedControl(request),
          live: (sessionId) =>
            web.request({ operation: "live", sessionId, experimentalEnabled: true }),
          events: async (sessionId, limit) =>
            (
              (await web.request({ operation: "events", sessionId, limit })) as {
                events: Array<Record<string, unknown>>;
              }
            ).events,
          session: (sessionId) =>
            sessionId === worker ? { agent: "codex", workspaceId: "workspace", title: null } : null,
          managed: async () => true,
          workspaces: () => [{ id: "workspace", name: "Fixture" }],
        },
        (id) => id === "project-agent",
        (_id, _deviceId, report) => {
          delivered.push(report);
          return false;
        },
      );
      cleanups.push(() => lead.close());
      web.observeLanes({
        turnEnded: (...args) => void lead.laneTurnEnded(...args),
        waiting: () => {},
      });
      await lead.assignWorkers({
        sessionId: "project-agent",
        deviceId: "fixture",
        workspaceId: "workspace",
        workers: [worker],
      });
      const result = await lead.call("project-agent", "worker_send", {
        worker: "worker-1",
        text: "Do the first task.",
      });
      expect(JSON.parse(result.text), result.text).toMatchObject({
        accepted: true,
        operation: "send",
      });
      expect(f.requests.filter(({ method }) => method === "thread/resume")).toEqual([]);
      const dispatched = f.requests.filter(({ method }) => method === "turn/start");
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]?.params).toMatchObject({
        threadId: replacementId,
        input: [expect.objectContaining({ type: "text", text: "Do the first task." })],
      });
      expect(readManagedRecord(f.root, worker)).toMatchObject({
        id: worker,
        native_id: replacementId,
      });
      const server = f.servers.at(-1)!;
      server.emit("notification", {
        method: "item/completed",
        params: {
          threadId: replacementId,
          turnId: "new-turn",
          item: { type: "agentMessage", id: "first-reply", text: "First task complete." },
        },
      });
      server.emit("notification", {
        method: "turn/completed",
        params: { threadId: replacementId, turn: { id: "new-turn", status: "completed" } },
      });
      await vi.waitFor(() =>
        expect(delivered).toEqual([expect.stringContaining("First task complete.")]),
      );
    },
  );

  it("merges consecutive Worker reports queued through the backend into one automatic turn", async () => {
    const f = fixture(true);
    const sessionId = f.summary.id;
    expect(await f.send()).toMatchObject({ accepted: true });
    f.servers.at(-1)!.complete();
    await vi.waitFor(async () => expect(await f.live()).toMatchObject({ status: "idle" }));
    await f.web.closeAsync();

    const workerId = "offline-worker";
    saveManagedRecord(f.root, {
      ...readManagedRecord(f.root, sessionId)!,
      id: workerId,
      native_id: null,
      adopted: false,
    });
    writeFileSync(
      path.join(f.root, "preferences.json"),
      JSON.stringify({ session_index_enabled: false, session_content_search_enabled: false }),
    );
    vi.spyOn(McpHub.prototype, "start").mockResolvedValue();
    vi.spyOn(RemoteAgent.prototype, "start").mockResolvedValue();
    const observe = vi.spyOn(WebReadRequests.prototype, "observeLanes");
    const backend = new TypeScriptBackend({
      HOME: f.home,
      CODEX_HOME: f.home,
      PATH: f.bin,
    });
    cleanups.push(() => backend.closeAsync());
    const rpc = async (method: string, params: unknown) => {
      const response = await backend.handleAsync({
        jsonrpc: "2.0",
        id: randomUUID(),
        method,
        params,
      });
      expect(response.error).toBeUndefined();
      return response.result;
    };
    const deviceId = "agentkib-local-owner";
    const lead = (operation: string, fields: Record<string, unknown> = {}) =>
      rpc("session.request", {
        host: { target: "claude-code", request: { operation, sessionId, deviceId, ...fields } },
      });
    const codex = (request: Record<string, unknown>) =>
      rpc("session.request", {
        host: { request: { sessionId, experimentalEnabled: true, ...request } },
      });

    const queued: Array<{ id: string; clientUserMessageId: unknown; input: unknown }> = [];
    f.intercept((method, params) => {
      if (method === "thread/queue/list") return { data: queued, nextCursor: null };
      if (method === "thread/queue/add") {
        const queuedSubmission = {
          id: `report-${queued.length + 1}`,
          clientUserMessageId: params.clientUserMessageId,
          input: params.input,
        };
        queued.push(queuedSubmission);
        return { queuedSubmission };
      }
      if (method === "thread/queue/update") {
        const target = queued.find(({ id }) => id === params.queuedSubmissionId);
        if (!target) throw new Error("unexpected queued report");
        target.input = params.input;
        return { queuedSubmission: target };
      }
    });

    await rpc("backend.initialize", { dataDir: f.root });
    expect(await lead("lead-assign-workers", { workers: [workerId] })).toMatchObject({
      lead: { workers: [{ sessionId: workerId }], autoTurns: 0 },
    });
    const state = (await codex({ operation: "live" })) as Record<string, unknown>;
    expect(
      await codex({
        operation: "send",
        requestId: randomUUID(),
        deviceId,
        runtimeBootId: state.runtimeBootId,
        expectedRevision: state.revision,
        text: "Review the project",
      }),
    ).toMatchObject({ accepted: true });
    expect(await codex({ operation: "live" })).toMatchObject({ status: "running" });

    const observer = observe.mock.lastCall![0]!;
    observer.turnEnded(workerId, "worker-turn-one", "completed", null, undefined, "First reply");
    await vi.waitFor(() => {
      expect(queued).toHaveLength(1);
      expect(
        readControlReceipt(f.root, { requestId: queued[0]!.clientUserMessageId, deviceId }),
      ).toMatchObject({ status: "accepted", operation: "queue-add" });
    });
    const queueMutations = () =>
      f.methods.filter(
        (method) => method === "thread/queue/add" || method === "thread/queue/update",
      );
    observer.turnEnded(workerId, "worker-turn-two", "completed", null, undefined, "Second reply");
    await vi.waitFor(() => expect(queueMutations()).toHaveLength(2));

    expect(queueMutations()).toEqual(["thread/queue/add", "thread/queue/update"]);
    expect(queued).toHaveLength(1);
    expect(queued[0]!.input).toEqual([
      expect.objectContaining({ text: expect.stringMatching(/First reply[\s\S]+Second reply/) }),
    ]);
    await vi.waitFor(async () =>
      expect(await lead("lead-status")).toMatchObject({ lead: { paused: false, autoTurns: 1 } }),
    );
  });

  it.each([
    "idle retirement",
    "explicit release",
    "cold release",
    "cold release with a held runtime lease",
    "cold release with an unknown command",
    "device invalidation before native write",
    "Lead pause before native write",
    "Worker removal before native write",
    "manual quota hold before native write",
    "device invalidation after lease",
    "Lead pause after lease",
    "Worker removal after lease",
    "release racing idle retirement",
    "external writer without follower",
    "connected external writer",
    "external writer during resume",
    "failed lead lookup",
  ] as const)("routes a Worker completion to the Codex Lead after %s", async (scenario) => {
    vi.useFakeTimers();
    const f = fixture(true);
    const sessionId = f.summary.id;
    expect(await f.send()).toMatchObject({ accepted: true });
    f.servers.at(-1)!.complete();
    expect(await f.live()).toMatchObject({ status: "idle" });
    await f.web.closeAsync();

    const workerId = "offline-worker";
    saveManagedRecord(f.root, {
      ...readManagedRecord(f.root, sessionId)!,
      id: workerId,
      native_id: null,
      adopted: false,
    });
    writeFileSync(
      path.join(f.root, "preferences.json"),
      JSON.stringify({ session_index_enabled: false, session_content_search_enabled: false }),
    );
    vi.spyOn(McpHub.prototype, "start").mockResolvedValue();
    vi.spyOn(RemoteAgent.prototype, "start").mockResolvedValue();
    const observe = vi.spyOn(WebReadRequests.prototype, "observeLanes");
    const ended = vi.spyOn(OrchestrationService.prototype, "laneTurnEnded");
    const assign = vi.spyOn(OrchestrationService.prototype, "assignWorkers");
    const backend = new TypeScriptBackend({ HOME: f.home, CODEX_HOME: f.home, PATH: f.bin });
    cleanups.push(() => backend.closeAsync());

    const rpc = async (method: string, params: unknown) => {
      const response = await backend.handleAsync({
        jsonrpc: "2.0",
        id: randomUUID(),
        method,
        params,
      });
      expect(response.error).toBeUndefined();
      return response.result;
    };
    const deviceId = "agentkib-local-owner";
    const lead = (operation: string, fields: Record<string, unknown> = {}) =>
      rpc("session.request", {
        host: { target: "claude-code", request: { operation, sessionId, deviceId, ...fields } },
      });
    const codex = (request: Record<string, unknown>) =>
      rpc("session.request", {
        host: { request: { sessionId, experimentalEnabled: true, ...request } },
      });
    await rpc("backend.initialize", { dataDir: f.root });
    expect(await lead("lead-assign-workers", { workers: [workerId] })).toMatchObject({
      capable: true,
      lead: { workers: [{ sessionId: workerId }] },
    });
    const orchestration = assign.mock.contexts.at(-1) as OrchestrationService;
    const state = (await codex({ operation: "live" })) as Record<string, unknown>;
    expect(
      await codex({
        operation: "send",
        requestId: randomUUID(),
        deviceId,
        runtimeBootId: state.runtimeBootId,
        expectedRevision: state.revision,
        text: "Start the unattended Lead",
      }),
    ).toMatchObject({ accepted: true });
    const oldRunner = f.servers.at(-1)!;
    oldRunner.complete();
    expect(await codex({ operation: "live" })).toMatchObject({ status: "idle" });
    const releaseRequestId = randomUUID();
    const release = () =>
      rpc("session.request", {
        host: {
          target: "codex",
          request: { operation: "release", sessionId, requestId: releaseRequestId, deviceId },
        },
      });
    let racingRelease: Promise<unknown> | undefined;
    const releaseSnapshot = Promise.withResolvers<void>();
    if (scenario === "release racing idle retirement") {
      cleanups.push(releaseSnapshot.resolve);
      const snapshot = ManagedCodexEventBridge.prototype.snapshot;
      const ready = Promise.withResolvers<void>();
      let reads = 0;
      vi.spyOn(ManagedCodexEventBridge.prototype, "snapshot").mockImplementation(async function (
        this: ManagedCodexEventBridge,
        ...args
      ) {
        const live = await snapshot.apply(this, args);
        if (this.session === oldRunner && ++reads === 2) {
          ready.resolve();
          await releaseSnapshot.promise;
        }
        return live;
      });
      racingRelease = release();
      await ready.promise;
    }
    const originalLeadLookup = OrchestrationService.prototype.leadPauseReason;
    const leadLookup = vi.spyOn(OrchestrationService.prototype, "leadPauseReason");
    const recordTrace = vi.spyOn(runtimeActivity, "recordLocalRuntimeTrace");
    if (scenario === "failed lead lookup")
      leadLookup.mockImplementation(function (this: OrchestrationService, id) {
        if (id === sessionId && oldRunner.closed) throw new Error("fixture registry read failed");
        return originalLeadLookup.call(this, id);
      });
    const closed = Promise.withResolvers<void>();
    oldRunner.once("close", closed.resolve);
    if (scenario === "explicit release")
      expect(await release()).toMatchObject({ accepted: true, released: true });
    else await vi.advanceTimersByTimeAsync(61_000);
    await closed.promise;
    expect(oldRunner.closed).toBe(true);
    acquireManagedSessionLease(f.root, sessionId)();
    if (racingRelease) {
      releaseSnapshot.resolve();
      const first = await racingRelease;
      const receipt = await rpc("control.receipt", { requestId: releaseRequestId, deviceId });
      const replay = await release();
      const refusal = {
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "session-retiring",
        requestId: releaseRequestId,
      };
      expect({ first, receipt, replay }).toMatchObject({
        first: refusal,
        receipt: {
          found: true,
          requestId: releaseRequestId,
          operation: "release",
          sessionId,
          status: "not-dispatched",
          ack: refusal,
        },
        replay: refusal,
      });
      expect(replay).toEqual(first);
      expect(readManagedRecord(f.root, sessionId)?.released).toBe(false);
      return;
    }
    if (scenario === "failed lead lookup") {
      expect(leadLookup).toHaveBeenCalledWith(sessionId);
      expect(readManagedRecord(f.root, sessionId)).toMatchObject({
        released: false,
        snapshot: { status: "idle" },
      });
      const traces = recordTrace.mock.calls
        .map(([event]) => parseLocalRuntimeTraceRow({ v: 1, at: 0, ...event }))
        .filter((row) => row?.kind === "request" && row.method === "codex.idle-retirement");
      expect(traces).toEqual([
        {
          v: 1,
          at: 0,
          kind: "request",
          method: "codex.idle-retirement",
          durationMs: expect.any(Number),
          stage: "lead-registration-read",
          outcome: "failed",
          reason: "request_failed",
        },
      ]);
      return;
    }
    const coldResumeCount = () => f.methods.filter((method) => method === "thread/resume").length;
    const previousResumes = coldResumeCount();
    expect(await lead("lead-status")).toMatchObject({
      lead: { workers: [{ sessionId: workerId }] },
    });
    if (scenario === "idle retirement")
      expect(await codex({ operation: "live" })).toMatchObject({
        status: "idle",
        sendEnabled: true,
      });
    if (scenario === "cold release") {
      const nativeLock = path.join(f.home, "thread-writer-locks", nativeId + ".lock");
      mkdirSync(path.dirname(nativeLock), { recursive: true });
      const unlock = acquirePortableFileLease(nativeLock);
      cleanups.push(unlock);
      expect(await release()).toMatchObject({ accepted: true, released: true });
      expect(await release()).toMatchObject({ accepted: true, released: true });
      expect(await rpc("control.receipt", { requestId: releaseRequestId, deviceId })).toMatchObject(
        {
          status: "accepted",
          ack: { released: true },
        },
      );
      expect(coldResumeCount()).toBe(previousResumes);
      expect(readManagedRecord(f.root, sessionId)).toMatchObject({
        released: true,
        snapshot: { status: "released", sendEnabled: false },
      });
    }
    if (scenario === "cold release with a held runtime lease") {
      const unlock = acquireManagedSessionLease(f.root, sessionId);
      try {
        expect(await release()).toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: "session-busy",
        });
      } finally {
        unlock();
      }
      expect(readManagedRecord(f.root, sessionId)?.released).toBe(false);
      expect(coldResumeCount()).toBe(previousResumes);
      return;
    }
    if (scenario === "cold release with an unknown command") {
      const unknown = randomUUID();
      claimManagedCommand(f.root, unknown, sessionId, "unconfirmed", deviceId, {
        operation: "send",
        workspaceId: "workspace",
        executionMode: "codex-managed",
      });
      dispatchManagedCommand(f.root, unknown);
      expect(await release()).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "control-outcome-unconfirmed",
      });
      expect(readManagedRecord(f.root, sessionId)?.released).toBe(false);
      expect(coldResumeCount()).toBe(previousResumes);
      return;
    }
    const afterLease = scenario.endsWith("after lease");
    const beforeWrite = scenario.endsWith("before native write");
    const quotaHold = scenario === "manual quota hold before native write";
    const priorRecord = readManagedRecord(f.root, sessionId);
    const priorStarts = f.start.mock.calls.length;
    const revoke = vi.fn(() => {
      if (quotaHold) vi.spyOn(orchestration, "leadLimited").mockReturnValue("manual-resume");
      else if (scenario.startsWith("device")) orchestration.invalidateDevice(deviceId);
      else if (scenario.startsWith("Lead")) orchestration.pause(sessionId);
      else orchestration.removeWorker(sessionId, workerId);
    });
    if (afterLease) {
      const acquire = acquireManagedSessionLease;
      vi.spyOn(managedSessionLocks, "acquireManagedSessionLease").mockImplementation((root, id) => {
        const unlock = acquire(root, id);
        if (root === f.root && id === sessionId && !revoke.mock.calls.length) revoke();
        return unlock;
      });
    }
    if (beforeWrite)
      f.beforeNativeDispatch((method) => {
        if (method === "turn/start") revoke();
        return undefined;
      });

    const followerWrite = vi.fn(
      async (_method: string, _params: unknown, _revision: number, onDispatch: () => void) => {
        onDispatch();
        return {};
      },
    );
    let dropLock: (() => void) | undefined;
    const holdLock = () => {
      const dir = path.join(f.home, "thread-writer-locks");
      mkdirSync(dir, { recursive: true });
      dropLock = acquirePortableFileLease(path.join(dir, nativeId + ".lock"));
      cleanups.push(dropLock);
    };
    if (scenario === "external writer without follower") holdLock();
    const external =
      scenario === "connected external writer" || scenario === "external writer during resume";
    if (external) {
      vi.spyOn(CodexFollowerConnection, "supported").mockReturnValue(true);
      vi.spyOn(codexFollowerLocks, "acquireCodexFollowerOperationLock").mockReturnValue(() => {});
      const state = new CodexFollowerState(nativeId, "fixture-owner");
      state.notification({
        type: "broadcast",
        sourceClientId: "fixture-owner",
        method: "thread-stream-state-changed",
        version: 11,
        params: {
          conversationId: nativeId,
          hostId: "local",
          change: {
            type: "snapshot",
            revision: 4,
            conversationState: {
              id: nativeId,
              hostId: "local",
              requests: [],
              threadRuntimeStatus: { type: "idle" },
              turns: [],
            },
          },
        },
      });
      const bridge = {
        connected: true,
        selectedState: state,
        connection: { clientId: "fixture-follower", desktopVersion: "26.1121.1" },
        observeLive: async () => state,
        refresh: async () => state,
        mutate: followerWrite,
        close() {
          this.connected = false;
        },
      };
      f.follower.mockResolvedValue(bridge as unknown as CodexFollowerBridge);
      if (scenario === "connected external writer") {
        holdLock();
        expect(await codex({ operation: "live" })).toMatchObject({
          executionMode: "codex-follower",
          sendEnabled: true,
        });
      } else {
        f.intercept((method) => {
          if (method !== "thread/resume" || dropLock) return;
          holdLock();
          return new CodexAppServerError({
            code: -32600,
            message: "fixture thread already has an active writer",
          });
        });
      }
    }

    const terminalReport = () =>
      f.requests.filter(
        ({ method, params }) =>
          method === "turn/start" && JSON.stringify(params).includes("Synthetic terminal reply"),
      );
    const observer = observe.mock.lastCall![0]!;
    const completeWorker = () => {
      observer.turnEnded(
        workerId,
        "worker-terminal",
        "completed",
        null,
        undefined,
        "Synthetic terminal reply",
      );
      return ended.mock.results.at(-1)!.value;
    };
    let settled = Promise.withResolvers<reportDelivery.ReportFailure | undefined>();
    const trace = reportDelivery.traceReportDelivery;
    vi.spyOn(reportDelivery, "traceReportDelivery").mockImplementation((start, failure) => {
      trace(start, failure);
      settled.resolve(failure);
    });
    const reportState = async () => {
      const { lead: overview } = (await lead("lead-status")) as {
        lead: { autoTurns: number; pendingReports: number };
      };
      return {
        autoTurns: overview.autoTurns,
        pendingReports: overview.pendingReports,
        leadReleased: readManagedRecord(f.root, sessionId)?.released,
        nativeReports: terminalReport().length,
      };
    };
    await completeWorker();
    const firstFailure = await settled.promise;
    const pending = orchestration.registry.get(sessionId)?.reportDeliveries?.[0];
    const reportReceipt = () =>
      rpc("control.receipt", { requestId: leadReportAttemptId(pending!.reportId, 0), deviceId });
    if (quotaHold) {
      expect(revoke).toHaveBeenCalledOnce();
      expect(firstFailure).toEqual({
        phase: "availability",
        code: "usage-limit",
        resumeWhen: "user",
      });
      expect(pending?.failure).toEqual(firstFailure);
      expect(await reportReceipt()).toMatchObject({ status: "not-dispatched" });
      expect(orchestration.registry.get(sessionId)).toMatchObject({
        paused: true,
        reason: "usage-limit",
      });
      await vi.advanceTimersByTimeAsync(45_000);
      expect(terminalReport()).toHaveLength(0);
      expect(await reportState()).toMatchObject({ pendingReports: 1, autoTurns: 0 });
      return;
    }
    if (afterLease || beforeWrite) {
      expect(revoke).toHaveBeenCalledOnce();
      expect(firstFailure).toMatchObject({
        phase: "enqueue",
        code: "report-authorization-changed",
      });
      expect(pending?.failure).toMatchObject({ code: "report-authorization-changed" });
      expect(await reportReceipt()).toMatchObject({
        status: "not-dispatched",
        ack: afterLease ? { reason: "access_changed" } : { error: "access_changed" },
      });
      expect(terminalReport()).toHaveLength(0);
      if (afterLease) {
        expect(f.start).toHaveBeenCalledTimes(priorStarts);
        expect(readManagedRecord(f.root, sessionId)).toEqual(priorRecord);
      } else {
        expect(coldResumeCount()).toBe(previousResumes + 1);
        expect(readManagedRecord(f.root, sessionId)?.released).toBe(false);
      }
      return;
    }
    const released = scenario === "explicit release" || scenario === "cold release";
    if (scenario !== "idle retirement") {
      expect(firstFailure).toMatchObject({
        code: released ? "session-unavailable" : "session-open-elsewhere",
      });
      expect(await reportState()).toEqual({
        autoTurns: 0,
        pendingReports: 1,
        leadReleased: released,
        nativeReports: 0,
      });
      expect(followerWrite).not.toHaveBeenCalled();
      const occupiedResumes = scenario === "external writer during resume" ? 1 : 0;
      expect(coldResumeCount()).toBe(previousResumes + occupiedResumes);
      if (released) {
        settled = Promise.withResolvers();
        await vi.advanceTimersByTimeAsync(45_000);
        expect(await settled.promise).toMatchObject({
          phase: "route",
          code: "session-unavailable",
        });
        expect(await reportState()).toMatchObject({ pendingReports: 1, nativeReports: 0 });
        expect(coldResumeCount()).toBe(previousResumes);
        return;
      }
      expect(await reportReceipt()).toMatchObject({
        status: "not-dispatched",
        ack: { reason: "codex-owner-busy" },
      });
      expect(hasOwnerWait(f.root, sessionId)).toBe(false);
      expect(dropLock).toBeDefined();
      dropLock!();
      settled = Promise.withResolvers();
      await vi.advanceTimersByTimeAsync(45_000);
      expect(await settled.promise).toBeUndefined();
    } else {
      expect(firstFailure).toBeUndefined();
    }
    expect(await reportState()).toEqual({
      autoTurns: 1,
      pendingReports: 0,
      leadReleased: false,
      nativeReports: 1,
    });
    expect(coldResumeCount()).toBe(
      previousResumes + (scenario === "external writer during resume" ? 2 : 1),
    );
    if (pending)
      expect(terminalReport()[0]?.params).toMatchObject({
        clientUserMessageId: leadReportAttemptId(pending.reportId, 1),
      });
    expect(
      f.requests.filter(({ method }) => method === "thread/resume").at(-1)?.params,
    ).toMatchObject({ threadId: nativeId });
    await completeWorker();
    expect(followerWrite).not.toHaveBeenCalled();
    expect(terminalReport()).toHaveLength(1);
  });

  function reportControls(f: ReturnType<typeof fixture>) {
    return new MessageLeadReports({
      dataDir: () => f.root,
      live: f.live,
      receipt: leadReportReceiptReader(() => f.root),
      queue: async (sessionId) =>
        (await f.web.managedQueueList({ operation: "queue-list", sessionId, limit: 100 })) as {
          data?: Record<string, unknown>[];
        },
      control: async (value, report) =>
        (await f.web.managedControl(value, false, { report })) as Record<string, unknown>,
    });
  }

  it("queues an idle Codex Lead report after native input on the authorized connection", async () => {
    const f = fixture(true);
    const sessionId = f.summary.id;
    const deviceId = "fixture";
    f.setServerUserAgent("agentkib/0.167.0");
    new LeadRegistry(f.root, "fixture").create({
      sessionId,
      deviceId,
      createdAt: new Date().toISOString(),
      paused: false,
      reason: null,
      scope: defaultLeadScope([f.summary.workspace_id]),
    });
    expect(await f.send()).toMatchObject({ accepted: true });
    f.servers.at(-1)!.complete();
    expect(await f.live()).toMatchObject({ status: "idle" });
    const user = { id: "older", input: [{ type: "text", text: "user message" }] };
    f.intercept((method) =>
      method === "thread/queue/list" ? { data: [user], nextCursor: null } : undefined,
    );
    const id = randomUUID();
    const reports = reportControls(f);
    await expect(reports.send(sessionId, deviceId, "report", () => true, id)).resolves.toBe(false);
    await expect(reports.send(sessionId, deviceId, "report", () => true, id)).resolves.toBe(false);
    expect(readControlReceipt(f.root, { requestId: id, deviceId })).toMatchObject({
      operation: "send",
      status: "not-dispatched",
    });
    const appended = leadReportAttemptId(id, 1);
    expect(readControlReceipt(f.root, { requestId: appended, deviceId })).toMatchObject({
      operation: "queue-add",
      status: "accepted",
    });
    expect(await f.web.managedQueueList({ operation: "queue-list", sessionId })).toMatchObject({
      data: [user, { clientUserMessageId: appended }],
    });
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
  });

  it("refuses a Codex report when hosted work arrives at the native send boundary", async () => {
    const f = fixture(true);
    f.setServerUserAgent("agentkib/0.167.0");
    expect(await f.send()).toMatchObject({ accepted: true });
    f.servers.at(-1)!.complete();
    const live = await f.live();
    expect(live).toMatchObject({ status: "idle", sendEnabled: true });

    const atNativeWrite = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    f.beforeNativeDispatch((method) => {
      if (method !== "turn/start") return;
      atNativeWrite.resolve();
      return resume.promise;
    });
    const sessionId = f.summary.id;
    const requestId = randomUUID();
    const deviceId = "fixture";
    const report = f.web.managedControl(
      {
        operation: "send",
        sessionId,
        requestId,
        deviceId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        text: "Worker report",
      },
      false,
      { report: { beforeDispatch() {} } },
    );
    try {
      await Promise.race([
        atNativeWrite.promise,
        report.then(() => {
          throw new Error("Report completed before reaching the native send boundary");
        }),
      ]);
      await expect(
        f.sendWithState(live, { operation: "queue-add", text: "Waiting personal input" }),
      ).resolves.toMatchObject({ accepted: true });
      expect(await f.web.managedQueueList({ operation: "queue-list", sessionId })).toMatchObject({
        data: [{ text: "Waiting personal input" }],
      });
    } finally {
      resume.resolve();
      await report;
    }
    await expect(report).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      error: REMOTE_ERROR_CODES.sessionBusy,
    });
    expect(readControlReceipt(f.root, { requestId, deviceId })).toMatchObject({
      status: "not-dispatched",
    });
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
  });

  it.each(["queue-add", "queue-update"] as const)(
    "refuses a report %s when authorization expires at the Codex write boundary",
    async (operation) => {
      const f = fixture(true);
      const queue: Record<string, unknown>[] = [];
      f.intercept((method, params) => {
        if (method === "thread/queue/list") return { data: queue, nextCursor: null };
        if (method === "thread/queue/add") {
          const queuedSubmission = { id: "queued-report", ...params };
          queue.push(queuedSubmission);
          return { queuedSubmission };
        }
        if (method === "thread/queue/update")
          return { queuedSubmission: { ...queue[0], ...params } };
      });
      expect(await f.send()).toMatchObject({ accepted: true });
      const reports = reportControls(f);
      if (operation === "queue-update")
        expect(
          await reports.send(f.summary.id, "fixture", "First report", () => true, randomUUID()),
        ).toBe(false);
      let authorized = true;
      f.beforeNativeDispatch((method) => {
        if (method === "thread/queue/" + operation.slice("queue-".length)) authorized = false;
        return undefined;
      });
      const id = randomUUID();
      const mutating = "thread/queue/" + operation.slice("queue-".length);
      const previous = f.methods.filter((method) => method === mutating).length;
      await expect(
        reports.send(f.summary.id, "fixture", "Later report", () => authorized, id),
      ).rejects.toThrow(new LeadReportNotDispatched("report-authorization-changed"));
      expect(f.methods.filter((method) => method === mutating)).toHaveLength(previous);
      expect(
        readControlReceipt(f.root, { requestId: leadReportAttemptId(id, 0), deviceId: "fixture" }),
      ).toMatchObject({
        status: "not-dispatched",
        operation,
        ack: { error: "access_changed" },
      });
    },
  );

  it("checks the released record at the report lease and lets a user reattach separately", async () => {
    const f = fixture(true);
    expect(await f.send()).toMatchObject({ accepted: true });
    f.servers.at(-1)!.complete();
    await f.live();
    await f.web.managedLifecycle({
      operation: "release",
      sessionId: f.summary.id,
      requestId: randomUUID(),
      deviceId: "fixture",
    });
    const id = randomUUID();
    const state = await f.live();
    const report = (f.web.codexSessionProvider() as CodexSessionProvider).control(
      {
        operation: "send",
        sessionId: f.summary.id,
        requestId: id,
        runtimeBootId: state.runtimeBootId,
        expectedRevision: state.revision,
        deviceId: "fixture",
        text: "Refuse the report after release",
        experimentalEnabled: true,
      },
      false,
      { beforeDispatch() {} },
    );
    await expect(report).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "session-released",
    });
    expect(readControlReceipt(f.root, { requestId: id, deviceId: "fixture" })).toMatchObject({
      status: "not-dispatched",
      ack: { reason: "session-released" },
    });
    expect(readManagedRecord(f.root, f.summary.id)?.released).toBe(true);
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
    expect(await f.send()).toMatchObject({ accepted: true });
    expect(readManagedRecord(f.root, f.summary.id)?.released).toBe(false);
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(2);
  });

  it("keeps the same Codex report attempt when revocation coincides with another unknown command", async () => {
    const f = fixture(true);
    expect(await f.send()).toMatchObject({ accepted: true });
    f.servers.at(-1)!.complete();
    expect(await f.live()).toMatchObject({ status: "idle" });
    const reports = reportControls(f);
    const control = vi.spyOn(f.web, "managedControl");
    const reportId = randomUUID();
    const deviceId = "fixture";
    const unknown = randomUUID();
    let boundary = false;
    f.beforeNativeDispatch((method) => {
      if (method === "turn/start") boundary = true;
      return undefined;
    });
    const authorize = () => {
      if (!boundary) return true;
      claimManagedCommand(f.root, unknown, f.summary.id, "unknown command", deviceId, {
        operation: "settings",
        executionMode: "codex-managed",
      });
      dispatchManagedCommand(f.root, unknown);
      return false;
    };
    await expect(
      reports.send(f.summary.id, deviceId, "Do not retry this report", authorize, reportId),
    ).rejects.toThrow("control-outcome-unconfirmed");
    const receipt = (attempt: number) =>
      readControlReceipt(f.root, { requestId: leadReportAttemptId(reportId, attempt), deviceId });
    expect(receipt(0)).toMatchObject({ found: true, status: "unknown", ack: null });
    await expect(
      reports.send(f.summary.id, deviceId, "Do not retry this report", () => true, reportId),
    ).rejects.toThrow("control-outcome-unconfirmed");
    expect(receipt(0)).toMatchObject({ found: true, status: "unknown", ack: null });
    expect(receipt(1)).toMatchObject({ found: false });
    expect(control).toHaveBeenCalledOnce();
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
  });

  it.each(["user", "matching from an earlier boot"] as const)(
    "leaves a %s owner-wait row alone when a Codex report arrives",
    async (owner) => {
      const f = fixture(true);
      const state = await f.live();
      const requestId = randomUUID();
      const deviceId = "desktop-local";
      const reportText = "Continue with this terminal report";
      const writeLock = path.join(f.home, "thread-writer-locks", nativeId + ".lock");
      mkdirSync(path.dirname(writeLock), { recursive: true });
      cleanups.push(acquirePortableFileLease(writeLock));
      const waiting = new CodexOwnerWait({
        dataDir: f.root,
        bootId: owner === "user" ? String(state.runtimeBootId) : "earlier-boot",
        deliver: vi.fn(),
        canDeliver: () => "ready",
        changed: () => {},
        report: () => {},
      });
      cleanups.push(() => waiting.stop());
      expect(
        waiting.accept(
          {
            request: {
              operation: "send",
              sessionId: f.summary.id,
              requestId,
              deviceId,
              runtimeBootId: String(state.runtimeBootId),
              expectedRevision: Number(state.revision),
              text: owner === "user" ? "A user's queued message" : reportText,
              experimentalEnabled: true,
            },
            nativeId,
            workspaceId: f.summary.workspace_id,
            home: f.home,
            lock: writeLock,
            acceptedAt: Date.now(),
            restrictNativePolicy: false,
          },
          "queued command fingerprint",
          { operation: "send" },
        ),
      ).toMatchObject({ status: "waiting-for-owner" });
      waiting.stop();
      const original = waiting.read(f.summary.id);
      const id = randomUUID();
      await expect(
        reportControls(f).send(f.summary.id, deviceId, reportText, () => true, id),
      ).rejects.toThrow(new LeadReportNotDispatched("session-open-elsewhere"));
      expect(waiting.read(f.summary.id)).toEqual(original);
      expect(
        readControlReceipt(f.root, { requestId: leadReportAttemptId(id, 0), deviceId }),
      ).toMatchObject({
        status: "not-dispatched",
        ack: { reason: "codex-waiting-for-owner" },
      });
      expect(f.methods).not.toContain("turn/start");
    },
  );

  it.each(["waiting", "interrupted", "cancelled"] as const)(
    "settles a matching %s legacy Codex owner wait before sending its terminal report",
    async (status) => {
      const f = fixture(true);
      expect(await f.send()).toMatchObject({ accepted: true });
      f.servers.at(-1)!.complete();
      const state = await f.live();
      expect(state).toMatchObject({ status: "idle" });
      const reportId = randomUUID();
      const requestId = leadReportAttemptId(reportId, 0);
      const nextRequestId = leadReportAttemptId(reportId, 1);
      const deviceId = "desktop-local";
      const text = "Continue with the queued terminal report";
      const waiting = new CodexOwnerWait({
        dataDir: f.root,
        bootId: "earlier-boot",
        deliver: vi.fn(),
        canDeliver: () => "ready",
        changed: () => {},
        report: () => {},
      });
      cleanups.push(() => waiting.stop());
      expect(
        waiting.accept(
          {
            request: {
              operation: "send",
              sessionId: f.summary.id,
              requestId,
              deviceId,
              runtimeBootId: String(state.runtimeBootId),
              expectedRevision: Number(state.revision),
              text,
              experimentalEnabled: true,
            },
            nativeId,
            workspaceId: f.summary.workspace_id,
            home: f.home,
            lock: path.join(f.home, "thread-writer-locks", nativeId + ".lock"),
            acceptedAt: Date.now(),
            restrictNativePolicy: false,
          },
          "queued report fingerprint",
          { operation: "send" },
        ),
      ).toMatchObject({ status: "waiting-for-owner" });
      waiting.stop();
      const read = (id: string) => readControlReceipt(f.root, { requestId: id, deviceId });
      expect(read(requestId)).toMatchObject({ ack: { status: "waiting-for-owner" } });
      if (status === "cancelled") expect(waiting.cancel(waiting.read(f.summary.id)!)).toBe(true);
      if (status === "interrupted") {
        const database = openManagedLedger(f.root)!;
        try {
          expect(
            database
              .prepare("UPDATE codex_owner_wait SET delivering=1 WHERE request_id=?")
              .run(requestId).changes,
          ).toBe(1);
        } finally {
          database.close();
        }
      }

      const control = vi.spyOn(f.web, "managedControl");
      const send = () => reportControls(f).send(f.summary.id, deviceId, text, () => true, reportId);
      const nativeStarts = () => f.requests.filter(({ method }) => method === "turn/start");
      const previousStarts = nativeStarts().length;
      let originalAtWrite: unknown;
      f.beforeNativeDispatch((method) => {
        if (method === "turn/start") originalAtWrite = read(requestId);
        return undefined;
      });
      if (status === "interrupted") {
        await expect(send()).rejects.toThrow("control-outcome-unconfirmed");
        expect(read(requestId)).toMatchObject({ found: true, requestId, status: "unknown" });
        await expect(send()).rejects.toThrow("control-outcome-unconfirmed");
        expect(read(nextRequestId)).toMatchObject({ found: false });
        expect(nativeStarts()).toHaveLength(previousStarts);
      } else {
        await send();
        expect(originalAtWrite).toMatchObject({ ack: { status: "cancelled", completed: true } });
        expect(read(nextRequestId)).toMatchObject({ found: true, status: "accepted" });
        expect(nativeStarts()).toHaveLength(previousStarts + 1);
        expect(nativeStarts().at(-1)?.params).toMatchObject({ clientUserMessageId: nextRequestId });
        await send();
        expect(nativeStarts()).toHaveLength(previousStarts + 1);
      }
      expect(f.methods).not.toContain("thread/queue/delete");
      expect(waiting.read(f.summary.id)).toBeUndefined();
      const withdrawalId = leadReportWithdrawalId(requestId);
      const withdraw = expect.objectContaining({
        operation: "queue-delete",
        requestId: withdrawalId,
        ownerWaitOnly: true,
        queuedSubmissionId: requestId,
      });
      const deliver = expect.objectContaining({ operation: "send", requestId: nextRequestId });
      expect(control.mock.calls.map(([value]) => value)).toEqual(
        {
          waiting: [withdraw, deliver],
          interrupted: [withdraw],
          cancelled: [deliver],
        }[status],
      );
      if (status === "waiting") {
        const receipt = read(withdrawalId);
        expect(receipt).toMatchObject({
          found: true,
          operation: "queue-delete",
          status: "accepted",
        });
        const first = await control.mock.results[0]!.value;
        await expect(f.web.managedControl(...control.mock.calls[0]!)).resolves.toEqual(first);
        expect(read(withdrawalId)).toEqual(receipt);
        expect(waiting.read(f.summary.id)).toBeUndefined();
        expect(nativeStarts()).toHaveLength(previousStarts + 1);
      }
    },
  );

  it("coalesces cold reads for the same catalog and waits for a reader across directories", async () => {
    const catalog = new CodexCatalogCache<string>(3);
    const load = Array.from({ length: 5 }, () => Promise.withResolvers<string>());
    const fetch = load.map(({ promise }) => vi.fn(() => promise));
    const reads = fetch.map((read, index) => catalog.read(String(index), read));
    const repeated = vi.fn(() => Promise.resolve("should not be read"));
    expect(catalog.read("3", repeated)).toBe(reads[3]);
    await vi.waitFor(() =>
      expect(fetch.map((read) => read.mock.calls.length)).toEqual([1, 1, 1, 0, 0]),
    );
    load[0]!.resolve("first");
    await vi.waitFor(() => expect(fetch[3]).toHaveBeenCalledOnce());
    load[1]!.resolve("second");
    await vi.waitFor(() => expect(fetch[4]).toHaveBeenCalledOnce());
    load[2]!.resolve("third");
    load[3]!.resolve("fourth");
    load[4]!.resolve("fifth");
    await expect(Promise.all(reads)).resolves.toEqual([
      "first",
      "second",
      "third",
      "fourth",
      "fifth",
    ]);
    expect(repeated).not.toHaveBeenCalled();
  });

  async function workerSettingsFixture(f: ReturnType<typeof fixture>) {
    const provider = f.web.codexSessionProvider() as CodexSessionProvider;
    const leadId = "project-agent";
    const deviceId = "fixture";
    const lead = new OrchestrationService(
      f.root,
      "fixture-boot",
      {
        control: (value) => f.web.managedControl(value),
        live: (id) => provider.workerLive(id, true),
        sessionSettings: async (value) =>
          value.operation === "settings-state"
            ? (
                await provider.request(
                  { operation: "settings-state", sessionId: f.summary.id },
                  "worker",
                )
              ).result
            : f.web.managedControl(value),
        sessionSettingsSummary: (id, source) =>
          f.web.workerSettingsObservation(id, undefined, source),
        events: async () => [],
        session: (id) =>
          id === f.summary.id
            ? { agent: "codex", workspaceId: f.summary.workspace_id, title: null }
            : null,
        managed: async () => true,
        workspaces: () => [{ id: f.summary.workspace_id, name: "Fixture" }],
      },
      (id) => id === leadId,
    );
    cleanups.push(() => lead.close());
    await lead.assignWorkers({
      sessionId: leadId,
      deviceId,
      workspaceId: f.summary.workspace_id,
      workers: [f.summary.id],
    });
    const call = async (tool: string, fields: Record<string, unknown> = {}) => {
      const input = tool === "worker_list" ? {} : { worker: "worker-1", ...fields };
      return JSON.parse((await lead.call(leadId, tool, input)).text);
    };
    return { call, deviceId, lead, leadId };
  }

  it("shares Worker and conversation model settings with the native Codex provider", async () => {
    const f = fixture();
    const fast = { id: "priority", name: "Fast" };
    const ultrafast = { id: "ultrafast", name: "Ultrafast" };
    f.setModels([
      {
        model: "model-a",
        displayName: "Model A",
        isDefault: true,
        supportedReasoningEfforts: [{ reasoningEffort: "low" }],
        serviceTiers: [fast],
      },
      {
        model: "model-b",
        displayName: "Model B",
        supportedReasoningEfforts: [{ reasoningEffort: "high" }],
        serviceTiers: [fast, ultrafast],
      },
    ]);
    expect(await f.send()).toMatchObject({ accepted: true });
    const { call, deviceId } = await workerSettingsFixture(f);
    const update = { modelId: "model-b", reasoningEffort: "high", serviceTierId: "ultrafast" };
    expect(await call("worker_settings", update)).toMatchObject({
      accepted: false,
      reason: "worker-running",
    });
    f.servers.at(-1)!.complete();
    expect(await f.live()).toMatchObject({ status: "idle" });
    expect(await call("worker_settings")).toMatchObject({
      settings: { model: { id: "model-a", label: "Model A" }, editable: true },
      options: {
        models: [
          { id: "model-a", efforts: ["low"], serviceTiers: [{ id: fast.id, label: fast.name }] },
          {
            id: "model-b",
            efforts: ["high"],
            serviceTiers: [
              { id: fast.id, label: fast.name },
              { id: ultrafast.id, label: ultrafast.name },
            ],
          },
        ],
      },
    });
    const saved = await call("worker_settings", update);
    expect(saved).toMatchObject({ accepted: true, requestId: expect.any(String) });
    expect(readControlReceipt(f.root, { requestId: saved.requestId, deviceId })).toMatchObject({
      status: "accepted",
      sessionId: f.summary.id,
      operation: "settings",
    });
    expect(
      await f.web.sessionProviderSettingsState({
        operation: "settings-state",
        sessionId: f.summary.id,
      }),
    ).toMatchObject({
      settings: { selected: { model: "model-b", effort: "high", serviceTier: ultrafast.id } },
    });

    const live = await f.live();
    expect(
      await f.web.managedControl({
        operation: "settings",
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        model: "model-a",
        effort: "low",
        serviceTier: fast.id,
      }),
    ).toMatchObject({ accepted: true });
    expect(await call("worker_read")).toMatchObject({
      settings: {
        model: { id: "model-a", label: "Model A" },
        reasoningEffort: "low",
        speed: { id: fast.id, label: fast.name },
      },
    });
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
  });

  it.each(["worker_settings", "worker_list", "worker_read"])(
    "reads cold adopted Worker settings from %s and saves them for the next turn",
    async (firstTool) => {
      const f = fixture(true);
      writeFileSync(
        f.compressedTranscript,
        zstdCompressSync(
          f.history +
            JSON.stringify({
              type: "turn_context",
              payload: {
                cwd: f.workspace,
                approval_policy: "never",
                sandbox_policy: { type: "danger-full-access" },
              },
            }) +
            "\n",
        ),
      );
      f.setPolicyReply({
        approvalPolicy: "never",
        approvalsReviewer: "user",
        sandbox: { type: "dangerFullAccess" },
      });
      f.setModels([
        {
          model: "model-a",
          displayName: "Model A",
          isDefault: true,
          supportedReasoningEfforts: [{ reasoningEffort: "low" }],
        },
        {
          model: "model-b",
          displayName: "Model B",
          supportedReasoningEfforts: [{ reasoningEffort: "high" }],
          serviceTiers: [{ id: "priority", name: "Fast" }],
        },
      ]);
      expect(await f.send()).toMatchObject({ accepted: true });
      const server = f.servers.at(-1)!;
      server.complete();
      f.leave();
      await vi.waitFor(() => expect(server.closed).toBe(true), { timeout: 3_000 });
      expect(readManagedRecord(f.root, f.summary.id)).toMatchObject({
        adopted: true,
        released: true,
      });

      const { call, deviceId, lead, leadId } = await workerSettingsFixture(f);
      await lead.overview(leadId);
      expect(f.servers).toHaveLength(1);
      const starts = () => f.requests.filter(({ method }) => method === "turn/start");
      const resumes = f.methods.filter((method) => method === "thread/resume").length;
      const catalogReads = f.methods.filter((method) => method === "model/list").length;
      const result = await call(firstTool);
      expect(firstTool === "worker_list" ? result.workers?.[0] : result).toMatchObject({
        settings: {
          editable: true,
          model: { id: "model-a", label: "Model A" },
        },
      });
      expect(await call("worker_settings")).toMatchObject({
        writable: { modelId: true, reasoningEffort: true, serviceTierId: true },
        options: {
          models: expect.arrayContaining([
            expect.objectContaining({ id: "model-b", efforts: ["high"] }),
          ]),
        },
      });
      expect(f.methods.filter((method) => method === "model/list")).toHaveLength(catalogReads + 1);

      const update = { modelId: "model-b", reasoningEffort: "high", serviceTierId: "priority" };
      const saved = await call("worker_settings", update);
      expect(saved).toMatchObject({ accepted: true });
      expect(readControlReceipt(f.root, { requestId: saved.requestId, deviceId })).toMatchObject({
        operation: "settings",
        status: "accepted",
      });
      expect(await call("worker_read")).toMatchObject({
        settings: {
          model: { id: "model-b", label: "Model B" },
          reasoningEffort: "high",
          speed: { id: "priority", label: "Fast" },
        },
      });
      expect(f.methods.filter((method) => method === "thread/resume")).toHaveLength(resumes);
      expect(starts()).toHaveLength(1);

      expect(await call("worker_send", { text: "Use the staged settings" })).toMatchObject({
        accepted: true,
      });
      expect(starts()).toHaveLength(2);
      expect(starts().at(-1)?.params).toMatchObject({
        threadId: nativeId,
        model: "model-b",
        effort: "high",
        serviceTier: "priority",
      });
      expect(await call("worker_settings", update)).toMatchObject({
        accepted: false,
        reason: "worker-running",
      });
    },
  );

  it("starts with its worker tools, and again without them once it no longer leads", async () => {
    const f = fixture();
    const lead = projectAgentFixture(f.summary.id, f.summary.workspace_id);
    cleanups.push(lead.close);
    const endpoint = await lead.service.leadEndpoint(f.summary.id);
    if (!endpoint) throw new Error("Missing Project Agent endpoint");
    const { url } = endpoint;
    let enabled = true;
    f.web.leadEndpoints(async (id) => (enabled && id === f.summary.id ? endpoint : null));
    const attached = () =>
      f.requests.filter(({ method }) => ["thread/start", "thread/resume"].includes(method));
    const config = () =>
      (attached().at(-1)?.params as { config?: Record<string, unknown> } | undefined)?.config;
    expect(await f.send()).toMatchObject({ accepted: true });
    expect(config()).toMatchObject({ "mcp_servers.agentkib_workers.url": url });
    expect(f.web.codexLeadCapable(f.summary.id)).toBe(true);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const request = (body: Record<string, unknown>) =>
      fetch(String(config()?.["mcp_servers.agentkib_workers.url"]), {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", ...body }),
      });
    const initialize = await request({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "offline-codex", version: "1" },
      },
    });
    expect(initialize.ok).toBe(true);
    headers["mcp-session-id"] = String(initialize.headers.get("mcp-session-id"));
    await initialize.json();
    await request({ method: "notifications/initialized" });
    const listed = await request({ id: 2, method: "tools/list" });
    const { result } = await listed.json();
    expect(result.tools.map(({ name }: { name: string }) => name)).toEqual([
      "worker_review",
      "worker_list",
      "worker_send",
      "worker_read",
      "worker_settings",
      "worker_stop",
      "worker_restart",
      "worker_notice",
      "worker_usertodo",
    ]);
    // Released while its turn runs: the thread starts again once the turn ends.
    enabled = false;
    await f.web.restartManagedRunner(f.summary.id);
    const server = f.servers.at(-1)!;
    expect(server.closed).toBe(false);
    const before = attached().length;
    server.complete();
    await vi.waitFor(() => expect(server.closed).toBe(true), { timeout: 5_000 });
    expect(await f.send()).toMatchObject({ accepted: true });
    expect(attached()).toHaveLength(before + 1);
    expect(config()).not.toHaveProperty("mcp_servers.agentkib_workers.url");
    // Kept as AgentKib's, not released to the Codex app.
    expect(f.web.isManagedSession(f.summary.id)).toBe(true);
  });
});

describe("Codex manual compaction", () => {
  async function compact(f: ReturnType<typeof fixture>) {
    const state = await f.live();
    return f.web.managedControl({
      operation: "compact",
      sessionId: f.summary.id,
      requestId: randomUUID(),
      deviceId: "fixture",
      runtimeBootId: state.runtimeBootId,
      expectedRevision: state.revision,
      experimentalEnabled: true,
    });
  }
  const capabilities = (f: ReturnType<typeof fixture>) =>
    f.web.managedQuery({
      operation: "capabilities",
      sessionId: f.summary.id,
      experimentalEnabled: true,
    }) as Promise<{ features: Record<string, { available: boolean; reason?: string }> }>;

  it.each(["send", "compact"])(
    "blocks account launch from resident %s dispatch through the first turn and releases on completion",
    async (operation) => {
      const f = fixture();
      const provider = f.web.codexSessionProvider() as CodexSessionProvider;
      expect(await f.send()).toMatchObject({ accepted: true });
      const server = f.servers.at(-1)!;
      server.complete();
      expect(await f.live()).toMatchObject({ status: "idle" });
      expect(accountBlocking(provider)).toBeUndefined();
      const dispatched = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<unknown>();
      const turn = { id: "second-turn", status: "inProgress" };
      const method = operation === "compact" ? "thread/compact/start" : "turn/start";
      f.intercept((request, _, owner) => {
        if (request !== method) return;
        expect(owner).toBe(server);
        dispatched.resolve();
        return reply.promise;
      });
      const send = operation === "compact" ? compact(f) : f.send();
      await dispatched.promise;
      const busy = { reason: "running-turn", count: 1 };
      expect.soft(accountBlocking(provider)).toEqual(busy);
      expect([...provider.runningSessionIds()]).toEqual([]);
      const launch = vi.fn(async () => undefined);
      await expect
        .soft(withAccountLaunch(provider, () => true, launch))
        .rejects.toThrow("running-turn");
      expect.soft(launch).not.toHaveBeenCalled();
      if (operation === "compact") {
        // The RPC replies before the native turn begins. Observe the first bridge
        // drain inside that interval without depending on the duration of the gap.
        const drained = Promise.withResolvers<void>();
        const { flush } = ManagedCodexEventBridge.prototype;
        const spy = vi
          .spyOn(ManagedCodexEventBridge.prototype, "flush")
          .mockImplementationOnce(async function (this: ManagedCodexEventBridge) {
            await flush.call(this);
            drained.resolve();
          });
        reply.resolve({});
        await drained.promise;
        spy.mockRestore();
        expect.soft(accountBlocking(provider)).toEqual(busy);
        server.emit("notification", {
          method: "turn/started",
          params: { threadId: nativeId, turn },
        });
      } else reply.resolve({ turn });
      expect(await send).toMatchObject({ accepted: true });
      expect(accountBlocking(provider)).toEqual(busy);
      expect([...provider.runningSessionIds()]).toEqual([f.summary.id]);
      server.complete({ id: turn.id });
      expect(await f.live()).toMatchObject({ status: "idle" });
      expect(accountBlocking(provider)).toBeUndefined();
    },
  );

  it.each([true, false])(
    "distinguishes explicit refusal (%s) from uncertain dispatch at login",
    async (refused) => {
      const f = fixture();
      const provider = f.web.codexSessionProvider() as CodexSessionProvider;
      f.setTurnFailure(
        refused ? new CodexAppServerError({ code: -32602 }) : new CodexAppServerTimeout(),
      );
      expect(await f.send()).toMatchObject({
        controlOutcome: refused ? "not-dispatched" : "unknown",
      });
      expect(accountBlocking(provider)).toEqual(
        refused ? undefined : { reason: "running-turn", count: 1 },
      );
      expect([...provider.runningSessionIds()]).toEqual([]);
    },
  );

  it("blocks login while an unresolved steer still belongs to the connected turn", async () => {
    const f = fixture(true);
    const provider = f.web.codexSessionProvider();
    expect(await f.send()).toMatchObject({ accepted: true });
    const server = f.servers.at(-1)!;
    f.intercept((method) => (method === "turn/steer" ? new CodexAppServerTimeout() : undefined));
    expect(await f.send({ operation: "steer", turnId: "new-turn", text: "More" })).toMatchObject({
      controlOutcome: "unknown",
    });
    const emitText = (delta: string) =>
      server.emit("notification", {
        method: "item/agentMessage/delta",
        params: { threadId: nativeId, turnId: "new-turn", delta },
      });
    emitText("Before");
    expect(await f.live()).toMatchObject({
      status: "outcome-unknown",
      turnId: "new-turn",
      streamText: "Before",
    });
    const launch = vi.fn(async () => undefined);
    await expect
      .soft(withAccountLaunch(provider, () => true, launch))
      .rejects.toThrow("running-turn");
    expect.soft(launch).not.toHaveBeenCalled();
    expect([...provider.runningSessionIds!()]).toEqual([]);
    emitText("After");
    expect(await f.live()).toMatchObject({ turnId: "new-turn", streamText: "BeforeAfter" });
    server.complete({ id: "new-turn" });
    expect(await f.live()).toMatchObject({ status: "idle", turnId: null });
    expect(accountBlocking(provider)).toBeUndefined();
  });

  it("starts Codex's compaction and returns once its turn runs", async () => {
    const f = fixture();
    // Like send, it starts the runner for a session that has none.
    expect((await capabilities(f)).features.compact).toEqual({ available: true });
    expect(await compact(f)).toMatchObject({ accepted: true, completed: false });
    expect(f.requests.find(({ method }) => method === "thread/compact/start")?.params).toEqual({
      threadId: nativeId,
    });
    // Nothing can be sent between the reply and the compaction's turn.
    expect(await f.live()).toMatchObject({
      status: "running",
      turnId: "compact-turn",
      sendEnabled: false,
    });
    expect((await capabilities(f)).features.compact).toMatchObject({ available: false });
    f.servers.at(-1)!.emit("notification", {
      method: "turn/completed",
      params: { threadId: nativeId, turn: { id: "compact-turn", status: "completed" } },
    });
    await vi.waitFor(async () =>
      expect((await capabilities(f)).features.compact).toEqual({ available: true }),
    );
    expect(readUnknownManagedCommands(f.root, f.summary.id)).toEqual([]);
  });

  it("is not started while a turn runs", async () => {
    const f = fixture();
    expect(await f.send()).toMatchObject({ accepted: true });
    expect(await compact(f)).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
    });
    expect(f.methods).not.toContain("thread/compact/start");
  });
});

describe("Codex control routing", () => {
  // The browser and the desktop window reach these through web.request; the IPC path uses
  // codex.managed. Both must hand them to their owner, as they do send.
  it.each([
    ["web.request", "compact", "managedControl"],
    ["web.request", "terminals-clean", "managedControl"],
    ["web.request", "delete", "managedDelete"],
    ["codex.managed", "compact", "managedControl"],
    ["codex.managed", "terminals-clean", "managedControl"],
    ["codex.managed", "delete", "managedDelete"],
  ] as const)("routes %s %s to %s", async (method, operation, owner) => {
    const f = fixture();
    await f.web.closeAsync();
    writeFileSync(
      path.join(f.root, "preferences.json"),
      JSON.stringify({ session_index_enabled: false, session_content_search_enabled: false }),
    );
    vi.spyOn(McpHub.prototype, "start").mockResolvedValue();
    vi.spyOn(RemoteAgent.prototype, "start").mockResolvedValue();
    const control = vi
      .spyOn(WebReadRequests.prototype, owner)
      .mockResolvedValue({ accepted: true, operation } as never);
    const backend = new TypeScriptBackend({
      HOME: f.home,
      CODEX_HOME: f.home,
      PATH: path.join(f.root, "bin"),
    });
    cleanups.push(() => backend.closeAsync());
    const rpc = (name: string, params: unknown) =>
      backend.handleAsync({ jsonrpc: "2.0", id: randomUUID(), method: name, params });
    expect((await rpc("backend.initialize", { dataDir: f.root })).error).toBeUndefined();
    const params = {
      operation,
      sessionId: f.summary.id,
      requestId: randomUUID(),
      deviceId: "fixture",
      runtimeBootId: "boot",
      expectedRevision: 0,
      experimentalEnabled: true,
    };
    const response = await rpc(method, params);
    expect(response.error).toBeUndefined();
    expect(response.result).toEqual({ accepted: true, operation });
    expect(control).toHaveBeenCalledExactlyOnceWith(params);
  });
});

describe("Codex start probes", () => {
  it.each(["collaborationMode/list", "thread/queue/list"])(
    "fail the start, without a turn, when the CLI exits answering %s",
    async (method) => {
      const f = fixture();
      f.exitOn(method);
      expect(await f.send()).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
      expect(f.methods).toContain(method);
      expect(f.methods).not.toContain("turn/start");
      expect(readUnknownManagedCommands(f.root, f.summary.id)).toEqual([]);
      expect(commandOperations(f.root, f.summary.id)).toEqual(["send"]);
    },
  );
});

describe("Codex queued messages", () => {
  it.each([
    ["start reply", "signed-in"],
    ["start history", "signed-in"],
    ["recovery history", "signed-in"],
    ["start reply", "external"],
  ] as const)(
    "settles an edited hosted Worker dispatch card from %s (%s)",
    async (evidence, accountMode) => {
      const f = fixture();
      f.setServerUserAgent("agentkib/0.167.0");
      const provider = f.web.codexSessionProvider() as CodexSessionProvider;
      const workerId = f.summary.id;
      const leadId = "project-agent";
      const lead = new OrchestrationService(
        f.root,
        "fixture-boot",
        {
          control: (request) => provider.workerTurnSend(request),
          live: f.live,
          events: async () => [],
          session: (id) =>
            id === workerId ? { agent: "codex", workspaceId: "workspace", title: null } : null,
          managed: async () => true,
          workspaces: () => [{ id: "workspace", name: "Fixture" }],
        },
        (id) => id === leadId,
      );
      cleanups.push(() => lead.close());
      const taskStarted = vi.fn(lead.workerTaskStarted.bind(lead));
      f.web.observeLanes({ taskStarted, turnEnded: () => {}, waiting: () => {} });
      await lead.assignWorkers({
        sessionId: leadId,
        deviceId: "fixture",
        workspaceId: "workspace",
        workers: [workerId],
      });
      expect(await f.send()).toMatchObject({ accepted: true });
      const queued = JSON.parse(
        (
          await lead.call(leadId, "worker_send", {
            worker: "worker-1",
            mode: "queue",
            text: "First draft",
          })
        ).text,
      );
      expect(queued).toMatchObject({ accepted: true, operation: "queue-add" });
      const card = () =>
        withManagedLedgerReader(f.root, (database) =>
          database
            .prepare("SELECT status FROM worker_dispatches WHERE request_id=?")
            .get(queued.requestId),
        );
      expect(card()).toEqual({ status: "queued" });
      const queue = () => provider.queue({ operation: "queue-list", sessionId: workerId });
      const [item] = (await queue()).data;
      const editRequest = randomUUID();
      expect(
        await f.send({
          operation: "queue-update",
          requestId: editRequest,
          queuedSubmissionId: item!.id,
          text: "Edited draft",
        }),
      ).toMatchObject({ accepted: true });
      // Codex's structured edit keeps the original origin. Exercise a saved edit whose
      // receipt is the display origin, so settling by request ID cannot find the card.
      const store = new ClaudeHostStateStore(f.root, String((await f.live()).runtimeBootId));
      const [stateKey] = store.keysWithPrefix(`serial-session-queue:${workerId}:`);
      store.update(stateKey!, (state) => {
        const work = state.work.find(({ id }) => id === item!.id)!;
        expect(work.originRequestId).toBe(queued.requestId);
        work.originRequestId = editRequest;
      });
      const writer = f.servers.at(-1)!;
      writer.complete();
      expect(await f.live()).toMatchObject({ status: "idle" });
      const [row] = await provider.ownerWaitScheduleList();
      expect(row?.next).toMatchObject({ itemId: item!.id, originRequestId: editRequest });
      const { itemId, requestId, deviceId } = row!.next!;
      const request = {
        agent: "codex",
        hostQueue: true,
        sessionId: workerId,
        runtimeBootId: row!.runtimeBootId,
        expectedRevision: row!.revision,
        itemId,
        requestId,
        deviceId,
      };
      const permit = await provider.ownerWaitSchedule({
        ...request,
        operation: "schedule-prepare",
      });
      expect(permit).toMatchObject({ accepted: true });
      const turn = {
        id: "hosted-worker-turn",
        status: "inProgress",
        itemsView: "full",
        items: [{ type: "userMessage", id: "native-worker-input", clientId: requestId }],
      };
      if (evidence === "start history") f.setReadTurns([turn]);
      f.intercept((method) => {
        if (accountMode === "external" && method === "account/read")
          return { account: null, requiresOpenaiAuth: false };
        if (evidence === "recovery history" && method === "thread/queue/add")
          return new Error("lost native add reply");
        if (method !== "thread/queue/start") return;
        if (evidence === "start history")
          return new CodexAppServerError({
            code: -32600,
            message: "queued submission not found: queued",
          });
        return { turn };
      });
      const dispatched = await provider.ownerWaitSchedule({
        ...request,
        operation: "schedule-dispatch",
        permitId: permit.permitId,
      });
      const recover = evidence === "recovery history";
      expect(dispatched).toMatchObject({ controlOutcome: recover ? "unknown" : "accepted" });
      if (accountMode === "external")
        expect(f.methods.filter((method) => method === "thread/queue/start")).toHaveLength(1);
      if (recover) {
        expect(card()).toEqual({ status: "queued" });
        expect(taskStarted).not.toHaveBeenCalled();
        await writer.close();
        f.setReadTurns([turn]);
        await provider.ownerWaitScheduleList();
      }
      expect
        .soft(taskStarted)
        .toHaveBeenCalledExactlyOnceWith(
          workerId,
          editRequest,
          turn.id,
          undefined,
          undefined,
          itemId,
        );
      expect(card()).toEqual({ status: "sent" });
      expect((await queue()).data).toEqual([]);
      expect(f.requests.filter(({ method }) => method === "thread/queue/add")).toMatchObject([
        {
          params: {
            clientUserMessageId: requestId,
            input: [{ type: "text", text: "Edited draft" }],
          },
        },
      ]);
      expect(f.methods.filter((method) => method === "thread/queue/start")).toHaveLength(
        recover ? 0 : 1,
      );
    },
  );

  it("does not advertise the stop behavior for a native-only queue", async () => {
    const f = fixture();
    const sessionId = f.summary.id;
    expect(await f.send()).toMatchObject({ accepted: true });
    expect(await f.send({ operation: "queue-add", text: "Native input" })).toMatchObject({
      accepted: true,
    });
    expect(f.methods).toContain("thread/queue/add");
    expect(
      await f.web.managedQuery({ operation: "capabilities", sessionId, experimentalEnabled: true }),
    ).not.toHaveProperty(["features", "stop-pauses-queue"]);
  });

  it.each(["person", "automation", "stale"] as const)(
    "pauses a managed host queue only at native dispatch of a person's stop (%s)",
    async (scenario) => {
      const f = fixture();
      f.setServerUserAgent("agentkib/0.167.0");
      const sessionId = f.summary.id;
      expect(await f.send()).toMatchObject({ accepted: true });
      expect(await f.send({ operation: "queue-add", text: "Queued input" })).toMatchObject({
        accepted: true,
      });
      const capabilities = () =>
        f.web.managedQuery({ operation: "capabilities", sessionId, experimentalEnabled: true });
      const queue = () => f.web.managedQueueList({ operation: "queue-list", sessionId });
      expect(await capabilities()).toMatchObject({
        features: {
          "stop-pauses-queue": { available: true },
          "queue-resume": { available: false },
        },
      });
      const live = await f.live();
      const stop = {
        operation: "stop",
        sessionId,
        requestId: randomUUID(),
        deviceId: "fixture",
        turnId: live.turnId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: scenario === "stale" ? Number(live.revision) + 1 : live.revision,
        experimentalEnabled: true,
      };
      const host = new ClaudeHostStateStore(f.root, String(live.runtimeBootId));
      const [queueKey] = host.keysWithPrefix(`serial-session-queue:${sessionId}:`);
      expect(queueKey).toBeDefined();
      let atInterrupt: unknown;
      f.intercept((method) => {
        if (method !== "turn/interrupt") return;
        atInterrupt = host.peek(queueKey!);
        return {};
      });
      const run = () => f.web.managedControl(stop);
      const notify = vi.fn();
      if (scenario === "stale") {
        await expect(withPersonStop(stop, run, notify)).rejects.toThrow(
          "stale-or-disabled-control",
        );
        expect(notify).not.toHaveBeenCalled();
        expect(f.methods).not.toContain("turn/interrupt");
        expect(await queue()).toMatchObject({ paused: false });
        return;
      }
      const result = await (scenario === "automation" ? run() : withPersonStop(stop, run, notify));
      expect(result).toMatchObject({ accepted: true });
      if (scenario === "automation") {
        expect(atInterrupt).toMatchObject({ paused: false, reason: null });
        return;
      }
      expect(notify).toHaveBeenCalledExactlyOnceWith(sessionId, "stop", true);
      expect(atInterrupt).toMatchObject({ paused: true, reason: "cancelled" });
      f.servers.at(-1)!.complete({ status: "interrupted" });
      expect(await capabilities()).toMatchObject({
        features: { "queue-resume": { available: true } },
      });
      expect(await f.send({ operation: "queue-resume" })).toMatchObject({ accepted: true });
      expect(await withPersonStop(stop, run, notify)).toMatchObject({ accepted: true });
      expect(await queue()).toMatchObject({ paused: false, reason: null });
      expect(f.methods.filter((method) => method === "turn/interrupt")).toHaveLength(1);
    },
  );

  async function pausedHostQueue() {
    const f = fixture();
    f.setServerUserAgent("agentkib/0.167.0");
    const sessionId = f.summary.id;
    expect(await f.send()).toMatchObject({ accepted: true });
    const queued = (await f.send({ operation: "queue-add", text: "Retained input" })) as {
      accepted: boolean;
      queuedSubmission: { id: string };
    };
    expect(queued).toMatchObject({ accepted: true, queuedSubmission: { id: expect.any(String) } });
    const live = await f.live();
    const stop = {
      operation: "stop",
      sessionId,
      requestId: randomUUID(),
      deviceId: "fixture",
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      turnId: live.turnId,
    };
    f.intercept((method) => (method === "turn/interrupt" ? {} : undefined));
    expect(await withPersonStop(stop, () => f.web.managedControl(stop))).toMatchObject({
      accepted: true,
    });
    const server = f.servers.at(-1)!;
    server.complete({ status: "interrupted" });
    expect(await f.live()).toMatchObject({ status: "idle" });
    return { f, sessionId, server, itemId: queued.queuedSubmission.id };
  }

  async function reopenHostQueue(f: ReturnType<typeof fixture>) {
    await f.web.closeAsync();
    const web = new WebReadRequests(f.store, f.readers, f.root, () => 0n, {
      HOME: f.root,
      CODEX_HOME: f.home,
      PATH: f.bin,
    });
    cleanups.push(() => web.closeAsync());
    return web;
  }

  it.each(["idle retirement", "host restart"] as const)(
    "retains the stopped queue and resumes on the same native thread after %s",
    async (transition) => {
      const { f, sessionId, server, itemId } = await pausedHostQueue();
      let web = f.web;
      if (transition === "idle retirement") {
        const closed = new Promise<void>((resolve) => server.once("close", resolve));
        f.leave();
        await closed;
        await new Promise<void>((resolve) => setImmediate(resolve));
      } else web = await reopenHostQueue(f);
      expect(server.closed).toBe(true);
      const capabilities = () =>
        web.managedQuery({ operation: "capabilities", sessionId, experimentalEnabled: true });
      expect.soft(readManagedRecord(f.root, sessionId)?.released).toBe(false);
      expect(await capabilities()).toMatchObject({
        executionMode: "codex-managed",
        features: {
          "queue-list": { available: true },
          "queue-resume": { available: true },
          "stop-pauses-queue": { available: true },
        },
      });
      expect(await web.managedQueueList({ operation: "queue-list", sessionId })).toMatchObject({
        paused: true,
        reason: "cancelled",
        data: [{ id: itemId, text: "Retained input" }],
      });
      expect(f.methods.filter((method) => method === "thread/queue/add")).toHaveLength(0);

      const live = await web.request({ operation: "live", sessionId, experimentalEnabled: true });
      expect(
        await web.managedControl({
          operation: "queue-resume",
          sessionId,
          requestId: randomUUID(),
          deviceId: "fixture",
          runtimeBootId: live.runtimeBootId,
          expectedRevision: live.revision,
          experimentalEnabled: true,
        }),
      ).toMatchObject({ accepted: true });
      const provider = web.codexSessionProvider() as CodexSessionProvider;
      const [row] = await provider.ownerWaitScheduleList();
      expect(row).toMatchObject({ hostQueue: true, paused: false, next: { itemId } });
      const next = row!.next!;
      const request = {
        agent: "codex",
        hostQueue: true,
        sessionId,
        itemId,
        deviceId: next.deviceId,
        requestId: next.requestId,
        runtimeBootId: row!.runtimeBootId,
        expectedRevision: row!.revision,
      };
      f.intercept((method) =>
        method === "thread/queue/start"
          ? { turn: { id: "host-turn", status: "inProgress" } }
          : undefined,
      );
      const prepared = await provider.ownerWaitSchedule({
        ...request,
        operation: "schedule-prepare",
      });
      expect(prepared).toMatchObject({ accepted: true, permitId: expect.any(String) });
      expect(
        await provider.ownerWaitSchedule({
          ...request,
          operation: "schedule-dispatch",
          permitId: prepared.permitId,
        }),
      ).toMatchObject({ accepted: true });
      expect(f.requests.filter(({ method }) => method === "thread/queue/start")).toMatchObject([
        { params: { threadId: nativeId, queuedSubmissionId: "queued" } },
      ]);
      expect(f.methods.filter((method) => method === "thread/queue/add")).toHaveLength(1);
      expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
    },
  );

  it.each(["resident", "cold"] as const)(
    "refuses release while the %s managed session still has a host queue item",
    async (writer) => {
      const { f, sessionId, server, itemId } = await pausedHostQueue();
      const web = writer === "cold" ? await reopenHostQueue(f) : f.web;
      expect(
        await web.managedQuery({ operation: "capabilities", sessionId, experimentalEnabled: true }),
      ).toMatchObject({
        features: { release: { available: false, reason: REMOTE_ERROR_CODES.hostQueuePending } },
      });
      const release = {
        operation: "release",
        sessionId,
        requestId: randomUUID(),
        deviceId: "fixture",
      };
      const refused = await web.managedLifecycle(release);
      expect(refused).toMatchObject({
        accepted: false,
        completed: false,
        controlOutcome: "not-dispatched",
        requestId: release.requestId,
        reason: "host-queue-pending",
      });
      expect(await web.managedLifecycle(release)).toEqual(refused);
      expect(
        readControlReceipt(f.root, { requestId: release.requestId, deviceId: release.deviceId }),
      ).toMatchObject({
        operation: "release",
        status: "not-dispatched",
        ack: { reason: "host-queue-pending" },
      });
      expect(server.closed).toBe(writer === "cold");
      expect(readManagedRecord(f.root, sessionId)?.released).toBe(false);
      expect(await web.managedQueueList({ operation: "queue-list", sessionId })).toMatchObject({
        paused: true,
        data: [{ id: itemId }],
      });
      const live = await web.request({ operation: "live", sessionId, experimentalEnabled: true });
      expect(
        await web.managedControl({
          operation: "queue-delete",
          sessionId,
          requestId: randomUUID(),
          deviceId: "fixture",
          runtimeBootId: live.runtimeBootId,
          expectedRevision: live.revision,
          experimentalEnabled: true,
          queuedSubmissionId: itemId,
        }),
      ).toMatchObject({ accepted: true });
      expect(await web.managedLifecycle({ ...release, requestId: randomUUID() })).toMatchObject({
        accepted: true,
        released: true,
      });
      expect(f.methods.filter((method) => method === "thread/queue/add")).toHaveLength(0);
    },
  );

  it("does not orphan an enqueue racing an explicit release", async () => {
    const { f, sessionId, server, itemId } = await pausedHostQueue();
    expect(await f.send({ operation: "queue-delete", queuedSubmissionId: itemId })).toMatchObject({
      accepted: true,
    });
    const live = await f.live();
    const closing = Promise.withResolvers<void>();
    const canClose = Promise.withResolvers<void>();
    const close = server.close.bind(server);
    vi.spyOn(server, "close").mockImplementation(async () => {
      closing.resolve();
      await canClose.promise;
      await close();
    });
    const handedBack = f.web.managedLifecycle({
      operation: "release",
      sessionId,
      requestId: randomUUID(),
      deviceId: "fixture",
    });
    try {
      await closing.promise;
      await expect(
        f.sendWithState(live, { operation: "queue-add", text: "Late input" }),
      ).rejects.toThrow(REMOTE_ERROR_CODES.sessionRetiring);
    } finally {
      canClose.resolve();
      expect(await handedBack).toMatchObject({ accepted: true, released: true });
    }
  });

  it("dispatches a person's stop once when saving the queue pause fails", async () => {
    const f = fixture();
    f.setServerUserAgent("agentkib/0.167.0");
    const sessionId = f.summary.id;
    expect(await f.send()).toMatchObject({ accepted: true });
    expect(await f.send({ operation: "queue-add", text: "Queued input" })).toMatchObject({
      accepted: true,
    });
    const live = await f.live();
    const stop = {
      operation: "stop",
      sessionId,
      requestId: randomUUID(),
      deviceId: "fixture",
      turnId: live.turnId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
    };
    const pause = vi.spyOn(ClaudeHostStateStore.prototype, "stopUserSchedule");
    pause.mockImplementation(() => {
      throw new Error("synthetic queue pause write failure");
    });
    f.intercept((method) => {
      if (method === "turn/interrupt") return {};
    });
    const trace = vi.spyOn(runtimeActivity, "recordLocalRuntimeTrace");
    const notify = vi.fn();
    const run = () => withPersonStop(stop, () => f.web.managedControl(stop), notify);
    const result = await run();
    expect(f.methods.filter((method) => method === "turn/interrupt")).toHaveLength(1);
    expect(result).toMatchObject({ accepted: true });
    expect(await run()).toEqual(result);
    expect(pause).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledExactlyOnceWith(sessionId, "stop", true);
    expect(f.methods.filter((method) => method === "turn/interrupt")).toHaveLength(1);
    expect(await f.web.managedQueueList({ operation: "queue-list", sessionId })).toMatchObject({
      paused: false,
      reason: null,
      data: [{ text: "Queued input" }],
    });
    expect(trace).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        stage: "worker-bookkeeping",
        outcome: "failed",
        reason: "worker-control-record-failed",
      }),
    );
  });

  async function mixedQueue() {
    const f = fixture();
    f.setServerUserAgent("agentkib/0.167.0");
    expect(await f.send()).toMatchObject({ accepted: true });
    for (const text of ["First hosted", "Second hosted"])
      expect(await f.send({ operation: "queue-add", text })).toMatchObject({ accepted: true });
    const native = [{ id: "legacy-native-item" }];
    f.intercept((method) => {
      if (method === "thread/queue/list") return { data: native, nextCursor: null };
    });
    const queue = (limit?: number) =>
      (f.web.codexSessionProvider() as CodexSessionProvider).queue({
        operation: "queue-list",
        sessionId: f.summary.id,
        ...(limit !== undefined && { limit }),
      });
    const { data } = await queue();
    return { f, native, queue, ids: data.map(({ id }) => id as string) };
  }

  it("reorders the hosted suffix without touching the native prefix", async () => {
    const { f, native, queue, ids } = await mixedQueue();
    const [nativeItem, first, second] = ids;
    expect(nativeItem).toBe("legacy-native-item");
    const state = await f.live();
    const requestId = randomUUID();
    const reorder = (queuedSubmissionIds: Array<string | undefined>) =>
      f.sendWithState(state, {
        operation: "queue-reorder",
        text: undefined,
        requestId,
        queuedSubmissionIds,
      });
    const accepted = await reorder([nativeItem, second, first]);
    expect(accepted).toMatchObject({ accepted: true, controlOutcome: "accepted" });
    expect((await queue()).data.map(({ id }) => id)).toEqual([nativeItem, second, first]);

    native.splice(0);
    expect(await reorder([nativeItem, second, first])).toEqual(accepted);
    await expect(reorder(["changed-legacy-item", second, first])).rejects.toThrow(
      "request-id-reused-with-different-input",
    );
    expect(f.methods).not.toContain("thread/queue/reorder");
  });

  it("requires fresh native queue evidence for a reorder during a cold observation", async () => {
    const { f, native, queue, ids } = await mixedQueue();
    const [nativeItem, first, second] = ids;
    const managed = f.servers.at(-1)!;
    managed.complete();
    await managed.close();
    const record = readManagedRecord(f.root, f.summary.id)!;
    saveManagedRecord(f.root, { ...record, released: false });
    const live = await f.live();
    const reachedList = Promise.withResolvers<void>();
    const view = Promise.withResolvers<{ data: typeof native; nextCursor: null }>();
    let nativeReads = 0;
    f.intercept((method) => {
      if (method !== "thread/queue/list") return;
      if (++nativeReads === 1) {
        reachedList.resolve();
        return view.promise;
      }
      return { data: [{ id: "different-native-item" }], nextCursor: null };
    });
    const observed = queue();
    await reachedList.promise;
    const reordered = (f.web.codexSessionProvider() as CodexSessionProvider).control({
      operation: "queue-reorder",
      sessionId: f.summary.id,
      requestId: randomUUID(),
      deviceId: "fixture",
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      queuedSubmissionIds: [nativeItem, second, first],
    });
    const reordering = Promise.resolve(reordered).catch((error: Error) => {
      expect(error.message).toBe("stale-or-disabled-control");
      return { accepted: false };
    });
    view.resolve({ data: native, nextCursor: null });
    const [shown, result] = await Promise.all([observed, reordering]);
    expect(shown.data.map(({ id }) => id)).toEqual(ids);
    expect(nativeReads).toBe(2);
    expect(result).toMatchObject({ accepted: false });
    expect((await queue()).data.map(({ id }) => id)).toEqual([
      "different-native-item",
      first,
      second,
    ]);
  });

  it("projects a truncated mixed queue as incomplete", async () => {
    const { native, queue, ids } = await mixedQueue();
    expect(await queue()).toMatchObject({ complete: true });
    expect(await queue(2)).toMatchObject({
      complete: false,
      data: [{ id: ids[0] }, { id: ids[1] }],
    });

    native.push({ id: "second-legacy-item" });
    expect(await queue(1)).toMatchObject({
      complete: false,
      data: [{ id: ids[0] }],
    });
  });

  it.each(["cross-source move", "truncated desired", "duplicate", "incomplete evidence"])(
    "rejects a mixed reorder with %s before any write",
    async (scenario) => {
      const { f, queue, ids } = await mixedQueue();
      const [nativeItem, first, second] = ids;
      let order = [nativeItem, second, first];
      if (scenario === "cross-source move") order = [second, nativeItem, first];
      if (scenario === "truncated desired") order = [nativeItem, second];
      if (scenario === "duplicate") order = [nativeItem, second, second];
      if (scenario === "incomplete evidence")
        f.intercept((method) => {
          if (method === "thread/queue/list")
            return {
              data: Array.from({ length: 101 }, (_, index) => ({ id: `legacy-${index}` })),
              nextCursor: null,
            };
        });
      expect(
        await f.send({
          operation: "queue-reorder",
          text: undefined,
          queuedSubmissionIds: order,
        }),
      ).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "stale-queue-order",
      });
      expect(f.methods).not.toContain("thread/queue/reorder");
      if (scenario !== "incomplete evidence")
        expect((await queue()).data.map(({ id }) => id)).toEqual(ids);
    },
  );

  it("rejects swapping native items in a mixed reorder before any write", async () => {
    const { f, native, queue, ids } = await mixedQueue();
    const [nativeId, firstHosted, secondHosted] = ids;
    const secondNative = "second-legacy-item";
    native.push({ id: secondNative });
    expect(
      await f.send({
        operation: "queue-reorder",
        text: undefined,
        queuedSubmissionIds: [secondNative, nativeId, secondHosted, firstHosted],
      }),
    ).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "stale-queue-order",
    });
    expect(f.methods).not.toContain("thread/queue/reorder");
    expect((await queue()).data.map(({ id }) => id)).toEqual([
      nativeId,
      secondNative,
      firstHosted,
      secondHosted,
    ]);
  });

  it("are not offered by a CLI without thread/queue, such as 0.147.0", async () => {
    const f = fixture();
    f.withoutQueue();
    const features = async () =>
      (
        (await f.web.managedQuery({
          operation: "capabilities",
          sessionId: f.summary.id,
          experimentalEnabled: true,
        })) as { features: Record<string, { available: boolean; reason?: string }> }
      ).features;
    expect(await f.send()).toMatchObject({ accepted: true });
    const capabilities = { features: await features() };
    for (const operation of [
      "queue-list",
      "queue-add",
      "queue-update",
      "queue-delete",
      "queue-reorder",
    ])
      expect(capabilities.features[operation]).toEqual({
        available: false,
        reason: "unsupported-codex-cli-version",
      });
    // Steering stays: it is turn/steer.
    expect(capabilities.features.steer).toEqual({ available: true });
    await expect(
      f.web.managedQueueList({ operation: "queue-list", sessionId: f.summary.id }),
    ).rejects.toThrow("unsupported-codex-cli-version");
    const state = await f.live();
    const before = f.methods.filter((method) => method === "thread/queue/add").length;
    expect(
      await f.web.managedControl({
        operation: "queue-add",
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: state.runtimeBootId,
        expectedRevision: state.revision,
        experimentalEnabled: true,
        turnId: "new-turn",
        text: "Later",
      }),
    ).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      error: "unsupported-codex-cli-version",
    });
    expect(f.methods.filter((method) => method === "thread/queue/add")).toHaveLength(before);
    const latest = await f.live();
    expect(
      await f.web.managedControl({
        operation: "queue-delete",
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: latest.runtimeBootId,
        expectedRevision: latest.revision,
        experimentalEnabled: true,
        queuedSubmissionId: "queued-1",
      }),
    ).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      error: "unsupported-codex-cli-version",
    });
    expect(readUnknownManagedCommands(f.root, f.summary.id)).toEqual([]);
  });
});

describe("Codex background terminals", () => {
  it("ends them while the runner has any, as the terminal's /stop does", async () => {
    const f = fixture();
    const clean = async () => {
      const state = await f.live();
      return f.web.managedControl({
        operation: "terminals-clean",
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: state.runtimeBootId,
        expectedRevision: state.revision,
        experimentalEnabled: true,
      });
    };
    // Without a runner there is nothing to end, and nothing is started for it.
    expect(await clean()).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "session-not-running",
    });
    expect(f.start).not.toHaveBeenCalled();
    expect(await f.send()).toMatchObject({ accepted: true });
    expect(await clean()).toMatchObject({ accepted: true, completed: true });
    expect(
      f.requests.find(({ method }) => method === "thread/backgroundTerminals/clean")?.params,
    ).toEqual({ threadId: nativeId });
    // The turn keeps running.
    expect(await f.live()).toMatchObject({ status: "running", turnId: "new-turn" });
  });
});

describe("Codex delete", () => {
  async function remove(
    f: ReturnType<typeof fixture>,
    requestId = randomUUID(),
    sessionId = f.summary.id,
  ) {
    const state = await f.live();
    return f.web.managedDelete({
      operation: "delete",
      sessionId,
      requestId,
      deviceId: "fixture",
      runtimeBootId: state.runtimeBootId,
      expectedRevision: sessionId === f.summary.id ? state.revision : 0,
      experimentalEnabled: true,
    });
  }
  const features = async (f: ReturnType<typeof fixture>) =>
    (
      (await f.web.managedQuery({
        operation: "capabilities",
        sessionId: f.summary.id,
        experimentalEnabled: true,
      })) as { features: Record<string, { available: boolean; reason?: string }> }
    ).features;
  const gone = (message: string) => new CodexAppServerError({ code: -32600, message });

  it("deletes the thread in Codex and drops the conversation from AgentKib's index", async () => {
    const f = fixture(true);
    expect(f.store.sessions.get(f.summary.id)).toMatchObject({ agent: "codex" });
    expect((await features(f)).delete).toEqual({ available: true });
    expect(await remove(f)).toMatchObject({ accepted: true, completed: true, deleted: true });
    // One process of its own, which asked for nothing else: no resume, no turn.
    expect(f.methods).toEqual(["thread/delete"]);
    expect(f.requests).toEqual([{ method: "thread/delete", params: { threadId: nativeId } }]);
    expect(f.servers).toHaveLength(1);
    expect(f.servers[0]!.closed).toBe(true);
    expect(f.store.sessions.get(f.summary.id)).toBeNull();
    expect(readUnknownManagedCommands(f.root, f.summary.id)).toEqual([]);
  });

  it("closes AgentKib's own runner first and deletes from a process of its own", async () => {
    const f = fixture();
    expect(await f.send()).toMatchObject({ accepted: true });
    f.servers.at(-1)!.complete();
    await vi.waitFor(async () => expect(await f.live()).toMatchObject({ status: "idle" }));
    expect((await features(f)).delete).toEqual({ available: true });
    expect(readManagedRecord(f.root, f.summary.id)).not.toBeNull();
    // The ledger's copy of the transcript goes too.
    const ledger = openManagedLedger(f.root)!;
    try {
      ledger
        .prepare("INSERT INTO managed_events(session_id,event_id,event) VALUES(?,?,?)")
        .run(
          f.summary.id,
          "synthetic-item",
          JSON.stringify({ type: "message", text: "Synthetic" }),
        );
    } finally {
      ledger.close();
    }
    expect(readManagedEvents(f.root, f.summary.id, null, 100).events).toMatchObject([
      { id: "codex-turn-end:new-turn", turn_meta: { outcome: "completed" } },
      { id: "synthetic-item", text: "Synthetic" },
    ]);
    expect(await remove(f)).toMatchObject({ accepted: true, completed: true, deleted: true });
    // Codex lets one process write a thread: the runner had exited before the delete was sent.
    expect(f.deletes).toEqual([{ server: 1, othersOpen: 0 }]);
    expect(f.servers.every((server) => server.closed)).toBe(true);
    expect(readManagedRecord(f.root, f.summary.id)).toBeNull();
    expect(readManagedEvents(f.root, f.summary.id, null, 100).events).toEqual([]);
  });

  it("waits for a running turn", async () => {
    const f = fixture();
    expect(await f.send()).toMatchObject({ accepted: true });
    expect((await features(f)).delete).toMatchObject({ available: false });
    expect(await remove(f)).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "session-busy",
    });
    expect(f.methods).not.toContain("thread/delete");
    expect(f.servers.at(-1)!.closed).toBe(false);
  });

  it("says another Codex process holds the thread and starts nothing", async () => {
    const f = fixture();
    const directory = path.join(f.home, "thread-writer-locks");
    mkdirSync(directory, { recursive: true });
    cleanups.push(acquirePortableFileLease(path.join(directory, `${nativeId}.lock`)));
    expect((await features(f)).delete).toEqual({ available: false, reason: "codex-owner-busy" });
    expect(await remove(f)).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "codex-owner-busy",
    });
    expect(f.start).not.toHaveBeenCalled();
  });

  it("keeps the conversation when Codex answers that another process writes it", async () => {
    const f = fixture(true);
    f.setDeleteFailure(gone(`thread ${nativeId} already has an active writer`));
    expect(await remove(f)).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "codex-owner-busy",
    });
    expect(f.store.sessions.get(f.summary.id)).toMatchObject({ agent: "codex" });
    expect(readUnknownManagedCommands(f.root, f.summary.id)).toEqual([]);
  });

  it("clears AgentKib's copies of a thread already deleted in Codex", async () => {
    const f = fixture(true);
    f.setDeleteFailure(gone(`no rollout found for thread id ${nativeId}`));
    expect(await remove(f)).toMatchObject({ accepted: true, deleted: true });
    expect(f.store.sessions.get(f.summary.id)).toBeNull();
  });

  it("offers and deletes an archived conversation, as Codex Desktop's archived list does", async () => {
    const f = fixture();
    f.summary.archived = true;
    expect((await features(f)).delete).toEqual({ available: true });
    expect(await remove(f)).toMatchObject({ accepted: true, deleted: true });
    expect(f.deletes).toEqual([{ server: 0, othersOpen: 0 }]);
  });

  it("resolves an unconfirmed delete by deleting again", async () => {
    const f = fixture(true);
    f.exitOn("thread/delete");
    const first = randomUUID();
    expect(await remove(f, first)).toMatchObject({
      accepted: false,
      controlOutcome: "unknown",
      reason: "control-outcome-unconfirmed",
    });
    expect(readUnknownManagedCommands(f.root, f.summary.id)).toHaveLength(1);
    // Only another delete is offered: it is how that outcome resolves.
    const offered = await features(f);
    expect(offered.delete).toEqual({ available: true });
    expect(offered.send).toMatchObject({ available: false });
    f.exitOn(undefined);
    f.setDeleteFailure(gone(`no rollout found for thread id ${nativeId}`));
    expect(await remove(f)).toMatchObject({ accepted: true, deleted: true });
    expect(readUnknownManagedCommands(f.root, f.summary.id)).toEqual([]);
    expect(readControlReceipt(f.root, { requestId: first, deviceId: "fixture" })).toMatchObject({
      status: "accepted",
      operation: "delete",
    });
  });

  it("refuses while another operation's outcome is unconfirmed", async () => {
    const f = fixture();
    const requestId = randomUUID();
    claimManagedCommand(f.root, requestId, f.summary.id, "synthetic-unknown", "fixture", {
      operation: "send",
    });
    dispatchManagedCommand(f.root, requestId);
    expect((await features(f)).delete).toEqual({
      available: false,
      reason: "control-outcome-unconfirmed",
    });
    expect(await remove(f)).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "control-outcome-unconfirmed",
    });
    expect(f.start).not.toHaveBeenCalled();
  });

  it("deletes a conversation that never reached Codex without starting anything", async () => {
    const f = fixture();
    saveManagedRecord(f.root, {
      id: "draft-session",
      workspace_id: "workspace",
      workspace: f.workspace,
      home: f.home,
      native_id: null,
      title: "Draft",
      created_at: "2026-10-28T00:00:00Z",
      released: true,
      adopted: false,
      archived: false,
      snapshot: { revision: 0 },
    });
    expect(await remove(f, randomUUID(), "draft-session")).toMatchObject({
      accepted: true,
      deleted: true,
    });
    expect(f.start).not.toHaveBeenCalled();
    expect(readManagedRecord(f.root, "draft-session")).toBeNull();
  });

  it("replays the answer for a repeated request", async () => {
    const f = fixture(true);
    const state = await f.live();
    const request = {
      operation: "delete",
      sessionId: f.summary.id,
      requestId: randomUUID(),
      deviceId: "fixture",
      runtimeBootId: state.runtimeBootId,
      expectedRevision: state.revision,
      experimentalEnabled: true,
    };
    const first = await f.web.managedDelete(request);
    expect(first).toMatchObject({ accepted: true, deleted: true });
    // The conversation is gone, but its answer is not.
    expect(await f.web.managedDelete(request)).toEqual(first);
    expect(f.methods).toEqual(["thread/delete"]);
  });
});

describe("Codex MCP requests", () => {
  // The approval CLI 0.163.0 asks before a non-read-only MCP tool runs.
  const toolApproval = {
    id: 41,
    method: "mcpServer/elicitation/request",
    params: {
      threadId: nativeId,
      turnId: "new-turn",
      serverName: "stubmcp",
      mode: "form",
      _meta: {
        codex_approval_kind: "mcp_tool_call",
        persist: ["session", "always"],
        tool_title: "Write stub record",
      },
      message: 'Allow the stubmcp MCP server to run tool "write"?',
      requestedSchema: { type: "object", properties: {} },
    },
  };
  async function running(request: Record<string, unknown> = toolApproval) {
    const f = fixture();
    expect(await f.send()).toMatchObject({ accepted: true });
    const server = f.servers.at(-1)!;
    const replies: unknown[] = [];
    (server as unknown as { respond: (id: unknown, result: unknown) => void }).respond = (
      id,
      result,
    ) => {
      replies.push([id, result]);
      server.emit("notification", {
        method: "serverRequest/resolved",
        params: { threadId: nativeId, requestId: id },
      });
    };
    server.emit("serverRequest", request);
    await vi.waitFor(async () => expect((await f.live()).approvals).toHaveLength(1));
    return { f, replies };
  }
  async function approve(
    f: ReturnType<typeof fixture>,
    fields: Record<string, unknown>,
    beforeWorkerDispatch?: () => void,
  ) {
    const state = await f.live();
    return f.web.managedControl(
      {
        operation: "approve",
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: state.runtimeBootId,
        expectedRevision: state.revision,
        experimentalEnabled: true,
        turnId: "new-turn",
        approvalId: 41,
        ...fields,
      },
      false,
      beforeWorkerDispatch ? { delegated: true, beforeWorkerDispatch } : undefined,
    );
  }

  it.each([
    ["allow once", { decision: "accept" }, { action: "accept", content: {} }],
    [
      "allow for this session",
      { nativeDecision: { action: "accept", content: {}, _meta: { persist: "session" } } },
      { action: "accept", content: {}, _meta: { persist: "session" } },
    ],
    ["decline", { decision: "decline" }, { action: "decline" }],
    ["cancel the turn", { decision: "cancel" }, { action: "cancel" }],
  ])("answers the MCP tool approval: %s", async (_name, fields, reply) => {
    const { f, replies } = await running();
    expect(await approve(f, fields)).toMatchObject({ accepted: true });
    expect(replies).toEqual([[41, reply]]);
    expect(await f.live()).toMatchObject({ status: "running", approvals: [] });
  });

  it("does not respond to Codex when the final delegation check refuses the decision", async () => {
    const { f, replies } = await running();
    const guard = vi.fn(() => {
      throw new Error("delegation-paused");
    });
    expect(await approve(f, { decision: "accept" }, guard)).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      error: "delegation-paused",
    });
    expect(guard).toHaveBeenCalledOnce();
    expect(replies).toEqual([]);
    const state = await f.live();
    expect(state.approvals).toHaveLength(1);
    expect(await approve(f, { decision: "accept" })).toMatchObject({ accepted: true });
    expect(replies).toHaveLength(1);
  });

  it("does not accept a form it cannot fill in, or always-allow", async () => {
    const { f, replies } = await running({
      ...toolApproval,
      params: {
        ...toolApproval.params,
        _meta: null,
        message: "Pick a color.",
        requestedSchema: { type: "object", properties: { color: { type: "string" } } },
      },
    });
    for (const fields of [
      { decision: "accept" },
      { nativeDecision: { action: "accept", content: {}, _meta: { persist: "always" } } },
    ])
      expect(await approve(f, fields)).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        error: "unsupported-decision",
      });
    expect(replies).toEqual([]);
    expect(await approve(f, { decision: "decline" })).toMatchObject({ accepted: true });
    expect(replies).toEqual([[41, { action: "decline" }]]);
  });
});

describe("Codex attachments", () => {
  const capabilities = (f: ReturnType<typeof fixture>, experimentalEnabled = true) =>
    f.web.managedQuery({
      operation: "capabilities",
      sessionId: f.summary.id,
      experimentalEnabled,
    }) as Promise<{ features: Record<string, { available: boolean; reason?: string }> }>;

  it("opens uploads with send and passes an image to Codex as native image input", async () => {
    const f = fixture();
    // Before any runner, a send with attachments starts one, as a plain send does.
    const inactive = await capabilities(f);
    expect(inactive.features.attachments).toEqual({ available: true });
    expect((await capabilities(f, false)).features.attachments).toEqual(
      (await capabilities(f, false)).features.send,
    );
    const image = path.join(f.root, "attachment.png");
    writeFileSync(image, Buffer.from("89504e470d0a1a0a", "hex"));
    // The host turns uploads into these rows (AttachmentStore.input for Codex).
    expect(
      await f.send({
        text: undefined,
        input: [
          { type: "text", text: "What is in this image?", text_elements: [] },
          { type: "localImage", path: image },
          {
            type: "text",
            text: `User attached file "notes.txt": ${f.root}/notes`,
            text_elements: [],
          },
        ],
      }),
    ).toMatchObject({ accepted: true });
    expect(f.requests.find(({ method }) => method === "turn/start")?.params).toMatchObject({
      input: [
        { type: "text", text: "What is in this image?" },
        { type: "localImage", path: image },
        { type: "text", text: `User attached file "notes.txt": ${f.root}/notes` },
      ],
    });
    // Steer and queue-add take attachments while the turn runs.
    expect((await capabilities(f)).features.attachments).toEqual({ available: true });
    expect((await capabilities(f, false)).features.attachments).toMatchObject({
      available: false,
      reason: "control-disabled",
    });
  });

  it("rejects an image that is no longer a file before sending anything", async () => {
    const f = fixture();
    expect(
      await f.send({
        text: undefined,
        input: [
          { type: "text", text: "Look", text_elements: [] },
          { type: "localImage", path: path.join(f.root, "missing.png") },
        ],
      }),
    ).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
    expect(f.methods).not.toContain("turn/start");
  });
});

describe("Codex indexed native execution policy", () => {
  const full = {
    approval_policy: "never",
    sandbox_policy: { type: "danger-full-access" },
  };
  const setNativePolicy = (f: ReturnType<typeof fixture>, policy: Record<string, unknown>) => {
    writeFileSync(
      f.compressedTranscript,
      zstdCompressSync(
        f.history +
          JSON.stringify({ type: "turn_context", payload: { ...policy, cwd: f.workspace } }) +
          "\n",
      ),
    );
  };
  const settings = (f: ReturnType<typeof fixture>) =>
    f.web.managedSettingsState({
      operation: "settings-state",
      sessionId: f.summary.id,
      includeHistorical: true,
    });

  it("presents and resumes the original full-access policy", async () => {
    const f = fixture(true);
    setNativePolicy(f, full);
    f.setPolicyReply({
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandbox: { type: "dangerFullAccess" },
    });
    expect(await settings(f)).toMatchObject({
      available: true,
      settings: {
        current: { policyId: "full-access-on-request" },
        selected: { policyId: "full-access-on-request" },
        writable: { policy: true },
      },
    });
    expect(await f.send()).toMatchObject({ accepted: true });
    expect(f.requests.find(({ method }) => method === "thread/resume")?.params).toMatchObject({
      approvalPolicy: "never",
      sandbox: "danger-full-access",
    });
    expect(f.requests.find(({ method }) => method === "turn/start")?.params).toMatchObject({
      approvalPolicy: "never",
      sandboxPolicy: { type: "dangerFullAccess" },
    });
  });

  it.each(["never", "on-request"] as const)(
    "denies a restricted device before adopting a privileged native policy (%s)",
    async (approvalPolicy) => {
      const f = fixture(true);
      const fullAccess = approvalPolicy === "never";
      setNativePolicy(
        f,
        fullAccess
          ? full
          : {
              approval_policy: approvalPolicy,
              approvals_reviewer: "agent",
              sandbox_policy: {
                type: "workspace-write",
                writable_roots: [],
                network_access: false,
                exclude_tmpdir_env_var: true,
                exclude_slash_tmp: true,
              },
            },
      );
      f.setPolicyReply(
        fullAccess
          ? { approvalPolicy, approvalsReviewer: "user", sandbox: { type: "dangerFullAccess" } }
          : { approvalPolicy, approvalsReviewer: "auto_review" },
      );
      const live = await f.live();
      const requestId = randomUUID();
      expect(
        await f.sendWithState(live, { requestId, deviceId: "restricted-device" }, true),
      ).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "native-policy-full-access-required",
      });
      expect(f.methods).not.toContain("thread/resume");
      expect(f.methods).not.toContain("turn/start");
      expect(
        readControlReceipt(f.root, { requestId, deviceId: "restricted-device" }),
      ).toMatchObject({
        status: "not-dispatched",
      });

      expect(await f.send({ deviceId: "full-access-device" })).toMatchObject({ accepted: true });
      expect(f.methods).toContain("thread/resume");
      expect(f.methods).toContain("turn/start");

      f.servers.at(-1)!.complete();
      const resident = await f.live();
      expect(resident.status).toBe("idle");
      expect(
        await f.sendWithState(resident, { deviceId: "restricted-device" }, true),
      ).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        error: "native-policy-full-access-required",
      });
      expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
    },
  );

  it.each(["explicitly empty", "omitted"] as const)(
    "allows a restricted device to adopt the native workspace policy with %s writable roots",
    async (roots) => {
      const f = fixture(true);
      setNativePolicy(f, {
        approval_policy: "on-request",
        approvals_reviewer: "user",
        sandbox_policy: {
          type: "workspace-write",
          ...(roots === "explicitly empty" ? { writable_roots: [] } : {}),
          network_access: false,
          exclude_tmpdir_env_var: true,
          exclude_slash_tmp: true,
        },
      });
      expect(
        await f.sendWithState(await f.live(), { deviceId: "restricted-device" }, true),
      ).toMatchObject({ accepted: true });
      expect(f.requests.filter(({ method }) => method === "turn/start")).toMatchObject([
        {
          params: {
            cwd: f.workspace,
            approvalPolicy: "on-request",
            sandboxPolicy: {
              type: "workspaceWrite",
              writableRoots: [f.workspace],
              networkAccess: false,
              excludeTmpdirEnvVar: true,
              excludeSlashTmp: true,
            },
          },
        },
      ]);
    },
  );

  it("keeps a differing native policy visible and refuses to run or replace it", async () => {
    const f = fixture(true);
    setNativePolicy(f, {
      approval_policy: "on-request",
      approvals_reviewer: "user",
      sandbox_policy: {
        type: "workspace-write",
        network_access: true,
        writable_roots: [],
        exclude_tmpdir_env_var: true,
        exclude_slash_tmp: true,
      },
    });
    const reason = "native-policy-sandbox-network-mismatch";
    expect(await settings(f)).toMatchObject({
      available: true,
      policies: [],
      settings: {
        current: { policyId: null },
        selected: { policyId: null },
        writable: { policy: { available: false, reason } },
      },
    });
    expect(await f.send()).toMatchObject({ controlOutcome: "not-dispatched", reason });
    const state = await f.live();
    expect(
      await f.web.managedControl({
        operation: "settings",
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: state.runtimeBootId,
        expectedRevision: state.revision,
        experimentalEnabled: true,
        policyId: "full-access-on-request",
      }),
    ).toMatchObject({ controlOutcome: "not-dispatched", reason });
    expect(f.methods).not.toContain("thread/resume");
    expect(f.methods).not.toContain("turn/start");
  });

  it.each(["thread idle", "turn completed"])("retries a busy head after %s", async (signal) => {
    const f = fixture();
    f.setServerUserAgent("agentkib/0.167.0");
    const provider = f.web.codexSessionProvider() as CodexSessionProvider;
    expect(await f.send()).toMatchObject({ accepted: true });
    expect(await f.send({ operation: "queue-add", text: "Host task" })).toMatchObject({
      accepted: true,
    });
    f.servers.at(-1)!.complete({ status: "completed" });
    let busy = true;
    f.intercept((method) => {
      if (method === "thread/queue/start") {
        if (busy)
          return new CodexAppServerError({
            code: -32600,
            message: "thread already has an active or pending turn",
          });
        return { turn: { id: "host-turn", status: "inProgress" } };
      }
      if (method === "thread/queue/delete") return { deleted: true };
    });
    const dispatch = async () => {
      const [row] = await provider.ownerWaitScheduleList();
      expect(row).toMatchObject({ hostQueue: true, next: expect.anything() });
      const { itemId, deviceId, requestId } = row!.next!;
      const request = {
        agent: "codex",
        hostQueue: true,
        sessionId: row!.sessionId,
        itemId,
        deviceId,
        requestId,
        expectedRevision: row!.revision,
        runtimeBootId: row!.runtimeBootId,
      };
      const prepared = await provider.ownerWaitSchedule({
        ...request,
        operation: "schedule-prepare",
      });
      expect(prepared).toMatchObject({ accepted: true, permitId: expect.any(String) });
      return provider.ownerWaitSchedule({
        ...request,
        operation: "schedule-dispatch",
        permitId: prepared.permitId,
      });
    };
    expect(await dispatch()).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
    expect(await provider.ownerWaitScheduleList()).toMatchObject([{ pending: true, next: null }]);
    expect(f.methods.filter((method) => method === "thread/queue/add")).toHaveLength(1);

    busy = false;
    const server = f.servers.at(-1)!;
    if (signal === "turn completed") {
      const turnId = "native-pending-turn";
      server.emit("notification", {
        method: "turn/started",
        params: { threadId: nativeId, turn: { id: turnId, status: "inProgress" } },
      });
      expect(await f.live()).toMatchObject({ status: "running", turnId });
      server.complete({ id: turnId });
      expect(await f.live()).toMatchObject({ status: "idle" });
    } else {
      server.emit("notification", {
        method: "thread/status/changed",
        params: { threadId: nativeId, status: { type: "idle" } },
      });
    }
    expect(await dispatch()).toMatchObject({ accepted: true, controlOutcome: "accepted" });
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
    expect(
      f.methods.filter((method) => /^thread\/queue\/(add|start|delete)$/.test(method)),
    ).toEqual([
      "thread/queue/add",
      "thread/queue/start",
      "thread/queue/delete",
      "thread/queue/add",
      "thread/queue/start",
    ]);
    const adds = f.requests.filter(({ method }) => method === "thread/queue/add");
    expect(adds[0]!.params).toMatchObject({ input: [{ type: "text", text: "Host task" }] });
    expect(adds[1]!.params).toMatchObject({ input: [{ type: "text", text: "Host task" }] });
    expect(adds[0]!.params).not.toHaveProperty(
      "clientUserMessageId",
      (adds[1]!.params as Record<string, unknown>).clientUserMessageId,
    );
  });

  it("requires an explicit next-turn policy when history cannot confirm it", async () => {
    const f = fixture(true);
    writeFileSync(
      f.compressedTranscript,
      zstdCompressSync(
        f.history +
          JSON.stringify({ type: "turn_context", payload: { ...full, cwd: f.workspace } }) +
          "\n" +
          JSON.stringify({ type: "turn_context", payload: { model: "previous-model" } }) +
          "\n",
      ),
    );
    const reason = "native-policy-unconfirmed";
    expect(await settings(f)).toMatchObject({
      policies: expect.arrayContaining([expect.objectContaining({ id: "full-access-on-request" })]),
      settings: {
        current: { policyId: null },
        selected: { policyId: null },
        writable: { policy: { available: true, reason } },
      },
    });
    const state = await f.live();
    expect(state.sendEnabled).toBe(false);
    expect(await f.sendWithState(state)).toMatchObject({ accepted: false, reason });
    expect(f.methods).not.toContain("thread/resume");
    expect(
      await f.web.managedControl({
        operation: "settings",
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: state.runtimeBootId,
        expectedRevision: state.revision,
        experimentalEnabled: true,
        policyId: "full-access-on-request",
      }),
    ).toMatchObject({ accepted: true, appliesTo: "next-turn" });
    expect(f.methods).not.toContain("thread/resume");
    expect(await settings(f)).toMatchObject({
      settings: { current: { policyId: null }, selected: { policyId: "full-access-on-request" } },
    });
    expect(await f.sendWithState(await f.live(), {}, true)).toMatchObject({
      accepted: false,
      reason: "native-policy-full-access-required",
    });
    expect(f.methods).not.toContain("thread/resume");
    expect(await f.send()).toMatchObject({ accepted: true });
    expect(f.requests.find(({ method }) => method === "thread/resume")?.params).toMatchObject({
      sandbox: "workspace-write",
    });
    expect(f.requests.find(({ method }) => method === "turn/start")?.params).toMatchObject({
      sandboxPolicy: { type: "dangerFullAccess" },
    });
  });

  it.each(["unchanged", "changed rollout", "different effective policy"] as const)(
    "only uses verified Worker policy after restart (%s)",
    async (scenario) => {
      const f = fixture(true);
      setNativePolicy(f, full);
      f.setPolicyReply({
        approvalPolicy: "never",
        approvalsReviewer: "user",
        sandbox: { type: "dangerFullAccess" },
      });
      expect(await f.send()).toMatchObject({ accepted: true });
      expect(readManagedRecord(f.root, f.summary.id)).toMatchObject({
        native_settings: { approvalPolicy: "never" },
      });
      const rollout =
        f.history +
        JSON.stringify({ type: "turn_context", payload: { ...full, cwd: f.workspace } }) +
        "\n" +
        JSON.stringify({ type: "turn_context", payload: { model: "missing-policy" } }) +
        "\n";
      writeFileSync(f.compressedTranscript, zstdCompressSync(rollout));
      expect(f.readers.codexHistoricalSettings(nativeId, f.workspace)?.nativePolicy).toEqual({
        policyId: null,
        reason: "native-policy-unconfirmed",
      });
      const server = f.servers.at(-1)!;
      if (scenario === "different effective policy") {
        server.emit("notification", {
          method: "thread/settings/updated",
          params: {
            threadId: nativeId,
            threadSettings: {
              approvalPolicy: "on-request",
              approvalsReviewer: "user",
              sandboxPolicy: { type: "readOnly" },
            },
          },
        });
      }
      server.emit("notification", {
        method: "turn/completed",
        params: { threadId: nativeId, turn: { id: "new-turn", status: "completed" } },
      });
      await vi.waitFor(async () => expect(await f.live()).toMatchObject({ status: "idle" }));
      await f.web.closeAsync();
      const stored = readManagedRecord(f.root, f.summary.id);
      if (scenario === "different effective policy")
        expect(stored?.snapshot).not.toHaveProperty("confirmedTurnPolicy");
      else
        expect(stored).toMatchObject({
          snapshot: {
            confirmedTurnPolicy: {
              policyId: "full-access-on-request",
              version: expect.any(String),
            },
          },
        });
      if (scenario === "changed rollout")
        writeFileSync(f.compressedTranscript, zstdCompressSync(rollout + "\n"));
      const web = new WebReadRequests(f.store, f.readers, f.root, () => 0n, {
        HOME: f.root,
        CODEX_HOME: f.home,
        PATH: f.bin,
      });
      cleanups.push(() => web.closeAsync());
      const lead = new OrchestrationService(
        f.root,
        "fixture-restarted",
        {
          live: (sessionId) =>
            web.request({ operation: "live", sessionId, experimentalEnabled: true }),
          control: (request) => web.managedControl(request),
          events: async () => [],
          session: (sessionId) =>
            sessionId === f.summary.id
              ? { agent: "codex", workspaceId: "workspace", title: null }
              : null,
          managed: async () => true,
          workspaces: () => [{ id: "workspace", name: "Fixture" }],
        },
        (id) => id === "project-agent",
        () => false,
      );
      cleanups.push(() => lead.close());
      await lead.assignWorkers({
        sessionId: "project-agent",
        deviceId: "fixture",
        workspaceId: "workspace",
        workers: [f.summary.id],
      });
      if (scenario !== "unchanged") {
        expect(
          await web.managedSettingsState({
            operation: "settings-state",
            sessionId: f.summary.id,
          }),
        ).toMatchObject({ settings: { current: { policyId: null } } });
      }
      const sent = await lead.call("project-agent", "worker_send", {
        worker: "worker-1",
        text: "Continue",
      });
      expect(JSON.parse(sent.text), sent.text).toMatchObject({
        accepted: scenario === "unchanged",
      });
      const starts = f.requests.filter(({ method }) => method === "turn/start");
      expect(starts).toHaveLength(scenario === "unchanged" ? 2 : 1);
      expect(starts.at(-1)?.params).toMatchObject({
        sandboxPolicy: { type: "dangerFullAccess" },
      });
    },
  );

  it("offers execution policy without waiting for the cold model catalog", async () => {
    const invalidated = vi.fn();
    const f = fixture(true, undefined, {}, invalidated);
    setNativePolicy(f, full);
    const models = { data: [{ model: "cold-model", isDefault: true }] };
    f.intercept((method) =>
      method === "model/list"
        ? new Promise((resolve) => setTimeout(() => resolve(models), 500))
        : undefined,
    );
    const started = performance.now();
    const [early, concurrent] = await Promise.all([settings(f), settings(f)]);
    const elapsed = performance.now() - started;
    if (process.env.AGENTKIB_MEASURE_CODEX_SETTINGS === "1")
      console.info("Cold Codex policy response (500 ms model fixture):", elapsed.toFixed(1), "ms");
    expect(elapsed).toBeLessThan(400);
    expect(early).toMatchObject({
      available: true,
      policies: expect.arrayContaining([expect.objectContaining({ id: "full-access-on-request" })]),
    });
    expect(early).toHaveProperty("settings.writable.policy", true);
    expect(concurrent).toEqual(early);
    expect(f.servers).toHaveLength(1);
    await vi.waitFor(
      () => {
        expect(invalidated).toHaveBeenCalledWith(f.summary.id, "invalidate", {
          domains: ["settings"],
        });
      },
      { timeout: 2_000 },
    );
    expect(await settings(f)).toMatchObject({ models: [{ id: "cold-model" }] });
    expect(f.servers).toHaveLength(1);
    expect(f.servers[0]?.closed).toBe(true);
    expect(f.methods.filter((method) => method === "model/list")).toHaveLength(1);
    expect(f.methods).not.toContain("thread/resume");
  });

  it("rechecks writer ownership for the execution policy as soon as Desktop exits", async () => {
    const f = fixture(true);
    setNativePolicy(f, full);
    const writerLocks = path.join(f.home, "thread-writer-locks");
    mkdirSync(writerLocks, { recursive: true });
    const release = acquirePortableFileLease(path.join(writerLocks, nativeId + ".lock"));
    try {
      expect(await settings(f)).toMatchObject({ available: false, reason: "codex-owner-busy" });
    } finally {
      release();
    }
    expect(await settings(f)).toMatchObject({
      available: true,
      settings: { current: { policyId: "full-access-on-request" }, writable: { policy: true } },
    });
  });
});

describe("Codex Plan mode", () => {
  async function control(
    f: ReturnType<typeof fixture>,
    operation: "send" | "settings",
    fields: Record<string, unknown> = {},
  ) {
    const state = await f.live();
    return f.web.managedControl({
      operation,
      sessionId: f.summary.id,
      requestId: randomUUID(),
      deviceId: "fixture",
      runtimeBootId: state.runtimeBootId,
      expectedRevision: state.revision,
      experimentalEnabled: true,
      ...(operation === "send" ? { text: "Plan this" } : {}),
      ...fields,
    });
  }
  const settingsState = (f: ReturnType<typeof fixture>) =>
    f.web.managedSettingsState({ operation: "settings-state", sessionId: f.summary.id }) as Promise<
      Record<string, any>
    >;

  it("reopens an idle managed thread on the replacement login before validating the next model", async () => {
    const f = fixture();
    const auth = path.join(f.home, "auth.json");
    writeFileSync(auth, "synthetic first login");
    expect(await f.send()).toMatchObject({ accepted: true });
    const original = f.servers.at(-1)!;
    original.complete();
    const old = await f.live();
    expect(old.status).toBe("idle");
    f.intercept((method, _params, server) =>
      method === "model/list" && server !== original
        ? { data: [{ model: "second-account-model", isDefault: true }] }
        : undefined,
    );
    writeFileSync(auth, "synthetic replacement login");

    expect(await settingsState(f)).toMatchObject({
      models: [{ id: "second-account-model" }],
    });
    expect(original.closed).toBe(true);
    expect(Number((await f.live()).revision)).toBeGreaterThan(Number(old.revision));
    expect(readManagedRecord(f.root, f.summary.id)).toMatchObject({
      released: false,
      native_id: nativeId,
    });
    expect(
      await control(f, "settings", { model: "second-account-model", effort: null }),
    ).toMatchObject({
      accepted: true,
    });
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
    expect(await control(f, "send")).toMatchObject({ accepted: true });
    expect(f.requests.findLast(({ method }) => method === "turn/start")?.params).toMatchObject({
      threadId: nativeId,
      model: "second-account-model",
    });
  });

  it.each(["running", "native queue"] as const)(
    "keeps existing Codex work alive during a login replacement (%s)",
    async (work) => {
      const f = fixture();
      const auth = path.join(f.home, "auth.json");
      writeFileSync(auth, "synthetic first login");
      expect(await f.send()).toMatchObject({ accepted: true });
      const original = f.servers.at(-1)!;
      let queued = work === "native queue";
      f.intercept((method, _params, server) => {
        if (server === original && method === "thread/queue/list" && queued)
          return { data: [{ id: "old-accepted-item" }], nextCursor: null };
        return undefined;
      });
      if (queued) {
        original.complete();
        expect(await f.live()).toMatchObject({ status: "idle" });
      }
      writeFileSync(auth, "synthetic replacement login");

      expect(await settingsState(f)).toMatchObject({
        available: false,
        reason: "session-retiring",
      });
      expect(original.connected).toBe(true);
      await expect(control(f, "settings", { model: "model-a" })).resolves.toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "session-retiring",
      });
      expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);

      if (work === "running") {
        original.complete();
        expect(await f.live()).toMatchObject({ status: "idle" });
      }
      queued = false;
      expect(await settingsState(f)).toMatchObject({ available: true });
      expect(original.closed).toBe(true);
      expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
    },
  );

  it.each(["agentkib/0.167.0", null])(
    "checks the old queue again before retiring a runner with an unreadable startup queue (%s)",
    async (release) => {
      const f = fixture();
      f.setServerUserAgent(release);
      const auth = path.join(f.home, "auth.json");
      writeFileSync(auth, "synthetic first login");
      let queueReads = 0;
      let queued = true;
      f.intercept((method) => {
        if (method !== "thread/queue/list") return;
        ++queueReads;
        if (queueReads === 1) return new Error("temporary queue list failure");
        return { data: queued ? [{ id: "original-user-item" }] : [], nextCursor: null };
      });
      expect(await f.send()).toMatchObject({ accepted: true });
      const original = f.servers.at(-1)!;
      original.complete();
      expect(await f.live()).toMatchObject({ status: "idle" });

      writeFileSync(auth, "synthetic replacement login");
      expect(await settingsState(f)).toMatchObject({
        available: false,
        reason: "session-retiring",
      });
      expect(original.connected).toBe(true);
      expect(queueReads).toBeGreaterThan(1);

      queued = false;
      expect(await settingsState(f)).toMatchObject({ available: true });
      expect(original.closed).toBe(true);
    },
  );

  it("retires a verified 0.147.0 runner without a native queue", async () => {
    const f = fixture();
    f.setServerUserAgent("agentkib/0.147.0");
    const auth = path.join(f.home, "auth.json");
    writeFileSync(auth, "synthetic first login");
    let queueReads = 0;
    f.intercept((method) => {
      if (method !== "thread/queue/list") return;
      ++queueReads;
      return new Error("unsupported queue method");
    });
    expect(await f.send()).toMatchObject({ accepted: true });
    const original = f.servers.at(-1)!;
    original.complete();
    expect(await f.live()).toMatchObject({ status: "idle" });

    writeFileSync(auth, "synthetic replacement login");
    expect(await settingsState(f)).toMatchObject({ available: true });
    expect(original.closed).toBe(true);
    expect(queueReads).toBe(1);
  });

  it.each(["before enqueue", "before native write"] as const)(
    "rejects the first native queue add when credentials change %s",
    async (when) => {
      const f = fixture();
      const auth = path.join(f.home, "auth.json");
      writeFileSync(auth, "synthetic first login");
      expect(await f.send()).toMatchObject({ accepted: true });
      const original = f.servers.at(-1)!;
      const state = await f.live();
      const replaceLogin = () => writeFileSync(auth, "synthetic replacement login");
      if (when === "before enqueue") replaceLogin();
      else
        f.beforeNativeDispatch(async (method) => {
          if (method === "thread/queue/add") replaceLogin();
        });
      const requestId = randomUUID();
      expect(await f.sendWithState(state, { operation: "queue-add", requestId })).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        error: "account_unavailable",
      });
      expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
        status: "not-dispatched",
      });
      expect(f.methods).not.toContain("thread/queue/add");
      expect(original.connected).toBe(true);
    },
  );

  it("refuses a settings write if the login changes while the resident model list is in flight", async () => {
    const f = fixture();
    const auth = path.join(f.home, "auth.json");
    writeFileSync(auth, "synthetic first login");
    expect(await f.send()).toMatchObject({ accepted: true });
    const entered = Promise.withResolvers<void>();
    const models = Promise.withResolvers<unknown>();
    f.intercept((method) => {
      if (method !== "model/list") return;
      entered.resolve();
      return models.promise;
    });
    const pending = control(f, "settings", { model: "model-b" });
    await entered.promise;
    writeFileSync(auth, "synthetic replacement login");
    models.resolve({ data: [{ model: "model-b", isDefault: true }] });
    expect(await pending).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      error: "session-retiring",
    });
    expect(readManagedRecord(f.root, f.summary.id)?.model).toBe("model-a");
  });

  it("does not reuse a cached cold catalog after the login file changes", async () => {
    const f = fixture();
    const auth = path.join(f.home, "auth.json");
    writeFileSync(auth, "synthetic first login");
    expect(await settingsState(f)).toMatchObject({ models: [{ id: "model-a" }] });
    f.setModels([{ model: "second-account-model", isDefault: true }]);
    writeFileSync(auth, "synthetic replacement login");
    expect(await settingsState(f)).toMatchObject({ models: [{ id: "second-account-model" }] });
    expect(f.methods).not.toContain("thread/resume");
    expect(f.methods).not.toContain("turn/start");
  });

  it.each<[string, Record<string, unknown>]>([
    [
      "model, effort, Fast and Plan",
      { model: "model-b", effort: "high", serviceTier: "priority", mode: "plan" },
    ],
    ["effort", { effort: "high" }],
    ["Fast", { serviceTier: "priority" }],
    ["Plan", { mode: "plan" }],
    ["mode clear", { mode: null }],
  ])(
    "stages a policy with %s without claiming the native writer until send",
    async (_name, fields) => {
      const f = fixture();
      f.setModels([
        {
          model: "model-a",
          isDefault: true,
          supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
          serviceTiers: [{ id: "priority", name: "Fast" }],
        },
        {
          model: "model-b",
          supportedReasoningEfforts: [{ reasoningEffort: "high" }],
          serviceTiers: [{ id: "priority", name: "Fast" }],
        },
      ]);
      f.setFailure(new Error("must not claim the native writer while saving settings"));
      const state = await f.live();
      const requestId = randomUUID();
      const change = {
        operation: "settings",
        sessionId: f.summary.id,
        requestId,
        deviceId: "fixture",
        runtimeBootId: state.runtimeBootId,
        expectedRevision: state.revision,
        experimentalEnabled: true,
        policyId: "full-access-on-request",
        ...fields,
      };
      const saved = await f.web.managedControl(change);
      expect(saved).toMatchObject({ accepted: true, requestId, appliesTo: "next-turn" });
      expect(await f.web.managedControl(change)).toEqual(saved);
      await expect(
        f.web.managedControl({ ...change, policyId: "workspace-write-on-request" }),
      ).rejects.toThrow("request-id-reused-with-different-input");
      expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
        status: "accepted",
        sessionId: f.summary.id,
        operation: "settings",
        ack: saved,
      });
      expect(readManagedRecord(f.root, f.summary.id)).toMatchObject({
        policy_id: "full-access-on-request",
        released: true,
        ...(fields.model !== undefined ? { model: fields.model } : {}),
        ...(fields.effort !== undefined ? { effort: fields.effort } : {}),
        ...(fields.serviceTier !== undefined ? { service_tier: fields.serviceTier } : {}),
        ...(fields.mode !== undefined ? { mode: fields.mode } : {}),
        snapshot: { settingsStaged: true, revision: state.revision + 1 },
      });
      expect(commandOperations(f.root, f.summary.id)).toEqual(["settings"]);
      expect(readUnknownManagedCommands(f.root, f.summary.id)).toEqual([]);
      for (const method of ["thread/resume", "thread/start", "turn/start"])
        expect(f.methods).not.toContain(method);
      expect(f.follower).not.toHaveBeenCalled();
      await expect(
        f.web.managedControl({ ...change, policyId: "workspace-write-on-request" }),
      ).rejects.toThrow("request-id-reused-with-different-input");

      f.setFailure(undefined);
      expect(await f.send()).toMatchObject({ accepted: true });
      expect(f.requests.find(({ method }) => method === "thread/resume")?.params).toMatchObject({
        threadId: nativeId,
        approvalPolicy: "never",
        sandbox: "danger-full-access",
      });
      expect(f.requests.find(({ method }) => method === "turn/start")?.params).toMatchObject({
        model: fields.model ?? "model-a",
        ...(fields.effort !== undefined ? { effort: fields.effort } : {}),
        ...(fields.serviceTier !== undefined ? { serviceTier: fields.serviceTier } : {}),
        ...(fields.mode ? { collaborationMode: { mode: fields.mode } } : {}),
      });
      expect(commandOperations(f.root, f.summary.id)).toEqual(["settings", "send"]);
    },
  );

  it("uses the live Codex settings watermark at the Web gateway and the native write boundary", async () => {
    const f = fixture();
    expect(await control(f, "send")).toMatchObject({ accepted: true });
    const server = f.servers.at(-1)!;
    server.complete();
    const form = await settingsState(f);
    const target = { sessionId: f.summary.id, workspaceId: f.summary.workspace_id };
    const executionMode = "codex-managed";
    expect(form).toMatchObject({
      ...target,
      executionMode,
      runtimeBootId: (await f.live()).runtimeBootId,
    });
    expect(Number.isSafeInteger(form.settingsRevisionFloor)).toBe(true);
    expect(form.settingsRevisionFloor).toBeLessThanOrEqual(form.revision);
    const gateway = (snapshot: SessionActionSnapshot, expectedRevision: number) =>
      validateSessionActionSnapshot(
        { ...target, operation: "settings", body: { expectedRevision } },
        snapshot,
        { available: true },
        executionMode,
      );
    const updateUsage = (totalTokens: number) =>
      server.emit("notification", {
        method: "thread/tokenUsage/updated",
        params: { threadId: nativeId, tokenUsage: { total: { totalTokens } } },
      });
    updateUsage(10);
    const observed = (await settingsState(f)) as SessionActionSnapshot;
    expect(observed.revision).toBeGreaterThan(form.revision);
    expect(observed.settingsRevisionFloor).toBe(form.settingsRevisionFloor);
    expect(() => gateway(observed, form.revision)).not.toThrow();
    expect(
      validateEmbeddedControl({
        sessionId: target.sessionId,
        executionMode,
        request: {
          operation: "settings",
          legacyCodex: false,
          settings: { body: { expectedRevision: form.revision, mode: "plan" }, state: observed },
        },
        verified: {},
        fullAccess: true,
      }),
    ).toMatchObject({ result: { settings: { mode: "plan" } } });
    await expect(control(f, "send", { expectedRevision: form.revision })).rejects.toThrow(
      "stale-or-disabled-control",
    );
    f.intercept((method) => {
      if (method === "model/list") updateUsage(20);
    });

    await expect(
      control(f, "settings", { expectedRevision: form.revision, mode: "plan" }),
    ).resolves.toMatchObject({ accepted: true });
    const saved = await settingsState(f);
    expect(saved.settings).toMatchObject({ selected: { mode: "plan" } });
    expect(saved.revision).toBeGreaterThan(observed.revision);
    expect(await f.live()).toMatchObject({ tokenUsage: { total: { totalTokens: 20 } } });

    f.intercept(() => undefined);
    server.emit("notification", {
      method: "thread/settings/updated",
      params: { threadId: nativeId, threadSettings: { model: "model-b" } },
    });
    const changed = (await settingsState(f)) as SessionActionSnapshot;
    expect(changed.settingsRevisionFloor).toBeGreaterThan(saved.revision);
    expect(() => gateway(changed, saved.revision)).toThrow(REMOTE_ERROR_CODES.staleState);
  });

  it("rejects Codex settings when the runtime changes settings during final admission", async () => {
    const f = fixture();
    expect(await control(f, "send")).toMatchObject({ accepted: true });
    const server = f.servers.at(-1)!;
    server.complete();
    const form = await settingsState(f);
    f.intercept((method) => {
      if (method === "model/list")
        server.emit("notification", {
          method: "thread/settings/updated",
          params: { threadId: nativeId, threadSettings: { model: "model-b" } },
        });
    });

    await expect(
      control(f, "settings", { expectedRevision: form.revision, mode: "plan" }),
    ).resolves.toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
    expect(readManagedRecord(f.root, f.summary.id)).toMatchObject({
      mode: null,
      native_settings: { model: "model-b" },
    });
  });

  it.each(["settings", "turn", "owner", "target"] as const)(
    "rejects a Codex settings form after a substantive %s change",
    async (change) => {
      const f = fixture();
      expect(await control(f, "send")).toMatchObject({ accepted: true });
      const server = f.servers.at(-1)!;
      server.complete();
      const form = await settingsState(f);
      if (change === "settings") {
        server.emit("notification", {
          method: "thread/settings/updated",
          params: { threadId: nativeId, threadSettings: { model: "model-b" } },
        });
      } else if (change === "turn") {
        const turn = { id: "next-native-turn", status: "inProgress" };
        f.intercept((method) => (method === "turn/start" ? { turn } : undefined));
        expect(await control(f, "send")).toMatchObject({ accepted: true });
        server.complete({ id: turn.id });
      } else {
        const record = readManagedRecord(f.root, f.summary.id)!;
        if (change === "owner") saveManagedRecord(f.root, { ...record, released: true });
        else saveManagedRecord(f.root, { ...record, native_id: forkId });
      }
      let rejected: unknown;
      try {
        rejected = await control(f, "settings", { expectedRevision: form.revision, mode: "plan" });
      } catch (error) {
        rejected = error;
      }
      if (rejected instanceof Error)
        expect(rejected.message).toMatch(
          /stale-or-disabled-control|native-session-unconfirmed|session-unavailable/,
        );
      else expect(rejected).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
      expect(readManagedRecord(f.root, f.summary.id)).toMatchObject({ mode: null });
    },
  );

  it("rolls back an attached Plan change when storing its accepted receipt fails", async () => {
    const f = fixture();
    expect(await control(f, "send")).toMatchObject({ accepted: true });
    f.servers.at(-1)!.complete();
    const before = await f.live();
    expect(before).toMatchObject({ status: "idle", settings: { selected: { mode: null } } });
    const requestId = randomUUID();
    const database = openManagedLedger(f.root)!;
    try {
      database.exec(`
        CREATE TRIGGER refuse_accepted_setting BEFORE UPDATE OF result ON managed_commands
        WHEN json_extract(OLD.evidence, '$.operation') = 'settings'
          AND json_extract(NEW.result, '$.accepted') = 1
        BEGIN
          SELECT RAISE(ABORT, 'fixture receipt failure');
        END;
      `);
      expect(await control(f, "settings", { mode: "plan", requestId })).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
      });
      expect(readManagedRecord(f.root, f.summary.id)).toMatchObject({
        mode: null,
        snapshot: { revision: before.revision },
      });
      expect(await f.live()).toMatchObject({
        revision: before.revision,
        status: "idle",
        settings: { selected: { mode: null } },
      });
      expect(readUnknownManagedCommands(f.root, f.summary.id)).toEqual([]);
      expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
        status: "not-dispatched",
      });
    } finally {
      database.exec("DROP TRIGGER IF EXISTS refuse_accepted_setting");
      database.close();
    }
    expect(await control(f, "settings", { mode: "plan" })).toMatchObject({ accepted: true });
    expect((await settingsState(f)).settings).toMatchObject({ selected: { mode: "plan" } });
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
  });

  it("saves a new model, effort and policy during a turn for the next send", async () => {
    const f = fixture();
    f.setModels([
      {
        model: "model-a",
        isDefault: true,
        supportedReasoningEfforts: [{ reasoningEffort: "low" }],
      },
      { model: "model-b", supportedReasoningEfforts: [{ reasoningEffort: "high" }] },
    ]);
    expect(await control(f, "send")).toMatchObject({ accepted: true });
    const running = await f.live();
    expect(running.status).toBe("running");
    expect(
      await f.web.managedQuery({
        operation: "capabilities",
        sessionId: f.summary.id,
        experimentalEnabled: true,
      }),
    ).toMatchObject({ features: { settings: { available: true } } });

    const requestId = randomUUID();
    const result = await control(f, "settings", {
      requestId,
      model: "model-b",
      effort: "high",
      policyId: "workspace-write-auto-review",
    });
    expect(result).toMatchObject({ accepted: true, appliesTo: "next-turn" });
    expect(await f.live()).toMatchObject({ status: "running", turnId: running.turnId });
    expect((await settingsState(f)).settings).toMatchObject({
      selected: { model: "model-b", effort: "high", policyId: "workspace-write-auto-review" },
    });
    expect(f.methods).not.toContain("thread/settings/update");
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);

    f.servers.at(-1)!.complete();
    expect(await control(f, "send")).toMatchObject({ accepted: true });
    expect(f.requests.filter(({ method }) => method === "turn/start").at(-1)?.params).toMatchObject(
      {
        model: "model-b",
        effort: "high",
        approvalsReviewer: "auto_review",
      },
    );
  });

  it("returns the same settings revision and Plan selection after a delayed catalog read", async () => {
    const f = fixture();
    expect(await control(f, "send")).toMatchObject({ accepted: true });
    f.servers.at(-1)!.complete();
    expect(await f.live()).toMatchObject({ status: "idle" });
    const entered = Promise.withResolvers<void>();
    const catalog = Promise.withResolvers<unknown>();
    let delayNextCatalog = true;
    f.intercept((method) => {
      if (method !== "model/list" || !delayNextCatalog) return;
      delayNextCatalog = false;
      entered.resolve();
      return catalog.promise;
    });
    const pending = settingsState(f);
    let revision: unknown;
    try {
      await entered.promise;
      expect(await control(f, "settings", { mode: "plan" })).toMatchObject({ accepted: true });
      const live = await f.live();
      expect(live).toMatchObject({ settings: { selected: { mode: "plan" } } });
      revision = live.revision;
    } finally {
      catalog.resolve({ data: [{ model: "model-a", isDefault: true }] });
    }
    expect(await pending).toMatchObject({ revision, settings: { selected: { mode: "plan" } } });
  });

  it("clears only explicit Fast and incompatible effort selections", async () => {
    const f = fixture();
    f.setModels([
      {
        model: "model-a",
        isDefault: true,
        supportedReasoningEfforts: [{ reasoningEffort: "low" }],
        serviceTiers: [{ id: "fast" }],
      },
      { model: "model-b", supportedReasoningEfforts: [], serviceTiers: [] },
    ]);
    expect(
      await control(f, "settings", {
        model: "model-a",
        effort: "low",
        serviceTier: "fast",
        policyId: "full-access-on-request",
        mode: "plan",
      }),
    ).toMatchObject({ accepted: true });
    expect(await control(f, "settings", { serviceTier: null })).toMatchObject({ accepted: true });
    expect(readManagedRecord(f.root, f.summary.id)).toMatchObject({
      model: "model-a",
      effort: "low",
      service_tier: null,
      policy_id: "full-access-on-request",
      mode: "plan",
    });
    expect(await control(f, "settings", { model: "model-b", effort: null })).toMatchObject({
      accepted: true,
    });
    expect(readManagedRecord(f.root, f.summary.id)).toMatchObject({
      model: "model-b",
      effort: null,
      service_tier: null,
      policy_id: "full-access-on-request",
      mode: "plan",
    });
  });

  it.each(["default", "plan"] as const)(
    "clears Fast and inherited effort on the next turn without changing native %s mode",
    async (mode) => {
      const f = fixture();
      f.setModels([
        {
          model: "model-a",
          isDefault: true,
          supportedReasoningEfforts: [{ reasoningEffort: "low" }],
          serviceTiers: [{ id: "priority", name: "Fast" }],
        },
        { model: "model-b", supportedReasoningEfforts: [], serviceTiers: [] },
      ]);
      expect(
        await control(f, "settings", {
          model: "model-a",
          effort: "low",
          serviceTier: "priority",
          ...(mode === "plan" ? { mode } : {}),
        }),
      ).toMatchObject({ accepted: true });
      expect(await control(f, "send")).toMatchObject({ accepted: true });
      expect(
        f.requests.filter((item) => item.method === "turn/start").at(-1)?.params,
      ).toMatchObject({ serviceTier: "priority", effort: "low" });
      const acknowledge = (model: string, effort: string | null, serviceTier: string) => {
        f.servers.at(-1)!.emit("notification", {
          method: "thread/settings/updated",
          params: {
            threadId: nativeId,
            threadSettings: {
              model,
              effort,
              serviceTier,
              cwd: f.workspace,
              approvalPolicy: "on-request",
              approvalsReviewer: "user",
              sandboxPolicy: {
                type: "workspaceWrite",
                writableRoots: [f.workspace],
                networkAccess: false,
              },
              collaborationMode: {
                mode,
                settings: { model, reasoning_effort: effort, developer_instructions: null },
              },
            },
          },
        });
      };
      acknowledge("model-a", "low", "priority");
      await vi.waitFor(async () =>
        expect((await settingsState(f)).settings.applicationStatus).toBe("confirmed"),
      );
      f.servers.at(-1)!.complete();
      await vi.waitFor(async () => expect((await f.live()).status).toBe("idle"));
      expect(
        await control(f, "settings", { model: "model-b", effort: null, serviceTier: null }),
      ).toMatchObject({ accepted: true });
      expect(await control(f, "send")).toMatchObject({ accepted: true });
      expect(
        f.requests.filter((item) => item.method === "turn/start").at(-1)?.params,
      ).toMatchObject({
        model: "model-b",
        serviceTier: null,
        approvalPolicy: "on-request",
        collaborationMode: { mode, settings: { model: "model-b", reasoning_effort: null } },
      });
      expect(readManagedRecord(f.root, f.summary.id)).toMatchObject({
        mode: mode === "plan" ? "plan" : null,
      });
      acknowledge("model-b", null, "default");
      await vi.waitFor(async () =>
        expect((await settingsState(f)).settings).toMatchObject({
          selected: { model: "model-b", effort: null, serviceTier: null },
          current: { model: "model-b", effort: null, serviceTier: null, mode },
          applicationStatus: "confirmed",
        }),
      );
    },
  );

  it("does not save an effort clear when the native mode cannot be verified", async () => {
    const f = fixture();
    expect(await f.send()).toMatchObject({ accepted: true });
    f.servers.at(-1)!.complete();
    await vi.waitFor(async () => expect((await f.live()).status).toBe("idle"));
    expect(await control(f, "settings", { model: "model-a", effort: "low" })).toMatchObject({
      accepted: true,
    });
    f.servers.at(-1)!.emit("notification", {
      method: "thread/settings/updated",
      params: {
        threadId: nativeId,
        threadSettings: {
          model: "model-a",
          effort: "low",
          serviceTier: null,
          collaborationMode: null,
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          sandboxPolicy: {
            type: "workspaceWrite",
            writableRoots: [f.workspace],
            networkAccess: false,
          },
        },
      },
    });
    await vi.waitFor(async () =>
      expect((await settingsState(f)).settings.current.effort).toBe("low"),
    );
    expect(await control(f, "settings", { effort: null })).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
    });
    expect(readManagedRecord(f.root, f.summary.id)?.effort).toBe("low");
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
  });

  it("preserves pending clears across a restart instead of restoring inherited native settings", async () => {
    const f = fixture();
    expect(await control(f, "settings", { model: "model-a", effort: "low" })).toMatchObject({
      accepted: true,
    });
    await f.web.closeAsync();
    const record = readManagedRecord(f.root, f.summary.id)!;
    const collaborationMode = {
      mode: "default",
      settings: { model: "model-a", reasoning_effort: "low", developer_instructions: null },
    };
    saveManagedRecord(f.root, {
      ...record,
      effort: null,
      service_tier: null,
      native_settings: {
        ...record.native_settings,
        effort: "low",
        serviceTier: "priority",
        collaborationMode,
      },
    });
    f.setPolicyReply({ reasoningEffort: "low", serviceTier: "default", collaborationMode });
    const restarted = new WebReadRequests(f.store, f.readers, f.root, () => 0n, {
      CODEX_HOME: f.home,
      HOME: f.root,
      PATH: f.bin,
    });
    cleanups.push(() => restarted.closeAsync());
    const state = await restarted.request({
      operation: "live",
      sessionId: f.summary.id,
      experimentalEnabled: true,
    });
    expect(
      await restarted.managedControl({
        operation: "send",
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: state.runtimeBootId,
        expectedRevision: state.revision,
        experimentalEnabled: true,
        text: "Continue after clear",
      }),
    ).toMatchObject({ accepted: true });
    expect(
      f.requests.filter((item) => item.method === "thread/resume").at(-1)?.params,
    ).toMatchObject({ serviceTier: null });
    expect(f.requests.filter((item) => item.method === "turn/start").at(-1)?.params).toMatchObject({
      serviceTier: null,
      collaborationMode: { mode: "default", settings: { reasoning_effort: null } },
    });
    expect(readManagedRecord(f.root, f.summary.id)).toMatchObject({
      effort: null,
      service_tier: null,
      mode: null,
    });
  });

  it("offers the native presets, sends the turn in Plan, and confirms it from the CLI", async () => {
    const f = fixture();
    f.setModels([
      {
        model: "model-a",
        isDefault: true,
        supportedReasoningEfforts: [{ reasoningEffort: "low" }],
        serviceTiers: [{ id: "priority", name: "Fast" }],
      },
    ]);
    // Before any runner: read with a metadata-only reader.
    const inactive = await settingsState(f);
    expect(inactive.collaborationModes).toEqual([
      { id: "plan", name: "Plan" },
      { id: "default", name: "Default" },
    ]);
    expect(inactive.settings.writable.mode).toEqual({ available: true });
    const requestId = randomUUID();
    const staged = await control(f, "settings", { mode: "plan", requestId });
    expect(staged).toMatchObject({ accepted: true, appliesTo: "next-turn", requestId });
    expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
      status: "accepted",
      sessionId: f.summary.id,
      operation: "settings",
      ack: staged,
    });
    expect((await settingsState(f)).settings).toMatchObject({
      selected: { mode: "plan" },
      current: { mode: null },
      applicationStatus: "pending",
    });
    expect(await f.live()).toMatchObject({
      status: "idle",
      executionLocation: null,
      sendEnabled: true,
    });
    expect(f.methods).not.toContain("thread/resume");
    expect(f.methods).not.toContain("thread/start");
    expect(f.methods).not.toContain("turn/start");

    f.setPolicyReply({ reasoningEffort: "low", serviceTier: "priority" });
    expect(await control(f, "send")).toMatchObject({ accepted: true });
    expect(f.methods.filter((method) => method === "thread/resume")).toHaveLength(1);
    expect(f.requests.find(({ method }) => method === "turn/start")?.params).toMatchObject({
      model: "model-a",
      effort: "low",
      serviceTier: "priority",
      collaborationMode: {
        mode: "plan",
        // Null asks Codex for its own Plan instructions; AgentKib never copies them.
        settings: { model: "model-a", reasoning_effort: "low", developer_instructions: null },
      },
    });
    expect((await settingsState(f)).settings).toMatchObject({
      selected: { mode: "plan" },
      current: { mode: null },
      applicationStatus: "pending",
    });
    // CLI 0.163.0 reports the applied mode before turn/started.
    f.servers.at(-1)!.emit("notification", {
      method: "thread/settings/updated",
      params: {
        threadId: nativeId,
        threadSettings: {
          model: "model-a",
          modelProvider: "openai",
          effort: "low",
          serviceTier: "priority",
          cwd: f.workspace,
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          sandboxPolicy: {
            type: "workspaceWrite",
            writableRoots: [f.workspace],
            networkAccess: false,
          },
          collaborationMode: {
            mode: "plan",
            settings: { model: "model-a", reasoning_effort: "low", developer_instructions: "…" },
          },
        },
      },
    });
    await vi.waitFor(async () =>
      expect((await settingsState(f)).settings).toMatchObject({
        current: { mode: "plan" },
        applicationStatus: "confirmed",
      }),
    );
    f.servers.at(-1)!.complete();
    const active = await settingsState(f);
    expect(active.collaborationModes).toHaveLength(2);
    expect(active.settings.writable.mode).toEqual({ available: true });
    expect(await control(f, "settings", { mode: "default" })).toMatchObject({ accepted: true });
    expect(await control(f, "send")).toMatchObject({ accepted: true });
    expect(f.requests.filter(({ method }) => method === "turn/start").at(-1)?.params).toMatchObject(
      { collaborationMode: { mode: "default" } },
    );
  });

  it.each([
    ["a CLI without presets", new Error("Method not found")],
    ["a catalog without Default", { data: [{ name: "Plan", mode: "plan" }] }],
    ["an unknown mode only", { data: [{ name: "Pair", mode: "pair_programming" }] }],
  ])("keeps Plan unavailable for %s", async (_name, catalog) => {
    const f = fixture();
    f.setCollaborationModes(catalog);
    const inactive = await settingsState(f);
    expect(inactive.collaborationModes).toEqual([]);
    expect(inactive.settings.writable.mode).toEqual({
      available: false,
      reason: "native-collaboration-modes-unavailable",
    });
    // Models stay readable, and the session still starts.
    expect(inactive.models).toHaveLength(1);
    expect(await control(f, "settings", { mode: "plan" })).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "native-collaboration-modes-unavailable",
    });
    expect(f.methods).not.toContain("thread/resume");
    expect(f.methods).not.toContain("thread/start");
    expect(f.methods).not.toContain("turn/start");
    expect(readManagedRecord(f.root, f.summary.id)).toBeNull();
    expect(await control(f, "send")).toMatchObject({ accepted: true });
    expect(f.requests.find(({ method }) => method === "turn/start")?.params).not.toHaveProperty(
      "collaborationMode",
    );
  });

  it("keeps already staged model settings when Plan is selected before the first send", async () => {
    const f = fixture();
    f.setModels([
      { model: "model-a", isDefault: true },
      {
        model: "model-b",
        supportedReasoningEfforts: [{ reasoningEffort: "high" }],
        serviceTiers: [{ id: "priority", name: "Fast" }],
      },
    ]);
    expect(
      await control(f, "settings", { model: "model-b", effort: "high", serviceTier: "priority" }),
    ).toMatchObject({ accepted: true, appliesTo: "next-turn" });
    expect(await control(f, "settings", { mode: "plan" })).toMatchObject({
      accepted: true,
      appliesTo: "next-turn",
    });
    expect(f.methods).not.toContain("thread/resume");
    expect(f.methods).not.toContain("turn/start");
    expect((await settingsState(f)).settings).toMatchObject({
      selected: { model: "model-b", effort: "high", serviceTier: "priority", mode: "plan" },
    });
    expect(await control(f, "send")).toMatchObject({ accepted: true });
    expect(f.requests.find(({ method }) => method === "turn/start")?.params).toMatchObject({
      model: "model-b",
      effort: "high",
      serviceTier: "priority",
      collaborationMode: {
        mode: "plan",
        settings: { model: "model-b", reasoning_effort: "high" },
      },
    });
  });

  it("does not send a normal turn when Codex stops offering Plan after staging", async () => {
    const f = fixture();
    expect(await control(f, "settings", { mode: "plan" })).toMatchObject({
      accepted: true,
      appliesTo: "next-turn",
    });
    f.setCollaborationModes(new Error("Method not found"));
    expect(await control(f, "send")).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      error: "native-collaboration-modes-unavailable",
    });
    expect(f.methods).not.toContain("turn/start");
    expect(readUnknownManagedCommands(f.root, f.summary.id)).toEqual([]);

    const readsBeforeClear = f.methods.length;
    let modelUnavailable = true;
    f.intercept((method) =>
      method === "model/list" && modelUnavailable ? new Error("model list unavailable") : undefined,
    );
    const requestId = randomUUID();
    expect(await control(f, "settings", { mode: null, requestId })).toMatchObject({
      accepted: true,
      appliesTo: "next-turn",
    });
    expect(f.methods.slice(readsBeforeClear)).not.toContain("model/list");
    expect(f.methods.slice(readsBeforeClear)).not.toContain("collaborationMode/list");
    expect(f.methods).not.toContain("turn/start");
    expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
      status: "accepted",
    });
    modelUnavailable = false;
    expect(await control(f, "send")).toMatchObject({ accepted: true });
    const turns = f.requests.filter(({ method }) => method === "turn/start");
    expect(turns).toHaveLength(1);
    expect(turns[0]?.params).not.toHaveProperty("collaborationMode");
  });

  it("clears a staged Plan without opening a cold thread or reading catalogs", async () => {
    const f = fixture();
    expect(await control(f, "settings", { mode: "plan" })).toMatchObject({ accepted: true });
    f.setCollaborationModes(new Error("Unknown method"));
    let modelUnavailable = true;
    f.intercept((method) =>
      method === "model/list" && modelUnavailable ? new Error("model list unavailable") : undefined,
    );
    const readsBeforeClear = f.methods.length;
    expect(await control(f, "settings", { mode: null })).toMatchObject({
      accepted: true,
      appliesTo: "next-turn",
    });
    expect(readManagedRecord(f.root, f.summary.id)).toMatchObject({ mode: null });
    expect(f.methods.slice(readsBeforeClear)).not.toContain("model/list");
    expect(f.methods.slice(readsBeforeClear)).not.toContain("collaborationMode/list");
    expect(f.methods).not.toContain("thread/resume");
    expect(f.methods).not.toContain("turn/start");
    modelUnavailable = false;
    expect(await control(f, "send")).toMatchObject({ accepted: true });
    expect(f.requests.find(({ method }) => method === "turn/start")?.params).not.toHaveProperty(
      "collaborationMode",
    );
  });

  it("cannot stage Plan while another writer owns the native thread", async () => {
    const f = fixture();
    const lockDirectory = path.join(f.home, "thread-writer-locks");
    mkdirSync(lockDirectory, { recursive: true });
    cleanups.push(acquirePortableFileLease(path.join(lockDirectory, `${nativeId}.lock`)));
    const requestId = randomUUID();
    expect(await control(f, "settings", { mode: "plan", requestId })).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "codex-owner-busy",
    });
    expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
      status: "not-dispatched",
    });
    expect(readManagedRecord(f.root, f.summary.id)).toBeNull();
    expect(f.methods).not.toContain("thread/resume");
    expect(f.methods).not.toContain("turn/start");
  });
});

describe("Codex fork model recovery", () => {
  const catalog = [
    { model: "model-a", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "low" }] },
    {
      model: "source-model",
      isDefault: false,
      supportedReasoningEfforts: [{ reasoningEffort: "low" }],
    },
  ];
  async function forkResult(f: ReturnType<typeof fixture>) {
    const state = await f.live();
    return f.web.managedControl({
      operation: "fork",
      sessionId: f.summary.id,
      requestId: randomUUID(),
      deviceId: "fixture",
      runtimeBootId: state.runtimeBootId,
      expectedRevision: state.revision,
      experimentalEnabled: true,
    });
  }
  async function fork(f: ReturnType<typeof fixture>) {
    const result = await forkResult(f);
    expect(result.accepted).toBe(true);
    return result.sessionId as string;
  }
  async function action(
    f: ReturnType<typeof fixture>,
    id: string,
    operation: "send" | "settings",
    fields: Record<string, unknown> = {},
  ) {
    const state = await f.web.request({
      operation: "live",
      sessionId: id,
      experimentalEnabled: true,
    });
    return f.web.managedControl({
      operation,
      sessionId: id,
      requestId: randomUUID(),
      deviceId: "fixture",
      runtimeBootId: state.runtimeBootId,
      expectedRevision: state.revision,
      experimentalEnabled: true,
      ...(operation === "send" ? { text: "One continued message" } : {}),
      ...fields,
    });
  }

  it("inherits the verified source model and effort instead of the CLI configuration default", async () => {
    const f = fixture();
    f.setModels(catalog);
    f.setSourceSettings("source-model", "low");
    f.setConfiguredModel("configuration-only-model");
    const id = await fork(f);
    expect(f.requests.find(({ method }) => method === "thread/fork")?.params).toMatchObject({
      model: "source-model",
      config: { model_reasoning_effort: "low" },
    });
    expect(readManagedRecord(f.root, id)).toMatchObject({ model: "source-model", effort: "low" });
    expect(await action(f, id, "send")).toMatchObject({ accepted: true });
    expect(f.requests.find(({ method }) => method === "turn/start")?.params).toMatchObject({
      model: "source-model",
      effort: "low",
    });
  });

  it.each([false, true])(
    "runs the inherited unlisted model and validates explicit edits after release=%s",
    async (release) => {
      const f = fixture();
      f.setModels(catalog);
      f.setSourceSettings("unlisted-source-model", "low");
      const id = await fork(f);
      expect(readManagedRecord(f.root, id)).toMatchObject({
        model: "unlisted-source-model",
        effort: "low",
      });
      if (release)
        await f.web.managedLifecycle({
          operation: "release",
          sessionId: id,
          requestId: randomUUID(),
          deviceId: "fixture",
        });
      const explicit = await action(f, id, "settings", { model: "unlisted-source-model" });
      expect(explicit).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
      });
      expect(explicit.reason ?? explicit.error).toBe("unsupported-model");
      expect(f.methods).not.toContain("turn/start");
      expect(readUnknownManagedCommands(f.root, id)).toEqual([]);
      const requestId = randomUUID();
      expect(await action(f, id, "send", { requestId })).toMatchObject({ accepted: true });
      expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
        found: true,
        status: "accepted",
        operation: "send",
      });
      expect(f.requests.filter(({ method }) => method === "turn/start")).toEqual([
        expect.objectContaining({
          params: expect.objectContaining({ model: "unlisted-source-model", effort: "low" }),
        }),
      ]);
    },
  );

  it("resumes an inherited model when the app-server does not support the catalog", async () => {
    const f = fixture();
    f.setSourceSettings("unlisted-source-model", "low");
    const id = await fork(f);
    await f.web.managedLifecycle({
      operation: "release",
      sessionId: id,
      requestId: randomUUID(),
      deviceId: "fixture",
    });
    f.intercept((method) =>
      method === "model/list"
        ? new CodexAppServerError({ code: -32601, message: "Method not found" })
        : undefined,
    );
    expect(await action(f, id, "send")).toMatchObject({ accepted: true });
    expect(f.requests.find(({ method }) => method === "turn/start")?.params).toMatchObject({
      model: "unlisted-source-model",
      effort: "low",
    });
  });

  it.each([
    [{ model: "invented-model" }, "unsupported-model"],
    [{ model: "model-a", effort: "invented-effort" }, "unsupported-effort"],
  ] as const)("continues to validate explicit user settings %s", async (settings, error) => {
    const f = fixture();
    f.setModels(catalog);
    const id = await fork(f);
    const before = readManagedRecord(f.root, id);
    expect(await action(f, id, "settings", settings)).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      error,
    });
    expect(readManagedRecord(f.root, id)?.model).toBe(before?.model);
    expect(f.methods).not.toContain("turn/start");
  });

  it("does not create a branch with the configuration default when the source model is unavailable", async () => {
    const f = fixture();
    f.setSourceSettings(null, null);
    const rejection = await forkResult(f);
    expect(rejection).toMatchObject({
      accepted: false,
      completed: false,
      controlOutcome: "not-dispatched",
      reason: "native-model-unconfirmed",
      sessionId: f.summary.id,
      requestId: expect.any(String),
      runtimeBootId: expect.any(String),
    });
    expect(
      readControlReceipt(f.root, { requestId: rejection.requestId, deviceId: "fixture" }),
    ).toMatchObject({
      status: "not-dispatched",
      operation: "fork",
      ack: { reason: "native-model-unconfirmed" },
    });
    expect(readUnknownManagedCommands(f.root, f.summary.id)).toEqual([]);
    expect(f.methods).not.toContain("thread/fork");
  });

  it("does not inherit configuration effort when the native source effort is unconfirmed", async () => {
    const f = fixture();
    f.setSourceSettings("model-a", null);
    const rejection = await forkResult(f);
    expect(rejection).toMatchObject({
      accepted: false,
      completed: false,
      controlOutcome: "not-dispatched",
      reason: "native-effort-unconfirmed",
      sessionId: f.summary.id,
      requestId: expect.any(String),
      runtimeBootId: expect.any(String),
    });
    expect(
      readControlReceipt(f.root, { requestId: rejection.requestId, deviceId: "fixture" }),
    ).toMatchObject({
      status: "not-dispatched",
      operation: "fork",
      ack: { reason: "native-effort-unconfirmed" },
    });
    expect(readUnknownManagedCommands(f.root, f.summary.id)).toEqual([]);
    expect(f.methods).not.toContain("thread/fork");
    expect(f.methods).not.toContain("turn/start");
  });

  it("uses the source ledger's confirmed model selection when the native effort is unavailable", async () => {
    const f = fixture();
    expect(await f.send()).toMatchObject({ accepted: true });
    f.servers[0]!.complete();
    expect(
      await action(f, f.summary.id, "settings", { model: "model-a", effort: "low" }),
    ).toMatchObject({ accepted: true });
    f.setSourceSettings("model-a", null);
    const id = await fork(f);
    expect(f.requests.find(({ method }) => method === "thread/fork")?.params).toMatchObject({
      model: "model-a",
      config: { model_reasoning_effort: "low" },
    });
    expect(readManagedRecord(f.root, id)).toMatchObject({ model: "model-a", effort: "low" });
  });

  it("uses matching effective native settings when neither the current read nor selected effort is available", async () => {
    const f = fixture();
    expect(await f.send()).toMatchObject({ accepted: true });
    f.servers[0]!.complete();
    await f.web.managedLifecycle({
      operation: "release",
      sessionId: f.summary.id,
      requestId: randomUUID(),
      deviceId: "fixture",
    });
    const source = readManagedRecord(f.root, f.summary.id)!;
    const native = source.native_settings as Record<string, unknown>;
    saveManagedRecord(f.root, {
      ...source,
      effort: null,
      native_settings: { ...native, model: "model-a", effort: "low" },
    });
    f.setSourceSettings("model-a", null);
    const id = await fork(f);
    expect(readManagedRecord(f.root, id)).toMatchObject({ model: "model-a", effort: "low" });
  });

  it("does not apply ledger effort from a different model to an unconfirmed native source", async () => {
    const f = fixture();
    f.setModels(catalog);
    expect(await f.send()).toMatchObject({ accepted: true });
    f.servers[0]!.complete();
    expect(
      await action(f, f.summary.id, "settings", { model: "model-a", effort: "low" }),
    ).toMatchObject({ accepted: true });
    f.setSourceSettings("source-model", null);
    expect(await forkResult(f)).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "native-effort-unconfirmed",
    });
    expect(f.methods).not.toContain("thread/fork");
  });

  it("rejects an explicitly chosen unavailable model before creating a native thread", async () => {
    const f = fixture();
    expect(
      await f.web.managedLifecycle({
        operation: "create",
        requestId: randomUUID(),
        deviceId: "fixture",
        workspaceId: "workspace",
        policyId: "workspace-write-on-request",
        model: "invented-model",
      }),
    ).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "unsupported-model",
    });
    expect(f.methods).not.toContain("thread/start");
    expect(f.methods).not.toContain("turn/start");
  });

  it.each([false, true])(
    "reports native model rejection and recovers with an explicit selection after release=%s",
    async (release) => {
      const f = fixture();
      f.setModels(catalog);
      f.setSourceSettings("unlisted-source-model", "low");
      const id = await fork(f);
      if (release)
        await f.web.managedLifecycle({
          operation: "release",
          sessionId: id,
          requestId: randomUUID(),
          deviceId: "fixture",
        });
      const message = "The selected model is unavailable on this provider.";
      const secret = "sk-fixture-not-a-real-key-12345";
      f.setTurnFailure(
        new CodexAppServerError({ code: -32600, message: `${message} api_key=${secret}` }),
      );
      const requestId = randomUUID();
      const rejected = await action(f, id, "send", { requestId });
      expect(rejected).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "codex-turn-start-rejected",
        nativeError: expect.stringContaining(message),
      });
      const live = () =>
        f.web.request({ operation: "live", sessionId: id, experimentalEnabled: true });
      const state = await live();
      expect(state).toMatchObject({
        status: "idle",
        turnStartError: {
          reason: "codex-turn-start-rejected",
          message: expect.stringContaining(message),
        },
      });
      expect(readUnknownManagedCommands(f.root, id)).toEqual([]);
      const receipt = readControlReceipt(f.root, { requestId, deviceId: "fixture" });
      expect(receipt).toMatchObject({
        found: true,
        status: "not-dispatched",
        operation: "send",
        ack: { reason: "codex-turn-start-rejected", nativeError: expect.stringContaining(message) },
      });
      expect(JSON.stringify({ rejected, state, receipt })).not.toContain(secret);
      expect(await action(f, id, "settings", { model: "model-a", effort: "low" })).toMatchObject({
        accepted: true,
      });
      f.setTurnFailure(undefined);
      expect(await action(f, id, "send")).toMatchObject({ accepted: true });
      expect(f.requests.filter(({ method }) => method === "turn/start")).toMatchObject([
        { params: { model: "unlisted-source-model", effort: "low" } },
        { params: { model: "model-a", effort: "low" } },
      ]);
      expect((await live()).turnStartError).toBeFalsy();
    },
  );

  it("keeps a dispatched turn uncertain and blocks model changes without resending", async () => {
    const f = fixture();
    const id = await fork(f);
    f.setTurnFailure(new Error("Codex app-server request timed out"));
    const requestId = randomUUID();
    expect(await action(f, id, "send", { requestId })).toMatchObject({
      accepted: false,
      controlOutcome: "unknown",
      reason: "control-outcome-unconfirmed",
    });
    expect(readUnknownManagedCommands(f.root, id)).toHaveLength(1);
    expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
      status: "unknown",
    });
    await expect(action(f, id, "settings", { model: "model-a" })).rejects.toThrow(
      "control-outcome-unconfirmed",
    );
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
  });
});

describe("Codex managed sandbox verification", () => {
  const policies = [
    ["workspace-write-on-request", "on-request", "user", "workspaceWrite"],
    ["workspace-write-auto-review", "on-request", "auto_review", "workspaceWrite"],
    ["full-access-on-request", "never", "user", "dangerFullAccess"],
  ] as const;
  const create = (f: ReturnType<typeof fixture>, policyId: (typeof policies)[number][0]) =>
    f.web.managedLifecycle({
      operation: "create",
      requestId: randomUUID(),
      deviceId: "fixture",
      workspaceId: "workspace",
      policyId,
      model: "model-a",
    });

  it("creates an empty Codex session through the provider and replays legacy receipts", async () => {
    const f = fixture();
    await expect(f.web.sessionProviderOptions("constructor")).rejects.toThrow(
      "unsupported-session-provider",
    );
    const options = await f.web.sessionProviderOptions("codex");
    expect(options).toMatchObject({
      available: true,
      models: expect.arrayContaining([expect.objectContaining({ id: "model-a" })]),
      provider: {
        create: { mode: "empty", attachments: true },
        models: { selection: "independent" },
        contextUsage: "live",
      },
    });
    const input = {
      requestId: randomUUID(),
      deviceId: "fixture",
      workspaceId: "workspace",
      policyId: "workspace-write-on-request",
      model: "model-a",
    };
    await expect(
      f.web.sessionProviderCreate("codex", { ...input, prompt: "No" }),
    ).rejects.toThrow();
    expect(f.methods).not.toContain("thread/start");
    const created = await f.web.sessionProviderCreate("codex", input);
    expect(created).toMatchObject({ accepted: true });
    expect(await f.web.managedLifecycle({ ...input, operation: "create" })).toEqual(created);
    expect(f.methods.filter((method) => method === "thread/start")).toHaveLength(1);
    expect(f.methods).not.toContain("turn/start");
    expect(
      await f.web.sessionProviderSettingsState({
        operation: "settings-state",
        sessionId: created.sessionId,
      }),
    ).toMatchObject({ available: true, provider: options.provider });
  });

  it("applies Codex Fast chosen at creation to the first turn", async () => {
    const f = fixture();
    const fast = { id: "priority", name: "Fast" };
    f.setModels([{ model: "model-a", displayName: "Model A", serviceTiers: [fast] }]);
    expect(await f.web.sessionProviderOptions("codex")).toMatchObject({
      models: [{ id: "model-a", serviceTierIds: [fast.id] }],
      serviceTiers: [fast],
      provider: { create: { serviceTiers: true } },
    });
    f.setPolicyReply({ serviceTier: fast.id });
    const created = await f.web.sessionProviderCreate("codex", {
      requestId: randomUUID(),
      deviceId: "fixture",
      workspaceId: "workspace",
      policyId: "workspace-write-on-request",
      model: "model-a",
      serviceTier: fast.id,
    });
    expect(created).toMatchObject({ accepted: true });
    expect(f.requests.find(({ method }) => method === "thread/start")?.params).toMatchObject({
      serviceTier: fast.id,
    });
    const live = (await f.web.request({
      operation: "live",
      sessionId: created.sessionId,
      experimentalEnabled: true,
    })) as Record<string, unknown>;
    expect(
      await f.web.managedControl({
        operation: "send",
        sessionId: created.sessionId,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        text: "The first task",
      }),
    ).toMatchObject({ accepted: true });
    expect(f.requests.find(({ method }) => method === "turn/start")?.params).toMatchObject({
      serviceTier: fast.id,
    });
  });

  it("uses Codex Plan chosen at creation on its first turn without a separate settings receipt", async () => {
    const f = fixture();
    expect(await f.web.sessionProviderOptions("codex")).toMatchObject({
      provider: { create: { planMode: "mode", workspaceResources: true, goal: true } },
    });
    expect(f.methods).not.toContain("thread/start");
    // The live runner must recheck the presets, even when they were available on the home screen.
    f.setCollaborationModes({ data: [] });
    const create = {
      deviceId: "fixture",
      workspaceId: "workspace",
      policyId: "workspace-write-on-request",
      mode: "plan",
    };
    expect(
      await f.web.sessionProviderCreate("codex", { ...create, requestId: randomUUID() }),
    ).toMatchObject({
      controlOutcome: "not-dispatched",
      reason: "native-collaboration-modes-unavailable",
    });
    expect(f.methods).not.toContain("thread/start");

    f.setCollaborationModes({
      data: [
        { mode: "plan", name: "Plan" },
        { mode: "default", name: "Default" },
      ],
    });
    const created = await f.web.sessionProviderCreate("codex", {
      ...create,
      requestId: randomUUID(),
    });
    expect(created).toMatchObject({
      accepted: true,
      live: { settings: { selected: { mode: "plan" } } },
    });
    expect(f.methods).not.toContain("turn/start");
    const live = (await f.web.request({
      operation: "live",
      sessionId: created.sessionId,
      experimentalEnabled: true,
    })) as Record<string, unknown>;
    expect(
      await f.web.managedControl({
        operation: "send",
        sessionId: created.sessionId,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        text: "Plan the first task",
      }),
    ).toMatchObject({ accepted: true });
    expect(f.requests.find(({ method }) => method === "turn/start")?.params).toMatchObject({
      collaborationMode: { mode: "plan", settings: { model: "model-a" } },
    });
  });

  // The runner of a session it creates holds a record without the native ID until it is saved.
  it("tells a lead when a session it just created ends its first turn", async () => {
    const f = fixture();
    const ended: unknown[] = [];
    f.web.observeLanes({ turnEnded: (...args) => ended.push(args), waiting: () => {} });
    const result = await create(f, "workspace-write-on-request");
    expect(result).toMatchObject({ accepted: true });
    const live = (await f.web.request({
      operation: "live",
      sessionId: result.sessionId,
      experimentalEnabled: true,
    })) as Record<string, unknown>;
    expect(
      await f.web.managedControl({
        operation: "send",
        sessionId: result.sessionId,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        text: "The first task",
      }),
    ).toMatchObject({ accepted: true });
    f.servers.at(-1)!.complete({ durationMs: 5_000 });
    await vi.waitFor(() =>
      expect(ended).toEqual([[result.sessionId, "new-turn", "completed", 5_000]]),
    );
  });

  it.each(policies)("confirms the native %s policy", async (policyId, approval, reviewer, type) => {
    const f = fixture();
    const result = await create(f, policyId);
    expect(result).toMatchObject({ accepted: true });
    expect(readManagedRecord(f.root, result.sessionId!)?.native_settings).toMatchObject({
      approvalPolicy: approval,
      approvalsReviewer: reviewer,
      sandboxPolicy: { type },
    });
    expect(f.methods).not.toContain("turn/start");
  });

  it.each(
    policies.flatMap(
      (policy) =>
        [
          [policy[0], "approvalPolicy", policy[1] === "never" ? "on-request" : "never"],
          [policy[0], "approvalsReviewer", policy[2] === "user" ? "auto_review" : "user"],
          [
            policy[0],
            "sandbox",
            { type: policy[3] === "workspaceWrite" ? "dangerFullAccess" : "workspaceWrite" },
          ],
        ] as const,
    ),
  )("rejects a changed %s %s after native dispatch", async (policyId, field, value) => {
    const f = fixture();
    f.setPolicyReply({ [field]: value });
    expect(await create(f, policyId)).toMatchObject({ accepted: false, controlOutcome: "unknown" });
    expect(f.methods).not.toContain("turn/start");
  });

  it.each(["implicit", "explicit", "duplicate", "canonical-alias"] as const)(
    "accepts only the verified cwd with %s native extra roots",
    async (kind) => {
      const f = fixture();
      const roots =
        kind === "implicit"
          ? []
          : kind === "duplicate"
            ? [f.workspace, f.workspace]
            : [kind === "canonical-alias" ? `${f.workspace}${path.sep}.` : f.workspace];
      f.setSandboxRoots(roots);
      expect(await f.send()).toMatchObject({ accepted: true });
      expect(f.requests.find(({ method }) => method === "turn/start")?.params).toMatchObject({
        cwd: f.workspace,
        sandboxPolicy: { writableRoots: [f.workspace], networkAccess: false },
      });
    },
  );

  it.each([
    "root",
    "home",
    "outside",
    "descendant",
    "missing",
    "relative",
    "non-string",
    "absent",
    "null",
    "not-array",
  ] as const)("rejects unsafe or unconfirmed native extra roots: %s", async (kind) => {
    const f = fixture();
    const child = path.join(f.workspace, "child");
    mkdirSync(child);
    const roots: unknown =
      kind === "root"
        ? [path.parse(f.root).root]
        : kind === "home"
          ? [homedir()]
          : kind === "outside"
            ? [f.home]
            : kind === "descendant"
              ? [child]
              : kind === "missing"
                ? [path.join(f.workspace, "missing")]
                : kind === "relative"
                  ? ["."]
                  : kind === "non-string"
                    ? [null]
                    : kind === "absent"
                      ? undefined
                      : kind === "null"
                        ? null
                        : f.workspace;
    f.setSandboxRoots(roots);
    const rejected = await f.send();
    expect(rejected).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
    expect(f.methods).not.toContain("turn/start");
    expect(readUnknownManagedCommands(f.root, f.summary.id)).toHaveLength(0);
    expect(
      readControlReceipt(f.root, { requestId: rejected.requestId, deviceId: "fixture" }),
    ).toMatchObject({ status: "not-dispatched" });
  });

  it.each(["workspace-write-on-request", "workspace-write-auto-review"] as const)(
    "rejects network access for %s even with implicit cwd roots",
    async (policyId) => {
      const f = fixture();
      f.setPolicyReply({
        sandbox: {
          type: "workspaceWrite",
          writableRoots: [],
          networkAccess: true,
          excludeTmpdirEnvVar: true,
          excludeSlashTmp: true,
        },
      });
      expect(await create(f, policyId)).toMatchObject({
        accepted: false,
        controlOutcome: "unknown",
      });
      expect(f.methods).not.toContain("turn/start");
    },
  );

  it.each(
    (["workspace-write-on-request", "workspace-write-auto-review"] as const).flatMap((policyId) =>
      (["excludeTmpdirEnvVar", "excludeSlashTmp"] as const).flatMap((field) =>
        [false, undefined, null, "true", 1].map((value) => [policyId, field, value] as const),
      ),
    ),
  )("rejects %s when native %s is %s", async (policyId, field, value) => {
    const f = fixture();
    f.setPolicyReply({
      sandbox: {
        type: "workspaceWrite",
        writableRoots: [],
        networkAccess: false,
        excludeTmpdirEnvVar: true,
        excludeSlashTmp: true,
        [field]: value,
      },
    });
    const result = await create(f, policyId);
    expect(result).toMatchObject({ accepted: false, controlOutcome: "unknown" });
    expect(f.methods).not.toContain("turn/start");
    expect(readUnknownManagedCommands(f.root, result.sessionId!)).toHaveLength(1);
  });

  it.each(
    (["workspace-write-on-request", "workspace-write-auto-review"] as const).flatMap((policyId) =>
      (["root", "home"] as const).map((tmpdir) => [policyId, tmpdir] as const),
    ),
  )("keeps %s inside cwd when its child environment TMPDIR is %s", async (policyId, kind) => {
    const runtimeTmpdir = kind === "root" ? path.parse(process.cwd()).root : homedir();
    const f = fixture(false, undefined, { TMPDIR: runtimeTmpdir });
    const result = await create(f, policyId);
    expect(result).toMatchObject({ accepted: true });
    const live = await f.web.request({
      operation: "live",
      sessionId: result.sessionId!,
      experimentalEnabled: true,
    });
    expect(
      await f.web.managedControl({
        operation: "send",
        sessionId: result.sessionId!,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        text: "Continue only in cwd",
      }),
    ).toMatchObject({ accepted: true });
    expect(f.start.mock.calls[0]?.[3]?.TMPDIR).toBe(runtimeTmpdir);
    for (const request of f.requests.filter(({ method }) =>
      ["thread/start", "turn/start"].includes(method),
    ))
      expect(request.params).toMatchObject({
        cwd: f.workspace,
        config: {
          "sandbox_workspace_write.writable_roots": [],
          "sandbox_workspace_write.exclude_tmpdir_env_var": true,
          "sandbox_workspace_write.exclude_slash_tmp": true,
        },
        sandboxPolicy: {
          writableRoots: [f.workspace],
          networkAccess: false,
          excludeTmpdirEnvVar: true,
          excludeSlashTmp: true,
        },
      });
  });
});

describe("Codex automatic CLI continuation", () => {
  function notifyDuringSend(
    f: ReturnType<typeof fixture>,
    notification: (server: EventEmitter, sessionId: string) => void,
    sessionId = f.summary.id,
  ) {
    f.beforeNativeDispatch((method, server) => {
      if (method !== "turn/start") return;
      notification(server, sessionId);
      return f.web
        .request({ operation: "live", sessionId, experimentalEnabled: true })
        .then(() => undefined);
    });
  }

  it.each(["thread-started", "usage", "same-settings", "restored-usage-and-empty-goal"] as const)(
    "sends a legacy root registration on the first attempt after a late %s observation",
    async (notification) => {
      const f = fixture(false, path.parse(process.cwd()).root);
      const cwd = path.join(f.root, "legacy-project");
      mkdirSync(cwd);
      f.setCwd(cwd);
      saveManagedRecord(f.root, {
        id: f.summary.id,
        workspace_id: "workspace",
        workspace: f.workspace,
        home: f.home,
        native_id: nativeId,
        title: "Legacy adoption",
        created_at: "2026-10-19T00:00:00Z",
        adopted: true,
        released: true,
        archived: false,
        model: "model-a",
        effort: "low",
        policy_id: "workspace-write-on-request",
        snapshot: { revision: 15 },
      });
      notifyDuringSend(f, (server, id) => {
        server.emit("notification", {
          method:
            notification === "thread-started"
              ? "thread/started"
              : notification === "usage" || notification === "restored-usage-and-empty-goal"
                ? "thread/tokenUsage/updated"
                : "thread/settings/updated",
          params:
            notification === "thread-started"
              ? { thread: { id: nativeId } }
              : notification === "usage" || notification === "restored-usage-and-empty-goal"
                ? { threadId: nativeId, tokenUsage: { total: { totalTokens: 10 } } }
                : {
                    threadId: nativeId,
                    threadSettings: readManagedRecord(f.root, id)!.native_settings,
                  },
        });
        if (notification === "restored-usage-and-empty-goal")
          server.emit("notification", {
            method: "thread/goal/cleared",
            params: { threadId: nativeId },
          });
      });
      const requestId = randomUUID();
      const result = await f.send({ requestId });
      expect(result.error ?? result.reason).toBeUndefined();
      expect(result).toMatchObject({ accepted: true });
      expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
      expect(f.methods.filter((method) => method === "thread/resume")).toHaveLength(1);
      expect(readManagedRecord(f.root, f.summary.id)).toMatchObject({
        workspace: f.workspace,
        cwd,
      });
      expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
        status: "accepted",
      });
    },
  );

  it.each([
    "model",
    "cwd",
    "sandbox",
    "effort",
    "mode",
    "turn",
    "goal",
    "transient-turn",
    "transient-goal",
    "transient-model",
  ] as const)(
    "still rejects a first send when native %s changes after automatic resume",
    async (changed) => {
      const f = fixture();
      notifyDuringSend(f, (server, id) => {
        const current = readManagedRecord(f.root, id)!;
        const kind = changed.startsWith("transient-")
          ? changed.slice("transient-".length)
          : changed;
        server.emit("notification", {
          method:
            kind === "turn"
              ? "turn/started"
              : kind === "goal"
                ? "thread/goal/updated"
                : "thread/settings/updated",
          params: {
            threadId: nativeId,
            ...(!["turn", "goal"].includes(kind)
              ? {
                  threadSettings: {
                    ...(current.native_settings as Record<string, unknown>),
                    ...(kind === "model"
                      ? { model: "other-model" }
                      : kind === "cwd"
                        ? { cwd: f.home }
                        : kind === "sandbox"
                          ? { sandboxPolicy: { type: "dangerFullAccess" } }
                          : kind === "effort"
                            ? { effort: "high" }
                            : { collaborationMode: { mode: "plan" } }),
                  },
                }
              : kind === "turn"
                ? { turn: { id: "external-turn", status: "inProgress" } }
                : { goal: { objective: "Changed goal", status: "active" } }),
          },
        });
        if (changed.startsWith("transient-"))
          server.emit("notification", {
            method:
              kind === "turn"
                ? "turn/completed"
                : kind === "goal"
                  ? "thread/goal/cleared"
                  : "thread/settings/updated",
            params: {
              threadId: nativeId,
              ...(kind === "turn"
                ? { turn: { id: "external-turn", status: "completed" } }
                : kind === "model"
                  ? { threadSettings: current.native_settings }
                  : {}),
            },
          });
      });
      expect(await f.send()).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        error: "stale-or-disabled-control",
      });
      expect(f.methods).not.toContain("turn/start");
    },
  );

  it("sends a newly created session once when its thread-started notification arrives late", async () => {
    const f = fixture();
    const created = await f.web.managedLifecycle({
      operation: "create",
      workspaceId: "workspace",
      requestId: randomUUID(),
      deviceId: "fixture",
      policyId: "workspace-write-on-request",
      model: "model-a",
      effort: "low",
    });
    notifyDuringSend(
      f,
      (server) => {
        server.emit("notification", {
          method: "thread/started",
          params: { thread: { id: nativeId } },
        });
      },
      created.sessionId!,
    );
    const state = await f.web.request({ operation: "live", sessionId: created.sessionId! });
    expect(
      await f.web.managedControl({
        operation: "send",
        sessionId: created.sessionId!,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: state.runtimeBootId,
        expectedRevision: state.revision,
        experimentalEnabled: true,
        text: "The first message",
      }),
    ).toMatchObject({ accepted: true });
    expect(f.methods.filter((method) => method === "thread/start")).toHaveLength(1);
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
  });

  it("keeps a simultaneous context reader separate from the single writer used by first send", async () => {
    const f = fixture();
    const state = await f.live();
    const start = f.start.getMockImplementation()!;
    let entered!: () => void;
    let finish!: () => void;
    const reading = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    f.start.mockImplementationOnce(async (...args) => {
      const server = await start(...args);
      const request = server.request.bind(server);
      vi.spyOn(server, "request").mockImplementation(async (method, ...rest) => {
        if (method === "thread/read") {
          entered();
          await gate;
        }
        return request(method, ...rest);
      });
      return server;
    });
    const context = f.web.request({ operation: "context", sessionId: f.summary.id });
    await reading;
    expect(await f.sendWithState(state)).toMatchObject({ accepted: true });
    expect(f.start).toHaveBeenCalledTimes(2);
    expect(f.servers.every((server) => server.connected)).toBe(true);
    expect(f.methods.filter((method) => method === "thread/resume")).toHaveLength(1);
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
    finish();
    expect(await context).toMatchObject({ available: true });
    expect(f.servers[0]!.closed).toBe(true);
    expect(f.servers[1]!.connected).toBe(true);
    expect(f.follower).not.toHaveBeenCalled();
  });

  it.each([path.parse(process.cwd()).root, "home"])(
    "uses the session subdirectory when the registered workspace is %s, including after retirement",
    async (registered) => {
      vi.useFakeTimers();
      const f = fixture(false, registered);
      const cwd = path.join(f.root, "session-project");
      mkdirSync(cwd);
      f.setCwd(cwd);
      expect(await f.send()).toMatchObject({ accepted: true });
      expect(readManagedRecord(f.root, f.summary.id)).toMatchObject({
        workspace: f.workspace,
        cwd,
      });
      f.servers[0]!.complete();
      await vi.advanceTimersByTimeAsync(61_000);
      expect(await f.send()).toMatchObject({ accepted: true });
      for (const request of f.requests.filter(({ method }) =>
        ["thread/resume", "turn/start"].includes(method),
      ))
        expect(request.params).toMatchObject({ cwd, sandboxPolicy: { writableRoots: [cwd] } });
      expect(f.start.mock.calls.every((call) => call[1] === cwd)).toBe(true);
    },
  );

  it.each(["root", "home", "real-home", "missing", "file", "outside", "relative", "symlink"])(
    "keeps an unsafe session directory view only without starting Codex: %s",
    async (kind) => {
      const f = fixture();
      let cwd = f.workspace;
      let reason = "codex-session-directory-unsafe";
      if (kind === "root") cwd = path.parse(f.root).root;
      if (kind === "home") cwd = f.root;
      if (kind === "real-home") cwd = homedir();
      if (kind === "missing") {
        cwd = path.join(f.workspace, "removed");
        reason = "codex-session-directory-missing";
      }
      if (kind === "file") {
        cwd = path.join(f.workspace, "file");
        writeFileSync(cwd, "file");
        reason = "codex-session-directory-not-directory";
      }
      if (kind === "outside") {
        cwd = f.home;
        reason = "codex-context-outside-workspace";
      }
      if (kind === "relative") {
        cwd = "project";
        reason = "codex-session-directory-unverified";
      }
      if (kind === "symlink") {
        cwd = path.join(f.workspace, "linked");
        symlinkSync(f.home, cwd);
        reason = "codex-context-outside-workspace";
      }
      f.setCwd(cwd);
      expect(await f.live()).toMatchObject({ status: "unsupported", sendEnabled: false, reason });
      expect(await f.send()).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason,
      });
      expect(f.start).not.toHaveBeenCalled();
    },
  );

  it("forks with the source session directory and keeps the registered authorization root", async () => {
    const f = fixture(false, path.parse(process.cwd()).root);
    const cwd = path.join(f.root, "source-project");
    mkdirSync(cwd);
    f.setCwd(cwd);
    f.setReadCwd(f.workspace);
    const state = await f.live();
    const result = await f.web.managedControl({
      operation: "fork",
      sessionId: f.summary.id,
      requestId: randomUUID(),
      deviceId: "fixture",
      runtimeBootId: state.runtimeBootId,
      expectedRevision: state.revision,
      experimentalEnabled: true,
    });
    expect(result).toMatchObject({ accepted: true });
    expect(f.requests.find(({ method }) => method === "thread/fork")?.params).toMatchObject({
      cwd,
      sandboxPolicy: { writableRoots: [cwd] },
    });
    expect(readManagedRecord(f.root, result.sessionId!)).toMatchObject({
      workspace: f.workspace,
      cwd,
    });
  });

  it.each(["sandbox", "top", "thread"] as const)(
    "rejects a %s reply that widens the session directory to the registered root",
    async (field) => {
      const f = fixture();
      const cwd = path.join(f.workspace, "session-project");
      mkdirSync(cwd);
      f.setCwd(cwd);
      if (field === "sandbox") f.widenSandbox();
      else f.mismatchReply(field);
      expect(await f.send()).toMatchObject({ accepted: false });
      expect(f.methods).not.toContain("turn/start");
    },
  );

  it("uses the verified rollout directory when an earlier resume broadened SQLite cwd", async () => {
    const f = fixture(true, path.parse(process.cwd()).root);
    const cwd = path.join(f.root, "original-project");
    mkdirSync(cwd);
    const rows = f.history
      .trim()
      .split("\n")
      .map((row) => JSON.parse(row));
    rows[0].payload.cwd = cwd;
    writeFileSync(
      f.compressedTranscript,
      zstdCompressSync(rows.map((row) => JSON.stringify(row)).join("\n") + "\n"),
    );
    f.setCwd(cwd);
    expect(f.readers.verifiedCodexResumeIdentity(nativeId)).toBeUndefined();
    expect(f.readers.verifiedCodexControlDirectory(nativeId)).toEqual({ id: nativeId, cwd });
    saveManagedRecord(f.root, {
      id: f.summary.id,
      workspace_id: "workspace",
      workspace: f.workspace,
      home: f.home,
      native_id: nativeId,
      title: "Legacy adoption",
      created_at: "2026-10-19T00:00:00Z",
      adopted: true,
      released: true,
      archived: false,
      policy_id: "workspace-write-on-request",
      snapshot: { revision: 0 },
    });
    expect(await f.send()).toMatchObject({ accepted: true });
    expect(f.requests.find(({ method }) => method === "thread/resume")?.params).toMatchObject({
      cwd,
      sandboxPolicy: { writableRoots: [cwd] },
    });
  });

  it.each([true, false])(
    "revalidates a legacy adopted ledger without cwd after restart (native proof: %s)",
    async (proof) => {
      const f = fixture(false, path.parse(process.cwd()).root);
      const cwd = path.join(f.root, "legacy-project");
      mkdirSync(cwd);
      f.setCwd(cwd);
      expect(await f.send()).toMatchObject({ accepted: true });
      f.servers[0]!.complete();
      await f.live();
      await f.web.closeAsync();
      const legacy = readManagedRecord(f.root, f.summary.id)!;
      delete legacy.cwd;
      legacy.released = true;
      saveManagedRecord(f.root, legacy);
      if (!proof) vi.spyOn(f.readers, "verifiedCodexControlDirectory").mockReturnValue(undefined);
      const restarted = new WebReadRequests(f.store, f.readers, f.root, () => 0n, {
        CODEX_HOME: f.home,
        HOME: f.root,
        PATH: f.bin,
      });
      cleanups.push(() => restarted.closeAsync());
      const live = await restarted.request({
        operation: "live",
        sessionId: f.summary.id,
        experimentalEnabled: true,
      });
      expect(live).toMatchObject({
        sendEnabled: proof,
        reason: proof ? null : "codex-session-directory-unverified",
      });
      const result = await restarted.managedControl({
        operation: "send",
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        text: "Continue after restart",
      });
      expect(result).toMatchObject({ accepted: proof });
      if (proof)
        expect(
          f.requests.filter(({ method }) => method === "thread/resume").at(-1)?.params,
        ).toMatchObject({ cwd, sandboxPolicy: { writableRoots: [cwd] } });
      else expect(f.methods.filter((method) => method === "thread/resume")).toHaveLength(1);
    },
  );

  it.each(["root", "home"])(
    "projects an unsafe %s native collection view only without granting collection controls",
    async (kind) => {
      const f = fixture(true, kind === "root" ? path.parse(process.cwd()).root : "home");
      f.summary.workspace_id = "session-collection:codex:unclassified";
      f.store.sessions.sync(
        f.summary.workspace_id,
        "codex",
        new CodexSessions({ CODEX_HOME: f.home, HOME: f.root })
          .list(null)
          .sessions.map((source) => source.session),
      );
      expect(await f.live()).toMatchObject({
        status: "unsupported",
        sendEnabled: false,
        reason: "codex-session-directory-unsafe",
      });
      await expect(f.send()).rejects.toThrow("Workspace does not exist");
      expect(readManagedRecord(f.root, f.summary.id)).toBeNull();
      expect(f.start).not.toHaveBeenCalled();
    },
  );

  it("does not replace an unverified native identity with an unsafe-directory projection", async () => {
    const f = fixture(true, path.parse(process.cwd()).root);
    f.summary.workspace_id = "session-collection:codex:unclassified";
    f.store.sessions.sync(
      f.summary.workspace_id,
      "codex",
      new CodexSessions({ CODEX_HOME: f.home, HOME: f.root })
        .list(null)
        .sessions.map((source) => source.session),
    );
    writeFileSync(f.compressedTranscript, zstdCompressSync(f.history.replace(nativeId, forkId)));
    await expect(f.live()).rejects.toThrow("unverified-session-identity");
    expect(f.start).not.toHaveBeenCalled();
    expect(readManagedRecord(f.root, f.summary.id)).toBeNull();
  });

  it("reads a compressed native history and continues automatically through the CLI", async () => {
    const f = fixture(true);
    expect((await f.readers.resolve(f.summary.id)).transcript).toBe(f.compressedTranscript);
    expect(await f.readers.events({ sessionId: f.summary.id, limit: 20 })).toMatchObject({
      events: expect.arrayContaining([expect.objectContaining({ content: "Earlier answer" })]),
    });
    const live = await f.live();
    expect(live).toMatchObject({ sendEnabled: true, executionLocation: null });
    expect(f.start).not.toHaveBeenCalled();
    expect(await f.sendWithState(live)).toMatchObject({ accepted: true });
    expect(f.methods.filter((method) => method === "thread/resume")).toHaveLength(1);
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
    expect(f.start.mock.calls[0]?.[2]).toBe(f.home);
    expect(f.follower).not.toHaveBeenCalled();
  });

  it("resumes with one turn and pages older native history while the runner is connected", async () => {
    const f = fixture(true);
    f.setServerUserAgent("agentkib/0.167.0 (Mac OS 26.0.0; arm64) fixture");
    f.setPolicyReply({
      thread: { id: nativeId, cwd: f.workspace, status: { type: "idle" }, turns: [] },
      initialTurnsPage: {
        data: [{ id: "finished-turn", status: "completed", items: [] }],
        nextCursor: "older-turns",
      },
    });

    expect(await f.send()).toMatchObject({ accepted: true });
    expect(f.requests.filter(({ method }) => method === "thread/resume")).toMatchObject([
      {
        params: {
          threadId: nativeId,
          excludeTurns: true,
          initialTurnsPage: { limit: 1, sortDirection: "desc", itemsView: "full" },
        },
      },
    ]);
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
    expect(f.servers[0]?.connected).toBe(true);

    const request = { operation: "events", sessionId: f.summary.id, limit: 1 };
    const page = await f.web.request(request);
    expect(page.events).toEqual([expect.objectContaining({ content: "Earlier answer" })]);
    expect(page.next_cursor).toMatch(/^codex-native-v1:/);
    expect(await f.web.request({ ...request, cursor: page.next_cursor })).toMatchObject({
      events: [expect.objectContaining({ content: "Earlier user input" })],
    });
    expect(f.requests).not.toContainEqual(
      expect.objectContaining({
        method: "thread/read",
        params: expect.objectContaining({ includeTurns: true }),
      }),
    );
  });

  it.each([
    ["paginated", "live-first"],
    ["paginated", "rollout-first"],
    ["paginated", "rollout-first-evicted"],
    ["paginated", "rollout-before-turn-start"],
    ["paginated", "late-preview"],
    ["paginated", "queued-late-preview"],
    ["paginated", "preview-first"],
    ["legacy", "live-first"],
  ] as const)(
    "shows the resumed %s runner's active messages once across history and live events (%s)",
    async (resume, timing) => {
      const upserts: ConversationEvent[] = [];
      const publishedSnapshots: Record<string, unknown>[] = [];
      const commentaryPublished = Promise.withResolvers<void>();
      const previewPublished = Promise.withResolvers<string>();
      const previews: Record<string, unknown>[] = [];
      const unpersistedPublished = Promise.withResolvers<void>();
      const userText = "Synthetic direct input";
      const replyText = "Synthetic progress report.";
      const turnId = timing === "rollout-before-turn-start" ? "native-next-turn" : "new-turn";
      const f = fixture(true, undefined, {}, (_id, type, payload, state) => {
        if (type === "snapshot") publishedSnapshots.push(payload);
        if (state?.turnId !== turnId) return;
        if (type === "text-delta") {
          previews.push(payload);
          previewPublished.resolve(String(payload.itemId));
        }
        if (type !== "item-upsert") return;
        upserts.push(payload as unknown as ConversationEvent);
        if (upserts.length === 3) commentaryPublished.resolve();
        if (payload.id === "runtime-unpersisted") unpersistedPublished.resolve();
      });
      if (resume === "paginated")
        f.setServerUserAgent("agentkib/0.167.0 (Mac OS 26.0.0; arm64) fixture");
      const earlier = [{ id: "finished-turn", status: "completed", items: [] }];
      f.setPolicyReply({
        thread: {
          id: nativeId,
          cwd: f.workspace,
          status: { type: "idle" },
          turns: resume === "legacy" ? earlier : [],
        },
        ...(resume === "paginated" && { initialTurnsPage: { data: earlier } }),
      });
      expect(await f.send({ text: userText })).toMatchObject({ accepted: true });
      expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
      const server = f.servers.at(-1)!;
      const sendLive = async () => {
        for (const item of [
          {
            id: "runtime-user",
            type: "userMessage",
            content: [{ type: "text", text: userText }],
          },
          { id: "runtime-reply", type: "agentMessage", phase: "commentary", text: replyText },
          { id: "runtime-reply-2", type: "agentMessage", phase: "commentary", text: replyText },
        ])
          server.emit("notification", {
            method: "item/completed",
            params: { threadId: nativeId, turnId, item },
          });
        await commentaryPublished.promise;
      };
      if (timing === "live-first") await sendLive();
      if (timing === "preview-first") {
        server.emit("notification", {
          method: "item/agentMessage/delta",
          params: { threadId: nativeId, turnId, itemId: "runtime-reply", delta: replyText },
        });
        await expect(previewPublished.promise).resolves.toBe("runtime-reply");
      }

      const currentMessages = (events: ConversationEvent[]) =>
        events
          .filter((event) => event.turn_id === turnId)
          .map(({ kind, content }) => [kind, content]);
      const expected = [
        ["user-message", userText],
        ["agent-message", replyText],
        ["agent-message", replyText],
      ];
      const request = { operation: "events", sessionId: f.summary.id, limit: 20 };
      const merge = (history: ConversationEvent[]) =>
        mergeNativeCoverage(history, {
          items: upserts,
          authoritativeTurnIds: [],
          removedTurnIds: [],
          removedItemIds: [],
          preserveItemsOutsideCoverage: true,
        });
      const before = (await f.web.request(request)).events as ConversationEvent[];
      if (timing === "live-first") expect(currentMessages(merge(before))).toEqual(expected);
      if (resume === "paginated") expect(currentMessages(before)).toEqual([]);

      const nativeMessage = (
        id: string,
        role: "user" | "assistant",
        text: string,
        nativeTurn = turnId,
      ) => ({
        type: "response_item",
        payload: {
          type: "message",
          id,
          role,
          ...(role === "assistant" && { phase: "commentary" }),
          content: [{ type: role === "user" ? "input_text" : "output_text", text }],
          internal_chat_message_metadata_passthrough: { turn_id: nativeTurn },
        },
      });
      const nativeCompletion = (item: Record<string, unknown>, nativeTurn = turnId) => ({
        type: "event_msg",
        payload: { type: "item_completed", turn_id: nativeTurn, item },
      });
      // Real paginated rollouts record the model's user item with a different
      // ID, followed immediately by the matching app-server UserMessage.
      const olderTurn = "older-rollout-only-turn";
      const rollout = [
        // An item ID from another turn cannot be used as evidence for this turn.
        nativeCompletion(
          { id: "runtime-reply-2", type: "AgentMessage", text: replyText },
          olderTurn,
        ),
        nativeMessage("runtime-reply-2", "assistant", replyText, olderTurn),
        { type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
        nativeMessage("model-user-id", "user", userText),
        nativeCompletion({
          id: "runtime-user",
          type: "UserMessage",
          content: [{ type: "text", text: userText }],
        }),
        ...["runtime-reply", "runtime-reply-2"].flatMap((id) => [
          nativeCompletion({ id, type: "AgentMessage", phase: "commentary", text: replyText }),
          nativeMessage(id, "assistant", replyText),
        ]),
      ];
      writeFileSync(
        f.compressedTranscript,
        zstdCompressSync(f.history + rollout.map((row) => JSON.stringify(row)).join("\n") + "\n"),
      );
      let expectedIds = ["runtime-user", "runtime-reply", "runtime-reply-2"];
      const unpersistedText = "Synthetic reply awaiting rollout.";
      const expectedVisible = [
        ...expected,
        ...(timing === "rollout-first" ? [["agent-message", unpersistedText]] : []),
      ];
      if (timing !== "live-first") {
        const beforeQueuedPreview = previews.length;
        let pendingHistory;
        if (timing === "queued-late-preview") {
          const nativeReadStarted = Promise.withResolvers<void>();
          const releaseNativeRead = Promise.withResolvers<void>();
          const eventsForNative = f.readers.eventsForNative.bind(f.readers);
          // Hold the real rollout page before its identities reach the host cache.
          vi.spyOn(f.readers, "eventsForNative").mockImplementationOnce(async (...args) => {
            const page = await eventsForNative(...args);
            nativeReadStarted.resolve();
            await releaseNativeRead.promise;
            return page;
          });
          pendingHistory = f.web.request(request);
          await nativeReadStarted.promise;
          // One burst can put other notifications in front of this delta.
          for (let index = 0; index < 8; index++) {
            server.emit("notification", {
              method: "item/agentMessage/delta",
              params: {
                threadId: nativeId,
                turnId: "finished-turn",
                itemId: "unrelated",
                delta: "ignore",
              },
            });
          }
          server.emit("notification", {
            method: "item/agentMessage/delta",
            params: {
              threadId: nativeId,
              turnId,
              itemId: "runtime-reply",
              delta: replyText.slice(0, 10),
            },
          });
          releaseNativeRead.resolve();
        } else pendingHistory = f.web.request(request);
        const readBeforeLive = (await pendingHistory).events as ConversationEvent[];
        expect(currentMessages(readBeforeLive)).toEqual(expected);
        expectedIds = readBeforeLive
          .filter((item) => item.turn_id === turnId)
          .map((item) => item.id);
        expect(expectedIds).toEqual([
          expect.stringMatching(/^event-/),
          timing === "preview-first" ? "runtime-reply" : expect.stringMatching(/^event-/),
          expect.stringMatching(/^event-/),
        ]);
        if (timing === "rollout-first-evicted") {
          const nativeRow = readBeforeLive.find((item) => item.turn_id === turnId)!;
          vi.spyOn(f.readers, "eventsForNative").mockResolvedValueOnce({
            events: Array.from({ length: 4096 }, (_, i) => ({
              ...nativeRow,
              id: `event-${10000 + i}`,
              turn_id: "already-read-turn",
              codexManagedMessage: { itemId: `other-item-${i}`, turnId: "already-read-turn" },
            })),
            next_cursor: null,
            warnings: [],
          });
          const beforeScan = publishedSnapshots.length;
          await f.web.request(request);
          expect(publishedSnapshots).toHaveLength(beforeScan);
          expectedIds = ["runtime-user", "runtime-reply", "runtime-reply-2"];
        }
        if (timing === "rollout-before-turn-start") {
          expect(await f.live()).toMatchObject({ turnId: "new-turn" });
          server.complete();
          server.emit("notification", {
            method: "turn/started",
            params: { threadId: nativeId, turn: { id: turnId, status: "inProgress" } },
          });
        }
        if (
          timing === "late-preview" ||
          timing === "preview-first" ||
          timing === "queued-late-preview"
        ) {
          const beforePreview =
            timing === "queued-late-preview" ? beforeQueuedPreview : previews.length;
          if (timing !== "queued-late-preview") {
            const partial = replyText.slice(0, 10);
            server.emit("notification", {
              method: "item/agentMessage/delta",
              params: { threadId: nativeId, turnId, itemId: "runtime-reply", delta: partial },
            });
          }
          await f.live();
          const base = {
            protocolVersion: 2 as const,
            sessionId: f.summary.id,
            subscriptionId: "sub",
            runtimeBootId: "boot",
            epoch: "epoch",
            cursor: "cursor",
          };
          const initial = reduceSessionStreamEvent(createConversationState(f.summary.id), {
            ...base,
            seq: 0,
            type: "snapshot",
            payload: { live: { status: "running" }, items: [] },
          });
          const preview = previews.slice(beforePreview).reduce(
            (state, payload, index) =>
              reduceSessionStreamEvent(state, {
                ...base,
                seq: index + 1,
                type: "text-delta",
                payload,
              }),
            initial,
          );
          const merged = mergeNativeCoverage(readBeforeLive, {
            items: preview.items,
            authoritativeTurnIds: [],
            removedTurnIds: [],
            removedItemIds: [],
            preserveItemsOutsideCoverage: true,
          });
          expect(currentMessages(merged)).toEqual(expected);
          expect(previews).toHaveLength(beforePreview);
        }
        await sendLive();
        if (timing === "rollout-first") {
          server.emit("notification", {
            method: "item/completed",
            params: {
              threadId: nativeId,
              turnId,
              item: {
                id: "runtime-unpersisted",
                type: "agentMessage",
                phase: "commentary",
                text: unpersistedText,
              },
            },
          });
          await unpersistedPublished.promise;
        }
        // Apply the same latest-history merge as the desktop, including a view
        // that has not applied the live upserts yet.
        const refreshHistory = (loaded: ConversationEvent[], fresh: ConversationEvent[]) =>
          mergeOrderedPersistedHistory(
            removeSupersededHistoryRows(loaded, fresh),
            fresh,
            "latest",
            true,
          );
        const fresh = (await f.web.request(request)).events as ConversationEvent[];
        const historyOnly = refreshHistory(readBeforeLive, fresh);
        expect(currentMessages(historyOnly)).toEqual(expected);
        expect(
          historyOnly.filter((item) => item.turn_id === turnId).map((item) => item.id),
        ).toEqual(expectedIds);
        expect(historyOnly.filter((item) => item.turn_id !== turnId)).toEqual(
          readBeforeLive.filter((item) => item.turn_id !== turnId),
        );

        const merged = merge(readBeforeLive);
        const refresh = (await f.web.request({ ...request, limit: 1 }))
          .events as ConversationEvent[];
        expect(currentMessages(refreshHistory(merged, refresh))).toEqual(expectedVisible);
        expect(currentMessages(merged)).toEqual(expectedVisible);
        expect(merged.filter((item) => item.turn_id !== turnId)).toEqual(
          readBeforeLive.filter((item) => item.turn_id !== turnId),
        );
      }
      const page = await f.web.request(request);
      const history = page.events as ConversationEvent[];
      expect(currentMessages(history)).toEqual(expected);
      expect(await f.live()).toMatchObject({ status: "running", turnId });
      expect(currentMessages(merge(history))).toEqual(expectedVisible);
      expect(history.map(({ id }) => id)).toEqual(expect.arrayContaining(expectedIds));
      expect(history).not.toContainEqual(
        expect.objectContaining({
          codexManagedMessage: expect.anything(),
        }),
      );

      if (resume === "paginated") {
        expect(page.block_source_scope).toMatch(/^[\w-]{22}$/);
        expect(upserts.map((item) => item.block_identity?.scope)).toEqual(
          upserts.map(() => page.block_source_scope),
        );
        expect(history.find((item) => item.turn_id === olderTurn)?.id).toMatch(/^event-/);
        // Identity projection must be stable across one-row pages.
        const first = await f.web.request({ ...request, limit: 1 });
        const second = await f.web.request({ ...request, limit: 1, cursor: first.next_cursor });
        const third = await f.web.request({ ...request, limit: 1, cursor: second.next_cursor });
        expect([first, second, third].map((batch) => batch.block_source_scope)).toEqual(
          [first, second, third].map(() => page.block_source_scope),
        );
        expect([first, second, third].map((page) => page.events[0].id)).toEqual(
          [...expectedIds].reverse(),
        );
        const older = await f.web.request({ ...request, limit: 1, cursor: third.next_cursor });
        expect(older.events).toMatchObject([{ id: expect.stringMatching(/^event-/) }]);
        if (timing === "live-first") {
          const ledger = openManagedLedger(f.root)!;
          const update = (id: string, event: string) =>
            ledger
              .prepare("UPDATE managed_events SET event=? WHERE session_id=? AND event_id=?")
              .run(event, f.summary.id, id);
          try {
            ledger
              .prepare("DELETE FROM managed_events WHERE session_id=? AND event_id=?")
              .run(f.summary.id, "runtime-reply");
            update("runtime-reply-2", JSON.stringify({ turn_id: turnId, kind: "user-message" }));
            const mismatched = await f.web.request(request);
            expect(currentMessages(mismatched.events)).toEqual(expected);
            expect(
              mismatched.events
                .filter((item: ConversationEvent) => item.turn_id === turnId)
                .map((item: ConversationEvent) => item.id),
            ).toEqual([
              "runtime-user",
              expect.stringMatching(/^event-/),
              expect.stringMatching(/^event-/),
            ]);

            update("runtime-reply-2", "{");
            const broken = await f.web.request({ ...request, limit: 3 });
            expect(currentMessages(broken.events)).toEqual(expected);
            expect(broken.events.map(({ id }: ConversationEvent) => id)).toEqual([
              "runtime-user",
              expect.stringMatching(/^event-/),
              expect.stringMatching(/^event-/),
            ]);
            expect(broken.next_cursor).toMatch(/^codex-native-v1:/);
            const older = await f.web.request({ ...request, cursor: broken.next_cursor, limit: 1 });
            expect(older.events).toMatchObject([
              { turn_id: olderTurn, id: expect.stringMatching(/^event-/) },
            ]);
          } finally {
            ledger.close();
          }

          // A verified rewrite to an empty rollout retires the old source through the Hub.
          const header = f.history.slice(0, f.history.indexOf("\n") + 1);
          writeFileSync(f.compressedTranscript, zstdCompressSync(header));
          const empty = { items: [], preserveItemsOutsideCoverage: false };
          const snapshot = async (web: WebReadRequests) => {
            const hub = new SessionStreamHub(
              "fixture",
              async () => ({
                live: await web.request({
                  operation: "live",
                  sessionId: f.summary.id,
                  experimentalEnabled: true,
                }),
                ...snapshotHistoryFromPage(await web.request(request), f.root, f.summary.id),
              }),
              () => {},
            );
            try {
              return (await hub.subscribe(f.summary.id)).events[0]?.payload;
            } finally {
              hub.close();
            }
          };
          const rewritten = await snapshot(f.web);
          expect(rewritten).toMatchObject({ ...empty, blockSourceScope: expect.any(String) });
          expect(rewritten?.blockSourceScope).not.toBe(page.block_source_scope);
          await f.web.closeAsync();
          const restarted = new WebReadRequests(f.store, f.readers, f.root, () => 0n, {
            CODEX_HOME: f.home,
            HOME: f.root,
            PATH: f.bin,
          });
          cleanups.push(() => restarted.closeAsync());
          const afterRestart = await snapshot(restarted);
          expect(afterRestart).toMatchObject({ ...empty, blockSourceScope: expect.any(String) });
          expect(afterRestart?.blockSourceScope).not.toBe(rewritten?.blockSourceScope);
        }
      }
    },
  );

  it("reports a resumed Worker's reply before it is visible in native history", async () => {
    const f = fixture(true);
    f.setServerUserAgent("agentkib/0.167.0 (Mac OS 26.0.0; arm64) fixture");
    f.setPolicyReply({
      thread: { id: nativeId, cwd: f.workspace, status: { type: "idle" }, turns: [] },
      initialTurnsPage: {
        data: [{ id: "finished-turn", status: "completed", items: [] }],
        nextCursor: "older-turns",
      },
    });
    const worker = f.summary.id;
    const delivered: string[] = [];
    const lead = new OrchestrationService(
      f.root,
      "fixture-boot",
      {
        control: (request) => f.web.managedControl(request),
        live: f.live,
        events: async (sessionId, limit) =>
          (await f.web.request({ operation: "events", sessionId, limit, retainCursor: false }))
            .events,
        session: (sessionId) =>
          sessionId === worker ? { agent: "codex", workspaceId: "workspace", title: null } : null,
        managed: async () => true,
        workspaces: () => [{ id: "workspace", name: "Fixture" }],
      },
      (id) => id === "project-agent",
      (_id, _deviceId, report) => {
        delivered.push(report);
        return false;
      },
    );
    cleanups.push(() => lead.close());
    f.web.observeLanes({
      turnEnded: (...args) => void lead.laneTurnEnded(...args),
      waiting: () => {},
    });
    await lead.assignWorkers({
      sessionId: "project-agent",
      deviceId: "fixture",
      workspaceId: "workspace",
      workers: [worker],
    });
    const result = await lead.call("project-agent", "worker_send", {
      worker: "worker-1",
      text: "Do the next task.",
    });
    expect(JSON.parse(result.text)).toMatchObject({ accepted: true, operation: "send" });
    expect(f.requests.find(({ method }) => method === "thread/resume")?.params).toMatchObject({
      initialTurnsPage: { limit: 1 },
    });
    const server = f.servers.at(-1)!;
    const turnId = "new-turn";
    const commentary = { id: "worker-commentary", type: "agentMessage", text: "Still working." };
    const answer = {
      id: "worker-answer",
      type: "agentMessage",
      phase: "final_answer",
      text: "Worker task complete.",
    };
    const tool = {
      id: "worker-tool",
      type: "commandExecution",
      command: "true",
      status: "completed",
    };
    for (const item of [commentary, answer, commentary, tool])
      server.emit("notification", {
        method: "item/completed",
        params: { threadId: nativeId, turnId, item },
      });
    server.complete();

    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    expect(readManagedEvents(f.root, worker, null, 50).events.slice(-2)).toMatchObject([
      { id: "worker-answer", turn_id: turnId, content: "Worker task complete." },
      { id: "worker-tool", turn_id: turnId, kind: "tool-summary" },
    ]);
    expect(
      (await f.web.request({ operation: "events", sessionId: worker, limit: 50 })).events,
    ).toEqual([
      expect.objectContaining({ content: "Earlier user input" }),
      expect.objectContaining({ content: "Earlier answer" }),
    ]);
    expect(delivered[0]).toContain("Worker task complete.");
    expect(delivered[0]).not.toMatch(/Still working|Earlier answer|no reply was recorded/);
  });

  it("keeps an active turn from the resume page and does not start another turn", async () => {
    const f = fixture(true);
    f.setServerUserAgent("agentkib/0.167.0 (Mac OS 26.0.0; arm64) fixture");
    f.setPolicyReply({
      thread: { id: nativeId, cwd: f.workspace, status: { type: "active" }, turns: [] },
      initialTurnsPage: {
        data: [{ id: "existing-turn", status: "inProgress", items: [] }],
        nextCursor: "older-turns",
      },
    });

    expect(await f.send()).toMatchObject({
      accepted: false,
      error: "session-busy",
      controlOutcome: "not-dispatched",
    });
    expect(await f.live()).toMatchObject({ status: "running", turnId: "existing-turn" });
    expect(f.methods).not.toContain("turn/start");
  });

  it("resets history cursors when switching between native read-only history and a managed runner", async () => {
    vi.useFakeTimers();
    const f = fixture(true);
    await f.send();
    f.servers[0]!.complete();
    await vi.advanceTimersByTimeAsync(61_000);
    const executable = f.start.mock.calls[0]![0];
    f.version.mockResolvedValue({ executable, reason: "codex-cli-version-too-old" });
    f.version.mockClear();
    const page = await f.web.request({ operation: "events", sessionId: f.summary.id, limit: 1 });
    expect(page.next_cursor).toMatch(/^codex-native-v1:/);
    expect(page.events).toEqual([expect.objectContaining({ content: "Earlier answer" })]);
    expect(f.version).not.toHaveBeenCalled();
    expect(f.start).toHaveBeenCalledOnce();
    f.version.mockResolvedValue({ executable, reason: null });
    expect(await f.send()).toMatchObject({ accepted: true });
    await expect(
      f.web.request({
        operation: "events",
        sessionId: f.summary.id,
        limit: 1,
        cursor: page.next_cursor,
      }),
    ).rejects.toThrow("TRANSCRIPT_CURSOR_STALE");
    f.servers[1]!.complete();
    await vi.advanceTimersByTimeAsync(61_000);
    await expect(
      f.web.request({ operation: "events", sessionId: f.summary.id, limit: 1, cursor: "42" }),
    ).rejects.toThrow("TRANSCRIPT_CURSOR_STALE");
  });

  it("stops before the first turn when the started Codex reports a release without the writer lock", async () => {
    const f = fixture(true);
    // `--version` named nothing readable, so the check let this CLI through.
    f.setServerUserAgent("agentkib/0.146.0 (Mac OS 26.0.0; arm64) fixture");
    expect(await f.send()).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "codex-cli-version-too-old",
    });
    expect(f.methods).not.toContain("turn/start");
    expect(f.servers.every((server) => server.closed || !server.connected)).toBe(true);
    f.setServerUserAgent("agentkib/0.167.0-alpha.4.1 (Mac OS 26.0.0; arm64) fixture");
    expect(await f.send()).toMatchObject({ accepted: true });
  });

  it("tells a lead when one of its lanes ends a turn", async () => {
    const f = fixture(true);
    const ended: unknown[] = [];
    f.web.observeLanes({ turnEnded: (...args) => ended.push(args), waiting: () => {} });
    expect(await f.send()).toMatchObject({ accepted: true });
    f.servers[0]!.complete({ durationMs: 192_000 });
    await vi.waitFor(() =>
      expect(ended).toEqual([[f.summary.id, "new-turn", "completed", 192_000]]),
    );
  });

  it("keeps native writer conflicts authoritative for compressed history", async () => {
    const f = fixture(true);
    vi.spyOn(CodexFollowerConnection, "supported").mockReturnValue(false);
    f.setFailure(
      new CodexAppServerError({
        code: -32600,
        message: `thread ${nativeId} already has an active writer`,
      }),
    );
    expect(await f.send()).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "codex-owner-busy",
    });
    expect(f.methods).not.toContain("turn/start");
    expect(await f.live()).toMatchObject({ sendEnabled: false, executionLocation: "external" });
    expect(f.follower).not.toHaveBeenCalled();
  });

  it("leaves compressed-history messages unsent when native resume times out", async () => {
    const f = fixture(true);
    f.setFailure(new Error("Codex app-server request timed out"));
    expect(await f.send()).toMatchObject({
      controlOutcome: "not-dispatched",
    });
    expect(readUnknownManagedCommands(f.root, f.summary.id)).toEqual([]);
    expect(commandOperations(f.root, f.summary.id)).toEqual(["send"]);
    await f.live();
    expect(f.methods.filter((method) => method === "thread/resume")).toHaveLength(1);
    expect(f.methods).not.toContain("turn/start");
    expect(f.follower).not.toHaveBeenCalled();
  });

  it("rejects a changed compressed session identity before any CLI continuation", async () => {
    const f = fixture(true);
    writeFileSync(f.compressedTranscript, zstdCompressSync(f.history.replace(nativeId, forkId)));
    await expect(f.live()).rejects.toThrow("unverified-session-identity");
    expect(f.start).not.toHaveBeenCalled();
    expect(f.follower).not.toHaveBeenCalled();
  });

  it.each(["backend.initialize", "agentkib.shutdown"])(
    "closes an initializing automatic runner before acknowledging %s",
    async (method) => {
      const f = fixture(true);
      await f.send();
      await f.web.closeAsync();
      writeFileSync(
        path.join(f.root, "preferences.json"),
        JSON.stringify({ session_index_enabled: false, session_content_search_enabled: false }),
      );
      vi.spyOn(McpHub.prototype, "start").mockResolvedValue();
      vi.spyOn(RemoteAgent.prototype, "start").mockResolvedValue();
      const backend = new TypeScriptBackend({
        HOME: f.home,
        CODEX_HOME: f.home,
        PATH: path.join(f.root, "bin"),
      });
      cleanups.push(() => backend.closeAsync());
      const rpc = (name: string, params: unknown) =>
        backend.handleAsync({ jsonrpc: "2.0", id: randomUUID(), method: name, params });
      expect((await rpc("backend.initialize", { dataDir: f.root })).error).toBeUndefined();
      const liveResponse = await rpc("web.request", {
        operation: "live",
        sessionId: f.summary.id,
        experimentalEnabled: true,
      });
      expect(liveResponse.error).toBeUndefined();
      const live = liveResponse.result as Record<string, unknown>;
      const original = f.start.getMockImplementation()!;
      let resume!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((resolve) => (resume = resolve));
      const started = new Promise<void>((resolve) => (entered = resolve));
      f.start.mockImplementation(async (...args) => {
        const server = await original(...args);
        entered();
        await gate;
        return server;
      });
      const requestId = randomUUID();
      const sending = rpc("codex.managed", {
        operation: "send",
        sessionId: f.summary.id,
        requestId,
        deviceId: "fixture",
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        text: "Continue",
      });
      await started;
      f.methods.length = 0;
      let acknowledged = false;
      const closing = rpc(method, method === "backend.initialize" ? { dataDir: f.root } : {}).then(
        (response) => {
          acknowledged = true;
          return response;
        },
      );
      // Let the real Backend reach WebReadRequests.closeAsync without releasing startup.
      await new Promise<void>((resolve) => setImmediate(resolve));
      const earlyAcknowledgement = acknowledged;
      resume();
      const [sent, closed] = await Promise.all([sending, closing]);
      expect(closed.error).toBeUndefined();
      expect(earlyAcknowledgement).toBe(false);
      expect(f.servers.at(-1)?.closed).toBe(true);
      expect(f.methods).not.toContain("thread/resume");
      expect(f.methods).not.toContain("turn/start");
      expect(sent.error).toBeUndefined();
      expect(sent.result).toMatchObject({ controlOutcome: "not-dispatched" });
      expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
        status: "not-dispatched",
      });
      const release = acquireManagedSessionLease(f.root, f.summary.id);
      release();
    },
  );

  it("keeps inactive runner errors out of the reply and stored receipt", async () => {
    const f = fixture();
    const live = await f.live();
    const message = "Fixture runner failed to open /synthetic/private-path";
    f.start.mockRejectedValueOnce(new Error(message));
    const requestId = randomUUID();

    const rejected = await f.sendWithState(live, { requestId });
    expect(rejected).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: REMOTE_ERROR_CODES.requestFailed,
      sessionId: f.summary.id,
      requestId,
    });
    expect(f.methods).not.toContain("turn/start");

    const database = openManagedLedger(f.root)!;
    try {
      const row = database
        .prepare("SELECT result FROM managed_commands WHERE request_id=?")
        .get(requestId);
      expect(row).toMatchObject({ result: expect.any(String) });
      expect(JSON.parse(String(row?.result))).toMatchObject({
        controlOutcome: "not-dispatched",
        reason: REMOTE_ERROR_CODES.requestFailed,
      });
      expect(String(row?.result)).not.toContain(message);
    } finally {
      database.close();
    }
  });

  it.each(["thread/resume", "turn/start"])(
    "preserves the correct send receipt when shutdown interrupts %s",
    async (method) => {
      const f = fixture();
      const live = await f.live();
      const original = f.start.getMockImplementation()!;
      let entered!: () => void;
      const dispatched = new Promise<void>((resolve) => (entered = resolve));
      f.start.mockImplementation(async (...args) => {
        const server = await original(...args);
        const request = server.request.bind(server);
        vi.spyOn(server, "request").mockImplementation(async (name, params, dispatch) => {
          const response = request(name, params, dispatch);
          if (name !== method) return response;
          entered();
          await new Promise<void>((_resolve, reject) => {
            server.once("close", () => reject(new Error("native response lost during shutdown")));
          });
          return response;
        });
        return server;
      });
      const requestId = randomUUID();
      const sending = f.sendWithState(live, { requestId });
      await dispatched;
      const closing = f.web.closeAsync();
      const sent = await sending;
      await closing;
      expect(sent).toMatchObject({
        controlOutcome: method === "thread/resume" ? "not-dispatched" : "unknown",
      });
      const unresolved = readUnknownManagedCommands(f.root, f.summary.id);
      expect(unresolved).toEqual(
        method === "thread/resume"
          ? []
          : [
              expect.objectContaining({
                requestId,
                evidence: expect.objectContaining({ operation: "send" }),
              }),
            ],
      );
      expect(commandOperations(f.root, f.summary.id)).toEqual(["send"]);
      expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
        status: method === "thread/resume" ? "not-dispatched" : "unknown",
      });
      expect(f.servers[0]?.closed).toBe(true);
      const release = acquireManagedSessionLease(f.root, f.summary.id);
      release();
      await expect(f.sendWithState(live)).rejects.toThrow("backend-closing");
    },
  );

  it("retains an initializing runner's lease when shutdown cannot confirm process closure", async () => {
    const f = fixture();
    const originalCleanup = cleanups.pop()!;
    cleanups.push(async () => {
      await expect(originalCleanup()).rejects.toThrow("process did not close after termination");
    });
    const live = await f.live();
    const original = f.start.getMockImplementation()!;
    let resume!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => (resume = resolve));
    const started = new Promise<void>((resolve) => (entered = resolve));
    f.start.mockImplementation(async (...args) => {
      const session = await original(...args);
      f.servers.at(-1)!.closeFailure = new Error("process did not close after termination");
      entered();
      await gate;
      return session;
    });
    const sending = f.sendWithState(live);
    await started;
    const closing = f.web.closeAsync();
    const rejectedClose = expect(closing).rejects.toThrow(
      "process did not close after termination",
    );
    resume();
    expect(await sending).toMatchObject({ controlOutcome: "not-dispatched" });
    await rejectedClose;
    expect(f.methods).not.toContain("thread/resume");
    expect(() => acquireManagedSessionLease(f.root, f.summary.id)).toThrow(
      "session-managed-by-another-runtime",
    );
    const server = f.servers.at(-1)!;
    server.closed = true;
    server.emit("close");
    const release = acquireManagedSessionLease(f.root, f.summary.id);
    release();
  });

  it("does not rewrite a new owner when a shutdown startup settles after lease transfer", async () => {
    const f = fixture();
    const live = await f.live();
    const acquire = acquireManagedSessionLease;
    let afterRelease: (() => void) | undefined;
    vi.spyOn(managedSessionLocks, "acquireManagedSessionLease").mockImplementation((data, id) => {
      const release = acquire(data, id);
      return () => {
        release();
        const transferred = afterRelease;
        afterRelease = undefined;
        transferred?.();
      };
    });
    const start = f.start.getMockImplementation()!;
    let resume!: () => void, entered!: () => void;
    const gate = new Promise<void>((resolve) => (resume = resolve));
    const started = new Promise<void>((resolve) => (entered = resolve));
    cleanups.push(() => resume());
    f.start.mockImplementation(async (...args) => {
      const server = await start(...args);
      entered();
      await gate;
      return server;
    });
    const sending = f.sendWithState(live);
    await started;
    let otherRelease: (() => void) | undefined;
    cleanups.push(() => otherRelease?.());
    afterRelease = () => {
      otherRelease = acquire(f.root, f.summary.id);
      saveManagedRecord(f.root, {
        ...readManagedRecord(f.root, f.summary.id)!,
        released: false,
        snapshot: { status: "running", revision: 99, turnId: "other-runtime-turn" },
      });
    };
    const closing = f.web.closeAsync();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(otherRelease).toBeDefined();
    resume();
    expect(await sending).toMatchObject({ controlOutcome: "not-dispatched" });
    await closing;
    expect(readManagedRecord(f.root, f.summary.id)).toMatchObject({
      released: false,
      snapshot: { status: "running", revision: 99, turnId: "other-runtime-turn" },
    });
  });

  it("closes a runner returned across the startup registration microtask boundary", async () => {
    const f = fixture();
    const live = await f.live();
    const hydrate = ManagedCodexState.prototype.hydrate;
    let closing: Promise<void> | undefined;
    vi.spyOn(ManagedCodexState.prototype, "hydrate").mockImplementation(function (...args) {
      const result = hydrate.apply(this, args);
      queueMicrotask(() => {
        closing = f.web.closeAsync();
      });
      return result;
    });
    expect(await f.sendWithState(live)).toMatchObject({ controlOutcome: "not-dispatched" });
    expect(closing).toBeDefined();
    await closing;
    expect(f.servers[0]?.closed).toBe(true);
    expect(f.methods.filter((method) => method === "thread/resume")).toHaveLength(1);
    expect(f.methods).not.toContain("turn/start");
    expect(readUnknownManagedCommands(f.root, f.summary.id)).toEqual([]);
    const release = acquireManagedSessionLease(f.root, f.summary.id);
    release();
  });

  it("records a subscription installed synchronously after control admission", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.leave();
    const live = await f.live();
    const sending = f.sendWithState(live);
    f.observe();
    f.web.observeSession(f.summary.id);
    f.leave();
    expect(await sending).toMatchObject({ accepted: true });
    f.servers[0]!.complete();
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.servers[0]?.closed).toBe(true);
  });

  it.each([false, true])(
    "closes a transient queue reader during shutdown and retains failed closure leases (%s)",
    async (failClose) => {
      vi.useFakeTimers();
      const f = fixture();
      if (failClose) {
        const originalCleanup = cleanups.pop()!;
        cleanups.push(async () => {
          await expect(originalCleanup()).rejects.toThrow("queue reader did not close");
        });
      }
      await f.send();
      f.servers[0]!.complete();
      await vi.advanceTimersByTimeAsync(61_000);
      saveManagedRecord(f.root, { ...readManagedRecord(f.root, f.summary.id)!, released: false });
      const original = f.start.getMockImplementation()!;
      let resume!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((resolve) => (resume = resolve));
      const started = new Promise<void>((resolve) => (entered = resolve));
      f.start.mockImplementation(async (...args) => {
        const session = await original(...args);
        if (failClose) f.servers.at(-1)!.closeFailure = new Error("queue reader did not close");
        entered();
        await gate;
        return session;
      });
      const reading = f.web.managedQueueList({ operation: "queue-list", sessionId: f.summary.id });
      const rejectedRead = expect(reading).rejects.toThrow(
        failClose ? "queue reader did not close" : "backend-closing",
      );
      await started;
      const closing = f.web.closeAsync();
      const closed = failClose
        ? expect(closing).rejects.toThrow("queue reader did not close")
        : closing;
      resume();
      await Promise.all([rejectedRead, closed]);
      const server = f.servers.at(-1)!;
      if (failClose) {
        expect(() => acquireManagedSessionLease(f.root, f.summary.id)).toThrow(
          "session-managed-by-another-runtime",
        );
        server.closed = true;
        server.emit("close");
      } else expect(server.closed).toBe(true);
      const release = acquireManagedSessionLease(f.root, f.summary.id);
      release();
    },
  );

  it.each([false, true])(
    "shares overlapping cold Codex queue reads with host rows %s",
    async (hostRows) => {
      const f = fixture();
      if (hostRows) f.setServerUserAgent("agentkib/0.167.0");
      await f.send();
      if (hostRows)
        expect(await f.send({ operation: "queue-add", text: "Hosted input" })).toMatchObject({
          accepted: true,
        });
      const managed = f.servers.at(-1)!;
      managed.complete();
      await managed.close();
      const record = readManagedRecord(f.root, f.summary.id)!;
      saveManagedRecord(f.root, { ...record, released: false });
      const reachedList = Promise.withResolvers<void>();
      const queue = Promise.withResolvers<{ data: unknown[]; nextCursor: null }>();
      f.intercept((method) => {
        if (method === "thread/queue/list") {
          reachedList.resolve();
          return queue.promise;
        }
      });
      const request = { operation: "queue-list", sessionId: f.summary.id };
      const first = f.web.managedQueueList(request);
      await reachedList.promise;
      const second = f.web.managedQueueList(request);
      const both = Promise.allSettled([first, second]);
      queue.resolve({
        data: [{ id: "next", input: [{ type: "text", text: "Synthetic queued" }] }],
        nextCursor: null,
      });
      const nativeRow = { id: "next" };
      const hostRow = hostRows ? [{ text: "Hosted input" }] : [];
      const expected = { complete: true, data: [nativeRow, ...hostRow] };
      expect(
        (await both).map((result) =>
          result.status === "fulfilled" ? result.value : { error: result.reason.message },
        ),
      ).toMatchObject([expected, expected]);
      expect(f.servers).toHaveLength(2);
      f.intercept((method) => {
        if (method === "thread/queue/list") return { data: [], nextCursor: null };
      });
      await expect(f.web.managedQueueList(request)).resolves.toMatchObject({ data: hostRow });
      expect(f.servers).toHaveLength(3);
      expect(f.methods.filter((method) => method === "thread/resume")).toHaveLength(1);
      expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
    },
  );

  it.each([0, 1])(
    "keeps the shared cold queue lease when reader %s finishes first",
    async (firstToFinish) => {
      const f = fixture();
      await f.send();
      const managed = f.servers.at(-1)!;
      managed.complete();
      await managed.close();
      saveManagedRecord(f.root, { ...readManagedRecord(f.root, f.summary.id)!, released: false });
      const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const pages = [Promise.withResolvers<unknown>(), Promise.withResolvers<unknown>()];
      let reads = 0;
      f.intercept((method) => {
        if (method !== "thread/queue/list") return;
        const index = reads++;
        entered[index]!.resolve();
        return pages[index]!.promise;
      });
      const request = { operation: "queue-list", sessionId: f.summary.id };
      const first = f.web.managedQueueList(request);
      await entered[0]!.promise;
      const second = f.web.managedQueueList(request);
      const both = Promise.allSettled([first, second]);
      const reader = f.servers.at(-1)!;
      try {
        await entered[1]!.promise;
        pages[firstToFinish]!.resolve({ data: [{ id: "first" }], nextCursor: null });
        await expect([first, second][firstToFinish]).resolves.toMatchObject({
          data: [{ id: "first" }],
        });
        expect(reader.connected).toBe(true);
        expect(() => acquireManagedSessionLease(f.root, f.summary.id)()).toThrow(
          "session-managed-by-another-runtime",
        );
      } finally {
        for (const page of pages) page.resolve({ data: [], nextCursor: null });
        await both;
      }
      await expect([first, second][1 - firstToFinish]).resolves.toMatchObject({ data: [] });
      expect(reader.closed).toBe(true);
      acquireManagedSessionLease(f.root, f.summary.id)();
    },
  );

  it.each([null, "agentkib/0.167.0"])(
    "sends once after an observed cold queue while another read is pending (%s)",
    async (userAgent) => {
      const f = fixture();
      f.setServerUserAgent(userAgent);
      await f.send();
      const managed = f.servers.at(-1)!;
      managed.complete();
      await managed.close();
      saveManagedRecord(f.root, { ...readManagedRecord(f.root, f.summary.id)!, released: false });
      const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const pages = [Promise.withResolvers<unknown>(), Promise.withResolvers<unknown>()];
      const closeStarted = Promise.withResolvers<void>();
      const allowClose = Promise.withResolvers<void>();
      let reads = 0;
      let coldReader: (typeof f.servers)[number] | undefined;
      f.intercept((method, _params, server) => {
        if (method !== "thread/queue/list") return;
        coldReader ??= server;
        if (server !== coldReader) return { data: [{ id: "after-write" }], nextCursor: null };
        if (reads === 0) {
          const close = server.close.bind(server);
          server.close = async () => {
            closeStarted.resolve();
            await allowClose.promise;
            await close();
            pages[1]!.reject(new Error("Codex app-server session closed"));
          };
        }
        const index = reads++;
        entered[index]!.resolve();
        return pages[index]!.promise;
      });
      const request = { operation: "queue-list", sessionId: f.summary.id };
      const first = f.web.managedQueueList(request);
      await entered[0]!.promise;
      const second = f.web.managedQueueList(request);
      const secondSettled = Promise.allSettled([second]);
      await Promise.race([entered[1]!.promise, secondSettled]);
      let later: ReturnType<typeof f.web.managedQueueList> | undefined;
      try {
        pages[0]!.resolve({ data: [], nextCursor: null });
        await expect(first).resolves.toMatchObject({ complete: true, data: [] });
        const send = f.send({ text: "Synthetic send after an observed queue" });
        const started = await Promise.race([
          closeStarted.promise.then(() => true),
          send.then(() => false),
        ]);
        if (started) {
          expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
          later = f.web.managedQueueList(request);
          allowClose.resolve();
        }
        await expect(send).resolves.toMatchObject({ accepted: true });
        await expect(second).resolves.toMatchObject({
          complete: true,
          data: [{ id: "after-write" }],
        });
        await expect(later).resolves.toMatchObject({
          complete: true,
          data: [{ id: "after-write" }],
        });
        expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(2);
        expect(f.servers).toHaveLength(3);
      } finally {
        allowClose.resolve();
        for (const page of pages) page.resolve({ data: [], nextCursor: null });
        await Promise.allSettled([second, later]);
      }
    },
  );

  it("can open a writer while the cold reader is still verifying its native thread", async () => {
    const f = fixture();
    await f.send();
    const managed = f.servers.at(-1)!;
    managed.complete();
    await managed.close();
    saveManagedRecord(f.root, { ...readManagedRecord(f.root, f.summary.id)!, released: false });
    const verifying = Promise.withResolvers<void>();
    const thread = Promise.withResolvers<unknown>();
    let reader: (typeof f.servers)[number] | undefined;
    f.intercept((method, _params, server) => {
      if (method !== "thread/read" || reader) return;
      reader = server;
      const close = server.close.bind(server);
      server.close = async () => {
        await close();
        thread.reject(new Error("Codex app-server session closed"));
      };
      verifying.resolve();
      return thread.promise;
    });
    const read = f.web.managedQueueList({ operation: "queue-list", sessionId: f.summary.id });
    const settled = Promise.allSettled([read]);
    await verifying.promise;
    try {
      await expect(f.send()).resolves.toMatchObject({ accepted: true });
      await expect(read).resolves.toMatchObject({ complete: true, data: [] });
      expect(reader?.closed).toBe(true);
      expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(2);
      expect(f.servers).toHaveLength(3);
    } finally {
      thread.resolve({ thread: { id: nativeId, cwd: f.workspace } });
      await settled;
    }
  });

  it.each([false, true])(
    "does not open a writer if the cold reader lease cannot be acquired (%s)",
    async (externalTakesLease) => {
      const f = fixture();
      await f.send();
      const managed = f.servers.at(-1)!;
      managed.complete();
      await managed.close();
      saveManagedRecord(f.root, { ...readManagedRecord(f.root, f.summary.id)!, released: false });
      const reading = Promise.withResolvers<void>();
      const page = Promise.withResolvers<unknown>();
      let releaseExternal: (() => void) | undefined;
      f.intercept((method, _params, server) => {
        if (method !== "thread/queue/list") return;
        const close = server.close.bind(server);
        server.close = async () => {
          page.reject(new Error("Codex app-server session closed"));
          if (!externalTakesLease) throw new Error("Codex app-server process did not close");
          await close();
          // A separate lease wins in the gap between close and the real acquisition.
          releaseExternal = acquireManagedSessionLease(f.root, f.summary.id);
        };
        reading.resolve();
        return page.promise;
      });
      const read = f.web.managedQueueList({ operation: "queue-list", sessionId: f.summary.id });
      const settled = Promise.allSettled([read]);
      await reading.promise;
      const reader = f.servers.at(-1)!;
      try {
        expect(await f.send()).toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
          ...(externalTakesLease && { reason: "session-managed-by-another-runtime" }),
        });
        expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
        expect(f.servers).toHaveLength(2);
        expect(reader.closed).toBe(externalTakesLease);
        expect(() => acquireManagedSessionLease(f.root, f.summary.id)()).toThrow(
          "session-managed-by-another-runtime",
        );
      } finally {
        releaseExternal?.();
        if (!reader.closed) {
          reader.closed = true;
          reader.connected = false;
          reader.emit("close");
        }
        page.resolve({ data: [], nextCursor: null });
        await settled;
      }
    },
  );

  it("waits for a closing cold Codex queue reader before opening its successor", async () => {
    const f = fixture();
    await f.send();
    const managed = f.servers.at(-1)!;
    managed.complete();
    await managed.close();
    const record = readManagedRecord(f.root, f.summary.id)!;
    saveManagedRecord(f.root, { ...record, released: false });
    const closing = Promise.withResolvers<void>();
    const allowClose = Promise.withResolvers<void>();
    let reads = 0;
    f.intercept((method, _params, server) => {
      if (method !== "thread/queue/list") return;
      if (++reads === 1) {
        const close = server.close.bind(server);
        server.close = async () => {
          closing.resolve();
          await allowClose.promise;
          await close();
        };
      }
      return { data: [{ id: `item-${reads}` }], nextCursor: null };
    });
    const request = { operation: "queue-list", sessionId: f.summary.id };
    const first = f.web.managedQueueList(request);
    await closing.promise;
    const second = f.web.managedQueueList(request);
    const both = Promise.all([first, second]);
    allowClose.resolve();
    expect(await both).toMatchObject([{ data: [{ id: "item-1" }] }, { data: [{ id: "item-2" }] }]);
    expect(f.servers).toHaveLength(3);
  });

  it("does not cache a failed cold Codex queue read", async () => {
    const f = fixture();
    await f.send();
    const managed = f.servers.at(-1)!;
    managed.complete();
    await managed.close();
    const record = readManagedRecord(f.root, f.summary.id)!;
    saveManagedRecord(f.root, { ...record, released: false });
    const request = { operation: "queue-list", sessionId: f.summary.id };
    await expect(f.web.managedQueueList(request)).resolves.toMatchObject({ data: [] });
    let attempts = 0;
    f.intercept((method) => {
      if (method === "thread/queue/list" && ++attempts === 1)
        return new Error("synthetic native read timeout");
    });
    const release = acquireManagedSessionLease(f.root, f.summary.id);
    try {
      await expect(f.web.managedQueueList(request)).rejects.toThrow(
        "session-managed-by-another-runtime",
      );
      expect(attempts).toBe(0);
    } finally {
      release();
    }
    await expect(f.web.managedQueueList(request)).rejects.toThrow("synthetic native read timeout");
    await expect(f.web.managedQueueList(request)).resolves.toMatchObject({ data: [] });
    expect(attempts).toBe(2);
  });

  it("reads an inactive session without a runner and only resumes it on send", async () => {
    const f = fixture();
    expect(await f.live()).toMatchObject({
      status: "idle",
      executionLocation: null,
      sendEnabled: true,
      ownershipReason: null,
    });
    expect(f.start).not.toHaveBeenCalled();
    expect(await f.send()).toMatchObject({ accepted: true });
    expect(f.methods).toContain("thread/resume");
    expect(f.methods).toContain("turn/start");
    expect(commandOperations(f.root, f.summary.id)).toEqual(["send"]);
    expect(f.follower).not.toHaveBeenCalled();
    expect(await f.live()).toMatchObject({ executionLocation: "agentkib" });
  });

  it.each([true, false])(
    "saves a cold session policy without resuming and verifies it on send (native match: %s)",
    async (nativeMatch) => {
      const f = fixture();
      f.setModels([
        {
          model: "model-a",
          isDefault: true,
          supportedReasoningEfforts: [{ reasoningEffort: "high" }],
          serviceTiers: [{ id: "priority" }],
        },
      ]);
      const state = await f.live();
      const requestId = randomUUID();
      const change = {
        operation: "settings",
        sessionId: f.summary.id,
        requestId,
        deviceId: "fixture",
        runtimeBootId: state.runtimeBootId,
        expectedRevision: state.revision,
        experimentalEnabled: true,
        policyId: "workspace-write-auto-review",
      };
      const saved = await f.web.managedControl(change);
      expect(saved).toMatchObject({ accepted: true, requestId, appliesTo: "next-turn" });
      expect(await f.web.managedControl(change)).toEqual(saved);
      expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
        status: "accepted",
        sessionId: f.summary.id,
      });
      expect(readManagedRecord(f.root, f.summary.id)).toMatchObject({
        policy_id: "workspace-write-auto-review",
        released: true,
        snapshot: { revision: 1 },
      });
      expect(f.start).not.toHaveBeenCalled();
      expect(commandOperations(f.root, f.summary.id)).toEqual(["settings"]);

      f.setPolicyReply({
        ...(!nativeMatch ? { approvalsReviewer: "user" } : {}),
        reasoningEffort: "high",
        serviceTier: "priority",
      });
      const sent = await f.send();
      expect(f.requests.find(({ method }) => method === "thread/resume")?.params).toMatchObject({
        threadId: nativeId,
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
        sandbox: "workspace-write",
      });
      const turn = f.requests.find(({ method }) => method === "turn/start");
      if (nativeMatch) {
        expect(sent).toMatchObject({ accepted: true });
        expect(turn?.params).toMatchObject({
          approvalsReviewer: "auto_review",
          effort: "high",
          serviceTier: "priority",
        });
      } else {
        expect(sent).toMatchObject({
          controlOutcome: "not-dispatched",
          reason: "codex-policy-mismatch",
        });
        expect(turn).toBeUndefined();
      }
      expect(readUnknownManagedCommands(f.root, f.summary.id)).toEqual([]);
      expect(commandOperations(f.root, f.summary.id)).toEqual(["settings", "send"]);
    },
  );

  it.each([
    { name: "on", serviceTier: "priority" },
    { name: "off", serviceTier: null },
  ])(
    "saves the next-turn model and effort with Fast $name without resuming Codex",
    async ({ serviceTier }) => {
      const f = fixture();
      f.setModels([
        { model: "model-a", isDefault: true },
        {
          model: "model-b",
          supportedReasoningEfforts: [{ reasoningEffort: "high" }],
          serviceTiers: [{ id: "priority", name: "Fast" }],
        },
      ]);
      const readSettings = () =>
        f.web.managedSettingsState({ operation: "settings-state", sessionId: f.summary.id });
      expect(await readSettings()).toMatchObject({ available: true });
      expect(readManagedRecord(f.root, f.summary.id)).toBeNull();
      const state = await f.live();
      expect(
        await f.web.managedControl({
          operation: "settings",
          sessionId: f.summary.id,
          requestId: randomUUID(),
          deviceId: "fixture",
          runtimeBootId: state.runtimeBootId,
          expectedRevision: state.revision,
          experimentalEnabled: true,
          model: "model-b",
          effort: "high",
          serviceTier,
        }),
      ).toMatchObject({ accepted: true });
      expect(await readSettings()).toMatchObject({
        available: true,
        settings: {
          applicationStatus: "pending",
          selected: { model: "model-b", effort: "high", serviceTier },
          current: { model: null, serviceTier: null },
        },
      });
      expect(await f.live()).toMatchObject({ sendEnabled: true, executionLocation: null });
      expect(f.methods).not.toContain("thread/resume");
      expect(f.methods).not.toContain("turn/start");
      expect(commandOperations(f.root, f.summary.id)).toEqual(["settings"]);

      // Codex can still report its inherited Fast tier while the local clear is pending.
      if (serviceTier === null) f.setPolicyReply({ serviceTier: "priority" });
      const requestId = randomUUID();
      expect(await f.send({ requestId })).toMatchObject({ accepted: true, requestId });
      expect(f.requests.find(({ method }) => method === "thread/resume")?.params).toMatchObject({
        threadId: nativeId,
        cwd: f.workspace,
        approvalPolicy: "on-request",
        serviceTier,
      });
      expect(f.requests.find(({ method }) => method === "turn/start")?.params).toMatchObject({
        threadId: nativeId,
        clientUserMessageId: requestId,
        model: "model-b",
        effort: "high",
        serviceTier,
        approvalPolicy: "on-request",
      });
      expect(commandOperations(f.root, f.summary.id)).toEqual(["settings", "send"]);
    },
  );

  it("reports a definite writer refusal without an unknown command or follower fallback", async () => {
    const f = fixture();
    vi.spyOn(CodexFollowerConnection, "supported").mockReturnValue(false);
    f.setFailure(
      new CodexAppServerError({
        code: -32600,
        message: `thread ${nativeId} already has an active writer`,
      }),
    );
    const result = await f.send();
    expect(result).toMatchObject({
      accepted: false,
      completed: false,
      controlOutcome: "not-dispatched",
      reason: "codex-owner-busy",
    });
    expect(readUnknownManagedCommands(f.root, f.summary.id)).toEqual([]);
    expect(await f.live()).toMatchObject({
      executionLocation: "external",
      ownershipReason: "codex-owner-busy",
      sendEnabled: false,
    });
    expect(f.follower).not.toHaveBeenCalled();
    expect(f.methods).not.toContain("turn/start");
  });

  it("keeps an observed unknown outcome above a cached writer conflict in catalog without another ownership probe", async () => {
    const f = fixture();
    vi.spyOn(f.store.sessions, "list").mockReturnValue([
      f.summary as ReturnType<typeof f.store.sessions.list>[number],
    ]);
    const lockDirectory = path.join(f.home, "thread-writer-locks");
    mkdirSync(lockDirectory, { recursive: true });
    const release = acquirePortableFileLease(path.join(lockDirectory, `${nativeId}.lock`));
    cleanups.push(release);
    expect(await f.live()).toMatchObject({ reason: "codex-owner-busy" });
    const requestId = randomUUID();
    claimManagedCommand(f.root, requestId, f.summary.id, "synthetic-unknown", "fixture", {
      operation: "send",
    });
    dispatchManagedCommand(f.root, requestId);
    expect(await f.live()).toMatchObject({
      reason: "control-outcome-unconfirmed",
      sendEnabled: false,
    });
    f.version.mockClear();
    const methods = [...f.methods];
    const catalog = (await f.web.request({ operation: "catalog" })) as {
      sessions: Array<Record<string, unknown>>;
    };
    expect(catalog.sessions.find((row) => row.id === f.summary.id)?.continuation).toMatchObject({
      reason: "control-outcome-unconfirmed",
      ownershipReason: null,
    });
    expect(f.version).not.toHaveBeenCalled();
    expect(f.methods).toEqual(methods);
  });
  it("leaves the message unsent when native resume times out and never retries it automatically", async () => {
    const f = fixture();
    f.setFailure(new Error("Codex app-server request timed out"));
    const requestId = randomUUID();
    expect(await f.send({ requestId })).toMatchObject({
      requestId,
      accepted: false,
      controlOutcome: "not-dispatched",
    });
    expect(readUnknownManagedCommands(f.root, f.summary.id)).toEqual([]);
    expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
      found: true,
      status: "not-dispatched",
      operation: "send",
      ack: { controlOutcome: "not-dispatched" },
    });
    expect(commandOperations(f.root, f.summary.id)).toEqual(["send"]);
    f.setFailure(undefined);
    expect(await f.live()).toMatchObject({ sendEnabled: true });
    expect(f.methods.filter((method) => method === "thread/resume")).toHaveLength(1);
    expect(f.follower).not.toHaveBeenCalled();
    expect(f.methods).not.toContain("turn/start");
    expect(await f.send()).toMatchObject({ accepted: true });
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
  });

  it("reconciles a legacy adoption with one read-only Codex probe and restores controls", async () => {
    const f = fixture();
    const requestId = dispatchLegacyAdoption(f);
    f.intercept((method) =>
      method === "thread/read"
        ? { thread: { id: nativeId, cwd: f.workspace, status: { type: "notLoaded" } } }
        : undefined,
    );
    expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
      status: "unknown",
    });
    const [live, capabilities] = await Promise.all([
      f.live(),
      f.web.managedQuery({
        operation: "capabilities",
        sessionId: f.summary.id,
        experimentalEnabled: true,
      }),
    ]);
    expect(live).toMatchObject({ sendEnabled: true, executionLocation: null });
    expect(capabilities).toMatchObject({
      features: { send: { available: true }, settings: { available: true } },
    });
    expect(f.requests.filter(({ method }) => method === "thread/read")).toEqual([
      { method: "thread/read", params: { threadId: nativeId, includeTurns: false } },
    ]);
    expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
      status: "accepted",
      operation: "adopt",
      ack: { reconciled: true, completed: false },
    });
    expect(commandOperations(f.root, f.summary.id)).toEqual(["adopt"]);
    expect(
      await f.web.managedSettingsState({ operation: "settings-state", sessionId: f.summary.id }),
    ).toMatchObject({ available: true });
    expect(f.methods).not.toContain("thread/resume");
    expect(f.methods).not.toContain("turn/start");
  });

  it.each([true, false])(
    "reconciles a lost turn response on restart only for the same request ID (match: %s)",
    async (matches) => {
      const f = fixture();
      const firstLive = await f.live();
      const requestId = randomUUID();
      f.setTurnFailure(new Error("native turn response lost"));
      expect(await f.sendWithState(firstLive, { requestId })).toMatchObject({
        controlOutcome: "unknown",
      });
      await f.web.closeAsync();
      f.setReadTurns([
        {
          id: "started-before-shutdown",
          status: "completed",
          items: [{ type: "userMessage", clientId: matches ? requestId : randomUUID() }],
        },
      ]);
      const readStart = f.requests.length;
      const restarted = new WebReadRequests(f.store, f.readers, f.root, () => 0n, {
        CODEX_HOME: f.home,
        HOME: f.root,
        PATH: f.bin,
      });
      cleanups.push(() => restarted.closeAsync());
      const [live, capabilities] = await Promise.all([
        restarted.request({
          operation: "live",
          sessionId: f.summary.id,
          experimentalEnabled: true,
        }),
        restarted.managedQuery({
          operation: "capabilities",
          sessionId: f.summary.id,
          experimentalEnabled: true,
        }),
      ]);
      expect(live).toMatchObject({
        executionLocation: null,
        sendEnabled: matches,
        reason: matches ? null : "control-outcome-unconfirmed",
      });
      expect(capabilities).toMatchObject({
        features: { send: { available: matches }, settings: { available: matches } },
      });
      expect(f.requests.slice(readStart)).toEqual([
        { method: "thread/read", params: { threadId: nativeId, includeTurns: true } },
      ]);
      const receipt = readControlReceipt(f.root, { requestId, deviceId: "fixture" });
      if (matches) {
        expect(receipt).toMatchObject({
          status: "accepted",
          operation: "send",
          requestId,
          ack: { runtimeBootId: firstLive.runtimeBootId, reconciled: true, completed: false },
        });
        expect(readUnknownManagedCommands(f.root, f.summary.id)).toEqual([]);
      } else {
        expect(receipt).toMatchObject({ status: "unknown", operation: "send", requestId });
        expect(readUnknownManagedCommands(f.root, f.summary.id)).toHaveLength(1);
      }
      expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
    },
  );

  it.each([
    "proved",
    "unconfirmed",
    "busy",
    "fork-writer",
    "native-queue",
    "conversation",
  ] as const)("checks a previous-runtime Worker or conversation send (%s)", async (previous) => {
    const f = fixture();
    const live = await f.live();
    const requestId = randomUUID();
    const request = {
      operation: "send",
      text: "Previous delegation",
      requestId,
      deviceId: "fixture",
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      sessionId: f.summary.id,
    };
    f.setTurnFailure(new Error("native turn response lost"));
    expect(await f.web.managedControl(request)).toMatchObject({ controlOutcome: "unknown" });
    await f.web.closeAsync();
    f.setTurnFailure(undefined);

    const busy = previous === "busy" || previous === "fork-writer";
    const writerId = previous === "fork-writer" ? forkId : nativeId;
    const rolloutId = previous === "fork-writer" ? `${forkId}_${nativeId}` : nativeId;
    const transcript = path.join(f.home, "sessions", `rollout-${rolloutId}.jsonl`);
    mkdirSync(path.dirname(transcript), { recursive: true });
    writeFileSync(
      transcript,
      f.history +
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "item_completed",
            thread_id: nativeId,
            turn_id: "previous-turn",
            item: {
              type: "UserMessage",
              client_id: previous === "proved" ? requestId : randomUUID(),
            },
          },
        }) +
        "\n",
    );
    f.readers.verifiedCodexReadTranscript = () => transcript;
    const writerDirectory = path.join(f.home, "thread-writer-locks");
    mkdirSync(writerDirectory, { recursive: true });
    if (busy)
      cleanups.push(acquirePortableFileLease(path.join(writerDirectory, `${writerId}.lock`)));
    const queuedId = randomUUID();
    if (previous === "native-queue") {
      claimManagedCommand(f.root, queuedId, f.summary.id, "queued", "fixture", {
        operation: "queue-add",
        executionMode: "codex-managed",
        workspaceId: "workspace",
        runtimeBootId: request.runtimeBootId,
      });
      dispatchManagedCommand(f.root, queuedId);
    }

    const restarted = new WebReadRequests(f.store, f.readers, f.root, () => 0n, {
      CODEX_HOME: f.home,
      HOME: f.root,
      PATH: f.bin,
    });
    cleanups.push(() => restarted.closeAsync());
    const provider = restarted.codexSessionProvider() as CodexSessionProvider;
    const before = [...f.requests];
    const launches = f.start.mock.calls.length;
    const next =
      previous === "conversation"
        ? await provider.live(f.summary.id, true)
        : await provider.workerLive(f.summary.id, false);
    const stillFenced = busy || previous === "native-queue";
    expect(next.reason).toBe(stillFenced ? "control-outcome-unconfirmed" : null);
    const calls =
      previous === "conversation"
        ? [...before, { method: "thread/read", params: { threadId: nativeId, includeTurns: true } }]
        : before;
    expect(f.requests).toEqual(calls);
    if (previous !== "conversation") expect(f.start).toHaveBeenCalledTimes(launches);
    const receipt = () => readControlReceipt(f.root, { requestId, deviceId: "fixture" });
    expect(receipt()).toMatchObject({
      requestId,
      status: previous === "proved" ? "accepted" : "unknown",
    });
    expect(readUnknownManagedCommands(f.root, f.summary.id).map((row) => row.requestId)).toEqual(
      busy ? [requestId] : previous === "native-queue" ? [queuedId] : [],
    );
    if (stillFenced) return;

    expect(await restarted.managedControl(request)).toMatchObject({
      requestId,
      accepted: previous === "proved",
      controlOutcome: previous === "proved" ? "accepted" : "unknown",
    });
    expect(f.requests).toEqual(calls);
    const controls = await provider.workerLive(f.summary.id, true, "send");
    expect(controls.sendEnabled).toBe(true);
    const nextId = randomUUID();
    expect(
      await restarted.managedControl({
        ...request,
        text: "Next delegation",
        requestId: nextId,
        runtimeBootId: controls.runtimeBootId,
        expectedRevision: controls.revision,
      }),
    ).toMatchObject({ accepted: true, requestId: nextId });
    expect(
      f.requests
        .filter(({ method }) => method === "turn/start")
        .map(({ params }) => (params as { clientUserMessageId: string }).clientUserMessageId),
    ).toEqual([requestId, nextId]);
    expect(receipt()).toMatchObject({ status: previous === "proved" ? "accepted" : "unknown" });
  });

  it("retains the legacy adoption fence if the native read returns another thread", async () => {
    const f = fixture();
    const requestId = dispatchLegacyAdoption(f);
    f.intercept((method) =>
      method === "thread/read"
        ? { thread: { id: forkId, cwd: f.workspace, status: { type: "idle" } } }
        : undefined,
    );
    expect(await f.live()).toMatchObject({
      reason: "control-outcome-unconfirmed",
      sendEnabled: false,
    });
    expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
      status: "unknown",
    });
    expect(f.methods).toContain("thread/read");
    expect(f.methods).not.toContain("thread/resume");
    expect(f.methods).not.toContain("turn/start");
  });

  it("rejects a fresh standalone adoption without opening a runner or creating a receipt", async () => {
    const f = fixture();
    const requestId = randomUUID();
    await expect(
      f.web.managedLifecycle({
        operation: "adopt",
        requestId,
        deviceId: "fixture",
        sessionId: f.summary.id,
      }),
    ).rejects.toThrow();
    expect(f.start).not.toHaveBeenCalled();
    expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
      found: false,
    });
  });

  it("forks a busy source through a reader without resuming or changing the source", async () => {
    const f = fixture();
    vi.spyOn(CodexFollowerConnection, "supported").mockReturnValue(false);
    const directory = path.join(f.home, "thread-writer-locks");
    mkdirSync(directory);
    const release = acquirePortableFileLease(path.join(directory, `${nativeId}.lock`));
    cleanups.push(release);
    const state = await f.live();
    expect(state).toMatchObject({ reason: "codex-owner-busy" });
    const result = await f.web.managedControl({
      operation: "fork",
      sessionId: f.summary.id,
      requestId: randomUUID(),
      deviceId: "fixture",
      runtimeBootId: state.runtimeBootId,
      expectedRevision: state.revision,
      experimentalEnabled: true,
    });
    expect(result).toMatchObject({ accepted: true, sourceSessionId: f.summary.id });
    expect(f.methods).toContain("thread/read");
    expect(f.methods).toContain("thread/fork");
    expect(f.methods).not.toContain("thread/resume");
    expect(readManagedRecord(f.root, f.summary.id)).toBeNull();
    expect(f.follower).not.toHaveBeenCalled();
    const catalog = (await f.web.request({ operation: "catalog" })) as {
      sessions: Array<Record<string, unknown>>;
    };
    expect(catalog.sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: result.sessionId,
          forked_from_session_id: f.summary.id,
        }),
      ]),
    );
  });

  it("releases after a completed turn is idle and automatically resumes an old released adoption", async () => {
    vi.useFakeTimers();
    const f = fixture();
    await f.send();
    f.servers[0]!.complete();
    await vi.advanceTimersByTimeAsync(61_000);
    expect(f.servers[0]!.connected).toBe(false);
    expect(readManagedRecord(f.root, f.summary.id)).toMatchObject({
      adopted: true,
      released: true,
    });
    expect(await f.live()).toMatchObject({ sendEnabled: true, executionLocation: null });
    expect(await f.send()).toMatchObject({ accepted: true });
    expect(f.methods.filter((method) => method === "thread/resume")).toHaveLength(2);
  });

  it.each(["idle", "leave", "release"] as const)(
    "finishes %s retirement before transferring its lease to another runtime",
    async (reason) => {
      vi.useFakeTimers();
      const acquire = acquireManagedSessionLease;
      let afterRelease: (() => void) | undefined;
      vi.spyOn(managedSessionLocks, "acquireManagedSessionLease").mockImplementation((data, id) => {
        const release = acquire(data, id);
        return () => {
          release();
          const transferred = afterRelease;
          afterRelease = undefined;
          transferred?.();
        };
      });
      const f = fixture();
      await f.send();
      f.servers[0]!.complete();
      await f.live();
      let transferredRecord: Record<string, unknown> | null = null;
      let otherRelease: (() => void) | undefined;
      cleanups.push(() => otherRelease?.());
      afterRelease = () => {
        // Another process can acquire immediately after the native file lease is released.
        otherRelease = acquire(f.root, f.summary.id);
        transferredRecord = readManagedRecord(f.root, f.summary.id)!;
        saveManagedRecord(f.root, {
          ...transferredRecord,
          released: false,
          snapshot: { status: "running", revision: 99, turnId: "other-runtime-turn" },
        });
      };
      if (reason === "release") {
        expect(
          await f.web.managedLifecycle({
            operation: "release",
            sessionId: f.summary.id,
            requestId: randomUUID(),
            deviceId: "fixture",
          }),
        ).toMatchObject({ accepted: true, released: true });
      } else {
        if (reason === "leave") f.leave();
        await vi.advanceTimersByTimeAsync(reason === "leave" ? 1000 : 61_000);
      }
      expect(transferredRecord).toMatchObject({ released: true });
      expect(readManagedRecord(f.root, f.summary.id)).toMatchObject({
        released: false,
        snapshot: { status: "running", revision: 99, turnId: "other-runtime-turn" },
      });
    },
  );

  it.each(["resume", "create", "fork"] as const)(
    "records a refused %s startup before transferring its lease",
    async (operation) => {
      vi.useFakeTimers();
      const f = fixture();
      if (operation === "resume") {
        await f.send();
        f.servers[0]!.complete();
        await vi.advanceTimersByTimeAsync(61_000);
      }
      const live = await f.live();
      f.intercept((method, _params, server) => {
        if (method !== "collaborationMode/list") return;
        // Lose the new connection before any user input can be written.
        server.connected = false;
        return new Error("fixture-startup-refused");
      });
      const acquire = acquireManagedSessionLease;
      let transferredRecord: Record<string, unknown> | null = null;
      let otherRelease: (() => void) | undefined;
      cleanups.push(() => otherRelease?.());
      vi.spyOn(managedSessionLocks, "acquireManagedSessionLease").mockImplementation((data, id) => {
        const release = acquire(data, id);
        let transferred = false;
        return () => {
          release();
          if (transferred) return;
          transferred = true;
          otherRelease = acquire(data, id);
          transferredRecord = readManagedRecord(data, id)!;
          saveManagedRecord(data, {
            ...transferredRecord,
            released: false,
            snapshot: { status: "running", revision: 99, turnId: "other-runtime-turn" },
          });
        };
      });
      const request = { requestId: randomUUID(), deviceId: "fixture" };
      const result =
        operation === "fork"
          ? await f.web.managedControl({
              ...request,
              operation,
              sessionId: f.summary.id,
              runtimeBootId: live.runtimeBootId,
              expectedRevision: live.revision,
              experimentalEnabled: true,
            })
          : operation === "resume"
            ? await f.web.managedResume({
                ...request,
                operation,
                sessionId: f.summary.id,
                runtimeBootId: live.runtimeBootId,
                expectedRevision: live.revision,
                experimentalEnabled: true,
              })
            : await f.web.managedLifecycle({
                ...request,
                operation,
                ...(operation === "create"
                  ? { workspaceId: "workspace", policyId: "workspace-write-on-request" }
                  : { sessionId: f.summary.id }),
              });
      expect(result).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "fixture-startup-refused",
      });
      expect(transferredRecord).toMatchObject({
        released: true,
        snapshot: { reason: "fixture-startup-refused" },
      });
      expect(readManagedRecord(f.root, String(result.sessionId))).toMatchObject({
        released: false,
        snapshot: { status: "running", revision: 99, turnId: "other-runtime-turn" },
      });
    },
  );

  it.each([false, true])(
    "keeps an unarchive lease through its durable result (closure fails: %s)",
    async (failClose) => {
      vi.useFakeTimers();
      const f = fixture();
      await f.send();
      f.servers[0]!.complete();
      await vi.advanceTimersByTimeAsync(61_000);
      saveManagedRecord(f.root, { ...readManagedRecord(f.root, f.summary.id)!, archived: true });
      const live = await f.live();
      const start = f.start.getMockImplementation()!;
      f.start.mockImplementation(async (...args) => {
        const server = await start(...args);
        if (failClose) f.servers.at(-1)!.closeFailure = new Error("unarchive did not close");
        return server;
      });
      const acquire = acquireManagedSessionLease;
      let transferredRecord: Record<string, unknown> | null = null;
      vi.spyOn(managedSessionLocks, "acquireManagedSessionLease").mockImplementation((data, id) => {
        const release = acquire(data, id);
        return () => {
          transferredRecord = readManagedRecord(data, id);
          release();
        };
      });
      const pending = f.web.managedUnarchive({
        operation: "unarchive",
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
      });
      if (failClose) {
        await expect(pending).rejects.toThrow("unarchive did not close");
        expect(transferredRecord).toBeNull();
        expect(() => acquire(f.root, f.summary.id)).toThrow("session-managed-by-another-runtime");
        const server = f.servers.at(-1)!;
        server.closed = true;
        server.emit("close");
        const release = acquire(f.root, f.summary.id);
        release();
      } else {
        expect(await pending).toMatchObject({ accepted: true, requiresResume: true });
        expect(transferredRecord).toMatchObject({ archived: false, released: true });
      }
    },
  );

  it.each([false, true])(
    "waits for the active turn after the last subscriber leaves, then releases (active goal: %s)",
    async (activeGoal) => {
      vi.useFakeTimers();
      const f = fixture();
      await f.send();
      if (activeGoal) f.servers[0]!.activateGoal();
      expect(await f.live()).toMatchObject({ status: "running" });
      f.leave();
      await vi.advanceTimersByTimeAsync(61_000);
      expect(f.servers[0]!.connected).toBe(true);
      expect(f.methods).not.toContain("turn/interrupt");
      f.servers[0]!.complete();
      if (activeGoal) expect(await f.live()).toMatchObject({ goal: { status: "active" } });
      await vi.advanceTimersByTimeAsync(1000);
      expect(f.servers[0]!.connected).toBe(false);
      expect(readManagedRecord(f.root, f.summary.id)).toMatchObject({ released: true });
    },
  );

  it("preserves an idle active goal while a subscriber still observes the session", async () => {
    vi.useFakeTimers();
    const f = fixture();
    await f.send();
    f.servers[0]!.activateGoal();
    f.servers[0]!.complete();
    expect(await f.live()).toMatchObject({ status: "idle", goal: { status: "active" } });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(f.servers[0]!.connected).toBe(true);
    expect(f.methods).not.toContain("turn/interrupt");
  });

  it.each([
    ["spawn", false],
    ["spawn", true],
    ["preflight", false],
    ["preflight", true],
  ] as const)(
    "remembers a subscriber leaving during %s (active goal: %s)",
    async (phase, activeGoal) => {
      vi.useFakeTimers();
      const f = fixture();
      const state = await f.live();
      let entered!: () => void, release!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      if (phase === "spawn") {
        const implementation = f.start.getMockImplementation()!;
        f.start.mockImplementation(async (...args) => {
          entered();
          await gate;
          return implementation(...args);
        });
      } else {
        f.version.mockImplementationOnce(async () => {
          entered();
          await gate;
          return { reason: null };
        });
      }
      const pending = f.sendWithState(state);
      await started;
      f.leave();
      await vi.advanceTimersByTimeAsync(3000);
      release();
      expect(await pending).toMatchObject({ accepted: true });
      if (activeGoal) f.servers[0]!.activateGoal();
      await vi.advanceTimersByTimeAsync(61_000);
      expect(f.servers[0]!.connected).toBe(true);
      expect(f.methods).not.toContain("turn/interrupt");
      f.servers[0]!.complete();
      await vi.advanceTimersByTimeAsync(1000);
      expect(f.servers[0]!.connected).toBe(false);
    },
  );

  it.each([false, true])(
    "does not invent a departing subscriber for background startup (active goal: %s)",
    async (activeGoal) => {
      vi.useFakeTimers();
      const f = fixture();
      f.leave();
      // Historical observations without a runner or an admitted control do not survive.
      f.web.observeSession(f.summary.id);
      await f.send();
      if (activeGoal) f.servers[0]!.activateGoal();
      f.servers[0]!.complete();
      await vi.advanceTimersByTimeAsync(1000);
      expect(f.servers[0]!.connected).toBe(true);
      await vi.advanceTimersByTimeAsync(61_000);
      expect(f.servers[0]!.connected).toBe(activeGoal);
      expect(f.methods).not.toContain("turn/interrupt");
    },
  );

  it("records a short subscription during startup until the last concurrent control finishes", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.leave();
    const state = await f.live();
    const implementation = f.start.getMockImplementation()!;
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.start.mockImplementation(async (...args) => {
      entered();
      await gate;
      return implementation(...args);
    });
    const pending = f.sendWithState(state);
    await started;
    f.web.observeSession(f.summary.id);
    expect(await f.sendWithState(state, { operation: "stop" })).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
    });
    release();
    expect(await pending).toMatchObject({ accepted: true });
    f.servers[0]!.activateGoal();
    f.servers[0]!.complete();
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.servers[0]!.connected).toBe(false);
    expect(f.methods).not.toContain("turn/interrupt");
  });

  it("retains a short subscription between constructing and registering the startup runner", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.leave();
    const state = await f.live();
    const hydrate = ManagedCodexState.prototype.hydrate;
    let observed = false;
    vi.spyOn(ManagedCodexState.prototype, "hydrate").mockImplementationOnce(function (
      this: ManagedCodexState,
      ...args
    ) {
      const result = hydrate.apply(this, args);
      // Attach constructs its return value synchronously after hydration; this
      // runs before its awaiting caller can register that runner.
      queueMicrotask(() => {
        observed = true;
        f.web.observeSession(f.summary.id);
      });
      return result;
    });
    expect(await f.sendWithState(state)).toMatchObject({ accepted: true });
    expect(observed).toBe(true);
    f.servers[0]!.activateGoal();
    f.servers[0]!.complete();
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.servers[0]!.connected).toBe(false);
    expect(f.methods).not.toContain("turn/interrupt");
  });

  it.each(["subscription", "live"] as const)(
    "records an existing runner observation through %s before the next timer tick",
    async (via) => {
      vi.useFakeTimers();
      const f = fixture();
      f.leave();
      await f.send();
      if (via === "subscription") f.web.observeSession(f.summary.id);
      else {
        f.observe();
        await f.live();
        f.leave();
      }
      f.servers[0]!.activateGoal();
      f.servers[0]!.complete();
      await vi.advanceTimersByTimeAsync(1000);
      expect(f.servers[0]!.connected).toBe(false);
    },
  );

  it("keeps the runner and lease fenced when shutdown is not confirmed, then cleans up on real close", async () => {
    vi.useFakeTimers();
    const f = fixture();
    await f.send();
    const server = f.servers[0]!;
    server.complete();
    server.closeFailure = new Error("process did not close after termination");
    await vi.advanceTimersByTimeAsync(61_000);
    expect(server.connected).toBe(false);
    expect(await f.live()).toMatchObject({
      reason: "control-outcome-unconfirmed",
      executionLocation: "agentkib",
      sendEnabled: false,
    });
    expect(() => acquireManagedSessionLease(f.root, f.summary.id)).toThrow(
      "session-managed-by-another-runtime",
    );
    expect(await f.send()).toMatchObject({
      controlOutcome: "not-dispatched",
      reason: "control-outcome-unconfirmed",
    });
    server.closed = true;
    server.emit("close");
    const release = acquireManagedSessionLease(f.root, f.summary.id);
    release();
    expect(await f.live()).toMatchObject({ executionLocation: null, sendEnabled: true });
  });

  it("keeps an old CLI read only and rejects sending with a correlated reason", async () => {
    const f = fixture();
    f.version.mockResolvedValue({
      executable: "/fixture/codex",
      reason: "codex-cli-version-too-old",
    });
    expect(await f.live()).toMatchObject({
      sendEnabled: false,
      reason: "codex-cli-version-too-old",
    });
    expect(await f.send()).toMatchObject({
      controlOutcome: "not-dispatched",
      reason: "codex-cli-version-too-old",
    });
    expect(f.start).not.toHaveBeenCalled();
  });

  it("refreshes ownership after the other writer leaves without changing the source", async () => {
    vi.useFakeTimers();
    const f = fixture();
    const directory = path.join(f.home, "thread-writer-locks");
    mkdirSync(directory);
    const release = acquirePortableFileLease(path.join(directory, `${nativeId}.lock`));
    try {
      expect(await f.live()).toMatchObject({ ownershipReason: "codex-owner-busy" });
    } finally {
      release();
    }
    await vi.advanceTimersByTimeAsync(4000);
    expect(await f.live()).toMatchObject({
      ownershipReason: null,
      executionLocation: null,
      sendEnabled: true,
    });
    expect(f.start).not.toHaveBeenCalled();
  });

  it("uses metadata-only app-server readers for inspection, settings, resources and goals", async () => {
    const f = fixture();
    expect(
      await f.web.managedReconcile({
        operation: "reconcile",
        sessionId: f.summary.id,
        deviceId: "fixture",
        requestId: randomUUID(),
      }),
    ).toMatchObject({ reconciled: true });
    expect(
      await f.web.managedSettingsState({ operation: "settings-state", sessionId: f.summary.id }),
    ).toMatchObject({ available: true });
    expect(await f.web.request({ operation: "resources", sessionId: f.summary.id })).toMatchObject({
      available: true,
      executionMode: "codex-managed",
    });
    expect(await f.web.request({ operation: "goal", sessionId: f.summary.id })).toMatchObject({
      available: true,
      executionMode: "codex-managed",
    });
    expect(f.methods).not.toContain("thread/resume");
    expect(f.follower).not.toHaveBeenCalled();
    expect(f.servers.every((server) => !server.connected)).toBe(true);
  });

  it("reads settings and the last usage report of an idle indexed session without resuming it", async () => {
    const f = fixture(true);
    const updatedAt = "2026-10-19T00:01:00Z";
    const events = [
      { type: "turn_context", payload: { model: "last-model", effort: "xhigh" } },
      {
        type: "event_msg",
        timestamp: updatedAt,
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { total_tokens: 75584 },
            total_token_usage: { total_tokens: 397857 },
            model_context_window: 258400,
          },
        },
      },
    ];
    writeFileSync(
      f.compressedTranscript,
      zstdCompressSync(f.history + events.map((event) => JSON.stringify(event) + "\n").join("")),
    );

    const settings = { operation: "settings-state", sessionId: f.summary.id };
    expect(await f.web.managedSettingsState(settings)).not.toHaveProperty("historicalSettings");
    const read = () => f.web.sessionProviderSettingsState({ ...settings, includeHistorical: true });
    expect(await read()).toMatchObject({
      available: true,
      provider: { contextUsage: "live" },
      historicalSettings: { modelId: "last-model", effort: "xhigh" },
      historicalUsage: {
        historical: true,
        state: "stale",
        usedTokens: 75584,
        contextWindow: 258400,
        updatedAt,
      },
      settings: { selected: { model: null, effort: null }, current: { model: null, effort: null } },
    });
    f.version.mockResolvedValue({ reason: "codex-cli-unavailable" });
    expect(await read()).toMatchObject({
      available: false,
      historicalSettings: { modelId: "last-model", effort: "xhigh" },
      historicalUsage: { historical: true, usedTokens: 75584 },
    });
    expect(f.methods).not.toContain("thread/resume");
    expect(f.methods).not.toContain("turn/start");
    expect(readManagedRecord(f.root, f.summary.id)).toBeNull();
  });

  it("records a stale native queue append as not dispatched before any native write", async () => {
    const f = fixture();
    expect(await f.send()).toMatchObject({ accepted: true });
    const live = await f.live();
    const requestId = randomUUID();
    const append = () =>
      f.sendWithState(live, {
        operation: "queue-add",
        requestId,
        expectedRevision: Number(live.revision) - 1,
        text: "Stale input",
      });
    const refusal = await append();
    expect(refusal).toMatchObject({
      requestId,
      sessionId: f.summary.id,
      runtimeBootId: live.runtimeBootId,
      accepted: false,
      completed: false,
      controlOutcome: "not-dispatched",
      reason: "stale_state",
    });
    expect(await append()).toEqual(refusal);
    expect(f.methods).not.toContain("thread/queue/add");
    expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
      status: "not-dispatched",
    });
  });

  it("keeps a native queue append unknown if the reply is lost after writing", async () => {
    const f = fixture();
    expect(await f.send()).toMatchObject({ accepted: true });
    f.intercept((method) => {
      if (method === "thread/queue/add") return new Error("stale-or-disabled-control");
    });
    expect(await f.send({ operation: "queue-add", text: "Possibly queued input" })).toMatchObject({
      accepted: false,
      controlOutcome: "unknown",
    });
    expect(f.methods.filter((method) => method === "thread/queue/add")).toHaveLength(1);
  });

  it("preserves native steering and automatically consumed queue operations", async () => {
    const f = fixture();
    await f.send();
    const state = await f.live();
    const base = {
      sessionId: f.summary.id,
      deviceId: "fixture",
      runtimeBootId: state.runtimeBootId,
      expectedRevision: state.revision,
      experimentalEnabled: true,
      turnId: "new-turn",
      text: "More",
    };
    expect(
      await f.web.managedControl({ ...base, operation: "steer", requestId: randomUUID() }),
    ).toMatchObject({ accepted: true });
    expect(
      await f.web.managedControl({ ...base, operation: "queue-add", requestId: randomUUID() }),
    ).toMatchObject({ accepted: true });
    expect(f.methods).toContain("turn/steer");
    expect(f.methods).toContain("thread/queue/add");
  });

  it("observes the accepted stop only after the exact native turn records an interruption", async () => {
    const f = fixture(true);
    const transcript = f.compressedTranscript.slice(0, -".zst".length);
    writeFileSync(transcript, f.history);
    rmSync(f.compressedTranscript);
    expect(await f.send()).toMatchObject({ accepted: true });
    const live = await f.live();
    const requestId = randomUUID();
    const deviceId = "fixture";
    const turnId = live.turnId;
    expect(turnId).toBe("new-turn");
    f.intercept((method) => (method === "turn/interrupt" ? {} : undefined));
    const accepted = await f.web.managedControl({
      operation: "stop",
      sessionId: f.summary.id,
      requestId,
      deviceId,
      turnId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
    });
    expect(accepted).toMatchObject({ accepted: true, completed: false });
    f.servers[0]!.complete({ status: "interrupted" });
    expect(await f.live()).toMatchObject({ status: "idle", turnId: null });
    const lookup = { requestId, deviceId };
    const pending = readControlReceipt(f.root, lookup);
    if (!("ack" in pending) || !pending.ack || typeof pending.ack !== "object")
      throw new Error("missing stop acknowledgment");
    const provider = f.web.codexSessionProvider();
    if (!(provider instanceof CodexSessionProvider)) throw new Error("missing Codex provider");
    const receipt = () => provider.receipt(readControlReceipt(f.root, lookup), deviceId);
    const writeNative = (...payloads: unknown[]) =>
      writeFileSync(
        transcript,
        f.history +
          payloads.map((payload) => JSON.stringify({ type: "event_msg", payload }) + "\n").join(""),
      );
    writeNative(
      { type: "task_complete", turn_id: turnId },
      { type: "turn_aborted", turn_id: "another-turn", reason: "interrupted" },
    );
    expect(await receipt()).toMatchObject({ status: "accepted", completionObserved: false });
    writeNative({ type: "turn_aborted", turn_id: turnId, reason: "interrupted" });
    const completed = await receipt();
    expect(completed).toMatchObject({
      status: "accepted",
      completionObserved: true,
      ack: { ...pending.ack, completed: true, completionObserved: true, turnId },
    });
    expect(readControlReceipt(f.root, lookup)).toEqual(completed);
    expect(await receipt()).toEqual(completed);
    expect(f.methods.filter((method) => method === "turn/interrupt")).toHaveLength(1);
    expect(f.start).toHaveBeenCalledTimes(1);
  });

  it("keeps a missing CLI distinct from an old CLI", async () => {
    const f = fixture();
    f.version.mockResolvedValue({ reason: "codex-cli-unavailable" });
    expect(await f.live()).toMatchObject({ reason: "codex-cli-unavailable", sendEnabled: false });
    expect(await f.send()).toMatchObject({
      controlOutcome: "not-dispatched",
      reason: "codex-cli-unavailable",
    });
    expect(f.start).not.toHaveBeenCalled();
  });
});

describe("Codex Desktop follow", () => {
  function holdWriterLock(f: ReturnType<typeof fixture>) {
    const directory = path.join(f.home, "thread-writer-locks");
    mkdirSync(directory, { recursive: true });
    const release = acquirePortableFileLease(path.join(directory, `${nativeId}.lock`));
    cleanups.push(release);
    return release;
  }

  function followerFixture(
    options: {
      deferred?: boolean;
      revision?: number;
      turn?: boolean;
      approval?: boolean | Record<string, unknown>;
      question?: boolean;
      settings?: boolean;
      homeDirectory?: string;
      publish?: (
        sessionId: string,
        type: "state" | "text-delta" | "item-upsert" | "snapshot",
        payload: Record<string, unknown>,
        live: Record<string, unknown>,
      ) => void;
    } = {},
  ) {
    const f = fixture(
      false,
      undefined,
      {},
      options.publish,
      options.homeDirectory ?? "home",
      options.deferred ? () => false : undefined,
    );
    vi.spyOn(CodexFollowerConnection, "supported").mockReturnValue(true);
    vi.spyOn(codexFollowerLocks, "acquireCodexFollowerOperationLock").mockReturnValue(() => {});
    const release = holdWriterLock(f);
    const turnId = options.turn || options.approval || options.question ? "followed-turn" : null;
    const requests = options.approval
      ? [
          {
            id: "approval-1",
            method: "item/commandExecution/requestApproval",
            params: {
              threadId: nativeId,
              turnId: "followed-turn",
              command: "ls",
              cwd: f.workspace,
              availableDecisions: ["accept", "decline"],
              ...(typeof options.approval === "object" ? options.approval : {}),
            },
          },
        ]
      : options.question
        ? [
            {
              id: "question-1",
              method: "item/tool/requestUserInput",
              params: {
                threadId: nativeId,
                turnId: "followed-turn",
                questions: [
                  {
                    id: "choice",
                    question: "Pick one",
                    options: [{ label: "A" }, { label: "B" }],
                  },
                ],
              },
            },
          ]
        : [];
    const state = new CodexFollowerState(nativeId, "fixture-owner");
    const setSnapshot = (
      revision = options.revision ?? 1,
      model = "model-a",
      effort = "low",
      snapshotRequests: unknown[] = requests,
    ) =>
      state.notification({
        type: "broadcast",
        sourceClientId: "fixture-owner",
        method: "thread-stream-state-changed",
        version: 11,
        params: {
          conversationId: nativeId,
          hostId: "local",
          change: {
            type: "snapshot",
            revision,
            conversationState: {
              id: nativeId,
              hostId: "local",
              requests: snapshotRequests,
              threadRuntimeStatus: { type: turnId ? "active" : "idle" },
              turns: turnId ? [{ turnId, status: "inProgress", items: [] }] : [],
              ...(options.settings
                ? {
                    modelProvider: "openai",
                    latestModel: model,
                    latestReasoningEffort: effort,
                    cwd: f.workspace,
                  }
                : {}),
            },
          },
        },
      });
    setSnapshot();
    if (options.settings) {
      f.intercept((method) =>
        method === "config/read" ? { config: { model_provider: "openai" } } : undefined,
      );
      f.setModels([
        {
          model: "model-a",
          supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
        },
        {
          model: "model-b",
          supportedReasoningEfforts: [{ reasoningEffort: "medium" }],
          defaultReasoningEffort: "medium",
        },
      ]);
    }
    const bridge = {
      connected: true,
      selectedState: state,
      connection: {
        endpoint: path.join(f.home, "ipc", "ipc.sock"),
        clientId: "fixture-follower",
        desktopVersion: "26.1121.1",
        settingsCatalogExecutable: options.settings ? path.join(f.bin, "codex") : undefined,
      },
      supportsThreadSettings: options.settings === true,
      observeLive: vi.fn(async () => state),
      refresh: vi.fn(async () => state),
      readModelSettings: vi.fn(async () => state.nativeModelSettings()),
      updateModelSettings: vi.fn<CodexFollowerBridge["updateModelSettings"]>(),
      verifyModelSettings: vi.fn<CodexFollowerBridge["verifyModelSettings"]>(),
      mutate: vi.fn(
        async (
          _method: string,
          _params: Record<string, unknown>,
          _revision: number,
          onDispatch: () => void,
        ) => {
          onDispatch();
          return {};
        },
      ),
      close: vi.fn(() => {
        bridge.connected = false;
      }),
    };
    f.follower.mockResolvedValue(bridge as unknown as CodexFollowerBridge);
    return { f, state, bridge, release, setSnapshot };
  }

  it.each(["turn", "approval", "question", "idle"] as const)(
    "uses the attached %s snapshot for account handoff without counting an extra runner",
    async (kind) => {
      const { f, bridge } = followerFixture({ revision: 3, [kind]: true });
      const provider = f.web.codexSessionProvider();
      const live = await f.live();
      expect(live).toMatchObject({ executionMode: "codex-follower" });
      const active = kind !== "idle";
      expect(bridge.selectedState.activeTurn()).toBe(active ? "followed-turn" : null);
      await expect(provider.accountBlock!()).resolves.toEqual(
        active ? { reason: "running-turn", count: 1 } : undefined,
      );
      expect([...provider.runningSessionIds!()]).toEqual([]);
      bridge.close();
      await expect(provider.accountBlock!()).resolves.toBeUndefined();
    },
  );

  it.each(["native write", "owner wait fallback"] as const)(
    "refuses an abandoned Worker task before follower %s",
    async (boundary) => {
      const { f, bridge } = followerFixture({ deferred: true });
      const provider = f.web.codexSessionProvider() as CodexSessionProvider;
      const state = await provider.workerLive(f.summary.id, true, "send");
      expect(state).toMatchObject({ executionLocation: "external" });
      let abandoned = false;
      let sent = 0;
      bridge.mutate.mockImplementationOnce(async (_method, _params, _revision, onDispatch) => {
        abandoned = true;
        if (boundary === "owner wait fallback") throw new Error("Codex IPC disconnected");
        onDispatch();
        sent++;
        return {};
      });
      const requestId = randomUUID();
      const resolved: string[] = [];
      cleanups.push(observeManagedCommandResolutions(f.root, (id) => resolved.push(id)));
      const reply = await provider.deferCodexSend(
        {
          operation: "send",
          sessionId: f.summary.id,
          requestId,
          deviceId: "fixture",
          runtimeBootId: state.runtimeBootId,
          expectedRevision: state.revision,
          experimentalEnabled: true,
          text: "Worker task",
        },
        {
          leadId: "lead",
          laneId: "worker",
          sessionId: f.summary.id,
          workspaceId: f.summary.workspace_id,
          deviceId: "fixture",
        },
        false,
        { callerWait: createLeadCallerWait(() => abandoned) },
      );
      expect(bridge.mutate).toHaveBeenCalledOnce();
      expect(sent).toBe(0);
      expect(reply).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "lead-unavailable",
      });
      expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
        status: "not-dispatched",
        ack: { reason: "lead-unavailable" },
      });
      expect(resolved.filter((id) => id === requestId)).toHaveLength(1);
      expect(await provider.ownerWaitScheduleList()).toEqual([]);
      expect(f.methods).not.toContain("turn/start");
    },
  );

  it("projects writable Codex follower model and effort while keeping Fast read-only", async () => {
    const { f, state } = followerFixture({ settings: true });
    expect(
      await f.web.sessionProviderSettingsState({
        operation: "settings-state",
        sessionId: f.summary.id,
      }),
    ).toMatchObject({
      executionMode: "codex-follower",
      writeScope: state.settingsWriteScope,
      revision: 1,
      models: [{ id: "model-a" }, { id: "model-b" }],
      settings: {
        current: { model: "model-a", effort: "low" },
        writable: { model: true, effort: true, serviceTier: false },
      },
    });
    expect(
      await f.web.managedQuery({
        operation: "capabilities",
        sessionId: f.summary.id,
        experimentalEnabled: true,
      }),
    ).toMatchObject({
      features: { settings: { available: true } },
    });
    expect(f.methods).not.toContain("thread/resume");
    expect(f.methods).not.toContain("thread/start");
  });

  it.each([
    "accepted",
    "declined",
    "readback-failed",
    "ack-missing",
    "stale-scope",
    "fast",
    "unlisted",
    "policy",
    "running",
  ])("uses scoped Codex follower settings receipts for %s", async (scenario) => {
    const { f, state, bridge, setSnapshot } = followerFixture({
      settings: true,
      turn: scenario === "running" || scenario === "policy",
    });
    const live = await f.live();
    bridge.updateModelSettings.mockImplementation(async ({ onDispatch, onApplied, next }) => {
      onDispatch();
      if (scenario === "declined") return false;
      if (scenario === "ack-missing") throw new Error("missing ack");
      onApplied();
      if (scenario === "readback-failed") throw new Error("missing readback");
      setSnapshot(2, next.model, next.effort ?? "low");
      return true;
    });
    const request = {
      operation: "settings",
      sessionId: f.summary.id,
      requestId: randomUUID(),
      deviceId: "fixture",
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      expectedSettingsScope: scenario === "stale-scope" ? randomUUID() : state.settingsWriteScope,
      experimentalEnabled: true,
      model: scenario === "unlisted" ? "unknown-model" : "model-b",
      ...(scenario === "fast" ? { serviceTier: "fast" } : {}),
      ...(scenario === "policy" ? { policyId: "full-access-on-request" } : {}),
    };
    if (scenario === "running") {
      expect(
        await f.web.managedQuery({
          operation: "capabilities",
          sessionId: f.summary.id,
          experimentalEnabled: true,
        }),
      ).toMatchObject({ features: { settings: { available: true } } });
    }
    const result = await f.web.managedControl(request);
    if (scenario === "accepted" || scenario === "running") {
      expect(result).toMatchObject({ accepted: true, completed: true, appliesTo: "next-turn" });
      expect(bridge.updateModelSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          next: { model: "model-b", effort: "medium", modelProvider: "openai" },
        }),
      );
      if (scenario === "running") {
        expect(state.status).toBe("running");
        expect(state.activeTurn()).toBe("followed-turn");
      }
    } else if (scenario === "readback-failed" || scenario === "ack-missing") {
      expect(result).toMatchObject({ accepted: false, controlOutcome: "unknown" });
      const pending = readUnknownManagedCommands(f.root, f.summary.id);
      expect(pending).toHaveLength(1);
      if (scenario === "readback-failed")
        expect(pending[0]!.evidence).toHaveProperty("followerSettings");
      else expect(pending[0]!.evidence).not.toHaveProperty("followerSettings");
      setSnapshot(2, "model-b", "medium");
      bridge.verifyModelSettings.mockResolvedValue(true);
      await f.live();
      expect(bridge.verifyModelSettings).toHaveBeenCalledTimes(
        scenario === "readback-failed" ? 1 : 0,
      );
      expect(readUnknownManagedCommands(f.root, f.summary.id)).toHaveLength(
        scenario === "readback-failed" ? 0 : 1,
      );
    } else {
      expect(result).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
      expect(readUnknownManagedCommands(f.root, f.summary.id)).toEqual([]);
      expect(bridge.updateModelSettings).toHaveBeenCalledTimes(scenario === "declined" ? 1 : 0);
    }
    expect(f.methods).not.toContain("thread/resume");
    expect(f.methods).not.toContain("thread/start");
  });

  it("follows the Codex owner when the writer lock is held", async () => {
    const { f, bridge } = followerFixture({ revision: 7 });
    const live = await f.live();
    expect(live).toMatchObject({
      executionMode: "codex-follower",
      executionLocation: "external",
      ownershipReason: null,
      reason: null,
      sendEnabled: true,
      revision: 7,
      workspaceId: "workspace",
      sessionId: f.summary.id,
    });
    expect(f.follower).toHaveBeenCalledWith(
      path.join(f.home, "ipc", "ipc.sock"),
      nativeId,
      expect.any(Function),
    );
    expect(bridge.observeLive).toHaveBeenCalled();
    expect(f.start).not.toHaveBeenCalled();
    expect(f.methods).not.toContain("thread/resume");
  });

  it("tells a lead when a lane's turn in the Codex app waits or ends", async () => {
    const { f, state } = followerFixture({ approval: true, revision: 3 });
    const ended: unknown[] = [];
    const waiting: unknown[] = [];
    f.web.observeLanes({
      turnEnded: (...args) => ended.push(args),
      waiting: (...args) => waiting.push(args),
    });
    expect(await f.live()).toMatchObject({ executionMode: "codex-follower" });
    const publish = f.follower.mock.calls[0]![2] as (snapshot: unknown) => void;
    const change = (revision: number, turns: unknown[], requests: unknown[] = []) => {
      state.notification({
        type: "broadcast",
        sourceClientId: "fixture-owner",
        method: "thread-stream-state-changed",
        version: 11,
        params: {
          conversationId: nativeId,
          hostId: "local",
          change: {
            type: "snapshot",
            revision,
            conversationState: {
              id: nativeId,
              hostId: "local",
              requests,
              threadRuntimeStatus: { type: requests.length ? "active" : "idle" },
              turns,
            },
          },
        },
      });
      publish(state.streamSnapshot());
    };
    const running = [{ turnId: "followed-turn", status: "inProgress", items: [] }];
    // The approval it waits for is told once, however often the Codex app's state changes.
    change(4, running, [
      {
        id: "approval-1",
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: nativeId,
          turnId: "followed-turn",
          command: "ls",
          cwd: f.workspace,
          availableDecisions: ["accept", "decline"],
        },
      },
    ]);
    change(5, running, [
      {
        id: "approval-1",
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: nativeId,
          turnId: "followed-turn",
          command: "ls",
          cwd: f.workspace,
          availableDecisions: ["accept", "decline"],
        },
      },
    ]);
    expect(waiting).toEqual([[f.summary.id, "followed-turn", "awaiting-approval"]]);
    const provider = f.web.codexSessionProvider();
    await expect(provider.accountBlock!()).resolves.toEqual({ reason: "running-turn", count: 1 });
    change(6, running);
    change(7, [{ turnId: "followed-turn", status: "completed", durationMs: 61_000, items: [] }]);
    change(8, [{ turnId: "followed-turn", status: "completed", durationMs: 61_000, items: [] }]);
    expect(ended).toEqual([[f.summary.id, "followed-turn", "completed", 61_000]]);
    await expect(provider.accountBlock!()).resolves.toBeUndefined();
  });

  it("keeps the busy choice and backs off when no Codex owner is found", async () => {
    const f = fixture();
    vi.spyOn(CodexFollowerConnection, "supported").mockReturnValue(true);
    holdWriterLock(f);
    f.follower.mockRejectedValue(new CodexDesktopConnectionError("codex-desktop-owner-missing"));
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    expect(await f.live()).toMatchObject({
      executionLocation: "external",
      ownershipReason: "codex-owner-busy",
      sendEnabled: true,
      ownerWaitAvailable: true,
    });
    expect(f.follower).toHaveBeenCalledTimes(1);
    expect(await f.live()).toMatchObject({ ownershipReason: "codex-owner-busy" });
    expect(f.follower).toHaveBeenCalledTimes(1);
    now += 5_001;
    expect(await f.live()).toMatchObject({ ownershipReason: "codex-owner-busy" });
    expect(f.follower).toHaveBeenCalledTimes(2);
    expect(f.start).not.toHaveBeenCalled();
  });

  const noDesktopListener = (code: "ENOENT" | "ECONNREFUSED") =>
    new CodexDesktopConnectionError("codex-desktop-ipc-unavailable", {
      cause: Object.assign(new Error("synthetic endpoint failure"), { code }),
    });

  it.each(["ENOENT", "ECONNREFUSED"] as const)(
    "allows waiting for an unattributed writer until the IPC listener returns (%s)",
    async (code) => {
      const { f, bridge } = followerFixture({ turn: true });
      const open = vi.spyOn(CodexDesktopApp.prototype, "openThread").mockResolvedValue(false);
      let now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now);
      f.follower.mockRejectedValue(noDesktopListener(code));
      const capabilities = () =>
        f.web.managedQuery({
          operation: "capabilities",
          sessionId: f.summary.id,
          experimentalEnabled: true,
        });

      const busy = {
        executionMode: "codex-managed",
        executionLocation: "external",
        ownershipReason: "codex-owner-busy",
        reason: "codex-owner-busy",
      };
      const live = await f.live();
      expect(live).toMatchObject({
        ...busy,
        sendEnabled: true,
        stopEnabled: false,
        ownerWaitAvailable: true,
      });
      expect(live).not.toHaveProperty("codexDesktopVersion");
      expect(await capabilities()).toMatchObject({
        ...busy,
        features: { send: { available: true }, stop: { available: false } },
      });
      expect(f.follower).toHaveBeenCalledOnce();
      expect(bridge.mutate).not.toHaveBeenCalled();
      expect(f.start).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();

      f.follower.mockResolvedValue(bridge as unknown as CodexFollowerBridge);
      now += 5_001;
      expect(await f.live()).toMatchObject({
        executionMode: "codex-follower",
        codexDesktopVersion: bridge.connection.desktopVersion,
        reason: null,
        stopEnabled: true,
      });
      expect(await capabilities()).toMatchObject({
        executionMode: "codex-follower",
        codexDesktopVersion: bridge.connection.desktopVersion,
        features: { stop: { available: true } },
      });
      expect(f.start).not.toHaveBeenCalled();
    },
  );

  it("resumes the same native thread on explicit send after a held lock is released", async () => {
    const { f, release } = followerFixture();
    f.follower.mockRejectedValue(noDesktopListener("ECONNREFUSED"));
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const before = await f.live();
    expect(before).toMatchObject({ reason: "codex-owner-busy", ownerWaitAvailable: true });
    expect(f.start).not.toHaveBeenCalled();

    release();
    expect(await f.sendWithState(before, { deviceId: "desktop-local" })).toMatchObject({
      accepted: true,
    });
    expect(f.methods.filter((method) => method === "thread/resume")).toHaveLength(1);
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
    expect(readManagedRecord(f.root, f.summary.id)?.native_id).toBe(nativeId);
  });

  function holdDesktopWriterWithRetainedDescriptor(f: ReturnType<typeof fixture>) {
    const lock = path.join(f.home, "thread-writer-locks", nativeId + ".lock");
    const descriptor = openSync(lock, "r+");
    cleanups.push(() => closeSync(descriptor));
    const flock = nativeBindings()
      .load("/usr/lib/libSystem.B.dylib")
      .func("int flock(int fd, int operation)");
    expect(flock(descriptor, 2 | 4)).toBe(0);
    const unlock = () => expect(flock(descriptor, 8)).toBe(0);
    const { dev, ino } = fstatSync(descriptor, { bigint: true });
    const uid = process.getuid!();
    const app = path.join(f.root, "Codex.app", "Contents", "MacOS", "Codex");
    vi.spyOn(CodexDesktopApp, "supported").mockReturnValue(true);
    vi.spyOn(Commands.prototype, "run").mockImplementation(async (program, args) => {
      // The same descriptor and history bit remain observable after LOCK_UN.
      const listing = {
        "/usr/sbin/lsof": [
          ["p39", "u" + uid, "\n"].join("\0"),
          ["f4", "G0x4003;0x2", "D0x" + dev.toString(16), "i" + ino, "\n"].join("\0"),
        ].join(""),
        "/bin/ps": "39 1 " + uid + " " + app + "\n",
        "/usr/libexec/PlistBuddy": args.includes("Print :CFBundleIdentifier")
          ? "com.openai.codex\n"
          : "26.1120.50957\n",
      };
      if (!(program in listing)) throw new Error("Unexpected writer discovery command: " + program);
      return {
        bytes: Buffer.from(listing[program as keyof typeof listing]),
        success: true,
        truncated: false,
        error: "",
        exitCode: 0,
      };
    });
    return { lock, unlock };
  }

  it.skipIf(process.platform !== "darwin")(
    "ignores an App descriptor that stays open after unlocking during IPC discovery",
    async () => {
      const { f, release } = followerFixture();
      release();
      const { lock, unlock } = holdDesktopWriterWithRetainedDescriptor(f);
      f.follower.mockImplementationOnce(async () => {
        unlock();
        throw noDesktopListener("ENOENT");
      });

      const live = await f.live();
      expect(managedSessionLocks.existingFileLeaseBusy(lock)).toBe(false);
      expect(live).toMatchObject({ sendEnabled: true });
      expect(live).not.toHaveProperty("reason", "codex-desktop-ipc-unavailable");
      expect(f.start).not.toHaveBeenCalled();
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "queues a send when CLI takes the same thread within the IPC probe cooldown",
    async () => {
      const { f, release } = followerFixture();
      release();
      const { lock, unlock } = holdDesktopWriterWithRetainedDescriptor(f);
      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now);
      f.follower.mockRejectedValue(noDesktopListener("ECONNREFUSED"));

      await f.live();
      expect(f.follower).toHaveBeenCalledOnce();
      unlock();
      holdWriterLock(f);
      expect(managedSessionLocks.existingFileLeaseBusy(lock)).toBe(true);

      const live = await f.live();
      expect(f.follower).toHaveBeenCalledOnce();
      expect(live).toMatchObject({
        reason: "codex-owner-busy",
        ownerWaitAvailable: true,
        sendEnabled: true,
      });
      expect(await f.sendWithState(live, { deviceId: "desktop-local" })).toMatchObject({
        accepted: true,
        status: "waiting-for-owner",
        reason: "codex-waiting-for-owner",
      });
      expect(f.start).not.toHaveBeenCalled();
    },
  );

  it("retains the wait queue on an endpoint timeout", async () => {
    const { f } = followerFixture();
    f.follower.mockRejectedValue(
      new CodexDesktopConnectionError("codex-desktop-ipc-unavailable", {
        cause: Object.assign(new Error("synthetic timeout"), { code: "ETIMEDOUT" }),
      }),
    );
    expect(await f.live()).toMatchObject({
      reason: "codex-owner-busy",
      ownerWaitAvailable: true,
      sendEnabled: true,
    });
    expect(f.start).not.toHaveBeenCalled();
  });

  it("retains the queue when a long Codex HOME may use a mapped socket", async () => {
    const { f } = followerFixture({ homeDirectory: "long-codex-home-".repeat(7) });
    f.follower.mockRejectedValue(noDesktopListener("ENOENT"));
    const live = await f.live();
    expect(live).toMatchObject({
      reason: "codex-owner-busy",
      ownerWaitAvailable: true,
      sendEnabled: true,
    });
    expect(await f.sendWithState(live, { deviceId: "desktop-local" })).toMatchObject({
      accepted: true,
      status: "waiting-for-owner",
    });
    expect(f.start).not.toHaveBeenCalled();
  });

  it("keeps the busy choice when the platform does not support following", async () => {
    const f = fixture();
    vi.spyOn(CodexFollowerConnection, "supported").mockReturnValue(false);
    holdWriterLock(f);
    expect(await f.live()).toMatchObject({
      executionLocation: "external",
      ownershipReason: "codex-owner-busy",
      sendEnabled: true,
      ownerWaitAvailable: true,
    });
    expect(f.follower).not.toHaveBeenCalled();
    expect(f.start).not.toHaveBeenCalled();
  });

  // What Codex's app-server answers a resume while another process writes the thread.
  const activeWriter = () =>
    new CodexAppServerError({
      code: -32600,
      message: `thread ${nativeId} already has an active writer`,
    });

  it("keeps sending open while the Codex app holds the thread with no window on it", async () => {
    const f = fixture();
    vi.spyOn(CodexFollowerConnection, "supported").mockReturnValue(true);
    holdWriterLock(f);
    f.setFailure(activeWriter());
    f.follower.mockRejectedValue(new CodexDesktopConnectionError("codex-desktop-owner-missing"));
    const running = vi.spyOn(CodexDesktopApp.prototype, "running").mockResolvedValue(true);
    const open = vi.spyOn(CodexDesktopApp.prototype, "openThread").mockResolvedValue(true);
    expect(await f.live()).toMatchObject({
      executionLocation: "external",
      ownershipReason: "codex-owner-busy",
      sendEnabled: true,
      ownerHandoff: true,
    });
    const capabilities = (await f.web.managedQuery({
      operation: "capabilities",
      sessionId: f.summary.id,
      experimentalEnabled: true,
    })) as { features: Record<string, unknown> };
    expect(capabilities.features).toMatchObject({
      send: { available: true },
      attachments: { available: true },
      settings: { available: false, reason: "codex-owner-busy" },
      "queue-add": { available: false, reason: "codex-owner-busy" },
    });
    // Looking at the session does not move the app's page.
    expect(open).not.toHaveBeenCalled();

    // With no desktop route, the confirmed lock permits one deferred send.
    running.mockResolvedValue(false);
    const busy = await f.live();
    expect(busy).toMatchObject({
      ownershipReason: "codex-owner-busy",
      sendEnabled: true,
      ownerWaitAvailable: true,
    });
    expect(busy).not.toHaveProperty("ownerHandoff");
    const receipt = await f.sendWithState(busy, { deviceId: "desktop-local" });
    expect(receipt).toMatchObject({
      accepted: true,
      status: "waiting-for-owner",
      reason: "codex-waiting-for-owner",
    });
    expect(
      await f.web.managedQueueList({
        operation: "queue-list",
        sessionId: f.summary.id,
      }),
    ).toMatchObject({
      data: [{ id: receipt.requestId, status: "pending", reason: "codex-waiting-for-owner" }],
    });
    expect(open).not.toHaveBeenCalled();
    expect(f.methods).not.toContain("turn/start");
  });

  it("asks the Codex app to show the thread when a message is sent, then sends through it", async () => {
    const { f, bridge } = followerFixture({ revision: 4 });
    f.setFailure(activeWriter());
    let shown = false;
    f.follower.mockImplementation(async () => {
      if (!shown) throw new CodexDesktopConnectionError("codex-desktop-owner-missing");
      return bridge as unknown as CodexFollowerBridge;
    });
    vi.spyOn(CodexDesktopApp.prototype, "running").mockResolvedValue(true);
    const open = vi.spyOn(CodexDesktopApp.prototype, "openThread").mockImplementation(async () => {
      shown = true;
      return true;
    });
    const state = await f.live();
    expect(state).toMatchObject({ sendEnabled: true, ownerHandoff: true });
    const requestId = randomUUID();
    expect(await f.sendWithState(state, { requestId })).toMatchObject({ accepted: true });
    expect(open).toHaveBeenCalledExactlyOnceWith(nativeId);
    // The message goes to the app under its own receipt, against the app's revision.
    expect(bridge.mutate).toHaveBeenCalledWith(
      "thread-follower-start-turn",
      {
        conversationId: nativeId,
        turnStart: {
          request: {
            threadId: nativeId,
            clientUserMessageId: requestId,
            input: [{ type: "text", text: "Continue", text_elements: [] }],
          },
        },
      },
      4,
      expect.any(Function),
    );
    expect(f.methods).not.toContain("turn/start");
    const ledger = openManagedLedger(f.root)!;
    try {
      const row = ledger
        .prepare("SELECT evidence FROM managed_commands WHERE request_id=?")
        .get(requestId) as { evidence: string };
      expect(JSON.parse(row.evidence)).toMatchObject({ executionMode: "codex-follower" });
    } finally {
      ledger.close();
    }
    // From now on the session follows the app.
    expect(await f.live()).toMatchObject({
      executionMode: "codex-follower",
      ownershipReason: null,
    });
  });

  it("offers a Worker send an owner handoff before opening a window or starting a writer", async () => {
    const { f, bridge } = followerFixture({ revision: 4 });
    let shown = false;
    f.follower.mockImplementation(async () => {
      if (!shown) throw new CodexDesktopConnectionError("codex-desktop-owner-missing");
      return bridge as unknown as CodexFollowerBridge;
    });
    vi.spyOn(CodexDesktopApp.prototype, "running").mockResolvedValue(true);
    const open = vi.spyOn(CodexDesktopApp.prototype, "openThread").mockImplementation(async () => {
      shown = true;
      return true;
    });
    const provider = f.web.codexSessionProvider() as CodexSessionProvider;
    const state = await provider.workerLive(f.summary.id, true, "send");
    expect(state).toMatchObject({
      ownershipReason: "codex-owner-busy",
      sendEnabled: true,
      ownerHandoff: true,
    });
    expect(open).not.toHaveBeenCalled();
    const requestId = randomUUID();
    expect(
      await provider.workerDesktopSend({
        operation: "send",
        sessionId: f.summary.id,
        requestId,
        deviceId: "fixture-worker-lead",
        runtimeBootId: state.runtimeBootId,
        expectedRevision: state.revision,
        experimentalEnabled: true,
        text: "Continue",
      }),
    ).toMatchObject({ accepted: true });
    expect(open).toHaveBeenCalledExactlyOnceWith(nativeId);
    expect(bridge.mutate).toHaveBeenCalledExactlyOnceWith(
      "thread-follower-start-turn",
      {
        conversationId: nativeId,
        turnStart: {
          request: {
            threadId: nativeId,
            clientUserMessageId: requestId,
            input: [{ type: "text", text: "Continue", text_elements: [] }],
          },
        },
      },
      4,
      expect.any(Function),
    );
    expect(f.methods).toContain("account/read");
    expect(f.methods).not.toContain("thread/resume");
    expect(f.methods).not.toContain("thread/start");
  });

  it("queues without dispatching when the Codex app does not take the thread", async () => {
    const f = fixture(false, undefined, { AGENTKIB_CODEX_HANDOFF_TIMEOUT_MS: "600" });
    vi.spyOn(CodexFollowerConnection, "supported").mockReturnValue(true);
    holdWriterLock(f);
    f.setFailure(activeWriter());
    f.follower.mockRejectedValue(new CodexDesktopConnectionError("codex-desktop-owner-missing"));
    vi.spyOn(CodexDesktopApp.prototype, "running").mockResolvedValue(true);
    const open = vi.spyOn(CodexDesktopApp.prototype, "openThread").mockResolvedValue(true);
    const state = await f.live();
    expect(state).toMatchObject({ ownerHandoff: true });
    expect(
      await f.sendWithState(state, { requestId: randomUUID(), deviceId: "desktop-local" }),
    ).toMatchObject({
      accepted: true,
      status: "waiting-for-owner",
      reason: "codex-waiting-for-owner",
    });
    expect(open).toHaveBeenCalledTimes(1);
    expect(f.methods).not.toContain("turn/start");
    // The waiting message occupies the one available slot.
    const after = await f.live();
    expect(after).toMatchObject({ ownershipReason: "codex-owner-busy", sendEnabled: false });
    expect(after).not.toHaveProperty("ownerHandoff");
  });

  it("forwards a send to the owner instead of resuming", async () => {
    const { f, bridge } = followerFixture({ revision: 3 });
    const state = await f.live();
    const requestId = randomUUID();
    expect(await f.sendWithState(state, { requestId })).toMatchObject({ accepted: true });
    expect(bridge.mutate).toHaveBeenCalledWith(
      "thread-follower-start-turn",
      {
        conversationId: nativeId,
        turnStart: {
          request: {
            threadId: nativeId,
            clientUserMessageId: requestId,
            input: [{ type: "text", text: "Continue", text_elements: [] }],
          },
        },
      },
      3,
      expect.any(Function),
    );
    expect(f.methods).not.toContain("thread/resume");
    expect(f.methods).not.toContain("turn/start");
    expect(f.start).not.toHaveBeenCalled();
    const ledger = openManagedLedger(f.root)!;
    try {
      const row = ledger
        .prepare("SELECT evidence FROM managed_commands WHERE request_id=?")
        .get(requestId) as { evidence: string };
      expect(JSON.parse(row.evidence)).toMatchObject({
        executionMode: "codex-follower",
        workspaceId: "workspace",
      });
    } finally {
      ledger.close();
    }
  });

  it("hands the owner an image as a local file, as AgentKib's own runner does", async () => {
    const { f, bridge } = followerFixture({ revision: 3 });
    const state = await f.live();
    const image = path.join(realpathSync(f.root), "shot.png");
    writeFileSync(image, "png bytes");
    const requestId = randomUUID();
    const input = [
      { type: "text", text: "What is in this picture?", text_elements: [] },
      { type: "localImage", path: image },
    ];
    expect(await f.sendWithState(state, { requestId, text: undefined, input })).toMatchObject({
      accepted: true,
    });
    expect(bridge.mutate).toHaveBeenCalledWith(
      "thread-follower-start-turn",
      {
        conversationId: nativeId,
        turnStart: { request: { threadId: nativeId, clientUserMessageId: requestId, input } },
      },
      3,
      expect.any(Function),
    );
    expect(f.start).not.toHaveBeenCalled();
  });

  it("forwards a stop to the owner during a followed turn", async () => {
    const { f, bridge } = followerFixture({ revision: 2, turn: true });
    const state = await f.live();
    expect(state).toMatchObject({ status: "running", turnId: "followed-turn" });
    // While the owner runs a turn, an image waits with the message: neither can go yet.
    const running = (await f.web.managedQuery({
      operation: "capabilities",
      sessionId: f.summary.id,
      experimentalEnabled: true,
    })) as { features: Record<string, { available: boolean; reason?: string }> };
    expect(running.features.send?.available).toBe(false);
    expect(running.features.attachments).toEqual(running.features.send);
    bridge.mutate.mockImplementation(async (_m, _p, _r, onDispatch: () => void) => {
      onDispatch();
      return { ok: true, interruptedTurnId: "followed-turn" };
    });
    const result = await f.web.managedControl({
      operation: "stop",
      sessionId: f.summary.id,
      requestId: randomUUID(),
      deviceId: "fixture",
      runtimeBootId: state.runtimeBootId,
      expectedRevision: state.revision,
      experimentalEnabled: true,
      turnId: "followed-turn",
    });
    expect(result).toMatchObject({ accepted: true });
    expect(bridge.mutate).toHaveBeenCalledWith(
      "thread-follower-interrupt-turn",
      { conversationId: nativeId, mode: "user-stop", expectedTurnId: "followed-turn" },
      2,
      expect.any(Function),
    );
    expect(f.start).not.toHaveBeenCalled();
  });

  it("forwards an approval decision to the owner", async () => {
    const { f, bridge } = followerFixture({ revision: 4, approval: true });
    const state = await f.live();
    expect(state).toMatchObject({ status: "awaiting-approval" });
    const result = await f.web.managedControl({
      operation: "approve",
      sessionId: f.summary.id,
      requestId: randomUUID(),
      deviceId: "fixture",
      runtimeBootId: state.runtimeBootId,
      expectedRevision: state.revision,
      experimentalEnabled: true,
      turnId: "followed-turn",
      approvalId: "approval-1",
      decision: "accept",
    });
    expect(result).toMatchObject({ accepted: true });
    expect(bridge.mutate).toHaveBeenCalledWith(
      "thread-follower-command-approval-decision",
      { conversationId: nativeId, requestId: "approval-1", decision: "accept" },
      4,
      expect.any(Function),
    );
    expect(f.start).not.toHaveBeenCalled();
  });

  function collidingFollowerApprovals(workspace: string, other: "command" | "file") {
    const base = { threadId: nativeId, turnId: "followed-turn", cwd: workspace };
    const script = "x".repeat(4097);
    const proposal = ["/bin/zsh", "-lc", script];
    return [
      {
        id: 7,
        method:
          other === "command"
            ? "item/commandExecution/requestApproval"
            : "item/fileChange/requestApproval",
        params:
          other === "command"
            ? { ...base, command: "ls", availableDecisions: ["accept"] }
            : {
                ...base,
                changes: [
                  {
                    path: path.join(workspace, "example.txt"),
                    kind: { type: "add" },
                    diff: "+demo",
                  },
                ],
                availableDecisions: ["cancel"],
              },
      },
      {
        id: "7",
        method: "item/commandExecution/requestApproval",
        params: {
          ...base,
          itemId: "long-command-item",
          command: "/bin/zsh -lc '" + script + "'",
          proposedExecpolicyAmendment: proposal,
          availableDecisions: [
            "cancel",
            { acceptWithExecpolicyAmendment: { execpolicy_amendment: proposal } },
          ],
        },
      },
    ] as const;
  }

  it.each([
    { other: "command", longFirst: false, duplicate: false },
    { other: "file", longFirst: false, duplicate: false },
    { other: "file", longFirst: true, duplicate: false },
    { other: "file", longFirst: false, duplicate: true },
  ] as const)(
    "binds follower cancel beside a $other approval (long first: $longFirst, duplicate: $duplicate)",
    async ({ other, longFirst, duplicate }) => {
      const { f, bridge, setSnapshot } = followerFixture({ turn: true });
      const [neighbor, long] = collidingFollowerApprovals(f.workspace, other);
      const adjacent = duplicate ? { ...neighbor, id: "7" } : neighbor;
      setSnapshot(4, undefined, undefined, longFirst ? [long, adjacent] : [adjacent, long]);
      const live = await f.live();
      expect(live).toMatchObject({
        approvals: expect.arrayContaining(
          [
            { requestId: adjacent.id, supported: true, method: neighbor.method },
            { requestId: "7", supported: true, availableDecisions: ["cancel"] },
          ].map((approval) => expect.objectContaining(approval)),
        ),
      });
      const request = {
        operation: "approve",
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        turnId: "followed-turn",
        approvalId: "7",
        decision: "cancel",
      };
      if (duplicate) {
        await expect(f.web.managedControl(request)).resolves.toMatchObject({
          controlOutcome: "not-dispatched",
        });
        expect(bridge.mutate).not.toHaveBeenCalled();
        return;
      }
      await expect(f.web.managedControl(request)).resolves.toMatchObject({ accepted: true });
      await expect(f.web.managedControl(request)).resolves.toMatchObject({ accepted: true });
      expect(bridge.mutate).toHaveBeenCalledExactlyOnceWith(
        "thread-follower-command-approval-decision",
        { conversationId: nativeId, requestId: "7", decision: "cancel" },
        4,
        expect.any(Function),
      );
    },
  );

  it.each([false, true])(
    "reconciles only the exact follower approval after disconnect (original still pending: %s)",
    async (originalPending) => {
      const { f, bridge, setSnapshot } = followerFixture({ turn: true });
      const [neighbor, long] = collidingFollowerApprovals(f.workspace, "file");
      setSnapshot(4, undefined, undefined, [long]);
      const live = await f.live();
      bridge.mutate.mockImplementationOnce(async (_method, _params, _revision, onDispatch) => {
        onDispatch();
        throw new Error("Codex IPC disconnected");
      });
      const requestId = randomUUID();
      expect(
        await f.web.managedControl({
          operation: "approve",
          sessionId: f.summary.id,
          requestId,
          deviceId: "fixture",
          runtimeBootId: live.runtimeBootId,
          expectedRevision: live.revision,
          experimentalEnabled: true,
          turnId: "followed-turn",
          approvalId: "7",
          decision: "cancel",
        }),
      ).toMatchObject({ controlOutcome: "unknown" });
      expect(readUnknownManagedCommands(f.root, f.summary.id)).toHaveLength(1);
      setSnapshot(5, undefined, undefined, originalPending ? [neighbor, long] : [neighbor]);
      await f.web.managedQuery({
        operation: "inspect",
        sessionId: f.summary.id,
        experimentalEnabled: true,
      });
      expect(readUnknownManagedCommands(f.root, f.summary.id)).toHaveLength(
        originalPending ? 1 : 0,
      );
      expect(bridge.mutate).toHaveBeenCalledExactlyOnceWith(
        "thread-follower-command-approval-decision",
        { conversationId: nativeId, requestId: "7", decision: "cancel" },
        4,
        expect.any(Function),
      );
    },
  );

  it.each([
    ["ASCII accept", "x".repeat(4097), "accept"],
    ["UTF-8 accept", "x".repeat(4095) + "我", "accept"],
    ["UTF-8 cancel", "東".repeat(4096), "cancel"],
  ] as const)(
    "writes only the offered one-time decision for %s",
    async (_kind, script, decision) => {
      const command = "/bin/zsh -lc '" + script + "'";
      const proposal = ["/bin/zsh", "-lc", script];
      const safe = decision === "cancel" ? ["cancel"] : ["accept", "cancel"];
      const nativeDecision = { acceptWithExecpolicyAmendment: { execpolicy_amendment: proposal } };
      const { f, bridge } = followerFixture({
        revision: 4,
        approval: {
          itemId: "command-item",
          command,
          proposedExecpolicyAmendment: proposal,
          availableDecisions: [...safe, nativeDecision],
        },
      });
      const state = await f.live();
      expect(state).toMatchObject({
        approvals: [
          {
            requestId: "approval-1",
            supported: true,
            command,
            availableDecisions: safe,
          },
        ],
      });
      const binding = {
        operation: "approve",
        sessionId: f.summary.id,
        deviceId: "fixture",
        experimentalEnabled: true,
        runtimeBootId: state.runtimeBootId,
        expectedRevision: state.revision,
        turnId: "followed-turn",
        approvalId: "approval-1",
      };
      for (const fields of [
        { decision: "acceptForSession" },
        { decision: "acceptWithExecpolicyAmendment" },
        { nativeDecision, decision: "native" },
        { decision: "decline" },
        ...(decision === "cancel" ? [{ decision: "accept" }] : []),
      ]) {
        expect(
          await f.web.managedControl({ ...binding, ...fields, requestId: randomUUID() }),
        ).toMatchObject({ controlOutcome: "not-dispatched" });
      }
      expect(bridge.mutate).not.toHaveBeenCalled();
      const request = { ...binding, decision, requestId: randomUUID() };
      await expect(f.web.managedControl(request)).resolves.toMatchObject({ accepted: true });
      await expect(f.web.managedControl(request)).resolves.toMatchObject({ accepted: true });
      expect(bridge.mutate).toHaveBeenCalledExactlyOnceWith(
        "thread-follower-command-approval-decision",
        { conversationId: nativeId, requestId: "approval-1", decision },
        4,
        expect.any(Function),
      );
    },
  );

  it.each(["settings", "archive", "compact", "steer", "answer"])(
    "rejects %s while following without dispatching",
    async (operation) => {
      const { f, bridge } = followerFixture({ revision: 5 });
      const state = await f.live();
      const result = await f.web.managedControl({
        operation,
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: state.runtimeBootId,
        expectedRevision: state.revision,
        experimentalEnabled: true,
        turnId: "followed-turn",
      });
      expect(result).toMatchObject({
        controlOutcome: "not-dispatched",
        reason: "follower-operation-unverified",
      });
      expect(bridge.mutate).not.toHaveBeenCalled();
      expect(f.start).not.toHaveBeenCalled();
      expect(f.methods).not.toContain("thread/resume");
    },
  );

  function renameWhileFollowing(
    f: ReturnType<typeof fixture>,
    state: Awaited<ReturnType<ReturnType<typeof fixture>["live"]>>,
    fields: Record<string, unknown> = {},
  ) {
    return f.web.managedControl({
      operation: "rename",
      sessionId: f.summary.id,
      requestId: randomUUID(),
      deviceId: "fixture",
      runtimeBootId: state.runtimeBootId,
      expectedRevision: state.revision,
      experimentalEnabled: true,
      name: "Follower title",
      ...fields,
    });
  }

  it("renames an externally held follower by metadata and replays its receipt", async () => {
    const { f, bridge } = followerFixture({ revision: 5 });
    const state = await f.live();
    const requestId = randomUUID();
    let title = "Original";
    f.setServerUserAgent("agentkib/0.147.0");
    f.intercept((method, params) => {
      if (method === "thread/name/set") {
        title = String(params.name);
        return {};
      }
      if (method === "thread/read")
        return { thread: { id: nativeId, cwd: f.workspace, name: title } };
    });
    const result = await renameWhileFollowing(f, state, { requestId });
    expect(result).toMatchObject({ accepted: true, completed: true, requestId });
    expect(await renameWhileFollowing(f, state, { requestId })).toEqual(result);
    expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
      found: true,
      status: "accepted",
      executionMode: "codex-follower",
    });
    expect(f.requests).toEqual([
      { method: "thread/read", params: { threadId: nativeId, includeTurns: false } },
      { method: "thread/name/set", params: { threadId: nativeId, name: "Follower title" } },
      { method: "thread/read", params: { threadId: nativeId, includeTurns: false } },
    ]);
    expect(bridge.mutate).not.toHaveBeenCalled();
    expect(f.catalogChanged).toHaveBeenCalled();
    expect(
      managedSessionLocks.existingFileLeaseBusy(
        path.join(f.home, "thread-writer-locks", `${nativeId}.lock`),
      ),
    ).toBe(true);
  });

  it("refuses a follower rename when its revision advances before the native write", async () => {
    const { f, setSnapshot } = followerFixture({ revision: 5 });
    const state = await f.live();
    f.setServerUserAgent("agentkib/0.147.0");
    f.beforeNativeDispatch((method) => {
      if (method === "thread/name/set") setSnapshot(6);
      return undefined;
    });
    expect(await renameWhileFollowing(f, state)).toMatchObject({
      controlOutcome: "not-dispatched",
      reason: "stale-or-disabled-control",
    });
    expect(f.methods).not.toContain("thread/name/set");
    expect(f.methods).not.toContain("thread/resume");
  });

  it("refuses a follower rename if the observed owner releases the writer lock", async () => {
    const { f, release } = followerFixture({ revision: 0 });
    const state = await f.live();
    expect(state.executionMode).toBe("codex-follower");
    release();
    expect(await renameWhileFollowing(f, state)).toMatchObject({
      controlOutcome: "not-dispatched",
      reason: "stale-or-disabled-control",
    });
    expect(f.start).not.toHaveBeenCalled();
  });

  it("does not write a follower name when native thread/read returns a different workspace", async () => {
    const { f } = followerFixture({ revision: 5 });
    const state = await f.live();
    f.setServerUserAgent("agentkib/0.147.0");
    f.setReadCwd(f.root);
    expect(await renameWhileFollowing(f, state)).toMatchObject({
      controlOutcome: "not-dispatched",
      reason: "session-workspace-mismatch",
    });
    expect(f.methods).toEqual(["thread/read"]);
  });

  it("keeps follower rename unavailable when the Codex CLI cannot be verified", async () => {
    const { f } = followerFixture({ revision: 5 });
    const state = await f.live();
    f.version.mockResolvedValue({ reason: "codex-cli-version-unavailable" });
    expect(
      await f.web.managedQuery({
        operation: "capabilities",
        sessionId: f.summary.id,
        experimentalEnabled: true,
      }),
    ).toMatchObject({ features: { rename: { available: false } } });
    expect(await renameWhileFollowing(f, state)).toMatchObject({
      controlOutcome: "not-dispatched",
      reason: "codex-cli-version-unavailable",
    });
    expect(f.start).not.toHaveBeenCalled();
  });

  it.each([
    ["a failed CLI preflight", "codex-cli-version-unavailable"],
    ["an unconfirmed command", "control-outcome-unconfirmed"],
    ["an archived thread", "session-archived"],
  ] as const)("projects rename and fork as unavailable with %s", async (condition, reason) => {
    const { f } = followerFixture({ revision: 5 });
    expect(await f.live()).toMatchObject({ executionMode: "codex-follower" });

    if (condition === "a failed CLI preflight") {
      // The owner stays visible when the version check for the capability projection fails.
      f.version
        .mockResolvedValueOnce({ executable: path.join(f.bin, "codex"), reason: null })
        .mockResolvedValue({ reason: "codex-cli-version-unavailable" });
    } else if (condition === "an unconfirmed command") {
      const requestId = randomUUID();
      claimManagedCommand(f.root, requestId, f.summary.id, "unconfirmed-settings", "fixture", {
        operation: "settings",
        executionMode: "codex-follower",
      });
      dispatchManagedCommand(f.root, requestId);
      expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
        status: "unknown",
      });
    } else {
      f.summary.archived = true;
    }

    const unavailable = { available: false, reason };
    expect(
      await f.web.managedQuery({
        operation: "capabilities",
        sessionId: f.summary.id,
        experimentalEnabled: true,
      }),
    ).toMatchObject({
      ...(condition === "an archived thread"
        ? { status: "archived" }
        : { executionMode: "codex-follower" }),
      features: { rename: unavailable, fork: unavailable },
    });
    expect(f.start).not.toHaveBeenCalled();
  });

  it("settles a follower rename acknowledged by Codex even if the name was overwritten", async () => {
    const { f } = followerFixture({ revision: 5, approval: true });
    const state = await f.live();
    const requestId = randomUUID();
    f.catalogChanged.mockClear();
    f.setServerUserAgent("agentkib/0.147.0");
    f.intercept((method) => {
      if (method === "thread/name/set") return {};
      if (method === "thread/read")
        return { thread: { id: nativeId, cwd: f.workspace, name: "Title from Codex" } };
    });

    const result = await renameWhileFollowing(f, state, { requestId });
    expect(result).toMatchObject({ accepted: true, completed: true, requestId });
    expect(await renameWhileFollowing(f, state, { requestId })).toEqual(result);
    expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
      status: "accepted",
      operation: "rename",
    });
    expect(managedSessionHasUnknownCommands(f.root, f.summary.id)).toBe(false);
    expect(f.catalogChanged).toHaveBeenCalled();
    expect(
      await f.web.managedQuery({
        operation: "capabilities",
        sessionId: f.summary.id,
        experimentalEnabled: true,
      }),
    ).toMatchObject({
      executionMode: "codex-follower",
      features: {
        fork: { available: true },
        rename: { available: true },
        approve: { available: true },
      },
    });
    expect(f.methods.filter((method) => method === "thread/name/set")).toHaveLength(1);
    expect(f.methods).not.toContain("thread/resume");
  });

  it.each(["lost response", "failed readback", "unconfirmed shutdown"] as const)(
    "uses shutdown evidence to settle a follower rename with %s",
    async (failure) => {
      const { f } = followerFixture({ revision: 5, approval: true });
      const state = await f.live();
      const requestId = randomUUID();
      const closed = failure !== "unconfirmed shutdown";
      f.catalogChanged.mockClear();
      f.setServerUserAgent("agentkib/0.147.0");
      if (failure === "lost response") f.exitOn("thread/name/set");
      f.intercept((method, _params, server) => {
        if (method === "thread/name/set" && !closed) {
          server.closeFailure = new Error(
            "Codex app-server process did not close after termination",
          );
          return new Error("app-server response lost");
        }
        if (method === "thread/read" && failure === "failed readback" && f.methods.length === 3)
          return new Error("app-server readback failed");
        if (method === "thread/read")
          return { thread: { id: nativeId, cwd: f.workspace, name: "Original" } };
        if (method === "thread/name/set" && failure === "failed readback") return {};
      });
      try {
        const result = await renameWhileFollowing(f, state, { requestId });
        expect(result).toMatchObject({
          accepted: false,
          completed: false,
          controlOutcome: "unknown",
          reason: "control-outcome-unconfirmed",
        });
        expect(f.servers[0]?.closed).toBe(closed);
        const receipt = readControlReceipt(f.root, { requestId, deviceId: "fixture" });
        expect(receipt).toMatchObject({ status: "unknown", operation: "rename" });
        if (closed) {
          expect(receipt).toMatchObject({ ack: result });
          expect(await renameWhileFollowing(f, state, { requestId })).toEqual(result);
          expect(f.catalogChanged).toHaveBeenCalled();
        }
        expect(managedSessionHasUnknownCommands(f.root, f.summary.id)).toBe(!closed);
        expect(
          await f.web.managedQuery({
            operation: "capabilities",
            sessionId: f.summary.id,
            experimentalEnabled: true,
          }),
        ).toMatchObject({
          features: {
            fork: { available: closed },
            rename: { available: closed },
            approve: { available: closed },
          },
        });
        expect(f.methods.filter((method) => method === "thread/name/set")).toHaveLength(1);
        expect(f.methods).not.toContain("thread/resume");
      } finally {
        const server = f.servers[0];
        if (server) server.closeFailure = undefined;
      }
    },
  );

  it("settles previous-runtime follower rename receipts when the Provider starts", async () => {
    const f = fixture(true);
    await f.web.closeAsync();
    const { id: sessionId } = f.summary;
    const cases = [
      { operation: "rename", executionMode: "codex-follower", resolve: true },
      { operation: "rename", executionMode: "codex-managed" },
      { operation: "send", executionMode: "codex-managed" },
      { operation: "steer", executionMode: "codex-managed" },
      { operation: "stop", executionMode: "codex-managed" },
      { operation: "rename", executionMode: "codex-follower", boot: "" },
      { operation: "rename", executionMode: "codex-follower", prepared: true },
    ];
    const receipts = cases.map(({ operation, executionMode, boot, prepared, resolve }) => {
      const requestId = randomUUID();
      const runtimeBootId = boot ?? "previous-boot";
      claimManagedCommand(f.root, requestId, sessionId, requestId, "fixture", {
        operation,
        executionMode,
        runtimeBootId,
        workspaceId: f.summary.workspace_id,
      });
      if (!prepared) dispatchManagedCommand(f.root, requestId);
      return { requestId, runtimeBootId, resolve, prepared };
    });
    const unrelated = randomUUID();
    claimManagedCommand(f.root, unrelated, "unopened", unrelated, "fixture", {
      operation: "rename",
      executionMode: "codex-follower",
      runtimeBootId: "previous-boot",
    });
    dispatchManagedCommand(f.root, unrelated);
    const restarted = new WebReadRequests(f.store, f.readers, f.root, () => 0n, {
      CODEX_HOME: f.home,
      HOME: f.root,
      PATH: f.bin,
    });
    cleanups.push(() => restarted.closeAsync());
    restarted.codexSessionProvider();
    const retired = receipts.find(({ resolve }) => resolve)!;
    expect(readControlReceipt(f.root, { requestId: unrelated, deviceId: "fixture" })).toMatchObject(
      {
        status: "unknown",
        ack: { controlOutcome: "unknown" },
      },
    );
    expect(
      readControlReceipt(f.root, { requestId: retired.requestId, deviceId: "fixture" }),
    ).toMatchObject({
      status: "unknown",
      operation: "rename",
      ack: {
        sessionId,
        requestId: retired.requestId,
        runtimeBootId: retired.runtimeBootId,
        accepted: false,
        completed: false,
        controlOutcome: "unknown",
        reason: "control-outcome-unconfirmed",
      },
    });
    expect(
      readUnknownManagedCommands(f.root, sessionId)
        .map(({ requestId }) => requestId)
        .sort(),
    ).toEqual(
      receipts
        .filter(({ resolve, prepared }) => !resolve && !prepared)
        .map(({ requestId }) => requestId)
        .sort(),
    );
    expect(f.start).not.toHaveBeenCalled();
  });

  it.each(["startup", "cold-read fallback"] as const)(
    "clears the follower rename fence before the first relevant result (%s)",
    async (path) => {
      const f = fixture(true);
      const sessionId = f.summary.id;
      await f.web.closeAsync();
      const reopen = () => {
        const web = new WebReadRequests(f.store, f.readers, f.root, () => 0n, {
          CODEX_HOME: f.home,
          HOME: f.root,
          PATH: f.bin,
        });
        cleanups.push(() => web.closeAsync());
        return web;
      };
      const beforeSeed = path === "cold-read fallback" ? reopen() : undefined;
      const requestId = randomUUID();
      claimManagedCommand(f.root, requestId, sessionId, requestId, "fixture", {
        operation: "rename",
        executionMode: "codex-follower",
        runtimeBootId: "previous-boot",
      });
      dispatchManagedCommand(f.root, requestId);
      const web = beforeSeed ?? reopen();
      if (path === "startup") {
        expect(await web.codexLeadReadiness(sessionId)).not.toMatchObject({
          reason: "control-outcome-unconfirmed",
        });
      }
      expect(
        await web.request({ operation: "live", sessionId, experimentalEnabled: true }),
      ).not.toMatchObject({ reason: "control-outcome-unconfirmed" });
      expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
        status: "unknown",
        ack: { reason: "control-outcome-unconfirmed" },
      });
      expect(f.start).not.toHaveBeenCalled();
    },
  );

  it("rejects a stale expected revision while following", async () => {
    const { f, bridge } = followerFixture({ revision: 2 });
    const state = await f.live();
    const result = await f.sendWithState({
      revision: 1,
      runtimeBootId: state.runtimeBootId,
    } as Awaited<ReturnType<typeof f.live>>);
    expect(result).toMatchObject({ controlOutcome: "not-dispatched" });
    expect(bridge.mutate).not.toHaveBeenCalled();
    expect(f.start).not.toHaveBeenCalled();
  });

  it("returns to the managed path once the owner releases the lock", async () => {
    const { f, bridge, release } = followerFixture();
    await f.live();
    expect(f.follower).toHaveBeenCalledTimes(1);
    bridge.connected = false;
    bridge.observeLive.mockRejectedValue(new Error("Codex session owner changed"));
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    expect(await f.live()).toMatchObject({ ownershipReason: "codex-owner-busy" });
    expect(bridge.close).toHaveBeenCalled();
    now += 4_001;
    // The owner went away: the writer lock frees and AgentKib manages again.
    release();
    expect(await f.live()).toMatchObject({
      executionLocation: null,
      sendEnabled: true,
      ownershipReason: null,
    });
    expect(await f.send()).toMatchObject({ accepted: true });
    expect(f.methods).toContain("thread/resume");
    expect(f.methods).toContain("turn/start");
  });

  it("resumes through the native writer after ownership release while the cached follower is live", async () => {
    const { f, bridge, release } = followerFixture({ revision: 7 });
    expect(await f.live()).toMatchObject({
      executionMode: "codex-follower",
      revision: 7,
      sendEnabled: true,
    });
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    release();
    now += 4_001;
    expect(bridge.connected).toBe(true);
    const state = await f.live();
    expect(state).toMatchObject({ executionMode: "codex-managed", sendEnabled: true });
    expect(await f.sendWithState(state)).toMatchObject({ accepted: true });
    expect(bridge.mutate).not.toHaveBeenCalled();
    expect(f.methods.filter((method) => method === "thread/resume")).toHaveLength(1);
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
  });

  it("disables follower sending after the Desktop owner takes over a staged Plan", async () => {
    const { f, bridge, release } = followerFixture({ revision: 7 });
    release();
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const inactive = await f.live();
    expect(inactive).toMatchObject({ executionMode: "codex-managed", sendEnabled: true });
    expect(
      await f.web.managedControl({
        operation: "settings",
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: inactive.runtimeBootId,
        expectedRevision: inactive.revision,
        experimentalEnabled: true,
        mode: "plan",
      }),
    ).toMatchObject({ accepted: true });
    holdWriterLock(f);
    now += 4_001;
    const state = await f.live();
    expect(state).toMatchObject({
      executionMode: "codex-follower",
      sendEnabled: false,
      revision: 7,
    });
    const capabilities = await f.web.managedQuery({
      operation: "capabilities",
      sessionId: f.summary.id,
      experimentalEnabled: true,
    });
    expect(capabilities).toMatchObject({
      executionMode: "codex-follower",
      features: { send: { available: false, reason: "codex-owner-busy" } },
    });
    expect(await f.sendWithState(state)).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "codex-owner-busy",
    });
    expect(bridge.mutate).not.toHaveBeenCalled();
    expect(f.methods).not.toContain("thread/resume");
    expect(f.methods).not.toContain("turn/start");
  });

  it("projects follower capabilities", async () => {
    const { f } = followerFixture();
    await f.live();
    const capabilities = (await f.web.managedQuery({
      operation: "capabilities",
      sessionId: f.summary.id,
      experimentalEnabled: true,
    })) as {
      executionMode: string;
      features: Record<string, { available: boolean; reason?: string }>;
    };
    expect(capabilities).toMatchObject({
      executionMode: "codex-follower",
      executionLocation: "external",
      ownershipReason: null,
    });
    expect(capabilities.features.send).toEqual({ available: true });
    // Images go with a message the owner starts a turn from.
    expect(capabilities.features.attachments).toEqual({ available: true });
    expect(capabilities.features.stop).toEqual({
      available: false,
      reason: "no-active-turn",
    });
    expect(capabilities.features.approve).toEqual({
      available: false,
      reason: "no-supported-approval",
    });
    expect(capabilities.features.fork).toEqual({ available: true });
    expect(capabilities.features.rename).toEqual({ available: true });
    expect(capabilities.features.delete).toEqual({
      available: false,
      reason: "codex-owner-busy",
    });
    for (const operation of [
      "answer",
      "resume",
      "steer",
      "queue-add",
      "archive",
      "settings",
      "compact",
      "goal-set",
      "terminals-clean",
    ])
      expect(capabilities.features[operation]).toEqual({
        available: false,
        reason: "follower-operation-unverified",
      });
    expect(capabilities.features["settings-state"]).toEqual({ available: true });
    expect(capabilities.features.goal).toEqual({ available: true });
    expect(capabilities.features.resources).toEqual({ available: true });
  });

  it("retires an unwatched follower and reconnects on the next live", async () => {
    vi.useFakeTimers();
    const { f, bridge } = followerFixture();
    await f.live();
    expect(f.follower).toHaveBeenCalledTimes(1);
    f.leave();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(bridge.close).toHaveBeenCalled();
    f.observe();
    await f.live();
    expect(f.follower).toHaveBeenCalledTimes(2);
  });

  it("marks a dispatched follower send unknown and reconciles it from the thread", async () => {
    const { f, bridge } = followerFixture({ revision: 2 });
    const state = await f.live();
    const requestId = randomUUID();
    bridge.mutate.mockImplementation(async (_m, _p, _r, onDispatch: () => void) => {
      onDispatch();
      throw new Error("Codex IPC disconnected");
    });
    expect(await f.sendWithState(state, { requestId })).toMatchObject({
      controlOutcome: "unknown",
      reason: "control-outcome-unconfirmed",
    });
    expect(await f.live()).toMatchObject({
      reason: "control-outcome-unconfirmed",
      sendEnabled: false,
    });
    f.setReadTurns([
      {
        id: "followed-turn",
        status: "completed",
        items: [{ type: "userMessage", clientId: requestId }],
      },
    ]);
    expect(
      await f.web.managedReconcile({
        operation: "reconcile",
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
      }),
    ).toMatchObject({ reconciled: true });
    expect(readUnknownManagedCommands(f.root, f.summary.id)).toEqual([]);
  });

  it("reconciles an unknown follower approval once the owner drops the request", async () => {
    const { f, state, bridge } = followerFixture({ revision: 6, approval: true });
    const live = await f.live();
    const requestId = randomUUID();
    bridge.mutate.mockImplementation(async (_m, _p, _r, onDispatch: () => void) => {
      onDispatch();
      throw new Error("Codex IPC disconnected");
    });
    const result = await f.web.managedControl({
      operation: "approve",
      sessionId: f.summary.id,
      requestId,
      deviceId: "fixture",
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      turnId: "followed-turn",
      approvalId: "approval-1",
      decision: "accept",
    });
    expect(result).toMatchObject({ controlOutcome: "unknown" });
    expect(readUnknownManagedCommands(f.root, f.summary.id)).toHaveLength(1);
    state.notification({
      type: "broadcast",
      sourceClientId: "fixture-owner",
      method: "thread-stream-state-changed",
      version: 11,
      params: {
        conversationId: nativeId,
        hostId: "local",
        change: {
          type: "snapshot",
          revision: 7,
          conversationState: {
            id: nativeId,
            hostId: "local",
            requests: [],
            threadRuntimeStatus: { type: "idle" },
            turns: [{ turnId: "followed-turn", status: "completed", items: [] }],
          },
        },
      },
    });
    expect(
      await f.web.managedQuery({
        operation: "inspect",
        sessionId: f.summary.id,
        experimentalEnabled: true,
      }),
    ).toMatchObject({ reconciled: true });
    expect(readUnknownManagedCommands(f.root, f.summary.id)).toEqual([]);
  });

  it("forks while following using the follower revision", async () => {
    const { f, bridge } = followerFixture({ revision: 9 });
    const state = await f.live();
    const result = await f.web.managedControl({
      operation: "fork",
      sessionId: f.summary.id,
      requestId: randomUUID(),
      deviceId: "fixture",
      runtimeBootId: state.runtimeBootId,
      expectedRevision: state.revision,
      experimentalEnabled: true,
    });
    expect(result).toMatchObject({ accepted: true, sourceSessionId: f.summary.id });
    expect(f.methods).toContain("thread/read");
    expect(f.methods).toContain("thread/fork");
    expect(f.methods).not.toContain("thread/resume");
    expect(bridge.mutate).not.toHaveBeenCalled();
  });

  it("rejects a fork with a stale follower revision", async () => {
    const { f, bridge } = followerFixture({ revision: 9 });
    const state = await f.live();
    const result = await f.web.managedControl({
      operation: "fork",
      sessionId: f.summary.id,
      requestId: randomUUID(),
      deviceId: "fixture",
      runtimeBootId: state.runtimeBootId,
      expectedRevision: 1,
      experimentalEnabled: true,
    });
    expect(result).toMatchObject({
      controlOutcome: "not-dispatched",
      reason: "stale-or-disabled-control",
    });
    expect(bridge.mutate).not.toHaveBeenCalled();
    expect(f.methods).not.toContain("thread/fork");
  });

  it("projects followed user-input requests as unsupported", async () => {
    const { f } = followerFixture({ revision: 3, question: true });
    const live = await f.live();
    expect(live).toMatchObject({ status: "waiting-input" });
    expect((live.questions as Array<Record<string, unknown>>)[0]).toMatchObject({
      supported: false,
    });
    const capabilities = (await f.web.managedQuery({
      operation: "capabilities",
      sessionId: f.summary.id,
      experimentalEnabled: true,
    })) as { features: Record<string, { available: boolean; reason?: string }> };
    expect(capabilities.features.answer).toEqual({
      available: false,
      reason: "follower-operation-unverified",
    });
  });

  it("publishes followed messages by identity without concatenated fallback text", async () => {
    const publish = vi.fn();
    const { f } = followerFixture({ publish, turn: true });
    await f.live();
    const states = publish.mock.calls.filter((call) => call[1] === "state");
    expect(states.length).toBeGreaterThan(0);
    for (const [, , payload] of states) {
      expect(payload).toMatchObject({ executionMode: "codex-follower" });
      expect(payload).not.toHaveProperty("items");
    }
    expect(publish.mock.calls.some((call) => call[1] === "snapshot")).toBe(false);
    const onSnapshot = f.follower.mock.calls[0]![2]!;
    publish.mockClear();
    onSnapshot({
      live: { streamText: "partial" },
      items: [
        {
          id: "desktop-user-item",
          kind: "user-message",
          turn_id: "followed-turn",
          content: "x",
        },
        {
          id: "desktop-agent-item",
          kind: "agent-message",
          turn_id: "followed-turn",
          content: "partial",
          ephemeral: true,
        },
      ],
    });
    const updates = publish.mock.calls.filter((call) => call[1] === "state");
    expect(updates.length).toBeGreaterThan(0);
    const last = updates.at(-1)![2] as Record<string, unknown>;
    expect(last.streamText).toBe("");
    expect(last).not.toHaveProperty("items");
    expect(publish.mock.calls.filter((call) => call[1] === "item-upsert")).toEqual([
      [
        f.summary.id,
        "item-upsert",
        expect.objectContaining({
          id: "desktop-agent-item",
          content: "partial",
        }),
        expect.objectContaining({ streamText: "" }),
        undefined,
      ],
    ]);
    expect(publish.mock.calls.some((call) => call[1] === "snapshot")).toBe(false);
  });
});

describe("a managed Codex turn that meets the usage limit", () => {
  it.each(["same account", "replacement account", "unverified account", "logout during check"])(
    "uses verified account evidence for native enqueue: %s",
    async (scenario) => {
      const f = fixture();
      const auth = path.join(f.home, "auth.json");
      const account = (userId: string) => ({
        activeSessionId: "login",
        sessions: [
          {
            sessionId: "login",
            isActive: true,
            userId,
            selectedWorkspaceAccountId: "fixture-workspace",
          },
        ],
      });
      let replacement = false;
      let checked = 0;
      f.intercept((method) => {
        if (method !== "accountSession/list") return undefined;
        if (!replacement) return account("original");
        checked++;
        if (scenario === "logout during check") unlinkSync(auth);
        return scenario === "unverified account"
          ? {}
          : account(scenario === "same account" ? "original" : "replacement");
      });
      writeFileSync(auth, "synthetic original login");
      expect(await f.send()).toMatchObject({ accepted: true });
      expect(f.methods).not.toContain("accountSession/list");
      const enqueue = async () => f.sendWithState(await f.live(), { operation: "queue-add" });
      expect(await enqueue()).toMatchObject({ accepted: true });
      replacement = true;
      writeFileSync(auth, "synthetic replacement login");
      const refused = scenario !== "same account";
      expect(await enqueue()).toMatchObject(
        refused
          ? { accepted: false, controlOutcome: "not-dispatched", error: "account_unavailable" }
          : { accepted: true },
      );
      expect(checked).toBe(1);
      if (scenario === "same account") {
        expect(await enqueue()).toMatchObject({ accepted: true });
        expect(checked).toBe(1);
      }
      expect(
        f.methods.filter(
          (method) => method.startsWith("thread/queue/") && method !== "thread/queue/list",
        ),
      ).toEqual(
        Array.from(
          { length: refused ? 1 : scenario === "same account" ? 3 : 2 },
          () => "thread/queue/add",
        ),
      );
    },
  );

  // Codex 0.167.0's own shapes: the final `error` and the failed turn carry
  // `codexErrorInfo: "usageLimitExceeded"` and no reset time; `account/rateLimits/read` has the
  // account's windows, `resetsAt` in seconds.
  const message =
    "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), or try again at 3:05 PM.";
  const limitError = { message, codexErrorInfo: "usageLimitExceeded" };
  function meetLimit(f: ReturnType<typeof fixture>, turnId = "new-turn") {
    const server = f.servers.at(-1)!;
    server.emit("notification", {
      method: "error",
      params: { threadId: nativeId, turnId, willRetry: false, error: limitError },
    });
    server.complete({ id: turnId, status: "failed", error: limitError });
  }
  const windows = (resetsAt: number) => ({
    rateLimits: {
      primary: { usedPercent: 100, windowDurationMins: 300, resetsAt },
      secondary: { usedPercent: 41, windowDurationMins: 10080, resetsAt: resetsAt + 86_400 },
      planType: "plus",
    },
  });

  afterEach(() => vi.useRealTimers());

  const features = async (f: ReturnType<typeof fixture>) =>
    (
      (await f.web.managedQuery({
        operation: "capabilities",
        sessionId: f.summary.id,
        experimentalEnabled: true,
      })) as { features: Record<string, { available: boolean; reason?: string }> }
    ).features;

  it("keeps three queued inputs in the host while waiting for the quota read", async () => {
    const f = fixture();
    f.setServerUserAgent("agentkib/0.167.0");
    const provider = f.web.codexSessionProvider() as CodexSessionProvider;
    const reading = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<ReturnType<typeof windows>>();
    f.intercept((method) => {
      if (method !== "account/rateLimits/read") return;
      reading.resolve();
      return reply.promise;
    });
    expect(await f.send()).toMatchObject({ accepted: true });
    for (const text of ["P", "Q", "R"]) {
      expect(await f.sendWithState(await f.live(), { operation: "queue-add", text })).toMatchObject(
        {
          accepted: true,
        },
      );
    }
    meetLimit(f);
    try {
      await reading.promise;
      expect(await provider.workerLive(f.summary.id, false)).toMatchObject({
        usageLimitPending: true,
      });
      expect(f.methods.filter((method) => method === "thread/queue/add")).toEqual([]);
      expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
      expect(await provider.ownerWaitScheduleList()).toMatchObject([
        { hostQueue: true, pending: true, next: null },
      ]);
      expect(
        await f.web.managedQueueList({ operation: "queue-list", sessionId: f.summary.id }),
      ).toMatchObject({
        data: [{ text: "P" }, { text: "Q" }, { text: "R" }],
      });
    } finally {
      reply.resolve(windows(Math.floor(Date.now() / 1000) + 86_400));
    }
  });

  it.each([
    ["0.147.0", false, "host"],
    ["0.148.0", true, "host"],
    ["0.167.0", true, "host"],
    ["0.167.0-alpha.1", true, "native"],
    ["0.167.1", true, "native"],
    ["0.168.0", true, "native"],
  ])("takes queue ownership on verified Codex %s only", async (version, native, owner) => {
    const f = fixture();
    f.setServerUserAgent(`agentkib/${version}`);
    if (!native) f.withoutQueue();
    expect(await f.send()).toMatchObject({ accepted: true });
    expect(await f.send({ operation: "queue-add", text: "host ownership" })).toMatchObject({
      accepted: true,
    });
    expect(f.methods.filter((method) => method === "thread/queue/add")).toHaveLength(
      owner === "host" ? 0 : 1,
    );
  });

  it("keeps a lost native add fenced until a new writer can read the same thread", async () => {
    const f = fixture();
    f.setServerUserAgent("agentkib/0.167.0");
    f.setReadTurns([{ id: "finished-turn", status: "completed", itemsView: "full", items: [] }]);
    const provider = f.web.codexSessionProvider() as CodexSessionProvider;
    expect(await f.send()).toMatchObject({ accepted: true });
    const writer = f.servers.at(-1)!;
    for (const text of ["Unconfirmed add", "Next"])
      expect(await f.send({ operation: "queue-add", text })).toMatchObject({ accepted: true });
    writer.complete();
    const [row] = await provider.ownerWaitScheduleList();
    expect(row).toMatchObject({ hostQueue: true, paused: false, next: { kind: "queue" } });
    const { itemId, requestId, deviceId } = row!.next!;
    const request = {
      agent: "codex",
      hostQueue: true,
      sessionId: row!.sessionId,
      runtimeBootId: row!.runtimeBootId,
      expectedRevision: row!.revision,
      itemId,
      requestId,
      deviceId,
    };
    const permit = await provider.ownerWaitSchedule({ ...request, operation: "schedule-prepare" });
    f.intercept((method) => {
      if (method === "thread/queue/add") return new Error("lost add reply");
    });
    expect(
      await provider.ownerWaitSchedule({
        ...request,
        operation: "schedule-dispatch",
        permitId: permit.permitId,
      }),
    ).toMatchObject({ controlOutcome: "unknown" });
    expect(await provider.ownerWaitScheduleList()).toMatchObject([{ paused: true, next: null }]);
    expect(
      await f.web.managedQueueList({ operation: "queue-list", sessionId: row!.sessionId }),
    ).toMatchObject({ data: [{ id: itemId, requestId, status: "unknown" }, { text: "Next" }] });

    await writer.close();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 5_000);
    try {
      expect(await provider.ownerWaitScheduleList()).toMatchObject([{ paused: true, next: null }]);
    } finally {
      clock.mockRestore();
    }
    expect(f.servers.at(-1)).not.toBe(writer);
    expect(
      await f.web.managedQueueList({ operation: "queue-list", sessionId: row!.sessionId }),
    ).toMatchObject({ paused: true, data: [{ text: "Next" }] });
    expect(f.methods.filter((method) => method === "thread/queue/add")).toHaveLength(1);
    expect(f.methods).not.toContain("thread/queue/start");
  });

  it.each([
    { mode: "native", outcome: "accepted" },
    { mode: "legacy", outcome: "accepted" },
    { mode: "native", outcome: "refused" },
    { mode: "legacy", outcome: "refused" },
    { mode: "native", outcome: "unknown" },
    { mode: "legacy", outcome: "unknown" },
  ] as const)(
    "blocks login during a hosted $mode dispatch and keeps the guard only for $outcome as needed",
    async ({ mode, outcome }) => {
      const f = fixture();
      const native = mode === "native";
      f.setServerUserAgent(`agentkib/${native ? "0.167.0" : "0.147.0"}`);
      if (!native) f.withoutQueue();
      const provider = f.web.codexSessionProvider() as CodexSessionProvider;
      expect(await f.send({ deviceId: "device-a", text: "First" })).toMatchObject({
        accepted: true,
      });
      expect(
        await f.send({ operation: "queue-add", deviceId: "device-b", text: "Hosted input" }),
      ).toMatchObject({ accepted: true });
      const server = f.servers.at(-1)!;
      server.complete();
      const [row] = await provider.ownerWaitScheduleList();
      const request = {
        agent: "codex",
        hostQueue: true,
        sessionId: row!.sessionId,
        runtimeBootId: row!.runtimeBootId,
        expectedRevision: row!.revision,
        itemId: row!.next!.itemId,
        requestId: row!.next!.requestId,
        deviceId: row!.next!.deviceId,
      };
      const permit = await provider.ownerWaitSchedule({
        ...request,
        operation: "schedule-prepare",
      });
      expect(permit).toMatchObject({ accepted: true });
      expect(accountBlocking(provider)).toBeUndefined();

      const started = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<unknown>();
      const turn = { id: "hosted-turn", status: "inProgress" };
      const startMethod = native ? "thread/queue/start" : "turn/start";
      f.intercept((method) => {
        if (method === "thread/queue/delete") return { deleted: true };
        if (method !== startMethod) return;
        started.resolve();
        return reply.promise;
      });
      const dispatch = provider.ownerWaitSchedule({
        ...request,
        operation: "schedule-dispatch",
        permitId: permit.permitId,
        restrictNativePolicy: true,
      });
      const launch = vi.fn(async () => undefined);
      try {
        await Promise.race([
          started.promise,
          dispatch.then((result) => {
            throw new Error(`Expected a hosted dispatch, got ${JSON.stringify(result)}`);
          }),
        ]);
        await expect
          .soft(withAccountLaunch(provider, () => true, launch))
          .rejects.toThrow("running-turn");
        expect.soft(launch).not.toHaveBeenCalled();
        expect([...provider.runningSessionIds()]).toEqual([]);
      } finally {
        if (outcome === "accepted") reply.resolve({ turn });
        else
          reply.reject(
            outcome === "refused"
              ? new CodexAppServerError({ code: -32602 })
              : new CodexAppServerTimeout(),
          );
      }
      expect(await dispatch).toMatchObject({ accepted: outcome === "accepted" });
      if (outcome === "accepted") {
        expect(accountBlocking(provider)).toEqual({ reason: "running-turn", count: 1 });
        server.complete({ id: turn.id });
        expect(await f.live()).toMatchObject({ status: "idle" });
      }
      expect(accountBlocking(provider)).toEqual(
        outcome === "unknown" ? { reason: "running-turn", count: 1 } : undefined,
      );
    },
  );

  it.each([-32600, -32601, -32602])(
    "allows login and can dispatch the next item after a refused native add (%i)",
    async (code) => {
      const f = fixture();
      f.setServerUserAgent("agentkib/0.167.0");
      const provider = f.web.codexSessionProvider() as CodexSessionProvider;
      expect(await f.send({ text: "First" })).toMatchObject({ accepted: true });
      expect(await f.send({ operation: "queue-add", text: "Hosted input" })).toMatchObject({
        accepted: true,
      });
      expect(await f.send({ operation: "queue-add", text: "Next input" })).toMatchObject({
        accepted: true,
      });
      f.servers.at(-1)!.complete();
      const [row] = await provider.ownerWaitScheduleList();
      const request = {
        agent: "codex",
        hostQueue: true,
        sessionId: row!.sessionId,
        runtimeBootId: row!.runtimeBootId,
        expectedRevision: row!.revision,
        itemId: row!.next!.itemId,
        requestId: row!.next!.requestId,
        deviceId: row!.next!.deviceId,
      };
      const permit = await provider.ownerWaitSchedule({
        ...request,
        operation: "schedule-prepare",
      });
      expect(permit).toMatchObject({ accepted: true });
      f.intercept((method) => {
        if (method === "thread/queue/add") return new CodexAppServerError({ code });
      });
      const result = await provider.ownerWaitSchedule({
        ...request,
        operation: "schedule-dispatch",
        permitId: permit.permitId,
        restrictNativePolicy: true,
      });
      expect.soft(result).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
      expect.soft(await f.live()).toMatchObject({ status: "idle", turnId: null });
      expect.soft(accountBlocking(provider)).toBeUndefined();
      const launch = vi.fn(async () => undefined);
      await withAccountLaunch(provider, () => true, launch);
      expect(launch).toHaveBeenCalledOnce();
      expect(f.methods.filter((method) => method === "thread/queue/add")).toHaveLength(1);
      expect(f.methods).not.toContain("thread/queue/start");
      expect(f.methods).not.toContain("thread/queue/delete");

      const scheduler = new ClaudeHostScheduler(async (operation) =>
        operation.operation === "schedule-list"
          ? { sessions: await provider.ownerWaitScheduleList() }
          : provider.ownerWaitSchedule(operation),
      );
      const unregister = scheduler.register({
        owns: () => true,
        authorize: async () => ({ restrictNativePolicy: true }),
        reserve: () => true,
        release: () => undefined,
        settled: async () => undefined,
      });
      try {
        await scheduler.tick();
        expect(f.methods.filter((method) => method === "thread/queue/add")).toHaveLength(1);
        const queue = await f.web.managedQueueList({
          operation: "queue-list",
          sessionId: row!.sessionId,
        });
        expect.soft(queue).toMatchObject({ paused: true, reason: "scheduled-dispatch-refused" });
        expect(
          await f.send({ operation: "queue-delete", queuedSubmissionId: queue.data[0]!.id }),
        ).toMatchObject({ accepted: true });
        expect(await f.send({ operation: "queue-resume" })).toMatchObject({ accepted: true });
        f.intercept((method) => {
          if (method === "thread/queue/start")
            return { turn: { id: "next-turn", status: "inProgress" } };
        });
        await scheduler.tick();
        const submitted = f.requests.filter(({ method }) => method === "thread/queue/add");
        expect(submitted.map(({ params }) => params)).toEqual([
          expect.objectContaining({
            input: [{ type: "text", text: "Hosted input" }],
          }),
          expect.objectContaining({
            input: [{ type: "text", text: "Next input" }],
          }),
        ]);
      } finally {
        unregister();
      }
    },
  );

  it.each(["thread/queue/add", "thread/queue/start"] as const)(
    "backs off a hosted Codex permit expiring before %s and gets a new permit",
    async (expiredWrite) => {
      const f = fixture();
      f.setServerUserAgent("agentkib/0.167.0");
      const provider = f.web.codexSessionProvider() as CodexSessionProvider;
      expect(await f.send()).toMatchObject({ accepted: true });
      expect(await f.send({ operation: "queue-add", text: "Hosted input" })).toMatchObject({
        accepted: true,
      });
      f.servers.at(-1)!.complete();
      const permits: { id: unknown; expiresAt: number }[] = [];
      const dispatches: Record<string, unknown>[] = [];
      const scheduler = new ClaudeHostScheduler(async (operation) => {
        if (operation.operation === "schedule-list")
          return { sessions: await provider.ownerWaitScheduleList() };
        const result = await provider.ownerWaitSchedule(operation);
        if (operation.operation === "schedule-prepare" && typeof result.expiresAt === "number")
          permits.push({ id: result.permitId, expiresAt: result.expiresAt });
        if (operation.operation === "schedule-dispatch") dispatches.push(result);
        return result;
      });
      const unregister = scheduler.register({
        owns: () => true,
        authorize: async () => ({ restrictNativePolicy: true }),
        reserve: () => true,
        release: () => undefined,
        settled: async () => undefined,
      });
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
      const addCount = () => f.methods.filter((method) => method === "thread/queue/add").length;
      const addsBeforeRetry = expiredWrite === "thread/queue/add" ? 0 : 1;
      f.beforeNativeDispatch((method) => {
        if (method === expiredWrite && permits.length === 1)
          clock.mockReturnValue(permits[0]!.expiresAt + 1);
        return undefined;
      });
      f.intercept((method) => {
        if (method === "thread/queue/delete") return { deleted: true };
        if (method === "thread/queue/start")
          return { turn: { id: "retried-turn", status: "inProgress" } };
      });
      try {
        await scheduler.tick();
        expect(permits).toHaveLength(1);
        expect
          .soft(dispatches)
          .toMatchObject([{ controlOutcome: "not-dispatched", schedulePaused: false }]);
        expect(addCount()).toBe(addsBeforeRetry);
        expect(f.methods).not.toContain("thread/queue/start");
        expect(f.methods.filter((method) => method === "thread/queue/delete")).toHaveLength(
          addsBeforeRetry,
        );
        expect
          .soft(await f.web.managedQueueList({ operation: "queue-list", sessionId: f.summary.id }))
          .toMatchObject({
            paused: false,
            requiresResume: false,
            data: [{ status: "pending" }],
          });
        expect.soft(accountBlocking(provider)).toBeUndefined();
        const expiredAt = Date.now();
        clock.mockReturnValue(expiredAt + 4_999);
        await scheduler.tick();
        expect(permits).toHaveLength(1);
        expect(addCount()).toBe(addsBeforeRetry);

        clock.mockReturnValue(expiredAt + 5_000);
        await scheduler.tick();
        expect(permits).toHaveLength(2);
        expect(permits[1]!.id).not.toBe(permits[0]!.id);
        expect(dispatches[1]).toMatchObject({ accepted: true, controlOutcome: "accepted" });
        expect(addCount()).toBe(addsBeforeRetry + 1);
        expect(f.methods.filter((method) => method === "thread/queue/start")).toHaveLength(1);
      } finally {
        clock.mockRestore();
        unregister();
      }
    },
  );

  it.each(["thread/queue/add", "thread/queue/start"] as const)(
    "blocks login until the old Codex process closes after %s disconnects",
    async (interruptedMethod) => {
      const f = fixture();
      const provider = f.web.codexSessionProvider() as CodexSessionProvider;
      f.setServerUserAgent("agentkib/0.167.0");
      expect(await f.send()).toMatchObject({ accepted: true });
      expect(await f.send({ operation: "queue-add", text: "Hosted input" })).toMatchObject({
        accepted: true,
      });
      const resident = f.servers.at(-1)!;
      resident.complete();
      const [row] = await provider.ownerWaitScheduleList();
      const request = {
        agent: "codex",
        hostQueue: true,
        sessionId: row!.sessionId,
        runtimeBootId: row!.runtimeBootId,
        expectedRevision: row!.revision,
        itemId: row!.next!.itemId,
        requestId: row!.next!.requestId,
        deviceId: row!.next!.deviceId,
      };
      const permit = await provider.ownerWaitSchedule({
        ...request,
        operation: "schedule-prepare",
      });
      expect(permit).toMatchObject({ accepted: true });

      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const closing = Promise.withResolvers<void>();
      const child = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        exitCode: null,
        signalCode: null,
        kill: vi.fn(),
      });
      const wire = Reflect.construct(CodexAppServerSession, [child]) as CodexAppServerSession;
      const methods: string[] = [];
      stdin.once("finish", () => closing.resolve());
      stdin.on("data", (frame: Buffer) => {
        const { id, method, params } = JSON.parse(frame.toString());
        methods.push(method);
        queueMicrotask(() => {
          if (method === interruptedMethod) stdin.emit("error", new Error("synthetic EPIPE"));
          else
            stdout.write(
              JSON.stringify({
                id,
                result: {
                  queuedSubmission: {
                    id: "native-item",
                    clientUserMessageId: params.clientUserMessageId,
                  },
                },
              }) + "\n",
            );
        });
      });
      wire.once("close", () => resident.emit("close"));
      Object.defineProperties(resident, {
        connected: { get: () => wire.connected },
        closed: { get: () => wire.closed },
      });
      resident.close = () => wire.close();
      f.intercept((method, params, server) => {
        if (
          server === resident &&
          (method === "thread/queue/add" || method === "thread/queue/start" || !wire.connected)
        )
          return wire.request(method, params);
      });
      const launch = vi.fn(async () => undefined);
      const login = () => withAccountLaunch(provider, () => true, launch);
      try {
        await expect(
          provider.ownerWaitSchedule({
            ...request,
            operation: "schedule-dispatch",
            permitId: permit.permitId,
            restrictNativePolicy: true,
          }),
        ).resolves.toMatchObject({ controlOutcome: "unknown" });
        expect(methods.at(-1)).toBe(interruptedMethod);
        await expect(login()).rejects.toThrow("running-turn");
        const reading = expect(f.live()).rejects.toThrow("Codex app-server process did not close");
        await closing.promise;
        expect.soft(wire.closed).toBe(false);
        await expect.soft(login()).rejects.toThrow("running-turn");
        expect([...provider.runningSessionIds()]).toEqual([]);
        await reading;
        expect(await f.live()).toMatchObject({
          status: "outcome-unknown",
          reason: "control-outcome-unconfirmed",
        });
        await expect.soft(login()).rejects.toThrow("running-turn");
        expect.soft(launch).not.toHaveBeenCalled();
        child.emit("close", 0);
        expect(wire.closed).toBe(true);
        await expect(login()).resolves.toBeUndefined();
        expect.soft(launch).toHaveBeenCalledOnce();
      } finally {
        if (!wire.closed) child.emit("close", 0);
        stdout.end();
      }
    },
  );

  it.each(["native queue", "legacy start"] as const)(
    "charges a hosted Codex turn to the actual permit device via %s",
    async (mode) => {
      const quotaPublished = Promise.withResolvers<void>();
      const f = fixture(false, undefined, {}, (_id, type, live) => {
        if (type === "state" && live.usageLimit) quotaPublished.resolve();
      });
      f.setServerUserAgent(`agentkib/${mode === "native queue" ? "0.167.0" : "0.147.0"}`);
      if (mode === "legacy start") f.withoutQueue();
      f.setRateLimits(windows(Math.floor(Date.now() / 1000) + 3600));
      const provider = f.web.codexSessionProvider() as CodexSessionProvider;
      f.web.observeLanes({ terminalOwner: () => "assigned", waiting: vi.fn(), turnEnded: vi.fn() });
      expect(await f.send({ deviceId: "device-a", text: "First" })).toMatchObject({
        accepted: true,
      });
      expect(
        await f.send({ operation: "queue-add", deviceId: "device-b", text: "Hosted input" }),
      ).toMatchObject({ accepted: true });
      f.servers.at(-1)!.complete();

      const [row] = await provider.ownerWaitScheduleList();
      expect(row).toMatchObject({ hostQueue: true, next: { deviceId: "device-b" } });
      const { itemId, requestId, deviceId } = row!.next!;
      const request = {
        agent: "codex",
        hostQueue: true,
        sessionId: row!.sessionId,
        runtimeBootId: row!.runtimeBootId,
        expectedRevision: row!.revision,
        itemId,
        requestId,
        deviceId,
      };
      const permit = await provider.ownerWaitSchedule({
        ...request,
        operation: "schedule-prepare",
      });
      expect(permit).toMatchObject({ accepted: true });
      const turn = { id: "hosted-turn", status: "inProgress" };
      const reply = Promise.withResolvers<{ turn: typeof turn }>();
      f.intercept((method, _params, server) => {
        if (mode === "legacy start" && method === "turn/start") return { turn };
        if (mode === "native queue" && method === "thread/queue/start") {
          server.emit("notification", {
            method: "turn/started",
            params: { threadId: nativeId, turn },
          });
          server.emit("notification", {
            method: "item/started",
            params: {
              threadId: nativeId,
              turnId: turn.id,
              item: { id: requestId, type: "userMessage", clientId: requestId },
            },
          });
          meetLimit(f, turn.id);
          return reply.promise;
        }
      });

      const dispatch = provider.ownerWaitSchedule({
        ...request,
        operation: "schedule-dispatch",
        permitId: permit.permitId,
        restrictNativePolicy: true,
      });
      try {
        if (mode === "native queue") {
          // Native can send its terminal before it acknowledges the queue/start RPC.
          await Promise.race([
            quotaPublished.promise,
            dispatch.then((result) => {
              throw new Error(JSON.stringify(result));
            }),
          ]);
        } else {
          expect(await dispatch).toMatchObject({ accepted: true });
          meetLimit(f, turn.id);
          await quotaPublished.promise;
        }
        const held = () => readManagedUsageLimit(f.root, f.summary.id)?.limit;
        expect(held()).toMatchObject({
          deviceId: "device-b",
          manual: null,
          continueAt: expect.any(Number),
        });
        f.web.invalidateUsageLimitDevice("device-a");
        expect(held()).toMatchObject({
          deviceId: "device-b",
          manual: null,
          continueAt: expect.any(Number),
        });
        f.web.invalidateUsageLimitDevice("device-b");
        expect(held()).toMatchObject({
          deviceId: "device-b",
          manual: "cancelled",
          continueAt: null,
        });
      } finally {
        reply.resolve({ turn });
        await dispatch;
      }
      expect(f.methods.filter((method) => method === "thread/queue/start")).toHaveLength(
        mode === "native queue" ? 1 : 0,
      );
      expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(
        mode === "native queue" ? 1 : 2,
      );
    },
  );

  it("keeps the Worker on quota hold while the native account limit is being read", async () => {
    const f = fixture();
    const provider = f.web.codexSessionProvider() as CodexSessionProvider;
    const reading = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<ReturnType<typeof windows>>();
    f.intercept((method) => {
      if (method !== "account/rateLimits/read") return;
      reading.resolve();
      return reply.promise;
    });
    expect(await f.send()).toMatchObject({ accepted: true });
    meetLimit(f);
    try {
      await reading.promise;
      expect(await provider.workerLive(f.summary.id, false)).toMatchObject({
        usageLimit: null,
        usageLimitPending: true,
      });
    } finally {
      reply.resolve(windows(Math.floor(Date.now() / 1000) + 86_400));
    }
    await vi.waitFor(async () =>
      expect(await provider.workerLive(f.summary.id, false)).toMatchObject({
        usageLimit: { kind: "five-hour" },
      }),
    );
    expect(await provider.workerLive(f.summary.id, false)).not.toHaveProperty("usageLimitPending");
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
  });

  it("reports a weekly limit once after retiring and reading a Worker and denying delegated sends", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const f = fixture(true);
    const provider = f.web.codexSessionProvider() as CodexSessionProvider;
    const resetSeconds = Math.floor(Date.now() / 1000) + 2 * 86_400;
    const resetsAt = resetSeconds * 1000;
    f.setRateLimits({
      rateLimits: {
        primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: resetSeconds - 86_400 },
        secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: resetSeconds },
      },
      ordinaryUsageAllowed: false,
    });
    const reports: string[] = [];
    const leadId = "project-agent";
    const workerId = f.summary.id;
    const lead = new OrchestrationService(
      f.root,
      "fixture-boot",
      {
        control: (request) => f.web.managedControl(request),
        live: (id, intent) => provider.workerLive(id, true, intent),
        observe: (id) => provider.workerLive(id, false),
        refreshWorkerUsageLimit: (id) => f.web.refreshWorkerUsageLimit(id, f.summary.agent),
        events: async () => [],
        session: (id) =>
          id === workerId ? { agent: "codex", workspaceId: "workspace", title: null } : null,
        managed: async () => true,
        workspaces: () => [{ id: "workspace", name: "Fixture" }],
      },
      (id) => id === leadId,
      (_id, _deviceId, report) => {
        reports.push(report);
        return false;
      },
    );
    cleanups.push(() => lead.close());
    f.web.observeLanes({
      turnEnded: (...args) => void lead.laneTurnEnded(...args),
      waiting: () => undefined,
    });
    await lead.assignWorkers({
      sessionId: leadId,
      deviceId: "fixture",
      workspaceId: "workspace",
      workers: [workerId],
    });
    const call = async (name: string, fields: Record<string, unknown> = {}) =>
      JSON.parse((await lead.call(leadId, name, { worker: "worker-1", ...fields })).text);
    expect(await f.send()).toMatchObject({ accepted: true });
    const runner = f.servers.at(-1)!;
    runner.emit("notification", {
      method: "item/completed",
      params: {
        threadId: nativeId,
        turnId: "new-turn",
        item: { type: "agentMessage", id: "partial-reply", text: "Partial reply before quota." },
      },
    });
    meetLimit(f);
    const usageLimit = { kind: "weekly", resetsAt, continueAt: resetsAt + 30_000, manual: null };
    await vi.waitFor(async () =>
      expect(await provider.workerLive(workerId, false)).toMatchObject({ usageLimit }),
    );
    await lead.catchUp();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain(
      `AgentKib will continue at ${new Date(usageLimit.continueAt).toISOString()}`,
    );
    const quotaKeys = () => lead.status(leadId)?.lanes[0]?.reportedTurns;
    const initialKeys = quotaKeys();
    expect(initialKeys).toEqual(["new-turn", expect.stringMatching(/^limit:unknown:\d+$/)]);
    expect(reports[0]).toContain("Partial reply before quota.");
    expect(reports[0]).not.toContain("turn ended: failed");

    f.leave();
    await vi.advanceTimersByTimeAsync(1000);
    expect(runner.closed).toBe(true);
    expect(readManagedRecord(f.root, workerId)).toMatchObject({ released: true });
    await lead.catchUp();
    expect(await call("worker_read")).toMatchObject({ usageLimit });
    const quotaReads = () => f.methods.filter((method) => method === "account/rateLimits/read");
    expect(quotaReads()).toHaveLength(1);
    for (let attempt = 1; attempt <= 2; attempt++) {
      expect(await call("worker_send", { text: "Try the same Worker again" })).toEqual({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "worker-usage-limited",
        resetsAt,
        continueAt: usageLimit.continueAt,
      });
      expect(quotaReads()).toHaveLength(1 + attempt);
      await lead.catchUp();
    }
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
    expect(quotaKeys()).toEqual(initialKeys);
    expect(reports).toHaveLength(1);
  });

  it.each(["switched account", "expired marker", "still limited", "missing proof"] as const)(
    "rechecks the native account before delegated send with a %s",
    async (scenario) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const held = Promise.withResolvers<void>();
      const f = fixture(false, undefined, {}, (_id, type, payload) => {
        if (type === "state" && payload.usageLimit) held.resolve();
      });
      const auth = path.join(f.home, "auth.json");
      writeFileSync(auth, "synthetic original login");
      const end = Math.floor(Date.now() / 1000) + 2 * 86_400;
      const oldQuota = { ...windows(end), ordinaryUsageAllowed: false };
      const newQuota = {
        ...windows(end + 3_600),
        ordinaryUsageAllowed: scenario === "missing proof" ? null : scenario !== "still limited",
      };
      f.setRateLimits(oldQuota);
      expect(await f.send()).toMatchObject({ accepted: true });
      const oldRunner = f.servers.at(-1)!;
      meetLimit(f);
      await held.promise;
      f.intercept((method, _params, server) =>
        method === "account/rateLimits/read"
          ? server === oldRunner
            ? oldQuota
            : newQuota
          : undefined,
      );
      if (scenario === "switched account") writeFileSync(auth, "synthetic replacement login");
      if (scenario === "expired marker" || scenario === "missing proof")
        vi.setSystemTime((end + 1) * 1000);
      const use = () => f.web.refreshWorkerUsageLimit(f.summary.id, f.summary.agent);
      expect(await Promise.all([use(), use()])).toEqual([
        scenario !== "missing proof",
        scenario !== "missing proof",
      ]);
      const reads = () => f.methods.filter((method) => method === "account/rateLimits/read").length;
      expect(reads()).toBe(2);
      if (scenario === "still limited" || scenario === "missing proof") {
        expect(await f.live()).toMatchObject({
          usageLimit: { resetsAt: (end + (scenario === "still limited" ? 3600 : 0)) * 1000 },
        });
        expect(oldRunner.connected).toBe(true);
        return;
      }
      expect(oldRunner.connected).toBe(false);
      expect(await f.live()).toMatchObject({ usageLimit: null });
      expect(await f.send({ text: "Dispatch on the available account" })).toMatchObject({
        accepted: true,
      });
      expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(2);
      expect(reads()).toBe(2);
    },
  );

  it("invalidates every held Worker after the login file changes without a send", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "agentkib-codex-usage-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const auth = path.join(home, "auth.json");
    writeFileSync(auth, "synthetic first login");
    const end = Math.floor(Date.now() / 1000) + 2 * 86_400;
    const bothHeld = Promise.withResolvers<void>();
    const bothRecovered = Promise.withResolvers<void>();
    const recovered: string[] = [];
    const readAccountLimit = vi.fn(async () => ({ ...windows(end), ordinaryUsageAllowed: true }));
    const reloadIdleRunner = vi.fn(async () => {});
    const limits = new CodexUsageLimits({
      dataDir: home,
      runtimeBootId: "boot",
      isShuttingDown: () => false,
      readLive: async () => ({}),
      controlSession: async () => {
        throw new Error("no send requested");
      },
      publishLimit: () => {
        if (limits.isLimited("first") && limits.isLimited("second")) bothHeld.resolve();
      },
      limitEnded: (id) => {
        recovered.push(id);
        if (recovered.length === 2) bothRecovered.resolve();
      },
      home: () => home,
      readAccountLimit,
      reloadIdleRunner,
    });
    cleanups.push(() => limits.stopTimers());
    const oldRunner = { request: async () => windows(end) } as unknown as CodexAppServerSession;
    for (const id of ["first", "second"]) {
      limits.onTurnCompleted(id, oldRunner, { turnId: "turn", message }, { id: "turn" });
    }
    await bothHeld.promise;
    limits.observeAccount();
    expect(readAccountLimit).not.toHaveBeenCalled();
    writeFileSync(auth, "synthetic replacement login with changed metadata");
    limits.observeAccount();
    await bothRecovered.promise;
    expect(readAccountLimit).toHaveBeenCalledOnce();
    expect(reloadIdleRunner.mock.calls).toEqual([["first"], ["second"]]);
    expect([limits.view("first"), limits.view("second")]).toEqual([null, null]);
  });
  it("stays usable, says when the limit resets, and continues on its own after it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
    vi.spyOn(Math, "random").mockReturnValue(0);
    const f = fixture();
    const taskStarted = vi.fn();
    f.web.observeLanes({ taskStarted, turnEnded: vi.fn(), waiting: vi.fn() });
    const starts = () => f.requests.filter(({ method }) => method === "turn/start");
    const echoStart = (turnId: string) => {
      const { clientUserMessageId } = starts().at(-1)!.params as { clientUserMessageId: string };
      expect(clientUserMessageId).toEqual(expect.any(String));
      f.servers.at(-1)!.emit("notification", {
        method: "item/started",
        params: {
          threadId: nativeId,
          turnId,
          item: { id: clientUserMessageId, type: "userMessage", clientId: clientUserMessageId },
        },
      });
      return clientUserMessageId;
    };
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    f.setRateLimits(windows(resetsAt));
    expect(await f.send()).toMatchObject({ accepted: true });
    const original = echoStart("new-turn");
    await vi.waitFor(() =>
      expect(taskStarted.mock.calls).toEqual([[f.summary.id, original, "new-turn"]]),
    );
    meetLimit(f);
    await vi.waitFor(async () =>
      expect(await f.live()).toMatchObject({
        status: "idle",
        sendEnabled: true,
        usageLimit: {
          agent: "codex",
          resetsAt: resetsAt * 1000,
          kind: "five-hour",
          continueAt: resetsAt * 1000 + 30_000,
          manual: null,
          message,
        },
      }),
    );
    expect((await features(f))["usage-limit-cancel"]).toEqual({ available: true });
    f.intercept((method) => {
      if (method === "turn/start") return { turn: { id: "continued-turn", status: "inProgress" } };
    });
    expect(starts()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3600_000 + 30_000);
    await vi.waitFor(() => expect(starts()).toHaveLength(2));
    expect(JSON.stringify(starts().at(-1)!.params)).toContain(AUTO_CONTINUE_TEXT.codex);
    await vi.waitFor(async () =>
      expect((await f.live()).usageLimit).toMatchObject({ continueAt: null, autoContinues: 1 }),
    );
    const resumed = echoStart("continued-turn");
    expect(resumed).not.toBe(original);
    await vi.waitFor(() =>
      expect(taskStarted.mock.calls).toEqual([
        [f.summary.id, original, "new-turn"],
        [f.summary.id, resumed, "continued-turn", undefined, true],
      ]),
    );
    // The continue went through: the limit is over.
    f.servers.at(-1)!.complete({ id: "continued-turn" });
    await vi.waitFor(async () => expect((await f.live()).usageLimit ?? null).toBeNull());
  });

  it("preserves a due continuation when delegation pauses during native dispatch preflight", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.spyOn(Math, "random").mockReturnValue(0);
    const armed = Promise.withResolvers<number>();
    let paused = false;
    const f = fixture(
      false,
      undefined,
      {},
      (_id, type, payload) => {
        const limit = payload.usageLimit as { continueAt?: number } | undefined;
        if (type === "state" && typeof limit?.continueAt === "number")
          armed.resolve(limit.continueAt);
      },
      undefined,
      () => paused,
    );
    f.setRateLimits(windows(Math.floor(Date.now() / 1000) + 60));
    expect(await f.send({ deviceId: "desktop-local" })).toMatchObject({ accepted: true });
    meetLimit(f);
    const due = await armed.promise;
    const original = readManagedUsageLimit(f.root, f.summary.id);
    const preflight = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const starts = () => f.methods.filter((method) => method === "turn/start").length;
    f.beforeNativeDispatch((method) => {
      if (method !== "turn/start") return;
      preflight.resolve();
      return release.promise;
    });
    try {
      await vi.advanceTimersByTimeAsync(due - Date.now() + 1);
      await preflight.promise;
      paused = true;
      release.resolve();
      await vi.advanceTimersByTimeAsync(1);
      expect(starts()).toBe(1);
      expect(readManagedUsageLimit(f.root, f.summary.id)).toEqual(original);

      paused = false;
      f.web.resumeDueUsageLimit(f.summary.id);
      // The account's next slot stays staggered after the interrupted attempt.
      await vi.advanceTimersByTimeAsync(30_001);
      expect(starts()).toBe(2);
      expect(readManagedUsageLimit(f.root, f.summary.id)?.limit.continueAt).toBeNull();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(starts()).toBe(2);
    } finally {
      release.resolve();
    }
  });

  it("staggers overdue resumes after sleep and preserves them during an account refresh", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.setSystemTime(Date.UTC(2026, 10, 30));
    const home = mkdtempSync(path.join(tmpdir(), "agentkib-codex-usage-wake-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const day = 86_400_000;
    const resetsAt = Date.now() + 40 * day;
    const deadline = resetsAt + 30_000;
    const control = vi.fn(async (_request: Record<string, unknown>) => ({ accepted: true }));
    const readAccountLimit = vi.fn(async () => ({ ordinaryUsageAllowed: true }));
    const reloadIdleRunner = vi.fn(async () => {});
    const limits = new CodexUsageLimits({
      dataDir: home,
      runtimeBootId: "boot",
      isShuttingDown: () => false,
      readLive: async () => ({ status: "idle", runtimeBootId: "boot", revision: 1 }),
      controlSession: control,
      publishLimit: () => {},
      limitEnded: () => {},
      home: () => home,
      readAccountLimit,
      reloadIdleRunner,
    });
    cleanups.push(() => limits.stopTimers());
    const server = { request: async () => windows(resetsAt / 1000) };
    for (const sessionId of ["first", "second", "third"])
      limits.onTurnCompleted(sessionId, server, { turnId: "turn", message }, { id: "turn" });
    await vi.advanceTimersByTimeAsync(1);
    for (const sessionId of ["first", "second"])
      expect(limits.view(sessionId)?.continueAt).toBe(deadline);
    // A timer larger than Node supports fires at 1 ms, then spins. Run one chunk instead.
    await vi.advanceTimersToNextTimerAsync();
    expect(Date.now()).toBe(resetsAt - 39 * day);
    expect(control).not.toHaveBeenCalled();

    // Wall time advances during sleep while the pending timer is delivered only on wake.
    vi.setSystemTime(deadline + 31 * 60_000 - day);
    await vi.advanceTimersByTimeAsync(day);
    expect(control).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sessionId: "first", text: AUTO_CONTINUE_TEXT.codex }),
      false,
    );
    limits.onTurnCompleted("first", server, null, { status: "completed" });
    // Background observes using the second session; the actual delegation targets the third.
    limits.observeAccount(true);
    await expect(limits.refreshWorker("third")).resolves.toBe(true);
    expect(readAccountLimit).toHaveBeenCalledExactlyOnceWith("second");
    expect(reloadIdleRunner).toHaveBeenCalledExactlyOnceWith("third");
    expect(limits.view("third")).toBeNull();
    expect(limits.view("second")?.continueAt).toBe(Date.now() + 30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(control.mock.calls.map(([request]) => request.sessionId)).toEqual(["first", "second"]);
    await vi.advanceTimersByTimeAsync(day);
    expect(control).toHaveBeenCalledTimes(2);
  });

  it("gives way to the person's message, and can be turned off", async () => {
    const f = fixture();
    f.setRateLimits(windows(Math.floor(Date.now() / 1000) + 3600));
    await f.send();
    meetLimit(f);
    await vi.waitFor(async () =>
      expect((await f.live()).usageLimit).toMatchObject({ manual: null }),
    );
    const state = await f.live();
    expect(
      await f.web.managedControl({
        operation: "usage-limit-cancel",
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: state.runtimeBootId,
        expectedRevision: state.revision,
        experimentalEnabled: true,
      }),
    ).toMatchObject({ accepted: true, completed: true });
    expect((await f.live()).usageLimit).toMatchObject({ continueAt: null, manual: "cancelled" });
    expect((await features(f))["usage-limit-cancel"]?.available).toBe(false);
    // And on again, for this time.
    expect((await features(f))["usage-limit-continue"]).toEqual({ available: true });
    const again = await f.live();
    expect(
      await f.web.managedControl({
        operation: "usage-limit-continue",
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: again.runtimeBootId,
        expectedRevision: again.revision,
        experimentalEnabled: true,
      }),
    ).toMatchObject({ accepted: true, completed: true });
    expect((await f.live()).usageLimit).toMatchObject({ manual: null, autoContinues: 0 });
    expect(typeof (await f.live()).usageLimit?.continueAt).toBe("number");
    await f.send();
    expect((await f.live()).usageLimit ?? null).toBeNull();
  });

  it("says try again later when Codex cannot read the account's limits", async () => {
    const f = fixture();
    await f.send();
    meetLimit(f);
    await vi.waitFor(async () =>
      expect((await f.live()).usageLimit).toMatchObject({
        resetsAt: null,
        continueAt: null,
        manual: "reset-unknown",
      }),
    );
  });
});

describe("a managed Codex thread without a name", () => {
  const namingThread = "aaaaaaaa-bbbb-4ccc-8ddd-000000000001";
  const preview = "Fix the flaky upload test in CI";
  const answer = '{"title":"Fix flaky upload test"}';
  type Emit = (method: string, params: Record<string, unknown>) => void;
  type Script = {
    /** The name Codex has for the session's thread; null when it has none. */
    name?: string | null;
    /** The final agent message of the title's turn. */
    answer?: string;
    /** How the title's turn ends, over a completed one. */
    end?: Record<string, unknown>;
    /** Nothing of the title's turn shows before this settles. */
    hold?: Promise<unknown>;
    /** What else the title's turn sends before its answer. */
    during?: (emit: Emit, server: EventEmitter) => void;
  };

  /**
   * Codex 0.167.0's side: the session's thread as `thread/read` shows it, the temporary thread
   * that names it with its one turn, and the name the thread gets.
   */
  function codexNames(f: ReturnType<typeof fixture>, script: Script = {}) {
    const thread = { name: script.name === undefined ? null : script.name };
    f.intercept((method, params, server) => {
      if (method === "thread/read" && params.threadId === nativeId)
        return {
          thread: {
            id: nativeId,
            name: thread.name,
            preview,
            model: "model-a",
            ephemeral: false,
            status: { type: "active", activeFlags: [] },
            turns: [],
          },
        };
      // The person's config.toml for this directory, with two MCP servers.
      if (method === "config/read")
        return {
          config: {
            model: "model-a",
            mcp_servers: {
              linear: { url: "https://mcp.linear.app/mcp" },
              docs: { command: "docs-mcp", args: ["--stdio"] },
            },
          },
          origins: {},
          layers: null,
        };
      if (method === "thread/start" && params.ephemeral === true)
        return {
          thread: {
            id: namingThread,
            name: null,
            preview: "",
            ephemeral: true,
            status: { type: "idle" },
            turns: [],
          },
          cwd: params.cwd,
          model: params.model,
          reasoningEffort: null,
          approvalPolicy: "never",
          sandbox: { type: "readOnly", networkAccess: false },
        };
      if (method === "turn/start" && params.threadId === namingThread) {
        const emit: Emit = (name, values) =>
          server.emit("notification", {
            method: name,
            params: { threadId: namingThread, ...values },
          });
        void (async () => {
          await script.hold;
          await new Promise((resolve) => setTimeout(resolve, 0));
          const turn = { id: "naming-turn", items: [] };
          emit("turn/started", { turn: { ...turn, status: "inProgress" } });
          // The prompt is the thread's user message: no client ID, as a person's in Codex.
          emit("item/started", {
            turnId: turn.id,
            item: {
              type: "userMessage",
              id: "naming-prompt",
              clientId: null,
              content: params.input,
            },
          });
          script.during?.(emit, server);
          const text = script.answer ?? answer;
          emit("item/agentMessage/delta", {
            turnId: turn.id,
            itemId: "naming-answer",
            delta: text,
          });
          emit("item/completed", {
            turnId: turn.id,
            item: { type: "agentMessage", id: "naming-answer", text, phase: "final_answer" },
          });
          const usage = { totalTokens: 1_200, inputTokens: 1_100, outputTokens: 100 };
          emit("thread/tokenUsage/updated", {
            turnId: turn.id,
            tokenUsage: { total: usage, last: usage, modelContextWindow: 272_000 },
          });
          emit("turn/completed", {
            turn: { ...turn, status: "completed", durationMs: 900, ...script.end },
          });
        })();
        return { turn: { id: "naming-turn", status: "inProgress", items: [] } };
      }
      if (method === "thread/unsubscribe") return { status: "unsubscribed" };
      if (method === "thread/name/set") {
        thread.name = String(params.name);
        return {};
      }
      return undefined;
    });
    return thread;
  }

  /** The person's message starts the session's turn, as Codex shows it. */
  function personWrites(f: ReturnType<typeof fixture>, text = "Continue") {
    const server = f.servers.at(-1)!;
    server.emit("notification", {
      method: "turn/started",
      params: { threadId: nativeId, turn: { id: "new-turn", status: "inProgress", items: [] } },
    });
    server.emit("notification", {
      method: "item/started",
      params: {
        threadId: nativeId,
        turnId: "new-turn",
        item: {
          type: "userMessage",
          id: "person-message",
          clientId: "person",
          content: [{ type: "text", text }],
        },
      },
    });
  }

  const sent = (f: ReturnType<typeof fixture>, method: string) =>
    f.requests
      .filter((request) => request.method === method)
      .map((request) => request.params as Record<string, unknown>);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
  const withLuna = [
    { model: "model-a", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "low" }] },
    {
      model: "gpt-5.6-luna",
      supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }],
    },
  ];

  it("gets the title Codex's terminal client would give it, once", async () => {
    const f = fixture();
    f.setModels(withLuna);
    const thread = codexNames(f);
    expect(await f.send()).toMatchObject({ accepted: true });
    personWrites(f);
    await vi.waitFor(() => expect(thread.name).toBe("Fix flaky upload test"));
    // The TUI's temporary thread: kept by nothing, read-only, never asking, and with nothing to
    // run: no tools, hooks or plugins, and none of the person's MCP servers.
    expect(sent(f, "config/read")).toEqual([{ includeLayers: false, cwd: f.workspace }]);
    expect(sent(f, "thread/start")).toEqual([
      {
        cwd: f.workspace,
        model: "gpt-5.6-luna",
        approvalPolicy: "never",
        sandbox: "read-only",
        ephemeral: true,
        threadSource: "thread_title",
        config: {
          ...Object.fromEntries(
            [
              "apps",
              "code_mode",
              "code_mode_only",
              "context_management",
              "current_time_reminder",
              "deferred_executor",
              "enable_fanout",
              "goals",
              "hooks",
              "image_generation",
              "memories",
              "multi_agent",
              "multi_agent_v2",
              "plugins",
              "request_permissions_tool",
              "shell_snapshot",
              "shell_tool",
              "standalone_web_search",
              "token_budget",
              "tool_suggest",
              "unified_exec",
              "view_image",
            ].map((feature) => [`features.${feature}`, false]),
          ),
          "cloud.skills.enabled": false,
          "skills.include_instructions": false,
          "tools.experimental_request_user_input.enabled": false,
          "tools.update_plan.enabled": false,
          web_search: "disabled",
          default_permissions: ":read-only",
          mcp_servers: { docs: { enabled: false }, linear: { enabled: false } },
        },
      },
    ]);
    const turn = sent(f, "turn/start").find((params) => params.threadId === namingThread);
    expect(turn).toEqual({
      threadId: namingThread,
      input: [{ type: "text", text: threadTitlePrompt(preview) }],
      outputSchema: {
        type: "object",
        properties: { title: { type: "string", minLength: 1, maxLength: 36 } },
        required: ["title"],
        additionalProperties: false,
      },
      effort: "low",
    });
    expect(threadTitlePrompt(preview)).toBe(
      "Generate a concise, single-line task title of at most 36 characters and under five " +
        "words where possible. Start with an imperative verb. Capitalize only the first word " +
        "unless the user's language, proper nouns, acronyms, or code terms require otherwise. " +
        "Preserve ticket references exactly. Write in the user's language. Do not use quotes, " +
        "markdown, or trailing punctuation. Do not answer the request.\n\nUser prompt:\n" +
        preview,
    );
    expect(sent(f, "thread/unsubscribe")).toEqual([{ threadId: namingThread }]);
    expect(sent(f, "thread/name/set")).toEqual([
      { threadId: nativeId, name: "Fix flaky upload test" },
    ]);
    await vi.waitFor(() => expect(f.catalogChanged).toHaveBeenCalled());
    // Not again while AgentKib runs, even for a thread that lost its name.
    f.servers.at(-1)!.complete();
    await vi.waitFor(async () => expect((await f.live()).status).toBe("idle"));
    thread.name = null;
    expect(await f.send({ text: "And the docs" })).toMatchObject({ accepted: true });
    personWrites(f, "And the docs");
    await settle();
    expect(sent(f, "thread/start")).toHaveLength(1);
    expect(sent(f, "thread/name/set")).toHaveLength(1);
  });

  it("uses the session's own model at its lowest effort without the title model", async () => {
    const f = fixture();
    f.setModels([
      {
        model: "model-a",
        isDefault: true,
        supportedReasoningEfforts: ["medium", "low", "minimal"].map((reasoningEffort) => ({
          reasoningEffort,
        })),
      },
    ]);
    const thread = codexNames(f);
    await f.send();
    personWrites(f);
    await vi.waitFor(() => expect(thread.name).toBe("Fix flaky upload test"));
    expect(sent(f, "thread/start")[0]).toMatchObject({ model: "model-a" });
    expect(sent(f, "turn/start").find((params) => params.threadId === namingThread)).toMatchObject({
      effort: "minimal",
    });
  });

  it("keeps the name the thread has", async () => {
    const f = fixture();
    const thread = codexNames(f, { name: "Upload test fix" });
    await f.send();
    personWrites(f);
    await vi.waitFor(() => expect(sent(f, "thread/read")).toHaveLength(1));
    await settle();
    expect(sent(f, "thread/start")).toEqual([]);
    expect(sent(f, "thread/name/set")).toEqual([]);
    expect(thread.name).toBe("Upload test fix");
  });

  it("keeps a name the thread gets while its title is made", async () => {
    const f = fixture();
    let release!: () => void;
    const thread = codexNames(f, { hold: new Promise<void>((resolve) => (release = resolve)) });
    await f.send();
    personWrites(f);
    await vi.waitFor(() => expect(sent(f, "turn/start")).toHaveLength(2));
    // The person renames the thread in AgentKib once the turn ends.
    f.servers.at(-1)!.complete();
    await vi.waitFor(async () => expect((await f.live()).status).toBe("idle"));
    const state = await f.live();
    expect(
      await f.web.managedControl({
        operation: "rename",
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: state.runtimeBootId,
        expectedRevision: state.revision,
        experimentalEnabled: true,
        name: "Upload fixes",
      }),
    ).toMatchObject({ accepted: true });
    release();
    await vi.waitFor(() => expect(sent(f, "thread/unsubscribe")).toHaveLength(1));
    await settle();
    expect(sent(f, "thread/name/set")).toEqual([{ threadId: nativeId, name: "Upload fixes" }]);
    expect(thread.name).toBe("Upload fixes");
  });

  it("keeps Codex's own title when the title's turn fails, without a usage limit", async () => {
    const f = fixture();
    // Codex 0.167.0's shapes when the account is out of usage.
    const limit = { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded" };
    const thread = codexNames(f, {
      during: (emit) => emit("error", { turnId: "naming-turn", willRetry: false, error: limit }),
      end: { status: "failed", error: limit },
    });
    expect(await f.send()).toMatchObject({ accepted: true });
    personWrites(f);
    await vi.waitFor(() => expect(sent(f, "thread/unsubscribe")).toHaveLength(1));
    await settle();
    expect(thread.name).toBeNull();
    expect(sent(f, "thread/name/set")).toEqual([]);
    expect(f.web.usageLimited(f.summary.id)).toBe(false);
    expect(await f.live()).toMatchObject({
      status: "running",
      turnId: "new-turn",
      reason: null,
      usageLimit: null,
    });
    // The session's own turn ends as usual; nothing waits for a reset.
    f.servers.at(-1)!.complete();
    await vi.waitFor(async () =>
      expect(await f.live()).toMatchObject({ status: "idle", sendEnabled: true, usageLimit: null }),
    );
    expect(f.web.usageLimited(f.summary.id)).toBe(false);
    expect(sent(f, "account/rateLimits/read")).toEqual([]);
  });

  it("keeps Codex's own title when the answer is not a title", async () => {
    const f = fixture();
    const thread = codexNames(f, { answer: "Fix flaky upload test" });
    await f.send();
    personWrites(f);
    await vi.waitFor(() => expect(sent(f, "thread/unsubscribe")).toHaveLength(1));
    await settle();
    expect(thread.name).toBeNull();
    expect(sent(f, "thread/name/set")).toEqual([]);
  });

  it("keeps the temporary thread's turn out of the session", async () => {
    const published: unknown[][] = [];
    const f = fixture(false, undefined, {}, (...args) => published.push(args));
    const lanes = { turnEnded: vi.fn(), waiting: vi.fn(), ownTurn: vi.fn(), limitEnded: vi.fn() };
    f.web.observeLanes(lanes);
    let release!: () => void;
    const thread = codexNames(f, {
      hold: new Promise<void>((resolve) => (release = resolve)),
      // It asks for something, as an MCP server's form: declined at once.
      during: (_emit, server) =>
        server.emit("serverRequest", {
          id: 91,
          method: "mcpServer/elicitation/request",
          params: {
            threadId: namingThread,
            turnId: "naming-turn",
            serverName: "docs",
            mode: "form",
            message: "Allow the docs server?",
            requestedSchema: { type: "object", properties: {} },
          },
        }),
    });
    await f.send();
    const server = f.servers.at(-1)!;
    const respond = vi.spyOn(server, "respond");
    personWrites(f);
    const before = await f.live();
    release();
    await vi.waitFor(() => expect(thread.name).toBe("Fix flaky upload test"));
    const after = await f.live();
    expect(after.revision).toBe(before.revision);
    expect(after).toMatchObject({
      status: "running",
      turnId: "new-turn",
      approvals: [],
      streamText: "",
      tokenUsage: null,
    });
    expect(respond).toHaveBeenCalledWith(91, { action: "decline" });
    expect(lanes.ownTurn).not.toHaveBeenCalled();
    expect(lanes.waiting).not.toHaveBeenCalled();
    expect(lanes.turnEnded).not.toHaveBeenCalled();
    expect(JSON.stringify(published)).not.toMatch(/naming-|Fix flaky upload test/);
    // The session's own turn ends with its own rows only.
    server.emit("notification", {
      method: "item/completed",
      params: {
        threadId: nativeId,
        turnId: "new-turn",
        item: { type: "agentMessage", id: "reply", text: "Done." },
      },
    });
    server.complete();
    await vi.waitFor(() =>
      expect(lanes.turnEnded).toHaveBeenCalledWith(
        f.summary.id,
        "new-turn",
        "completed",
        null,
        undefined,
        "Done.",
      ),
    );
    expect(lanes.turnEnded).toHaveBeenCalledTimes(1);
    expect(
      readManagedEvents(f.root, f.summary.id, null, 100).events.map((event) => event.id),
    ).toEqual(["reply"]);
  });

  it("stops a title turn that does not end in time, and never touches the session's thread", async () => {
    const calls: Array<[string, unknown]> = [];
    let reply: (method: string) => unknown = () => ({});
    const session = Object.assign(new EventEmitter(), {
      connected: true,
      request: async (method: string, params: unknown) => {
        calls.push([method, params]);
        return reply(method);
      },
      respond: vi.fn(),
      respondError: vi.fn(),
    });
    const titles = new CodexTitleThreads();
    const generate = () =>
      titles.generate(session as unknown as CodexAppServerSession, {
        threadId: nativeId,
        cwd: "/work",
        model: "gpt-5.6-luna",
        effort: "low",
        message: "Fix the upload test",
        timeoutMs: 30,
      });
    const started = (thread: Record<string, unknown>) => (method: string) =>
      method === "config/read"
        ? { config: { model: null }, origins: {}, layers: null }
        : method === "thread/start"
          ? { thread, sandbox: { type: "readOnly", networkAccess: false } }
          : method === "turn/start"
            ? { turn: { id: "naming-turn", status: "inProgress" } }
            : {};
    reply = started({ id: namingThread, ephemeral: true });
    expect(await generate()).toBeNull();
    expect(calls).toEqual([
      ["config/read", { includeLayers: false, cwd: "/work" }],
      [
        "thread/start",
        expect.objectContaining({
          ephemeral: true,
          config: expect.objectContaining({ "features.shell_tool": false, mcp_servers: {} }),
        }),
      ],
      ["turn/start", expect.objectContaining({ threadId: namingThread })],
      ["turn/interrupt", { threadId: namingThread, turnId: "naming-turn" }],
      ["thread/unsubscribe", { threadId: namingThread }],
    ]);
    expect(session.listenerCount("notification") + session.listenerCount("serverRequest")).toBe(0);
    // Its late messages stay out of the session.
    expect(titles.owns({ method: "turn/completed", params: { threadId: namingThread } })).toBe(
      true,
    );
    // A thread/start that answers with the session's own thread runs nothing on it.
    calls.length = 0;
    reply = started({ id: nativeId, ephemeral: true });
    expect(await generate()).toBeNull();
    expect(calls.map(([method]) => method)).toEqual(["config/read", "thread/start"]);
    expect(titles.owns({ method: "turn/started", params: { threadId: nativeId } })).toBe(false);
    // Nor does a thread Codex would keep.
    calls.length = 0;
    reply = started({ id: "kept-thread", ephemeral: false });
    expect(await generate()).toBeNull();
    expect(calls.map(([method]) => method)).toEqual([
      "config/read",
      "thread/start",
      "thread/unsubscribe",
    ]);
    // Without the person's MCP servers known, no thread starts, as in the TUI.
    for (const failure of [{ origins: {} }, new Error("Invalid request: unknown variant")]) {
      calls.length = 0;
      reply = (method) => {
        if (method !== "config/read") return {};
        if (failure instanceof Error) throw failure;
        return failure;
      };
      expect(await generate()).toBeNull();
      expect(calls.map(([method]) => method)).toEqual(["config/read"]);
    }
  });

  it("parses and bounds a title as Codex's terminal client does", () => {
    expect(parseThreadTitle('  {"title":"  “Fix the login bug.” "}')).toBe("Fix the login bug");
    expect(parseThreadTitle('{"title":"Add\\n  dark\\tmode support!?"}')).toBe(
      "Add dark mode support",
    );
    expect(parseThreadTitle('{"title":"' + "x".repeat(40) + '"}')).toBe("x".repeat(36));
    expect(parseThreadTitle('{"title":"修复 上传测试"}')).toBe("修复 上传测试");
    for (const reply of ['Title: {"title":"x"}', '{"title":"x","why":"y"}', '{"title":" ."}', "{"])
      expect(parseThreadTitle(reply)).toBeNull();
    // 960 bytes of the message, no character split.
    const prompt = threadTitlePrompt(`  ${"é".repeat(600)}  `);
    expect(prompt.endsWith(`User prompt:\n${"é".repeat(480)}`)).toBe(true);
    expect(threadTitleModel({ data: [] }, null)).toBeNull();
    expect(threadTitleModel({ data: [{ model: "other" }] }, "other")).toEqual({
      model: "other",
      effort: null,
    });
  });
});

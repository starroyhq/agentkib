import { OrchestrationService } from "../../../packages/backend/src/orchestration-service";
import { SessionStreamHub } from "../../../packages/backend/src/session-stream";
// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { Worker } from "node:worker_threads";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import {
  PROTOCOL_VERSION,
  REMOTE_ERROR_CODES,
  RUNTIME_METHODS,
  SESSION_EVENT_NOTIFICATION,
  type QuitWorkPreview,
  type RuntimeHandshakeResult,
  type SessionStreamEvent,
} from "@agentkib/runtime-protocol";
import { SseParser } from "@agentkib/web-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CodexAppServerError,
  CodexAppServerSession,
  CodexAppServerTimeout,
} from "../../../packages/backend/src/agents/codex/codex-app-server";
import { CodexDesktopFollower } from "../../../packages/backend/src/agents/codex/desktop-follower";
import { ManagedCodexEventBridge } from "../../../packages/backend/src/agents/codex/managed-codex-event-bridge";
import { CodexNativeAttachment } from "../../../packages/backend/src/agents/codex/codex-native-attachment";
import { CodexHostQueue } from "../../../packages/backend/src/agents/codex/codex-host-queue";
import { CodexOwnerWait } from "../../../packages/backend/src/agents/codex/owner-wait";
import { CodexDesktopApp } from "../../../packages/backend/src/agents/codex/codex-desktop-app";
import { CodexFollowerBridge } from "../../../packages/backend/src/agents/codex/codex-follower-bridge";
import { CodexFollowerConnection } from "../../../packages/backend/src/agents/codex/codex-follower-connection";
import { CodexSessionProvider } from "../../../packages/backend/src/agents/codex/session-provider";
import { CodexRuntimePreflight } from "../../../packages/backend/src/agents/codex/codex-runtime-preflight";
import { CodexQuitRecovery } from "../../../packages/backend/src/agents/codex/codex-quit-work";
import { readControlReceipt } from "../../../packages/backend/src/control-receipt";
import { SessionApprovalAuditStore } from "../../../packages/backend/src/sessions/approval-audit";
import { HistorySearch } from "../../../packages/backend/src/history-search";
import { TypeScriptBackend } from "../../../packages/backend/src/index";
import {
  deleteManagedSessionRecord,
  observeManagedCommandResolutions,
  readManagedRecord,
  saveManagedRecord,
  withManagedLedgerReader,
} from "../../../packages/backend/src/managed-ledger";
import { acquirePortableFileLease } from "../../../packages/backend/src/managed-session-lock";
import { McpHub } from "../../../packages/backend/src/mcp-hub";
import { MessageLeadReports } from "../../../packages/backend/src/message-lead-reports";
import { LeadRegistry } from "../../../packages/backend/src/orchestration-registry";
import { hasUnknownWorkerDispatch } from "../../../packages/backend/src/orchestration/worker-unknown-preservation";
import { SerialSessionQueue } from "../../../packages/backend/src/sessions/serial-session-queue";
import { LeadResumeGuards } from "../../../packages/backend/src/orchestration/lead-resume-guard";
import { RemoteAgent } from "../../../packages/backend/src/remote-agent";
import { managedLedgerPath } from "../../../packages/backend/src/sessions/read-delivery-database";
import { captureReadDeliveryWriteOwner } from "../../../packages/backend/src/sessions/read-delivery-write";
import { openReadDeliveryService } from "../../../packages/backend/src/sessions/read-delivery-service";
import { BackendStore } from "../../../packages/backend/src/store";
import { WebReadRequests } from "../../../packages/backend/src/web-read";
import { RuntimeRequestError } from "../electron/main/runtime-host";
import { chatgptAccount, listedCodexModel } from "./fixtures/codex-account-protocol";
import { ConversationHub } from "../electron/main/conversation-hub";
import { approveLegacyBrowser } from "../electron/main/web/legacy-pairing-fixture";
import { WebAccessService } from "../electron/main/web/service";
import { connectRuntimeClaudeTerminal } from "./fixtures/claude-bridge";
import { FixtureSocket } from "./fixtures/codex-follower-wire";
import { pairProtectedLead } from "./fixtures/paired-protected-lead-resume";

const writerProbe = vi.hoisted(() => ({
  entry: "",
  failures: 0,
  limit: 0,
  whileClaimed: undefined as (() => boolean) | undefined,
}));
const journalProbe = vi.hoisted(() => ({
  file: "",
  observed: [] as Array<{ id: string; phase: string; sourceWitness: boolean; history: boolean }>,
}));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    renameSync: (
      from: Parameters<typeof fs.renameSync>[0],
      to: Parameters<typeof fs.renameSync>[1],
    ) => {
      if (to === journalProbe.file) {
        const saved = JSON.parse(fs.readFileSync(from, "utf8"));
        for (const { id, phase, sourceWitness, evidence } of saved.entries)
          journalProbe.observed.push({
            id,
            phase,
            sourceWitness: sourceWitness !== undefined,
            history: typeof evidence.history === "string",
          });
      }
      fs.renameSync(from, to);
    },
    lstatSync: (...args: Parameters<typeof fs.lstatSync>) => {
      if (
        args[0] === writerProbe.entry &&
        writerProbe.failures < writerProbe.limit &&
        (writerProbe.whileClaimed?.() ?? true)
      ) {
        writerProbe.failures++;
        throw Object.assign(new Error("test writer lock temporarily unreadable"), {
          code: "EBUSY",
        });
      }
      return Reflect.apply(fs.lstatSync, fs, args);
    },
  };
});

type Body = Record<string, unknown>;
type Turn = { id: string; status: "completed" | "interrupted" | "inProgress"; items: Body[] };
const threadId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const model = "offline-quit-model";
const effort = "medium";
const deviceId = "desktop-local";
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  } finally {
    writerProbe.entry = "";
    writerProbe.failures = 0;
    writerProbe.limit = 0;
    writerProbe.whileClaimed = undefined;
    journalProbe.file = "";
    journalProbe.observed.length = 0;
    vi.restoreAllMocks();
  }
});

async function fixture({
  cannotReorder = false,
  incompleteQueue = false,
  lostContinuationAdd = false,
  finishContinuationImmediately = false,
  signOutOnReorder = false,
  affiliationOwner = false,
  useAppServerPipe = false,
  workerWorkspaceAlias = false,
  notify,
  observeNativeRequest,
  turnStartRefusal,
  settingsBeforeNativeWrite,
  account = "quit-fixture",
  routing,
  initialProvider = "openai",
  plan = false,
}: {
  cannotReorder?: boolean;
  incompleteQueue?: boolean;
  lostContinuationAdd?: boolean;
  finishContinuationImmediately?: boolean;
  signOutOnReorder?: boolean;
  affiliationOwner?: boolean;
  useAppServerPipe?: boolean;
  workerWorkspaceAlias?: boolean;
  notify?: (method: string, params: unknown) => void;
  observeNativeRequest?: (method: string, params: Body) => void;
  turnStartRefusal?: () => { code: number; message: string } | undefined;
  settingsBeforeNativeWrite?: (
    method: string,
    current: Body,
  ) => { threadId: string; settings: Body } | undefined;
  account?: string;
  routing?: string;
  initialProvider?: string;
  plan?: boolean;
} = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ak-codex-quit-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const data = join(root, "data");
  const codexHome = join(home, ".codex");
  const workspace = join(root, "workspace");
  const bin = join(root, "bin");
  const lock = join(codexHome, "thread-writer-locks", threadId + ".lock");
  const transcript = join(codexHome, "sessions", "rollout-" + threadId + ".jsonl");
  for (const folder of [
    data,
    workspace,
    bin,
    join(codexHome, "sessions"),
    join(codexHome, "thread-writer-locks"),
  ])
    mkdirSync(folder, { recursive: true });
  writeFileSync(join(data, "preferences.json"), JSON.stringify({ session_index_enabled: false }));
  const executable = join(bin, process.platform === "win32" ? "codex.exe" : "codex");
  writeFileSync(executable, "fixture executable", { mode: 0o700 });
  writeFileSync(
    transcript,
    JSON.stringify({
      type: "session_meta",
      payload: { id: threadId, cwd: workspace, source: "cli" },
    }) + "\n",
  );
  const db = new DatabaseSync(join(codexHome, "state_5.sqlite"));
  try {
    db.exec(
      "CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,cwd TEXT,title TEXT,source TEXT,archived INTEGER)",
    );
    db.prepare("INSERT INTO threads VALUES(?,?,?,?,?,?)").run(
      threadId,
      transcript,
      workspace,
      "Quit fixture",
      "cli",
      0,
    );
  } finally {
    db.close();
  }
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

  const turns: Turn[] = [];
  const queued: Body[] = [];
  const starts: Body[] = [];
  const pipeStarts: Body[] = [];
  const pipeDecisions: Body[] = [];
  let pipeDecisionReceived: (() => void) | undefined;
  const requests: { method: string; params: Body }[] = [];
  const nativeRuns: string[] = [];
  const runSettings: Body[] = [];
  let signedIn = true;
  let configuredProvider = initialProvider;
  let planAvailable = plan;
  let offered = true;
  let offerEffort = true;
  let offerTier = true;
  let accountRead: ((timeoutMs: number | undefined) => unknown) | undefined;
  let queueRejection: { method: string; message: string; after?: string } | undefined;
  let owner: OfflineServer | undefined;
  const sandbox = {
    type: "workspaceWrite",
    writableRoots: [],
    networkAccess: false,
    excludeTmpdirEnvVar: true,
    excludeSlashTmp: true,
  };
  const append = (type: string, payload: Body) =>
    appendFileSync(
      transcript,
      JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + "\n",
    );
  const appendEvent = (type: string, turn: Turn) => append("event_msg", { type, turn_id: turn.id });
  const latest = () => turns.at(-1);
  const thread = (includeTurns: boolean) => ({
    id: threadId,
    cwd: workspace,
    model,
    name: "Quit fixture",
    status: { type: latest()?.status === "inProgress" ? "active" : "idle" },
    turns: includeTurns ? [...turns] : [],
  });

  class OfflineServer extends EventEmitter {
    connected = true;
    closed = false;
    userAgent = "codex/0.167.0";
    queueHeld = false;
    release?: () => void;
    settings: Body = {};

    start(params: Body) {
      const turn: Turn = {
        id: "test-turn-" + (turns.length + 1),
        status: "inProgress",
        items: [
          {
            type: "userMessage",
            id: "message-" + (turns.length + 1),
            clientId: params.clientUserMessageId,
            content: params.input,
          },
        ],
      };
      turns.push(turn);
      nativeRuns.push(String((params.input as Body[])[0]?.text));
      const applied = { ...this.settings };
      for (const key of [
        "model",
        "effort",
        "serviceTier",
        "approvalPolicy",
        "approvalsReviewer",
        "sandboxPolicy",
      ])
        if (Object.hasOwn(params, key)) applied[key] = params[key];
      this.settings = applied;
      const policy = applied.sandboxPolicy as typeof sandbox;
      runSettings.push({
        ...applied,
        // WorkspaceWrite includes cwd even when there are no explicit additional roots.
        sandboxPolicy: {
          ...policy,
          writableRoots: [...new Set([workspace, ...policy.writableRoots])],
        },
      });
      appendEvent("task_started", turn);
      append("turn_context", {
        turn_id: turn.id,
        cwd: workspace,
        model: applied.model,
        effort: applied.effort,
        service_tier: applied.serviceTier,
        approval_policy: applied.approvalPolicy,
        approvals_reviewer: applied.approvalsReviewer,
        sandbox_policy: {
          type: "workspace-write",
          writable_roots: [],
          network_access: false,
          exclude_tmpdir_env_var: true,
          exclude_slash_tmp: true,
        },
      });
      this.emit("notification", {
        method: "turn/started",
        params: { threadId, turn },
      });
      return turn;
    }

    finish(status: "completed" | "interrupted", reply?: string) {
      const turn = latest();
      if (!turn || turn.status !== "inProgress") throw new Error("Offline turn is not running");
      if (reply) {
        const item = { type: "agentMessage", id: `reply-${turn.id}`, text: reply };
        turn.items.push(item);
        this.emit("notification", {
          method: "item/completed",
          params: { threadId, turnId: turn.id, item },
        });
      }
      turn.status = status;
      append("event_msg", {
        type: status === "interrupted" ? "turn_aborted" : "task_complete",
        turn_id: turn.id,
        ...(reply && { last_agent_message: reply }),
      });
      this.emit("notification", {
        method: "turn/completed",
        params: { threadId, turn: { ...turn } },
      });
      if (status === "completed" && !this.queueHeld) {
        const next = queued.shift();
        if (next) this.start(next);
      }
    }

    prompt(id: number, method: string, payload: Body) {
      this.emit("serverRequest", {
        id,
        method,
        params: { threadId, turnId: latest()?.id, ...payload },
      });
    }

    respond(id: unknown, result: unknown) {
      requests.push({ method: "response", params: { id, result } });
    }

    respondError(id: unknown, code: unknown, message: unknown) {
      requests.push({ method: "response-error", params: { id, code, message } });
    }

    async request(
      method: string,
      params: Body,
      dispatch?: () => void,
      timeoutMs?: number,
    ): Promise<unknown> {
      const changed = dispatch && settingsBeforeNativeWrite?.(method, this.settings);
      if (changed)
        this.emit("notification", {
          method: "thread/settings/updated",
          params: { threadId: changed.threadId, threadSettings: changed.settings },
        });
      dispatch?.();
      requests.push({ method, params });
      observeNativeRequest?.(method, params);
      if (
        queueRejection?.method === method &&
        (!queueRejection.after || requests.at(-2)?.method === queueRejection.after)
      )
        throw new CodexAppServerError({ code: 400, message: queueRejection.message });
      switch (method) {
        case "config/read":
          return {
            config: {
              model_provider: configuredProvider === "openai" ? null : configuredProvider,
              openai_base_url: null,
              chatgpt_base_url: "https://chatgpt.com/backend-api/",
              forced_chatgpt_workspace_id: null,
              forced_login_method: null,
            },
          };
        case "model/list":
          return {
            data: !offered
              ? []
              : [
                  {
                    ...listedCodexModel(model),
                    defaultReasoningEffort: effort,
                    serviceTiers: offerTier
                      ? [{ id: "fast", name: "Fast", description: "Fixture service tier" }]
                      : [],
                    supportedReasoningEfforts: offerEffort
                      ? [{ reasoningEffort: effort, description: "Fixture effort" }]
                      : [{ reasoningEffort: "high", description: "Other fixture effort" }],
                  },
                ],
            nextCursor: null,
          };
        case "collaborationMode/list":
          return {
            data: planAvailable
              ? [
                  { mode: "plan", name: "Plan" },
                  { mode: "default", name: "Default" },
                ]
              : [],
          };
        case "thread/goal/get":
          return { goal: null };
        case "account/rateLimits/read":
          throw new Error("offline rate limits");
        case "account/read":
          return accountRead
            ? accountRead(timeoutMs)
            : signedIn
              ? chatgptAccount(account, routing)
              : { account: null, requiresOpenaiAuth: true };
        case "thread/start":
        case "thread/resume": {
          this.release = acquirePortableFileLease(lock);
          owner = this;
          this.queueHeld = method === "thread/resume" && latest()?.status === "interrupted";
          this.settings = {
            model: params.model ?? model,
            effort: (params.config as Body | undefined)?.model_reasoning_effort ?? effort,
            serviceTier: params.serviceTier ?? "fast",
            approvalPolicy: params.approvalPolicy ?? "on-request",
            approvalsReviewer: params.approvalsReviewer ?? "user",
            sandboxPolicy: sandbox,
          };
          return {
            thread: thread(params.excludeTurns !== true),
            initialTurnsPage: { data: turns.slice(-1), nextCursor: null },
            cwd: workspace,
            ...this.settings,
            reasoningEffort: this.settings.effort,
            sandbox,
            ...(plan &&
              method === "thread/resume" && {
                collaborationMode: { mode: "plan", settings: { model, reasoning_effort: effort } },
              }),
          };
        }
        case "thread/read":
          return { thread: thread(params.includeTurns !== false) };
        case "thread/turns/list":
          return {
            data: [...turns].reverse().slice(0, Number(params.limit ?? 1)),
            nextCursor: null,
          };
        case "thread/queue/list":
          return { data: [...queued], nextCursor: incompleteQueue ? "repeated-cursor" : null };
        case "thread/queue/add": {
          const submission = {
            id: "queued-" + (queued.length + 1),
            clientUserMessageId: params.clientUserMessageId,
            input: params.input,
          };
          queued.push(submission);
          // The native API always enqueues, even when a client user message ID repeats.
          if (latest()?.status !== "inProgress" && !this.queueHeld) {
            const next = queued.shift();
            if (next) this.start(next);
          }
          if (lostContinuationAdd && this.queueHeld)
            throw new Error("Lost native reply after enqueue");
          return { queuedSubmission: submission };
        }
        case "thread/queue/reorder": {
          const ids = params.queuedSubmissionIds as string[];
          expect(params.threadId).toBe(threadId);
          expect([...ids].sort()).toEqual(queued.map((entry) => entry.id).sort());
          if (cannotReorder)
            throw new CodexAppServerError({ code: -32601, message: "No queue reorder method" });
          const items = ids.map((id) => queued.find((item) => item.id === id)!);
          queued.splice(0, queued.length, ...items);
          if (signOutOnReorder) {
            signedIn = false;
            writeFileSync(join(codexHome, "auth.json"), "synthetic metadata change");
          }
          return {};
        }
        case "thread/queue/start": {
          expect(params).toEqual({ threadId, queuedSubmissionId: expect.any(String) });
          if (latest()?.status === "inProgress") throw new Error("Thread is busy");
          const index = queued.findIndex((item) => item.id === params.queuedSubmissionId);
          if (index === -1) throw new Error("Queued submission not found");
          const [item] = queued.splice(index, 1);
          this.queueHeld = false;
          const turn = { ...this.start(item!) };
          if (finishContinuationImmediately) {
            // The RPC reports its starting snapshot, with completion already being delivered.
            queueMicrotask(() => {
              this.finish("completed", "Continuation reply");
              this.finish("completed", "Queued task reply");
            });
          }
          return { turn };
        }
        case "thread/queue/delete": {
          expect(params).toEqual({ threadId, queuedSubmissionId: expect.any(String) });
          const index = queued.findIndex((item) => item.id === params.queuedSubmissionId);
          if (index === -1) return { deleted: false };
          queued.splice(index, 1);
          return { deleted: true };
        }
        case "turn/start":
          if (params.collaborationMode)
            this.emit("notification", {
              method: "thread/settings/updated",
              params: {
                threadId,
                threadSettings: {
                  ...this.settings,
                  reasoningEffort: this.settings.effort,
                  collaborationMode: params.collaborationMode,
                },
              },
            });
          this.queueHeld = false;
          starts.push(params);
          return { turn: this.start(params) };
        case "turn/interrupt":
          expect(params).toEqual({ threadId, turnId: latest()?.id });
          this.queueHeld = true;
          this.finish("interrupted");
          return {};
        case "thread/unsubscribe":
          return {};
        default:
          throw new Error("Unexpected offline Codex method " + method);
      }
    }

    async close() {
      this.connected = false;
      this.closed = true;
      this.release?.();
      this.emit("close");
    }
  }

  const follower = vi.spyOn(CodexFollowerBridge, "connect").mockRejectedValue(new Error("offline"));
  vi.spyOn(CodexDesktopApp.prototype, "running").mockResolvedValue(false);
  vi.spyOn(CodexDesktopApp.prototype, "openThread").mockResolvedValue(false);
  vi.spyOn(CodexRuntimePreflight.prototype, "check").mockResolvedValue({
    executable,
    reason: null,
  });
  vi.spyOn(CodexRuntimePreflight.prototype, "preferred").mockReturnValue(executable);
  vi.spyOn(CodexAppServerSession, "start").mockImplementation(
    async (file, _cwd, _home, _env, _notify, onStarted) => {
      expect(file).toBe(executable);
      const emulator = new OfflineServer();
      if (!useAppServerPipe) {
        const server = emulator as unknown as CodexAppServerSession;
        onStarted?.(server);
        return server;
      }
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
      });
      const server = Reflect.construct(CodexAppServerSession, [child]) as CodexAppServerSession;
      server.userAgent = emulator.userAgent;
      const nativeOutput = (message: Body) => child.stdout.write(JSON.stringify(message) + "\n");
      emulator.on("notification", nativeOutput).on("serverRequest", nativeOutput);
      child.stdin.on("data", async (chunk: Buffer) => {
        const { id, method, params, result } = JSON.parse(chunk.toString("utf8")) as {
          id: number;
          method?: string;
          params: Body;
          result?: unknown;
        };
        if (!method) {
          pipeDecisions.push({ id, result });
          pipeDecisionReceived?.();
          nativeOutput({ method: "serverRequest/resolved", params: { threadId, requestId: id } });
          return;
        }
        if (method === "turn/start") {
          pipeStarts.push(params);
          const error = turnStartRefusal?.();
          if (error) {
            nativeOutput({ id, error });
            return;
          }
        }
        try {
          const result = await emulator.request(method, params);
          child.stdout.write(JSON.stringify({ id, result }) + "\n");
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          child.stdout.write(JSON.stringify({ id, error: { code: -32601, message } }) + "\n");
        }
      });
      child.stdin.once("end", async () => {
        await emulator.close();
        child.exitCode = 0;
        child.emit("close", 0);
      });
      onStarted?.(server);
      return server;
    },
  );
  vi.spyOn(McpHub.prototype, "start").mockResolvedValue();
  vi.spyOn(RemoteAgent.prototype, "start").mockResolvedValue();
  vi.spyOn(HistorySearch.prototype, "refresh").mockImplementation(() => {});
  vi.spyOn(HistorySearch.prototype, "clear").mockResolvedValue();
  const boot = async () => {
    const readDelivery = affiliationOwner ? openReadDeliveryService(data) : undefined;
    let ownerClosed = false;
    const closeOwner = () => {
      if (ownerClosed) return;
      ownerClosed = true;
      readDelivery?.close();
    };
    const backend = new TypeScriptBackend(
      {
        HOME: home,
        USERPROFILE: home,
        PATH: bin,
        CODEX_HOME: codexHome,
        CLAUDE_CONFIG_DIR: join(home, ".claude"),
        DSH_HOME: join(home, ".dsh"),
        DEVIN_SESSIONS_DIR: join(home, "devin"),
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_DATA_HOME: join(home, ".local", "share"),
        AGENTKIB_HOME: join(home, ".agentkib"),
        AGENTKIB_DSH_PLUGIN_DIR: "",
      },
      notify,
    );
    let closed = false;
    const close = async () => {
      try {
        if (!closed) await backend.closeAsync();
      } finally {
        closed = true;
        closeOwner();
      }
    };
    cleanups.push(close);
    const rpc = async <T = Body>(method: string, params: Body = {}) => {
      const response = await backend.handleAsync({
        jsonrpc: "2.0",
        id: randomUUID(),
        method,
        params,
      });
      expect(response.error).toBeUndefined();
      return response.result as T;
    };
    await rpc("backend.initialize", { dataDir: data });
    const session = (request: Body, target?: string) =>
      rpc(RUNTIME_METHODS.sessionRequest, { host: { request, ...(target && { target }) } });
    const control = async (sessionId: string, operation: string, fields: Body = {}) => {
      const live = await session({ operation: "live", sessionId, experimentalEnabled: true });
      return session({
        operation,
        sessionId,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        ...fields,
      });
    };
    return {
      backend,
      close,
      rpc,
      session,
      control,
      preview: () => rpc<QuitWorkPreview>(RUNTIME_METHODS.quitWorkPrepare),
      quit: async (ticket: string, resume = true) => {
        await rpc(RUNTIME_METHODS.shutdown, { quitWork: { ticket, resume } });
        closed = true;
        closeOwner();
      },
      update: async () => {
        await rpc(RUNTIME_METHODS.shutdown, { reason: "application-update" });
        closed = true;
        closeOwner();
      },
    };
  };

  const providerCalls = vi.spyOn(WebReadRequests.prototype, "codexSessionProvider");
  const before = await boot();
  const workerExecutionRoot = workspace + "-execution";
  const link = (target: string, entry: string) => symlinkSync(target, entry, "junction");
  if (workerWorkspaceAlias) {
    renameSync(workspace, workerExecutionRoot);
    link(workerExecutionRoot, workspace);
  }
  const created = await before.session({
    operation: "provider-create",
    agent: "codex",
    workspaceId: "workspace",
    requestId: randomUUID(),
    deviceId,
    model,
    effort,
    policyId: "workspace-write-on-request",
  });
  expect(created.accepted, JSON.stringify(created)).toBe(true);
  expect(created.sessionId).toEqual(expect.any(String));
  const sessionId = String(created.sessionId);
  if (plan)
    expect(await before.control(sessionId, "settings", { mode: "plan" })).toMatchObject({
      accepted: true,
    });
  expect(await before.control(sessionId, "send", { text: "Original task" })).toMatchObject({
    accepted: true,
  });
  const firstTurn = latest()!.id;
  expect(
    await before.session({ operation: "live", sessionId, experimentalEnabled: true }),
  ).toMatchObject({ status: "running", turnId: firstTurn, executionMode: "codex-managed" });

  const provider = providerCalls.mock.results.at(-1)!.value as CodexSessionProvider;
  providerCalls.mockRestore();

  const interruptWithinHost = async () => {
    const [item] = (await before.preview()).work;
    expect(item).toMatchObject({ resumable: true });
    const evidence = await provider.interruptForQuit(sessionId, firstTurn);
    expect(evidence).toMatchObject({ history: expect.any(String) });
    return {
      id: item!.id,
      evidence: evidence!,
      resume: (note?: (reason: string) => void) =>
        provider.resumeAfterQuit(
          sessionId,
          evidence!,
          item!.id,
          "The previous turn was interrupted by an AgentKib upgrade. Please continue. If it was waiting for approval or an answer, ask again and wait for the user. Do not assume a decision.",
          true,
          note,
        ),
    };
  };

  return {
    boot,
    interruptWithinHost,
    changeModelBackend: () => {
      configuredProvider = "different-backend";
    },
    removeModelFromCatalog: () => {
      offered = false;
    },
    narrowModelCatalog: (field: "effort" | "tier") => {
      if (field === "effort") offerEffort = false;
      else offerTier = false;
    },
    setPlanAvailability: (available: boolean) => {
      planAvailable = available;
    },
    notifyAccountUpdate: () =>
      owner!.emit("notification", { method: "account/updated", params: { reason: "unknown" } }),
    notifyNativeTurn: (turn: string, thread: string) =>
      owner!.emit("notification", {
        method: "turn/started",
        params: { threadId: thread, turn: { id: turn, status: "inProgress", items: [] } },
      }),
    notifyNativeModel: (target: string, thread: string) =>
      owner!.emit("notification", {
        method: "thread/settings/updated",
        params: { threadId: thread, threadSettings: { ...owner!.settings, model: target } },
      }),
    setAccountRead: (read: typeof accountRead) => {
      accountRead = read;
    },
    rejectQueueMethod: (method: string, message: string, after?: string) => {
      queueRejection = { method, message, after };
    },
    replaceAccountFile: () => writeFileSync(join(codexHome, "auth.json"), "synthetic credentials"),
    breakCredentialStat: () => symlinkSync("auth.json", join(codexHome, "auth.json"), "file"),
    signOut: () => {
      signedIn = false;
    },
    before,
    data,
    home,
    lock,
    workspace,
    workerExecutionRoot,
    sessionId,
    firstTurn,
    follower,
    queued,
    // Seed app-server's FIFO as it would have been before AgentKib owned the queue.
    // Go through the native RPC so the fixture retains IDs and payloads for restart checks.
    enqueueNativeBeforeUpgrade: async (text: string) => {
      expect(latest()?.status).toBe("inProgress");
      const clientUserMessageId = randomUUID();
      const input = [{ type: "text", text }];
      const reply = await owner!.request("thread/queue/add", {
        threadId,
        clientUserMessageId,
        input,
      });
      expect(reply).toMatchObject({
        queuedSubmission: {
          id: expect.any(String),
          clientUserMessageId,
          input,
        },
      });
    },
    starts,
    pipeStarts,
    pipeDecisions,
    onPipeDecision: (observe: () => void) => {
      pipeDecisionReceived = observe;
    },
    requests,
    nativeRuns,
    runSettings,
    appendLongTurnOutput: () => {
      const line = JSON.stringify({
        type: "response_item",
        payload: { type: "function_call_output", output: "x".repeat(4096) },
      });
      appendFileSync(transcript, (line + "\n").repeat(2304));
    },
    assignLead: async (workspaceId = "workspace") => {
      const leadNativeId = "aaaaaaaa-bbbb-4ccc-8ddd-ffffffffffff";
      const leadWorkspace = workspaceId === "workspace" ? workspace : join(root, workspaceId);
      if (workspaceId !== "workspace") {
        mkdirSync(leadWorkspace);
        const store = new BackendStore(join(data, "agentkib.db"));
        try {
          store.sql.run(
            "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
            workspaceId,
            leadWorkspace,
            "Offline Lead workspace",
            "healthy",
            "2026-11-20T00:00:00Z",
          );
        } finally {
          store.close();
        }
        const leadTranscript = join(codexHome, "sessions", "rollout-" + leadNativeId + ".jsonl");
        writeFileSync(
          leadTranscript,
          JSON.stringify({
            type: "session_meta",
            payload: { id: leadNativeId, cwd: leadWorkspace, source: "cli" },
          }) + "\n",
        );
        const index = new DatabaseSync(join(codexHome, "state_5.sqlite"));
        try {
          index
            .prepare("INSERT INTO threads VALUES(?,?,?,?,?,?)")
            .run(leadNativeId, leadTranscript, leadWorkspace, "Offline Project Agent", "cli", 0);
        } finally {
          index.close();
        }
      }
      const lead = "offline-quit-lead";
      const leadDevice = "agentkib-local-owner";
      const report = vi.spyOn(MessageLeadReports.prototype, "send").mockResolvedValue(false);
      saveManagedRecord(data, {
        id: lead,
        native_id: leadNativeId,
        workspace_id: workspaceId,
        workspace: leadWorkspace,
        cwd: leadWorkspace,
        home: codexHome,
        title: "Offline Project Agent",
        created_at: "2026-11-20T00:00:00Z",
        policy_id: "workspace-write-on-request",
        adopted: false,
        released: false,
        archived: false,
      });
      expect(
        await before.session(
          {
            operation: "lead-assign-workers",
            sessionId: lead,
            deviceId: leadDevice,
            workers: [sessionId],
            experimentalEnabled: true,
          },
          "claude-code",
        ),
      ).toMatchObject({ lead: { sessionId: lead }, capable: true });
      return { lead, leadDevice, report, workspaceId, workspace: leadWorkspace };
    },
    finish: () => owner!.finish("completed"),
    approveRequest: (id: number) =>
      owner!.prompt(id, "item/commandExecution/requestApproval", {
        cwd: workspace,
        itemId: "offline-command",
        command: "printf offline",
        availableDecisions: ["accept", "decline"],
      }),
    questionRequest: (id: number) =>
      owner!.prompt(id, "item/tool/requestUserInput", {
        questions: [
          {
            id: "destination",
            header: "Destination",
            question: "Choose where to write",
            options: [{ label: "Here", description: "Use the offline workspace" }],
          },
        ],
      }),
    takeOver: () => {
      const release = acquirePortableFileLease(lock);
      cleanups.push(release);
    },
    laterTurn: () => {
      const external: Turn = { id: "later-external-turn", status: "completed", items: [] };
      turns.push(external);
      appendEvent("task_started", external);
      appendEvent("task_complete", external);
    },
  };
}

async function codexWorkerTerminalLead(
  f: Awaited<ReturnType<typeof fixture>>,
  scope?: { approvals: string[]; answers: boolean },
) {
  const nativeId = randomUUID();
  const project = join(f.home, ".claude", "projects", f.workspace.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(project, { recursive: true });
  const user = randomUUID();
  const rows = [
    { type: "user", uuid: user, parentUuid: null, message: { role: "user", content: "Setup" } },
    {
      type: "assistant",
      uuid: randomUUID(),
      parentUuid: user,
      message: {
        role: "assistant",
        model: "fixture-model",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "Ready" }],
      },
    },
  ];
  writeFileSync(
    join(project, nativeId + ".jsonl"),
    rows
      .map((row) =>
        JSON.stringify({
          sessionId: nativeId,
          cwd: f.workspace,
          timestamp: new Date().toISOString(),
          ...row,
        }),
      )
      .join("\n") + "\n",
  );
  writeFileSync(join(f.data, "preferences.json"), JSON.stringify({ session_index_enabled: true }));
  let runtime = f.before;
  const indexed = await runtime.rpc<Array<{ id: string }>>("workspace.refreshSessions", {
    workspaceId: "workspace",
    force: true,
  });
  const store = new BackendStore(join(f.data, "agentkib.db"));
  const leadId = store.sessions.id("claude-code", nativeId);
  store.close();
  expect(indexed).toContainEqual(expect.objectContaining({ id: leadId }));
  const terminal = await connectRuntimeClaudeTerminal(
    (method, params) => runtime.rpc(method, params),
    f.workspace,
    leadId,
    nativeId,
  );
  const openTools = () =>
    terminal.post("/v1/commands", { afterCommandId: null, waitMs: 0, leadTools: true });
  await openTools();
  if (scope) await terminal.local("lead-designate", { scope });
  expect(await terminal.local("lead-assign-workers", { workers: [f.sessionId] })).toMatchObject({
    lead: { sessionId: leadId, paused: false },
  });
  const send = async (text: string) => {
    const result = await terminal.postRaw("/v1/lead-call", {
      name: "worker_send",
      input: { worker: "worker-1", text, title: "Terminal task" },
    });
    expect(result.status).toBe(200);
    return JSON.parse(result.body.text) as {
      accepted: boolean;
      reason?: string;
      requestId: string;
      controlOutcome: string;
      status?: string;
    };
  };
  return {
    get runtime() {
      return runtime;
    },
    leadId,
    terminal,
    send,
    restart: async () => {
      await runtime.close();
      runtime = await f.boot();
      await terminal.reconnect();
      await openTools();
    },
  };
}

function nativeWrites(requests: { method: string }[]) {
  return requests.filter(({ method }) =>
    /^(thread\/(start|resume|fork|queue\/(add|reorder|start|delete))|turn\/start)$/.test(method),
  );
}

function openForModelConfirmation(
  f: Awaited<ReturnType<typeof fixture>>,
  id: string = expect.any(String),
  reason = "model-unverified",
) {
  return [
    expect.objectContaining({
      id,
      agent: "codex",
      sessionId: f.sessionId,
      status: "interrupted",
      openSession: true,
      resumable: false,
      reason,
    }),
  ];
}

function waitingForOriginalReceipt(id: string) {
  return [
    expect.objectContaining({
      id,
      status: "unknown",
      resumable: false,
      reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
    }),
  ];
}

async function recoverQuitReport(f: Awaited<ReturnType<typeof fixture>>) {
  await f.before.quit((await f.before.preview()).ticket);
  const journalPath = join(f.data, "quit-work.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
    version: number;
    entries: Array<{ phase: string; reported: boolean }>;
  };
  expect(journal.entries).toMatchObject([{ phase: "manual", reported: false }]);
  // The previous backend recorded the result and shut down before reporting it.
  journal.entries[0]!.phase = "skipped";
  writeFileSync(journalPath, JSON.stringify(journal));

  const after = await f.boot();
  after.backend.activateQuitWork();
  await after.rpc(RUNTIME_METHODS.quitWorkList);
  return after;
}

describe("Codex quit continuation through the backend runtime", () => {
  describe.skipIf(process.platform !== "darwin")(
    "terminal Lead dispatch against a Codex Worker",
    () => {
      it.each([
        "stable",
        "new connection",
        "new owner",
        "before selection",
        "reselected before dispatch",
        "disconnected after dispatch",
        "missing follower source",
        "person after pause",
      ] as const)(
        "keeps the first Codex follower selection for Worker stop (%s)",
        async (timing) => {
          const f = await fixture({ affiliationOwner: true });
          const host = await codexWorkerTerminalLead(f);
          f.finish();
          await host.restart();
          f.takeOver();
          f.follower.mockRestore();
          vi.mocked(CodexDesktopApp.prototype.running).mockResolvedValue(true);

          const turnId = "followed-turn";
          const interrupt = "thread-follower-interrupt-turn";
          const first = new FixtureSocket();
          let socket = first;
          const peers = [first];
          const frames = (peer: FixtureSocket) =>
            peer.sent.filter(({ method }) => method === interrupt);
          const current = () =>
            host.runtime.session({
              operation: "live",
              sessionId: f.sessionId,
              experimentalEnabled: true,
            });
          const ownerOf = (peer: FixtureSocket) =>
            peer !== first && timing === "new owner" ? "replacement-owner" : "owner";
          vi.spyOn(CodexFollowerConnection, "connectInstalled").mockImplementation(async () => {
            const peer = socket;
            const owner = ownerOf(peer);
            peer.onFrame = (frame) => {
              if (frame.type === "request") {
                peer.push({
                  type: "response",
                  requestId: frame.requestId,
                  resultType: "success",
                  handledByClientId: owner,
                  method: frame.method,
                  result: frame.method === interrupt ? { ok: true, interruptedTurnId: turnId } : {},
                });
              } else if (
                frame.method === "thread-stream-following-changed" &&
                (frame.params as Body).following === true
              ) {
                peer.push({
                  type: "broadcast",
                  method: "thread-stream-state-changed",
                  sourceClientId: owner,
                  version: 11,
                  params: {
                    conversationId: threadId,
                    hostId: "local",
                    change: {
                      type: "snapshot",
                      revision: 4,
                      conversationState: {
                        id: threadId,
                        hostId: "local",
                        threadRuntimeStatus: { type: "active" },
                        turns: [{ turnId, status: "inProgress", items: [] }],
                        requests: [],
                      },
                    },
                  },
                });
              }
            };
            return Reflect.construct(CodexFollowerConnection, [
              peer,
              "26.930.51102",
              join(f.workspace, "codex-follower.sock"),
            ]) as CodexFollowerConnection;
          });

          const liveState = {
            executionMode: "codex-follower",
            sessionId: f.sessionId,
            revision: 4,
            turnId,
            stopEnabled: true,
            connectionGeneration: expect.any(String),
          };
          const initial = await current();
          expect(initial).toMatchObject(liveState);
          const replace = async () => {
            socket.destroy();
            socket = new FixtureSocket();
            peers.push(socket);
            const next = await current();
            expect(next).toMatchObject(liveState);
            expect(next.connectionGeneration).not.toBe(initial.connectionGeneration);
            return next.connectionGeneration;
          };
          const swappedAfterSelection = timing === "new connection" || timing === "new owner";
          const expectedGeneration =
            timing === "before selection" ? await replace() : initial.connectionGeneration;
          let picked = false;
          const original = CodexSessionProvider.prototype.workerLive;
          vi.spyOn(CodexSessionProvider.prototype, "workerLive").mockImplementation(async function (
            this: CodexSessionProvider,
            ...args
          ) {
            const selected = await original.apply(this, args);
            if (!picked && args[0] === f.sessionId && args[1] === true) {
              picked = true;
              expect(selected).toMatchObject({
                ...liveState,
                connectionGeneration: expectedGeneration,
              });
              if (swappedAfterSelection) await replace();
            }
            return selected;
          });
          const reselected = timing === "reselected before dispatch";
          const disconnected = timing === "disconnected after dispatch";
          const missingSource = timing === "missing follower source";
          let changedDuringControl = false;
          if (reselected || missingSource) {
            const mutate = CodexFollowerBridge.prototype.mutate;
            vi.spyOn(CodexFollowerBridge.prototype, "mutate").mockImplementation(async function (
              this: CodexFollowerBridge,
              ...args
            ) {
              if (!changedDuringControl && args[0] === interrupt) {
                changedDuringControl = true;
                if (missingSource) args[4] = undefined;
                else {
                  const previous = this.selectedState;
                  expect(previous?.settingsWriteScope).toBe(expectedGeneration);
                  await this.select(threadId);
                  expect(this.selectedState?.settingsWriteScope).not.toBe(expectedGeneration);
                  expect(this.selectedState?.revision).toBe(4);
                  expect(this.selectedState?.activeTurn()).toBe(turnId);
                }
              }
              return mutate.apply(this, args);
            });
          }
          const commits: string[] = [];
          if (reselected || disconnected) {
            const marks = new WeakMap<StatementSync, DatabaseSync>();
            const staged = new WeakMap<DatabaseSync, string>();
            const prepare = DatabaseSync.prototype.prepare;
            vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(
              function (this: DatabaseSync, sql) {
                const statement = prepare.call(this, sql);
                if (
                  sql.startsWith(
                    "UPDATE managed_commands SET phase='dispatched',ledger_row_state='dispatched'",
                  )
                )
                  marks.set(statement, this);
                return statement;
              },
            );
            const run = StatementSync.prototype.run;
            vi.spyOn(StatementSync.prototype, "run").mockImplementation(function (
              this: StatementSync,
              ...args
            ) {
              const result = run.apply(this, args);
              const database = marks.get(this);
              if (database && typeof args[0] === "string" && Number(result.changes) === 1)
                staged.set(database, args[0]);
              return result;
            });
            const exec = DatabaseSync.prototype.exec;
            vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(
              function (this: DatabaseSync, sql) {
                exec.call(this, sql);
                const requestId = staged.get(this);
                if (sql !== "COMMIT" || !requestId) return;
                staged.delete(this);
                commits.push(requestId);
                if (disconnected && !changedDuringControl) {
                  changedDuringControl = true;
                  socket.destroy();
                }
              },
            );
          }
          const stop = async () => {
            const { text } = await host.terminal.post("/v1/lead-call", {
              name: "worker_stop",
              input: { worker: "worker-1" },
            });
            return JSON.parse(String(text)) as {
              accepted: boolean;
              requestId: string;
              reason?: string;
              controlOutcome: string;
            };
          };
          const receipt = (requestId: string) =>
            readControlReceipt(f.data, { deviceId: "agentkib-local-owner", requestId });
          const assertFrame = () => {
            expect(peers.flatMap(frames)).toHaveLength(1);
            expect(frames(socket)).toMatchObject([
              {
                targetClientId: ownerOf(socket),
                params: { conversationId: threadId, mode: "user-stop", expectedTurnId: turnId },
              },
            ]);
          };
          if (timing === "person after pause") {
            await host.terminal.local("lead-pause");
            expect((await host.terminal.local("lead-status")).lead).toMatchObject({ paused: true });
            await host.terminal.local("lead-worker-stop", { worker: f.sessionId });
            expect(picked).toBe(true);
            assertFrame();
            return;
          }
          const result = await stop();
          expect(picked).toBe(true);
          expect(result.requestId).toEqual(expect.any(String));
          if (swappedAfterSelection || reselected || disconnected || missingSource) {
            expect.soft(peers.map((peer) => frames(peer).length)).toEqual(peers.map(() => 0));
            if (missingSource) expect(changedDuringControl).toBe(true);
            if (reselected || disconnected) {
              expect(changedDuringControl).toBe(true);
              expect.soft(commits).toEqual(disconnected ? [result.requestId] : []);
            }
            expect.soft(result).toMatchObject({
              accepted: false,
              reason: missingSource ? "lead-unavailable" : "stale-or-disabled-control",
              controlOutcome: "not-dispatched",
            });
            expect
              .soft(receipt(result.requestId))
              .toMatchObject({ sessionId: f.sessionId, status: "not-dispatched" });
            if (peers.some((peer) => frames(peer).length)) return;
            if (disconnected) await replace();
            const next = await stop();
            expect(next.requestId).not.toBe(result.requestId);
            expect(next).toMatchObject({ accepted: true, controlOutcome: "accepted" });
            expect(receipt(next.requestId)).toMatchObject({
              sessionId: f.sessionId,
              status: "accepted",
            });
          } else {
            expect(result).toMatchObject({ accepted: true, controlOutcome: "accepted" });
            expect(receipt(result.requestId)).toMatchObject({
              sessionId: f.sessionId,
              status: "accepted",
            });
          }
          assertFrame();
        },
      );

      it.each([
        ["command", "stable", true],
        ["command", "before selection", true],
        ["command", "new connection", false],
        ["command", "new owner", false],
        ["command", "new revision", false],
        ["command", "changed content", false],
        ["command", "after ledger dispatch", false],
        ["command", "after handoff", true],
        ["file-change", "stable", true],
        ["file-change", "new connection", false],
        ["file-change", "changed content", false],
      ] as const)(
        "keeps the original Codex follower %s approval across audit: %s",
        async (kind, timing, shouldDeliver) => {
          const f = await fixture({ affiliationOwner: true });
          const host = await codexWorkerTerminalLead(f, { approvals: [kind], answers: false });
          f.finish();
          await host.restart();
          f.takeOver();
          f.follower.mockRestore();
          vi.mocked(CodexDesktopApp.prototype.running).mockResolvedValue(true);

          const nativeRequestId = 1_337;
          const turnId = "followed-turn";
          const file = kind === "file-change";
          const card = file
            ? "item/fileChange/requestApproval"
            : "item/commandExecution/requestApproval";
          const decisionFrame = file
            ? "thread-follower-file-approval-decision"
            : "thread-follower-command-approval-decision";
          const first = new FixtureSocket();
          let socket = first;
          const peers = [first];
          const received = (peer: FixtureSocket) =>
            peer.sent.filter(({ method }) => method === decisionFrame);
          const details = (content: string) =>
            file
              ? {
                  changes: [
                    {
                      path: join(f.workspace, "fixture.txt"),
                      kind: { type: "update" },
                      diff: content,
                    },
                  ],
                }
              : { cwd: f.workspace, command: `printf ${content}` };
          const readLive = () =>
            host.runtime.session({
              operation: "live",
              sessionId: f.sessionId,
              experimentalEnabled: true,
            });

          vi.spyOn(CodexFollowerConnection, "connectInstalled").mockImplementation(async () => {
            const peer = socket;
            const replacement = peer !== first;
            const owner = replacement && timing === "new owner" ? "replacement-owner" : "owner";
            const changed = replacement && timing === "changed content";
            const revision = replacement && timing === "new revision" ? 5 : 4;
            peer.onFrame = (frame) => {
              if (frame.type === "request") {
                peer.push({
                  type: "response",
                  requestId: frame.requestId,
                  resultType: "success",
                  handledByClientId: owner,
                  method: frame.method,
                  result: {},
                });
              } else if (
                frame.method === "thread-stream-following-changed" &&
                (frame.params as Body).following === true
              ) {
                const content = changed ? "updated" : "original";
                peer.push({
                  type: "broadcast",
                  method: "thread-stream-state-changed",
                  sourceClientId: owner,
                  version: 11,
                  params: {
                    conversationId: threadId,
                    hostId: "local",
                    change: {
                      type: "snapshot",
                      revision,
                      conversationState: {
                        id: threadId,
                        hostId: "local",
                        threadRuntimeStatus: { type: "active" },
                        turns: [{ turnId, status: "inProgress", items: [] }],
                        requests: [
                          {
                            id: nativeRequestId,
                            method: card,
                            params: {
                              threadId,
                              turnId,
                              ...details(content),
                              availableDecisions: ["accept", "decline"],
                            },
                          },
                        ],
                      },
                    },
                  },
                });
              }
            };
            return Reflect.construct(CodexFollowerConnection, [
              peer,
              "26.930.51102",
              join(f.workspace, "codex-follower.sock"),
            ]) as CodexFollowerConnection;
          });

          const initial = await readLive();
          expect(initial).toMatchObject({
            executionMode: "codex-follower",
            connectionGeneration: expect.any(String),
            approvals: [{ requestId: nativeRequestId, supported: true, ...details("original") }],
          });
          const replace = async () => {
            socket.destroy();
            socket = new FixtureSocket();
            peers.push(socket);
            const live = await readLive();
            expect(live).toMatchObject({
              executionMode: "codex-follower",
              revision: timing === "new revision" ? 5 : 4,
              approvals: [
                {
                  requestId: nativeRequestId,
                  turnId,
                  supported: true,
                  ...details(timing === "changed content" ? "updated" : "original"),
                },
              ],
            });
            expect(live.connectionGeneration).not.toBe(initial.connectionGeneration);
          };
          if (timing === "before selection") await replace();

          let auditRequestId: string | undefined;
          const begin = SessionApprovalAuditStore.prototype.begin;
          vi.spyOn(SessionApprovalAuditStore.prototype, "begin").mockImplementation(
            async function (this: SessionApprovalAuditStore, value) {
              const record = await begin.call(this, value);
              if (value.source.kind === "project-agent" && value.sessionId === f.sessionId) {
                auditRequestId = value.requestId;
                if (
                  ["new connection", "new owner", "new revision", "changed content"].includes(
                    timing,
                  )
                )
                  await replace();
              }
              return record;
            },
          );

          let observedDispatch = false;
          if (timing === "after ledger dispatch") {
            const exec = DatabaseSync.prototype.exec;
            vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(
              function (this: DatabaseSync, sql) {
                exec.call(this, sql);
                const requestId = auditRequestId;
                if (sql !== "COMMIT" || !requestId || socket.destroyed) return;
                const dispatch = withManagedLedgerReader(f.data, (database) =>
                  database
                    .prepare("SELECT phase FROM managed_commands WHERE request_id=?")
                    .get(requestId),
                );
                if (dispatch?.phase === "dispatched") {
                  observedDispatch = true;
                  socket.destroy();
                }
              },
            );
          }

          const { text } = await host.terminal.post("/v1/lead-call", {
            name: "worker_approve",
            input: { worker: "worker-1", approval: String(nativeRequestId), decision: "accept" },
          });
          const result = JSON.parse(String(text));
          expect(auditRequestId).toBe(result.requestId);
          if (timing === "after ledger dispatch") expect(observedDispatch).toBe(true);
          const approved = peers.flatMap(received);
          if (timing === "before selection") expect(received(first)).toHaveLength(0);
          expect(approved).toEqual(
            shouldDeliver
              ? [
                  expect.objectContaining({
                    targetClientId: "owner",
                    params: {
                      conversationId: threadId,
                      requestId: nativeRequestId,
                      decision: "accept",
                    },
                  }),
                ]
              : [],
          );
          expect(result).toMatchObject(
            shouldDeliver
              ? { accepted: true, controlOutcome: "accepted" }
              : {
                  accepted: false,
                  controlOutcome: "not-dispatched",
                  reason: "stale-or-disabled-control",
                },
          );
          if (timing === "after handoff") {
            await replace();
            expect(received(socket)).toHaveLength(0);
          }
          expect(
            readControlReceipt(f.data, {
              deviceId: "agentkib-local-owner",
              requestId: result.requestId,
            }),
          ).toMatchObject({
            sessionId: f.sessionId,
            status: shouldDeliver ? "accepted" : "not-dispatched",
          });
        },
      );

      it.each([
        ["app-server", "send", 35_000],
        ["app-server", "send", 35_001],
        ["follower", "send", 35_000],
        ["follower", "send", 35_001],
        ["app-server", "approve", 35_000],
        ["app-server", "approve", 35_001],
        ["app-server", "answer", 35_000],
        ["app-server", "answer", 35_001],
        ["follower", "approve", 35_000],
        ["follower", "approve", 35_001],
        ["app-server", "approve", "expires after handoff"],
        ["app-server", "answer", "expires after handoff"],
        ["follower", "approve", "expires after handoff"],
        ["follower", "stop", 35_000],
        ["follower", "stop", 35_001],
        ["follower", "stop", "expires after handoff"],
      ] as const)(
        "rechecks terminal authority at the Codex %s %s wire after dispatch commits at age %s",
        async (route, operation, age) => {
          const follower = route === "follower";
          const f = await fixture({ affiliationOwner: true, useAppServerPipe: !follower });
          const send = operation === "send";
          const stop = operation === "stop";
          const host = await codexWorkerTerminalLead(
            f,
            send || stop
              ? undefined
              : {
                  approvals: ["command"],
                  answers: true,
                },
          );
          const approval = operation === "approve";
          const nativeRequestId = 1_337;
          const turnId = "followed-turn";
          let afterFollowerWrite: (() => void) | undefined;
          if (send || follower) f.finish();
          else if (approval) f.approveRequest(nativeRequestId);
          else f.questionRequest(nativeRequestId);
          const socket = follower ? new FixtureSocket() : undefined;
          if (socket) {
            await host.restart();
            f.takeOver();
            f.follower.mockRestore();
            vi.mocked(CodexDesktopApp.prototype.running).mockResolvedValue(true);
            const endpoint = join(f.workspace, "codex-follower.sock");
            const connection = Reflect.construct(CodexFollowerConnection, [
              socket,
              "26.930.51102",
              endpoint,
            ]) as CodexFollowerConnection;
            socket.onFrame = (frame) => {
              if (frame.type === "request") {
                if (
                  frame.method === "thread-follower-command-approval-decision" ||
                  frame.method === "thread-follower-interrupt-turn"
                )
                  afterFollowerWrite?.();
                socket.push({
                  type: "response",
                  requestId: frame.requestId,
                  resultType: "success",
                  handledByClientId: "owner",
                  method: frame.method,
                  result: stop ? { ok: true, interruptedTurnId: turnId } : {},
                });
              } else if (
                frame.method === "thread-stream-following-changed" &&
                (frame.params as Body).following === true
              ) {
                socket.push({
                  type: "broadcast",
                  method: "thread-stream-state-changed",
                  sourceClientId: "owner",
                  version: 11,
                  params: {
                    conversationId: threadId,
                    hostId: "local",
                    change: {
                      type: "snapshot",
                      revision: 4,
                      conversationState: {
                        id: threadId,
                        hostId: "local",
                        threadRuntimeStatus: { type: send ? "idle" : "active" },
                        turns: send ? [] : [{ turnId, status: "inProgress", items: [] }],
                        requests:
                          send || stop
                            ? []
                            : [
                                {
                                  id: nativeRequestId,
                                  method: "item/commandExecution/requestApproval",
                                  params: {
                                    threadId,
                                    turnId,
                                    cwd: f.workspace,
                                    command: "printf fixture",
                                    availableDecisions: ["accept", "decline"],
                                  },
                                },
                              ],
                      },
                    },
                  },
                });
              }
            };
            vi.spyOn(CodexFollowerConnection, "connectInstalled").mockResolvedValue(connection);
          }
          await expect(
            host.runtime.session({
              operation: "live",
              sessionId: f.sessionId,
              experimentalEnabled: true,
            }),
          ).resolves.toMatchObject({
            ...(send
              ? { status: "idle" }
              : stop
                ? { status: "running", turnId, stopEnabled: true }
                : {
                    [approval ? "approvals" : "questions"]: [
                      expect.objectContaining({ requestId: nativeRequestId, supported: true }),
                    ],
                  }),
            executionMode: follower ? "codex-follower" : "codex-managed",
          });

          const time = Date.now();
          const clock = vi.spyOn(Date, "now").mockReturnValue(time);
          if (age === "expires after handoff") {
            const expire = () => {
              clock.mockReturnValue(time + 35_001);
            };
            afterFollowerWrite = expire;
            f.onPipeDecision(expire);
          }
          try {
            await host.terminal.post("/v1/commands", {
              afterCommandId: null,
              waitMs: 0,
              leadTools: true,
            });
            const dispatchSql =
              "UPDATE managed_commands SET phase='dispatched',ledger_row_state='dispatched' " +
              "WHERE request_id=? AND phase='prepared'";
            const staged = new WeakMap<DatabaseSync, string>();
            let currentDispatch: DatabaseSync | undefined;
            const committed: string[] = [];
            const prepare = DatabaseSync.prototype.prepare;
            vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(
              function (this: DatabaseSync, sql) {
                if (sql === dispatchSql) currentDispatch = this;
                return prepare.call(this, sql);
              },
            );
            const run = StatementSync.prototype.run;
            vi.spyOn(StatementSync.prototype, "run").mockImplementation(function (
              this: StatementSync,
              ...args
            ) {
              const result = run.apply(this, args);
              if (
                this.sourceSQL === dispatchSql &&
                currentDispatch &&
                typeof args[0] === "string" &&
                Number(result.changes) === 1
              )
                staged.set(currentDispatch, args[0]);
              return result;
            });
            const exec = DatabaseSync.prototype.exec;
            vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(
              function (this: DatabaseSync, sql) {
                exec.call(this, sql);
                const requestId = staged.get(this);
                if (sql === "COMMIT" && requestId) {
                  staged.delete(this);
                  committed.push(requestId);
                  // The database has committed and the transport has yet to write the input.
                  clock.mockReturnValue(time + (typeof age === "number" ? age : 35_000));
                }
              },
            );

            const received = () =>
              socket
                ? socket.sent.filter(
                    ({ method }) =>
                      method ===
                      (send
                        ? "thread-follower-start-turn"
                        : stop
                          ? "thread-follower-interrupt-turn"
                          : "thread-follower-command-approval-decision"),
                  )
                : send
                  ? f.pipeStarts
                  : f.pipeDecisions;
            const before = received().length;
            const task =
              "Deliver this Worker task only while the originating terminal is connected";
            const result = send
              ? await host.send(task)
              : await host.terminal
                  .post(
                    "/v1/lead-call",
                    stop
                      ? { name: "worker_stop", input: { worker: "worker-1" } }
                      : approval
                        ? {
                            name: "worker_approve",
                            input: {
                              worker: "worker-1",
                              approval: String(nativeRequestId),
                              decision: "accept",
                            },
                          }
                        : {
                            name: "worker_answer",
                            input: {
                              worker: "worker-1",
                              question: String(nativeRequestId),
                              answers: { destination: "Here" },
                            },
                          },
                  )
                  .then(({ text }) => JSON.parse(String(text)));
            const receipt = readControlReceipt(f.data, {
              deviceId: "agentkib-local-owner",
              requestId: result.requestId,
            });
            const inputs = received().slice(before);
            const live = age !== 35_001;
            expect(committed).toEqual([result.requestId]);
            expect
              .soft(await host.terminal.local("bridge-status"))
              .toMatchObject({ connected: age === 35_000 });
            expect.soft(inputs).toHaveLength(live ? 1 : 0);
            if (inputs.length && stop) {
              expect(inputs[0]).toMatchObject({
                params: {
                  conversationId: threadId,
                  expectedTurnId: turnId,
                  mode: "user-stop",
                },
              });
            } else if (inputs.length && !send) {
              expect(inputs[0]).toMatchObject(
                socket
                  ? {
                      params: {
                        conversationId: threadId,
                        requestId: nativeRequestId,
                        decision: "accept",
                      },
                    }
                  : {
                      id: nativeRequestId,
                      result: approval
                        ? { decision: "accept" }
                        : { answers: { destination: { answers: ["Here"] } } },
                    },
              );
            } else if (inputs.length) {
              const request = {
                threadId,
                clientUserMessageId: result.requestId,
                input: expect.arrayContaining([
                  expect.objectContaining({ type: "text", text: task }),
                ]),
              };
              expect
                .soft(inputs[0])
                .toMatchObject(
                  follower
                    ? { params: { conversationId: threadId, turnStart: { request } } }
                    : request,
                );
            }
            expect.soft(result).toMatchObject(
              live
                ? { accepted: true, controlOutcome: "accepted" }
                : {
                    accepted: false,
                    reason: "lead-unavailable",
                    controlOutcome: "not-dispatched",
                  },
            );
            expect(receipt).toMatchObject({
              sessionId: f.sessionId,
              status: live ? "accepted" : "not-dispatched",
              ...(!live && {
                ack: { reason: "lead-unavailable", controlOutcome: "not-dispatched" },
              }),
            });
          } finally {
            clock.mockRestore();
          }
        },
      );

      it.each([
        {
          pause: "never",
          methods: ["thread/resume", "turn/start"],
          marks: ["attachment", "business"],
        },
        { pause: "account read", methods: [], marks: [] },
        { pause: "attachment commit", methods: [], marks: ["attachment"] },
        { pause: "before business mark", methods: ["thread/resume"], marks: ["attachment"] },
        { pause: "business commit", methods: ["thread/resume"], marks: ["attachment", "business"] },
        {
          pause: "pause and resume at business commit",
          methods: ["thread/resume"],
          marks: ["attachment", "business"],
        },
        {
          pause: "during final target read",
          methods: ["thread/resume"],
          marks: ["attachment", "business"],
        },
        {
          pause: "pause and resume at final target read",
          methods: ["thread/resume"],
          marks: ["attachment", "business"],
        },
        {
          pause: "pause and resume during final wait read",
          methods: ["thread/resume"],
          marks: ["attachment", "business"],
        },
        {
          pause: "target changed during final read",
          methods: ["thread/resume"],
          marks: ["attachment", "business"],
        },
        {
          pause: "native input",
          methods: ["thread/resume", "turn/start"],
          marks: ["attachment", "business"],
        },
        { pause: "remove and readd assigned workspace", methods: [], marks: [] },
        {
          pause: "remove workspace during final read",
          methods: ["thread/resume"],
          marks: ["attachment", "business"],
        },
        {
          pause: "register unrelated workspace",
          methods: ["thread/resume", "turn/start"],
          marks: ["attachment", "business"],
        },
        {
          pause: "locked final target read",
          methods: ["thread/resume"],
          marks: ["attachment", "business"],
        },
        {
          pause: "locked final wait read",
          methods: ["thread/resume"],
          marks: ["attachment", "business"],
        },
      ] as const)(
        "uses its own permission to drain an accepted Worker owner wait ($pause)",
        async ({ pause, methods, marks }) => {
          const owner = "agentkib-local-owner";
          const text = "Send the accepted owner-wait input";
          const resume = pause.startsWith("pause and resume");
          const changedTarget = pause === "target changed during final read";
          const locked = pause.startsWith("locked final");
          const removeWorkspaceAtWrite = pause === "remove workspace during final read";
          const roundTrip = pause === "remove and readd assigned workspace";
          const unrelated = pause === "register unrelated workspace";
          const finalRead =
            pause === "pause and resume during final wait read" ||
            pause === "locked final wait read"
              ? "SELECT entry, boot_id, delivering FROM codex_owner_wait WHERE session_id=?"
              : pause.includes("final") && !removeWorkspaceAtWrite
                ? "SELECT record FROM managed_sessions WHERE id=?"
                : undefined;
          const frames: { method: string; params: Body; paused: boolean | undefined }[] = [];
          let tracking = false;
          let businessCommitted = false;
          const f = await fixture({
            affiliationOwner: true,
            useAppServerPipe: true,
            observeNativeRequest(method, params) {
              if (!tracking) return;
              frames.push({ method, params, paused: lead()?.paused });
              if (method === "turn/start" && pause === "native input") pauseLead();
            },
          });
          const host = await codexWorkerTerminalLead(f);
          f.finish();
          await host.restart();
          const registry = new LeadRegistry(f.data, "observe");
          const lead = () => registry.observeLead(host.leadId);
          const release = acquirePortableFileLease(f.lock);
          cleanups.push(release);
          const original = await host.send(text);
          expect(original).toMatchObject({ accepted: true, status: "waiting-for-owner" });
          release();
          expect(
            await host.runtime.control(f.sessionId, "settings", { model, effort }),
          ).toMatchObject({
            accepted: true,
          });

          const firstAccount = Promise.withResolvers<void>();
          const releaseAccount = Promise.withResolvers<void>();
          const attemptReceipt = Promise.withResolvers<string>();
          const receipt = (requestId: string) =>
            readControlReceipt(f.data, { deviceId: owner, requestId });
          const wait = () =>
            withManagedLedgerReader(f.data, (db) =>
              db
                .prepare("SELECT request_id,delivering FROM codex_owner_wait WHERE session_id=?")
                .get(f.sessionId),
            );
          cleanups.push(
            observeManagedCommandResolutions(f.data, (requestId) => {
              if (requestId !== original.requestId && receipt(requestId)?.sessionId === f.sessionId)
                attemptReceipt.resolve(requestId);
            }),
          );
          const overview = vi.spyOn(OrchestrationService.prototype, "overview");
          expect((await host.terminal.local("lead-status")).lead).toMatchObject({ paused: false });
          const orchestration = overview.mock.contexts.at(-1)!;
          overview.mockRestore();
          let pauseCount = 0;
          const pauseLead = () => {
            if (pauseCount) return;
            pauseCount++;
            expect(orchestration.pause(host.leadId).paused).toBe(true);
            expect(lead()?.paused).toBe(true);
            if (resume) {
              expect(orchestration.resume(host.leadId, owner).paused).toBe(false);
              expect(lead()?.paused).toBe(false);
            }
          };

          const attachment = CodexNativeAttachment.prototype.dispatched;
          vi.spyOn(CodexNativeAttachment.prototype, "dispatched").mockImplementation(function (
            this: CodexNativeAttachment,
            ...args
          ) {
            attachment.apply(this, args);
            if (tracking && pause === "attachment commit") {
              expect(nativeWrites(frames)).toEqual([]);
              expect(wait()).toMatchObject({ request_id: original.requestId, delivering: 0 });
              pauseLead();
            }
          });
          const business = CodexNativeAttachment.prototype.businessDispatch;
          vi.spyOn(CodexNativeAttachment.prototype, "businessDispatch").mockImplementation(
            function (this: CodexNativeAttachment, ...args) {
              if (tracking && pause === "before business mark") pauseLead();
              business.apply(this, args);
              if (tracking) businessCommitted = true;
              if (
                tracking &&
                (pause === "business commit" || pause === "pause and resume at business commit")
              ) {
                expect(nativeWrites(frames).map(({ method }) => method)).toEqual(["thread/resume"]);
                expect(wait()).toMatchObject({ request_id: original.requestId, delivering: 1 });
                pauseLead();
              }
            },
          );

          // The assignment check can read the same managed record. The target
          // check needs its own observation after the business mark returns.
          let checkingAssignment = false;
          const canDeliver = OrchestrationService.prototype.checkDeferredCodexSend;
          vi.spyOn(OrchestrationService.prototype, "checkDeferredCodexSend").mockImplementation(
            function (this: OrchestrationService, ...args) {
              checkingAssignment = true;
              try {
                return canDeliver.apply(this, args);
              } finally {
                checkingAssignment = false;
              }
            },
          );
          const addWorkspace = (id: string, path: string) =>
            host.runtime.rpc<{ id: string }>(RUNTIME_METHODS.addWorkspace, {
              path,
              _plan: { id, path, stored_path: path, sources: [] },
              _inspection: { summary: null, error: null, assets: [] },
            });
          const registered = () => {
            const database = new DatabaseSync(join(f.data, "agentkib.db"), { readOnly: true });
            try {
              return database
                .prepare("SELECT canonical_path FROM workspaces WHERE id=?")
                .get("workspace");
            } finally {
              database.close();
            }
          };
          let observedFinalRead = false;
          const workspacePath = BackendStore.prototype.workspacePath;
          vi.spyOn(BackendStore.prototype, "workspacePath").mockImplementation(function (
            this: BackendStore,
            id: string,
          ) {
            const value = workspacePath.call(this, id);
            if (
              tracking &&
              businessCommitted &&
              !observedFinalRead &&
              removeWorkspaceAtWrite &&
              !checkingAssignment &&
              id === "workspace"
            ) {
              observedFinalRead = true;
              expect(nativeWrites(frames).map(({ method }) => method)).toEqual(["thread/resume"]);
              expect(wait()).toMatchObject({ request_id: original.requestId, delivering: 1 });
              expect(
                host.runtime.backend.handle({
                  jsonrpc: "2.0",
                  id: randomUUID(),
                  method: RUNTIME_METHODS.excludeWorkspace,
                  params: { id: "workspace" },
                }),
              ).toMatchObject({ result: null });
              expect(registered()).toBeUndefined();
            }
            return value;
          });
          let changedTargetRead: StatementSync | undefined;
          const get = StatementSync.prototype.get;
          vi.spyOn(StatementSync.prototype, "get").mockImplementation(function (
            this: StatementSync,
            ...args
          ) {
            const row = Reflect.apply(get, this, args) as ReturnType<typeof get>;
            if (changedTargetRead !== this) return row;
            expect(args).toEqual([f.sessionId]);
            if (typeof row?.record !== "string") throw new Error("Missing final managed record");
            return {
              ...row,
              record: JSON.stringify({ ...JSON.parse(row.record), archived: true }),
            };
          });

          const statements = new WeakSet<StatementSync>();
          const evidenceWrites: Array<{ kind: string; requestId: unknown }> = [];
          const prepare = DatabaseSync.prototype.prepare;
          vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(
            function (this: DatabaseSync, sql) {
              const statement = prepare.call(this, sql);
              if (
                tracking &&
                businessCommitted &&
                !observedFinalRead &&
                !checkingAssignment &&
                sql === finalRead
              ) {
                observedFinalRead = true;
                expect(nativeWrites(frames).map(({ method }) => method)).toEqual(["thread/resume"]);
                expect(wait()).toMatchObject({ request_id: original.requestId, delivering: 1 });
                if (locked)
                  throw Object.assign(new Error("database is locked"), {
                    code: "ERR_SQLITE_ERROR",
                    errcode: 5,
                  });
                if (changedTarget) changedTargetRead = statement;
                else pauseLead();
              }
              if (sql.startsWith("UPDATE managed_commands SET evidence="))
                statements.add(statement);
              return statement;
            },
          );
          const run = StatementSync.prototype.run;
          vi.spyOn(StatementSync.prototype, "run").mockImplementation(function (
            this: StatementSync,
            ...args
          ) {
            const result = Reflect.apply(run, this, args);
            if (tracking && statements.has(this) && Number(result.changes) === 1) {
              const [evidence, , requestId, phase] = args;
              if (phase === "prepared" && String(evidence).includes('"attachmentOnly":true'))
                evidenceWrites.push({ kind: "attachment", requestId });
              if (phase === "dispatched") evidenceWrites.push({ kind: "business", requestId });
            }
            return result;
          });

          tracking = true;
          let accountReads = 0;
          f.setAccountRead(async () => {
            if (++accountReads === 1) {
              firstAccount.resolve();
              await releaseAccount.promise;
            }
            return chatgptAccount("quit-fixture");
          });
          try {
            await firstAccount.promise;
            expect(nativeWrites(frames)).toEqual([]);
            expect(wait()).toMatchObject({ request_id: original.requestId, delivering: 0 });
            if (pause === "account read") {
              await host.runtime.session(
                { operation: "lead-pause", sessionId: host.leadId, deviceId: owner },
                "claude-code",
              );
              expect(lead()?.paused).toBe(true);
            }
            if (roundTrip) {
              await host.runtime.rpc(RUNTIME_METHODS.excludeWorkspace, { id: "workspace" });
              expect(registered()).toBeUndefined();
              expect(await addWorkspace("workspace", f.workspace)).toMatchObject({
                id: "workspace",
              });
              expect(registered()).toMatchObject({ canonical_path: f.workspace });
            }
            if (unrelated)
              expect(await addWorkspace("another-workspace", f.home)).toMatchObject({
                id: "another-workspace",
              });
          } finally {
            releaseAccount.resolve();
          }
          let attemptId: string;
          if (locked) {
            await expect
              .poll(() => observedFinalRead && wait()?.delivering !== 1, { timeout: 6_000 })
              .toBe(true);
            attemptId = String(evidenceWrites.find(({ kind }) => kind === "business")?.requestId);
            expect(attemptId).not.toBe("undefined");
          } else attemptId = await attemptReceipt.promise;
          expect(observedFinalRead).toBe(Boolean(finalRead) || removeWorkspaceAtWrite);
          expect(nativeWrites(frames).map(({ method }) => method)).toEqual(methods);
          const delivered = pause === "never" || pause === "native input" || unrelated;
          if (delivered) {
            await expect.poll(wait).toBeUndefined();
            expect(receipt(attemptId)).toMatchObject({ status: "accepted" });
          } else {
            await expect
              .poll(wait)
              .toMatchObject({ request_id: original.requestId, delivering: 0 });
            expect(receipt(attemptId)).toMatchObject({
              status: "not-dispatched",
              ack: {
                reason: locked
                  ? REMOTE_ERROR_CODES.operationBusy
                  : changedTarget || roundTrip || removeWorkspaceAtWrite
                    ? REMOTE_ERROR_CODES.workerNotAssigned
                    : REMOTE_ERROR_CODES.delegationPaused,
              },
            });
          }
          expect(receipt(original.requestId)).toMatchObject({
            status: "accepted",
            ack: { status: delivered ? "sent" : "waiting-for-owner" },
          });
          const writes = nativeWrites(frames);
          expect(writes).toEqual(
            methods.map((method) =>
              expect.objectContaining({
                method,
                paused: false,
                params: expect.objectContaining({
                  threadId,
                  ...(method === "turn/start"
                    ? { input: [expect.objectContaining({ text })] }
                    : {}),
                }),
              }),
            ),
          );
          expect(evidenceWrites).toEqual(marks.map((kind) => ({ kind, requestId: attemptId })));
          expect(pauseCount).toBe(
            pause === "never" ||
              pause === "account read" ||
              changedTarget ||
              locked ||
              roundTrip ||
              unrelated ||
              removeWorkspaceAtWrite
              ? 0
              : 1,
          );

          if (removeWorkspaceAtWrite) {
            await expect
              .poll(() => receipt(original.requestId)?.status, { timeout: 9_000 })
              .toBe("not-dispatched");
            expect(nativeWrites(frames).map(({ method }) => method)).toEqual(["thread/resume"]);
          }
          if (resume || changedTarget || roundTrip || locked) {
            frames.length = 0;
            await expect
              .poll(() => receipt(original.requestId)?.ack?.status, { timeout: 9_000 })
              .toBe("sent");
            expect(nativeWrites(frames)).toMatchObject([
              { method: "thread/resume", paused: false, params: { threadId } },
              { method: "turn/start", paused: false, params: { threadId, input: [{ text }] } },
            ]);
            expect(wait()).toBeUndefined();
          }
          tracking = false;
        },
        16_000,
      );

      it.each([
        { nativeCode: 0, status: "accepted" },
        { nativeCode: -32602, status: "not-dispatched" },
        { nativeCode: -32603, status: "unknown" },
      ] as const)(
        "keeps the original and attempt receipts consistent after a Worker owner wait ($status)",
        async ({ nativeCode, status }) => {
          const owner = "agentkib-local-owner";
          const text = "Send once after the owner releases the Worker";
          let draining = false;
          const f = await fixture({
            affiliationOwner: true,
            useAppServerPipe: true,
            turnStartRefusal: () =>
              draining && nativeCode
                ? {
                    code: nativeCode,
                    message: nativeCode === -32602 ? "Invalid params" : "Internal error",
                  }
                : undefined,
          });
          const host = await codexWorkerTerminalLead(f);
          f.finish();
          await host.restart();
          const registry = new LeadRegistry(f.data, "observe");
          const lead = () => registry.observeLead(host.leadId);
          const release = acquirePortableFileLease(f.lock);
          cleanups.push(release);
          const original = await host.send(text);
          expect(original).toMatchObject({ accepted: true, status: "waiting-for-owner" });
          release();
          expect(
            await host.runtime.control(f.sessionId, "settings", { model, effort }),
          ).toMatchObject({ accepted: true });

          const readReceipt = (requestId: string) =>
            readControlReceipt(f.data, { deviceId: owner, requestId });
          const settled = Promise.withResolvers<void>();
          const attempts = () =>
            withManagedLedgerReader(f.data, (db) =>
              db
                .prepare("SELECT request_id FROM managed_commands WHERE session_id=?")
                .all(f.sessionId)
                .map(({ request_id }) => String(request_id)),
            ) ?? [];
          const previous = new Set(attempts());
          cleanups.push(
            observeManagedCommandResolutions(f.data, (requestId) => {
              if (requestId === original.requestId) settled.resolve();
            }),
          );
          const report = vi.spyOn(OrchestrationService.prototype, "deferredCodexSendResult");
          const before = f.pipeStarts.length;
          draining = true;
          await settled.promise;

          const ids = attempts().filter((id) => !previous.has(id));
          expect(ids).toEqual([expect.any(String)]);
          const attempt = readReceipt(ids[0]!);
          const receipt = readReceipt(original.requestId);
          expect(f.pipeStarts.slice(before)).toMatchObject([{ threadId, input: [{ text }] }]);
          expect(attempt).toMatchObject({ status, sessionId: f.sessionId });
          expect(receipt).toMatchObject({ status, sessionId: f.sessionId });
          expect(
            withManagedLedgerReader(f.data, (db) =>
              db
                .prepare("SELECT request_id FROM codex_owner_wait WHERE session_id=?")
                .get(f.sessionId),
            ),
          ).toBeUndefined();
          const reported = report.mock.calls.filter(([, id]) => id === original.requestId);
          const preview = lead()?.lanes[0]?.lastReport?.preview ?? "";
          if (status === "accepted") {
            expect(receipt?.ack?.status).toBe("sent");
            expect(reported).toMatchObject([[{}, original.requestId, { status: "sent" }]]);
          } else if (status === "not-dispatched") {
            const reason = REMOTE_ERROR_CODES.codexTurnStartRejected;
            expect(attempt?.ack?.reason).toBe(reason);
            expect(receipt?.ack).toMatchObject({ controlOutcome: status, reason });
            expect(reported).toMatchObject([
              [{}, original.requestId, { status: "refused", reason }],
            ]);
            expect(preview).toContain(`was refused (${reason})`);
          } else {
            expect(receipt?.ack).toMatchObject({
              controlOutcome: "unknown",
              reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
            });
            expect(reported).toEqual([]);
            expect(preview).not.toContain("the message waiting for ChatGPT was refused");
          }
        },
        16_000,
      );

      it.each(["before delete", "after delete"])(
        "keeps an accepted owner wait when the terminal Worker stop expires %s",
        async (window) => {
          const f = await fixture({ affiliationOwner: true });
          const host = await codexWorkerTerminalLead(f);
          f.finish();
          await host.restart();
          const release = acquirePortableFileLease(f.lock);
          const prepare = DatabaseSync.prototype.prepare;
          const run = StatementSync.prototype.run;
          const time = Date.now();
          const clock = vi.spyOn(Date, "now").mockReturnValue(time);
          const owner = "agentkib-local-owner";
          let changes = 0;
          try {
            const original = await host.send("Retain this accepted owner wait");
            expect(original).toMatchObject({ accepted: true, status: "waiting-for-owner" });
            const prepared = vi
              .spyOn(DatabaseSync.prototype, "prepare")
              .mockImplementation(function (this: DatabaseSync, sql: string) {
                const statement = prepare.call(this, sql);
                if (window === "before delete" && sql.startsWith("DELETE FROM codex_owner_wait"))
                  clock.mockReturnValue(time + 35_001);
                return statement;
              });
            const deleted = vi.spyOn(StatementSync.prototype, "run").mockImplementation(function (
              this: StatementSync,
              ...args: Parameters<StatementSync["run"]>
            ) {
              const result = Reflect.apply(run, this, args) as ReturnType<StatementSync["run"]>;
              if (this.sourceSQL.startsWith("DELETE FROM codex_owner_wait")) {
                changes += Number(result.changes);
                if (window === "after delete") clock.mockReturnValue(time + 35_001);
              }
              return result;
            });
            let result;
            try {
              const reply = await host.terminal.post("/v1/lead-call", {
                name: "worker_stop",
                input: { worker: "worker-1" },
              });
              result = JSON.parse(reply.text);
            } finally {
              deleted.mockRestore();
              prepared.mockRestore();
            }
            expect(result).toMatchObject({
              accepted: false,
              controlOutcome: "not-dispatched",
              reason: "lead-unavailable",
            });
            expect(changes).toBe(window === "before delete" ? 0 : 1);
            expect(
              readControlReceipt(f.data, { requestId: original.requestId, deviceId: owner }),
            ).toMatchObject({ status: "accepted", ack: { status: "waiting-for-owner" } });
            expect(
              withManagedLedgerReader(f.data, (db) =>
                db
                  .prepare("SELECT request_id FROM codex_owner_wait WHERE request_id=?")
                  .get(original.requestId),
              ),
            ).toEqual({ request_id: original.requestId });
          } finally {
            clock.mockRestore();
            release();
          }
        },
      );

      it.each([
        "expires behind the writer",
        "expires while preparing the wait",
        "expires after staging",
        "expires during commit validation",
        "accepted before disconnect",
        "accepted without current model evidence",
      ] as const)(
        "commits the first Codex owner wait only with live authority: %s",
        async (mode) => {
          const f = await fixture({ affiliationOwner: true });
          const host = await codexWorkerTerminalLead(f);
          f.finish();
          const start = Date.now();
          const clock = vi.spyOn(Date, "now").mockReturnValue(start);
          try {
            await host.restart();
            const release = acquirePortableFileLease(f.lock);
            cleanups.push(release);
            const readOwner = captureReadDeliveryWriteOwner(f.data);
            expect(readOwner?.current()).toBe(true);
            const wait = () =>
              withManagedLedgerReader(f.data, (db) =>
                db
                  .prepare("SELECT request_id FROM codex_owner_wait WHERE session_id=?")
                  .get(f.sessionId),
              );
            const receipt = (requestId: string) =>
              readControlReceipt(f.data, {
                deviceId: "agentkib-local-owner",
                requestId,
              });
            const behindWriter = mode === "expires behind the writer";
            const expiresPreparing = mode === "expires while preparing the wait";
            const afterStaging = mode === "expires after staging";
            const duringValidation = mode === "expires during commit validation";
            const canSend = mode === "accepted before disconnect";
            const accepts = canSend || mode === "accepted without current model evidence";
            const writerState = new Int32Array(new SharedArrayBuffer(4));
            let writer: Worker | undefined;
            if (behindWriter) {
              // The independent writer holds SQLite until the production BEGIN IMMEDIATE is reached.
              writer = new Worker(
                `
              const { parentPort, workerData } = require("node:worker_threads");
              const { DatabaseSync } = require("node:sqlite");
              const state = new Int32Array(workerData.state);
              const db = new DatabaseSync(workerData.file);
              parentPort.postMessage("ready");
              parentPort.on("message", () => {
                db.exec("BEGIN IMMEDIATE");
                Atomics.store(state, 0, 1);
                Atomics.notify(state, 0);
                if (Atomics.wait(state, 0, 1, 2000) === "timed-out") throw Error("Missing BEGIN");
                // The test clock advances at acquisition, independently of the runner's speed.
                db.exec("ROLLBACK");
                db.close();
                parentPort.close();
              });
            `,
                {
                  eval: true,
                  workerData: { state: writerState.buffer, file: managedLedgerPath(f.data) },
                },
              );
              const peer = writer;
              cleanups.push(() => peer.terminate());
              expect(await once(peer, "message")).toEqual(["ready"]);
            }
            let accepting = false;
            let writerReached = false;
            let staged = false;
            const accept = CodexOwnerWait.prototype.accept;
            vi.spyOn(CodexOwnerWait.prototype, "accept").mockImplementation(function (
              this: CodexOwnerWait,
              ...args
            ) {
              clock.mockReturnValue(start + 34_990);
              accepting = true;
              try {
                return accept.apply(this, args);
              } finally {
                accepting = false;
              }
            });
            let prepared = 0;
            let firstChanges = 0;
            const run = StatementSync.prototype.run;
            vi.spyOn(StatementSync.prototype, "run").mockImplementation(function (
              this: StatementSync,
              ...args
            ) {
              const result = Reflect.apply(run, this, args) as ReturnType<StatementSync["run"]>;
              if (accepting && this.sourceSQL.startsWith("INSERT OR IGNORE INTO codex_owner_wait"))
                firstChanges += Number(result.changes);
              return result;
            });
            let validatedAfterStaging = false;
            let committedAt: number | undefined;
            const prepare = DatabaseSync.prototype.prepare;
            vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(
              function (this: DatabaseSync, sql) {
                const statement = prepare.call(this, sql);
                if (accepting && sql.startsWith("INSERT OR IGNORE INTO codex_owner_wait")) {
                  prepared++;
                  if (expiresPreparing || accepts)
                    clock.mockReturnValue(start + (accepts ? 35_000 : 35_001));
                }
                if (
                  accepting &&
                  staged &&
                  !validatedAfterStaging &&
                  sql.includes("WITH proposed AS (")
                ) {
                  validatedAfterStaging = true;
                  if (duringValidation) clock.mockReturnValue(start + 35_001);
                }
                return statement;
              },
            );
            const exec = DatabaseSync.prototype.exec;
            vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(
              function (this: DatabaseSync, sql) {
                if (writer && accepting && sql === "BEGIN IMMEDIATE" && !writerReached) {
                  writer.postMessage("lock");
                  if (Atomics.wait(writerState, 0, 0, 2000) === "timed-out")
                    throw new Error("The rival writer did not acquire SQLite");
                  writerReached = Atomics.exchange(writerState, 0, 2) === 1;
                  Atomics.notify(writerState, 0);
                  exec.call(this, sql);
                  clock.mockReturnValue(start + 35_001);
                  return;
                }
                if (accepting && sql === "COMMIT") committedAt = Date.now() - start;
                exec.call(this, sql);
                if (accepting && sql === "RELEASE managed_control_receipt") {
                  staged = true;
                  if (afterStaging) clock.mockReturnValue(start + 35_001);
                }
              },
            );
            const sent = f.starts.length;
            const task = "First owner wait belongs to the terminal request";
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
            const result = await host.send(task);
            expect.soft(prepared).toBe(1);
            expect.soft(firstChanges).toBe(behindWriter || expiresPreparing ? 0 : 1);
            expect.soft(writerReached).toBe(behindWriter);
            expect
              .soft(staged, "a caller lost behind the lock cannot stage an accepted receipt")
              .toBe(!behindWriter && !expiresPreparing);
            if (duringValidation) expect.soft(validatedAfterStaging).toBe(true);
            expect.soft(committedAt).toBe(accepts ? 35_000 : undefined);
            expect.soft(result.accepted).toBe(accepts);
            expect.soft(wait()).toEqual(accepts ? { request_id: result.requestId } : undefined);
            expect.soft(receipt(result.requestId)).toMatchObject({
              sessionId: f.sessionId,
              status: accepts ? "accepted" : "not-dispatched",
              ...(!accepts && {
                ack: { reason: "lead-unavailable", controlOutcome: "not-dispatched" },
              }),
            });
            expect.soft(readOwner?.current()).toBe(true);
            if (!accepts)
              expect
                .soft(result)
                .toMatchObject({ reason: "lead-unavailable", controlOutcome: "not-dispatched" });

            clock.mockReturnValue(start + 35_001);
            expect(await host.terminal.local("bridge-status")).toMatchObject({ connected: false });
            const settled = Promise.withResolvers<ReturnType<typeof receipt>>();
            const unsubscribe = observeManagedCommandResolutions(f.data, (id) => {
              if (id !== result.requestId) return;
              const outcome = receipt(id);
              if (outcome?.ack?.status === "sent" || outcome?.ack?.accepted === false)
                settled.resolve(outcome);
            });
            try {
              release();
              // The current host's explicit selection is independent of the accepted wait.
              if (canSend) {
                const selected = await host.runtime.control(f.sessionId, "settings", {
                  model,
                  effort,
                });
                expect(selected, JSON.stringify(selected)).toMatchObject({ accepted: true });
              }
              await vi.advanceTimersByTimeAsync(2000);
              if (result.accepted)
                expect(await settled.promise).toMatchObject(
                  canSend
                    ? { status: "accepted", ack: { status: "sent" } }
                    : { status: "not-dispatched", ack: { reason: "model-unverified" } },
                );
            } finally {
              unsubscribe();
            }
            const delivered = f.starts.slice(sent);
            expect.soft(delivered).toHaveLength(canSend ? 1 : 0);
            if (canSend) expect(JSON.stringify(delivered[0]?.input)).toContain(task);
          } finally {
            vi.useRealTimers();
            clock.mockRestore();
          }
        },
        20_000,
      );

      it.each([
        "no second send",
        "at deadline",
        "expired",
        "rollback",
        "expired after accepted",
        "expires reopening the wait",
        "expires preparing the rehang",
      ] as const)(
        "binds the Codex same-text restart to the new caller: %s",
        async (mode) => {
          const f = await fixture({ affiliationOwner: true });
          const host = await codexWorkerTerminalLead(f);
          f.finish();
          const start = Date.now();
          const clock = vi.spyOn(Date, "now").mockReturnValue(start);
          const wait = () =>
            withManagedLedgerReader(f.data, (db) =>
              db
                .prepare(
                  "SELECT boot_id,request_id,delivering FROM codex_owner_wait WHERE session_id=?",
                )
                .get(f.sessionId),
            );
          const receipt = (requestId: string) =>
            readControlReceipt(f.data, {
              deviceId: "agentkib-local-owner",
              requestId,
            });
          const task = "Resume this Worker only with a live terminal lease";
          const reached = Promise.withResolvers<void>();
          const proceed = Promise.withResolvers<void>();
          try {
            await host.restart();
            const release = acquirePortableFileLease(f.lock);
            cleanups.push(release);
            const original = await host.send(task);
            expect(original).toMatchObject({ accepted: true, status: "waiting-for-owner" });
            const paused = wait();
            const originalReceipt = receipt(original.requestId);
            const sent = f.starts.length;
            await host.restart();
            expect(wait()).toEqual(paused);
            const readOwner = captureReadDeliveryWriteOwner(f.data);
            expect(readOwner?.current()).toBe(true);
            const active = mode === "at deadline" || mode === "expired after accepted";
            const expiresReopening = mode === "expires reopening the wait";
            const expiresPreparing = mode === "expires preparing the rehang";
            let acquiredReopenWriter = false;
            let preparedReopen = false;
            let reopenChanges = 0;
            const runStatement = StatementSync.prototype.run;
            vi.spyOn(StatementSync.prototype, "run").mockImplementation(function (
              this: StatementSync,
              ...args
            ) {
              const result = runStatement.apply(this, args);
              if (this.sourceSQL.startsWith("UPDATE codex_owner_wait SET boot_id="))
                reopenChanges += Number(result.changes);
              return result;
            });
            if (active || expiresReopening || expiresPreparing) {
              const resume = CodexOwnerWait.prototype.resume;
              let reopening = false;
              vi.spyOn(CodexOwnerWait.prototype, "resume").mockImplementation(function (
                this: CodexOwnerWait,
                ...args
              ) {
                reopening = true;
                try {
                  return resume.apply(this, args);
                } finally {
                  reopening = false;
                }
              });
              const prepare = DatabaseSync.prototype.prepare;
              vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(
                function (this: DatabaseSync, sql) {
                  const statement = prepare.call(this, sql);
                  if (reopening && sql.startsWith("UPDATE codex_owner_wait SET boot_id=")) {
                    preparedReopen = true;
                    if (expiresPreparing) clock.mockReturnValue(start + 70_001);
                  }
                  return statement;
                },
              );
              const exec = DatabaseSync.prototype.exec;
              vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(
                function (this: DatabaseSync, sql) {
                  exec.call(this, sql);
                  if (expiresReopening && reopening && sql === "BEGIN IMMEDIATE") {
                    acquiredReopenWriter = true;
                    clock.mockReturnValue(start + 70_001);
                  }
                },
              );
            }
            let reopened = false;
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
            if (mode !== "no second send") {
              const matches = CodexOwnerWait.prototype.matchesPausedSend;
              const live = CodexDesktopFollower.prototype.live;
              let matching = false;
              vi.spyOn(CodexOwnerWait.prototype, "matchesPausedSend").mockImplementation(function (
                this: CodexOwnerWait,
                ...args
              ) {
                matching = matches.apply(this, args);
                return matching;
              });
              vi.spyOn(CodexDesktopFollower.prototype, "live").mockImplementation(async function (
                this: CodexDesktopFollower,
                ...args
              ) {
                if (matching && args[0].id === f.sessionId) {
                  reached.resolve();
                  await proceed.promise;
                }
                return live.apply(this, args);
              });
              const pending = host.send(task);
              try {
                await expect(
                  Promise.race([
                    reached.promise.then(() => "live"),
                    pending.then(() => "early reply"),
                  ]),
                ).resolves.toBe("live");
                const liveAtRouting = active || expiresReopening || expiresPreparing;
                clock.mockReturnValue(start + (liveAtRouting ? 35_000 : 35_001));
                expect(await host.terminal.local("bridge-status")).toMatchObject({
                  connected: liveAtRouting,
                });
                if (mode === "rollback") clock.mockReturnValue(start + 34_990);
              } finally {
                proceed.resolve();
              }
              const attempt = await pending;
              expect.soft(acquiredReopenWriter).toBe(expiresReopening);
              expect.soft(preparedReopen).toBe(active || expiresReopening || expiresPreparing);
              expect.soft(reopenChanges).toBe(active ? 1 : 0);
              reopened = attempt.accepted;
              expect(attempt.requestId).not.toBe(original.requestId);
              expect.soft(attempt.accepted).toBe(active);
              if (active) expect(wait()?.boot_id).not.toBe(paused?.boot_id);
              else {
                expect
                  .soft(attempt)
                  .toMatchObject({ controlOutcome: "not-dispatched", reason: "lead-unavailable" });
                expect.soft(receipt(attempt.requestId)).toMatchObject({
                  status: "not-dispatched",
                  sessionId: f.sessionId,
                  ack: { reason: "lead-unavailable" },
                });
              }
            }

            expect
              .soft(readOwner?.current(), "delivery remains available after refusing")
              .toBe(true);
            if (mode === "expired after accepted") {
              clock.mockReturnValue(start + 35_001);
              expect(await host.terminal.local("bridge-status")).toMatchObject({
                connected: false,
              });
            }
            const settled = Promise.withResolvers<ReturnType<typeof receipt>>();
            const unsubscribe = observeManagedCommandResolutions(f.data, (id) => {
              if (id !== original.requestId) return;
              const outcome = receipt(id);
              if (outcome?.ack?.status === "sent" || outcome?.ack?.accepted === false)
                settled.resolve(outcome);
            });
            try {
              release();
              if (reopened) {
                const selected = await host.runtime.control(f.sessionId, "settings", {
                  model,
                  effort,
                });
                expect(selected, JSON.stringify(selected)).toMatchObject({ accepted: true });
              }
              await vi.advanceTimersByTimeAsync(2_000);
              if (reopened)
                expect(await settled.promise).toMatchObject({
                  status: "accepted",
                  ack: { status: "sent" },
                });
            } finally {
              unsubscribe();
            }
            const delivered = f.starts.slice(sent);
            if (active) {
              expect(delivered).toHaveLength(1);
              expect(JSON.stringify(delivered[0]?.input)).toContain(task);
              expect(receipt(original.requestId)?.ack).toMatchObject({ status: "sent" });
            } else {
              expect.soft(delivered).toEqual([]);
              expect.soft(wait()).toEqual(paused);
              expect(receipt(original.requestId)).toEqual(originalReceipt);
            }
          } finally {
            proceed.resolve();
            vi.useRealTimers();
            clock.mockRestore();
          }
        },
        25_000,
      );

      it.each([
        "at deadline",
        "expired at host entry",
        "expired at queue entry",
        "expired before append",
        "at deadline after lookup",
        "expired after lookup",
        "rollback before append",
      ] as const)(
        "settles the protected Codex queue attempt without a phantom task: %s",
        async (mode) => {
          const f = await fixture();
          const host = await codexWorkerTerminalLead(f);
          const start = Date.now();
          const clock = vi.spyOn(Date, "now").mockReturnValue(start);
          const reached = Promise.withResolvers<void>();
          const proceed = Promise.withResolvers<void>();
          const atHostEntry = mode === "expired at host entry";
          const atQueueEntry = mode === "expired at queue entry";
          const active = mode === "at deadline" || mode === "at deadline after lookup";
          const afterLookup =
            mode === "at deadline after lookup" || mode === "expired after lookup";
          let lookupReached = false;
          let stagedQueueRows = 0;
          if (afterLookup) {
            const run = StatementSync.prototype.run;
            vi.spyOn(StatementSync.prototype, "run").mockImplementation(function (
              this: StatementSync,
              ...args
            ) {
              const result = run.apply(this, args);
              if (
                /^(?:INSERT INTO|UPDATE) claude_host_states/.test(this.sourceSQL) &&
                args.some(
                  (value) =>
                    typeof value === "string" &&
                    value.includes("Queue this only with a live terminal lease"),
                )
              )
                stagedQueueRows += Number(result.changes);
              return result;
            });
          }
          if (afterLookup) {
            const prepare = DatabaseSync.prototype.prepare;
            vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(
              function (this: DatabaseSync, sql) {
                const statement = prepare.call(this, sql);
                if (
                  !lookupReached &&
                  sql === "SELECT 1 FROM managed_commands WHERE request_id=?" &&
                  new Error().stack?.includes("authorizeQueueInsertion")
                ) {
                  lookupReached = true;
                  clock.mockReturnValue(start + (active ? 35_000 : 35_001));
                }
                return statement;
              },
            );
          }
          const control = SerialSessionQueue.prototype.control;
          const snapshot = ManagedCodexEventBridge.prototype.snapshot;
          let entered = false;
          let held = false;
          const limit = async () => {
            held = true;
            reached.resolve();
            await proceed.promise;
          };
          const hostControl = CodexHostQueue.prototype.control;
          vi.spyOn(CodexHostQueue.prototype, "control").mockImplementation(function (...args) {
            if (!atHostEntry || held || args[0].operation !== "queue-add")
              return hostControl.apply(this, args);
            return limit().then(() => hostControl.apply(this, args));
          });
          vi.spyOn(SerialSessionQueue.prototype, "control").mockImplementation(async function (
            this: SerialSessionQueue,
            ...args
          ) {
            if (!entered) {
              entered = true;
              if (atQueueEntry) await limit();
            }
            return control.apply(this, args);
          });
          vi.spyOn(ManagedCodexEventBridge.prototype, "snapshot").mockImplementation(
            async function (this: ManagedCodexEventBridge, ...args) {
              const value = await snapshot.apply(this, args);
              if (entered && !held) await limit();
              return value;
            },
          );
          try {
            const starts = f.starts.length;
            const pending = host.send("Queue this only with a live terminal lease");
            try {
              await expect(
                Promise.race([
                  reached.promise.then(() => "queue"),
                  pending.then(() => "early reply"),
                ]),
              ).resolves.toBe("queue");
              clock.mockReturnValue(start + (afterLookup ? 34_990 : active ? 35_000 : 35_001));
              expect(await host.terminal.local("bridge-status")).toMatchObject({
                connected: afterLookup || active,
              });
              if (mode === "rollback before append") clock.mockReturnValue(start + 34_990);
            } finally {
              proceed.resolve();
            }
            const result = await pending;
            if (afterLookup) {
              expect.soft(lookupReached).toBe(true);
              expect.soft(stagedQueueRows > 0).toBe(active);
            }
            const queue = await host.runtime.session({
              operation: "queue-list",
              sessionId: f.sessionId,
            });
            const card = withManagedLedgerReader(f.data, (db) =>
              db
                .prepare("SELECT status,reason FROM worker_dispatches WHERE request_id=?")
                .get(result.requestId),
            );
            const receipt = readControlReceipt(f.data, {
              deviceId: "agentkib-local-owner",
              requestId: result.requestId,
            });
            const registry = new LeadRegistry(f.data, "observe");
            const lane = registry.get(host.leadId)?.lanes[0];
            if (!lane) throw new Error("Expected the real registered Worker lane");
            expect(f.starts).toHaveLength(starts);
            expect.soft(queue.data).toHaveLength(active ? 1 : 0);
            expect.soft(result.controlOutcome).toBe(active ? "accepted" : "not-dispatched");
            expect.soft(receipt).toMatchObject({
              sessionId: f.sessionId,
              status: active ? "accepted" : "not-dispatched",
            });
            expect.soft(card).toEqual({
              status: active ? "queued" : "not-dispatched",
              reason: active ? null : "lead-unavailable",
            });
            expect
              .soft(hasUnknownWorkerDispatch(f.data, host.leadId, f.sessionId, lane.id))
              .toBe(false);
            if (!active) {
              expect(result.reason).toBe("lead-unavailable");
              expect.soft(receipt?.ack).toMatchObject({ reason: "lead-unavailable" });
              expect(registry.pendingWorkerTaskRequestIds(host.leadId, lane.id)).toEqual([]);
            }
          } finally {
            proceed.resolve();
            clock.mockRestore();
          }
        },
      );
    },
  );

  describe.each(["resume-if-paused", "reauthorize-if-paused"] as const)("%s", (action) => {
    it.each([
      ["workspace", false, "retarget then restore"],
      ["workspace", false, "remove then restore"],
      ["workspace", false, "retarget before commit"],
      ["lead-only-workspace", false, "retarget then restore"],
      ["lead-only-workspace", false, "remove then restore"],
      ["lead-only-workspace", false, "retarget before commit"],
      ["lead-only-workspace", true, "retarget then restore"],
      ["lead-only-workspace", true, "remove then restore"],
      ["lead-only-workspace", true, "retarget before commit"],
    ] as const)(
      "keeps the managed Worker root bound for Lead workspace %s (indexed=%s): %s",
      async (leadWorkspaceId, indexed, change) => {
        const f = await fixture({ affiliationOwner: true, workerWorkspaceAlias: true });
        const lead = await f.assignLead(leadWorkspaceId);
        const catalog = new BackendStore(join(f.data, "agentkib.db"));
        try {
          expect(catalog.sessions.get(f.sessionId)).toBeNull();
          if (indexed)
            catalog.sql.run(
              "INSERT INTO conversation_sessions(id,workspace_id,agent,availability,last_indexed_at) VALUES(?,?,?,?,?)",
              f.sessionId,
              "workspace",
              "codex",
              "readable",
              new Date().toISOString(),
            );
        } finally {
          catalog.close();
        }
        const request = (operation: string, extra: Body = {}) =>
          f.before.session(
            { sessionId: lead.lead, deviceId: lead.leadDevice, operation, ...extra },
            "claude-code",
          );
        const alias = f.workerExecutionRoot;
        expect(readManagedRecord(f.data, f.sessionId)?.workspace).toBe(alias);
        rmSync(f.workspace);
        renameSync(alias, f.workspace);
        const other = alias + "-other";
        mkdirSync(other);
        const restore = () => symlinkSync(f.workspace, alias, "junction");
        const invalidate = () => {
          rmSync(alias);
          if (change !== "remove then restore") symlinkSync(other, alias, "junction");
        };
        restore();
        const workspaces = new Map([
          ["workspace", f.workspace],
          [leadWorkspaceId, lead.workspace],
        ]);
        if (action === "reauthorize-if-paused")
          await request("lead-resume", {
            deviceId: "paired-resume-device",
            authorizedWorkspaceIds: [...workspaces.keys()],
            resumeAuthorizationEpoch: "paired-grant-generation",
            resumeAuthorizationExpiresAt: Date.now() + 60_000,
            resumeMayDelegateApprovals: false,
          });
        await request("lead-pause", {
          deviceId: action === "reauthorize-if-paused" ? "paired-resume-device" : lead.leadDevice,
        });
        if (action === "reauthorize-if-paused")
          await f.before.rpc(RUNTIME_METHODS.claudeManaged, {
            operation: "schedule-invalidate",
            deviceId: "paired-resume-device",
          });
        async function rpc<T>(method: string, params: unknown): Promise<T> {
          const reply = await f.before.backend.handleAsync({
            jsonrpc: "2.0",
            id: randomUUID(),
            method,
            params,
          });
          if (reply.error) throw new RuntimeRequestError(reply.error);
          return reply.result as T;
        }
        const handshake = await rpc<RuntimeHandshakeResult>(RUNTIME_METHODS.handshake, {
          protocolVersion: PROTOCOL_VERSION,
          client: { name: "Protected resume test", version: "1" },
        });
        const web = await pairProtectedLead(
          { directory: f.data, rpc, sessionId: lead.lead, handshake, workspaces },
          (params) => rpc(RUNTIME_METHODS.sessionRequest, params),
        );
        const shown = (await web.read()).lead;
        expect(shown?.reason).toBe(
          action === "resume-if-paused" ? "user-paused" : "authorization-changed",
        );
        const initial = shown?.resumeGuard;
        if (!initial) throw new Error("Expected the stable root to authorize a resume");
        writeFileSync(join(f.workspace, "unrelated-work.txt"), "stable root");
        expect((await web.read()).lead?.resumeGuard).toEqual(initial);
        const ledger = new DatabaseSync(managedLedgerPath(f.data), { readOnly: true });
        cleanups.push(() => ledger.close());
        const read = () => ({
          lead: ledger
            .prepare("SELECT record FROM orchestration_leads WHERE session_id=?")
            .get(lead.lead),
          gate: ledger
            .prepare("SELECT * FROM lead_report_submit_gates WHERE session_id=?")
            .get(lead.lead),
          reports: ledger
            .prepare("SELECT * FROM orchestration_report_keys WHERE lead_id=?")
            .all(lead.lead),
        });
        const before = read();
        const nativeCommands = () =>
          f.requests.filter(({ method }) =>
            ["turn/start", "turn/steer", "thread/queue/add", "thread/queue/start"].includes(method),
          );
        const commands = nativeCommands();
        const inputs = [...f.nativeRuns];
        const wakes = vi.spyOn(WebReadRequests.prototype, "resumeDueUsageLimit");
        let requireSpy: ReturnType<typeof vi.spyOn> | undefined;
        if (change === "retarget before commit") {
          const requireGuard = LeadResumeGuards.prototype.require;
          requireSpy = vi.spyOn(LeadResumeGuards.prototype, "require").mockImplementation(function (
            this: LeadResumeGuards,
            ...args
          ) {
            const permit = requireGuard.apply(this, args);
            invalidate();
            return permit;
          });
        } else {
          invalidate();
          expect((await web.read()).lead?.resumeGuard).toBeUndefined();
          if (change !== "remove then restore") rmSync(alias);
          restore();
        }
        const response = await web.write(action, initial);
        expect.soft(response.status).toBe(409);
        expect.soft(await response.json()).toMatchObject({ error: "stale_state" });
        expect.soft(read()).toEqual(before);
        expect.soft(wakes).not.toHaveBeenCalled();
        expect.soft(nativeCommands()).toEqual(commands);
        expect.soft(f.nativeRuns).toEqual(inputs);
        if (requireSpy) {
          expect(requireSpy).toHaveBeenCalledOnce();
          requireSpy.mockRestore();
          rmSync(alias);
          restore();
        }
        const fresh = (await web.read()).lead?.resumeGuard;
        expect(fresh?.pauseId).toBe(initial.pauseId);
        expect(fresh?.context).not.toBe(initial.context);
        if (!fresh) throw new Error("Expected a new ticket after the source recovered");
        const retry = await web.write(action, fresh);
        expect(retry.status).toBe(200);
        expect(await retry.json()).toMatchObject({ resumeOutcome: "applied" });
        expect(wakes).toHaveBeenCalledOnce();
      },
    );
  });

  it("reports a Worker awaiting confirmation after an update with ordinary quit resume disabled", async () => {
    const f = await fixture();
    const lead = await f.assignLead();
    await f.before.rpc(RUNTIME_METHODS.setQuitResumePreference, { value: false });
    await f.before.update();
    expect(f.requests.filter(({ method }) => method === "turn/interrupt")).toEqual([
      { method: "turn/interrupt", params: { threadId, turnId: f.firstTurn } },
    ]);
    expect(lead.report).not.toHaveBeenCalled();
    const beforeOpen = f.requests.length;
    const after = await f.boot();
    after.backend.activateQuitWork();
    await expect(after.rpc(RUNTIME_METHODS.quitWorkList)).resolves.toEqual(
      openForModelConfirmation(f),
    );
    expect(nativeWrites(f.requests.slice(beforeOpen))).toEqual([]);
    expect(f.nativeRuns).toEqual(["Original task"]);
    expect(
      await after.session(
        { operation: "lead-status", sessionId: lead.lead, deviceId: lead.leadDevice },
        "claude-code",
      ),
    ).toMatchObject({ lead: { paused: false } });

    const reports = () => lead.report.mock.calls.map(([, , text]) => text);
    await vi.waitFor(() =>
      expect(reports()).toEqual([
        expect.stringMatching(/interrupted by an AgentKib upgrade.*did not start a continuation/),
      ]),
    );
    await after.backend.closeAsync();
    const reopened = await f.boot();
    reopened.backend.activateQuitWork();
    await reopened.rpc(RUNTIME_METHODS.quitWorkList);
    expect(reports()).toHaveLength(1);
    expect(nativeWrites(f.requests.slice(beforeOpen))).toEqual([]);
  });

  it("settles an immediate continuation before running the original native FIFO", async () => {
    const f = await fixture({ finishContinuationImmediately: true });
    await f.enqueueNativeBeforeUpgrade("Original queued task");
    const queuedId = f.queued[0]!.id;
    const recovery = await f.interruptWithinHost();
    await expect(recovery.resume()).resolves.toBe("continued");
    expect(readControlReceipt(f.data, { requestId: recovery.id, deviceId })).toMatchObject({
      status: "accepted",
    });
    expect(f.nativeRuns).toEqual([
      "Original task",
      expect.stringContaining("Please continue"),
      "Original queued task",
    ]);
    expect(f.requests.filter(({ method }) => method === "thread/queue/reorder")).toEqual([
      {
        method: "thread/queue/reorder",
        params: { threadId, queuedSubmissionIds: ["queued-2", queuedId] },
      },
    ]);
    expect(f.requests.filter(({ method }) => method === "thread/queue/start")).toEqual([
      { method: "thread/queue/start", params: { threadId, queuedSubmissionId: "queued-2" } },
    ]);
    expect(f.queued).toEqual([]);
  });

  it.each([
    ["awaiting-approval", "approvals", "approveRequest"],
    ["waiting-input", "questions", "questionRequest"],
  ] as const)(
    "keeps a managed Codex turn %s when a verified continuation reopens the request",
    async (status, field, request) => {
      const f = await fixture();
      const live = { operation: "live", sessionId: f.sessionId, experimentalEnabled: true };
      f[request](41);
      await expect
        .poll(() => f.before.session(live))
        .toMatchObject({
          status,
          [field]: [{ requestId: 41, turnId: f.firstTurn }],
        });
      const recovery = await f.interruptWithinHost();
      await expect(recovery.resume()).resolves.toBe("continued");
      const resumed = await f.before.session(live);
      expect(resumed).toMatchObject({ status: "running", turnId: expect.any(String) });
      expect(resumed.turnId).not.toBe(f.firstTurn);
      expect(f.nativeRuns[1]).toContain(
        "If it was waiting for approval or an answer, ask again and wait for the user.",
      );
      expect(f.nativeRuns[1]).toContain("Do not assume a decision.");
      f[request](42);
      await expect
        .poll(() => f.before.session(live))
        .toMatchObject({
          status,
          [field]: [{ requestId: 42, turnId: resumed.turnId, supported: true }],
        });
      expect(f.runSettings[1]).toEqual(f.runSettings[0]);
      expect(f.requests.filter(({ method }) => method.startsWith("response"))).toEqual([]);
    },
  );

  it("does not continue a Worker the user already stopped before the update", async () => {
    const f = await fixture();
    const lead = await f.assignLead();
    await expect(
      f.before.control(f.sessionId, "stop", { turnId: f.firstTurn }),
    ).resolves.toMatchObject({
      accepted: true,
    });
    await vi.waitFor(() =>
      expect(lead.report.mock.calls.map(([, , text]) => text)).toEqual([
        expect.stringContaining("the user stopped its turn directly"),
        expect.stringContaining("turn ended: cancelled"),
      ]),
    );
    await f.before.update();

    const after = await f.boot();
    after.backend.activateQuitWork();
    await expect(after.rpc(RUNTIME_METHODS.quitWorkList)).resolves.toEqual([]);
    expect(f.nativeRuns).toEqual(["Original task"]);
    expect(f.requests.filter(({ method }) => method === "turn/interrupt")).toHaveLength(1);
    expect(lead.report).toHaveBeenCalledTimes(2);
  });

  it("keeps a saved quit report for a paused Codex lead until delegation resumes", async () => {
    const f = await fixture();
    const lead = await f.assignLead();
    await f.before.session(
      { operation: "lead-pause", sessionId: lead.lead, deviceId: lead.leadDevice },
      "claude-code",
    );
    const after = await recoverQuitReport(f);
    const status = () =>
      after.session(
        { operation: "lead-status", sessionId: lead.lead, deviceId: lead.leadDevice },
        "claude-code",
      );
    await vi.waitFor(async () =>
      expect(await status()).toMatchObject({
        lead: { paused: true, reason: "user-paused", pendingReports: 1 },
      }),
    );
    expect(lead.report).not.toHaveBeenCalled();
    const resumed = await after.session(
      { operation: "lead-resume", sessionId: lead.lead, deviceId: lead.leadDevice },
      "claude-code",
    );
    expect(resumed).toMatchObject({
      capable: true,
      eligibility: expect.any(Object),
      hostNow: expect.any(Number),
      resumeOutcome: "applied",
      lead: {
        workers: [expect.objectContaining({ sessionId: f.sessionId })],
        pendingReports: expect.any(Number),
      },
    });
    expect(resumed.lead).not.toHaveProperty("reportDeliveries");
    expect(resumed.lead).not.toHaveProperty("lanes");
    await vi.waitFor(() =>
      expect(lead.report).toHaveBeenCalledExactlyOnceWith(
        lead.lead,
        lead.leadDevice,
        expect.stringContaining("did not start a continuation"),
        expect.any(Function),
        expect.stringMatching(/^[a-f0-9-]{36}$/),
        undefined,
        false,
      ),
    );
    expect(await status()).toMatchObject({ lead: { paused: false, reason: null } });
  });

  it("keeps cross-workspace report totals in the authorized Lead HTTP view", async () => {
    let hub: ConversationHub | undefined;
    const f = await fixture({ notify: (method, params) => hub?.notification(method, params) });
    const lead = await f.assignLead("lead-only-workspace");
    const deviceId = "fixture-revoked-device";
    const resume = { operation: "lead-resume", sessionId: lead.lead, deviceId };
    await f.before.session(
      {
        ...resume,
        authorizedWorkspaceIds: [lead.workspaceId, "workspace"],
      },
      "claude-code",
    );
    await f.before.session({ ...resume, operation: "lead-pause" }, "claude-code");
    const after = await recoverQuitReport(f);
    await after.rpc(RUNTIME_METHODS.claudeManaged, {
      operation: "schedule-invalidate",
      deviceId,
    });

    const listener = createServer();
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const port = (listener.address() as { port: number }).port;
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    hub = new ConversationHub((method, params) => after.rpc(method, params as Body));
    const service = new WebAccessService({
      dataDir: join(f.data, "web"),
      staticDir: f.data,
      conversationHub: hub,
      runtimeRequest: (params) => after.rpc(RUNTIME_METHODS.webRequest, params as Body),
      sessionRequest: (params) => after.rpc(RUNTIME_METHODS.sessionRequest, params),
      claudeManagedRequest: (params) => after.rpc(RUNTIME_METHODS.claudeManaged, params as Body),
      managedRequest: (params) => after.rpc(RUNTIME_METHODS.codexManaged, params as Body),
      verifiedClaudeManaged: true,
      workspaceRequest: async () => [
        { id: lead.workspaceId, name: "Lead workspace", path: lead.workspace },
        { id: "workspace", name: "Worker workspace", path: f.workspace },
      ],
    });
    cleanups.push(() => service.shutdown());
    await service.initialize();
    await service.request({
      operation: "configure",
      enabled: true,
      port,
      externalOrigin: "",
      experimentalEnabled: true,
      allowedWorkspaceIds: [lead.workspaceId],
    });
    const origin = `http://127.0.0.1:${port}`;
    const url = `${origin}/api/web/v1`;
    const headers = { Origin: origin, "X-AgentKib-Protocol": "2" };
    const browser = async () => {
      const access = await fetch(`${url}/access`, { headers });
      const Cookie = access.headers.getSetCookie()[0]!.split(";")[0]!;
      const { csrfToken } = await access.json();
      return { ...headers, Cookie, "X-CSRF-Token": csrfToken };
    };
    const restricted = await browser();
    await approveLegacyBrowser(service, restricted.Cookie);
    const full = await browser();
    const pairing = await service.request({ operation: "generate-code" });
    const paired = await fetch(`${url}/pair`, {
      method: "POST",
      headers: { ...full, "Content-Type": "application/json" },
      body: JSON.stringify({ code: pairing.code!.value, name: "Full Lead viewer" }),
    });
    expect(paired.status).toBe(200);
    expect(await paired.json()).toMatchObject({
      status: "approved",
      device: { accessMode: "full" },
    });

    const query = `sessionId=${lead.lead}`;
    const overview = async (device: typeof full) => {
      const response = await fetch(`${url}/managed/project-agent?${query}`, { headers: device });
      expect(response.status).toBe(200);
      return response.json();
    };
    const expectScopedReports = async () => {
      expect(await overview(full)).toMatchObject({
        lead: {
          pendingReports: 1,
          reason: "authorization-changed",
          workers: [expect.objectContaining({ sessionId: f.sessionId })],
        },
      });
      expect(await overview(restricted)).toMatchObject({
        lead: { workers: [], pendingReports: 0 },
      });
    };
    await expectScopedReports();

    const stream = await fetch(`${url}/stream?${query}&protocolVersion=2`, { headers: restricted });
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    try {
      const ready = Promise.withResolvers<void>();
      const diagnostics = Promise.withResolvers<Body>();
      let receivedSnapshot = false;
      let unavailable: string | undefined;
      const parser = new SseParser((event, data) => {
        if (event === "unavailable") unavailable = data;
        if (event === "session-ready") ready.resolve();
        if (event !== "session-event") return;
        const frame = JSON.parse(data) as SessionStreamEvent;
        if (frame.type === "snapshot") receivedSnapshot = true;
        const diagnostic = frame.payload.queuePauseDiagnostic as Body | undefined;
        if (frame.type === "invalidate" && diagnostic) diagnostics.resolve(diagnostic);
      });
      const decoder = new TextDecoder();
      const consume = (async () => {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          parser.push(decoder.decode(next.value, { stream: true }));
        }
        throw new Error("Lead event stream closed" + (unavailable ? ": " + unavailable : ""));
      })();
      await Promise.race([ready.promise, consume]);
      expect(receivedSnapshot).toBe(true);
      expect(await after.session(resume, "claude-code")).toMatchObject({
        resumeOutcome: "blocked",
        reason: "authorization-changed",
      });
      expect(await Promise.race([diagnostics.promise, consume])).toMatchObject({
        scope: "lead",
        reason: "authorization-changed",
        queueRevision: expect.any(Number),
        pendingReports: null,
        resumeOutcome: "blocked",
      });
      await expectScopedReports();
    } finally {
      await reader.cancel();
    }
  });

  it("returns Codex queue pause and resume receipts on replay without publishing stale diagnostics", async () => {
    const notify = vi.fn<(method: string, params: unknown) => void>();
    const f = await fixture({ notify });
    const { subscriptionId } = await f.before.rpc(RUNTIME_METHODS.sessionsSubscribe, {
      sessionId: f.sessionId,
    });
    const diagnostics = () =>
      notify.mock.calls.flatMap(([method, params]) => {
        if (method !== SESSION_EVENT_NOTIFICATION) return [];
        const frame = params as SessionStreamEvent;
        return frame.subscriptionId === subscriptionId &&
          frame.type === "invalidate" &&
          frame.payload.queuePauseDiagnostic
          ? [frame.payload.queuePauseDiagnostic]
          : [];
      });

    const command = async (operation: "queue-pause" | "queue-resume") => {
      const live = await f.before.session({ operation: "live", sessionId: f.sessionId });
      const request = {
        operation,
        sessionId: f.sessionId,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
      };
      return { request, result: await f.before.session(request) };
    };
    const durableQueue = () => ({
      states: withManagedLedgerReader(f.data, (database) =>
        database
          .prepare("SELECT session_id,record FROM claude_host_states ORDER BY session_id")
          .all(),
      ),
      wal: createHash("sha256")
        .update(readFileSync(managedLedgerPath(f.data) + "-wal"))
        .digest("hex"),
    });
    const queue = () => f.before.session({ operation: "queue-list", sessionId: f.sessionId });
    const replay = async (
      receipt: Awaited<ReturnType<typeof command>>,
      paused: boolean,
      reason: string | null,
    ) => {
      const count = diagnostics().length;
      const state = durableQueue();
      const runs = [...f.nativeRuns];
      expect(await f.before.session(receipt.request)).toEqual(receipt.result);
      expect(await queue()).toMatchObject({ paused, reason });
      expect(durableQueue()).toEqual(state);
      expect(f.nativeRuns).toEqual(runs);
      expect.soft(diagnostics()).toHaveLength(count);
    };

    try {
      await f.before.control(f.sessionId, "queue-add", { text: "Still queued" });
      const paused = await command("queue-pause");
      const resumed = await command("queue-resume");
      expect(diagnostics()).toMatchObject([
        { scope: "provider", resumeOutcome: "held", queueRevision: expect.any(Number) },
        { scope: "provider", resumeOutcome: "applied", queueRevision: expect.any(Number) },
      ]);
      await replay(paused, false, null);
      await command("queue-pause");
      expect(diagnostics().at(-1)).toMatchObject({
        scope: "provider",
        reason: "user-paused",
        resumeOutcome: "held",
      });
      await replay(resumed, true, "user-paused");
    } finally {
      await f.before.rpc(RUNTIME_METHODS.sessionsUnsubscribe, { subscriptionId });
    }
  });

  it("requires fresh workspace authorization before resuming a revoked Lead", async () => {
    const f = await fixture();
    const { lead } = await f.assignLead();
    const published = vi.spyOn(SessionStreamHub.prototype, "publish");
    const deviceId = "paired-device";
    const resume = { operation: "lead-resume", sessionId: lead, deviceId };
    const authorizedWorkspaceIds = ["workspace"];
    await f.before.session({ ...resume, authorizedWorkspaceIds }, "claude-code");
    await f.before.rpc(RUNTIME_METHODS.claudeManaged, {
      operation: "schedule-invalidate",
      deviceId,
    });
    const status = () => f.before.session({ ...resume, operation: "lead-status" }, "claude-code");
    const paused = { lead: { paused: true, reason: "authorization-changed" } };
    expect(await status()).toMatchObject(paused);
    expect(await f.before.session(resume, "claude-code")).toMatchObject({
      ...paused,
      resumeOutcome: "blocked",
      reason: "authorization-changed",
      recovery: "reauthorize",
    });
    expect(await status()).toMatchObject(paused);
    expect(published).toHaveBeenCalledWith(lead, "invalidate", {
      domains: [],
      queuePauseDiagnostic: {
        scope: "lead",
        reason: "authorization-changed",
        source: "authorization",
        queueRevision: expect.any(Number),
        pendingReports: null,
        resumeOutcome: "blocked",
      },
    });
    expect(
      await f.before.session({ ...resume, authorizedWorkspaceIds }, "claude-code"),
    ).toMatchObject({
      resumeOutcome: "applied",
      lead: { paused: false, reason: null },
    });
  });

  it.each([
    "authorization",
    "pause ABA",
    "stop policy",
    "scope ABA",
    "managed workspace ABA",
    "managed workspace ABA during reauthorization",
    "managed release ABA",
    "managed native owner disappears",
    "registration",
    "runtime",
    "caller",
    "caller during admission",
  ] as const)(
    "rejects a guarded Lead resume after %s changes without touching the paused registry row",
    async (changed) => {
      const f = await fixture({ affiliationOwner: true });
      const { lead: sessionId, leadDevice } = await f.assignLead();
      let client = f.before;
      const owner = { sessionId, deviceId: leadDevice };
      const paired = {
        sessionId,
        deviceId: "paired-resume-device",
        authorizedWorkspaceIds: ["workspace"],
        resumeAuthorizationEpoch: "paired-grant-generation",
        resumeAuthorizationExpiresAt: Date.now() + 60_000,
        resumeMayDelegateApprovals: false,
      };
      const reauthorizing = changed === "managed workspace ABA during reauthorization";
      const actor =
        changed === "authorization" || reauthorizing || changed.startsWith("caller")
          ? paired
          : owner;
      const status = () => client.session({ ...actor, operation: "lead-status" }, "claude-code");
      const pause = (input: Body = {}, subject: Body = actor) =>
        client.session({ ...subject, ...input, operation: "lead-pause" }, "claude-code");
      const write = (operation: string, proof: Body, subject: Body = actor) =>
        client.backend.handleAsync({
          jsonrpc: "2.0",
          id: randomUUID(),
          method: RUNTIME_METHODS.sessionRequest,
          params: {
            host: {
              request: {
                resumeAuthorizationDispatchUntil: Date.now() + 2_000,
                ...subject,
                operation,
                ...proof,
              },
              target: "claude-code",
            },
          },
        });
      const raw = () =>
        withManagedLedgerReader(
          f.data,
          (db) =>
            db.prepare("SELECT record FROM orchestration_leads WHERE session_id=?").get(sessionId)
              ?.record,
        );
      const readGuard = async () => {
        const response = await status();
        expect(response).toMatchObject({
          resumeGuardVersion: 1,
          lead: {
            sessionId,
            resumeGuard: { version: 1, pauseId: expect.any(String), context: expect.any(String) },
          },
        });
        const { pauseId, context } = (response.lead as Body).resumeGuard as Body;
        return { expectedPauseId: pauseId, expectedContext: context };
      };
      if (changed === "authorization" || reauthorizing)
        await client.session({ ...paired, operation: "lead-resume" }, "claude-code");
      await pause({ ...(changed === "stop policy" && { resumeOnMessage: true }) });
      if (reauthorizing) {
        await client.rpc(RUNTIME_METHODS.claudeManaged, {
          operation: "schedule-invalidate",
          deviceId: paired.deviceId,
        });
        expect(await status()).toMatchObject({
          lead: { paused: true, reason: "authorization-changed" },
        });
      }
      const observed = await readGuard();
      if (changed === "authorization" || changed === "caller") {
        await client.rpc(RUNTIME_METHODS.claudeManaged, {
          operation: "schedule-invalidate",
          deviceId: paired.deviceId,
        });
        expect(await status()).toMatchObject({
          lead: {
            paused: true,
            reason: changed === "authorization" ? "authorization-changed" : "user-paused",
          },
        });
      } else if (changed === "pause ABA") {
        expect(await write("lead-resume-if-paused", observed)).toMatchObject({
          result: { resumeOutcome: "applied" },
        });
        await pause();
      } else if (changed === "stop policy") {
        await pause();
      } else if (changed === "scope ABA") {
        for (const maxAutoTurns of [17, 25])
          await client.session(
            { ...owner, operation: "lead-update", scope: { maxAutoTurns } },
            "claude-code",
          );
      } else if (
        changed === "managed workspace ABA" ||
        reauthorizing ||
        changed === "managed release ABA" ||
        changed === "managed native owner disappears"
      ) {
        const record = readManagedRecord(f.data, sessionId);
        if (!record || typeof record.native_id !== "string")
          throw new Error("Expected an unindexed Codex Lead");
        const store = new BackendStore(join(f.data, "agentkib.db"));
        try {
          expect(store.sessions.get(sessionId)).toBeNull();
          if (changed === "managed workspace ABA" || reauthorizing) {
            const moved = f.workspace + "-moved";
            mkdirSync(moved);
            store.sql.run(
              "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
              "moved",
              moved,
              "Temporary workspace",
              "healthy",
              "2026-11-20T00:00:00Z",
            );
            saveManagedRecord(f.data, { ...record, workspace_id: "moved", workspace: moved });
            expect(readManagedRecord(f.data, sessionId)?.workspace_id).toBe("moved");
            saveManagedRecord(f.data, record);
          } else if (changed === "managed release ABA") {
            saveManagedRecord(f.data, { ...record, released: true });
            expect(readManagedRecord(f.data, sessionId)?.released).toBe(true);
            saveManagedRecord(f.data, record);
          } else {
            const alias = "other-managed-owner";
            saveManagedRecord(f.data, {
              ...record,
              id: alias,
              native_id: record.native_id.toUpperCase(),
            });
            expect(readManagedRecord(f.data, alias)).toBeTruthy();
            deleteManagedSessionRecord(f.data, alias);
            expect(readManagedRecord(f.data, alias)).toBeNull();
          }
          expect(readManagedRecord(f.data, sessionId)).toEqual(record);
        } finally {
          store.close();
        }
      } else if (changed === "registration") {
        await client.session({ ...owner, operation: "lead-release" }, "claude-code");
        await f.assignLead();
        await pause();
      } else if (changed === "runtime") {
        await client.update();
        client = await f.boot();
      }
      const before = raw();
      const nativeRuns = [...f.nativeRuns];
      const recover = reauthorizing ? "lead-reauthorize-if-paused" : "lead-resume-if-paused";
      const waitForRefusal = async () => {
        if (changed !== "caller during admission") return write(recover, observed);
        let entered!: () => void;
        let proceed!: () => void;
        const started = new Promise<void>((resolve) => (entered = resolve));
        const release = new Promise<void>((resolve) => (proceed = resolve));
        const readiness = WebReadRequests.prototype.codexLeadReadiness;
        vi.spyOn(WebReadRequests.prototype, "codexLeadReadiness").mockImplementationOnce(
          async function (this: WebReadRequests, id) {
            entered();
            await release;
            return readiness.call(this, id);
          },
        );
        const pending = write("lead-resume-if-paused", observed);
        try {
          await started;
          await client.rpc(RUNTIME_METHODS.claudeManaged, {
            operation: "schedule-invalidate",
            deviceId: paired.deviceId,
          });
        } finally {
          proceed();
        }
        return pending;
      };
      const refused = await waitForRefusal();
      expect(refused.error?.data).toMatchObject({
        reason: changed === "caller during admission" ? "access_changed" : "stale_state",
      });
      expect(raw()).toEqual(before);
      expect(f.nativeRuns).toEqual(nativeRuns);
      const fresh = await readGuard();
      if (changed === "authorization") {
        expect((await write("lead-resume-if-paused", fresh)).error?.data).toMatchObject({
          reason: "stale_state",
        });
        const { authorizedWorkspaceIds: _, ...unverified } = paired;
        expect(
          (await write("lead-reauthorize-if-paused", fresh, unverified)).error?.data,
        ).toMatchObject({
          reason: "workspace_not_authorized",
        });
        expect(raw()).toEqual(before);
      }
      expect(
        await write(changed === "authorization" ? "lead-reauthorize-if-paused" : recover, fresh),
      ).toMatchObject({
        result: { resumeOutcome: "applied" },
      });
    },
  );

  it("consumes a guarded Lead pause only once across two devices after an incidental report", async () => {
    const f = await fixture({ affiliationOwner: true });
    const lead = await f.assignLead();
    const owner = { sessionId: lead.lead, deviceId: lead.leadDevice };
    const paired = {
      sessionId: lead.lead,
      deviceId: "paired-resume-device",
      authorizedWorkspaceIds: ["workspace"],
      resumeAuthorizationEpoch: "current-pairing",
      resumeAuthorizationExpiresAt: Date.now() + 60_000,
      resumeMayDelegateApprovals: false,
    };
    const status = (actor: Body) =>
      f.before.session({ ...actor, operation: "lead-status" }, "claude-code");
    const proof = (value: Body) => {
      const { pauseId, context } = (value.lead as Body).resumeGuard as Body;
      return { expectedPauseId: pauseId, expectedContext: context };
    };
    const resume = (actor: Body, evidence: Body) =>
      f.before.backend.handleAsync({
        jsonrpc: "2.0",
        id: randomUUID(),
        method: RUNTIME_METHODS.sessionRequest,
        params: {
          host: {
            target: "claude-code",
            request: {
              resumeAuthorizationDispatchUntil: Date.now() + 2_000,
              ...actor,
              ...evidence,
              operation: "lead-resume-if-paused",
            },
          },
        },
      });
    await f.before.session({ ...owner, operation: "lead-pause" }, "claude-code");
    const observed = await status(owner);
    const pairedProof = proof(await status(paired));
    expect(pairedProof.expectedPauseId).toBe(proof(observed).expectedPauseId);
    expect(pairedProof.expectedContext).not.toBe(proof(observed).expectedContext);
    expect((await status({ ...owner, deviceId: paired.deviceId })).lead).not.toHaveProperty(
      "resumeGuard",
    );

    f.finish();
    await vi.waitFor(async () =>
      expect((await status(owner)).lead).toMatchObject({
        paused: true,
        pendingReports: 1,
        resumeGuard: (observed.lead as Body).resumeGuard,
      }),
    );
    expect(lead.report).not.toHaveBeenCalled();
    const wrongCaller = await resume(paired, proof(observed));
    expect(wrongCaller.error?.data).toMatchObject({ reason: "stale_state" });
    const expired = { ...paired, resumeAuthorizationExpiresAt: Date.now() - 1 };
    expect((await status(expired)).lead).not.toHaveProperty("resumeGuard");
    expect((await resume(expired, pairedProof)).error?.data).toMatchObject({
      reason: "access_ended",
    });
    expect(
      (await resume({ ...paired, resumeAuthorizationDispatchUntil: Date.now() - 1 }, pairedProof))
        .error?.data,
    ).toMatchObject({
      reason: "stale_state",
    });
    expect(
      (await resume({ ...paired, resumeAuthorizationExpiresAt: Date.now() + 120_000 }, pairedProof))
        .error?.data,
    ).toMatchObject({
      reason: "stale_state",
    });
    const contenders = await Promise.all([
      resume(owner, proof(observed)),
      resume(paired, pairedProof),
    ]);
    expect(
      contenders.filter(({ result }) => (result as Body)?.resumeOutcome === "applied"),
    ).toHaveLength(1);
    expect(contenders.flatMap(({ error }) => error?.data ?? [])).toEqual([
      expect.objectContaining({ reason: "stale_state" }),
    ]);
    expect((await status(owner)).lead).toMatchObject({ paused: false, reason: null });
  });

  it.each(["missing", "invalid"] as const)(
    "does not grant or recreate a %s pause observation on Lead status",
    async (damage) => {
      const f = await fixture({ affiliationOwner: true });
      const { lead: sessionId, leadDevice: deviceId } = await f.assignLead();
      const owner = { sessionId, deviceId };
      await f.before.session({ ...owner, operation: "lead-pause" }, "claude-code");
      const status = () => f.before.session({ ...owner, operation: "lead-status" }, "claude-code");
      const { pauseId, context } = ((await status()).lead as Body).resumeGuard as Body;
      const db = new DatabaseSync(managedLedgerPath(f.data));
      try {
        const gate = db.prepare("SELECT * FROM lead_report_submit_gates WHERE session_id=?");
        const change =
          damage === "missing"
            ? "DELETE FROM lead_report_submit_gates WHERE session_id=?"
            : "UPDATE lead_report_submit_gates SET registration_id='invalid' WHERE session_id=?";
        db.prepare(change).run(sessionId);
        const oldRow = gate.get(sessionId);
        const response = await status();
        expect(response).toMatchObject({ resumeGuardVersion: 1, lead: { paused: true } });
        expect(response.lead).not.toHaveProperty("resumeGuard");
        expect(gate.get(sessionId)).toEqual(oldRow);
        const refused = await f.before.backend.handleAsync({
          jsonrpc: "2.0",
          id: randomUUID(),
          method: RUNTIME_METHODS.sessionRequest,
          params: {
            host: {
              target: "claude-code",
              request: {
                ...owner,
                operation: "lead-resume-if-paused",
                expectedPauseId: pauseId,
                expectedContext: context,
              },
            },
          },
        });
        expect(refused.error?.data).toMatchObject({ reason: "stale_state" });
        expect(gate.get(sessionId)).toEqual(oldRow);
      } finally {
        db.close();
      }
    },
  );

  it("seeds a persisted pre-gate manual Lead pause only on trusted runtime startup", async () => {
    const f = await fixture({ affiliationOwner: true });
    const { lead: sessionId, leadDevice: deviceId } = await f.assignLead();
    const owner = { sessionId, deviceId };
    await f.before.session({ ...owner, operation: "lead-pause" }, "claude-code");
    await f.before.update();
    const ledger = new DatabaseSync(managedLedgerPath(f.data));
    let registered: unknown;
    try {
      registered = ledger
        .prepare("SELECT record FROM orchestration_leads WHERE session_id=?")
        .get(sessionId)?.record;
      ledger.prepare("DELETE FROM lead_report_submit_gates WHERE session_id=?").run(sessionId);
    } finally {
      ledger.close();
    }

    const after = await f.boot();
    const observed = await after.session({ ...owner, operation: "lead-status" }, "claude-code");
    expect(observed).toMatchObject({
      resumeGuardVersion: 1,
      lead: {
        paused: true,
        reason: "user-paused",
        resumeGuard: { version: 1, pauseId: expect.any(String) },
      },
    });
    expect(
      withManagedLedgerReader(
        f.data,
        (db) =>
          db.prepare("SELECT record FROM orchestration_leads WHERE session_id=?").get(sessionId)
            ?.record,
      ),
    ).toEqual(registered);
    const { pauseId, context } = (observed.lead as { resumeGuard: Body }).resumeGuard;
    expect(
      await after.session(
        {
          ...owner,
          operation: "lead-resume-if-paused",
          expectedPauseId: pauseId,
          expectedContext: context,
        },
        "claude-code",
      ),
    ).toMatchObject({ resumeOutcome: "applied" });
  });

  it.each([
    ["quit", "account-a"],
    ["upgrade during a long turn", "account-b"],
    ["upgrade from 0.36.1 during a long turn", "account-a"],
  ] as const)(
    "keeps the original task and native FIFO after %s without previous account evidence (%s)",
    async (exit, oldAccount) => {
      const f = await fixture({ account: oldAccount });
      if (exit !== "quit") f.appendLongTurnOutput();
      await f.enqueueNativeBeforeUpgrade("First queued");
      await f.enqueueNativeBeforeUpgrade("Second queued");
      const originalQueue = structuredClone(f.queued);
      const preview = await f.before.preview();
      expect(preview.work).toContainEqual(
        expect.objectContaining({ agent: "codex", resumable: true }),
      );
      if (exit === "quit") await f.before.quit(preview.ticket);
      else await f.before.update();
      const journalFile = join(f.data, "quit-work.json");
      const journal = JSON.parse(readFileSync(journalFile, "utf8")) as {
        entries: Array<{
          id: string;
          phase: string;
          reason?: string;
          upgrade?: true;
          evidence: { manualOnly?: true; history: string | null };
        }>;
      };
      const entry = journal.entries[0]!;
      const { id } = entry;
      expect(entry).toMatchObject({
        phase: "manual",
        evidence: { manualOnly: true, history: expect.any(String) },
      });
      // Use the initial V1 phase and optional history field.
      entry.phase = "pending";
      delete entry.reason;
      delete entry.evidence.manualOnly;
      if (exit === "upgrade from 0.36.1 during a long turn") {
        expect(entry.upgrade).toBe(true);
        entry.evidence.history = null;
      }
      writeFileSync(journalFile, JSON.stringify(journal));
      expect(f.requests.filter((call) => call.method === "turn/interrupt")).toEqual([
        { method: "turn/interrupt", params: { threadId, turnId: f.firstTurn } },
      ]);
      const beforeOpen = f.requests.length;
      const claimed = vi.fn();
      const ready = CodexQuitRecovery.prototype.ready;
      vi.spyOn(CodexQuitRecovery.prototype, "ready").mockImplementation(function (
        this: CodexQuitRecovery,
        ...args
      ) {
        const { entries } = JSON.parse(readFileSync(journalFile, "utf8"));
        if (entries.some((entry: Body) => entry.id === id && entry.phase === "claimed")) claimed();
        return ready.apply(this, args);
      });
      const readAccount = vi.fn(() => chatgptAccount("account-b", "routing-b"));
      f.setAccountRead(readAccount);
      for (let boot = 0; boot < 2; boot++) {
        const after = await f.boot();
        after.backend.activateQuitWork();
        await expect(after.rpc(RUNTIME_METHODS.quitWorkList)).resolves.toEqual(
          openForModelConfirmation(f, id),
        );
        await expect(after.rpc(RUNTIME_METHODS.quitWorkResume, { id })).resolves.toEqual({
          outcome: "manual-required",
          reason: "model-unverified",
        });
        expect(readControlReceipt(f.data, { requestId: id, deviceId })).toMatchObject({
          found: false,
        });
        expect(JSON.parse(readFileSync(journalFile, "utf8")).entries).toMatchObject([
          { id, phase: "manual", evidence: { manualOnly: true }, reason: "model-unverified" },
        ]);
        expect(nativeWrites(f.requests.slice(beforeOpen))).toEqual([]);
        expect(f.queued).toEqual(originalQueue);
        expect(f.nativeRuns).toEqual(["Original task"]);
        expect(f.follower).not.toHaveBeenCalled();
        await after.backend.closeAsync();
      }
      expect(claimed).not.toHaveBeenCalled();
      expect(readAccount).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["upgrade with native FIFO", true, true],
    ["ordinary quit with native FIFO", false, true],
    ["upgrade with no native FIFO", true, false],
  ] as const)(
    "resumes the original witnessed request after %s",
    async (_label, upgrade, withQueue) => {
      const f = await fixture({ account: "witnessed-account", routing: "stable-workspace" });
      if (withQueue) {
        await f.enqueueNativeBeforeUpgrade("First witnessed queued item");
        await f.enqueueNativeBeforeUpgrade("Second witnessed queued item");
      }
      const queued = structuredClone(f.queued);
      const journal = join(f.data, "quit-work.json");
      journalProbe.file = journal;
      if (upgrade) await f.before.update();
      else await f.before.quit((await f.before.preview()).ticket);

      const text = readFileSync(journal, "utf8");
      const [entry] = JSON.parse(text).entries;
      expect(entry).toMatchObject({
        phase: "manual",
        reason: "model-unverified",
        evidence: { manualOnly: true, history: expect.any(String) },
        sourceWitness: { version: 1, digest: expect.stringMatching(/^[a-f0-9]{64}$/) },
      });
      expect(text).not.toMatch(
        /witnessed-account|stable-workspace|fixture@example|backend-api|Original task/,
      );
      const before = f.requests.length;
      const after = await f.boot();
      after.backend.activateQuitWork();
      expect(await after.rpc(RUNTIME_METHODS.quitWorkList)).toEqual([]);
      expect(readControlReceipt(f.data, { requestId: entry.id, deviceId })).toMatchObject({
        found: true,
        status: "accepted",
        sessionId: f.sessionId,
      });
      const writes = nativeWrites(f.requests.slice(before));
      expect(writes.map(({ method }) => method)).toEqual(
        withQueue
          ? ["thread/resume", "thread/queue/add", "thread/queue/reorder", "thread/queue/start"]
          : ["thread/resume", "turn/start"],
      );
      expect(writes[1]?.params).toHaveProperty("clientUserMessageId", entry.id);
      if (withQueue)
        expect(writes[2]?.params).toHaveProperty("queuedSubmissionIds", [
          "queued-3",
          ...queued.map(({ id }) => id),
        ]);
      expect(f.queued).toEqual(queued);
      const [settled] = JSON.parse(readFileSync(journal, "utf8")).entries;
      expect(settled).toMatchObject({ id: entry.id, phase: "continued" });
      expect(settled).not.toHaveProperty("sourceWitness");
      expect(journalProbe.observed.filter(({ id }) => id === entry.id)).toEqual([
        { id: entry.id, phase: "manual", sourceWitness: true, history: true },
        { id: entry.id, phase: "claimed", sourceWitness: false, history: true },
        { id: entry.id, phase: "continued", sourceWitness: false, history: true },
      ]);
      f.finish();
      if (withQueue) {
        f.finish();
        f.finish();
        expect(f.nativeRuns.slice(-2)).toEqual([
          "First witnessed queued item",
          "Second witnessed queued item",
        ]);
      }
      await after.backend.closeAsync();
      const count = f.requests.length;
      const again = await f.boot();
      again.backend.activateQuitWork();
      expect(await again.rpc(RUNTIME_METHODS.quitWorkList)).toEqual([]);
      expect(nativeWrites(f.requests.slice(count))).toEqual([]);
    },
  );

  it.each([false, true])(
    "rechecks the original Worker assignment before witnessed continuation (delegation paused: %s)",
    async (paused) => {
      const f = await fixture({ account: "account-a", routing: "routing-a" });
      const lead = await f.assignLead();
      if (paused) {
        await f.before.session(
          { operation: "lead-pause", sessionId: lead.lead, deviceId: lead.leadDevice },
          "claude-code",
        );
      }
      await f.before.update();
      const [entry] = JSON.parse(readFileSync(join(f.data, "quit-work.json"), "utf8")).entries;
      expect(entry).toMatchObject({
        assignment: { leadId: lead.lead, laneId: expect.any(String) },
        sourceWitness: { version: 1 },
      });
      const before = f.requests.length;
      const after = await f.boot();
      after.backend.activateQuitWork();
      expect(await after.rpc(RUNTIME_METHODS.quitWorkList)).toEqual([]);
      expect(nativeWrites(f.requests.slice(before)).map(({ method }) => method)).toEqual(
        paused ? [] : ["thread/resume", "turn/start"],
      );
      const receipt = readControlReceipt(f.data, { requestId: entry.id, deviceId });
      if (paused) {
        expect(receipt).toMatchObject({ found: false });
        expect(lead.report).not.toHaveBeenCalled();
      } else {
        expect(receipt).toMatchObject({ status: "accepted", sessionId: f.sessionId });
        await vi.waitFor(() =>
          expect(lead.report.mock.calls.map(([, , text]) => text)).toEqual([
            expect.stringContaining("started a continuation"),
          ]),
        );
      }
    },
  );

  it.each([
    "different account",
    "different route",
    "missing route",
    "signed out",
    "different backend",
    "unlisted model",
    "other request number",
    "unknown witness version",
    "removed witness",
  ] as const)("keeps witnessed work manual when the evidence has %s", async (scenario) => {
    const f = await fixture({ account: "account-a", routing: "original-routing" });
    await f.enqueueNativeBeforeUpgrade("First queued");
    await f.enqueueNativeBeforeUpgrade("Second queued");
    const original = structuredClone(f.queued);
    await f.before.update();
    const journal = join(f.data, "quit-work.json");
    const saved = JSON.parse(readFileSync(journal, "utf8"));
    const [entry] = saved.entries;
    expect(entry.sourceWitness).toMatchObject({ version: 1 });
    if (scenario === "other request number") entry.id = randomUUID();
    if (scenario === "unknown witness version") entry.sourceWitness.version = 2;
    if (scenario === "removed witness") delete entry.sourceWitness;
    writeFileSync(journal, JSON.stringify(saved));
    if (scenario === "different account")
      f.setAccountRead(() => chatgptAccount("account-b", "original-routing"));
    if (scenario === "different route")
      f.setAccountRead(() => chatgptAccount("account-a", "other-routing"));
    if (scenario === "missing route") f.setAccountRead(() => chatgptAccount("account-a"));
    if (scenario === "signed out")
      f.setAccountRead(() => ({ account: null, requiresOpenaiAuth: true }));
    if (scenario === "different backend") f.changeModelBackend();
    if (scenario === "unlisted model") f.removeModelFromCatalog();

    const before = f.requests.length;
    const after = await f.boot();
    after.backend.activateQuitWork();
    expect(await after.rpc(RUNTIME_METHODS.quitWorkList)).toEqual(
      openForModelConfirmation(
        f,
        entry.id,
        scenario === "signed out" ? REMOTE_ERROR_CODES.accountUnavailable : undefined,
      ),
    );
    expect(nativeWrites(f.requests.slice(before))).toEqual([]);
    expect(f.queued).toEqual(original);
    expect(readControlReceipt(f.data, { requestId: entry.id, deviceId })).toMatchObject({
      found: false,
    });
    expect(JSON.parse(readFileSync(journal, "utf8")).entries[0]).toMatchObject({
      id: entry.id,
      phase: "manual",
    });
  });

  it("keeps the signed-out reason if a second witnessed account sample confirms logout", async () => {
    const f = await fixture({ account: "account-a", routing: "original-route" });
    await f.before.update();
    const [entry] = JSON.parse(readFileSync(join(f.data, "quit-work.json"), "utf8")).entries;
    expect(entry.sourceWitness).toMatchObject({ version: 1 });
    let sampled = 0;
    f.setAccountRead(() =>
      ++sampled === 1
        ? chatgptAccount("account-a", "original-route")
        : { account: null, requiresOpenaiAuth: true },
    );
    const before = f.requests.length;
    const after = await f.boot();
    after.backend.activateQuitWork();
    expect(await after.rpc(RUNTIME_METHODS.quitWorkList)).toEqual(
      openForModelConfirmation(f, entry.id, REMOTE_ERROR_CODES.accountUnavailable),
    );
    expect(sampled).toBeGreaterThanOrEqual(2);
    expect(nativeWrites(f.requests.slice(before))).toEqual([]);
    expect(readControlReceipt(f.data, { requestId: entry.id, deviceId })).toMatchObject({
      found: false,
    });
  });

  it.each([
    ["model/list", false, "model-unverified"],
    ["model/list", true, "model-unverified"],
    ["config/read", false, "model-unverified"],
    ["account/read", false, "account_unavailable"],
    ["collaborationMode/list", true, "native-collaboration-modes-unavailable"],
  ] as const)(
    "keeps witnessed work pending when %s fails (execution connection: %s)",
    async (method, afterClaim, reason) => {
      const plan = method === "collaborationMode/list";
      let enabled = false;
      let failures = 0;
      let phase: () => string;
      const f = await fixture({
        account: "account-a",
        routing: "original-route",
        plan,
        observeNativeRequest(observed) {
          if (!enabled || observed !== method || (phase() === "claimed") !== afterClaim) return;
          failures++;
          throw new CodexAppServerError({ code: -32603, message: "Synthetic read failure" });
        },
      });
      if (!plan) {
        await f.enqueueNativeBeforeUpgrade("First queued");
        await f.enqueueNativeBeforeUpgrade("Second queued");
      }
      const queue = structuredClone(f.queued);
      await f.before.update();
      const journal = join(f.data, "quit-work.json");
      const current = () => JSON.parse(readFileSync(journal, "utf8")).entries[0];
      phase = () => current().phase;
      const original = current();
      expect(original.sourceWitness).toMatchObject({ version: 1 });
      enabled = true;
      const before = f.requests.length;
      const after = await f.boot();
      after.backend.activateQuitWork();
      expect(await after.rpc(RUNTIME_METHODS.quitWorkList)).toEqual([
        {
          id: original.id,
          sessionId: f.sessionId,
          agent: "codex",
          title: expect.any(String),
          status: "interrupted",
          resumable: false,
          reason,
        },
      ]);
      expect(failures).toBeGreaterThan(0);
      expect(current()).toEqual(original);
      expect(readControlReceipt(f.data, { requestId: original.id, deviceId })).toMatchObject({
        found: false,
      });
      enabled = false;
      expect(await after.rpc(RUNTIME_METHODS.quitWorkResume, { id: original.id })).toEqual({
        outcome: "skipped",
        reason,
      });
      expect(await after.rpc(RUNTIME_METHODS.quitWorkList)).toHaveLength(1);
      expect(nativeWrites(f.requests.slice(before))).toEqual([]);
      expect(f.queued).toEqual(queue);

      await after.backend.closeAsync();
      const recovered = await f.boot();
      recovered.backend.activateQuitWork();
      expect(await recovered.rpc(RUNTIME_METHODS.quitWorkList)).toEqual([]);
      expect(readControlReceipt(f.data, { requestId: original.id, deviceId })).toMatchObject({
        status: "accepted",
      });
      expect(nativeWrites(f.requests.slice(before)).map(({ method }) => method)).toEqual(
        plan
          ? ["thread/resume", "turn/start"]
          : ["thread/resume", "thread/queue/add", "thread/queue/reorder", "thread/queue/start"],
      );
      expect(f.queued).toEqual(queue);
    },
  );

  it.each([
    "changed account before interrupt",
    "account notification before interrupt",
    "custom backend before first turn",
  ])("does not persist an origin when there is %s", async (scenario) => {
    const f = await fixture({
      account: "account-a",
      routing: "routing-a",
      ...(scenario === "custom backend before first turn" && { initialProvider: "custom" }),
    });
    if (scenario === "changed account before interrupt")
      f.setAccountRead(() => chatgptAccount("account-b", "routing-a"));
    if (scenario === "account notification before interrupt") f.notifyAccountUpdate();
    await f.before.update();
    const [entry] = JSON.parse(readFileSync(join(f.data, "quit-work.json"), "utf8")).entries;
    expect(entry).toMatchObject({
      phase: "manual",
      reason: "model-unverified",
      evidence: { manualOnly: true },
    });
    expect(entry).not.toHaveProperty("sourceWitness");
    const before = f.requests.length;
    const after = await f.boot();
    after.backend.activateQuitWork();
    expect(await after.rpc(RUNTIME_METHODS.quitWorkList)).toEqual(
      openForModelConfirmation(f, entry.id),
    );
    expect(nativeWrites(f.requests.slice(before))).toEqual([]);
  });

  it.each(["same-thread", "other-thread"] as const)(
    "only interrupts upgrade work with an attributable native turn (%s)",
    async (source) => {
      const f = await fixture({ account: "account-a", routing: "routing-a" });
      const turn = randomUUID();
      f.notifyNativeTurn(turn, source === "same-thread" ? threadId : randomUUID());
      const live = await f.before.session({
        operation: "live",
        sessionId: f.sessionId,
        experimentalEnabled: true,
      });
      expect(live).toMatchObject({ turnId: source === "same-thread" ? turn : f.firstTurn });
      const before = f.requests.length;
      await f.before.update();
      expect(f.requests.slice(before).filter(({ method }) => method === "turn/interrupt")).toEqual(
        source === "same-thread"
          ? []
          : [{ method: "turn/interrupt", params: { threadId, turnId: f.firstTurn } }],
      );
    },
  );

  it.each(["stable", "other-thread", "target-round-trip"] as const)(
    "preserves the original upgrade work without minting a witness from a changed native target (%s)",
    async (change) => {
      const f = await fixture({ account: "account-a", routing: "routing-a" });
      if (change !== "stable") {
        f.notifyNativeModel("other-model", change === "other-thread" ? randomUUID() : threadId);
        if (change === "target-round-trip") f.notifyNativeModel(model, threadId);
      }
      await f.before.update();
      const [entry] = JSON.parse(readFileSync(join(f.data, "quit-work.json"), "utf8")).entries;
      expect(entry).toMatchObject({ phase: "manual", evidence: { manualOnly: true } });
      if (change === "target-round-trip") expect(entry).not.toHaveProperty("sourceWitness");
      else expect(entry.sourceWitness).toMatchObject({ version: 1 });
      const from = f.requests.length;
      const after = await f.boot();
      after.backend.activateQuitWork();
      expect(await after.rpc(RUNTIME_METHODS.quitWorkList)).toEqual(
        change === "target-round-trip" ? openForModelConfirmation(f, entry.id) : [],
      );
      expect(nativeWrites(f.requests.slice(from)).map(({ method }) => method)).toEqual(
        change === "target-round-trip" ? [] : ["thread/resume", "turn/start"],
      );
    },
  );

  it("keeps the original queue unopened if the execution connection no longer matches the read-only preflight", async () => {
    const f = await fixture({ account: "account-a", routing: "routing-a" });
    await f.enqueueNativeBeforeUpgrade("Queued item");
    const original = structuredClone(f.queued);
    await f.before.update();
    const journal = join(f.data, "quit-work.json");
    const [entry] = JSON.parse(readFileSync(journal, "utf8")).entries;
    f.setAccountRead(() => {
      const [current] = JSON.parse(readFileSync(journal, "utf8")).entries;
      return chatgptAccount(current.phase === "claimed" ? "account-b" : "account-a", "routing-a");
    });
    const before = f.requests.length;
    const after = await f.boot();
    after.backend.activateQuitWork();
    expect(await after.rpc(RUNTIME_METHODS.quitWorkList)).toEqual(
      openForModelConfirmation(f, entry.id),
    );
    expect(nativeWrites(f.requests.slice(before))).toEqual([]);
    expect(f.queued).toEqual(original);
    expect(JSON.parse(readFileSync(journal, "utf8")).entries[0]).not.toHaveProperty(
      "sourceWitness",
    );
  });

  it("checks the witnessed backend on the actual execution connection before attaching", async () => {
    let changedBackend = false;
    let journal: string | undefined;
    const f = await fixture({
      account: "account-a",
      routing: "routing-a",
      observeNativeRequest(method) {
        if (method !== "config/read" || !journal || changedBackend) return;
        const [current] = JSON.parse(readFileSync(journal, "utf8")).entries;
        if (current.phase !== "claimed") return;
        changedBackend = true;
        f.changeModelBackend();
      },
    });
    await f.enqueueNativeBeforeUpgrade("First queued");
    const original = structuredClone(f.queued);
    await f.before.update();
    journal = join(f.data, "quit-work.json");
    const [entry] = JSON.parse(readFileSync(journal, "utf8")).entries;
    expect(entry.sourceWitness).toMatchObject({ version: 1 });
    const before = f.requests.length;
    const after = await f.boot();
    after.backend.activateQuitWork();
    expect(await after.rpc(RUNTIME_METHODS.quitWorkList)).toEqual(
      openForModelConfirmation(f, entry.id),
    );
    expect(changedBackend).toBe(true);
    expect(nativeWrites(f.requests.slice(before))).toEqual([]);
    expect(f.queued).toEqual(original);
    expect(readControlReceipt(f.data, { requestId: entry.id, deviceId })).toMatchObject({
      found: false,
    });
  });

  it("stops before adding to the FIFO if the witnessed model disappears after native attach", async () => {
    let continuationId: string | undefined;
    let receiptAtAttachment: ReturnType<typeof readControlReceipt> | undefined;
    const f = await fixture({
      account: "account-a",
      routing: "routing-a",
      observeNativeRequest(method) {
        if (method === "thread/resume" && continuationId && receiptAtAttachment === undefined)
          receiptAtAttachment = readControlReceipt(f.data, { requestId: continuationId, deviceId });
      },
    });
    await f.enqueueNativeBeforeUpgrade("First queued");
    const original = structuredClone(f.queued);
    await f.before.update();
    const journal = join(f.data, "quit-work.json");
    const [entry] = JSON.parse(readFileSync(journal, "utf8")).entries;
    continuationId = entry.id;
    const before = f.requests.length;
    f.setAccountRead(() => {
      if (f.requests.slice(before).some(({ method }) => method === "thread/resume"))
        f.removeModelFromCatalog();
      return chatgptAccount("account-a", "routing-a");
    });

    const after = await f.boot();
    after.backend.activateQuitWork();
    const waiting = waitingForOriginalReceipt(entry.id);
    const items = await after.rpc<Body[]>(RUNTIME_METHODS.quitWorkList);
    expect.soft(items).toEqual(waiting);
    expect.soft(items[0]).not.toHaveProperty("openSession");
    expect(nativeWrites(f.requests.slice(before)).map(({ method }) => method)).toEqual([
      "thread/resume",
    ]);
    expect.soft(receiptAtAttachment).toMatchObject({ found: true, status: "unknown" });
    expect(f.queued).toEqual(original);
    expect(f.nativeRuns).toEqual(["Original task"]);
    const receipt = { requestId: entry.id, deviceId };
    expect.soft(readControlReceipt(f.data, receipt)).toMatchObject({ status: "unknown" });
    expect(JSON.parse(readFileSync(journal, "utf8")).entries).toMatchObject([
      { id: entry.id, phase: "unknown" },
    ]);
    const written = f.requests.length;
    await expect(after.rpc(RUNTIME_METHODS.quitWorkResume, { id: entry.id })).resolves.toEqual({
      outcome: "unknown",
      reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
    });
    expect(nativeWrites(f.requests.slice(written))).toEqual([]);
    await after.backend.closeAsync();

    // The older checkpoint may still say manual when the native receipt has already advanced.
    writeFileSync(journal, JSON.stringify({ version: 1, entries: [entry] }));
    const reopened = await f.boot();
    reopened.backend.activateQuitWork();
    expect(await reopened.rpc(RUNTIME_METHODS.quitWorkList)).toEqual(waiting);
    await expect(reopened.rpc(RUNTIME_METHODS.quitWorkResume, { id: entry.id })).resolves.toEqual({
      outcome: "unknown",
      reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
    });
    expect(readControlReceipt(f.data, receipt)).toMatchObject({ status: "unknown" });
    expect(nativeWrites(f.requests.slice(written))).toEqual([]);
    expect(f.queued).toEqual(original);
    expect(f.nativeRuns).toEqual(["Original task"]);
  });

  it.each([
    ["after config", false],
    ["after config", true],
    ["after Plan presets", false],
    ["after Plan presets", true],
  ] as const)(
    "checks witnessed login %s even when the account key did not change (missing plan type: %s)",
    async (stage, missingPlanType) => {
      const plan = stage === "after Plan presets";
      const f = await fixture({ account: "account-a", routing: "routing-a", plan });
      await f.before.update();
      const [entry] = JSON.parse(readFileSync(join(f.data, "quit-work.json"), "utf8")).entries;
      expect(entry.sourceWitness).toMatchObject({ version: 1 });
      const before = f.requests.length;
      const account = chatgptAccount("account-a", "routing-a");
      let sampled = 0;
      f.setAccountRead(() => {
        const requests = f.requests.slice(before);
        const afterQueueRead = requests.some(
          ({ method, params }) => method === "thread/queue/list" && params.limit === 100,
        );
        const previous = requests.at(-2)?.method;
        if (!afterQueueRead || previous !== (plan ? "collaborationMode/list" : "config/read"))
          return account;
        sampled++;
        return missingPlanType
          ? { ...account, account: { type: "chatgpt", email: account.account.email } }
          : account;
      });

      const after = await f.boot();
      after.backend.activateQuitWork();
      expect
        .soft(await after.rpc(RUNTIME_METHODS.quitWorkList))
        .toEqual(missingPlanType ? waitingForOriginalReceipt(entry.id) : []);
      expect(sampled).toBe(1);
      expect(nativeWrites(f.requests.slice(before)).map(({ method }) => method)).toEqual(
        missingPlanType ? ["thread/resume"] : ["thread/resume", "turn/start"],
      );
      expect(readControlReceipt(f.data, { requestId: entry.id, deviceId })).toMatchObject(
        missingPlanType ? { status: "unknown" } : { status: "accepted" },
      );
      if (missingPlanType) expect(f.nativeRuns).toEqual(["Original task"]);
    },
  );

  it.each([false, true])(
    "blocks a witnessed continuation when its last login check sees another account (FIFO: %s)",
    async (withQueue) => {
      let checking = false;
      let nextAccountChanged = false;
      let observedOther = 0;
      const f = await fixture({
        account: "account-a",
        routing: "routing-a",
        observeNativeRequest(method, params) {
          if (checking && method === "thread/queue/list" && params.limit === 100) {
            checking = false;
            vi.advanceTimersByTime(2_110);
            nextAccountChanged = true;
          }
        },
      });
      if (withQueue) {
        await f.enqueueNativeBeforeUpgrade("First queued");
        await f.enqueueNativeBeforeUpgrade("Second queued");
      }
      const original = structuredClone(f.queued);
      await f.before.update();
      const journal = join(f.data, "quit-work.json");
      const [entry] = JSON.parse(readFileSync(journal, "utf8")).entries;
      expect(entry.sourceWitness).toMatchObject({ version: 1 });
      f.setAccountRead(() => {
        if (nextAccountChanged) {
          nextAccountChanged = false;
          observedOther++;
          return chatgptAccount("account-b", "routing-a");
        }
        return chatgptAccount("account-a", "routing-a");
      });
      vi.useFakeTimers({ toFake: ["performance"] });
      try {
        const before = f.requests.length;
        checking = true;
        const after = await f.boot();
        after.backend.activateQuitWork();
        expect
          .soft(await after.rpc(RUNTIME_METHODS.quitWorkList))
          .toEqual(waitingForOriginalReceipt(entry.id));
        expect(observedOther).toBe(1);
        expect
          .soft(nativeWrites(f.requests.slice(before)).map(({ method }) => method))
          .toEqual(["thread/resume"]);
        expect(f.queued).toEqual(original);
        expect(f.nativeRuns).toEqual(["Original task"]);
        expect(readControlReceipt(f.data, { requestId: entry.id, deviceId })).toMatchObject({
          status: "unknown",
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("keeps a witnessed queue head unconfirmed when the post-reorder login check sees another account", async () => {
    let reordered = false;
    let nextAccountChanged = false;
    let observedOther = 0;
    const f = await fixture({
      account: "account-a",
      routing: "routing-a",
      observeNativeRequest(method, params) {
        if (method === "thread/queue/reorder") reordered = true;
        if (reordered && method === "thread/queue/list" && params.limit === 100) {
          reordered = false;
          nextAccountChanged = true;
        }
      },
    });
    await f.enqueueNativeBeforeUpgrade("First queued");
    await f.enqueueNativeBeforeUpgrade("Second queued");
    const original = structuredClone(f.queued);
    await f.before.update();
    const journal = join(f.data, "quit-work.json");
    const [entry] = JSON.parse(readFileSync(journal, "utf8")).entries;
    expect(entry.sourceWitness).toMatchObject({ version: 1 });
    f.setAccountRead(() => {
      if (nextAccountChanged) {
        nextAccountChanged = false;
        observedOther++;
        return chatgptAccount("account-b", "routing-a");
      }
      return chatgptAccount("account-a", "routing-a");
    });

    const before = f.requests.length;
    const after = await f.boot();
    after.backend.activateQuitWork();
    const waiting = [
      expect.objectContaining({ id: entry.id, status: "unknown", resumable: false }),
    ];
    expect.soft(await after.rpc(RUNTIME_METHODS.quitWorkList)).toEqual(waiting);
    expect(observedOther).toBe(1);
    expect
      .soft(nativeWrites(f.requests.slice(before)).map(({ method }) => method))
      .toEqual(["thread/resume", "thread/queue/add", "thread/queue/reorder"]);
    expect
      .soft(f.queued)
      .toEqual([expect.objectContaining({ clientUserMessageId: entry.id }), ...original]);
    expect(readControlReceipt(f.data, { requestId: entry.id, deviceId })).toMatchObject({
      status: "unknown",
    });
    await after.backend.closeAsync();
    const written = f.requests.length;
    const reopened = await f.boot();
    reopened.backend.activateQuitWork();
    expect(await reopened.rpc(RUNTIME_METHODS.quitWorkList)).toEqual(waiting);
    expect(nativeWrites(f.requests.slice(written))).toEqual([]);
    expect(f.nativeRuns).toEqual(["Original task"]);
  });

  it.each([
    ["thread/queue/add", "matching"],
    ["thread/queue/add", "model"],
    ["thread/queue/reorder", "effort"],
    ["thread/queue/start", "model"],
    ["thread/queue/start", "other-thread"],
  ] as const)(
    "revalidates witnessed FIFO native settings before %s (%s)",
    async (stage, change) => {
      let active = false;
      let observed = 0;
      const f = await fixture({
        account: "account-a",
        routing: "routing-a",
        settingsBeforeNativeWrite(method, current) {
          if (!active || method !== stage) return;
          observed++;
          return {
            threadId: change === "other-thread" ? randomUUID() : threadId,
            settings: {
              ...current,
              collaborationMode:
                change === "matching"
                  ? null
                  : {
                      mode: "default",
                      settings: {
                        model:
                          change === "model" || change === "other-thread" ? "other-model" : model,
                        reasoning_effort: effort,
                        ...(change === "effort" && { reasoningEffort: "other-effort" }),
                      },
                    },
            },
          };
        },
      });
      await f.enqueueNativeBeforeUpgrade("First queued");
      await f.enqueueNativeBeforeUpgrade("Second queued");
      const original = structuredClone(f.queued);
      await f.before.update();
      const [entry] = JSON.parse(readFileSync(join(f.data, "quit-work.json"), "utf8")).entries;
      const from = f.requests.length;
      expect(entry.sourceWitness).toMatchObject({ version: 1 });
      active = true;
      const after = await f.boot();
      after.backend.activateQuitWork();
      const healthy = change === "matching" || change === "other-thread";
      const request = { requestId: entry.id, deviceId };
      const writes = [
        "thread/resume",
        "thread/queue/add",
        "thread/queue/reorder",
        "thread/queue/start",
      ];
      expect
        .soft(await after.rpc(RUNTIME_METHODS.quitWorkList))
        .toEqual(healthy ? [] : waitingForOriginalReceipt(entry.id));
      expect(observed).toBe(1);
      expect(nativeWrites(f.requests.slice(from)).map(({ method }) => method)).toEqual(
        healthy ? writes : writes.slice(0, writes.indexOf(stage)),
      );
      expect(readControlReceipt(f.data, request)).toMatchObject({
        status: healthy ? "accepted" : "unknown",
      });
      expect(
        f.queued.filter(({ clientUserMessageId }) => clientUserMessageId !== entry.id),
      ).toEqual(original);
    },
  );

  it.each([
    ["thread/queue/add", "model"],
    ["thread/queue/reorder", "model"],
    ["thread/queue/add", "effort"],
    ["thread/queue/reorder", "effort"],
    ["thread/queue/add", "tier"],
    ["thread/queue/reorder", "tier"],
  ] as const)(
    "stops a witnessed native FIFO before its next write when %s is followed by loss of %s",
    async (withdrawAfter, field) => {
      let withdraw = false;
      const f = await fixture({
        account: "account-a",
        routing: "routing-a",
        observeNativeRequest(method) {
          if (!withdraw || method !== withdrawAfter) return;
          if (field === "model") f.removeModelFromCatalog();
          else f.narrowModelCatalog(field);
        },
      });
      await f.enqueueNativeBeforeUpgrade("First queued");
      await f.enqueueNativeBeforeUpgrade("Second queued");
      const original = structuredClone(f.queued);
      await f.before.update();
      const journal = join(f.data, "quit-work.json");
      const [entry] = JSON.parse(readFileSync(journal, "utf8")).entries;
      expect(entry.sourceWitness).toMatchObject({ version: 1 });
      const before = f.requests.length;
      withdraw = true;
      const after = await f.boot();
      after.backend.activateQuitWork();
      const waiting = [
        expect.objectContaining({ id: entry.id, status: "unknown", resumable: false }),
      ];
      expect.soft(await after.rpc(RUNTIME_METHODS.quitWorkList)).toEqual(waiting);
      const requested = f.requests.slice(before).map(({ method }) => method);
      expect.soft(requested.slice(requested.indexOf(withdrawAfter) + 1)).toContain("model/list");
      const writes = nativeWrites(f.requests.slice(before)).map(({ method }) => method);
      expect
        .soft(writes)
        .toEqual([
          "thread/resume",
          "thread/queue/add",
          ...(withdrawAfter === "thread/queue/reorder" ? ["thread/queue/reorder"] : []),
        ]);
      expect(
        f.queued.filter(({ clientUserMessageId }) => clientUserMessageId !== entry.id),
      ).toEqual(original);
      expect(
        f.queued.filter(({ clientUserMessageId }) => clientUserMessageId === entry.id),
      ).toHaveLength(1);
      expect(readControlReceipt(f.data, { requestId: entry.id, deviceId })).toMatchObject({
        status: "unknown",
      });
      await after.backend.closeAsync();
      const written = f.requests.length;
      const reopened = await f.boot();
      reopened.backend.activateQuitWork();
      expect(await reopened.rpc(RUNTIME_METHODS.quitWorkList)).toEqual(waiting);
      expect(nativeWrites(f.requests.slice(written))).toEqual([]);
      expect(f.nativeRuns).toEqual(["Original task"]);
    },
  );

  it.each(["resume", "short-scan", "full-scan", "mode-read-error"] as const)(
    "keeps the original witnessed Plan continuation when support disappears at %s",
    async (stage) => {
      let attached = false;
      let checking = false;
      let narrowed = false;
      const f = await fixture({
        account: "account-a",
        routing: "routing-a",
        plan: true,
        observeNativeRequest(method, params) {
          if (!checking) return;
          if (method === "thread/resume") attached = true;
          if (
            (stage === "resume" && method === "thread/resume") ||
            (attached &&
              method === "thread/queue/list" &&
              params.limit === (stage === "full-scan" ? 100 : 1))
          ) {
            narrowed = true;
            if (stage === "mode-read-error") {
              f.rejectQueueMethod("collaborationMode/list", "Fixture preset read failed");
            } else {
              f.setPlanAvailability(false);
            }
          }
        },
      });
      await f.before.update();
      const [entry] = JSON.parse(readFileSync(join(f.data, "quit-work.json"), "utf8")).entries;
      expect(entry.sourceWitness).toMatchObject({ version: 1 });
      const before = f.requests.length;
      checking = true;
      const after = await f.boot();
      after.backend.activateQuitWork();
      const waiting = waitingForOriginalReceipt(entry.id);
      expect.soft(await after.rpc(RUNTIME_METHODS.quitWorkList)).toEqual(waiting);
      expect(narrowed).toBe(true);
      expect(nativeWrites(f.requests.slice(before)).map(({ method }) => method)).toEqual([
        "thread/resume",
      ]);
      expect.soft(readControlReceipt(f.data, { requestId: entry.id, deviceId })).toMatchObject({
        status: "unknown",
      });
      expect(f.nativeRuns).toEqual(["Original task"]);
      await after.backend.closeAsync();
      const written = f.requests.length;
      const reopened = await f.boot();
      reopened.backend.activateQuitWork();
      expect(await reopened.rpc(RUNTIME_METHODS.quitWorkList)).toEqual(waiting);
      expect(nativeWrites(f.requests.slice(written))).toEqual([]);
    },
  );

  it.each([true, false])(
    "revalidates a same-host continuation after reading the native queue (catalog narrowed: %s)",
    async (narrowed) => {
      let continuing = false;
      const f = await fixture({
        observeNativeRequest(method, params) {
          if (!continuing || method !== "thread/queue/list" || params.limit !== 100) return;
          if (narrowed) f.narrowModelCatalog("effort");
        },
      });
      const recovery = await f.interruptWithinHost();
      const from = f.requests.length;
      continuing = true;
      expect.soft(await recovery.resume()).toBe(narrowed ? "unknown" : "continued");
      expect(readControlReceipt(f.data, { requestId: recovery.id, deviceId })).toMatchObject({
        status: narrowed ? "unknown" : "accepted",
      });
      expect(nativeWrites(f.requests.slice(from)).map(({ method }) => method)).toEqual(
        narrowed ? ["thread/resume"] : ["thread/resume", "turn/start"],
      );
      expect(f.nativeRuns).toHaveLength(narrowed ? 1 : 2);
    },
  );

  it("keeps the original witnessed claim after a lost native add reply across a second restart", async () => {
    const f = await fixture({
      account: "account-a",
      routing: "routing-a",
      lostContinuationAdd: true,
    });
    await f.enqueueNativeBeforeUpgrade("First queued");
    await f.enqueueNativeBeforeUpgrade("Second queued");
    const original = structuredClone(f.queued);
    await f.before.update();
    const journal = join(f.data, "quit-work.json");
    const [entry] = JSON.parse(readFileSync(journal, "utf8")).entries;
    expect(entry.sourceWitness).toMatchObject({ version: 1 });
    const before = f.requests.length;
    const after = await f.boot();
    after.backend.activateQuitWork();
    const unknown = [
      expect.objectContaining({ id: entry.id, status: "unknown", resumable: false }),
    ];
    expect(await after.rpc(RUNTIME_METHODS.quitWorkList)).toEqual(unknown);
    expect(nativeWrites(f.requests.slice(before)).map(({ method }) => method)).toEqual([
      "thread/resume",
      "thread/queue/add",
    ]);
    expect(f.queued.filter(({ clientUserMessageId }) => clientUserMessageId !== entry.id)).toEqual(
      original,
    );
    expect(
      f.queued.filter(({ clientUserMessageId }) => clientUserMessageId === entry.id),
    ).toHaveLength(1);
    expect(readControlReceipt(f.data, { requestId: entry.id, deviceId })).toMatchObject({
      status: "unknown",
    });
    expect(JSON.parse(readFileSync(journal, "utf8")).entries[0]).not.toHaveProperty(
      "sourceWitness",
    );
    await after.backend.closeAsync();

    const written = f.requests.length;
    const reopened = await f.boot();
    reopened.backend.activateQuitWork();
    expect(await reopened.rpc(RUNTIME_METHODS.quitWorkList)).toEqual(unknown);
    expect(nativeWrites(f.requests.slice(written))).toEqual([]);
    expect(f.nativeRuns).toEqual(["Original task"]);
  });

  it("puts a verified continuation ahead of both original native queue entries", async () => {
    const f = await fixture();
    await f.enqueueNativeBeforeUpgrade("First queued");
    await f.enqueueNativeBeforeUpgrade("Second queued");
    const originalQueue = structuredClone(f.queued);
    const recovery = await f.interruptWithinHost();
    const before = f.requests.length;

    await expect(recovery.resume()).resolves.toBe("continued");
    const queueWrites = nativeWrites(f.requests.slice(before)).filter(({ method }) =>
      method.startsWith("thread/queue/"),
    );
    expect(queueWrites).toEqual([
      {
        method: "thread/queue/add",
        params: {
          threadId,
          clientUserMessageId: recovery.id,
          input: [
            expect.objectContaining({ type: "text", text: expect.stringContaining("interrupted") }),
          ],
        },
      },
      {
        method: "thread/queue/reorder",
        params: {
          threadId,
          queuedSubmissionIds: ["queued-3", ...originalQueue.map(({ id }) => id)],
        },
      },
      { method: "thread/queue/start", params: { threadId, queuedSubmissionId: "queued-3" } },
    ]);
    expect(f.runSettings[1]).toMatchObject({
      model,
      effort,
      serviceTier: "fast",
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandboxPolicy: { type: "workspaceWrite", networkAccess: false },
    });
    expect(f.runSettings[1]).toEqual(f.runSettings[0]);
    expect(f.queued).toEqual(originalQueue);
    expect(readControlReceipt(f.data, { requestId: recovery.id, deviceId })).toMatchObject({
      found: true,
      status: "accepted",
      sessionId: f.sessionId,
      executionMode: "codex-managed",
    });
    f.finish();
    f.finish();
    f.finish();
    expect(f.nativeRuns).toEqual([
      "Original task",
      expect.stringContaining("Please continue"),
      "First queued",
      "Second queued",
    ]);
  });

  it.each([
    ["quit", false],
    ["update", false],
    ["quit", true],
    ["update", true],
  ] as const)(
    "keeps the hosted FIFO after %s until explicit confirmation and resume (already paused: %s)",
    async (exit, manualPause) => {
      const f = await fixture();
      const messages = ["First host task", "Second host task"];
      const entries: Body[] = [];
      for (const text of messages) {
        const requestId = randomUUID();
        const reply = await f.before.control(f.sessionId, "queue-add", { requestId, text });
        expect(reply).toMatchObject({
          accepted: true,
          queuedSubmission: {
            id: expect.any(String),
            requestId: expect.any(String),
            clientUserMessageId: requestId,
          },
        });
        entries.push({ ...(reply.queuedSubmission as Body), text });
      }
      expect(f.queued).toEqual([]);
      expect(f.requests.filter(({ method }) => method === "thread/queue/add")).toEqual([]);
      if (manualPause)
        expect(await f.before.control(f.sessionId, "queue-pause")).toMatchObject({
          accepted: true,
        });

      if (exit === "quit") await f.before.quit((await f.before.preview()).ticket);
      else await f.before.update();
      expect(f.nativeRuns).toEqual(["Original task"]);
      const [checkpoint] = JSON.parse(readFileSync(join(f.data, "quit-work.json"), "utf8")).entries;
      const originalRequest = { requestId: checkpoint.id, deviceId };

      const after = await f.boot();
      const queue = (client = after) =>
        client.session({ operation: "queue-list", sessionId: f.sessionId });
      const schedule = async (client = after) => {
        const { sessions } = await client.rpc<{
          sessions: Array<{
            sessionId: string;
            hostQueue?: boolean;
            runtimeBootId: string;
            revision: number;
            next: { itemId: string; deviceId: string; requestId: string } | null;
          }>;
        }>(RUNTIME_METHODS.claudeManaged, { operation: "schedule-list", serialOnly: true });
        return sessions.find((row) => row.hostQueue && row.sessionId === f.sessionId);
      };
      const paused = {
        paused: true,
        requiresResume: true,
        reason: manualPause ? "user-paused" : "restart-confirmation-required",
        data: entries,
      };
      const durableQueue = () =>
        withManagedLedgerReader(f.data, (database) => ({
          states: database
            .prepare("SELECT session_id,record FROM claude_host_states ORDER BY session_id")
            .all(),
          receipts: database
            .prepare("SELECT request_id,phase,result FROM managed_commands ORDER BY request_id")
            .all(),
        }));
      const beforeRead = durableQueue();
      expect(await queue()).toMatchObject(paused);
      expect(durableQueue()).toEqual(beforeRead);
      expect(await schedule()).toMatchObject({ paused: true, next: null });

      const beforeOpen = f.requests.length;
      after.backend.activateQuitWork();
      await expect(after.rpc(RUNTIME_METHODS.quitWorkList)).resolves.toEqual(
        openForModelConfirmation(f, checkpoint.id),
      );
      await expect(
        after.rpc(RUNTIME_METHODS.quitWorkResume, { id: checkpoint.id }),
      ).resolves.toEqual({ outcome: "manual-required", reason: "model-unverified" });
      expect(nativeWrites(f.requests.slice(beforeOpen))).toEqual([]);
      expect(await queue()).toMatchObject(paused);
      expect(f.requests.filter(({ method }) => method === "thread/queue/add")).toEqual([]);

      const beforeSave = f.requests.length;
      await expect(
        after.control(f.sessionId, "settings", { model, effort }),
      ).resolves.toMatchObject({
        accepted: true,
      });
      await expect(after.rpc(RUNTIME_METHODS.quitWorkList)).resolves.toEqual(
        openForModelConfirmation(f, checkpoint.id),
      );
      expect(
        nativeWrites(f.requests.slice(beforeSave)).filter(
          ({ method }) => method !== "thread/resume",
        ),
      ).toEqual([]);
      expect(await queue()).toMatchObject(paused);
      expect(readControlReceipt(f.data, originalRequest)).toMatchObject({ found: false });
      expect(f.nativeRuns).toEqual(["Original task"]);
      const explicitRequestId = randomUUID();
      const beforeSend = f.requests.length;
      await expect(
        after.control(f.sessionId, "send", {
          requestId: explicitRequestId,
          text: "Please continue after confirmation",
        }),
      ).resolves.toMatchObject({
        accepted: true,
      });
      expect(f.requests.slice(beforeSend).filter(({ method }) => method === "turn/start")).toEqual([
        expect.objectContaining({
          params: expect.objectContaining({ clientUserMessageId: explicitRequestId }),
        }),
      ]);
      expect(readControlReceipt(f.data, originalRequest)).toMatchObject({ found: false });
      f.finish();
      expect(await schedule()).toMatchObject({ paused: true, next: null });
      expect(await after.control(f.sessionId, "queue-resume")).toMatchObject({ accepted: true });
      for (const entry of entries) {
        const row = (await schedule())!;
        expect(row.next).toMatchObject({ itemId: entry.id, requestId: entry.requestId, deviceId });
        const { itemId, requestId, deviceId: queueDevice } = row.next!;
        const request = {
          itemId,
          requestId,
          deviceId: queueDevice,
          sessionId: f.sessionId,
          agent: "codex",
          hostQueue: true,
          runtimeBootId: row.runtimeBootId,
          expectedRevision: row.revision,
        };
        const prepared = await after.rpc(RUNTIME_METHODS.claudeManaged, {
          ...request,
          operation: "schedule-prepare",
        });
        expect(prepared).toMatchObject({ accepted: true, permitId: expect.any(String) });
        expect(
          await after.rpc(RUNTIME_METHODS.claudeManaged, {
            ...request,
            permitId: prepared.permitId,
            operation: "schedule-dispatch",
          }),
        ).toMatchObject({ accepted: true, controlOutcome: "accepted" });
        f.finish();
      }
      expect(await queue()).toMatchObject({ paused: false, data: [] });
      expect(f.nativeRuns).toEqual([
        "Original task",
        expect.stringContaining("Please continue"),
        ...messages,
      ]);
      await after.backend.closeAsync();
      const reopened = await f.boot();
      reopened.backend.activateQuitWork();
      await expect(reopened.rpc(RUNTIME_METHODS.quitWorkList)).resolves.toEqual([]);
      expect(await queue(reopened)).toMatchObject({ paused: false, data: [] });
      expect(await schedule(reopened)).toBeUndefined();
      expect(f.nativeRuns).toHaveLength(4);
      expect(f.starts).toHaveLength(2);
      expect(
        f.requests
          .filter(({ method }) => method === "thread/queue/add")
          .map(({ params }) => params.clientUserMessageId),
      ).toEqual(entries.map(({ requestId }) => requestId));
      // The native runtime already started each exact submission before the add reply.
      expect(f.requests.filter(({ method }) => method === "thread/queue/start")).toEqual([]);
    },
  );

  it.each(["a newer native turn", "another native owner"])(
    "does not continue an old long-turn upgrade checkpoint with %s",
    async (change) => {
      const f = await fixture();
      f.appendLongTurnOutput();
      await f.enqueueNativeBeforeUpgrade("First queued");
      await f.before.update();
      const journalFile = join(f.data, "quit-work.json");
      const journal = JSON.parse(readFileSync(journalFile, "utf8")) as {
        entries: Array<{ upgrade?: true; evidence: { history: string | null } }>;
      };
      expect(journal.entries[0]?.upgrade).toBe(true);
      journal.entries[0]!.evidence.history = null;
      writeFileSync(journalFile, JSON.stringify(journal));
      if (change === "a newer native turn") f.laterTurn();
      else f.takeOver();

      const reopened = await f.boot();
      reopened.backend.activateQuitWork();
      await expect(reopened.rpc(RUNTIME_METHODS.quitWorkList)).resolves.toEqual(
        change === "another native owner" ? openForModelConfirmation(f) : [],
      );
      expect(f.nativeRuns).toEqual(["Original task"]);
      expect(f.queued.map((item) => item.id)).toEqual(["queued-1"]);
      expect(f.requests.filter(({ method }) => method === "thread/queue/start")).toEqual([]);
    },
  );

  it.each(["native completion before quit", "later native turn", "other owner"])(
    "skips after %s",
    async (change) => {
      const f = await fixture();
      const preview = await f.before.preview();
      expect(preview.work).toContainEqual(
        expect.objectContaining({ agent: "codex", resumable: true }),
      );
      if (change === "native completion before quit") f.finish();
      await f.before.quit(preview.ticket, false);
      if (change === "later native turn") f.laterTurn();
      if (change === "other owner") f.takeOver();
      const after = await f.boot();
      after.backend.activateQuitWork();
      await expect(after.rpc(RUNTIME_METHODS.quitWorkList)).resolves.toEqual([]);
      expect(f.starts).toHaveLength(1);
      expect(f.follower).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["manual quit", false, false, false],
    ["auto quit without a route", false, true, false],
    ["upgrade without a route", true, true, false],
    ["witnessed upgrade", true, true, true],
    ["witnessed upgrade after the claim", true, true, true, true],
  ] as const)(
    "keeps %s when the first writer observation is unavailable",
    async (_label, upgrade, resume, witnessed, waitForClaim = false) => {
      const f = await fixture(
        witnessed ? { account: "stable-account", routing: "stable-route" } : {},
      );
      await f.enqueueNativeBeforeUpgrade("First queued");
      await f.enqueueNativeBeforeUpgrade("Second queued");
      const queue = structuredClone(f.queued);
      if (upgrade) await f.before.update();
      else await f.before.quit((await f.before.preview()).ticket, resume);
      const file = join(f.data, "quit-work.json");
      const journal = () => JSON.parse(readFileSync(file, "utf8")).entries[0];
      const original = journal();
      if (witnessed) expect(original.sourceWitness).toMatchObject({ version: 1 });
      const start = f.requests.length;
      const after = await f.boot();
      writerProbe.entry = f.lock;
      writerProbe.limit = 1;
      if (waitForClaim) writerProbe.whileClaimed = () => journal().phase === "claimed";
      after.backend.activateQuitWork();

      const openOnly = [
        expect.objectContaining({
          id: original.id,
          sessionId: f.sessionId,
          status: "interrupted",
          openSession: true,
          resumable: false,
        }),
      ];
      expect(await after.rpc(RUNTIME_METHODS.quitWorkList)).toEqual(openOnly);
      expect(writerProbe.failures).toBe(1);
      expect(journal()).toMatchObject({
        id: original.id,
        phase: "manual",
        evidence: original.evidence,
      });
      expect(journal()).not.toHaveProperty("sourceWitness");
      expect(await after.rpc(RUNTIME_METHODS.quitWorkList)).toEqual(openOnly);
      expect(await after.rpc(RUNTIME_METHODS.quitWorkResume, { id: original.id })).toMatchObject({
        outcome: "manual-required",
      });
      await after.backend.closeAsync();
      const reopened = await f.boot();
      reopened.backend.activateQuitWork();
      expect(await reopened.rpc(RUNTIME_METHODS.quitWorkList)).toEqual(openOnly);
      expect(readControlReceipt(f.data, { requestId: original.id, deviceId })).toMatchObject({
        found: false,
      });
      expect(nativeWrites(f.requests.slice(start))).toEqual([]);
      expect(f.queued).toEqual(queue);
    },
  );

  it("keeps an unavailable writer visibly pending, then rechecks the owner without sending", async () => {
    const f = await fixture();
    await f.before.quit((await f.before.preview()).ticket, false);
    const file = join(f.data, "quit-work.json");
    const [original] = JSON.parse(readFileSync(file, "utf8")).entries;
    const start = f.requests.length;
    const after = await f.boot();
    writerProbe.entry = f.lock;
    writerProbe.limit = Infinity;
    after.backend.activateQuitWork();
    const openOnly = {
      id: original.id,
      sessionId: f.sessionId,
      status: "interrupted",
      openSession: true,
      resumable: false,
    };
    expect(await after.rpc(RUNTIME_METHODS.quitWorkList)).toEqual([
      expect.objectContaining({
        ...openOnly,
        reason: REMOTE_ERROR_CODES.codexOwnerCheckUnavailable,
      }),
    ]);
    expect(await after.rpc(RUNTIME_METHODS.quitWorkResume, { id: original.id })).toEqual({
      outcome: "manual-required",
      reason: REMOTE_ERROR_CODES.codexOwnerCheckUnavailable,
    });
    writerProbe.entry = "";
    expect(await after.rpc(RUNTIME_METHODS.quitWorkList)).toMatchObject([openOnly]);
    expect(await after.rpc(RUNTIME_METHODS.quitWorkList)).toEqual([
      expect.not.objectContaining({ reason: REMOTE_ERROR_CODES.codexOwnerCheckUnavailable }),
    ]);
    expect(nativeWrites(f.requests.slice(start))).toEqual([]);
  });

  it.each([false, true])(
    "checks Plan support before opening a witnessed continuation (supported: %s)",
    async (supported) => {
      const f = await fixture({ account: "stable-account", routing: "stable-route", plan: true });
      await f.before.update();
      const file = join(f.data, "quit-work.json");
      const [original] = JSON.parse(readFileSync(file, "utf8")).entries;
      expect(original.sourceWitness).toMatchObject({ version: 1 });
      f.setPlanAvailability(supported);
      const start = f.requests.length;
      const after = await f.boot();
      after.backend.activateQuitWork();
      const expected = supported
        ? []
        : [
            expect.objectContaining({
              id: original.id,
              sessionId: f.sessionId,
              status: "interrupted",
              openSession: true,
              resumable: false,
              reason: REMOTE_ERROR_CODES.modelUnverified,
            }),
          ];
      expect(await after.rpc(RUNTIME_METHODS.quitWorkList)).toEqual(expected);
      const writes = nativeWrites(f.requests.slice(start));
      expect(writes.map(({ method }) => method)).toEqual(
        supported ? ["thread/resume", "turn/start"] : [],
      );
      const receipt = readControlReceipt(f.data, { requestId: original.id, deviceId });
      if (supported) {
        expect(writes[1]?.params).toHaveProperty("collaborationMode.mode", "plan");
        expect(receipt).toMatchObject({ found: true, status: "accepted" });
      } else {
        expect(receipt).toMatchObject({ found: false });
        expect(await after.rpc(RUNTIME_METHODS.quitWorkResume, { id: original.id })).toEqual({
          outcome: "manual-required",
          reason: REMOTE_ERROR_CODES.modelUnverified,
        });
        await after.backend.closeAsync();
        f.setPlanAvailability(true);
        const reopened = await f.boot();
        reopened.backend.activateQuitWork();
        expect(await reopened.rpc(RUNTIME_METHODS.quitWorkList)).toEqual(expected);
        expect(nativeWrites(f.requests.slice(start))).toEqual([]);
      }
    },
  );

  it("offers the original session without allowing an unchecked item to send", async () => {
    const f = await fixture();
    const preview = await f.before.preview();
    const work = preview.work.find((item) => item.agent === "codex");
    expect(work).toMatchObject({ id: expect.any(String), resumable: true });
    const id = work!.id;
    await f.before.quit(preview.ticket, false);
    const before = f.requests.length;

    const after = await f.boot();
    after.backend.activateQuitWork();
    await expect(after.rpc(RUNTIME_METHODS.quitWorkList)).resolves.toEqual([
      expect.objectContaining({ id, sessionId: f.sessionId, openSession: true, resumable: false }),
    ]);
    for (let click = 0; click < 2; click++)
      await expect(after.rpc(RUNTIME_METHODS.quitWorkResume, { id })).resolves.toEqual({
        outcome: "manual-required",
      });
    expect(nativeWrites(f.requests.slice(before))).toEqual([]);
    expect(f.starts).toHaveLength(1);
  });

  it("rechecks a timed-out cold account read before issuing one upgrade continuation", async () => {
    const f = await fixture();
    await f.enqueueNativeBeforeUpgrade("First queued");
    const queuedId = f.queued[0]!.id;
    const recovery = await f.interruptWithinHost();
    const before = f.requests.length;
    const writes = () =>
      f.requests
        .slice(before)
        .filter(({ method }) => method === "thread/queue/add" || method === "turn/start");
    const probeState: { timeout?: number; writes: number }[] = [];
    f.setAccountRead((timeout) => {
      probeState.push({ timeout, writes: writes().length });
      if (probeState.length === 1) throw new CodexAppServerTimeout();
      return chatgptAccount("quit-fixture");
    });

    await expect(recovery.resume()).resolves.toBe("continued");
    expect(probeState).toEqual([
      { timeout: 2_500, writes: 0 },
      { timeout: 4_000, writes: 0 },
      // Fence the model catalog on each side of both cold attach and final dispatch.
      ...Array.from({ length: 5 }, () => ({ timeout: undefined, writes: 0 })),
      // Bind each new directory sample to the surrounding account reads after add and reorder.
      ...Array.from({ length: 4 }, () => ({ timeout: undefined, writes: 1 })),
    ]);
    expect(writes().map(({ method }) => method)).toEqual(["thread/queue/add"]);
    expect(f.requests.filter(({ method }) => method === "thread/queue/start")).toHaveLength(1);
    expect(f.nativeRuns).toEqual(["Original task", expect.stringContaining("Please continue")]);
    expect(f.queued.map(({ id }) => id)).toEqual([queuedId]);
  });

  it.each([
    ["two timeouts", 2],
    ["credentials change after the first read", 1],
    ["credentials change during the retry", 2],
    ["the first read returns an RPC error", 1],
    ["the credential file metadata cannot be read", 1],
  ] as const)("keeps upgrade work pending after %s", async (scenario, expectedProbes) => {
    const f = await fixture();
    await f.enqueueNativeBeforeUpgrade("First queued");
    const originalQueue = f.queued.slice();
    const recovery = await f.interruptWithinHost();
    if (scenario === "the credential file metadata cannot be read") f.breakCredentialStat();
    const before = f.requests.length;
    const read = vi.fn((timeout?: number) => {
      if (scenario === "the first read returns an RPC error" && timeout === 2_500)
        throw new CodexAppServerError({ code: -32603, message: "Synthetic account read failure" });
      if (scenario === "credentials change after the first read") f.replaceAccountFile();
      if (scenario === "credentials change during the retry" && timeout === 4_000) {
        f.replaceAccountFile();
        return chatgptAccount("quit-fixture");
      }
      if (
        timeout === 4_000 &&
        (scenario === "the first read returns an RPC error" ||
          scenario === "the credential file metadata cannot be read")
      )
        return chatgptAccount("quit-fixture");
      throw new CodexAppServerTimeout();
    });
    f.setAccountRead(read);

    const reason = vi.fn();
    expect(await recovery.resume(reason)).toBe("model-pending");
    expect(reason).toHaveBeenCalledWith("account_unavailable");
    expect(read.mock.calls).toEqual(expectedProbes === 1 ? [[2_500]] : [[2_500], [4_000]]);
    expect(f.queued).toEqual(originalQueue);
    expect(f.nativeRuns).toEqual(["Original task"]);
    expect(
      f.requests
        .slice(before)
        .filter(({ method }) =>
          ["thread/queue/add", "thread/queue/start", "turn/start"].includes(method),
        ),
    ).toEqual([]);
  });

  it.each(["before enqueue", "after reorder", "timeout after reorder"])(
    "holds an unverified upgrade continuation %s",
    async (when) => {
      // A changed credential watermark forces a read after reorder instead of
      // reusing the first read. The timeout case supplies its own RPC result.
      const f = await fixture({ signOutOnReorder: when !== "before enqueue" });
      await f.enqueueNativeBeforeUpgrade("First queued");
      const originalQueue = f.queued.slice();
      const recovery = await f.interruptWithinHost();
      if (when === "before enqueue") f.signOut();
      const before = f.requests.length;
      if (when === "timeout after reorder")
        f.setAccountRead(() => {
          if (f.requests.slice(before).some(({ method }) => method === "thread/queue/reorder"))
            throw new CodexAppServerTimeout();
          return chatgptAccount("quit-fixture");
        });
      const reasons: string[] = [];
      const outcome = await recovery.resume((reason) => reasons.push(reason));
      expect([outcome, reasons]).toEqual(["manual-required", ["account_unavailable"]]);
      expect(f.queued).toEqual(originalQueue);
      expect(f.nativeRuns).toEqual(["Original task"]);
      const methods = f.requests.slice(before).map(({ method }) => method);
      expect(methods.filter((method) => method === "account/read")).toHaveLength(
        when === "before enqueue" ? 1 : 9,
      );
      expect(methods).not.toContain("turn/start");
      expect(methods.filter((method) => method === "thread/queue/add")).toHaveLength(
        when === "before enqueue" ? 0 : 1,
      );
      expect(methods.filter((method) => method === "thread/queue/delete")).toHaveLength(
        when === "before enqueue" ? 0 : 1,
      );
      expect(methods).not.toContain("thread/queue/start");
    },
  );

  it("leaves an unsafe native queue untouched and opens the original session", async () => {
    const f = await fixture({ incompleteQueue: true });
    await f.enqueueNativeBeforeUpgrade("First queued");
    const originalQueue = structuredClone(f.queued);
    const preview = await f.before.preview();
    const [item] = preview.work;
    expect(item).toMatchObject({ agent: "codex", resumable: false });
    await f.before.quit(preview.ticket);
    const before = f.requests.length;
    const after = await f.boot();
    after.backend.activateQuitWork();
    await expect(after.rpc(RUNTIME_METHODS.quitWorkList)).resolves.toEqual([
      expect.objectContaining({ id: item!.id, resumable: false, openSession: true }),
    ]);
    expect(nativeWrites(f.requests.slice(before))).toEqual([]);
    expect(f.queued).toEqual(originalQueue);
  });

  it("removes only the verified continuation when native reorder is unsupported", async () => {
    const f = await fixture({ cannotReorder: true });
    await f.enqueueNativeBeforeUpgrade("First queued");
    await f.enqueueNativeBeforeUpgrade("Second queued");
    const originalQueue = structuredClone(f.queued);
    const recovery = await f.interruptWithinHost();
    const reason = vi.fn();

    expect(await recovery.resume(reason)).toBe("manual-required");
    expect(reason).toHaveBeenCalledWith("quit-work-queue-unconfirmed");
    expect(f.queued).toEqual(originalQueue);
    expect(f.nativeRuns).toEqual(["Original task"]);
    expect(f.requests.filter(({ method }) => method === "thread/queue/start")).toEqual([]);
    expect(f.requests.filter(({ method }) => method === "thread/queue/delete")).toEqual([
      { method: "thread/queue/delete", params: { threadId, queuedSubmissionId: "queued-3" } },
    ]);
  });

  it.each([
    ["thread/queue/list", "thread/queue/add", false],
    ["thread/queue/reorder", undefined, false],
    ["thread/queue/add", undefined, true],
    ["thread/queue/start", undefined, true],
  ] as const)(
    "anchors a synchronous continuation denial to the actual RPC step (%s)",
    async (method, after, restricted) => {
      const f = await fixture({ account: "account-a", routing: "routing-a" });
      await f.enqueueNativeBeforeUpgrade("Queued before upgrade");
      const original = structuredClone(f.queued);
      const recovery = await f.interruptWithinHost();
      const first = f.requests.length;
      f.rejectQueueMethod(method, "model_not_in_accessible_catalog", after);

      await expect(recovery.resume()).resolves.toBe("unknown");
      const requests = f.requests.slice(first);
      const writes = nativeWrites(requests).map(({ method }) => method);
      expect(writes).toEqual([
        "thread/resume",
        "thread/queue/add",
        ...(method === "thread/queue/reorder" || method === "thread/queue/start"
          ? ["thread/queue/reorder"]
          : []),
        ...(method === "thread/queue/start" ? ["thread/queue/start"] : []),
      ]);
      if (after) {
        expect(requests[requests.findIndex(({ method }) => method === after) + 1]).toMatchObject({
          method,
        });
      }
      expect(f.queued.filter((item) => item.clientUserMessageId !== recovery.id)).toEqual(original);
      expect(f.queued.filter((item) => item.clientUserMessageId === recovery.id)).toHaveLength(
        method === "thread/queue/add" ? 0 : 1,
      );
      expect(readControlReceipt(f.data, { requestId: recovery.id, deviceId })).toMatchObject({
        status: "unknown",
      });

      const options = await f.before.session({
        operation: "provider-options",
        agent: "codex",
        workspaceId: "workspace",
      });
      expect(options).toMatchObject({
        models: [
          expect.objectContaining({
            id: model,
            availability: restricted
              ? { available: false, reason: "account-restricted" }
              : { available: true, verification: "on-use" },
          }),
        ],
      });
      expect(f.nativeRuns).toEqual(["Original task"]);
    },
  );

  it.each([
    ["lost native reply", undefined, undefined],
    ["catalog rejection at reorder", "thread/queue/reorder", "model_not_in_accessible_catalog"],
    ["catalog rejection at start", "thread/queue/start", "model_not_in_accessible_catalog"],
    ["busy at start", "thread/queue/start", "server_busy"],
  ] as const)(
    "keeps a continuation with %s unconfirmed across restart without resubmitting",
    async (_label, method, message) => {
      const f = await fixture({ lostContinuationAdd: method === undefined });
      await f.enqueueNativeBeforeUpgrade("First queued");
      await f.enqueueNativeBeforeUpgrade("Second queued");
      const originalQueue = structuredClone(f.queued);
      const recovery = await f.interruptWithinHost();
      const { id } = recovery;
      if (method && message) f.rejectQueueMethod(method, message);
      // Model a process terminating after the original claim hit disk. The
      // receipt and the queue still come from the real provider and native server.
      writeFileSync(
        join(f.data, "quit-work.json"),
        JSON.stringify({
          version: 1,
          entries: [
            {
              id,
              sessionId: f.sessionId,
              title: "Quit fixture",
              agent: "codex",
              turnId: f.firstTurn,
              evidence: recovery.evidence,
              phase: "claimed",
              reported: false,
            },
          ],
        }),
      );
      await expect(recovery.resume()).resolves.toBe("unknown");
      await f.before.backend.closeAsync();

      const after = await f.boot();
      after.backend.activateQuitWork();
      const unconfirmed = [
        expect.objectContaining({
          id,
          sessionId: f.sessionId,
          status: "unknown",
          resumable: false,
        }),
      ];
      await vi.waitFor(async () =>
        expect(await after.rpc(RUNTIME_METHODS.quitWorkList)).toEqual(unconfirmed),
      );
      expect(f.queued.filter((item) => item.clientUserMessageId !== id)).toEqual(originalQueue);
      expect(f.queued.filter((item) => item.clientUserMessageId === id)).toHaveLength(1);
      expect(readControlReceipt(f.data, { requestId: id, deviceId })).toMatchObject({
        status: "unknown",
      });
      expect(f.requests.some((request) => request.method === "thread/queue/delete")).toBe(false);
      await after.backend.closeAsync();

      const reopened = await f.boot();
      reopened.backend.activateQuitWork();
      await expect(reopened.rpc(RUNTIME_METHODS.quitWorkList)).resolves.toEqual(unconfirmed);
      expect(
        f.requests.filter(
          ({ method, params }) =>
            method === "thread/queue/add" && params.clientUserMessageId === id,
        ),
      ).toHaveLength(1);
      expect(f.nativeRuns).toEqual(["Original task"]);
    },
  );
});

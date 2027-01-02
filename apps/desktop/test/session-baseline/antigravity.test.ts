import { SessionProviderRegistry } from "../../../../packages/backend/src/session-provider";
// @vitest-environment node
import { AntigravitySharedBindings } from "../../../../packages/backend/src/agents/antigravity/shared-binding";
import { AntigravitySessions } from "../../../../packages/backend/src/agents/antigravity/antigravity-sessions";
import { privateHistorySource } from "../../../../packages/backend/src/agents/antigravity/private-history-source";
import { AntigravityWriter } from "../../../../packages/backend/src/agents/antigravity/antigravity-writer";
import { renameSync, statSync } from "node:fs";
import {
  AcpSessionCommandQueue,
  AcpSharedSessions,
} from "../../../../packages/backend/src/agents/antigravity/acp-shared-sessions";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareAntigravityControlLaunch } from "../../../../packages/backend/src/agents/acp/native-launch";
import * as antigravityAdmission from "../../../../packages/backend/src/agents/antigravity/admission-trace";
import {
  AntigravityAcp,
  type AcpEvent,
} from "../../../../packages/backend/src/agents/antigravity/antigravity-acp";
import { AntigravityManagedRunner } from "../../../../packages/backend/src/agents/antigravity/antigravity-managed-runner";
import { AntigravityDispatchStore } from "../../../../packages/backend/src/agents/antigravity/dispatch-store";
import { AntigravitySessionProvider } from "../../../../packages/backend/src/agents/antigravity/session-provider";
import * as privateLease from "../../../../packages/backend/src/agents/antigravity/session-lease";
import * as writeGate from "../../../../packages/backend/src/agents/antigravity/write-gate";
import { AntigravitySharedProcess } from "../../../../packages/backend/src/agents/antigravity/shared-process";
import * as processHost from "../../../../packages/backend/src/agents/antigravity/shared-process-host";
import { ClaudeManagedReadOwner } from "../../../../packages/backend/src/agents/claude/claude-managed-read";
import { openManagedLedger } from "../../../../packages/backend/src/managed-ledger";
import { Commands } from "../../../../packages/backend/src/commands";
import { inspectWorkspace } from "../../../../packages/backend/src/asset-scanner";
import { LeadReportPumps } from "../../../../packages/backend/src/orchestration/lead-report-pumps";
import { ensureWorkerDispatchTable } from "../../../../packages/backend/src/orchestration/worker-dispatch-types";
import type { AntigravityD4WriteObserver } from "../../../../packages/backend/src/agents/antigravity/d4-write-observer";
import { OrchestrationService } from "../../../../packages/backend/src/orchestration-service";
import {
  sessionResultProjectors,
  type SessionProviderResponse,
} from "../../../../packages/backend/src/session-provider";
import { SessionReaders } from "../../../../packages/backend/src/session-readers";
import type { NativeSession } from "../../../../packages/backend/src/session-store";
import {
  managedBindingHostId,
  readManagedBinding,
  registerManagedBinding,
} from "../../../../packages/backend/src/sessions/managed-bindings";
import * as controlAdmission from "../../../../packages/backend/src/sessions/control-admission";
import { SerialSessionQueue } from "../../../../packages/backend/src/sessions/serial-session-queue";
import {
  beginSharedSlotLease,
  readSharedSlotLease,
  retireSharedSlotLease,
} from "../../../../packages/backend/src/sessions/shared-slot-leases";
import { observeSqliteLockAcquisition } from "../../../../packages/backend/src/sqlite-lock-timing";
import { BackendStore } from "../../../../packages/backend/src/store";
import { WebReadRequests } from "../../../../packages/backend/src/web-read";
import { ClaudeHostScheduler } from "../../electron/main/web/claude-scheduler";
import { startBackend, startHost } from "./harness";
import { readAntigravityHistorySearch } from "../fixtures/antigravity-history-search";
import { connectRuntimeClaudeTerminal } from "../fixtures/claude-bridge";

const nativeId = "eba1a000-0000-4000-8000-000000000000";
const localId = "antigravity-local-v1-app-baseline";
const allowed = { available: true };

it.each([
  ["darwin", true],
  ["linux", false],
  ["win32", false],
] as const)("projects host capabilities on %s", (platform, supported) => {
  const raw = { sessionId: nativeId, status: "idle", features: { send: allowed } };
  const capabilities = sessionResultProjectors.capabilities;
  const antigravity = capabilities("antigravity", raw, platform);
  expect(antigravity.provider).not.toHaveProperty("projectAgentPlatforms");
  expect(antigravity).toMatchObject({
    provider: { projectAgent: { lead: supported, worker: supported } },
    features: raw.features,
  });
  expect(capabilities("codex", raw, platform).provider?.projectAgent).toEqual({
    lead: true,
    worker: true,
    workerServiceTiers: true,
  });
});

type Frame = {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: object;
  result?: object;
};

function fakeAcp(nativeMode = "default") {
  let notify: (frame: Omit<Frame, "jsonrpc">) => void;
  let createNativeSession: (() => string) | undefined;
  let onPrompt: (() => void) | undefined;
  let onClose: ((frame: Frame) => void) | undefined;
  let onResume: (() => void) | undefined;
  let listedSessions: { sessionId: string; cwd: string }[] | undefined;
  let pendingEvent: { matches(event: AcpEvent): boolean; consumed(): void } | undefined;
  const receive = (frame: Omit<Frame, "jsonrpc">, matches: (event: AcpEvent) => boolean) => {
    if (pendingEvent) throw new Error("Already waiting for an ACP event");
    const event = Promise.withResolvers<void>();
    pendingEvent = { matches, consumed: event.resolve };
    notify(frame);
    return event.promise;
  };
  const promptReplies = new WeakMap<
    Frame,
    {
      answer(frame: Omit<Frame, "jsonrpc">): void;
      complete?: () => void;
    }
  >();
  let promptCapabilities: Record<string, boolean> | undefined;
  const frames: Frame[] = [];
  const config: Record<string, string> = {
    model: "flash",
    thought_level: "high",
    mode: nativeMode,
  };
  const choices: Record<string, string[]> = {
    model: ["flash", "sonnet"],
    thought_level: ["low", "high"],
    mode: ["default", "accept-edits", "auto", "plan"],
  };
  const configOptions = () =>
    Object.entries(config).map(([id, currentValue]) => ({
      id,
      type: "select",
      currentValue,
      options: choices[id]!.map((value) => ({ value, name: value })),
    }));
  const spawn = vi
    .spyOn(AntigravityAcp, "spawn")
    .mockImplementation((_executable, _args, _cwd, _environment, options) => {
      const fromAgent = new PassThrough();
      const toAgent = new PassThrough();
      const answer = (frame: Omit<Frame, "jsonrpc">) =>
        fromAgent.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
      notify = answer;

      const awaiting = new Map<string, { complete?: () => void }>();
      toAgent.setEncoding("utf8");
      toAgent.on("data", (data: string) => {
        const frame = JSON.parse(data) as Frame;
        frames.push(frame);
        if (frame.method === "initialize")
          answer({
            id: frame.id,
            result: {
              protocolVersion: 1,
              agentInfo: { name: "Antigravity ACP Server", version: "1.5.14" },
              agentCapabilities: {
                loadSession: true,
                ...(promptCapabilities && { promptCapabilities }),
                ...((listedSessions || options?.sharedSessions) && {
                  sessionCapabilities: {
                    ...(listedSessions && { list: {} }),
                    ...(options?.sharedSessions && { resume: {}, close: {} }),
                  },
                }),
              },
            },
          });
        if (frame.method === "session/list")
          answer({ id: frame.id, result: { sessions: listedSessions ?? [] } });
        if (frame.method === "session/load" || frame.method === "session/resume") {
          if (frame.method === "session/resume") onResume?.();
          answer({ id: frame.id, result: { configOptions: configOptions() } });
        }
        if (frame.method === "session/close") {
          onClose?.(frame);
          answer({ id: frame.id, result: {} });
        }
        // A session the CLI opens for its options; without a message it is never stored.
        if (frame.method === "session/new")
          answer({
            id: frame.id,
            result: {
              sessionId: createNativeSession?.() ?? "options-probe",
              configOptions: configOptions(),
            },
          });
        if (frame.method === "session/prompt") {
          const prompt = { answer };
          promptReplies.set(frame, prompt);
          awaiting.set(String(frame.id), prompt);
          onPrompt?.();
        }
        if (frame.method === "session/set_config_option") {
          const { configId, value } = frame.params as { configId: string; value: string };
          config[configId] = value;
          answer({ id: frame.id, result: { configOptions: configOptions() } });
        }
      });
      const client = new AntigravityAcp(fromAgent, toAgent, options);
      const nextEvent = client.nextEvent.bind(client);
      let consumedPrompt: string | undefined;
      let consumed: (() => void) | undefined;
      client.nextEvent = async (timeout) => {
        if (consumedPrompt) {
          awaiting.get(consumedPrompt)?.complete?.();
          awaiting.delete(consumedPrompt);
          consumedPrompt = undefined;
        }
        // Asking for the next event proves the reader applied the previous one.
        consumed?.();
        consumed = undefined;
        const event = await nextEvent(timeout);
        if (event?.type === "response" && event.method === "session/prompt")
          consumedPrompt = String(event.id);
        if (event && pendingEvent?.matches(event)) {
          consumed = pendingEvent.consumed;
          pendingEvent = undefined;
        }
        return event;
      };
      return client;
    });
  return {
    frames,
    receive,
    finish: (frame: Frame) => {
      const completed = Promise.withResolvers<void>();
      const prompt = promptReplies.get(frame);
      if (!prompt) throw new Error("No ACP prompt to finish");
      prompt.complete = completed.resolve;
      prompt.answer({ id: frame.id, result: { stopReason: "end_turn" } });
      return completed.promise;
    },
    notify: (frame: Omit<Frame, "jsonrpc">) => notify(frame),
    setPromptCapabilities: (value: Record<string, boolean> | undefined) => {
      promptCapabilities = value;
    },
    onCreate: (create: () => string) => {
      createNativeSession = create;
    },
    onPrompt: (callback: () => void) => {
      onPrompt = callback;
    },
    onClose: (callback?: (frame: Frame) => void) => {
      onClose = callback;
    },
    onResume: (callback?: () => void) => {
      onResume = callback;
    },
    setNativeOption: (key: string, value: string) => {
      config[key] = value;
    },
    listSessions: (sessions: { sessionId: string; cwd: string }[]) => {
      listedSessions = sessions;
    },
    spawn,
  };
}

describe("Antigravity session baseline through HTTP, backend RPC and ACP frames", () => {
  let root: string;
  let workspace: string;
  let backend: Awaited<ReturnType<typeof startBackend>>;
  let host: Awaited<ReturnType<typeof startHost>>;
  let acp: ReturnType<typeof fakeAcp>;
  let nativeSessions: NativeSession[];
  let sessionId: string;
  let localSessionId: string;
  const projectAgentPlatform = "darwin";

  const openBackend = (
    reuseData = false,
    enableAcp = true,
    privateRoot?: string,
    support?: "shared" | "shallow" | "ordinary",
  ) => {
    const home = join(privateRoot ?? root, "home");
    return startBackend({
      data: join(privateRoot ?? root, "backend"),
      workspace,
      environment: {
        HOME: home,
        ...(privateRoot && !support && { AGENTKIB_ANTIGRAVITY_PRIVATE_ROOT: privateRoot }),
        ...(support === "shallow" && { AGENTKIB_ANTIGRAVITY_SUPPORT: "shallow" }),
        USERPROFILE: home,
        CODEX_HOME: join(home, ".codex"),
        PATH: root,
        AGENTKIB_ENABLE_ANTIGRAVITY_ACP: enableAcp ? "1" : "0",
        AGENTKIB_HOST_ATTACHMENTS_DIRS: JSON.stringify([join(root, "host", "attachments")]),
      },
      indexSessions: true,
      reuseData,
      projectAgentPlatform,
    });
  };

  beforeEach(async () => {
    vi.spyOn(AntigravityWriter.prototype, "refusal").mockResolvedValue(null);
    root = await realpath(await mkdtemp(join(tmpdir(), "ak-baseline-acp-")));
    workspace = join(root, "workspace");
    const data = join(root, "backend");
    const home = join(root, "home");
    await Promise.all([mkdir(workspace), mkdir(home)]);
    const trajectory = join(home, ".gemini", "antigravity-cli", "conversations");
    await mkdir(trajectory, { recursive: true });
    await writeFile(join(trajectory, nativeId + ".db"), "fixture trajectory identity");
    nativeSessions = [nativeId, localId].map((native_ref) => ({
      native_ref,
      agent: "antigravity",
      title: "Antigravity baseline history",
      origin: "interactive",
      created_at: null,
      updated_at: null,
      message_count: 2,
      git_branch: null,
      archived: false,
      sidechain: false,
      availability: "readable",
    }));
    const read = SessionReaders.prototype.list;
    vi.spyOn(SessionReaders.prototype, "list").mockImplementation(
      function (this: SessionReaders, agent, cwd, selection) {
        if (agent === "antigravity")
          return Promise.resolve({ sessions: nativeSessions, incomplete: false });
        return read.call(this, agent, cwd, selection);
      },
    );
    vi.spyOn(SessionReaders.prototype, "antigravityControlExecutable").mockReturnValue(
      join(root, "synthetic-acp"),
    );
    vi.spyOn(SessionReaders.prototype, "antigravityReadHandoff").mockResolvedValue({
      compact_summary: null,
      messages: [],
      omitted_tool_count: 0,
      warnings: [],
    });
    vi.spyOn(AntigravitySharedBindings.prototype, "supportsCreate", "get").mockReturnValue(false);
    acp = fakeAcp();
    backend = await openBackend();
    const store = new BackendStore(join(data, "agentkib.db"));
    try {
      store.sessions.sync("workspace", "antigravity", nativeSessions);
      sessionId = store.sessions.id("antigravity", nativeId);
      localSessionId = store.sessions.id("antigravity", localId);
    } finally {
      store.close();
    }
    host = await startHost({
      root,
      workspace,
      rpc: backend.rpc,
      enableClaudeScheduler: true,
      projectAgentPlatform,
    });
  });

  afterEach(async () => {
    try {
      await host?.dispose();
    } finally {
      try {
        await backend?.close();
      } finally {
        vi.restoreAllMocks();
        if (root) await rm(root, { recursive: true, force: true });
      }
    }
  });

  const live = (id = sessionId) => host.http(`/live?sessionId=${id}`);

  async function openPrivateBackend(
    restart = false,
    support?: "shared" | "shallow" | "ordinary",
    keepDevice = false,
  ) {
    if (!keepDevice) await host.dispose();
    await backend.close();
    // The configuration must select the private path even on shared-capable hosts.
    vi.spyOn(AntigravitySharedBindings.prototype, "supportsCreate", "get").mockReturnValue(true);
    const privateRoot = join(root, "private");
    if (!restart) await mkdir(privateRoot, { mode: 0o700, recursive: true });
    workspace = join(privateRoot, "workspace");
    if (!restart) {
      await mkdir(workspace);
      await mkdir(join(privateRoot, "home", ".gemini", "antigravity-cli", "conversations"), {
        recursive: true,
      });
    }
    backend = await openBackend(restart, true, privateRoot, support);
    if (keepDevice) return;
    host = await startHost({
      root,
      workspace,
      rpc: (method, params) => backend.rpc(method, params),
      enableClaudeScheduler: true,
      projectAgentPlatform,
    });
  }

  function newPrivateNativeSession(
    id: string,
    cwd = workspace,
    library = join(root, "private", "home", ".gemini", "antigravity-cli"),
  ) {
    new DatabaseSync(join(library, "conversations", id + ".db")).close();
    const summaries = new DatabaseSync(join(library, "conversation_summaries.db"));
    try {
      summaries.exec(
        "CREATE TABLE IF NOT EXISTS conversation_summaries(conversation_id TEXT PRIMARY KEY, workspace_uris TEXT)",
      );
      summaries
        .prepare("INSERT OR REPLACE INTO conversation_summaries VALUES(?,?)")
        .run(id.toLowerCase(), JSON.stringify([pathToFileURL(cwd).href]));
    } finally {
      summaries.close();
    }
    return id;
  }

  const privateLedger = (readOnly = true) =>
    new DatabaseSync(join(root, "private", "backend", "codex-managed", "executions.sqlite"), {
      readOnly,
    });

  function privateLedgerValue(sql: string, value: string) {
    const db = privateLedger();
    try {
      const row = db.prepare(sql).get(value);
      return row && Object.values(row)[0];
    } finally {
      db.close();
    }
  }

  const privateRequest = () => ({
    agent: "antigravity",
    bootId: host.bootId,
    workspaceId: "workspace",
    requestId: randomUUID(),
    prompt: "Start the private Worker",
  });

  async function installSharedAcp(
    sharedNative: string,
    observeD4Write?: AntigravityD4WriteObserver,
  ) {
    vi.mocked(SessionReaders.prototype.antigravityControlExecutable).mockReturnValue(
      await realpath(process.execPath),
    );
    const pid = 101;
    let owner: AntigravitySharedProcess | undefined;
    vi.spyOn(AntigravityWriter.prototype, "sharedRefusal").mockResolvedValue(null);
    vi.spyOn(processHost, "antigravitySharedProcess").mockImplementation((options, mode) => {
      if (mode === "existing") return owner;
      return (owner ??= new AntigravitySharedProcess(options, {
        lock: () => ({ unlock: () => {}, ownershipExisted: false }),
        scanOwnership: () => {},
        inspect: () => ({
          kind: "live",
          pid,
          pgid: pid,
          executable: options.executable,
          startTime: "1797000000:000001",
        }),
        groupGone: () => true,
        terminate: async () => true,
        now: Date.now,
        wait: async () => {},
        async spawn(_options, slot, lifecycle) {
          lifecycle.beforeSpawn();
          await mkdir(join(slot, "conversations"), { recursive: true });
          acp.onCreate(() => newPrivateNativeSession(sharedNative, workspace, slot));
          const ticket = await prepareAntigravityControlLaunch(options.executable);
          const peer = AntigravityAcp.spawn(ticket, [], slot, options.environment, {
            sharedSessions: {},
            afterExit: lifecycle.onExit,
            observeD4Write,
          });
          vi.spyOn(peer, "childPid", "get").mockReturnValue(pid);
          return peer;
        },
      }));
    });
    return { close: () => owner?.close() };
  }

  async function openTerminalLead() {
    const native = randomUUID();
    const project = join(
      root,
      "private",
      "home",
      ".claude",
      "projects",
      workspace.replace(/[^a-zA-Z0-9]/g, "-"),
    );
    const first = randomUUID();
    const rows = [
      {
        type: "user",
        uuid: first,
        parentUuid: null,
        message: { role: "user", content: "Existing terminal task" },
      },
      {
        type: "assistant",
        uuid: randomUUID(),
        parentUuid: first,
        message: {
          role: "assistant",
          model: "fixture-model",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Existing terminal answer" }],
        },
      },
    ];
    await mkdir(project, { recursive: true });
    await writeFile(
      join(project, native + ".jsonl"),
      rows
        .map((row) =>
          JSON.stringify({
            sessionId: native,
            cwd: workspace,
            timestamp: new Date().toISOString(),
            ...row,
          }),
        )
        .join("\n") + "\n",
    );
    await backend.rpc("workspace.refreshSessions", { workspaceId: "workspace", force: true });
    const store = new BackendStore(join(root, "private", "backend", "agentkib.db"));
    const id = store.sessions.id("claude-code", native);
    store.close();
    const terminal = await connectRuntimeClaudeTerminal(
      (method, params) => backend.rpc(method, params) as Promise<Record<string, unknown>>,
      workspace,
      id,
      native,
    );
    await terminal.post("/v1/commands", { afterCommandId: null, waitMs: 0, leadTools: true });
    return { id, terminal };
  }

  it.skipIf(process.platform !== "darwin").each([
    { transition: "at lease boundary", outcome: "accepted" },
    { transition: "lease expires after commit", outcome: "not-dispatched" },
    { transition: "pause after commit", outcome: "not-dispatched" },
    { transition: "pause and resume after commit", outcome: "not-dispatched" },
    { transition: "pause after native close", outcome: "unknown" },
    { transition: "another Lead pauses", outcome: "accepted" },
    { transition: "restore original settings after resume", outcome: "accepted" },
    { transition: "pause before restoring settings", outcome: "unknown" },
    { transition: "pause at settings write", outcome: "unknown" },
    { transition: "registry does not forward the permit", outcome: "not-dispatched" },
  ] as const)(
    "checks shared AGY restart at each physical handoff ($transition)",
    async ({ transition, outcome }) => {
      await openPrivateBackend(false, "shared");
      const native = randomUUID();
      let pauseAtSettingsWrite: (() => void) | undefined;
      let settingsWriteChecks = 0;
      const owner = await installSharedAcp(native, ({ phase, method, sessionId }) => {
        if (
          phase === "permit-consumed" &&
          method === "session/set_config_option" &&
          sessionId === native &&
          pauseAtSettingsWrite
        ) {
          settingsWriteChecks++;
          pauseAtSettingsWrite();
        }
      });
      const created = await host.http("/managed/create", privateRequest());
      expect(created).toMatchObject({ status: 200, body: { nativeId: native } });
      const worker = String(created.body.sessionId);
      await finishPrivateCreate(worker, promptFrames().at(-1)!);
      const restoresSettings = transition.includes("settings");

      const wall = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(wall);
      let service: OrchestrationService | undefined;
      const assign = OrchestrationService.prototype.assignWorkers;
      const assignment = vi
        .spyOn(OrchestrationService.prototype, "assignWorkers")
        .mockImplementation(function (this: OrchestrationService, input) {
          service = this;
          return assign.call(this, input);
        });
      try {
        const source = await openTerminalLead();
        expect(
          await source.terminal.local("lead-assign-workers", { workers: [worker] }),
        ).toMatchObject({
          lead: { paused: false },
        });
        expect(service).toBeDefined();
        if (transition === "pause at settings write") {
          pauseAtSettingsWrite = () => service!.pause(source.id);
        }
        const unrelated =
          transition === "another Lead pauses" ? await openTerminalLead() : undefined;
        if (unrelated) {
          expect(await unrelated.terminal.local("lead-designate")).toMatchObject({
            lead: { paused: false },
          });
        }
        const frameStart = acp.frames.length;
        const exec = DatabaseSync.prototype.exec;
        let dispatch: DatabaseSync | undefined;
        let commits = 0;
        const commit = vi
          .spyOn(DatabaseSync.prototype, "exec")
          .mockImplementation(function (this: DatabaseSync, sql) {
            if (
              sql === "BEGIN IMMEDIATE" &&
              !dispatch &&
              new Error().stack?.includes("dispatchManagedCommand")
            )
              dispatch = this;
            exec.call(this, sql);
            if (sql !== "COMMIT" || this !== dispatch) return;
            commits++;
            if (transition === "at lease boundary") clock.mockReturnValue(wall + 35_000);
            if (transition === "lease expires after commit") clock.mockReturnValue(wall + 35_001);
            if (
              transition === "pause after commit" ||
              transition === "pause and resume after commit"
            )
              service!.pause(source.id);
            if (transition === "pause and resume after commit")
              service!.resume(source.id, "agentkib-local-owner");
            if (unrelated) service!.pause(unrelated.id);
          });
        const omitted = transition === "registry does not forward the permit";
        const restart = SessionProviderRegistry.prototype.restartWorker;
        const registry = omitted
          ? vi
              .spyOn(SessionProviderRegistry.prototype, "restartWorker")
              .mockImplementation(function (
                this: SessionProviderRegistry,
                ...args: Parameters<typeof restart>
              ) {
                return Reflect.apply(restart, this, args.slice(0, 4));
              })
          : undefined;
        if (transition === "pause after native close")
          acp.onClose((frame) => {
            if ((frame.params as { sessionId?: string } | undefined)?.sessionId === native)
              service!.pause(source.id);
          });
        if (restoresSettings)
          acp.onResume(() => {
            acp.setNativeOption("model", "sonnet");
            if (transition === "pause before restoring settings") service!.pause(source.id);
          });
        try {
          const result = await source.terminal.postRaw("/v1/lead-call", {
            name: "worker_restart",
            input: { worker: "worker-1" },
          });
          expect(result.status).toBe(200);
          expect.soft(commits).toBe(omitted ? 0 : 1);
          if (registry) expect(registry).toHaveBeenCalledOnce();
          const ack = JSON.parse(result.body.text);
          const steps = acp.frames
            .slice(frameStart)
            .filter(({ method }) => method === "session/close" || method === "session/resume")
            .map(({ method, params }) => [method, (params as { sessionId?: string }).sessionId]);
          const expected =
            outcome === "accepted"
              ? [
                  ["session/close", native],
                  ["session/resume", native],
                ]
              : outcome === "unknown"
                ? [["session/close", native]]
                : [];
          expect.soft(steps).toEqual(
            transition === "pause before restoring settings" ||
              transition === "pause at settings write"
              ? [
                  ["session/close", native],
                  ["session/resume", native],
                ]
              : expected,
          );
          expect.soft(settingsWriteChecks).toBe(transition === "pause at settings write" ? 1 : 0);
          if (restoresSettings)
            expect
              .soft(
                acp.frames
                  .slice(frameStart)
                  .filter(({ method }) => method === "session/set_config_option")
                  .map(({ params }) => params),
              )
              .toEqual(
                outcome === "accepted"
                  ? [{ sessionId: native, configId: "model", value: "flash" }]
                  : [],
              );
          expect.soft(ack).toMatchObject({
            requestId: expect.any(String),
            accepted: outcome === "accepted",
            controlOutcome: outcome,
          });
          const receipt = await backend.rpc(RUNTIME_METHODS.controlReceipt, {
            requestId: ack.requestId,
            deviceId: "agentkib-local-owner",
          });
          expect
            .soft(receipt)
            .toMatchObject(
              omitted
                ? { found: false }
                : { sessionId: worker, operation: "worker-restart", status: outcome },
            );
        } finally {
          acp.onClose();
          acp.onResume();
          commit.mockRestore();
          registry?.mockRestore();
        }
      } finally {
        assignment.mockRestore();
        clock.mockRestore();
        await owner.close();
      }
    },
  );

  function privateLead() {
    const leadId = "offline-claude-lead";
    vi.spyOn(ClaudeManagedReadOwner.prototype, "hasManagedSession").mockImplementation(
      (id) => id === leadId,
    );
    vi.spyOn(ClaudeManagedReadOwner.prototype, "managedWorkspace").mockImplementation((id) =>
      id === leadId ? "workspace" : null,
    );
    const queueReport = vi
      .spyOn(ClaudeManagedReadOwner.prototype, "queueReport")
      .mockImplementation(() => true);
    let service: OrchestrationService | undefined;
    const assign = OrchestrationService.prototype.assignWorkers;
    vi.spyOn(OrchestrationService.prototype, "assignWorkers").mockImplementation(
      function (this: OrchestrationService, input) {
        service = this;
        return assign.call(this, input);
      },
    );
    return {
      lead: (operation: string, fields: Record<string, unknown>) =>
        backend.rpc("claude.managed", {
          operation,
          sessionId: leadId,
          deviceId: "agentkib-local-owner",
          ...fields,
        }),
      call: async (name: string, fields: Record<string, unknown> = {}) => {
        expect(service).toBeDefined();
        return JSON.parse(
          (await service!.call(leadId, name, { worker: "worker-1", ...fields })).text,
        );
      },
      leadId,
      queueReport,
    };
  }

  const promptFrames = () => acp.frames.filter(({ method }) => method === "session/prompt");

  it.skipIf(process.platform === "win32")(
    "does not fall back to a shared owner when the private root is not isolated",
    async () => {
      await openPrivateBackend();
      await chmod(join(root, "private"), 0o755);
      expect(await host.http("/managed/create", privateRequest())).toMatchObject({
        status: 409,
        body: { controlOutcome: "not-dispatched" },
      });
      expect(acp.spawn).not.toHaveBeenCalled();
    },
  );

  it.skipIf(process.platform === "win32")(
    "atomically binds a private session created through HTTP and assigns it as a Worker",
    async () => {
      await openPrivateBackend();
      const id = randomUUID();
      acp.onCreate(() => newPrivateNativeSession(id));
      const request = privateRequest();
      let beforeFrame;
      acp.onPrompt(() => {
        const ledger = privateLedger();
        try {
          beforeFrame = ledger
            .prepare("SELECT phase, result FROM managed_commands WHERE request_id=?")
            .get(request.requestId);
        } finally {
          ledger.close();
        }
      });
      const created = await host.http("/managed/create", request);
      expect(created).toMatchObject({ status: 200, body: { accepted: true, completed: true } });
      expect(beforeFrame).toEqual({ phase: "dispatched", result: null });
      const newSessionId = created.body.sessionId;
      expect(newSessionId).toEqual(expect.any(String));
      expect(acp.spawn).toHaveBeenCalledTimes(1);
      expect(acp.spawn.mock.calls[0]?.[2]).toBe(workspace);
      expect(acp.spawn.mock.calls[0]?.[3].HOME).toBe(join(root, "private", "home"));
      const db = privateLedger();
      try {
        expect(
          db
            .prepare(
              "SELECT session_id,phase,settlement_state FROM managed_commands WHERE request_id=?",
            )
            .get(request.requestId),
        ).toEqual({
          session_id: `antigravity-create:${request.requestId}`,
          phase: "resolved",
          settlement_state: "completed",
        });
        expect(
          db
            .prepare(
              "SELECT native_id,create_request_id,claim_id FROM managed_session_origins WHERE session_id=?",
            )
            .get(newSessionId),
        ).toEqual({
          native_id: id,
          create_request_id: request.requestId,
          claim_id: `antigravity-create:${request.requestId}`,
        });
        expect(
          db
            .prepare(
              "SELECT native_id,storage_scope,slot_id,origin_request_id FROM managed_bindings WHERE session_id=?",
            )
            .get(newSessionId),
        ).toEqual({
          native_id: id,
          storage_scope: "provider-default",
          slot_id: null,
          origin_request_id: request.requestId,
        });
      } finally {
        db.close();
      }
      const [prompt] = promptFrames();
      expect(prompt?.params).toMatchObject({ sessionId: id });
      // A subsequent read must find the original hot runner's actual turn.
      expect(await live(newSessionId)).toMatchObject({
        status: 200,
        body: { status: "running", turnId: String(prompt?.id) },
      });
      await finishPrivateCreate(newSessionId, prompt!);
      const { lead } = privateLead();
      expect(await lead("lead-assignment-options", { candidateIds: [newSessionId] })).toMatchObject(
        { candidates: [{ sessionId: newSessionId, reason: null }] },
      );
      await lead("lead-assign-workers", { workers: [newSessionId] });
      expect(await lead("lead-status", {})).toMatchObject({
        lead: { workers: [{ name: "worker-1", sessionId: newSessionId }] },
      });
      const assignment = privateLedger();
      try {
        const stored = assignment.prepare("SELECT record FROM orchestration_leads").get();
        expect(JSON.parse(String(stored?.record))).toMatchObject({
          lanes: [{ id: expect.any(String), sessionId: newSessionId }],
        });
      } finally {
        assignment.close();
      }
      expect(await host.http("/managed/create", request)).toMatchObject({
        status: 409,
        body: { error: "duplicate_request" },
      });
      expect(await host.http(`/requests/${request.requestId}`)).toMatchObject({
        status: 200,
        body: { status: "accepted", sessionId: newSessionId },
      });
      expect(promptFrames()).toHaveLength(1);
      expect(acp.spawn).toHaveBeenCalledTimes(1);
    },
  );

  function privateRowCount(database: DatabaseSync, table: string) {
    const exists = database
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
      .get(table);
    return exists
      ? Number(database.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count)
      : 0;
  }

  async function createAndAssignPrivateWorker() {
    await openPrivateBackend();
    const native = randomUUID();
    acp.onCreate(() => newPrivateNativeSession(native));
    const request = privateRequest();
    const result = await host.http("/managed/create", request);
    expect(result).toMatchObject({ status: 200, body: { accepted: true, completed: true } });
    const session = result.body.sessionId;
    expect(session).toEqual(expect.any(String));
    const [createFrame] = promptFrames();
    expect(promptFrames()).toHaveLength(1);
    expect(createFrame?.params).toEqual({
      sessionId: native,
      prompt: [{ type: "text", text: request.prompt }],
    });
    const physicalFile = join(
      root,
      "private",
      "home",
      ".gemini",
      "antigravity-cli",
      "conversations",
      native + ".db",
    );
    const stat = statSync(physicalFile, { bigint: true });
    const physicalIdentity = `${stat.dev}:${stat.ino}`;
    const db = privateLedger();
    try {
      // Verify the publication came from the original create transaction.
      expect(
        db
          .prepare(`
        SELECT c.session_id AS claim_id, c.phase, c.settlement_state, b.native_id,
          b.storage_scope, b.ownership_mode, b.slot_id, o.cli_database_identity
        FROM managed_commands c
        JOIN managed_session_origins o ON o.create_request_id=c.request_id AND o.claim_id=c.session_id
        JOIN managed_bindings b ON b.session_id=o.session_id AND b.origin_request_id=c.request_id
        WHERE c.request_id=? AND o.session_id=? AND b.retired_at IS NULL
      `)
          .all(request.requestId, session),
      ).toEqual([
        {
          claim_id: `antigravity-create:${request.requestId}`,
          phase: "resolved",
          settlement_state: "completed",
          native_id: native,
          storage_scope: "provider-default",
          ownership_mode: "agentkib-managed",
          slot_id: null,
          cli_database_identity: physicalIdentity,
        },
      ]);
    } finally {
      db.close();
    }
    await finishPrivateCreate(session, createFrame!);
    const { lead, call, leadId, queueReport } = privateLead();
    expect(await lead("lead-assignment-options", { candidateIds: [session] })).toMatchObject({
      candidates: [{ sessionId: session, reason: null }],
    });
    await lead("lead-assign-workers", { workers: [session] });
    const ledger = privateLedger();
    let lane: string;
    try {
      const row = ledger
        .prepare("SELECT record FROM orchestration_leads WHERE session_id=?")
        .get(leadId);
      const { lanes } = JSON.parse(String(row?.record)) as {
        lanes: { id: string; sessionId: string }[];
      };
      expect(lanes).toEqual([
        expect.objectContaining({ id: expect.any(String), sessionId: session }),
      ]);
      lane = lanes[0]!.id;
    } finally {
      ledger.close();
    }
    expect(promptFrames()).toHaveLength(1);
    return {
      call,
      createFrame,
      request,
      session,
      native,
      physicalIdentity,
      leadId,
      lane,
      queueReport,
    };
  }

  it.skipIf(process.platform === "win32")(
    "dispatches the first strict-private Worker send from a production-created binding",
    async () => {
      const worker = await createAndAssignPrivateWorker();
      const admission = vi.spyOn(controlAdmission, "admitAcpSend");
      const dispatch = vi.spyOn(antigravityAdmission, "antigravityWorkerDispatch");
      const control = vi.spyOn(WebReadRequests.prototype, "managedControl");
      const cold = privateLedger();
      try {
        expect(
          cold.prepare("SELECT name FROM sqlite_schema WHERE name='worker_dispatches'").get(),
        ).toBeUndefined();
      } finally {
        cold.close();
      }
      const text = "M5 strict-private first assignment";
      const before = await live(worker.session);
      expect(before).toMatchObject({
        status: 200,
        body: { runtimeBootId: expect.any(String), status: "idle", sendEnabled: true },
      });
      const result = await worker.call("worker_send", { text });
      expect(result).toMatchObject({
        accepted: true,
        controlOutcome: "accepted",
        requestId: expect.any(String),
      });
      expect(result.requestId).not.toBe(worker.request.requestId);
      const sendIdentity = {
        sessionId: worker.session,
        requestId: result.requestId,
        deviceId: "agentkib-local-owner",
        runtimeBootId: before.body.runtimeBootId,
      };
      expect(control.mock.calls.map(([request]) => request)).toEqual([
        expect.objectContaining(sendIdentity),
      ]);
      expect(admission.mock.calls.map(([request]) => request)).toEqual([
        expect.objectContaining(sendIdentity),
      ]);
      expect(dispatch).toHaveBeenCalledTimes(1);

      const [create, prompt] = promptFrames();
      expect(create).toEqual(worker.createFrame);
      expect(promptFrames()).toHaveLength(2);
      expect(prompt?.params).toEqual({
        sessionId: worker.native,
        prompt: [{ type: "text", text }],
      });
      const db = privateLedger();
      try {
        expect(
          db.prepare("SELECT name FROM sqlite_schema WHERE name='worker_dispatches'").get(),
        ).toEqual({ name: "worker_dispatches" });
        expect(
          db
            .prepare(`
          SELECT request_id,lead_id,lane_id,worker_id,workspace_id,device_id,operation,source
          FROM worker_dispatches
        `)
            .all(),
        ).toEqual([
          {
            request_id: result.requestId,
            lead_id: worker.leadId,
            lane_id: worker.lane,
            worker_id: worker.session,
            workspace_id: "workspace",
            device_id: "agentkib-local-owner",
            operation: "send",
            source: "worker-send",
          },
        ]);
        const [command] = db
          .prepare(
            `SELECT request_id,evidence,result,ledger_row_state,preservation_state,settlement_state
             FROM managed_commands WHERE session_id=?`,
          )
          .all(worker.session);
        expect(db.prepare("SELECT COUNT(*) AS count FROM managed_commands").get()).toEqual({
          count: 2,
        });
        expect(command).toMatchObject({
          request_id: result.requestId,
          ledger_row_state: "resolved",
          preservation_state: "unknown-unproven",
          settlement_state: "withheld",
        });
        expect(JSON.parse(String(command?.result))).toMatchObject({
          requestId: result.requestId,
          sessionId: worker.session,
          accepted: true,
          completed: false,
        });
        expect(privateRowCount(db, "worker_report_deliveries")).toBe(0);
        expect(privateRowCount(db, "worker_report_lane_bindings")).toBe(0);
        expect(JSON.parse(String(command?.evidence))).toMatchObject({
          sessionId: worker.session,
          nativeId: worker.native,
          workspaceId: "workspace",
          runtimeBootId: before.body.runtimeBootId,
          cliDatabaseIdentity: worker.physicalIdentity,
        });
      } finally {
        db.close();
      }
      expect(await worker.call("worker_read", { requestId: result.requestId })).toMatchObject({
        receipt: { requestId: result.requestId, controlOutcome: "accepted" },
      });

      expect(worker.queueReport).not.toHaveBeenCalled();
      const reportFinished = Promise.withResolvers<void>();
      const finish = LeadReportPumps.prototype.finish;
      vi.spyOn(LeadReportPumps.prototype, "finish").mockImplementation(
        function (this: LeadReportPumps, leadId) {
          finish.call(this, leadId);
          if (leadId === worker.leadId) reportFinished.resolve();
        },
      );
      const reply = "Private Worker first task completed.";
      const messageId = "m5-first-reply";
      await acp.receive(
        {
          method: "session/update",
          params: {
            sessionId: worker.native,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId,
              content: { type: "text", text: reply },
            },
          },
        },
        (event) =>
          event.type === "session-update" &&
          event.sessionId === worker.native &&
          event.update.sessionUpdate === "agent_message_chunk" &&
          event.update.messageId === messageId,
      );
      expect(await live(worker.session)).toMatchObject({
        status: 200,
        body: { status: "running", turnId: String(prompt?.id) },
      });
      const inFlight = privateLedger();
      try {
        const command = inFlight
          .prepare(
            `SELECT result,ledger_row_state,preservation_state,settlement_state
             FROM managed_commands WHERE request_id=? AND session_id=?`,
          )
          .get(result.requestId, worker.session);
        expect(command?.settlement_state, "reply fragments cannot complete the command").toBe(
          "withheld",
        );
        expect(command).toMatchObject({
          ledger_row_state: "resolved",
          preservation_state: "unknown-unproven",
        });
        expect(JSON.parse(String(command?.result))).toMatchObject({
          requestId: result.requestId,
          sessionId: worker.session,
          accepted: true,
          completed: false,
        });
        expect(privateRowCount(inFlight, "worker_report_deliveries")).toBe(0);
        expect(privateRowCount(inFlight, "worker_report_lane_bindings")).toBe(0);
      } finally {
        inFlight.close();
      }
      expect(worker.queueReport).not.toHaveBeenCalled();
      await finishPrivateCreate(worker.session, prompt!);
      await reportFinished.promise;
      expect(worker.queueReport).toHaveBeenCalledTimes(1);
      const [recipient, device, report, reportId] = worker.queueReport.mock.calls[0]!;
      expect({ recipient, device, reportId }).toEqual({
        recipient: worker.leadId,
        device: sendIdentity.deviceId,
        reportId: expect.any(String),
      });
      expect(report).toContain(reply);
      expect(report).toContain("worker-1");
      expect(report).toContain("turn ended: completed");
      const settledLedger = privateLedger();
      try {
        expect(
          settledLedger.prepare("SELECT COUNT(*) AS count FROM worker_dispatches").get(),
        ).toEqual({ count: 1 });
        expect(
          settledLedger.prepare("SELECT COUNT(*) AS count FROM managed_commands").get(),
        ).toEqual({ count: 2 });
        const settled = settledLedger
          .prepare(`
          SELECT result, ledger_row_state, preservation_state, settlement_state
          FROM managed_commands WHERE request_id=? AND session_id=?
        `)
          .get(result.requestId, worker.session);
        expect(settled).toMatchObject({
          ledger_row_state: "resolved",
          preservation_state: "not-applicable",
          settlement_state: "completed",
        });
        expect(JSON.parse(String(settled?.result))).toMatchObject({
          requestId: result.requestId,
          sessionId: worker.session,
          accepted: true,
          completed: true,
          completionObserved: true,
          controlOutcome: "accepted",
        });
        const tasks = settledLedger
          .prepare(
            "SELECT lead_id,lane_id,request_id,source,turn_id FROM orchestration_worker_tasks",
          )
          .all();
        expect(tasks).toEqual([
          {
            lead_id: worker.leadId,
            lane_id: worker.lane,
            request_id: result.requestId,
            source: "worker-send",
            turn_id: expect.any(String),
          },
        ]);
        const turnId = tasks[0]!.turn_id;
        expect(turnId).toBe(result.requestId);
        const eventId = createHash("sha256")
          .update(JSON.stringify([worker.lane, turnId, "turn-ended"]))
          .digest("hex");
        expect(privateRowCount(settledLedger, "worker_report_deliveries")).toBe(1);
        const reports = settledLedger
          .prepare("SELECT session_id,report_id,view FROM worker_report_deliveries")
          .all();
        expect(reports).toEqual([
          { session_id: worker.leadId, report_id: reportId, view: expect.any(String) },
        ]);
        expect(JSON.parse(String(reports[0]!.view))).toMatchObject({
          reportId,
          parts: [
            {
              eventId,
              workerTurnId: turnId,
              workerSessionId: worker.session,
              workerName: "worker-1",
              kind: "turn-ended",
              outcome: "completed",
              taskRequestIds: [result.requestId],
            },
          ],
        });
        expect(
          settledLedger
            .prepare("SELECT session_id,report_id,lane_id FROM worker_report_lane_bindings")
            .all(),
        ).toEqual([{ session_id: worker.leadId, report_id: reportId, lane_id: worker.lane }]);
      } finally {
        settledLedger.close();
      }
      expect(promptFrames()).toHaveLength(2);
      expect(acp.spawn).toHaveBeenCalledTimes(1);
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not read the create number or a contradictory strict-private Worker receipt as accepted",
    async () => {
      const worker = await createAndAssignPrivateWorker();
      const result = await worker.call("worker_send", { text: "Read this exact dispatch" });
      expect(result).toMatchObject({ accepted: true, requestId: expect.any(String) });
      expect(result.requestId).not.toBe(worker.request.requestId);
      const read = (requestId: string) => worker.call("worker_read", { requestId });
      const noDispatch = await read(worker.request.requestId);
      expect(noDispatch).toEqual({
        accepted: false,
        reason: "session-unavailable",
        controlOutcome: "not-dispatched",
      });
      expect(await read(result.requestId)).toEqual({
        worker: "worker-1",
        receipt: { requestId: result.requestId, controlOutcome: "accepted" },
      });
      const db = privateLedger(false);
      try {
        expect(
          db
            .prepare(
              "UPDATE managed_commands SET result=json_set(result,'$.runtimeBootId',?) WHERE request_id=? AND session_id=?",
            )
            .run(randomUUID(), result.requestId, worker.session).changes,
        ).toBe(1);
      } finally {
        db.close();
      }
      expect(await read(result.requestId)).toEqual({
        worker: "worker-1",
        receipt: { requestId: result.requestId, controlOutcome: "unknown" },
      });
      expect(promptFrames()).toHaveLength(2);
      expect(worker.queueReport).not.toHaveBeenCalled();
    },
  );

  it.skipIf(process.platform === "win32").each([
    ["writer appears after draft admission", "session-open-elsewhere"],
    ["queue backlog after draft admission", "session-busy"],
  ] as const)("refuses the first strict-private Worker send when %s", async (scenario, reason) => {
    const worker = await createAndAssignPrivateWorker();
    let enteredControl = false;
    let enteredPromptAdmission = false;
    let processSamplesAtPromptAdmission = 0;
    const admitPrompt = AntigravityDispatchStore.prototype.admitPrompt;
    const promptAdmission = vi
      .spyOn(AntigravityDispatchStore.prototype, "admitPrompt")
      .mockImplementation(function (this: AntigravityDispatchStore, ...args) {
        if (enteredControl && args[0] === worker.native) enteredPromptAdmission = true;
        return admitPrompt.apply(this, args);
      });
    vi.mocked(AntigravityWriter.prototype.refusal).mockRestore();
    vi.spyOn(AntigravityWriter, "supported").mockReturnValue(true);
    const run = Commands.prototype.run;
    vi.spyOn(Commands.prototype, "run").mockImplementation(
      function (this: Commands, program, args, options) {
        if (program !== "/bin/ps") return run.call(this, program, args, options);
        if (enteredPromptAdmission) processSamplesAtPromptAdmission++;
        const rows =
          enteredPromptAdmission && scenario.startsWith("writer")
            ? "80001 1 /Applications/Antigravity.app/Contents/MacOS/Antigravity"
            : "1 0 /sbin/launchd";
        return Promise.resolve({
          bytes: Buffer.from(rows),
          error: "",
          success: true,
          truncated: false,
          exitCode: 0,
        });
      },
    );
    const observeQueue = SerialSessionQueue.prototype.acpWorkerAdmission;
    const queue = vi
      .spyOn(SerialSessionQueue.prototype, "acpWorkerAdmission")
      .mockImplementation(function (this: SerialSessionQueue, id) {
        const observed = observeQueue.call(this, id);
        if (!observed || !enteredControl || !scenario.startsWith("queue")) return observed;
        return { ...observed, workerQueueBacklog: true };
      });
    const managedControl = WebReadRequests.prototype.managedControl;
    const control = vi
      .spyOn(WebReadRequests.prototype, "managedControl")
      .mockImplementation(function (this: WebReadRequests, ...args) {
        enteredControl = true;
        return managedControl.apply(this, args);
      });
    const result = await worker.call("worker_send", { text: "Must not reach the native owner" });
    expect(promptFrames(), "only the create prompt reaches ACP").toHaveLength(1);
    expect(promptFrames()[0]).toEqual(worker.createFrame);
    expect(result).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason,
      requestId: expect.any(String),
    });
    expect(control.mock.calls.map(([request]) => request)).toEqual([
      expect.objectContaining({ sessionId: worker.session, requestId: result.requestId }),
    ]);
    expect(promptAdmission).toHaveBeenCalledExactlyOnceWith(
      worker.native,
      false,
      expect.objectContaining({ sessionId: worker.session }),
    );
    expect(processSamplesAtPromptAdmission).toBeGreaterThan(0);
    if (scenario.startsWith("queue"))
      expect(queue.mock.results.some(({ value }) => value?.workerQueueBacklog === true)).toBe(true);
    const db = privateLedger();
    try {
      expect(db.prepare("SELECT request_id,status,reason FROM worker_dispatches").all()).toEqual([
        { request_id: result.requestId, status: "not-dispatched", reason },
      ]);
      expect(
        db
          .prepare(
            "SELECT request_id,ledger_row_state,settlement_state FROM managed_commands WHERE request_id=?",
          )
          .get(result.requestId),
      ).toEqual({
        request_id: result.requestId,
        ledger_row_state: "resolved",
        settlement_state: "rejected",
      });
      expect(privateRowCount(db, "managed_commands")).toBe(2);
      expect(privateRowCount(db, "orchestration_worker_tasks")).toBe(0);
      expect(privateRowCount(db, "worker_report_deliveries")).toBe(0);
      expect(privateRowCount(db, "worker_report_lane_bindings")).toBe(0);
    } finally {
      db.close();
    }
    expect(worker.queueReport).not.toHaveBeenCalled();
    expect(acp.spawn).toHaveBeenCalledTimes(1);
  });

  it.skipIf(process.platform === "win32")(
    "keeps the first strict-private Worker receipt fenced when its recorded lane mismatches",
    async () => {
      const worker = await createAndAssignPrivateWorker();
      const result = await worker.call("worker_send", { text: "Retain by request and lane" });
      expect(result).toMatchObject({ accepted: true, requestId: expect.any(String) });
      expect(await worker.call("worker_read", { requestId: result.requestId })).toMatchObject({
        receipt: { requestId: result.requestId, controlOutcome: "accepted" },
      });
      const db = privateLedger(false);
      try {
        // Change only the stored dispatch lane after the real send. The live
        // assignment, native frame, command, receipt, and other columns stay intact.
        expect(
          db
            .prepare("UPDATE worker_dispatches SET lane_id=? WHERE request_id=? AND lane_id=?")
            .run(randomUUID(), result.requestId, worker.lane).changes,
        ).toBe(1);
      } finally {
        db.close();
      }
      expect(await worker.call("worker_read", { requestId: result.requestId })).toMatchObject({
        receipt: { requestId: result.requestId, controlOutcome: "unknown" },
      });
      expect(promptFrames()).toHaveLength(2);
      expect(acp.spawn).toHaveBeenCalledTimes(1);
    },
  );

  it.skipIf(process.platform === "win32").each(["lost origin", "unproven receipt"])(
    "rechecks %s after assignment at the first strict-private Worker send",
    async (defect) => {
      const worker = await createAndAssignPrivateWorker();
      const db = privateLedger(false);
      try {
        const changed =
          defect === "lost origin"
            ? db
                .prepare("UPDATE managed_bindings SET origin_request_id=NULL WHERE session_id=?")
                .run(worker.session)
            : db
                .prepare(
                  "UPDATE managed_commands SET result=json_remove(result,'$.fingerprint') WHERE request_id=?",
                )
                .run(worker.request.requestId);
        expect(changed.changes).toBe(1);
      } finally {
        db.close();
      }
      expect(
        await worker.call("worker_send", { text: "Must not reach the native owner" }),
      ).toMatchObject({ accepted: false });
      expect(promptFrames()).toEqual([worker.createFrame]);
      expect(acp.spawn).toHaveBeenCalledTimes(1);
    },
  );

  it.skipIf(process.platform === "win32")(
    "rejects the first strict-private Worker send when the writer changes after assignment",
    async () => {
      const worker = await createAndAssignPrivateWorker();
      const prepared = privateLedger(false);
      try {
        expect(ensureWorkerDispatchTable(prepared)).toBe(true);
      } finally {
        prepared.close();
      }
      vi.mocked(AntigravityWriter.prototype.refusal).mockResolvedValue("session-open-elsewhere");
      expect(
        await worker.call("worker_send", { text: "Must not reach the native owner" }),
      ).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "session-open-elsewhere",
      });
      expect(promptFrames()).toEqual([worker.createFrame]);
      expect(acp.spawn).toHaveBeenCalledTimes(1);
      const db = privateLedger();
      try {
        expect(db.prepare("SELECT COUNT(*) AS count FROM worker_dispatches").get()).toEqual({
          count: 0,
        });
        expect(privateRowCount(db, "orchestration_worker_tasks")).toBe(0);
        expect(privateRowCount(db, "worker_report_deliveries")).toBe(0);
        expect(privateRowCount(db, "worker_report_lane_bindings")).toBe(0);
        expect(worker.queueReport).not.toHaveBeenCalled();
        expect(db.prepare("SELECT request_id FROM managed_commands").all()).toEqual([
          { request_id: worker.request.requestId },
        ]);
      } finally {
        db.close();
      }
    },
  );

  it
    .skipIf(process.platform === "win32")
    .each(["missing native store", "mismatched workspace", "reused native ID"])(
    "refuses a private create with %s before a business frame",
    async (defect) => {
      await openPrivateBackend();
      const id = randomUUID();
      if (defect === "reused native ID") newPrivateNativeSession(id);
      acp.onCreate(() =>
        defect === "mismatched workspace" ? newPrivateNativeSession(id, root) : id,
      );
      expect(await host.http("/managed/create", privateRequest())).toMatchObject({
        status: 409,
        body: { controlOutcome: "not-dispatched" },
      });
      expect(acp.frames.map(({ method }) => method)).toEqual(["initialize", "session/new"]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses a library replacement between native create and the first prompt",
    async () => {
      await openPrivateBackend();
      const id = randomUUID();
      acp.onCreate(() => newPrivateNativeSession(id));
      const writer = vi.mocked(AntigravityWriter.prototype.refusal);
      let samplesAfterSessionNew = 0;
      let replaced = false;
      writer.mockImplementation(async () => {
        if (
          acp.frames.some(({ method }) => method === "session/new") &&
          ++samplesAfterSessionNew === 2
        ) {
          const file = join(
            root,
            "private",
            "home",
            ".gemini",
            "antigravity-cli",
            "conversations",
            id + ".db",
          );
          await rename(file, file + ".old");
          new DatabaseSync(file).close();
          replaced = true;
        }
        return null;
      });
      expect(await host.http("/managed/create", privateRequest())).toMatchObject({
        status: 409,
        body: { controlOutcome: "not-dispatched" },
      });
      expect(replaced).toBe(true);
      expect(promptFrames()).toHaveLength(0);
    },
  );

  it
    .skipIf(process.platform === "win32")
    .each([
      "binding INSERT failure",
      "binding COMMIT failure",
      "replaced native store",
      "origin INSERT ignored",
      "binding INSERT ignored",
      "library replaced at commit",
      "binding changed by trigger",
    ])(
    "withholds a private create after the prompt when settlement encounters %s",
    async (defect) => {
      await openPrivateBackend();
      const id = randomUUID();
      const request = privateRequest();
      acp.onCreate(() => newPrivateNativeSession(id));
      let faultArmed = false;
      acp.onPrompt(() => {
        if (defect !== "replaced native store" && defect !== "library replaced at commit") {
          const db = privateLedger(false);
          try {
            if (defect === "origin INSERT ignored" || defect === "binding INSERT ignored") {
              const table =
                defect === "origin INSERT ignored" ? "managed_session_origins" : "managed_bindings";
              db.exec(`CREATE TRIGGER ignore_private_insert BEFORE INSERT ON ${table}
                BEGIN SELECT RAISE(IGNORE); END;`);
            } else if (defect === "binding changed by trigger") {
              db.exec(`CREATE TRIGGER change_private_binding AFTER INSERT ON managed_bindings
                BEGIN UPDATE managed_bindings SET origin_request_id=NULL
                WHERE session_id=NEW.session_id; END;`);
            } else if (defect === "binding INSERT failure") {
              db.exec(`CREATE TRIGGER fail_private_binding BEFORE INSERT ON managed_bindings
                BEGIN SELECT RAISE(ABORT, 'private binding fault'); END;`);
            } else {
              db.exec(`
                CREATE TABLE private_commit_parent(id TEXT PRIMARY KEY);
                CREATE TABLE private_commit_witness(
                  id TEXT REFERENCES private_commit_parent(id) DEFERRABLE INITIALLY DEFERRED
                );
                CREATE TRIGGER fail_private_commit AFTER INSERT ON managed_bindings
                BEGIN INSERT INTO private_commit_witness(id) VALUES (NEW.session_id); END;
              `);
            }
            faultArmed = true;
          } finally {
            db.close();
          }
        }
      });
      // Replacing the open conversation after its prompt still changes the physical identity.
      if (defect === "replaced native store") {
        const file = join(
          root,
          "private",
          "home",
          ".gemini",
          "antigravity-cli",
          "conversations",
          id + ".db",
        );
        const writer = vi.mocked(AntigravityWriter.prototype.refusal);
        writer.mockImplementation(async () => {
          if (!faultArmed && promptFrames().length === 1) {
            await rename(file, file + ".old");
            new DatabaseSync(file).close();
            faultArmed = true;
          }
          return null;
        });
      }
      if (defect === "library replaced at commit") {
        const prepare = DatabaseSync.prototype.prepare;
        vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(
          function (this: DatabaseSync, sql) {
            const statement = prepare.call(this, sql);
            if (!sql.startsWith("INSERT INTO managed_bindings")) return statement;
            const run = statement.run.bind(statement);
            vi.spyOn(statement, "run").mockImplementation((...parameters) => {
              const result = run(...parameters);
              expect(result.changes).toBe(1);
              const file = privateTrajectory(id);
              renameSync(file, file + ".old");
              new DatabaseSync(file).close();
              faultArmed = true;
              return result;
            });
            return statement;
          },
        );
      }
      expect(await host.http("/managed/create", request)).toMatchObject({
        status: 502,
        body: { controlOutcome: "unknown" },
      });
      expect(faultArmed).toBe(true);
      const db = privateLedger();
      try {
        expect(
          db
            .prepare("SELECT phase,result FROM managed_commands WHERE request_id=?")
            .get(request.requestId),
        ).toEqual({ phase: "dispatched", result: null });
        expect(db.prepare("SELECT COUNT(*) AS count FROM managed_session_origins").get()).toEqual({
          count: 0,
        });
        expect(db.prepare("SELECT COUNT(*) AS count FROM managed_bindings").get()).toEqual({
          count: 0,
        });
      } finally {
        db.close();
      }
      expect(await host.http("/managed/create", request)).toMatchObject({ status: 409 });
      expect(promptFrames()).toHaveLength(1);
    },
  );

  const privateTrajectory = (id: string) =>
    join(root, "private", "home", ".gemini", "antigravity-cli", "conversations", id + ".db");

  async function finishPrivateCreate(session: string, frame: Frame) {
    // The native reader takes its next event only after applying this response.
    await acp.finish(frame);
    expect(await live(session)).toMatchObject({
      body: { status: "idle", completedTurnId: String(frame.id) },
    });
  }

  async function createPrivateSession() {
    const native = randomUUID();
    const request = privateRequest();
    acp.onCreate(() => newPrivateNativeSession(native));
    const created = await host.http("/managed/create", request);
    expect(created).toMatchObject({ status: 200, body: { accepted: true, completed: true } });
    const session = String(created.body.sessionId);
    expect(created.body.sessionId).toEqual(expect.any(String));
    expect(promptFrames()).toHaveLength(1);
    await finishPrivateCreate(session, promptFrames()[0]!);
    return { native, session, requestId: request.requestId };
  }

  async function privateHistoryFixture(settle = true) {
    await openPrivateBackend();
    const permits = vi.spyOn(writeGate, "issueAntigravityWritePermit");
    const sessions = vi.spyOn(privateLease, "acquireAntigravitySessionLease");
    const libraries = vi.spyOn(privateLease, "acquireAntigravityDefaultLibraryLease");
    const turns = [
      "Start the private Worker",
      "Initial private answer",
      "Continue privately",
      "Latest private answer",
    ];
    acp.onPrompt(() => {
      const frames = promptFrames();
      const index = 2 * (frames.length - 1);
      const { sessionId, prompt } = frames.at(-1)!.params as {
        sessionId: string;
        prompt: { text: string }[];
      };
      expect(prompt[0]!.text).toBe(turns[index]);
      const db = new DatabaseSync(privateTrajectory(sessionId));
      try {
        db.exec(
          "CREATE TABLE IF NOT EXISTS steps(idx INTEGER PRIMARY KEY,step_type INTEGER,step_payload BLOB)",
        );
        for (const offset of [0, 1]) {
          const body = Buffer.from(turns[index + offset]!);
          const payload = Buffer.concat([
            Buffer.from([10, body.length + 2, 10, body.length]),
            body,
          ]);
          db.prepare("INSERT INTO steps VALUES(?,?,?)").run(index + offset, 14 + offset, payload);
        }
      } finally {
        db.close();
      }
    });
    const { session, native, requestId: createId } = await createPrivateSession();
    const requestId = randomUUID();
    const ready = await live(session);
    expect(
      await host.http("/send", {
        sessionId: session,
        bootId: host.bootId,
        requestId,
        expectedRevision: ready.body.revision,
        text: turns[2],
      }),
    ).toMatchObject({ status: 200, body: { accepted: true, completed: false } });
    expect(promptFrames()).toHaveLength(2);
    if (settle) await finishPrivateCreate(session, promptFrames()[1]!);
    expect(privateClaimRow(requestId)).toMatchObject({
      settlement_state: settle ? "completed" : "withheld",
    });
    expect(permits).toHaveBeenCalled();
    expect(sessions).toHaveBeenCalled();
    expect(libraries).toHaveBeenCalled();
    // Remove the baseline's synthetic list. A bound read must not rediscover this UUID.
    vi.mocked(SessionReaders.prototype.list).mockRestore();
    acp.listSessions([{ sessionId: native, cwd: workspace }]);
    vi.spyOn(AntigravitySessions.prototype, "optionalReadCommand").mockReturnValue({
      executable: await realpath(process.execPath),
      args: ["acp"],
    });
    const list = vi.spyOn(AntigravitySessions.prototype, "list");
    const replay = vi.spyOn(AntigravitySessions.prototype, "readReplay");
    const writer = vi.mocked(AntigravityWriter.prototype.refusal);
    const library = join(root, "private", "home", ".gemini", "antigravity-cli");
    const file = privateTrajectory(native);
    const data = join(root, "private", "backend");
    const environment = {
      HOME: join(root, "private", "home"),
      AGENTKIB_ANTIGRAVITY_PRIVATE_ROOT: join(root, "private"),
      AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1",
      PATH: root,
    };
    const search = async () => {
      const store = new BackendStore(join(data, "agentkib.db"));
      try {
        return await readAntigravityHistorySearch(store, environment, data, session);
      } finally {
        store.close();
      }
    };
    const snapshot = () => {
      const db = privateLedger();
      try {
        return {
          launches: acp.spawn.mock.calls.length,
          frames: acp.frames.length,
          lists: list.mock.calls.length,
          replays: replay.mock.calls.length,
          writerChecks: writer.mock.calls.length,
          permits: permits.mock.calls.length,
          sessionLeases: sessions.mock.calls.length,
          libraryLeases: libraries.mock.calls.length,
          lease: readSharedSlotLease(data, join(root, "private", "home", ".gemini")),
          queue: db.prepare("SELECT 1 FROM sqlite_schema WHERE name='claude_host_states'").get()
            ? db.prepare("SELECT * FROM claude_host_states ORDER BY session_id").all()
            : null,
          commands: db.prepare("SELECT * FROM managed_commands ORDER BY request_id").all(),
          origins: db.prepare("SELECT * FROM managed_session_origins ORDER BY session_id").all(),
          bindings: db.prepare("SELECT * FROM managed_bindings ORDER BY session_id").all(),
          files: [file, join(library, "conversation_summaries.db")].flatMap((base) =>
            ["", "-wal", "-shm", "-journal"].map((suffix) => {
              const info = statSync(base + suffix, { bigint: true, throwIfNoEntry: false });
              return info && [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs];
            }),
          ),
        };
      } finally {
        db.close();
      }
    };
    return {
      turns,
      session,
      requestId,
      createId,
      file,
      data,
      environment,
      library,
      search,
      snapshot,
    };
  }

  it.skipIf(process.platform === "win32")(
    "rechecks strict-private history binding and summary WAL without changing the source",
    async () => {
      const { session, data, environment, file, library, snapshot } = await privateHistoryFixture();
      const store = new BackendStore(join(data, "agentkib.db"));
      try {
        const current = readManagedBinding(data, {
          sessionId: session,
          hostId: managedBindingHostId(store.sessions.identitySalt()),
          provider: "antigravity",
        });
        if (current.status !== "active") throw new Error("Missing private fixture binding");
        const read = () =>
          privateHistorySource(data, environment, current.binding, (id) =>
            store.sessions.id("antigravity", id),
          );
        const identity = statSync(file, { bigint: true });
        const source = {
          root: library,
          version: { cliDatabaseIdentity: `${identity.dev}:${identity.ino}` },
        };
        expect(read()).toMatchObject(source);
        expect(() =>
          privateHistorySource(
            data,
            {
              ...environment,
              AGENTKIB_ANTIGRAVITY_SUPPORT: "shallow",
            },
            current.binding,
            (id) => store.sessions.id("antigravity", id),
          ),
        ).toThrow("session-unavailable");
        const db = new DatabaseSync(join(library, "conversation_summaries.db"));
        try {
          db.exec("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE");
          const active = snapshot();
          expect(() => read()).toThrow("operation_busy");
          expect(snapshot()).toEqual(active);
        } finally {
          db.close();
        }
        expect(read()).toMatchObject(source);
        const ledger = privateLedger(false);
        try {
          ledger
            .prepare("UPDATE managed_bindings SET created_at = created_at + 1 WHERE session_id=?")
            .run(session);
        } finally {
          ledger.close();
        }
        const before = snapshot();
        expect(() => read()).toThrow("control-outcome-unconfirmed");
        expect(snapshot()).toEqual(before);
      } finally {
        store.close();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "reads strict-private history between transport shutdown and confirmation of process exit",
    async () => {
      const connections = vi.spyOn(AntigravityManagedRunner, "connect");
      const { session, turns, snapshot, search } = await privateHistoryFixture();
      const runner = await connections.mock.results.at(-1)?.value;
      if (!(runner instanceof AntigravityManagedRunner))
        throw new Error("Expected a private runner");
      const client = runner.client;
      if (!(client instanceof AntigravityAcp) || !client.options.afterExit)
        throw new Error("Expected a private ACP transport holding its lease");
      // The stream fixture has no child. Delay only its exit signal, so the actual
      // runner closes its transport while the original lease remains outstanding.
      const exit = Promise.withResolvers<void>();
      const confirm = client.options.afterExit;
      let pending: Promise<void> | undefined;
      client.options.afterExit = () => {
        pending = exit.promise.then(confirm);
      };
      try {
        expect(client.transportOpen).toBe(true);
        runner.close();
        expect(client.transportOpen).toBe(false);
        expect(pending).toBeDefined();
        const before = snapshot();
        expect(await host.http(`/events?sessionId=${session}&limit=4`)).toMatchObject({
          status: 200,
          body: { events: turns.map((content) => ({ content })), warnings: [] },
        });
        expect(
          await backend.rpc(RUNTIME_METHODS.sessionDocument, { sessionId: session }),
        ).toMatchObject({
          turns: turns.map((text) => ({ blocks: [{ type: "text", text }] })),
          losses: [],
        });
        expect((await search()).records.map(({ content }) => content)).toEqual(turns);
        expect(snapshot()).toEqual(before);
      } finally {
        exit.resolve();
        await pending;
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "reads strict-private history through events, document and search without ACP before and after restart",
    async () => {
      const { turns, session, search, snapshot } = await privateHistoryFixture();
      for (const cold of [false, true]) {
        if (cold) await openPrivateBackend(true, undefined, true);
        const before = snapshot();
        const latest = await host.http(`/events?sessionId=${session}&limit=2`);
        expect(snapshot()).toEqual(before);
        expect(latest).toMatchObject({
          status: 200,
          body: {
            events: [
              { kind: "user-message", content: turns[2] },
              { kind: "agent-message", content: turns[3] },
            ],
            next_cursor: expect.any(String),
          },
        });
        expect(
          await backend.rpc(RUNTIME_METHODS.sessionEvents, {
            sessionId: session,
            cursor: latest.body.next_cursor,
            limit: 2,
          }),
        ).toMatchObject({
          events: [
            { kind: "user-message", content: turns[0] },
            { kind: "agent-message", content: turns[1] },
          ],
          next_cursor: null,
        });
        expect(
          await backend.rpc(RUNTIME_METHODS.sessionDocument, { sessionId: session }),
        ).toMatchObject({
          turns: turns.map((text) => ({ blocks: [{ type: "text", text }] })),
          losses: [],
        });
        const indexed = await search();
        expect(indexed).toMatchObject({
          status: "ready",
          recordCount: turns.length,
          limitations: [],
        });
        expect(indexed.records.map(({ content }) => content)).toEqual(turns);
        expect(snapshot()).toEqual(before);
      }
    },
  );

  it
    .skipIf(process.platform === "win32")
    .each([
      "missing origin",
      "missing binding",
      "wrong physical database",
      "missing terminal witness",
      "malformed terminal RPC ID",
      "missing continuation operation",
      "missing private marker",
      "in-flight continuation",
      "continuation still unresolved after restart",
      "wrong workspace",
      "unresolved neighbor on the same file",
      "only a neighbor receipt naming the same file",
    ])("withholds strict-private history with %s without attempting ACP", async (fault) => {
    const pending =
      fault === "in-flight continuation" || fault === "continuation still unresolved after restart";
    const { session, createId, requestId, file, library, search, snapshot } =
      await privateHistoryFixture(!pending);
    if (fault !== "in-flight continuation") await openPrivateBackend(true, undefined, true);
    if (fault === "wrong physical database") {
      await rename(file, file + ".old");
      await copyFile(file + ".old", file);
    } else if (fault === "wrong workspace") {
      const db = new DatabaseSync(join(library, "conversation_summaries.db"));
      try {
        expect(
          db
            .prepare("UPDATE conversation_summaries SET workspace_uris=?")
            .run(JSON.stringify([pathToFileURL(root).href])).changes,
        ).toBe(1);
      } finally {
        db.close();
      }
    } else if (!pending) {
      const db = privateLedger(false);
      try {
        if (fault === "only a neighbor receipt naming the same file") {
          const edit = db
            .prepare(`INSERT INTO managed_commands(request_id,session_id,fingerprint,phase,result)
            SELECT ?,?,'neighbor','resolved',json_object('operation','send',
              'controlOutcome','unknown', 'cliDatabaseIdentity',cli_database_identity)
            FROM managed_session_origins WHERE session_id=?`)
            .run(randomUUID(), randomUUID(), session);
          expect(edit.changes).toBe(1);
        } else if (fault === "unresolved neighbor on the same file") {
          const neighbor = randomUUID();
          const edit = db
            .prepare(`INSERT INTO managed_commands(request_id,session_id,fingerprint,phase,evidence)
            SELECT ?,?,'neighbor','dispatched',json_object('operation','create',
              'nativeId',?, 'cliDatabaseIdentity',cli_database_identity)
            FROM managed_session_origins WHERE session_id=?`)
            .run(neighbor, `antigravity-create:${neighbor}`, randomUUID(), session);
          expect(edit.changes).toBe(1);
        } else if (fault === "missing origin") {
          expect(
            db.prepare("DELETE FROM managed_session_origins WHERE session_id=?").run(session)
              .changes,
          ).toBe(1);
        } else if (fault === "missing binding") {
          expect(
            db.prepare("DELETE FROM managed_bindings WHERE session_id=?").run(session).changes,
          ).toBe(1);
        } else if (fault === "malformed terminal RPC ID") {
          expect(
            db
              .prepare(
                "UPDATE managed_commands SET evidence=json_set(evidence,'$.agyPromptTerminal.rpcId','unknown') WHERE request_id=?",
              )
              .run(requestId).changes,
          ).toBe(1);
        } else {
          const [field, id] =
            fault === "missing private marker"
              ? ["$.agyPrivateCreate", createId]
              : [
                  fault === "missing continuation operation"
                    ? "$.operation"
                    : "$.agyPromptTerminal",
                  requestId,
                ];
          expect(
            db
              .prepare(
                "UPDATE managed_commands SET evidence=json_remove(evidence,?) WHERE request_id=?",
              )
              .run(field, id).changes,
          ).toBe(1);
        }
      } finally {
        db.close();
      }
    }
    const before = snapshot();
    await expect(
      backend.rpc(RUNTIME_METHODS.sessionEvents, { sessionId: session }),
    ).rejects.toThrow();
    await expect(
      backend.rpc(RUNTIME_METHODS.sessionDocument, { sessionId: session }),
    ).rejects.toThrow();
    await expect(search()).rejects.toThrow();
    expect(snapshot()).toEqual(before);
  });

  it.skipIf(process.platform === "win32").each(["present", "missing", "unproven intent"] as const)(
    "reads the original strict-private continuation after a backend restart with its terminal witness %s",
    async (witness) => {
      await openPrivateBackend();
      const { native, session } = await createPrivateSession();
      const ready = await live(session);
      const deviceId = host.deviceId;
      const requestId = randomUUID();
      const text = "Continue the original private session";
      const sent = await host.http("/send", {
        sessionId: session,
        bootId: host.bootId,
        requestId,
        expectedRevision: ready.body.revision,
        text,
      });
      expect(sent).toMatchObject({
        status: 200,
        body: { sessionId: session, requestId, accepted: true, completed: false },
      });
      expect(promptFrames()).toHaveLength(2);
      const prompt = promptFrames()[1]!;
      expect(prompt.params).toEqual({ sessionId: native, prompt: [{ type: "text", text }] });
      if (witness === "unproven intent") {
        const db = privateLedger(false);
        try {
          db.exec("DROP TRIGGER managed_commands_submitted_intent_snapshot_immutable");
          expect(
            db
              .prepare(
                "UPDATE managed_commands SET submitted_intent_snapshot=NULL WHERE request_id=?",
              )
              .run(requestId).changes,
          ).toBe(1);
        } finally {
          db.close();
        }
        await finishPrivateCreate(session, prompt);
        const row = privateClaimRow(requestId);
        expect(row).toMatchObject({
          phase: "resolved",
          preservation_state: "unknown-unproven",
          settlement_state: "withheld",
        });
        expect(JSON.parse(String(row?.evidence))).not.toHaveProperty("agyPromptTerminal");
        expect(await host.http(`/requests/${requestId}`)).toMatchObject({
          body: { found: true, requestId, status: "unknown", reason: "submitted-intent-unproven" },
        });
        expect(promptFrames()).toHaveLength(2);
        return;
      }
      if (witness === "present") {
        const beforeTerminal = privateClaimRow(requestId);
        expect(beforeTerminal).toBeDefined();
        expect(JSON.parse(String(beforeTerminal?.result))).toMatchObject({
          requestId,
          sessionId: session,
          deviceId,
          accepted: true,
          completed: false,
        });
        expect(JSON.parse(String(beforeTerminal?.evidence))).not.toHaveProperty(
          "agyPromptTerminal",
        );
        const prepare = DatabaseSync.prototype.prepare;
        const exec = DatabaseSync.prototype.exec;
        let writer: DatabaseSync | undefined;
        const observations: {
          step: string;
          inside: ReturnType<typeof readPrivateClaimRow>;
          outside: ReturnType<typeof privateClaimRow>;
        }[] = [];
        const capture = (step: string, database: DatabaseSync) => {
          observations.push({
            step,
            inside: readPrivateClaimRow(database, requestId),
            outside: privateClaimRow(requestId),
          });
        };
        const beforeEvidenceWrite = vi
          .spyOn(DatabaseSync.prototype, "prepare")
          .mockImplementation(function (this: DatabaseSync, sql) {
            if (
              sql.startsWith(
                "UPDATE managed_commands SET ledger_row_state='resolved',preservation_state=",
              )
            ) {
              writer = this;
              capture("evidence write", this);
            }
            return prepare.call(this, sql);
          });
        const beforeCommit = vi
          .spyOn(DatabaseSync.prototype, "exec")
          .mockImplementation(function (this: DatabaseSync, sql) {
            if (this === writer && sql === "COMMIT") capture("commit", this);
            exec.call(this, sql);
          });
        try {
          await finishPrivateCreate(session, prompt);
        } finally {
          beforeCommit.mockRestore();
          beforeEvidenceWrite.mockRestore();
        }
        expect(observations.map(({ step }) => step)).toEqual(["evidence write", "commit"]);
        for (const { inside, outside } of observations) {
          expect(outside).toEqual(beforeTerminal);
          expect(inside?.submitted_intent_snapshot).toBe(beforeTerminal?.submitted_intent_snapshot);
          expect(JSON.parse(String(inside?.result))).toMatchObject({ requestId, completed: true });
        }
        expect(observations[0]?.inside?.evidence).toBe(beforeTerminal?.evidence);
        expect(observations[1]?.inside).toEqual(privateClaimRow(requestId));
      } else {
        await finishPrivateCreate(session, prompt);
      }

      const settled = privateClaimRow(requestId);
      expect(settled).toMatchObject({
        phase: "resolved",
        ledger_row_state: "resolved",
        preservation_state: "not-applicable",
        settlement_state: "completed",
      });
      expect(JSON.parse(String(settled?.submitted_intent_snapshot))).toMatchObject({
        requestId,
        operation: "send",
        targetIdentity: { sessionId: session, nativeId: native, deviceId },
      });
      const completed = {
        requestId,
        sessionId: session,
        runtimeBootId: ready.body.runtimeBootId,
        accepted: true,
        completed: true,
        completionObserved: true,
        controlOutcome: "accepted",
      };
      expect(JSON.parse(String(settled?.result))).toMatchObject(completed);
      if (witness === "missing") {
        const db = privateLedger(false);
        try {
          expect(
            db
              .prepare(
                "UPDATE managed_commands SET evidence=json_remove(evidence,'$.agyPromptTerminal') WHERE request_id=?",
              )
              .run(requestId).changes,
          ).toBe(1);
        } finally {
          db.close();
        }
      }
      const before = privateClaimRow(requestId);

      // Keep the HTTP client and its paired device, while reopening the same ledger
      // through a fresh backend with no resident runner for the continuation.
      await openPrivateBackend(true, undefined, true);
      const receipt = await host.http(`/requests/${requestId}`);
      expect(host.calls).toContainEqual({
        method: "control.receipt",
        params: { requestId, deviceId },
      });
      expect(promptFrames()).toHaveLength(2);
      expect(acp.spawn).toHaveBeenCalledTimes(1);
      expect(privateClaimRow(requestId)).toEqual(before);
      if (witness === "missing") {
        expect(receipt).toMatchObject({
          status: 200,
          body: {
            found: true,
            requestId,
            status: "unknown",
            completionObserved: false,
            ack: { controlOutcome: "unknown", reason: "submitted-intent-unproven" },
          },
        });
        return;
      }
      expect(receipt).toMatchObject({
        status: 200,
        body: {
          found: true,
          requestId,
          sessionId: session,
          operation: "send",
          status: "accepted",
          completionObserved: true,
          ack: completed,
        },
      });
      expect(JSON.parse(String(settled?.evidence))).toMatchObject({
        agyPromptTerminal: {
          rpcId: String(prompt.id),
          at: expect.any(Number),
          outcome: "completed",
        },
      });
    },
  );

  it
    .skipIf(process.platform === "win32")
    .each([
      "missing origin",
      "replaced database",
      "previous runtime",
      "null origin request",
      "null origin request without origin",
      "null origin request on the same runtime and library",
      "old binding schema with private origin",
      "damaged synthetic key without binding origin",
      "partial origin matched by native ID",
      "partial origin matched by result session",
      "unknown result fingerprint",
      "missing result fingerprint",
      "unknown result operation",
      "unknown evidence fingerprint",
      "missing evidence fingerprint",
      "unsupported claim version",
      "mismatched submitted snapshot",
    ])("does not assign or send from a private binding with %s", async (defect) => {
    await openPrivateBackend();
    const { native, session, requestId } = await createPrivateSession();
    const { lead } = privateLead();
    expect(await lead("lead-assignment-options", { candidateIds: [session] })).toMatchObject({
      candidates: [{ sessionId: session, reason: null }],
    });
    const restart =
      defect === "previous runtime" ||
      defect === "null origin request" ||
      defect === "null origin request without origin" ||
      defect.startsWith("partial origin");
    if (defect === "replaced database" || (restart && defect !== "previous runtime")) {
      const file = privateTrajectory(native);
      await rename(file, file + ".old");
      new DatabaseSync(file).close();
    }
    const clearOriginPointer: [string, string] = [
      "UPDATE managed_bindings SET origin_request_id=NULL WHERE session_id=?",
      session,
    ];
    const edits: Record<string, [string, string]> = {
      "null origin request on the same runtime and library": clearOriginPointer,
      "damaged synthetic key without binding origin": clearOriginPointer,
      "partial origin matched by native ID": clearOriginPointer,
      "partial origin matched by result session": clearOriginPointer,
      "missing origin": ["DELETE FROM managed_session_origins WHERE session_id=?", session],
      "null origin request": [
        "UPDATE managed_bindings SET origin_request_id=NULL WHERE session_id=?",
        session,
      ],
      "null origin request without origin": [
        "UPDATE managed_bindings SET origin_request_id=NULL WHERE session_id=?",
        session,
      ],
      "unknown result fingerprint": [
        "UPDATE managed_commands SET result=json_set(result,'$.fingerprint','wrong') WHERE request_id=?",
        requestId,
      ],
      "missing result fingerprint": [
        "UPDATE managed_commands SET result=json_remove(result,'$.fingerprint') WHERE request_id=?",
        requestId,
      ],
      "unknown result operation": [
        "UPDATE managed_commands SET result=json_set(result,'$.operation','send') WHERE request_id=?",
        requestId,
      ],
      "unknown evidence fingerprint": [
        "UPDATE managed_commands SET evidence=json_set(evidence,'$.fingerprint','wrong') WHERE request_id=?",
        requestId,
      ],
      "missing evidence fingerprint": [
        "UPDATE managed_commands SET evidence=json_remove(evidence,'$.fingerprint') WHERE request_id=?",
        requestId,
      ],
      "mismatched submitted snapshot": [
        "UPDATE managed_commands SET submitted_intent_snapshot=json_set(submitted_intent_snapshot,'$.attemptId','wrong') WHERE request_id=?",
        requestId,
      ],
      "unsupported claim version": [
        "UPDATE managed_commands SET claim_version=0 WHERE request_id=?",
        requestId,
      ],
    };
    const edit = edits[defect];
    if (edit || defect === "old binding schema with private origin") {
      const db = privateLedger(false);
      try {
        if (defect === "old binding schema with private origin") {
          db.exec("ALTER TABLE managed_bindings DROP COLUMN origin_request_id");
          // Leave only the real origin to prove this is not an ordinary old binding.
          expect(
            db
              .prepare(`
              UPDATE managed_commands SET
                evidence=json_remove(evidence,'$.agyCreateSessionId','$.nativeId','$.agyPrivateCreate'),
                result=json_remove(result,'$.sessionId','$.nativeId')
              WHERE request_id=?
            `)
              .run(requestId).changes,
          ).toBe(1);
        }
        if (defect === "mismatched submitted snapshot")
          db.exec("DROP TRIGGER managed_commands_submitted_intent_snapshot_immutable");
        if (edit) expect(db.prepare(edit[0]).run(edit[1]).changes).toBe(1);
        if (
          defect === "null origin request without origin" ||
          defect === "damaged synthetic key without binding origin" ||
          defect.startsWith("partial origin")
        )
          expect(
            db.prepare("DELETE FROM managed_session_origins WHERE session_id=?").run(session)
              .changes,
          ).toBe(1);
        if (defect === "damaged synthetic key without binding origin")
          expect(
            db
              .prepare("UPDATE managed_commands SET session_id=? WHERE request_id=?")
              .run(session, requestId).changes,
          ).toBe(1);
        if (defect.startsWith("partial origin")) {
          const fields =
            defect === "partial origin matched by native ID"
              ? ["$.agyCreateSessionId", "$.agyPrivateCreate"]
              : ["$.agyCreateSessionId", "$.nativeId", "$.agyPrivateCreate"];
          expect(
            db
              .prepare(
                `UPDATE managed_commands SET evidence=json_remove(evidence,${fields.map(() => "?").join(",")}) WHERE request_id=?`,
              )
              .run(...fields, requestId).changes,
          ).toBe(1);
          const nativeOnly = defect === "partial origin matched by native ID";
          expect(
            db
              .prepare(
                `UPDATE managed_commands SET result=json_remove(result, ${nativeOnly ? "'$.sessionId'," : ""} '$.nativeId') WHERE request_id=?`,
              )
              .run(requestId).changes,
          ).toBe(1);
          const row = db
            .prepare("SELECT evidence,result FROM managed_commands WHERE request_id=?")
            .get(requestId);
          const evidence = JSON.parse(String(row?.evidence));
          const result = JSON.parse(String(row?.result));
          expect(evidence.agyCreateSessionId).toBeUndefined();
          expect(evidence.agyPrivateCreate).toBeUndefined();
          expect(evidence.nativeId).toBe(nativeOnly ? native : undefined);
          expect(result.sessionId).toBe(nativeOnly ? undefined : session);
          expect(result.nativeId).toBeUndefined();
        }
      } finally {
        db.close();
      }
    }
    if (
      defect.includes("fingerprint") ||
      defect === "unknown result operation" ||
      defect === "mismatched submitted snapshot"
    )
      expect(await host.http(`/requests/${requestId}`)).toMatchObject({
        status: 200,
        body: { status: "unknown", requestId },
      });
    if (restart) await openPrivateBackend(true);
    await expect(lead("lead-assign-workers", { workers: [session] })).rejects.toMatchObject({
      data: { reason: "session-unavailable" },
    });
    const before = await live(session);
    expect(before.body.revision).toEqual(expect.any(Number));
    expect(
      await host.http("/send", {
        sessionId: session,
        bootId: host.bootId,
        requestId: randomUUID(),
        expectedRevision: before.body.revision,
        text: "Must not reach the native writer",
      }),
    ).toMatchObject({ status: 409 });
    expect(promptFrames()).toHaveLength(1);
    expect(acp.spawn).toHaveBeenCalledTimes(1);
  });

  async function leaveUnsettledPrivateCreate(support?: "shallow") {
    const native = randomUUID();
    const request = privateRequest();
    acp.onCreate(() => {
      if (support === "shallow") nativeSessions = [{ ...nativeSessions[0]!, native_ref: native }];
      return newPrivateNativeSession(native);
    });
    acp.onPrompt(() => {
      const db = privateLedger(false);
      try {
        db.exec(`CREATE TRIGGER interrupt_private_origin BEFORE INSERT ON managed_session_origins
          BEGIN SELECT RAISE(ABORT,'private-origin-fault'); END;`);
      } finally {
        db.close();
      }
    });
    try {
      expect(await host.http("/managed/create", request)).toMatchObject({
        status: 502,
        body: { controlOutcome: "unknown" },
      });
    } finally {
      acp.onPrompt(() => {});
    }
    const db = privateLedger(false);
    try {
      db.exec("DROP TRIGGER interrupt_private_origin");
      const row = db
        .prepare("SELECT phase,result,evidence FROM managed_commands WHERE request_id=?")
        .get(request.requestId);
      expect(row).toMatchObject({ phase: "dispatched", result: null });
      const evidence = JSON.parse(String(row?.evidence));
      expect(evidence).toMatchObject({ nativeId: native, cliDatabaseIdentity: expect.any(String) });
      if (!support) {
        expect(evidence).toMatchObject({
          agyCreateSessionId: expect.any(String),
          agyPrivateCreate: true,
        });
        return {
          native,
          session: evidence.agyCreateSessionId as string,
          requestId: request.requestId,
        };
      }
      expect(evidence).not.toHaveProperty("agyPrivateCreate");
      const store = new BackendStore(join(root, "private", "backend", "agentkib.db"));
      try {
        const session = store.sessions.id("antigravity", native);
        expect(store.sessions.get(session)).toMatchObject({ workspace_id: "workspace" });
        return { native, session, requestId: request.requestId };
      } finally {
        store.close();
      }
    } finally {
      db.close();
    }
  }

  async function retirePrivateSession(session: string) {
    const ready = await live(session);
    const deleted = await backend.rpc(RUNTIME_METHODS.sessionRequest, {
      host: {
        request: {
          operation: "delete",
          sessionId: session,
          requestId: randomUUID(),
          runtimeBootId: ready.body.runtimeBootId,
          expectedRevision: ready.body.revision,
          deviceId: host.deviceId,
          experimentalEnabled: true,
        },
      },
    });
    expect(deleted).toMatchObject({ accepted: true, deleted: true });
    const db = privateLedger();
    try {
      expect(
        db.prepare("SELECT retired_at FROM managed_bindings WHERE session_id=?").get(session),
      ).toEqual({ retired_at: expect.any(Number) });
    } finally {
      db.close();
    }
  }

  it
    .skipIf(process.platform === "win32")
    .each([
      "active",
      "retired",
      "unsettled",
      "unsettled without private marker",
      "unsettled with damaged synthetic key",
      "unsettled with damaged synthetic key and snapshot-only create kind",
    ])(
    "rejects a private native ID with a %s ledger identity before its second prompt",
    async (state) => {
      await openPrivateBackend();
      let native: string;
      if (state.startsWith("unsettled")) {
        const original = await leaveUnsettledPrivateCreate();
        native = original.native;
        const db = privateLedger(false);
        try {
          if (state === "unsettled without private marker") {
            const row = db
              .prepare(`
              UPDATE managed_commands SET evidence=json_remove(evidence,'$.agyPrivateCreate')
              WHERE request_id=? RETURNING evidence
            `)
              .get(original.requestId);
            expect(JSON.parse(String(row?.evidence)).agyPrivateCreate).toBeUndefined();
          }
          if (state.startsWith("unsettled with damaged synthetic key")) {
            expect(
              db
                .prepare("UPDATE managed_commands SET session_id=? WHERE request_id=?")
                .run(original.session, original.requestId).changes,
            ).toBe(1);
            if (state.endsWith("snapshot-only create kind")) {
              const row = db
                .prepare(`
                  UPDATE managed_commands
                  SET evidence=json_remove(evidence,'$.agyPrivateCreate','$.operation','$.executionMode')
                  WHERE request_id=? RETURNING evidence,submitted_intent_snapshot
                `)
                .get(original.requestId);
              const evidence = JSON.parse(String(row?.evidence));
              expect(evidence.nativeId).toBe(native);
              expect(evidence.agyPrivateCreate).toBeUndefined();
              expect(evidence.operation).toBeUndefined();
              expect(evidence.executionMode).toBeUndefined();
              expect(JSON.parse(String(row?.submitted_intent_snapshot))).toMatchObject({
                source: "antigravity-managed-create",
                requestId: original.requestId,
              });
            }
          }
        } finally {
          db.close();
        }
      } else {
        const created = await createPrivateSession();
        native = created.native;
        if (state === "retired") await retirePrivateSession(created.session);
      }
      await rm(privateTrajectory(native), { force: true });
      await openPrivateBackend(true);
      acp.onCreate(() => newPrivateNativeSession(native));
      const request = privateRequest();
      expect(await host.http("/managed/create", request)).toMatchObject({
        status: 409,
        body: { controlOutcome: "not-dispatched" },
      });
      expect(promptFrames()).toHaveLength(1);
      const db = privateLedger();
      try {
        expect(
          db
            .prepare("SELECT phase,settlement_state FROM managed_commands WHERE request_id=?")
            .get(request.requestId),
        ).toEqual({ phase: "resolved", settlement_state: "rejected" });
      } finally {
        db.close();
      }
    },
  );

  async function rediscoverPrivateSession(
    native: string,
    session: string,
    support?: "shallow" | "ordinary",
    keepDevice = false,
    target = { workspaceId: "workspace", cwd: workspace },
    catalog: "listed" | "withheld" = support ? "listed" : "withheld",
  ) {
    const originalBoot = keepDevice ? (await live(session)).body.runtimeBootId : host.bootId;
    vi.mocked(SessionReaders.prototype.list).mockRestore();
    vi.mocked(SessionReaders.prototype.antigravityControlExecutable).mockRestore();
    await writeFile(join(root, "agy"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    acp.listSessions([{ sessionId: native, cwd: target.cwd }]);
    await openPrivateBackend(true, support, keepDevice);
    const frames = acp.frames.length;
    const indexed = await backend.rpc(RUNTIME_METHODS.refreshWorkspaceSessions, {
      workspaceId: target.workspaceId,
      force: true,
    });
    expect(acp.frames.slice(frames)).toEqual([]);
    const expected = expect.arrayContaining([expect.objectContaining({ id: session })]);
    if (catalog === "listed") expect(indexed).toEqual(expected);
    else {
      expect(indexed).not.toEqual(expected);
      // Legacy ACP discovery could cache an unbound private UUID, aliased file or
      // contradictory workspace. Exercise the control fence with that old row too.
      const store = new BackendStore(join(root, "private", "backend", "agentkib.db"));
      try {
        store.sessions.sync(
          target.workspaceId,
          "antigravity",
          [{ ...nativeSessions[0]!, native_ref: native, cwd: target.cwd }],
          false,
        );
        expect(store.sessions.get(session)).toMatchObject({
          id: session,
          workspace_id: target.workspaceId,
        });
      } finally {
        store.close();
      }
    }
    expect(keepDevice ? (await live(session)).body.runtimeBootId : host.bootId).not.toBe(
      originalBoot,
    );
  }

  it.skipIf(process.platform === "win32").each([
    ["retired", "none"],
    ["retired", "evidence session"],
    ["retired", "evidence native"],
    ["retired", "result session"],
    ["retired", "result native"],
    ["active", "none"],
  ])(
    "refuses ordinary send after the %s private binding changes key with %s of the direct associations retained",
    async (state, retained) => {
      await openPrivateBackend();
      const { native, session, requestId } = await createPrivateSession();
      if (state === "retired") await retirePrivateSession(session);
      const newKey = randomUUID();
      const db = privateLedger(false);
      try {
        expect(
          db
            .prepare("UPDATE managed_bindings SET session_id=? WHERE session_id=?")
            .run(newKey, session).changes,
        ).toBe(1);
        expect(
          db.prepare("DELETE FROM managed_session_origins WHERE session_id=?").run(session).changes,
        ).toBe(1);
        const associations = [
          ["evidence", "session", "agyCreateSessionId"],
          ["evidence", "native", "nativeId"],
          ["result", "session", "sessionId"],
          ["result", "native", "nativeId"],
        ] as const;
        for (const [column, kind, field] of associations) {
          if (retained === `${column} ${kind}`) continue;
          expect(
            db
              .prepare(
                `UPDATE managed_commands SET ${column}=json_remove(${column},?) WHERE request_id=?`,
              )
              .run(`$.${field}`, requestId).changes,
          ).toBe(1);
        }
      } finally {
        db.close();
      }
      const claim = privateClaimRow(requestId);
      expect(JSON.parse(String(claim?.evidence))).toMatchObject({
        agyPrivateCreate: true,
        cliDatabaseIdentity: expect.any(String),
      });
      expect(JSON.parse(String(claim?.submitted_intent_snapshot))).toMatchObject({ requestId });
      const binding = () => {
        const database = privateLedger();
        try {
          return database
            .prepare(`
            SELECT session_id,native_id,retired_at,origin_request_id
            FROM managed_bindings WHERE native_id=?
          `)
            .all(native);
        } finally {
          database.close();
        }
      };
      const tombstones = binding();
      expect(tombstones).toEqual([
        {
          session_id: newKey,
          native_id: native,
          retired_at: state === "retired" ? expect.any(Number) : null,
          origin_request_id: requestId,
        },
      ]);
      await rediscoverPrivateSession(native, session);
      const before = await live(session);
      const reply = await host.http("/send", {
        sessionId: session,
        bootId: host.bootId,
        requestId: randomUUID(),
        expectedRevision: before.body.revision,
        text: "Retired custody cannot send again",
      });
      expect(promptFrames()).toHaveLength(1);
      expect(before).toMatchObject({
        body: { reason: "control-outcome-unconfirmed", sendEnabled: false },
      });
      expect(reply).toMatchObject({ status: 409 });
      expect(privateClaimRow(requestId)).toEqual(claim);
      expect(binding()).toEqual(tombstones);
    },
  );

  function damageCreateClassifiers(
    { session, requestId }: { session: string; requestId: string },
    retained: string,
  ) {
    const db = privateLedger(false);
    try {
      const fields = [
        ...(retained === "private marker" ? [] : ["$.agyPrivateCreate"]),
        ...(retained === "execution mode" ? [] : ["$.executionMode"]),
      ];
      expect(
        db
          .prepare(`
      UPDATE managed_commands SET session_id=?, evidence=json_remove(evidence,${fields.map(() => "?").join(",")})
      WHERE request_id=?
    `)
          .run(session, ...fields, requestId).changes,
      ).toBe(1);
      if (retained !== "snapshot source") {
        db.exec("DROP TRIGGER managed_commands_submitted_intent_snapshot_immutable");
        expect(
          db
            .prepare(`
        UPDATE managed_commands SET submitted_intent_snapshot=json_remove(submitted_intent_snapshot,'$.source')
        WHERE request_id=?
      `)
            .run(requestId).changes,
        ).toBe(1);
      }
    } finally {
      db.close();
    }
  }

  it.skipIf(process.platform === "win32").each([
    ["none", "restart"],
    ["snapshot source", "restart"],
    ["private marker", "restart"],
    ["execution mode", "restart"],
    ["none", "hot"],
    ["none", "different native ID"],
    ["none", "renamed physical file"],
  ])(
    "checks a damaged private claim retaining %s of its original create markers on %s",
    async (retained, timing) => {
      await openPrivateBackend();
      const original = await leaveUnsettledPrivateCreate();
      damageCreateClassifiers(original, retained);
      const originalRow = privateClaimRow(original.requestId);
      expect(originalRow).toMatchObject({ phase: "dispatched", result: null });
      expect(JSON.parse(String(originalRow?.evidence))).toMatchObject({
        operation: "create",
        agyCreateSessionId: original.session,
        nativeId: original.native,
        cliDatabaseIdentity: expect.any(String),
      });
      expect(JSON.parse(String(originalRow?.submitted_intent_snapshot))).toMatchObject({
        requestId: original.requestId,
        operation: "create",
        productionEntry: "session-provider.create",
        sessionId: `antigravity-create:${original.requestId}`,
      });
      const originalFile = privateTrajectory(original.native);
      const preservedFile = join(root, "original-trajectory");
      const identity = async (path: string) => {
        const { dev, ino } = await stat(path, { bigint: true });
        return `${dev}:${ino}`;
      };
      expect(await identity(originalFile)).toBe(
        JSON.parse(String(originalRow?.evidence)).cliDatabaseIdentity,
      );
      await rename(originalFile, preservedFile);
      if (timing === "restart") await openPrivateBackend(true);
      const otherNative = timing === "different native ID";
      const renamed = timing === "renamed physical file";
      const nextNative = otherNative || renamed ? randomUUID() : original.native;
      const initialNewFrames = acp.frames.filter(({ method }) => method === "session/new").length;
      const writer = vi.mocked(AntigravityWriter.prototype.refusal);
      let probesAtSessionNew: number | undefined;
      acp.onCreate(() => {
        probesAtSessionNew = writer.mock.calls.length;
        newPrivateNativeSession(nextNative);
        if (renamed) renameSync(preservedFile, privateTrajectory(nextNative));
        return nextNative;
      });
      const request = privateRequest();
      const reply = await host.http("/managed/create", request);
      expect(acp.frames.filter(({ method }) => method === "session/new")).toHaveLength(
        initialNewFrames + 1,
      );
      const current = await identity(privateTrajectory(nextNative));
      if (renamed)
        expect(current).toBe(JSON.parse(String(originalRow?.evidence)).cliDatabaseIdentity);
      else expect(current).not.toBe(await identity(preservedFile));
      expect(promptFrames()).toHaveLength(otherNative ? 2 : 1);
      if (otherNative) {
        expect(reply).toMatchObject({ status: 200, body: { accepted: true, completed: true } });
        expect(promptFrames()[1]?.params).toMatchObject({ sessionId: nextNative });
      } else {
        expect(reply).toMatchObject({ status: 409, body: { controlOutcome: "not-dispatched" } });
        expect(probesAtSessionNew).toBeDefined();
        // A preflight refusal must occur before the next, dispatch-side writer check.
        expect(writer.mock.calls.length - probesAtSessionNew!).toBe(1);
      }
      expect(privateClaimRow(original.requestId)).toEqual(originalRow);
      expect(privateClaimRow(request.requestId)).toMatchObject({
        phase: "resolved",
        ledger_row_state: "resolved",
        settlement_state: otherNative ? "completed" : "rejected",
      });
    },
  );

  const sharedCreateDefects = [
    "fractional epoch",
    "current epoch predates history",
    "newer lease has no slot owner",
    "command fingerprint",
    "evidence fingerprint",
    "receipt fingerprint",
  ] as const;
  type SharedDefect = (typeof sharedCreateDefects)[number];
  type SharedCase = [
    history: "completed" | "refused",
    action: string,
    defect?: SharedDefect,
    stage?: "before" | "dispatch",
  ];
  const sharedCases: SharedCase[] = [
    ["completed", "same ID in another slot"],
    ["completed", "independent create"],
    ["refused", "same ID in another slot"],
    ["refused", "independent create"],
    ["refused", "cold continuation"],
    ["refused", "cold continuation with conflicting lease"],
    ["refused", "cold continuation with conflicting write flag"],
    ["refused", "same ID with a newer registered lease"],
    ["refused", "private assignment with another slot's lease"],
    ["refused", "private send with another slot's lease"],
    ["refused", "cold origin with another slot's lease"],
    ...sharedCreateDefects.flatMap((defect): SharedCase[] => [
      ["refused", "same ID in another slot", defect, "before"],
      ["refused", "same ID in another slot", defect, "dispatch"],
      ["refused", "cold continuation", defect, "before"],
    ]),
    ["completed", "same ID in another slot", "fractional epoch", "before"],
    ["completed", "same ID in another slot", "fractional epoch", "dispatch"],
    ["completed", "cold continuation", "fractional epoch", "before"],
  ];
  it.skipIf(process.platform === "win32").each(sharedCases)(
    "classifies a shared %s create before %s (%s %s)",
    async (history, action, defect, stage) => {
      let prior:
        | { native: string; session: string; request: ReturnType<typeof privateRequest> }
        | undefined;
      if (action.startsWith("cold")) {
        await openPrivateBackend(false, "shallow");
        const native = randomUUID();
        acp.onCreate(() => {
          nativeSessions = [{ ...nativeSessions[0]!, native_ref: native }];
          return newPrivateNativeSession(native);
        });
        const request = privateRequest();
        const created = await host.http("/managed/create", request);
        expect(created).toMatchObject({ status: 200, body: { completed: true } });
        prior = { native, request, session: String(created.body.sessionId) };
        await finishPrivateCreate(prior.session, promptFrames()[0]!);
        await openPrivateBackend(true, "shared");
      } else {
        await openPrivateBackend(false, "shared");
      }
      // The two ACP libraries use different UUID spelling and have distinct public keys.
      const sharedNative = "f57c3c6c-2465-4638-a7d9-fd1d1d5379ff";
      const owner = await installSharedAcp(sharedNative);
      let attemptedPrompt = false;
      if (history === "refused") {
        const prompt = AcpSharedSessions.prototype.prompt;
        const enqueue = AcpSessionCommandQueue.prototype.run;
        vi.spyOn(AcpSharedSessions.prototype, "prompt").mockImplementationOnce(
          function (this: AcpSharedSessions, id, deadline, write, queuedCount) {
            return prompt.call(
              this,
              id,
              deadline,
              () => {
                attemptedPrompt = true;
                vi.spyOn(AcpSessionCommandQueue.prototype, "run").mockImplementationOnce(
                  function (
                    this: AcpSessionCommandQueue,
                    scope,
                    _deadline,
                    operation,
                    reservation,
                  ) {
                    return enqueue.call(this, scope, 0, operation, reservation);
                  },
                );
                return write();
              },
              queuedCount,
            );
          },
        );
      }
      const request = privateRequest();
      const beforeShared = promptFrames().length;
      const shared = await host.http("/managed/create", request);
      if (history === "completed") {
        expect(shared).toMatchObject({
          status: 200,
          body: { accepted: true, nativeId: sharedNative },
        });
        expect(promptFrames()).toHaveLength(beforeShared + 1);
        await acp.finish(promptFrames().at(-1)!);
      } else {
        expect(attemptedPrompt).toBe(true);
        expect(shared).toMatchObject({ status: 409, body: { controlOutcome: "not-dispatched" } });
        expect(promptFrames()).toHaveLength(beforeShared);
      }
      const original = privateClaimRow(request.requestId);
      expect(original).toMatchObject({
        phase: "resolved",
        settlement_state: history === "completed" ? "completed" : "rejected",
      });
      const evidence = JSON.parse(String(original?.evidence));
      expect(evidence).toMatchObject({
        nativeId: sharedNative,
        agyCreateSessionId: expect.any(String),
        agyLease: {
          slotId: expect.any(String),
          bindingHostId: expect.any(String),
          bindingCreatedAt: expect.any(Number),
        },
      });
      if (history === "refused") expect(evidence.agyFirstPromptWritten).toBe(false);
      else expect(evidence.agyCreateSessionId).toBe(shared.body.sessionId);
      expect(await owner.close()).toBe(true);
      const dataDir = join(root, "private", "backend");
      const leaseRoot = privateLedgerValue(
        "SELECT auth_base FROM managed_shared_slot_leases WHERE slot_id=?",
        evidence.agyLease.slotId,
      );
      expect(leaseRoot).toEqual(expect.any(String));
      const authBase = String(leaseRoot);
      const persisted = readSharedSlotLease(dataDir, authBase);
      expect(persisted).toMatchObject({
        state: "retired",
        leaseEpoch: evidence.agyLease.leaseEpoch,
      });
      const fingerprint = privateLedgerValue(
        "SELECT fingerprint FROM managed_commands WHERE request_id=?",
        request.requestId,
      );
      expect(fingerprint).toEqual(expect.any(String));
      expect([
        evidence.fingerprint,
        JSON.parse(String(original?.result)).requestFingerprint,
        JSON.parse(String(original?.submitted_intent_snapshot)).fingerprint,
      ]).toEqual([fingerprint, fingerprint, fingerprint]);
      let injected = false;
      const updateSharedEvidence = () => {
        const db = privateLedger(false);
        try {
          if (defect === "fractional epoch") {
            expect(
              db
                .prepare("UPDATE managed_shared_slot_leases SET lease_epoch=? WHERE slot_id=?")
                .run(evidence.agyLease.leaseEpoch + 0.5, evidence.agyLease.slotId).changes,
            ).toBe(1);
            expect(() => readSharedSlotLease(dataDir, authBase)).toThrow(
              "invalid-shared-slot-lease",
            );
          } else if (defect === "current epoch predates history") {
            expect(
              db
                .prepare(`UPDATE managed_commands
                SET evidence=json_set(evidence,'$.agyLease.leaseEpoch',?)
                WHERE request_id=?`)
                .run(evidence.agyLease.leaseEpoch + 1, request.requestId).changes,
            ).toBe(1);
            expect(readSharedSlotLease(dataDir, authBase)).toEqual(persisted);
          } else if (defect === "newer lease has no slot owner") {
            expect(
              db
                .prepare(`UPDATE managed_shared_slot_leases SET slot_id=?, lease_epoch=?
                WHERE slot_id=?`)
                .run("unknown-slot", evidence.agyLease.leaseEpoch + 1, evidence.agyLease.slotId)
                .changes,
            ).toBe(1);
            expect(() => readSharedSlotLease(dataDir, authBase)).toThrow(
              "invalid-shared-slot-lease",
            );
          } else {
            const sql = {
              "command fingerprint": "fingerprint=?",
              "evidence fingerprint": "evidence=json_set(evidence,'$.fingerprint',?)",
              "receipt fingerprint": "result=json_set(result,'$.requestFingerprint',?)",
            }[defect!];
            expect(
              db
                .prepare(`UPDATE managed_commands SET ${sql} WHERE request_id=?`)
                .run(randomUUID(), request.requestId).changes,
            ).toBe(1);
            expect(privateClaimRow(request.requestId)?.submitted_intent_snapshot).toBe(
              original?.submitted_intent_snapshot,
            );
          }
          injected = true;
        } finally {
          db.close();
        }
      };
      const putOtherSlotOnOrigin = (requestId: string) => {
        const db = privateLedger(false);
        try {
          const before = privateClaimRow(requestId)!;
          const current = JSON.parse(String(before.evidence));
          expect(current).not.toHaveProperty("agyLease");
          const next = JSON.stringify({ ...current, agyLease: evidence.agyLease });
          expect(
            db
              .prepare("UPDATE managed_commands SET evidence=? WHERE request_id=?")
              .run(next, requestId).changes,
          ).toBe(1);
          expect(privateClaimRow(requestId)).toEqual({ ...before, evidence: next });
        } finally {
          db.close();
        }
      };
      const ledger = privateLedger(false);
      try {
        expect(
          ledger
            .prepare(`SELECT session_id AS sessionId, native_id AS nativeId, slot_id AS slotId,
            host_id AS hostId, created_at AS createdAt, retired_at AS retiredAt
            FROM managed_bindings WHERE session_id=?`)
            .get(evidence.agyCreateSessionId),
        ).toEqual({
          sessionId: evidence.agyCreateSessionId,
          nativeId: sharedNative,
          slotId: evidence.agyLease.slotId,
          hostId: evidence.agyLease.bindingHostId,
          createdAt: evidence.agyLease.bindingCreatedAt,
          retiredAt: null,
        });
        expect(
          ledger.prepare("SELECT state,lease_epoch AS epoch FROM managed_shared_slot_leases").get(),
        ).toEqual({ state: "retired", epoch: evidence.agyLease.leaseEpoch });
        if (action === "cold continuation with conflicting lease") {
          expect(
            ledger
              .prepare(`UPDATE managed_commands SET evidence=json_set(evidence,'$.agyLease.hostInstanceId',?)
            WHERE request_id=?`)
              .run(randomUUID(), request.requestId).changes,
          ).toBe(1);
        }
        if (action === "cold continuation with conflicting write flag") {
          expect(
            ledger
              .prepare(`UPDATE managed_commands
            SET evidence=json_set(evidence,'$.agyFirstPromptWritten',json('true'))
            WHERE request_id=?`)
              .run(request.requestId).changes,
          ).toBe(1);
        }
      } finally {
        ledger.close();
      }
      if (action === "same ID with a newer registered lease") {
        expect(persisted).toBeTruthy();
        const next = beginSharedSlotLease(dataDir, { ...persisted!, hostInstanceId: randomUUID() });
        expect(next).toMatchObject({
          status: "reserved",
          lease: { leaseEpoch: evidence.agyLease.leaseEpoch + 1 },
        });
        if (next.status !== "reserved") throw new Error("Expected new lease");
        expect(retireSharedSlotLease(dataDir, { ...next.lease, state: "intent" })).toBe(true);
      }
      if (stage === "before") updateSharedEvidence();
      let sharedBefore = privateClaimRow(request.requestId);
      const before = promptFrames().length;
      if (prior) {
        if (action === "cold origin with another slot's lease")
          putOtherSlotOnOrigin(prior.request.requestId);
        await rediscoverPrivateSession(prior.native, prior.session, "shallow");
        await openPrivateBackend(true, "shallow");
        const state = await live(prior.session);
        const sent = await host.http("/send", {
          sessionId: prior.session,
          bootId: host.bootId,
          requestId: randomUUID(),
          expectedRevision: state.body.revision,
          text: "Continue independently of the shared result",
        });
        const allowed = action === "cold continuation" && !defect;
        expect(promptFrames()).toHaveLength(before + Number(allowed));
        expect(sent.status).toBe(allowed ? 200 : 409);
        if (allowed) {
          expect(promptFrames().at(-1)?.params).toMatchObject({ sessionId: prior.native });
          await acp.finish(promptFrames().at(-1)!);
        }
      } else {
        await openPrivateBackend(true);
        const privateNative = action.startsWith("same ID")
          ? sharedNative.toUpperCase()
          : randomUUID();
        const next = privateRequest();
        let enteredNew = false;
        let writerChecks = 0;
        if (defect) {
          vi.mocked(AntigravityWriter.prototype.refusal).mockImplementation(async () => {
            if (enteredNew && ++writerChecks === 2 && stage === "dispatch") {
              expect(privateClaimRow(next.requestId)).toMatchObject({
                phase: "prepared",
                result: null,
              });
              updateSharedEvidence();
              sharedBefore = privateClaimRow(request.requestId);
            }
            return null;
          });
        }
        acp.onCreate(() => {
          enteredNew = true;
          return newPrivateNativeSession(privateNative);
        });
        const created = await host.http("/managed/create", next);
        if (defect) {
          expect(injected).toBe(true);
          expect(promptFrames()).toHaveLength(before);
          expect(created).toMatchObject({
            status: 409,
            body: { controlOutcome: "not-dispatched" },
          });
          expect(writerChecks).toBe(stage === "before" ? 1 : 2);
          expect(privateClaimRow(request.requestId)).toEqual(sharedBefore);
          return;
        }
        expect(created).toMatchObject({
          status: 200,
          body: { accepted: true, completed: true, nativeId: privateNative },
        });
        expect(created.body.sessionId).not.toBe(evidence.agyCreateSessionId);
        expect(created.body.cliDatabaseIdentity).toEqual(expect.any(String));
        expect(evidence.cliDatabaseIdentity).toEqual(expect.any(String));
        expect(created.body.cliDatabaseIdentity).not.toBe(evidence.cliDatabaseIdentity);
        expect(promptFrames()).toHaveLength(before + 1);
        expect(promptFrames().at(-1)?.params).toMatchObject({ sessionId: privateNative });
        if (action.startsWith("private ")) {
          const session = String(created.body.sessionId);
          await finishPrivateCreate(session, promptFrames().at(-1)!);
          putOtherSlotOnOrigin(next.requestId);
          if (action.startsWith("private assignment")) {
            const { lead } = privateLead();
            const assignment = await lead("lead-assign-workers", { workers: [session] }).catch(
              (error: unknown) => error,
            );
            const lanes = privateLedgerValue(
              "SELECT json_array_length(record,'$.lanes') FROM orchestration_leads WHERE session_id=?",
              "offline-claude-lead",
            );
            expect(lanes ?? 0).toBe(0);
            expect(assignment).toMatchObject({ data: { reason: "session-unavailable" } });
          } else {
            const state = await live(session);
            const sent = await host.http("/send", {
              sessionId: session,
              bootId: host.bootId,
              requestId: randomUUID(),
              expectedRevision: state.body.revision,
              text: "Continue using the private library",
            });
            expect(promptFrames()).toHaveLength(before + 1);
            expect(sent.status).toBe(409);
          }
        }
      }
      expect(privateClaimRow(request.requestId)).toEqual(sharedBefore);
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps a proven shallow continuation writable through the same ACP session",
    async () => {
      await host.dispose();
      await backend.close();
      backend = await openBackend(true, true, undefined, "shallow");
      host = await startHost({
        root,
        workspace,
        rpc: backend.rpc,
        enableClaudeScheduler: true,
        projectAgentPlatform,
      });
      const send = async (text: string) => {
        const read = await live();
        expect(read).toMatchObject({ status: 200, body: { status: "idle", sendEnabled: true } });
        return host.http("/send", {
          sessionId,
          bootId: host.bootId,
          requestId: randomUUID(),
          expectedRevision: read.body.revision,
          text,
        });
      };
      expect(await send("Shallow direct turn")).toMatchObject({ status: 200 });
      expect(promptFrames()).toHaveLength(1);
      await acp.finish(promptFrames()[0]!);
      expect(await send("Shallow direct follow-up")).toMatchObject({ status: 200 });
      expect(promptFrames().map(({ params }) => params)).toMatchObject([
        { sessionId: nativeId, prompt: [{ text: "Shallow direct turn" }] },
        { sessionId: nativeId, prompt: [{ text: "Shallow direct follow-up" }] },
      ]);
      expect(acp.spawn).toHaveBeenCalledOnce();
      await acp.finish(promptFrames()[1]!);
      const db = new DatabaseSync(join(root, "backend", "codex-managed", "executions.sqlite"), {
        readOnly: true,
      });
      try {
        expect(db.prepare("SELECT count(*) AS count FROM managed_commands").get()).toEqual({
          count: 2,
        });
        expect(
          db.prepare("SELECT 1 FROM sqlite_schema WHERE name='managed_bindings'").get(),
        ).toBeUndefined();
      } finally {
        db.close();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "rechecks the linked incomplete create after preflight and before dispatch",
    async () => {
      await openPrivateBackend();
      const original = await leaveUnsettledPrivateCreate();
      const targetNative = randomUUID();
      const store = new BackendStore(join(root, "private", "backend", "agentkib.db"));
      const targetSession = store.sessions.id("antigravity", targetNative);
      store.close();
      const associate = () => {
        const db = privateLedger(false);
        try {
          expect(
            db
              .prepare(
                "UPDATE managed_commands SET evidence=json_set(evidence,'$.agyCreateSessionId',?) WHERE request_id=?",
              )
              .run(targetSession, original.requestId).changes,
          ).toBe(1);
        } finally {
          db.close();
        }
      };
      await openPrivateBackend(true);
      const initialNewFrames = acp.frames.filter(({ method }) => method === "session/new").length;
      acp.onCreate(() => newPrivateNativeSession(targetNative));
      let probesAfterNew = 0;
      let restoredAssociation: ReturnType<typeof privateClaimRow>;
      vi.mocked(AntigravityWriter.prototype.refusal).mockImplementation(async () => {
        if (
          acp.frames.filter(({ method }) => method === "session/new").length > initialNewFrames &&
          ++probesAfterNew === 2
        ) {
          associate();
          restoredAssociation = privateClaimRow(original.requestId);
        }
        return null;
      });
      const request = privateRequest();
      const reply = await host.http("/managed/create", request);
      expect(restoredAssociation).toBeDefined();
      expect(promptFrames()).toHaveLength(1);
      expect(reply).toMatchObject({ status: 409, body: { controlOutcome: "not-dispatched" } });
      expect(privateClaimRow(original.requestId)).toEqual(restoredAssociation);
    },
  );

  it
    .skipIf(process.platform === "win32")
    .each(["intact", "native only", "session only", "unreadable", "not an object", "empty object"])(
    "refuses ordinary send for a rediscovered unsettled private create with %s evidence",
    async (state) => {
      await openPrivateBackend();
      const { native, session, requestId } = await leaveUnsettledPrivateCreate();
      const sqliteIdentity = () =>
        stat(privateTrajectory(native), { bigint: true }).then(({ dev, ino }) => `${dev}:${ino}`);
      const physicalIdentity = await sqliteIdentity();
      const settledBefore = privateClaimRow(requestId)!;
      const evidence = JSON.parse(String(settledBefore.evidence));
      const remove =
        state === "native only"
          ? "agyCreateSessionId"
          : state === "session only"
            ? "nativeId"
            : undefined;
      if (remove) delete evidence[remove];
      if (state !== "intact") {
        const db = privateLedger(false);
        try {
          const value =
            state === "unreadable"
              ? "{"
              : state === "not an object"
                ? "[]"
                : state === "empty object"
                  ? "{}"
                  : JSON.stringify(evidence);
          expect(
            db
              .prepare("UPDATE managed_commands SET evidence=? WHERE request_id=?")
              .run(value, requestId).changes,
          ).toBe(1);
          expect(privateClaimRow(requestId)).toEqual({ ...settledBefore, evidence: value });
        } finally {
          db.close();
        }
      }
      const original = privateClaimRow(requestId);
      await rediscoverPrivateSession(native, session);
      expect(await sqliteIdentity()).toBe(physicalIdentity);
      const before = await live(session);
      const reply = await host.http("/send", {
        sessionId: session,
        bootId: host.bootId,
        requestId: randomUUID(),
        expectedRevision: before.body.revision,
        text: "Must not reach the original native session",
      });
      expect(promptFrames()).toHaveLength(1);
      expect(promptFrames()[0]?.params).toMatchObject({ sessionId: native });
      expect(before).toMatchObject({
        body: { reason: "control-outcome-unconfirmed", sendEnabled: false },
      });
      expect(reply).toMatchObject({ status: 409 });
      expect(privateClaimRow(requestId)).toEqual(original);
      const after = privateLedger();
      try {
        for (const table of ["managed_session_origins", "managed_bindings"])
          expect(after.prepare(`SELECT count(*) AS count FROM ${table}`).get()).toEqual({
            count: 0,
          });
      } finally {
        after.close();
      }
    },
  );

  it
    .skipIf(process.platform === "win32")
    .each(["intact", "missing", "malformed", "different UUID", "different trajectory"])(
    "checks a rediscovered shallow write against an unsettled create with %s native identity",
    async (state) => {
      await openPrivateBackend(false, "shallow");
      const { native, session, requestId } = await leaveUnsettledPrivateCreate("shallow");
      const identity = async (id: string) => {
        const { dev, ino } = await stat(privateTrajectory(id), { bigint: true });
        return `${dev}:${ino}`;
      };
      const original = privateClaimRow(requestId)!;
      expect(original).toMatchObject({
        phase: "dispatched",
        result: null,
        settlement_state: "pending",
      });
      const originalEvidence = JSON.parse(String(original.evidence));
      expect(originalEvidence).toMatchObject({
        nativeId: native,
        cliDatabaseIdentity: await identity(native),
      });
      const other = state === "different trajectory";
      if (state === "missing" || state === "malformed" || state === "different UUID") {
        const db = privateLedger(false);
        try {
          const next = { ...originalEvidence };
          if (state === "missing") delete next.nativeId;
          else next.nativeId = state === "malformed" ? "?" : randomUUID();
          const value = JSON.stringify(next);
          expect(
            db
              .prepare("UPDATE managed_commands SET evidence=? WHERE request_id=?")
              .run(value, requestId).changes,
          ).toBe(1);
          expect(privateClaimRow(requestId)).toEqual({ ...original, evidence: value });
        } finally {
          db.close();
        }
      }
      const before = privateClaimRow(requestId);
      let targetNative = native;
      let targetSession = session;
      if (other) {
        targetNative = newPrivateNativeSession(randomUUID());
        expect(await identity(targetNative)).not.toBe(originalEvidence.cliDatabaseIdentity);
        const store = new BackendStore(join(root, "private", "backend", "agentkib.db"));
        try {
          targetSession = store.sessions.id("antigravity", targetNative);
        } finally {
          store.close();
        }
      }
      await rediscoverPrivateSession(targetNative, targetSession, "shallow");
      expect(await identity(native)).toBe(originalEvidence.cliDatabaseIdentity);
      const ready = await live(targetSession);
      const nextRequestId = randomUUID();
      const sent = await host.http("/send", {
        sessionId: targetSession,
        bootId: host.bootId,
        requestId: nextRequestId,
        expectedRevision: ready.body.revision,
        text: "Shallow continuation after discovery",
      });
      const expectedNatives = other ? [native, targetNative] : [native];
      expect(promptFrames()).toHaveLength(expectedNatives.length);
      expect(promptFrames().map(({ params }) => params)).toMatchObject(
        expectedNatives.map((id) => ({ sessionId: id })),
      );
      if (other) {
        expect(sent).toMatchObject({ status: 200 });
        await acp.finish(promptFrames()[1]!);
      } else {
        expect(ready).toMatchObject({
          body: { reason: "control-outcome-unconfirmed", sendEnabled: false },
        });
        expect(sent).toMatchObject({ status: 409 });
        expect(privateClaimRow(nextRequestId)).toBeUndefined();
      }
      expect(privateClaimRow(requestId)).toEqual(before);
    },
  );

  async function leaveShallowCreateWithoutPhysicalIdentity() {
    const native = randomUUID();
    const request = privateRequest();
    acp.onCreate(() => native);
    let atFirstFrame: ReturnType<typeof privateClaimRow>;
    acp.onPrompt(() => {
      atFirstFrame = privateClaimRow(request.requestId);
      expect(atFirstFrame).toMatchObject({ phase: "dispatched", result: null });
      const evidence = JSON.parse(String(atFirstFrame?.evidence));
      expect(evidence).toMatchObject({ nativeId: native });
      expect(evidence).not.toHaveProperty("cliDatabaseIdentity");
      newPrivateNativeSession(native);
      nativeSessions = [{ ...nativeSessions[0]!, native_ref: native }];
    });
    try {
      expect(await host.http("/managed/create", request)).toMatchObject({
        status: 502,
        body: { controlOutcome: "unknown" },
      });
    } finally {
      acp.onPrompt(() => {});
    }
    expect(atFirstFrame).toBeDefined();
    expect(privateClaimRow(request.requestId)).toEqual(atFirstFrame);
    const store = new BackendStore(join(root, "private", "backend", "agentkib.db"));
    try {
      return {
        native,
        session: store.sessions.id("antigravity", native),
        requestId: request.requestId,
      };
    } finally {
      store.close();
    }
  }

  it.skipIf(process.platform === "win32").each([
    ["late file", "intact"],
    ["late file", "missing"],
    ["late file", "malformed"],
    ["late file", "different UUID"],
    ["replaced file", "malformed"],
    ["replaced file", "different UUID"],
  ] as const)(
    "fences a shallow create with a %s and %s native evidence",
    async (physical, fault) => {
      await openPrivateBackend(false, "shallow");
      const { native, session, requestId } =
        physical === "late file"
          ? await leaveShallowCreateWithoutPhysicalIdentity()
          : await leaveUnsettledPrivateCreate("shallow");
      const old = privateClaimRow(requestId)!;
      expect(old).toMatchObject({ phase: "dispatched", settlement_state: "pending", result: null });
      const evidence = JSON.parse(String(old.evidence));
      if (fault !== "intact") {
        if (fault === "missing") delete evidence.nativeId;
        else evidence.nativeId = fault === "malformed" ? "?" : randomUUID();
        const db = privateLedger(false);
        try {
          const changed = JSON.stringify(evidence);
          expect(
            db
              .prepare("UPDATE managed_commands SET evidence=? WHERE request_id=?")
              .run(changed, requestId).changes,
          ).toBe(1);
          expect(privateClaimRow(requestId)).toEqual({ ...old, evidence: changed });
        } finally {
          db.close();
        }
      }
      if (physical === "replaced file") {
        const file = privateTrajectory(native);
        const backup = file + ".old";
        await rename(file, backup);
        await writeFile(file, await readFile(backup));
        const { dev, ino } = await stat(file, { bigint: true });
        expect(`${dev}:${ino}`).not.toBe(evidence.cliDatabaseIdentity);
      }
      const before = privateClaimRow(requestId);
      await rediscoverPrivateSession(native, session, "shallow");
      const ready = await live(session);
      const sendId = randomUUID();
      const sent = await host.http("/send", {
        sessionId: session,
        bootId: host.bootId,
        requestId: sendId,
        expectedRevision: ready.body.revision,
        text: "Write after an unconfirmed first prompt",
      });
      expect(promptFrames()).toHaveLength(1);
      expect(promptFrames()[0]?.params).toMatchObject({ sessionId: native });
      expect(sent.status).toBe(409);
      expect(privateClaimRow(sendId)).toBeUndefined();
      expect(privateClaimRow(requestId)).toEqual(before);
    },
  );

  it.skipIf(process.platform === "win32").each(["indexed", "cold"] as const)(
    "sends to an independently settled shallow session after %s startup with an unsettled neighbor",
    async (startup) => {
      await openPrivateBackend(false, "shallow");
      const native = randomUUID();
      const request = privateRequest();
      acp.onCreate(() => {
        nativeSessions = [{ ...nativeSessions[0]!, native_ref: native }];
        return newPrivateNativeSession(native);
      });
      const created = await host.http("/managed/create", request);
      expect(created).toMatchObject({ status: 200, body: { accepted: true, completed: true } });
      const session = String(created.body.sessionId);
      await finishPrivateCreate(session, promptFrames()[0]!);
      const neighbor = await leaveUnsettledPrivateCreate("shallow");
      expect(neighbor.native).not.toBe(native);
      const settled = privateClaimRow(request.requestId);
      const unsettled = privateClaimRow(neighbor.requestId);
      const origin = () => {
        const db = privateLedger();
        try {
          return db
            .prepare("SELECT * FROM managed_session_origins WHERE session_id=?")
            .get(session);
        } finally {
          db.close();
        }
      };
      const before = origin();
      expect(before).toMatchObject({
        session_id: session,
        native_id: native,
        create_request_id: request.requestId,
      });
      expect(settled).toMatchObject({ phase: "resolved", settlement_state: "completed" });
      expect(unsettled).toMatchObject({ phase: "dispatched", settlement_state: "pending" });
      await rediscoverPrivateSession(native, session, "shallow");
      acp.listSessions([
        { sessionId: native, cwd: workspace },
        { sessionId: neighbor.native, cwd: workspace },
      ]);
      if (startup === "cold") {
        const oldBoot = host.bootId;
        await openPrivateBackend(true, "shallow");
        expect(host.bootId).not.toBe(oldBoot);
      }
      const ready = await live(session);
      const reply = await host.http("/send", {
        sessionId: session,
        bootId: host.bootId,
        requestId: randomUUID(),
        expectedRevision: ready.body.revision,
        text: "Write to the independent settled session",
      });
      expect(reply.status).toBe(200);
      expect(promptFrames().map(({ params }) => params)).toMatchObject(
        [native, neighbor.native, native].map((id) => ({ sessionId: id })),
      );
      expect(privateClaimRow(request.requestId)).toEqual(settled);
      expect(privateClaimRow(neighbor.requestId)).toEqual(unsettled);
      expect(origin()).toEqual(before);
      await acp.finish(promptFrames()[2]!);
    },
  );

  it
    .skipIf(process.platform === "win32")
    .each([
      "settled",
      "pending settlement",
      "first prompt not written",
      "invalid first prompt flag",
      "first prompt written",
      "withheld settlement",
      "wrong ledger state",
      "unknown preservation",
      "missing completion observation",
      "incomplete",
      "wrong real key",
      "wrong native ID",
      "wrong origin request",
    ] as const)(
    "admits a cold shallow continuation only with a consistent create proof: %s",
    async (fault) => {
      await openPrivateBackend(false, "shallow");
      const native = randomUUID();
      const request = privateRequest();
      acp.onCreate(() => {
        nativeSessions = [{ ...nativeSessions[0]!, native_ref: native }];
        return newPrivateNativeSession(native);
      });
      const created = await host.http("/managed/create", request);
      expect(created).toMatchObject({ status: 200, body: { accepted: true, completed: true } });
      const session = String(created.body.sessionId);
      await finishPrivateCreate(session, promptFrames()[0]!);
      expect(privateClaimRow(request.requestId)).toMatchObject({
        phase: "resolved",
        ledger_row_state: "resolved",
        preservation_state: "not-applicable",
        settlement_state: "completed",
      });
      const db = privateLedger(false);
      try {
        const edit = {
          settled: undefined,
          "first prompt not written":
            "UPDATE managed_commands SET evidence=json_set(evidence,'$.agyFirstPromptWritten',json('false')) WHERE request_id=?",
          "invalid first prompt flag":
            "UPDATE managed_commands SET evidence=json_set(evidence,'$.agyFirstPromptWritten','unknown') WHERE request_id=?",
          "first prompt written":
            "UPDATE managed_commands SET evidence=json_set(evidence,'$.agyFirstPromptWritten',json('true')) WHERE request_id=?",

          "pending settlement":
            "UPDATE managed_commands SET settlement_state='pending' WHERE request_id=?",
          "withheld settlement":
            "UPDATE managed_commands SET settlement_state='withheld' WHERE request_id=?",
          "wrong ledger state":
            "UPDATE managed_commands SET ledger_row_state='dispatched' WHERE request_id=?",
          "unknown preservation":
            "UPDATE managed_commands SET preservation_state='unknown-fenced' WHERE request_id=?",
          "missing completion observation":
            "UPDATE managed_commands SET result=json_set(result,'$.completionObserved',json('false')) WHERE request_id=?",
          incomplete:
            "UPDATE managed_commands SET result=json_set(result,'$.completed',json('false')) WHERE request_id=?",
          "wrong real key":
            "UPDATE managed_commands SET evidence=json_set(evidence,'$.agyCreateSessionId',?) WHERE request_id=?",
          "wrong native ID":
            "UPDATE managed_commands SET evidence=json_set(evidence,'$.nativeId',?) WHERE request_id=?",
          "wrong origin request":
            "UPDATE managed_session_origins SET create_request_id=? WHERE create_request_id=?",
        }[fault];
        if (edit) {
          const replacement = fault === "wrong real key" ? "f".repeat(64) : randomUUID();
          expect(
            db
              .prepare(edit)
              .run(
                ...(edit.includes(",?)") || fault === "wrong origin request" ? [replacement] : []),
                request.requestId,
              ).changes,
          ).toBe(1);
        }
      } finally {
        db.close();
      }
      const before = privateClaimRow(request.requestId);
      await rediscoverPrivateSession(native, session, "shallow", true);
      await openPrivateBackend(true, "shallow", true);
      expect(acp.frames.filter(({ method }) => method === "session/load")).toHaveLength(0);
      const originalReceipt = await host.http(`/requests/${request.requestId}`);
      expect(host.calls).toContainEqual({
        method: "control.receipt",
        params: { requestId: request.requestId, deviceId: host.deviceId },
      });
      const healthy = fault === "settled" || fault === "first prompt written";
      const stillReadable = ![
        "pending settlement",
        "withheld settlement",
        "unknown preservation",
        "missing completion observation",
        "incomplete",
      ].includes(fault);
      expect(originalReceipt).toMatchObject({
        status: 200,
        body: { found: true, status: stillReadable ? "accepted" : "unknown" },
      });
      const ready = await live(session);
      const sendId = randomUUID();
      const result = await host.http("/send", {
        sessionId: session,
        bootId: host.bootId,
        requestId: sendId,
        expectedRevision: ready.body.revision,
        text: "Continue after cold restart",
      });
      expect(promptFrames().map(({ params }) => params)).toMatchObject(
        (healthy ? [native, native] : [native]).map((sessionId) => ({ sessionId })),
      );
      expect(result.status).toBe(healthy ? 200 : 409);
      if (healthy) await acp.finish(promptFrames()[1]!);
      else expect(privateClaimRow(sendId)).toBeUndefined();
      expect(privateClaimRow(request.requestId)).toEqual(before);
    },
  );

  async function openReleasedLedger(shape: string, support: "shallow" | "ordinary" = "shallow") {
    const data = join(root, "private", "backend");
    const managed = join(data, "codex-managed");
    // Install before starting the backend. Replacing an initialized database
    // would leave its WAL and retained readers attached to a different image.
    await mkdir(managed, { recursive: true });
    const fixture = new URL(`./fixtures/agy-v0.42.3-${shape}-create.sqlite`, import.meta.url);
    const destination = join(managed, "executions.sqlite");
    await copyFile(fixture, destination);
    await openPrivateBackend(false, support);
    return data;
  }

  function registerNeighborWorkspace(data: string, path: string, knownId?: string) {
    const store = new BackendStore(join(data, "agentkib.db"));
    try {
      const plan = store.workspaces.prepareWorkspace("add", path, {
        agent_homes: [],
        agentkib_home: null,
      });
      const registration = knownId ? { ...plan, id: knownId } : plan;
      const workspaceId = store.workspaces.addWorkspace(
        registration,
        inspectWorkspace(registration.id, path),
      );
      expect(store.workspacePath(workspaceId)).toBe(path);
      return workspaceId;
    } finally {
      store.close();
    }
  }

  function alterOriginSource() {
    const db = privateLedger(false);
    try {
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 1 });
      expect(db.prepare("SELECT count(*) AS total FROM managed_session_origins").get()).toEqual({
        total: 0,
      });
      db.exec("DROP TABLE managed_session_origins");
    } finally {
      db.close();
    }
  }

  const dispatchLockCases = (["send", "settings"] as const).flatMap((operation) =>
    (
      [
        ["pending", "intact", true],
        ["pending", "disappears", false],
        ["pending", "aliases", false],
        ["pending", "missing source", false],
        ["prepared", "missing source", false],
      ] as const
    ).map(([shape, fault, allowed]) => [shape, fault, operation, allowed, true] as const),
  );

  type DispatchLockWitness = {
    changeAt: number;
    phases: object[];
    sameFile: boolean | null;
  };

  function holdDispatchLock(
    data: string,
    requestId: string,
    fault: string,
    target: string,
    previous?: string,
  ) {
    const worker = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("./fixtures/agy-dispatch-lock.mjs", import.meta.url)),
        join(data, "codex-managed", "executions.sqlite"),
        requestId,
        fault,
        target,
        previous ?? "",
      ],
      { stdio: ["ignore", "ignore", "pipe", "ipc"] },
    );
    let diagnostics = "";
    worker.stderr.setEncoding("utf8").on("data", (chunk: string) => (diagnostics += chunk));
    const finished = new Promise<DispatchLockWitness>((resolve, reject) => {
      worker.on("message", (event: object) => {
        if ("witness" in event) resolve(event.witness as DispatchLockWitness);
      });
      worker.on("error", reject);
      worker.on("exit", (code) =>
        reject(new Error(`Dispatch lock fixture exit ${code}: ${diagnostics}`)),
      );
    });
    const locked = Promise.race([
      new Promise<void>((resolve) => {
        worker.on("message", (event: object) => {
          if ("locked" in event) resolve();
        });
      }),
      finished.then(() => {
        throw new Error("The fixture released its writer lock before the request was resumed");
      }),
    ]);
    return { locked, finished, stop: () => worker.kill() };
  }

  it
    .skipIf(process.platform === "win32")
    .each([
      ["prepared", "missing source before restart", "send", false, false],
      ["pending", "missing source before restart", "send", false, false],
      ["prepared", "missing source before frame", "send", false, false],
      ["pending", "missing source before frame", "send", false, false],
      ["pending", "intact", "settings", true, false],
      ["pending", "disappears before frame", "settings", false, false],
      ["pending", "aliases before frame", "settings", false, false],
      ["pending", "disappears before frame", "send", false, false],
      ...dispatchLockCases,
    ] as const)(
    "rechecks released %s with %s before %s (allowed %s, dispatch lock %s)",
    async (shape, fault, operation, allowed, duringLock) => {
      const support = operation === "settings" ? "ordinary" : "shallow";
      const data = await openReleasedLedger(shape, support);
      const old = privateLedger();
      const original = (() => {
        try {
          return old.prepare("SELECT * FROM managed_commands").get()!;
        } finally {
          old.close();
        }
      })();
      const previousId = String(original.request_id);
      const previousNative: string | undefined = JSON.parse(String(original.evidence)).nativeId;
      if (previousNative) newPrivateNativeSession(previousNative);
      const targetWorkspace = join(root, "private", "other-project");
      await mkdir(targetWorkspace);
      const targetWorkspaceId = registerNeighborWorkspace(data, targetWorkspace);
      const native = newPrivateNativeSession(randomUUID(), targetWorkspace);
      const store = new BackendStore(join(data, "agentkib.db"));
      const session = store.sessions.id("antigravity", native);
      store.close();
      if (fault === "missing source before restart") alterOriginSource();
      await rediscoverPrivateSession(native, session, support, false, {
        workspaceId: targetWorkspaceId,
        cwd: targetWorkspace,
      });
      const ready = (await backend.rpc(RUNTIME_METHODS.sessionRequest, {
        operation: "live",
        sessionId: session,
        experimentalEnabled: true,
      })) as SessionProviderResponse<"live">;
      const requestId = randomUUID();
      const writes = () =>
        acp.frames.filter(
          ({ method }) => method === "session/prompt" || method === "session/set_config_option",
        );
      let injected = false;
      let worker: ReturnType<typeof holdDispatchLock> | undefined;
      let dispatchLock: { waitMs: number; acquiredAt: number } | undefined;
      if (duringLock || fault.endsWith("before frame")) {
        vi.mocked(AntigravityWriter.prototype.refusal).mockRestore();
        vi.spyOn(AntigravityWriter, "supported").mockReturnValue(true);
        const run = Commands.prototype.run;
        vi.spyOn(Commands.prototype, "run").mockImplementation(
          async function (this: Commands, program, args, options) {
            if (program !== "/bin/ps") return run.call(this, program, args, options);
            if (!injected && privateClaimRow(requestId)?.phase === "prepared") {
              expect(writes()).toHaveLength(0);
              injected = true;
              if (duringLock) {
                worker = holdDispatchLock(
                  data,
                  requestId,
                  fault,
                  privateTrajectory(native),
                  previousNative && privateTrajectory(previousNative),
                );
                await worker.locked;
              } else if (fault === "missing source before frame") alterOriginSource();
              else {
                expect(previousNative).toBeDefined();
                const old = privateTrajectory(previousNative!);
                await rename(old, old + ".offline");
                if (fault === "aliases before frame") await link(privateTrajectory(native), old);
              }
            }
            return {
              bytes: Buffer.from("1 0 /sbin/launchd"),
              error: "",
              success: true,
              truncated: false,
              exitCode: 0,
            };
          },
        );
      }
      const stopObservingLock = duringLock
        ? observeSqliteLockAcquisition((event) => {
            if (
              event.database === "managed-ledger" &&
              event.outcome === "acquired" &&
              new Error().stack?.includes("dispatchManagedCommand")
            )
              dispatchLock = { waitMs: event.waitMs, acquiredAt: Date.now() };
          })
        : undefined;
      let sent: SessionProviderResponse<"send" | "settings">;
      try {
        sent = (await backend.rpc(RUNTIME_METHODS.sessionRequest, {
          requestId,
          sessionId: session,
          deviceId: host.deviceId,
          runtimeBootId: ready.result.runtimeBootId,
          expectedRevision: ready.result.revision,
          experimentalEnabled: true,
          ...(operation === "settings" ? { permissionMode: "plan" } : { text: "Continue B" }),
          operation,
        })) as SessionProviderResponse<"send" | "settings">;
        if (duringLock) {
          expect(worker).toBeDefined();
          const witness = await worker!.finished;
          expect(witness.phases).toEqual(
            Array.from({ length: 3 }, () => ({
              phase: "prepared",
              ledger_row_state: "prepared",
            })),
          );
          if (fault === "aliases" || fault === "intact")
            expect(witness.sameFile).toBe(fault === "aliases");
          expect(dispatchLock).toBeDefined();
          expect(witness.changeAt).toBeGreaterThan(dispatchLock!.acquiredAt - dispatchLock!.waitMs);
          expect(witness.changeAt).toBeLessThan(dispatchLock!.acquiredAt);
        }
      } finally {
        stopObservingLock?.();
        worker?.stop();
      }
      expect(injected).toBe(duringLock || fault.endsWith("before frame"));
      const check = privateLedger();
      try {
        expect(
          check.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(previousId),
        ).toEqual(original);
        if (fault.startsWith("missing source"))
          expect(
            check
              .prepare("SELECT name FROM sqlite_schema WHERE name='managed_session_origins'")
              .get(),
          ).toBeUndefined();
      } finally {
        check.close();
      }
      if (duringLock && fault === "disappears" && operation === "send") {
        expect(
          { frames: writes().length, result: sent.result, claim: privateClaimRow(requestId) },
          "withhold-managed-dispatch-after-authority-loss",
        ).toMatchObject({
          frames: 0,
          result: { accepted: false, controlOutcome: "not-dispatched" },
          claim: { phase: "resolved", ledger_row_state: "resolved", settlement_state: "rejected" },
        });
        return;
      }
      expect(writes()).toHaveLength(Number(allowed));
      if (allowed) {
        expect(writes()[0]).toMatchObject({
          method: operation === "settings" ? "session/set_config_option" : "session/prompt",
          params:
            operation === "settings"
              ? { sessionId: native, configId: "mode", value: "plan" }
              : { sessionId: native },
        });
        expect(sent.result).toMatchObject({ accepted: true, requestId });
      } else {
        expect(sent.result).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
        if (duringLock)
          expect(privateClaimRow(requestId)).toMatchObject({
            phase: "resolved",
            ledger_row_state: "resolved",
            settlement_state: "rejected",
          });
      }
    },
  );

  it.skipIf(process.platform === "win32").each([
    ["independent files", true],
    ["same file", false],
    ["same file without summary", false],
    ["retired directory", true],
    ["unlocated trajectory", true],
  ] as const)("honors the settled released origin with %s", async (variant, allowed) => {
    await openPrivateBackend(false, "shallow");
    const data = join(root, "private", "backend");
    const oldWorkspace = join(root, "private", "old-project");
    await mkdir(oldWorkspace);
    const fixture = new URL(
      "./fixtures/agy-v0.42.3-settled-and-late-create.sqlite",
      import.meta.url,
    );
    const source = new DatabaseSync(fixture, { readOnly: true });
    const origin = source.prepare("SELECT * FROM managed_session_origins").get()!;
    const resolved = source.prepare("SELECT * FROM managed_commands WHERE phase='resolved'").get()!;
    const pending = source
      .prepare("SELECT * FROM managed_commands WHERE phase='dispatched'")
      .get()!;
    source.close();
    const native = String(origin.native_id);
    const previous = String(JSON.parse(String(pending.evidence)).nativeId);
    newPrivateNativeSession(native);
    const store = new BackendStore(join(data, "agentkib.db"));
    const session = store.sessions.id("antigravity", native);
    store.close();
    expect(native).not.toBe(previous);
    if (variant !== "unlocated trajectory") newPrivateNativeSession(previous, oldWorkspace);
    if (variant.startsWith("same file")) {
      await rm(privateTrajectory(previous));
      await link(privateTrajectory(native), privateTrajectory(previous));
      expect((await stat(privateTrajectory(previous))).ino).toBe(
        (await stat(privateTrajectory(native))).ino,
      );
      if (variant === "same file without summary") {
        const summary = new DatabaseSync(
          join(root, "private", "home", ".gemini", "antigravity-cli", "conversation_summaries.db"),
        );
        try {
          expect(
            summary
              .prepare("DELETE FROM conversation_summaries WHERE conversation_id=?")
              .run(previous.toLowerCase()).changes,
          ).toBe(1);
        } finally {
          summary.close();
        }
      }
    }
    const { dev, ino } = statSync(privateTrajectory(native), { bigint: true });
    const physical = `${dev}:${ino}`;
    const db = openManagedLedger(data, true)!;
    try {
      const insert = (
        table: "managed_commands" | "managed_session_origins",
        row: typeof origin,
      ) => {
        const columns = Object.keys(row);
        expect(
          db
            .prepare(
              `INSERT INTO ${table}(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})`,
            )
            .run(...Object.values(row)).changes,
        ).toBe(1);
      };
      // Relocate only B's machine-local session key and physical identity.
      const previousEvidence = JSON.parse(String(pending.evidence));
      const previousWorkspace = previousEvidence.workspaceId;
      expect(previousWorkspace).not.toBe(origin.workspace_id);
      const snapshot = JSON.parse(String(pending.submitted_intent_snapshot));
      expect(snapshot.workspaceId).toBe(previousWorkspace);
      expect(previousEvidence).not.toHaveProperty("cliDatabaseIdentity");
      // Keep A's request and fingerprint intact, including the released workspace key.
      registerNeighborWorkspace(data, oldWorkspace, previousWorkspace);
      insert("managed_commands", pending);
      insert("managed_commands", {
        ...resolved,
        evidence: JSON.stringify({
          ...JSON.parse(String(resolved.evidence)),
          cliDatabaseIdentity: physical,
        }),
        result: JSON.stringify({
          ...JSON.parse(String(resolved.result)),
          sessionId: session,
          cliDatabaseIdentity: physical,
        }),
      });
      insert("managed_session_origins", {
        ...origin,
        session_id: session,
        cli_database_identity: physical,
      });
    } finally {
      db.close();
    }
    if (variant === "retired directory") await rename(oldWorkspace, oldWorkspace + ".retired");
    const before = [
      privateClaimRow(String(resolved.request_id)),
      privateClaimRow(String(pending.request_id)),
    ];
    await rediscoverPrivateSession(
      native,
      session,
      "shallow",
      false,
      undefined,
      variant.startsWith("same file") ? "withheld" : "listed",
    );
    const ready = await live(session);
    const response = await host.http("/send", {
      sessionId: session,
      bootId: host.bootId,
      requestId: randomUUID(),
      expectedRevision: ready.body.revision,
      text: "Continue the settled B",
    });
    expect([
      privateClaimRow(String(resolved.request_id)),
      privateClaimRow(String(pending.request_id)),
    ]).toEqual(before);
    expect(promptFrames()).toHaveLength(Number(allowed));
    expect(response.status).toBe(allowed ? 200 : 409);
    if (allowed) {
      expect(promptFrames()[0]?.params).toMatchObject({ sessionId: native });
      await acp.finish(promptFrames()[0]!);
    }
  });

  it.skipIf(process.platform === "win32").each([
    ["prepared", "independent", true],
    ["prepared", "old binding columns", true],
    ["prepared", "unlocated target", false],
    ["prepared", "conflicting fingerprint", false],
    ["prepared", "conflicting draft", false],
    ["prepared", "cached workspace disagrees", false],
    ["prepared", "overlapping workspaces", false],
    ["prepared", "linked origin", false],
    ["prepared", "isolated marker", false],
    ["pending", "independent", true],
    ["pending", "old binding columns", true],
    ["pending", "same native", false],
    ["pending", "unlocated neighbor", false],
    ["pending", "same physical file", false],
    ["pending", "conflicting fingerprint", false],
  ] as const)("checks released %s create history against %s", async (shape, variant, allowed) => {
    const data = await openReleasedLedger(shape);
    const db = privateLedger(false);
    let requestId: string;
    let native: string;
    const sameWorkspace = variant === "unlocated target" || variant === "same native";
    const neighborWorkspace =
      variant === "overlapping workspaces"
        ? join(workspace, "nested")
        : join(root, "private", "other-workspace");
    await mkdir(neighborWorkspace);
    try {
      const original = db.prepare("SELECT * FROM managed_commands").get()!;
      requestId = String(original.request_id);
      const evidence = JSON.parse(String(original.evidence));
      const previous = typeof evidence.nativeId === "string" ? evidence.nativeId : undefined;
      expect(original).toMatchObject({
        phase: shape === "prepared" ? "prepared" : "dispatched",
        claim_version: 1,
        settlement_state: "pending",
        result: null,
      });
      expect(evidence).not.toHaveProperty("agyCreateSessionId");
      expect(evidence).not.toHaveProperty("cliDatabaseIdentity");
      expect(JSON.parse(String(original.submitted_intent_snapshot)).fingerprint).toBe(
        original.fingerprint,
      );

      native = variant === "same native" ? previous! : randomUUID();
      expect(native).toBeTruthy();
      newPrivateNativeSession(
        native,
        sameWorkspace || variant === "cached workspace disagrees" ? workspace : neighborWorkspace,
      );
      if (previous && previous !== native && variant !== "unlocated neighbor") {
        if (variant === "same physical file") {
          await link(privateTrajectory(native), privateTrajectory(previous));
          const summary = new DatabaseSync(
            join(
              root,
              "private",
              "home",
              ".gemini",
              "antigravity-cli",
              "conversation_summaries.db",
            ),
          );
          try {
            summary
              .prepare("INSERT INTO conversation_summaries VALUES(?,?)")
              .run(previous, JSON.stringify([pathToFileURL(workspace).href]));
          } finally {
            summary.close();
          }
        } else newPrivateNativeSession(previous);
      }
      if (variant === "conflicting fingerprint") {
        expect(
          db
            .prepare(`UPDATE managed_commands SET evidence=json_set(evidence,'$.fingerprint',?)
            WHERE request_id=?`)
            .run("f".repeat(64), requestId).changes,
        ).toBe(1);
      }
      if (variant === "conflicting draft") {
        db.exec("DROP TRIGGER managed_commands_submitted_intent_snapshot_immutable");
        expect(
          db
            .prepare(`UPDATE managed_commands SET submitted_intent_snapshot=
          json_set(submitted_intent_snapshot,'$.text','different draft') WHERE request_id=?`)
            .run(requestId).changes,
        ).toBe(1);
      }
      if (variant === "linked origin") {
        expect(
          db
            .prepare(`INSERT INTO managed_session_origins(
          session_id,create_request_id,native_id,device_id,workspace_id,runtime_boot_id,
          cli_database_identity,request_fingerprint,claim_id,created_at,origin_state
        ) VALUES(?,?,?,?,?,?,?,?,?,?,'accepted-completed')`)
            .run(
              "separate-origin",
              requestId,
              randomUUID(),
              original.device_id,
              "workspace",
              evidence.runtimeBootId,
              "1:1",
              original.fingerprint,
              original.session_id,
              evidence.claimedAt,
            ).changes,
        ).toBe(1);
      }
      if (variant === "isolated marker") {
        const synthetic = randomUUID();
        expect(
          db
            .prepare(`INSERT INTO managed_commands(request_id,session_id,fingerprint,phase,evidence)
          VALUES(?,?,?,'resolved',?)`)
            .run(
              synthetic,
              `antigravity-create:${synthetic}`,
              "f".repeat(64),
              JSON.stringify({ operation: "create", agyCreateSessionId: "f".repeat(64) }),
            ).changes,
        ).toBe(1);
      }
    } finally {
      db.close();
    }
    const store = new BackendStore(join(data, "agentkib.db"));
    const session = store.sessions.id("antigravity", native);
    if (!sameWorkspace) {
      store.sql.run(
        "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
        "target-workspace",
        neighborWorkspace,
        "Independent workspace",
        "healthy",
        new Date().toISOString(),
      );
    }
    if (variant === "old binding columns") {
      const unrelated = randomUUID();
      expect(
        registerManagedBinding(data, {
          provider: "antigravity",
          sessionId: store.sessions.id("antigravity", unrelated),
          nativeId: unrelated,
          slotId: null,
          workspaceId: "workspace",
          workspaceRoot: workspace,
          verifiedCwd: workspace,
          hostId: managedBindingHostId(store.sessions.identitySalt()),
          storageScope: "provider-default",
          ownershipMode: "agentkib-managed",
        }).status,
      ).toBe("created");
      const ledger = privateLedger(false);
      try {
        ledger.exec("ALTER TABLE managed_bindings DROP COLUMN origin_request_id");
      } finally {
        ledger.close();
      }
    }
    store.close();
    const before = privateClaimRow(requestId);
    await rediscoverPrivateSession(
      native,
      session,
      "shallow",
      false,
      sameWorkspace ? undefined : { workspaceId: "target-workspace", cwd: neighborWorkspace },
      variant === "same physical file" || variant === "cached workspace disagrees"
        ? "withheld"
        : "listed",
    );
    const sendId = randomUUID();
    const state = (await backend.rpc(RUNTIME_METHODS.sessionRequest, {
      operation: "live",
      sessionId: session,
      experimentalEnabled: true,
    })) as SessionProviderResponse<"live">;
    const sent = (await backend.rpc(RUNTIME_METHODS.sessionRequest, {
      operation: "send",
      sessionId: session,
      deviceId: host.deviceId,
      requestId: sendId,
      runtimeBootId: state.result.runtimeBootId,
      expectedRevision: state.result.revision,
      text: "Continue the established CLI session",
      experimentalEnabled: true,
    })) as SessionProviderResponse<"send">;

    console.info("released create upgrade", {
      shape,
      variant,
      frames: promptFrames().length,
      reason: sent.result.reason,
    });
    expect(privateClaimRow(requestId)).toEqual(before);
    if (allowed) {
      expect(promptFrames().map(({ params }) => params)).toMatchObject([{ sessionId: native }]);
      expect(sent.result).toMatchObject({ accepted: true, requestId: sendId });
      await acp.finish(promptFrames()[0]!);
      if (variant === "old binding columns") {
        const ledger = privateLedger();
        try {
          expect(
            ledger
              .prepare(
                "SELECT name FROM pragma_table_info('managed_bindings') WHERE name='origin_request_id'",
              )
              .get(),
          ).toBeUndefined();
        } finally {
          ledger.close();
        }
      }
    } else {
      expect(promptFrames()).toHaveLength(0);
      expect(sent.result).toMatchObject({
        accepted: false,
        reason: "control-outcome-unconfirmed",
        controlOutcome: "not-dispatched",
      });
      expect(privateClaimRow(sendId)?.phase).toBe("resolved");
    }
  });

  it.skipIf(process.platform === "win32").each(
    (["late file", "same file", "replaced file"] as const).flatMap((physical) =>
      (["original", "missing", "malformed", "wrong native ID"] as const).map((fault) => ({
        physical,
        fault,
      })),
    ),
  )(
    "classifies a released pending create with $physical and $fault evidence",
    async ({ physical, fault }) => {
      const data = await openReleasedLedger(physical === "late file" ? "pending" : "physical");
      const db = privateLedger(false);
      let requestId: string;
      let native: string;
      try {
        const original = db.prepare("SELECT * FROM managed_commands").get()!;
        requestId = String(original.request_id);
        const evidence = JSON.parse(String(original.evidence));
        native = String(evidence.nativeId);
        expect(evidence).not.toHaveProperty("agyCreateSessionId");
        expect(original).toMatchObject({
          phase: "dispatched",
          ledger_row_state: "dispatched",
          settlement_state: "pending",
          result: null,
          submitted_intent_snapshot: expect.any(String),
        });
        expect(db.prepare("SELECT count(*) AS n FROM managed_session_origins").get()).toEqual({
          n: 0,
        });
        newPrivateNativeSession(native);
        if (physical === "late file") {
          expect(evidence).not.toHaveProperty("cliDatabaseIdentity");
        } else {
          expect(evidence.cliDatabaseIdentity).toMatch(/^\d+:\d+$/);
          // SQLite stores device/inode, which are host-specific. Map only the
          // captured fixture's physical identity to this isolated trajectory.
          const { dev, ino } = await stat(privateTrajectory(native), { bigint: true });
          evidence.cliDatabaseIdentity = `${dev}:${ino}`;
        }
        const relocated = { ...original, evidence: JSON.stringify(evidence) };
        db.prepare("UPDATE managed_commands SET evidence=? WHERE request_id=?").run(
          relocated.evidence,
          requestId,
        );
        if (fault === "missing") delete evidence.nativeId;
        if (fault === "malformed") evidence.nativeId = "?";
        if (fault === "wrong native ID") evidence.nativeId = randomUUID();
        if (fault !== "original") {
          expect(
            db
              .prepare("UPDATE managed_commands SET evidence=? WHERE request_id=?")
              .run(JSON.stringify(evidence), requestId).changes,
          ).toBe(1);
        }
        expect(db.prepare("SELECT * FROM managed_commands").get()).toEqual({
          ...relocated,
          evidence: JSON.stringify(evidence),
        });
      } finally {
        db.close();
      }
      const trajectory = privateTrajectory(native);
      if (physical === "replaced file") {
        await rename(trajectory, trajectory + ".old");
        await copyFile(trajectory + ".old", trajectory);
        expect((await stat(trajectory)).ino).not.toBe((await stat(trajectory + ".old")).ino);
      }
      const store = new BackendStore(join(data, "agentkib.db"));
      const session = store.sessions.id("antigravity", native);
      store.close();
      const before = privateClaimRow(requestId);
      await rediscoverPrivateSession(native, session, "shallow");
      const ready = await live(session);
      const requestIdAfter = randomUUID();
      const sent = await host.http("/send", {
        sessionId: session,
        bootId: host.bootId,
        requestId: requestIdAfter,
        expectedRevision: ready.body.revision,
        text: "Continue after upgrading the ledger",
      });
      expect(promptFrames()).toHaveLength(0);
      expect(sent.status).toBe(409);
      expect(privateClaimRow(requestIdAfter)).toBeUndefined();
      expect(privateClaimRow(requestId)).toEqual(before);
    },
  );

  it.skipIf(process.platform === "win32").each([
    ["settled", "intact"],
    ["settled", "wrong key"],
    ["coexist", "intact"],
    ["coexist", "wrong key"],
    ["coexist", "points to target"],
  ] as const)("checks a released completed origin in %s with %s evidence", async (shape, fault) => {
    await openPrivateBackend(false, "shallow");
    const data = join(root, "private", "backend");
    const store = new BackendStore(join(data, "agentkib.db"));
    const fixture = new URL(`./fixtures/agy-v0.42.3-${shape}-create.sqlite`, import.meta.url);
    const source = new DatabaseSync(fixture, { readOnly: true });
    const db = openManagedLedger(data, true)!;
    let native: string;
    let session: string;
    let requestId: string;
    let pendingRequestId: string | undefined;
    try {
      const origin = source.prepare("SELECT * FROM managed_session_origins").get()!;
      requestId = String(origin.create_request_id);
      native = String(origin.native_id);
      session = store.sessions.id("antigravity", native);
      newPrivateNativeSession(native);
      const { dev, ino } = await stat(privateTrajectory(native), { bigint: true });
      const physical = `${dev}:${ino}`;
      const published = source.prepare("SELECT * FROM managed_commands ORDER BY rowid").all();
      const resolved = published.find((row) => row.request_id === requestId)!;
      expect(resolved).toMatchObject({ phase: "resolved", settlement_state: "completed" });
      const evidence = JSON.parse(String(resolved.evidence));
      const receipt = JSON.parse(String(resolved.result));
      expect(evidence).not.toHaveProperty("agyCreateSessionId");
      expect(receipt).toMatchObject({
        sessionId: origin.session_id,
        nativeId: native,
        completionObserved: true,
        cliDatabaseIdentity: origin.cli_database_identity,
      });
      // Copy the published records into the production schema. Relocate the
      // two environment-bound identities before inserting, preserving evidence.
      const insert = (
        table: "managed_commands" | "managed_session_origins",
        row: typeof origin,
      ) => {
        const columns = Object.keys(row);
        expect(
          db
            .prepare(`INSERT INTO ${table}(${columns.join(",")})
          VALUES (${columns.map(() => "?").join(",")})`)
            .run(...Object.values(row)).changes,
        ).toBe(1);
      };
      insert("managed_session_origins", {
        ...origin,
        session_id: session,
        cli_database_identity: physical,
      });
      insert("managed_commands", {
        ...resolved,
        evidence: JSON.stringify({
          ...evidence,
          cliDatabaseIdentity: physical,
          ...(fault === "wrong key" && { agyCreateSessionId: "f".repeat(64) }),
        }),
        result: JSON.stringify({ ...receipt, sessionId: session, cliDatabaseIdentity: physical }),
      });
      const pending = published.find((row) => row.phase === "dispatched");
      expect(Boolean(pending)).toBe(shape === "coexist");
      if (pending) {
        pendingRequestId = String(pending.request_id);
        const prior = JSON.parse(String(pending.evidence));
        newPrivateNativeSession(String(prior.nativeId));
        insert("managed_commands", {
          ...pending,
          evidence:
            fault === "points to target"
              ? JSON.stringify({ ...prior, nativeId: native })
              : pending.evidence!,
        });
      }
    } finally {
      store.close();
      source.close();
      db.close();
    }
    const original = privateClaimRow(requestId);
    const pending = pendingRequestId && privateClaimRow(pendingRequestId);
    await rediscoverPrivateSession(native, session, "shallow");
    await openPrivateBackend(true, "shallow");
    const ready = await live(session);
    const followup = randomUUID();
    const sent = await host.http("/send", {
      sessionId: session,
      bootId: host.bootId,
      requestId: followup,
      expectedRevision: ready.body.revision,
      text: "Continue after upgrading a completed create",
    });
    if (fault === "intact") {
      expect(promptFrames().map(({ params }) => params)).toMatchObject([{ sessionId: native }]);
      expect(sent.status).toBe(200);
      await acp.finish(promptFrames()[0]!);
    } else {
      expect(promptFrames()).toHaveLength(0);
      expect(sent.status).toBe(409);
      expect(privateClaimRow(followup)).toBeUndefined();
    }
    expect(privateClaimRow(requestId)).toEqual(original);
    if (pendingRequestId) expect(privateClaimRow(pendingRequestId)).toEqual(pending);
  });

  function readPrivateClaimRow(db: DatabaseSync, requestId: string) {
    return db
      .prepare(`
        SELECT phase,ledger_row_state,preservation_state,settlement_state,result,evidence,submitted_intent_snapshot
        FROM managed_commands WHERE request_id=?
      `)
      .get(requestId);
  }

  function privateClaimRow(requestId: string) {
    const db = privateLedger();
    try {
      return readPrivateClaimRow(db, requestId);
    } finally {
      db.close();
    }
  }

  it.skipIf(process.platform === "win32").each([
    ["prepared", "prepared", "unknown-unproven", "withheld"],
    ["dispatched", "dispatched", "unknown-fenced", "withheld"],
    ["dispatched", "prepared", "not-applicable", "pending"],
  ] as const)(
    "preserves a private create with a %s claim already in %s/%s/%s",
    async (phase, ledgerState, preservation, settlement) => {
      await openPrivateBackend();
      const request = privateRequest();
      const native = randomUUID();
      let injected: ReturnType<typeof privateClaimRow>;
      const replaceState = () => {
        const before = privateClaimRow(request.requestId);
        expect(before).toMatchObject({
          phase,
          ledger_row_state: phase,
          preservation_state: "not-applicable",
          settlement_state: "pending",
          result: null,
        });
        const db = privateLedger(false);
        try {
          expect(
            db
              .prepare(`
            UPDATE managed_commands SET ledger_row_state=?,preservation_state=?,settlement_state=? WHERE request_id=?
          `)
              .run(ledgerState, preservation, settlement, request.requestId).changes,
          ).toBe(1);
        } finally {
          db.close();
        }
        injected = privateClaimRow(request.requestId);
      };
      let enteredDispatchWrite = false;
      const prepare = DatabaseSync.prototype.prepare;
      if (phase === "prepared")
        vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(
          function (this: DatabaseSync, sql) {
            const statement = prepare.call(this, sql);
            if (!sql.startsWith("UPDATE managed_commands SET phase='dispatched'")) return statement;
            const get = statement.get.bind(statement);
            vi.spyOn(statement, "get").mockImplementation((...parameters) => {
              const row = get(...parameters);
              if (typeof row?.evidence === "string") enteredDispatchWrite = true;
              return row;
            });
            return statement;
          },
        );
      acp.onCreate(() => {
        if (phase === "prepared") replaceState();
        return newPrivateNativeSession(native);
      });
      if (phase === "dispatched") acp.onPrompt(replaceState);
      const reply = await host.http("/managed/create", request);
      expect(injected).toMatchObject({
        phase,
        ledger_row_state: ledgerState,
        preservation_state: preservation,
        settlement_state: settlement,
        result: null,
      });
      if (phase === "prepared")
        expect(enteredDispatchWrite, "withheld claim must never be written as dispatched").toBe(
          false,
        );
      expect(promptFrames()).toHaveLength(phase === "prepared" ? 0 : 1);
      expect(reply).toMatchObject({ status: 502, body: { controlOutcome: "unknown" } });
      expect(privateClaimRow(request.requestId)).toEqual(injected);
      const db = privateLedger();
      try {
        for (const table of ["managed_session_origins", "managed_bindings"])
          expect(db.prepare(`SELECT count(*) AS count FROM ${table}`).get()).toEqual({ count: 0 });
      } finally {
        db.close();
      }
    },
  );

  it
    .skipIf(process.platform === "win32")
    .each(["$.cliDatabaseIdentity", "$.nativeId", "$.agyCreateSessionId", "$.agyPrivateCreate"])(
    "withholds the first private prompt if the dispatch transaction loses %s",
    async (field) => {
      await openPrivateBackend();
      const request = privateRequest();
      const native = randomUUID();
      let prepared: ReturnType<typeof privateClaimRow>;
      acp.onCreate(() => {
        const id = newPrivateNativeSession(native);
        prepared = privateClaimRow(request.requestId);
        expect(prepared).toMatchObject({ phase: "prepared", result: null });
        const db = privateLedger(false);
        try {
          db.exec(`
            CREATE TRIGGER disturb_private_dispatch AFTER UPDATE OF phase ON managed_commands
            WHEN NEW.phase='dispatched' AND NEW.request_id='${request.requestId}'
            BEGIN UPDATE managed_commands SET evidence=json_remove(evidence,'${field}')
              WHERE request_id=NEW.request_id; END;
          `);
        } finally {
          db.close();
        }
        return id;
      });
      const sent = await host.http("/managed/create", request);
      expect(prepared).toBeDefined();
      expect(promptFrames()).toHaveLength(0);
      expect(sent).toMatchObject({ status: 409, body: { controlOutcome: "not-dispatched" } });
      expect(privateClaimRow(request.requestId)).toMatchObject({
        phase: "resolved",
        ledger_row_state: "resolved",
        settlement_state: "rejected",
        evidence: prepared?.evidence,
        submitted_intent_snapshot: prepared?.submitted_intent_snapshot,
      });
      const db = privateLedger();
      try {
        for (const table of ["managed_session_origins", "managed_bindings"])
          expect(db.prepare(`SELECT count(*) AS count FROM ${table}`).get()).toEqual({ count: 0 });
      } finally {
        db.close();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "rejects a physical library replacement during the first-frame dispatch transaction",
    async () => {
      await openPrivateBackend();
      const request = privateRequest();
      const native = randomUUID();
      acp.onCreate(() => newPrivateNativeSession(native));
      const prepare = DatabaseSync.prototype.prepare;
      let replaced = false;
      vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(
        function (this: DatabaseSync, sql) {
          const statement = prepare.call(this, sql);
          if (!sql.startsWith("UPDATE managed_commands SET phase='dispatched'")) return statement;
          const get = statement.get.bind(statement);
          vi.spyOn(statement, "get").mockImplementation((...parameters) => {
            const row = get(...parameters);
            expect(row?.evidence).toEqual(expect.any(String));
            expect(this.isTransaction).toBe(true);
            const file = privateTrajectory(native);
            renameSync(file, file + ".old");
            new DatabaseSync(file).close();
            replaced = true;
            return row;
          });
          return statement;
        },
      );
      const answer = await host.http("/managed/create", request);
      expect(replaced).toBe(true);
      expect(promptFrames()).toHaveLength(0);
      expect(answer).toMatchObject({ status: 409, body: { controlOutcome: "not-dispatched" } });
      expect(privateClaimRow(request.requestId)).toMatchObject({
        phase: "resolved",
        ledger_row_state: "resolved",
        settlement_state: "rejected",
      });
    },
  );

  it.skipIf(process.platform === "win32").each([
    ["healthy", "none"],
    ["whole table", "preflight"],
    ["whole table", "dispatch"],
    ["origin column", "preflight"],
    ["origin column", "dispatch"],
    ["origin physical column", "preflight"],
    ["origin physical column", "dispatch"],
    ["origin table missing", "preflight"],
    ["origin table missing", "dispatch"],
    ["origin unique key missing", "preflight"],
    ["origin unique key missing", "dispatch"],
    ["harmless extension", "preflight"],
    ["slot_id requires a value", "preflight"],
    ["slot_id requires a value", "dispatch"],
    ["retired_at requires a value", "preflight"],
    ["retired_at requires a value", "dispatch"],
    ["extra unique key", "preflight"],
    ["extra unique key", "dispatch"],
    ["origin foreign key", "preflight"],
    ["origin foreign key", "dispatch"],
  ])("checks private binding storage %s at %s before the first prompt", async (fault, stage) => {
    await openPrivateBackend();
    if (fault === "extra unique key") await createPrivateSession();
    const request = privateRequest();
    const native = randomUUID();
    const before = promptFrames().length;
    const priorCreations = acp.frames.filter(({ method }) => method === "session/new").length;
    let injected = false;
    const bindingColumns = () => {
      const db = privateLedger();
      try {
        return db
          .prepare("PRAGMA table_info(managed_bindings)")
          .all()
          .map(({ name }) => name);
      } finally {
        db.close();
      }
    };
    let originalColumns: unknown[] = [];
    const damagesOrigin = fault.startsWith("origin ") && fault !== "origin column";
    const damageBindingSchema = () => {
      expect(bindingColumns()).toEqual(originalColumns);
      const db = privateLedger(false);
      try {
        if (fault === "slot_id requires a value" || fault === "retired_at requires a value") {
          const column = fault === "slot_id requires a value" ? "slot_id" : "retired_at";
          const schema = (type: string) =>
            db
              .prepare(
                "SELECT sql FROM sqlite_schema WHERE tbl_name='managed_bindings' AND type=? AND sql IS NOT NULL",
              )
              .all(type)
              .map(({ sql }) => String(sql));
          const [table] = schema("table");
          const indexes = schema("index");
          const fields = db.prepare("PRAGMA table_info(managed_bindings)").all();
          expect(db.prepare("SELECT count(*) AS count FROM managed_bindings").get()).toEqual({
            count: 0,
          });
          const updated = table!.replace(
            new RegExp("(" + column + " (?:TEXT|INTEGER)),"),
            "$1 NOT NULL,",
          );
          expect(updated).not.toBe(table);
          // Derive the single changed constraint from the production DDL. CI's
          // supported Node 22 SQLite does not implement ALTER COLUMN SET NOT NULL.
          db.exec("DROP TABLE managed_bindings");
          db.exec(updated);
          for (const index of indexes) db.exec(index);
          expect(schema("index")).toEqual(indexes);
          expect(db.prepare("PRAGMA table_info(managed_bindings)").all()).toEqual(
            fields.map((field) => (field.name === column ? { ...field, notnull: 1 } : field)),
          );
          injected = true;
          return;
        }
        if (fault === "origin foreign key") {
          const source = String(
            db.prepare("SELECT sql FROM sqlite_schema WHERE name='managed_session_origins'").get()
              ?.sql,
          );
          expect(db.prepare("SELECT count(*) AS count FROM managed_session_origins").get()).toEqual(
            { count: 0 },
          );
          db.exec("CREATE TABLE origin_devices(id TEXT PRIMARY KEY)");
          db.exec("DROP TABLE managed_session_origins");
          db.exec(
            source.replace(
              /\)$/,
              ", extension TEXT DEFAULT 'absent' REFERENCES origin_devices(id))",
            ),
          );
          expect(db.prepare("PRAGMA foreign_key_list(managed_session_origins)").all()).toHaveLength(
            1,
          );
          injected = true;
          return;
        }
        const ddl = {
          "whole table": "DROP TABLE managed_bindings",
          "origin column": "ALTER TABLE managed_bindings DROP COLUMN origin_request_id",
          "origin physical column":
            "ALTER TABLE managed_session_origins DROP COLUMN cli_database_identity",
          "origin table missing": "DROP TABLE managed_session_origins",
          "origin unique key missing": (
            db.prepare("SELECT sql FROM sqlite_schema WHERE name='managed_session_origins'").get()
              ?.sql as string
          )?.replace("create_request_id TEXT NOT NULL UNIQUE", "create_request_id TEXT NOT NULL"),
          "harmless extension": "ALTER TABLE managed_session_origins ADD COLUMN extension TEXT",
          "extra unique key":
            "CREATE UNIQUE INDEX managed_binding_extra_constraint ON managed_bindings((0))",
        }[fault];
        expect(ddl).toBeDefined();
        if (fault === "origin unique key missing") db.exec("DROP TABLE managed_session_origins");
        db.exec(ddl!);
        injected = true;
      } finally {
        db.close();
      }
    };
    const prepare = DatabaseSync.prototype.prepare;
    const originWriteCompilations: { transaction: boolean; frames: number }[] = [];
    vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(
      function (this: DatabaseSync, sql) {
        if (sql.startsWith("INSERT INTO managed_session_origins")) {
          originWriteCompilations.push({
            transaction: this.isTransaction,
            frames: promptFrames().length,
          });
        }
        return prepare.call(this, sql);
      },
    );
    let writerChecksAfterNew = 0;
    let startedNew = false;
    vi.mocked(AntigravityWriter.prototype.refusal).mockImplementation(async () => {
      if (startedNew && ++writerChecksAfterNew === 2 && stage === "dispatch") damageBindingSchema();
      return null;
    });
    acp.onCreate(() => {
      originalColumns = bindingColumns();
      expect(originalColumns).toContain("origin_request_id");
      if (stage === "preflight") damageBindingSchema();
      startedNew = true;
      return newPrivateNativeSession(native);
    });
    const result = await host.http("/managed/create", request);
    expect(acp.frames.filter(({ method }) => method === "session/new")).toHaveLength(
      priorCreations + 1,
    );
    const row = privateClaimRow(request.requestId);
    if (stage === "none" || fault === "harmless extension") {
      expect(injected).toBe(stage !== "none");
      expect(result).toMatchObject({ status: 200, body: { completed: true } });
      expect(promptFrames()).toHaveLength(1);
      expect(row).toMatchObject({ phase: "resolved", settlement_state: "completed" });
      const db = privateLedger();
      try {
        expect(
          db
            .prepare("SELECT origin_request_id FROM managed_bindings WHERE native_id=?")
            .get(native),
        ).toEqual({ origin_request_id: request.requestId });
        expect(
          db
            .prepare("SELECT create_request_id FROM managed_session_origins WHERE native_id=?")
            .get(native),
        ).toEqual({ create_request_id: request.requestId });
      } finally {
        db.close();
      }
    } else {
      expect(injected).toBe(true);
      if (fault === "origin physical column") {
        const failedStage = stage === "preflight" ? 0 : 1;
        expect(
          originWriteCompilations.at(failedStage),
          "origin INSERT prepared at the refusal boundary",
        ).toEqual({ transaction: true, frames: 0 });
      }
      expect(promptFrames()).toHaveLength(before);
      expect(result).toMatchObject({ status: 409, body: { controlOutcome: "not-dispatched" } });
      expect(writerChecksAfterNew).toBe(stage === "preflight" ? 1 : 2);
      expect(bindingColumns()).toEqual(
        fault === "whole table"
          ? []
          : damagesOrigin
            ? originalColumns
            : originalColumns.filter(
                (name) => fault !== "origin column" || name !== "origin_request_id",
              ),
      );
      expect(row).toMatchObject({
        phase: "resolved",
        ledger_row_state: "resolved",
        settlement_state: "rejected",
      });
      const db = privateLedger();
      try {
        if (fault !== "origin table missing")
          expect(db.prepare("SELECT count(*) AS count FROM managed_session_origins").get()).toEqual(
            { count: before },
          );
        else
          expect(
            db.prepare("SELECT 1 FROM sqlite_schema WHERE name='managed_session_origins'").get(),
          ).toBeUndefined();
      } finally {
        db.close();
      }
    }
  });

  it.skipIf(process.platform === "win32").each([
    ["none", "none"],
    ["create_request_id", "preflight"],
    ["create_request_id", "dispatch"],
    ["claim_id", "preflight"],
    ["claim_id", "dispatch"],
  ] as const)("checks the private origin reservation %s at %s", async (field, stage) => {
    await openPrivateBackend();
    const first = await createPrivateSession();
    const original = privateClaimRow(first.requestId);
    const request = privateRequest();
    const native = randomUUID();
    let storedOrigin: Record<string, unknown> | undefined;
    let writerChecks = 0;
    let enteredNew = false;
    const changeReservation = () => {
      if (field === "none") throw new Error("Unexpected reservation fault");
      const claim = privateClaimRow(request.requestId);
      expect(claim).toMatchObject({ phase: "prepared", settlement_state: "pending", result: null });
      const db = privateLedger(false);
      try {
        const before = db
          .prepare("SELECT * FROM managed_session_origins WHERE session_id=?")
          .get(first.session)!;
        const value =
          field === "claim_id" ? `antigravity-create:${request.requestId}` : request.requestId;
        expect(
          db
            .prepare(`UPDATE managed_session_origins SET ${field}=? WHERE session_id=?`)
            .run(value, first.session).changes,
        ).toBe(1);
        storedOrigin = db
          .prepare("SELECT * FROM managed_session_origins WHERE session_id=?")
          .get(first.session);
        expect(storedOrigin).toEqual({ ...before, [field]: value });
      } finally {
        db.close();
      }
    };
    vi.mocked(AntigravityWriter.prototype.refusal).mockImplementation(async () => {
      if (enteredNew && ++writerChecks === 2 && stage === "dispatch") changeReservation();
      return null;
    });
    acp.onCreate(() => {
      if (stage === "preflight") changeReservation();
      enteredNew = true;
      return newPrivateNativeSession(native);
    });
    const reply = await host.http("/managed/create", request);
    const healthy = stage === "none";
    expect(promptFrames().map(({ params }) => params)).toMatchObject(
      (healthy ? [first.native, native] : [first.native]).map((sessionId) => ({ sessionId })),
    );
    expect(reply).toMatchObject(
      healthy
        ? { status: 200, body: { completed: true } }
        : { status: 409, body: { controlOutcome: "not-dispatched" } },
    );
    if (healthy) await finishPrivateCreate(String(reply.body.sessionId), promptFrames()[1]!);
    else {
      expect(storedOrigin).toBeDefined();
      expect(writerChecks).toBe(stage === "preflight" ? 1 : 2);
    }
    const db = privateLedger();
    try {
      for (const table of ["managed_session_origins", "managed_bindings"]) {
        expect(
          db.prepare(`SELECT count(*) AS count FROM ${table} WHERE native_id=?`).get(native),
        ).toEqual({ count: healthy ? 1 : 0 });
      }
      if (!healthy) {
        expect(
          db.prepare("SELECT * FROM managed_session_origins WHERE session_id=?").get(first.session),
        ).toEqual(storedOrigin);
      }
    } finally {
      db.close();
    }
    expect(privateClaimRow(first.requestId)).toEqual(original);
    expect(privateClaimRow(request.requestId)).toMatchObject({
      phase: "resolved",
      settlement_state: healthy ? "completed" : "rejected",
    });
  });

  it.skipIf(process.platform === "win32")(
    "refuses private assignment and send when its successful origin says no prompt was written",
    async () => {
      await openPrivateBackend();
      const { session, requestId } = await createPrivateSession();
      const { lead } = privateLead();
      const before = privateClaimRow(requestId)!;
      const db = privateLedger(false);
      try {
        const next = JSON.stringify({
          ...JSON.parse(String(before.evidence)),
          agyFirstPromptWritten: false,
        });
        expect(
          db
            .prepare("UPDATE managed_commands SET evidence=? WHERE request_id=?")
            .run(next, requestId).changes,
        ).toBe(1);
        expect(privateClaimRow(requestId)).toEqual({ ...before, evidence: next });
      } finally {
        db.close();
      }
      const assignment = await lead("lead-assign-workers", { workers: [session] }).catch(
        (error: unknown) => error,
      );
      const ready = await live(session);
      const sent = await host.http("/send", {
        sessionId: session,
        bootId: host.bootId,
        requestId: randomUUID(),
        expectedRevision: ready.body.revision,
        text: "Continue with conflicting first prompt evidence",
      });
      expect(promptFrames()).toHaveLength(1);
      expect(sent.status).toBe(409);
      expect(assignment).toMatchObject({ data: { reason: "session-unavailable" } });
      const ledger = privateLedger();
      try {
        const row = ledger.prepare("SELECT record FROM orchestration_leads").get();
        expect(row ? JSON.parse(String(row.record)).lanes : []).toEqual([]);
      } finally {
        ledger.close();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "rechecks a private ledger identity in the first-frame dispatch transaction",
    async () => {
      await openPrivateBackend();
      const native = randomUUID();
      acp.onCreate(() => newPrivateNativeSession(native));
      const writer = vi.mocked(AntigravityWriter.prototype.refusal);
      let samplesAfterSessionNew = 0;
      let conflictingSession: string | undefined;
      writer.mockImplementation(async () => {
        if (
          acp.frames.some(({ method }) => method === "session/new") &&
          ++samplesAfterSessionNew === 2
        ) {
          const dataDir = join(root, "private", "backend");
          const store = new BackendStore(join(dataDir, "agentkib.db"));
          try {
            conflictingSession = store.sessions.id("antigravity", native);
            expect(
              registerManagedBinding(dataDir, {
                provider: "antigravity",
                sessionId: conflictingSession,
                nativeId: native,
                slotId: null,
                workspaceId: "workspace",
                workspaceRoot: workspace,
                verifiedCwd: workspace,
                hostId: managedBindingHostId(store.sessions.identitySalt()),
                storageScope: "provider-default",
                ownershipMode: "agentkib-managed",
              }).status,
            ).toBe("created");
          } finally {
            store.close();
          }
        }
        return null;
      });
      expect(await host.http("/managed/create", privateRequest())).toMatchObject({
        status: 409,
        body: { controlOutcome: "not-dispatched" },
      });
      expect(conflictingSession).toEqual(expect.any(String));
      expect(promptFrames()).toHaveLength(0);
    },
  );

  it("starts a ninth resumed session while the earlier turns are still running", async () => {
    const others = Array.from({ length: 8 }, (_, index) => ({
      ...nativeSessions[0]!,
      native_ref: `eba1a000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
    }));
    nativeSessions.push(...others);
    await Promise.all(
      others.map(({ native_ref }) =>
        writeFile(
          join(root, "home", ".gemini", "antigravity-cli", "conversations", native_ref + ".db"),
          "fixture trajectory identity",
        ),
      ),
    );
    const store = new BackendStore(join(root, "backend", "agentkib.db"));
    let sessionIds: string[];
    try {
      store.sessions.sync("workspace", "antigravity", nativeSessions);
      sessionIds = [
        sessionId,
        ...others.map((row) => store.sessions.id("antigravity", row.native_ref)),
      ];
    } finally {
      store.close();
    }
    for (const id of sessionIds) {
      const initial = await live(id);
      expect(
        await host.http("/send", {
          sessionId: id,
          bootId: host.bootId,
          requestId: randomUUID(),
          expectedRevision: initial.body.revision,
          text: "Hold this turn open.",
        }),
      ).toMatchObject({ status: 200, body: { accepted: true } });
    }
    expect(acp.frames.filter(({ method }) => method === "session/prompt")).toHaveLength(9);
    for (const id of sessionIds) {
      expect(await live(id)).toMatchObject({ status: 200, body: { status: "running" } });
    }
  });

  it("keeps control capabilities disabled for desktop and paired clients without opening ACP", async () => {
    const initial = await live();
    const queuedText = "Pending before ACP was disabled";
    expect(
      await backend.rpc(RUNTIME_METHODS.sessionRequest, {
        operation: "queue-add",
        sessionId,
        deviceId: host.deviceId,
        requestId: randomUUID(),
        runtimeBootId: initial.body.runtimeBootId,
        expectedRevision: initial.body.revision,
        experimentalEnabled: true,
        text: queuedText,
      }),
    ).toMatchObject({ result: { accepted: true } });
    await host.dispose();
    await backend.close();
    backend = await openBackend(true, false);
    const reason = "antigravity-acp-disabled";
    host = await startHost({
      root,
      workspace,
      rpc: backend.rpc,
      enableClaudeScheduler: true,
      disabledSessionProviders: { antigravity: reason },
    });
    const unavailable = { available: false, reason };
    for (const read of [host.desktop, host.http]) {
      expect(await read("/access")).toMatchObject({
        status: 200,
        body: { disabledSessionProviders: { antigravity: reason } },
      });
      expect(await read("/managed/options?agent=antigravity&workspaceId=workspace")).toMatchObject({
        status: 200,
        body: { ...unavailable, provider: { create: { mode: "with-first-message" } } },
      });
      expect(await read(`/live?sessionId=${sessionId}`)).toMatchObject({
        status: 200,
        body: { executionMode: "acp-managed", sendEnabled: false, stopEnabled: false, reason },
      });
      expect(await read(`/managed/settings?sessionId=${sessionId}`)).toMatchObject({
        status: 200,
        body: unavailable,
      });
      expect(await read(`/managed/capabilities?sessionId=${sessionId}`)).toMatchObject({
        status: 200,
        body: {
          features: {
            send: unavailable,
            stop: unavailable,
            approve: unavailable,
            answer: unavailable,
            settings: unavailable,
            fork: unavailable,
            "queue-add": unavailable,
            "queue-resume": unavailable,
            "queue-list": allowed,
          },
        },
      });
      expect(await read(`/managed/queue?sessionId=${sessionId}`)).toMatchObject({
        status: 200,
        body: {
          data: [{ text: queuedText, actions: { update: unavailable, delete: unavailable } }],
        },
      });
    }

    const create = await host.http("/managed/create", {
      agent: "antigravity",
      bootId: host.bootId,
      workspaceId: "workspace",
      requestId: randomUUID(),
      prompt: "Must not reach the CLI",
    });
    expect(create).toMatchObject({ status: 409, body: { controlOutcome: "not-dispatched" } });
    const disabledLive = await live();
    await expect(
      backend.rpc(RUNTIME_METHODS.sessionRequest, {
        operation: "send",
        sessionId,
        deviceId: host.deviceId,
        requestId: randomUUID(),
        runtimeBootId: disabledLive.body.runtimeBootId,
        expectedRevision: disabledLive.body.revision,
        experimentalEnabled: true,
        text: "Must not reach the CLI",
      }),
    ).rejects.toThrow(reason);
    await host.tickClaudeQueue();

    const leadId = "offline-claude-lead";
    vi.spyOn(ClaudeManagedReadOwner.prototype, "hasManagedSession").mockImplementation(
      (id) => id === leadId,
    );
    vi.spyOn(ClaudeManagedReadOwner.prototype, "managedWorkspace").mockImplementation((id) =>
      id === leadId ? "workspace" : null,
    );
    expect(
      await backend.rpc("claude.managed", {
        operation: "lead-assignment-options",
        sessionId: leadId,
        deviceId: "agentkib-local-owner",
        candidateIds: [sessionId, localSessionId],
      }),
    ).toMatchObject({
      capable: true,
      candidates: [sessionId, localSessionId].map((id) => ({
        sessionId: id,
        reason: "antigravity-acp-disabled",
      })),
    });
    expect(acp.spawn).not.toHaveBeenCalled();
  });

  it("confirms Web permission writes and keeps settings writable on desktop after reopening", async () => {
    const settingsPath = `/managed/settings?sessionId=${sessionId}`;
    let settings = await host.http(settingsPath);
    expect(settings).toMatchObject({
      status: 200,
      body: {
        current: { permissionMode: "default" },
        writable: { permissionMode: allowed },
      },
    });
    for (const permissionMode of ["plan", "default"]) {
      const requestId = randomUUID();
      const revision = settings.body.revision;
      const before = await live();
      const acknowledgement = {
        accepted: true,
        completed: true,
        appliesTo: "next-turn",
        sessionId,
        requestId,
        runtimeBootId: before.body.runtimeBootId,
      };
      const request = permissionMode === "plan" ? host.http : host.desktop;
      const response = await request("/managed/action", {
        operation: "settings",
        agent: "antigravity",
        sessionId,
        bootId: host.bootId,
        requestId,
        expectedRevision: revision,
        permissionMode,
      });
      const receipt = await request(`/requests/${requestId}`);
      expect({ response, receipt, lastFrame: acp.frames.at(-1) }).toMatchObject({
        response: { status: 200, body: acknowledgement },
        receipt: {
          status: 200,
          body: { status: "accepted", expectedRevision: revision, ack: acknowledgement },
        },
        lastFrame: {
          method: "session/set_config_option",
          params: { sessionId: nativeId, configId: "mode", value: permissionMode },
        },
      });
      settings = await host.http(settingsPath);
      expect(settings).toMatchObject({
        status: 200,
        body: {
          applicationStatus: "confirmed",
          current: { permissionMode },
          selected: { permissionMode },
          writable: { permissionMode: allowed },
        },
      });
      expect(Number(settings.body.revision)).toBeGreaterThan(Number(revision));
      expect(await live()).toMatchObject({
        status: 200,
        body: { status: "idle", revision: settings.body.revision, sendEnabled: true, reason: null },
      });
      if (permissionMode === "plan") {
        await host.dispose();
        await backend.close();
        acp = fakeAcp("auto");
        backend = await openBackend(true);
        host = await startHost({ root, workspace, rpc: backend.rpc, enableClaudeScheduler: true });
        settings = await host.http(settingsPath);
        expect(settings).toMatchObject({
          status: 200,
          body: {
            current: { permissionMode: "plan" },
            selected: { permissionMode: "plan" },
            writable: { permissionMode: allowed },
          },
        });
        expect(await host.desktop(settingsPath)).toMatchObject({
          status: 200,
          body: {
            current: { permissionMode: "plan" },
            writable: { permissionMode: allowed },
          },
        });
        expect(
          acp.frames
            .filter((frame) => frame.method === "session/set_config_option")
            .map(({ params }) => [params?.configId, params?.value]),
        ).toEqual([
          ["model", "flash"],
          ["mode", "plan"],
        ]);
      }
    }
  });

  it("assigns and dispatches from an old default binding after the ledger migrates", async () => {
    const dataDir = join(root, "backend");
    const store = new BackendStore(join(dataDir, "agentkib.db"));
    try {
      store.sessions.sync(
        "workspace",
        "antigravity",
        [{ ...nativeSessions[0]!, cwd: workspace }],
        false,
      );
      expect(
        registerManagedBinding(dataDir, {
          provider: "antigravity",
          sessionId,
          nativeId,
          slotId: null,
          workspaceId: "workspace",
          workspaceRoot: workspace,
          verifiedCwd: workspace,
          hostId: managedBindingHostId(store.sessions.identitySalt()),
          storageScope: "provider-default",
          ownershipMode: "agentkib-managed",
        }).status,
      ).toBe("created");
    } finally {
      store.close();
    }
    const old = new DatabaseSync(join(dataDir, "codex-managed", "executions.sqlite"));
    try {
      old.exec(`
        ALTER TABLE managed_bindings DROP COLUMN origin_request_id;
        DROP TABLE managed_session_origins;
        PRAGMA user_version=0;
      `);
    } finally {
      old.close();
    }
    const ledger = openManagedLedger(dataDir);
    expect(ledger).not.toBeNull();
    try {
      expect(ledger!.prepare("PRAGMA user_version").get()).toEqual({ user_version: 1 });
      expect(
        ledger!.prepare("SELECT count(*) AS count FROM managed_session_origins").get(),
      ).toEqual({ count: 0 });
      expect(
        ledger!
          .prepare(
            "SELECT 1 FROM pragma_table_info('managed_bindings') WHERE name='origin_request_id'",
          )
          .get(),
      ).toBeUndefined();
    } finally {
      ledger?.close();
    }
    privateLead();
    const lead = (operation: string, fields: Record<string, unknown>) =>
      backend.rpc("claude.managed", {
        operation,
        sessionId: "offline-claude-lead",
        deviceId: "agentkib-local-owner",
        ...fields,
      });
    const assign = vi.spyOn(OrchestrationService.prototype, "assignWorkers");
    expect(await lead("lead-assignment-options", { candidateIds: [sessionId] })).toMatchObject({
      candidates: [{ sessionId, reason: null }],
    });
    await lead("lead-assign-workers", { workers: [sessionId] });
    const service = assign.mock.contexts[0] as OrchestrationService;
    expect(service).toBeDefined();
    expect(acp.spawn).not.toHaveBeenCalled();
    const send = await service.call("offline-claude-lead", "worker_send", {
      worker: "worker-1",
      text: "Continue the upgraded worker",
    });
    expect(JSON.parse(send.text)).toMatchObject({ accepted: true });
    expect(promptFrames()).toHaveLength(1);
    const readBack = new DatabaseSync(join(dataDir, "codex-managed", "executions.sqlite"), {
      readOnly: true,
    });
    try {
      expect(
        readBack
          .prepare(
            "SELECT 1 FROM pragma_table_info('managed_bindings') WHERE name='origin_request_id'",
          )
          .get(),
      ).toBeUndefined();
    } finally {
      readBack.close();
    }
  });

  it.each(["phone", "desktop"])("runs the Worker queue after a %s edit", async (editor) => {
    const leadId = "offline-claude-lead";
    const deviceId = "agentkib-local-owner";
    const dataDir = join(root, "backend");
    const store = new BackendStore(join(dataDir, "agentkib.db"));
    try {
      store.sessions.sync(
        "workspace",
        "antigravity",
        [{ ...nativeSessions[0]!, cwd: workspace }],
        false,
      );
      expect(
        registerManagedBinding(dataDir, {
          provider: "antigravity",
          sessionId,
          nativeId,
          slotId: null,
          workspaceId: "workspace",
          workspaceRoot: workspace,
          verifiedCwd: workspace,
          hostId: managedBindingHostId(store.sessions.identitySalt()),
          storageScope: "provider-default",
          ownershipMode: "agentkib-managed",
        }).status,
      ).toBe("created");
    } finally {
      store.close();
    }
    const reports: string[] = [];
    vi.spyOn(ClaudeManagedReadOwner.prototype, "hasManagedSession").mockImplementation(
      (id) => id === leadId,
    );
    vi.spyOn(ClaudeManagedReadOwner.prototype, "managedWorkspace").mockImplementation((id) =>
      id === leadId ? "workspace" : null,
    );
    vi.spyOn(ClaudeManagedReadOwner.prototype, "queueReport").mockImplementation(
      (_id, _device, message) => {
        reports.push(message);
        return true;
      },
    );
    let service: OrchestrationService | undefined;
    const assign = OrchestrationService.prototype.assignWorkers;
    vi.spyOn(OrchestrationService.prototype, "assignWorkers").mockImplementation(
      function (this: OrchestrationService, input) {
        service = this;
        return assign.call(this, input);
      },
    );
    const lead = (operation: string, fields: Record<string, unknown> = {}) =>
      backend.rpc("claude.managed", { operation, sessionId: leadId, deviceId, ...fields });
    expect(
      await lead("lead-assignment-options", { candidateIds: [sessionId, localSessionId] }),
    ).toMatchObject({
      capable: true,
      candidates: [
        { sessionId, reason: null },
        { sessionId: localSessionId, reason: "antigravity-acp-disabled" },
      ],
    });
    await expect(
      lead("lead-assign-workers", { workers: [sessionId, localSessionId] }),
    ).rejects.toMatchObject({ data: { reason: "antigravity-acp-disabled" } });
    expect(service!.status(leadId)).toBeNull();
    if (editor === "desktop") {
      await host.localClaude({ operation: "lead-designate", sessionId: leadId });
      expect(host.calls).toContainEqual(
        expect.objectContaining({
          params: expect.objectContaining({ operation: "lead-designate", deviceId }),
        }),
      );
    }
    await lead("lead-assign-workers", { workers: [sessionId] });
    await lead("lead-update", { scope: { approvals: ["command"] } });
    expect(acp.spawn).not.toHaveBeenCalled();
    const call = async (name: string, input: Record<string, unknown> = {}) =>
      JSON.parse((await service!.call(leadId, name, { worker: "worker-1", ...input })).text);
    expect(await call("worker_list")).toMatchObject({
      workers: [{ worker: "worker-1", agent: "antigravity", session: sessionId }],
    });
    expect(acp.spawn).not.toHaveBeenCalled();
    const workerLive = await backend.rpc(RUNTIME_METHODS.sessionRequest, {
      operation: "live",
      sessionId,
      experimentalEnabled: true,
    });
    expect(workerLive).toHaveProperty("result.runtimeBootId", expect.any(String));
    expect(workerLive).not.toHaveProperty("result.runtimeBootId", service!.registry.bootId);
    expect(await call("worker_send", { text: "Read the handoff", title: "Handoff" })).toMatchObject(
      {
        accepted: true,
        operation: "send",
        requestId: expect.stringMatching(/.+/),
      },
    );
    const prompts = acp.frames.filter(({ method }) => method === "session/prompt");
    expect(prompts).toHaveLength(1);
    const [prompt] = prompts;
    expect(prompt?.params).toEqual({
      sessionId: nativeId,
      prompt: [{ type: "text", text: "Read the handoff" }],
    });
    const queuePath = `/managed/queue?${new URLSearchParams({ sessionId, agent: "antigravity" })}`;
    const queue = (operation: string, fields: Record<string, unknown> = {}) => {
      const request =
        editor === "desktop" && (operation === "queue-update" || operation === "queue-resume")
          ? host.desktop
          : host.http;
      return live().then(({ body }) =>
        request("/managed/action", {
          operation,
          agent: "antigravity",
          sessionId,
          bootId: host.bootId,
          expectedRevision: body.revision,
          requestId: randomUUID(),
          ...fields,
        }),
      );
    };
    expect(await call("worker_send", { text: "Queued by the project Agent" })).toMatchObject({
      accepted: true,
      operation: "queue-add",
    });
    const queued = await host.http(queuePath);
    expect(queued).toMatchObject({
      status: 200,
      body: {
        data: [{ id: expect.any(String), status: "pending", text: "Queued by the project Agent" }],
      },
    });
    const [{ id: queuedSubmissionId }] = queued.body.data as Array<{ id: string }>;
    expect(await queue("queue-pause")).toMatchObject({ status: 200 });
    expect(
      await queue("queue-update", { queuedSubmissionId, text: "Edited by the user" }),
    ).toMatchObject({ status: 200 });
    if (editor === "desktop")
      expect(host.calls).toContainEqual(
        expect.objectContaining({
          params: expect.objectContaining({
            operation: "queue-update",
            deviceId: "desktop-local",
          }),
        }),
      );
    expect(await host.http(queuePath)).toMatchObject({
      status: 200,
      body: { paused: true, data: [{ id: queuedSubmissionId, text: "Edited by the user" }] },
    });
    expect(await queue("queue-add", { text: "Added by the user" })).toMatchObject({
      status: 200,
    });
    await expect.poll(() => reports.at(-1)).toContain("the user sent it a message directly");
    const both = await host.http(queuePath);
    expect(both).toMatchObject({
      status: 200,
      body: {
        paused: true,
        data: [
          { id: queuedSubmissionId, text: "Edited by the user" },
          { id: expect.any(String), text: "Added by the user" },
        ],
      },
    });
    const userItem = (both.body.data as Array<{ id: string }>)[1]!;
    expect(await queue("queue-delete", { queuedSubmissionId: userItem.id })).toMatchObject({
      status: 200,
    });
    expect(await host.http(queuePath)).toMatchObject({
      status: 200,
      body: { paused: true, data: [{ id: queuedSubmissionId }] },
    });
    expect(acp.frames.filter((frame) => frame.method === "session/prompt")).toHaveLength(1);
    acp.notify({
      id: "worker-permission",
      method: "session/request_permission",
      params: {
        sessionId: nativeId,
        toolCall: {
          toolCallId: "show-brief",
          kind: "execute",
          rawInput: { command: "cat brief.md", cwd: workspace },
        },
        options: [
          { optionId: "always", name: "Always", kind: "allow_always" },
          { optionId: "once", name: "Once", kind: "allow_once" },
          { optionId: "reject", name: "Reject once", kind: "reject_once" },
        ],
      },
    });
    await expect.poll(() => reports.at(-1)).toContain("waiting for the user's approval");
    expect(
      await call("worker_approve", { approval: "worker-permission", decision: "accept" }),
    ).toMatchObject({ accepted: true });
    expect(acp.frames.find((frame) => frame.id === "worker-permission")?.result).toEqual({
      outcome: { outcome: "selected", optionId: "once" },
    });
    acp.notify({
      method: "session/update",
      params: {
        sessionId: nativeId,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "visible-reply",
          content: { type: "text", text: "Confirmed the handoff." },
        },
      },
    });
    acp.notify({ id: prompt.id, result: { stopReason: "end_turn" } });
    await expect.poll(() => reports.at(-1)).toContain("turn ended: completed");
    expect(reports.at(-1)).toContain("Confirmed the handoff.");
    expect(await call("worker_read")).toMatchObject({
      status: "idle",
      title: "Handoff",
      replies: [{ text: "Confirmed the handoff." }],
    });
    expect(acp.spawn).toHaveBeenCalledOnce();

    await host.tickClaudeQueue();
    expect(acp.frames.filter((frame) => frame.method === "session/prompt")).toHaveLength(1);
    const workChanged = vi.spyOn(ClaudeHostScheduler.prototype, "sessionWorkChanged");
    try {
      expect(await queue("queue-resume")).toMatchObject({
        status: 200,
        body: { accepted: true },
      });
      expect(workChanged).toHaveBeenCalledExactlyOnceWith(sessionId);
    } finally {
      workChanged.mockRestore();
    }
    await host.tickClaudeQueue();
    if (editor === "phone") {
      expect(acp.frames.filter((frame) => frame.method === "session/prompt")).toHaveLength(1);
      expect(await host.http(queuePath)).toMatchObject({
        status: 200,
        body: { paused: true, data: [{ id: queuedSubmissionId, text: "Edited by the user" }] },
      });
      // The setting changes the native permission, but the queue requires a fresh explicit resume.
      const settled = Promise.withResolvers<Record<string, unknown>>();
      const schedule = SerialSessionQueue.prototype.schedule;
      const observeDispatch = vi
        .spyOn(SerialSessionQueue.prototype, "schedule")
        .mockImplementation(async function (this: SerialSessionQueue, request) {
          const result = await schedule.call(this, request);
          if (
            request &&
            typeof request === "object" &&
            "operation" in request &&
            request.operation === "schedule-dispatch" &&
            "itemId" in request &&
            request.itemId === queuedSubmissionId
          )
            settled.resolve(result);
          return result;
        });
      try {
        expect(await queue("settings", { permissionMode: "plan" })).toMatchObject({
          status: 200,
          body: { accepted: true, completed: true },
        });
        await host.tickClaudeQueue();
        expect(acp.frames.filter(({ method }) => method === "session/prompt")).toHaveLength(1);
        expect(await host.http(queuePath)).toMatchObject({
          status: 200,
          body: { paused: true, data: [{ id: queuedSubmissionId, text: "Edited by the user" }] },
        });
        expect(await queue("queue-resume")).toMatchObject({
          status: 200,
          body: { accepted: true },
        });
        await host.tickClaudeQueue();
        expect(await settled.promise).toMatchObject({ accepted: true, scheduleNative: true });
      } finally {
        observeDispatch.mockRestore();
      }
      expect(
        acp.frames.filter(
          ({ method }) => method === "session/prompt" || method === "session/set_config_option",
        ),
      ).toMatchObject([
        { method: "session/prompt" },
        {
          method: "session/set_config_option",
          params: { sessionId: nativeId, configId: "mode", value: "plan" },
        },
        { method: "session/prompt" },
      ]);
    }
    expect(acp.frames.filter((frame) => frame.method === "session/prompt")).toHaveLength(2);
    if (editor === "desktop") {
      expect(acp.frames.some((frame) => frame.method === "session/set_config_option")).toBe(false);
      expect(host.calls).toContainEqual(
        expect.objectContaining({
          params: expect.objectContaining({
            operation: "schedule-dispatch",
            deviceId,
            restrictNativePolicy: false,
          }),
        }),
      );
    }
    const next = acp.frames.filter((frame) => frame.method === "session/prompt").at(-1)!;
    expect(next.params).toEqual({
      sessionId: nativeId,
      prompt: [{ type: "text", text: "Edited by the user" }],
    });
    expect(await host.http(queuePath)).toMatchObject({
      status: 200,
      body: { paused: false, data: [] },
    });
    const pending = "Keep this task queued when the Project Agent stops the turn";
    expect(await call("worker_send", { text: pending })).toMatchObject({
      accepted: true,
      operation: "queue-add",
    });
    expect(await call("worker_stop")).toMatchObject({ accepted: true });
    expect(acp.frames.at(-1)).toMatchObject({
      method: "session/cancel",
      params: { sessionId: nativeId },
    });
    expect(
      await backend.rpc(RUNTIME_METHODS.sessionRequest, { operation: "queue-list", sessionId }),
    ).toMatchObject({
      result: { paused: false, reason: null, data: [{ text: pending, status: "pending" }] },
    });
    acp.notify({ id: next.id, result: { stopReason: "cancelled" } });
    await expect.poll(() => reports.at(-1)).toContain("turn ended: cancelled");
    expect(reports).toHaveLength(4);
  });

  async function accepted(
    operation: "send" | "approve" | "stop",
    state: Record<string, unknown>,
    fields: Record<string, unknown>,
  ) {
    const requestId = randomUUID();
    const response = await host.http(`/${operation}`, {
      requestId,
      sessionId,
      bootId: host.bootId,
      expectedRevision: state.revision,
      ...fields,
    });
    const acknowledgement = {
      accepted: true,
      completed: false,
      sessionId,
      requestId,
      runtimeBootId: state.runtimeBootId,
    };
    const observedAcknowledgement =
      operation === "send"
        ? { ...acknowledgement, accepted: false, controlOutcome: "unknown" }
        : acknowledgement;
    expect(response).toEqual({ status: 200, body: acknowledgement });
    expect(host.calls).toContainEqual({
      method: "session.request",
      params: {
        operation,
        sessionId,
        requestId,
        deviceId: host.deviceId,
        expectedRevision: state.revision,
        experimentalEnabled: true,
        runtimeBootId: state.runtimeBootId,
        ...fields,
      },
    });
    expect(await host.http(`/requests/${requestId}`)).toMatchObject({
      status: 200,
      body: {
        found: true,
        requestId,
        sessionId,
        workspaceId: "workspace",
        operation,
        executionMode: "antigravity-acp-managed",
        runtimeBootId: state.runtimeBootId,
        expectedRevision: state.revision,
        turnId: fields.turnId ?? null,
        status: operation === "send" ? "unknown" : "accepted",
        ack: observedAcknowledgement,
        completionObserved: false,
      },
    });
    expect(host.calls).toContainEqual({
      method: "control.receipt",
      params: { requestId, deviceId: host.deviceId },
    });
  }

  it("negotiates composer capabilities without attaching a session", async () => {
    const capabilities = await host.http(`/managed/capabilities?sessionId=${sessionId}`);
    const runtimeBootId = capabilities.body.runtimeBootId;
    expect(typeof runtimeBootId).toBe("string");
    expect(capabilities).toMatchObject({
      status: 200,
      body: {
        sessionId,
        executionMode: "acp-managed",
        status: "idle",
        reason: null,
        features: {
          send: allowed,
          stop: { available: false, reason: "session-not-running" },
          approve: { available: false, reason: "no-supported-approval" },
          answer: { available: false, reason: "unsupported-operation" },
          inspect: allowed,
          attachments: {
            available: false,
            attachmentKinds: { image: false, files: false },
          },
          "queue-list": allowed,
          "queue-add": allowed,
          "queue-update": allowed,
          "queue-delete": allowed,
          "queue-pause": allowed,
        },
      },
    });
    const state = await live();
    const revision = state.body.revision;
    expect(Number.isSafeInteger(revision)).toBe(true);
    expect(await host.http(`/managed/inspect?sessionId=${sessionId}`)).toEqual({
      status: 200,
      body: {
        sessionId,
        executionMode: "acp-managed",
        runtimeBootId,
        status: "idle",
        revision,
        turnId: null,
        approvals: [],
        reason: null,
      },
    });
    expect(state).toMatchObject({
      status: 200,
      body: {
        sessionId,
        runtimeBootId,
        executionMode: "acp-managed",
        status: "idle",
        revision,
        turnId: null,
        sendEnabled: true,
        stopEnabled: false,
        approvals: [],
        reason: null,
      },
    });
    for (const operation of ["capabilities", "inspect", "live"]) {
      expect(host.calls).toContainEqual({
        method: "session.request",
        params: { operation, sessionId, experimentalEnabled: true },
      });
    }
    expect(acp.spawn).toHaveBeenCalledTimes(1);
    expect(acp.frames.map(({ method }) => method)).toEqual(["initialize"]);
  });

  it("negotiates idle ACP attachments and sends staged image and resource blocks", async () => {
    acp.setPromptCapabilities({ image: true, embeddedContext: true });
    const request = (operation: string, fields: Record<string, unknown> = {}) =>
      backend.rpc(RUNTIME_METHODS.sessionRequest, {
        operation,
        sessionId,
        deviceId: host.deviceId,
        experimentalEnabled: true,
        ...fields,
      });
    const initial = (await request("live")) as SessionProviderResponse<"live">;
    expect(acp.frames).toEqual([]);
    const caps = (await Promise.all([
      request("capabilities"),
      request("capabilities"),
    ])) as SessionProviderResponse<"capabilities">[];
    for (const result of caps) {
      expect(result.result.provider).not.toHaveProperty("projectAgentPlatforms");
      expect(result).toMatchObject({
        result: {
          provider: { projectAgent: { lead: true, worker: true } },
          features: {
            attachments: {
              available: true,
              attachmentKinds: { image: true, files: true },
            },
          },
        },
      });
    }
    expect(acp.frames.map(({ method }) => method)).toEqual(["initialize"]);

    const staged = join(root, "backend", "attachments");
    await mkdir(staged, { recursive: true });
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1sAAAAASUVORK5CYII=",
      "base64",
    );
    const note = Buffer.from("Antigravity context");
    const put = async (name: string, mime: string, bytes: Buffer) => {
      const id = randomUUID();
      await writeFile(join(staged, id), bytes);
      return {
        type: "acpAttachment",
        id,
        name,
        mime,
        size: bytes.length,
        version: createHash("sha256").update(bytes).digest("hex"),
      };
    };
    const [image, file] = await Promise.all([
      put("capture.png", "image/png", png),
      put("notes.txt", "text/plain", note),
    ]);
    const result = await request("send", {
      requestId: randomUUID(),
      runtimeBootId: initial.result.runtimeBootId,
      expectedRevision: initial.result.revision,
      text: "Check the attachments",
      input: [{ type: "text", text: "Check the attachments" }, image, file],
    });
    expect(result).toMatchObject({ result: { accepted: true } });
    const uri = pathToFileURL(join(staged, file.id)).href;
    expect(acp.frames.filter(({ method }) => method === "session/prompt")).toMatchObject([
      {
        params: {
          prompt: [
            { type: "text", text: "Check the attachments" },
            { type: "image", mimeType: "image/png", data: png.toString("base64") },
            {
              type: "resource",
              resource: { uri, mimeType: "text/plain", blob: note.toString("base64") },
            },
            { type: "text", text: expect.stringContaining("[notes.txt](") },
          ],
        },
      },
    ]);
  });

  it("sends a staged Web file from the configured host store outside the backend data directory", async () => {
    acp.setPromptCapabilities({ embeddedContext: true });
    const data = { note: "A file uploaded through the host" };
    const upload = await host.http(
      `/attachments?sessionId=${sessionId}&name=notes.txt&mime=text%2Fplain`,
      data,
    );
    expect(upload).toMatchObject({ status: 201, body: { id: expect.any(String) } });
    const before = await live();
    const response = await host.http("/send", {
      sessionId,
      bootId: host.bootId,
      requestId: randomUUID(),
      expectedRevision: before.body.revision,
      text: "",
      attachmentIds: [upload.body.id],
    });
    expect(response).toMatchObject({ status: 200, body: { accepted: true } });
    const uri = pathToFileURL(join(root, "host", "attachments", String(upload.body.id))).href;
    expect(acp.frames.find(({ method }) => method === "session/prompt")).toMatchObject({
      params: {
        prompt: [
          {
            type: "resource",
            resource: {
              uri,
              mimeType: "text/plain",
              blob: Buffer.from(JSON.stringify(data)).toString("base64"),
            },
          },
          { type: "text", text: expect.stringContaining("[notes.txt](") },
        ],
      },
    });
  });

  it("keeps the serial queue on the typed RPC without opening another ACP transport", async () => {
    const provider = vi.spyOn(AntigravitySessionProvider.prototype, "request");
    const interventions = vi.spyOn(OrchestrationService.prototype, "laneControlled");
    const scope = { sessionId, deviceId: host.deviceId, experimentalEnabled: true };
    const request = (operation: string, fields: Record<string, unknown> = {}) =>
      backend.rpc(RUNTIME_METHODS.sessionRequest, { operation, ...scope, ...fields });
    const initial = (await request("live")) as SessionProviderResponse<"live">;
    expect(initial).toMatchObject({
      operation: "live",
      result: { sessionId, status: "idle", execution: { owner: "agentkib" } },
    });
    const { runtimeBootId, revision } = initial.result;
    expect(Number.isSafeInteger(revision)).toBe(true);
    expect(await request("capabilities")).toMatchObject({
      operation: "capabilities",
      result: {
        sessionId,
        runtimeBootId,
        execution: { owner: "agentkib" },
        features: { send: allowed, "queue-list": allowed, "queue-add": allowed },
      },
    });
    expect(acp.frames.map(({ method }) => method)).toEqual(["initialize"]);

    expect(
      await request("send", {
        requestId: randomUUID(),
        runtimeBootId,
        expectedRevision: initial.result.revision,
        text: "Start the ACP turn",
      }),
    ).toMatchObject({ operation: "send", result: { accepted: true, sessionId } });
    const running = (await request("live")) as SessionProviderResponse<"live">;
    expect(running.result).toMatchObject({ sessionId, status: "running", sendEnabled: false });

    const requestId = randomUUID();
    const text = "Follow up after the ACP turn";
    expect(
      await request("queue-add", {
        requestId,
        runtimeBootId,
        expectedRevision: running.result.revision,
        text,
      }),
    ).toMatchObject({
      operation: "queue-add",
      result: { accepted: true, completed: false, requestId, sessionId },
    });
    expect(await request("queue-list")).toMatchObject({
      operation: "queue-list",
      result: { sessionId, paused: false, data: [{ status: "pending", text }] },
    });
    expect(provider.mock.calls.map(([value]) => value.operation)).toEqual([
      "live",
      "capabilities",
      "send",
      "live",
      "queue-add",
      "queue-list",
    ]);
    expect(interventions.mock.calls.filter(([id]) => id === sessionId)).toEqual([
      [sessionId, "send"],
      [sessionId, "queue-add"],
    ]);
    expect(acp.spawn).toHaveBeenCalledTimes(2);
    expect(acp.frames.map(({ method }) => method)).toEqual([
      "initialize",
      "initialize",
      "session/load",
      "session/prompt",
    ]);
  });

  it("pauses pending Antigravity work when the person stops the ACP turn", async () => {
    await accepted("send", (await live()).body, { text: "Start the ACP turn" });
    const running = (await live()).body;
    const pending = "Wait for the person to resume the queue";
    expect(
      await host.http("/managed/action", {
        operation: "queue-add",
        agent: "antigravity",
        sessionId,
        bootId: host.bootId,
        expectedRevision: running.revision,
        requestId: randomUUID(),
        text: pending,
      }),
    ).toMatchObject({ status: 200, body: { accepted: true } });

    const queue = () =>
      backend.rpc(RUNTIME_METHODS.sessionRequest, { operation: "queue-list", sessionId });
    const queued = { data: [{ text: pending, status: "pending" }] };
    expect(await queue()).toMatchObject({ result: { paused: false, ...queued } });
    const beforeStop = (await live()).body;
    await accepted("stop", beforeStop, { turnId: beforeStop.turnId });
    expect(acp.frames.filter(({ method }) => method === "session/cancel")).toEqual([
      { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: nativeId } },
    ]);
    expect(await queue()).toMatchObject({
      result: { paused: true, reason: "cancelled", ...queued },
    });
  });

  it("dispatches prompt, permission choice and cancellation to the attached ACP session", async () => {
    const initial = await live();
    expect(initial).toMatchObject({ status: 200, body: { status: "idle" } });
    expect(Number.isSafeInteger(initial.body.revision)).toBe(true);
    await accepted("send", initial.body, { text: "Continue the baseline session" });
    const sending = (await live()).body;
    const turnId = sending.turnId as string;
    expect(sending).toMatchObject({
      status: "running",
      revision: Number(initial.body.revision) + 2,
      sendEnabled: false,
      stopEnabled: true,
    });
    const verification = vi.mocked(prepareAntigravityControlLaunch);
    expect(verification.mock.calls.at(-1)?.[0]).toBe(join(root, "synthetic-acp"));
    const ticket = await verification.mock.results.at(-1)?.value;
    expect(ticket).toBeDefined();
    expect(acp.spawn).toHaveBeenCalledExactlyOnceWith(
      ticket,
      [],
      workspace,
      expect.objectContaining({ HOME: join(root, "home") }),
      {
        timeout: 15_000,
        version: "0.15.1",
        beforeLoginRetirement: expect.any(Function),
        afterExit: expect.any(Function),
        traceRequest: expect.any(Function),
        observeD4Write: expect.any(Function),
      },
    );
    expect(acp.frames.map(({ method, params }) => ({ method, params }))).toEqual([
      {
        method: "initialize",
        params: {
          protocolVersion: 1,
          clientCapabilities: { session: { compaction: {} } },
          clientInfo: { name: "agentkib", version: "0.15.1" },
        },
      },
      { method: "session/load", params: { sessionId: nativeId, cwd: workspace, mcpServers: [] } },
      {
        method: "session/prompt",
        params: {
          sessionId: nativeId,
          prompt: [{ type: "text", text: "Continue the baseline session" }],
        },
      },
    ]);
    const prompt = acp.frames[2]!;
    expect(turnId).toBe(String(prompt.id));
    acp.notify({
      id: "acp-approval",
      method: "session/request_permission",
      params: {
        sessionId: nativeId,
        toolCall: {
          toolCallId: "read-notes",
          kind: "read",
          rawInput: { path: join(workspace, "notes.txt") },
        },
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
      },
    });
    await expect
      .poll(async () => (await live()).body)
      .toMatchObject({
        status: "waiting-approval",
        approvals: [
          {
            requestId: "acp-approval",
            turnId,
            supported: true,
            availableDecisions: ["allow-once"],
          },
        ],
      });
    await accepted("approve", (await live()).body, {
      turnId,
      approvalId: "acp-approval",
      decision: "allow-once",
    });
    expect(acp.frames[3]).toEqual({
      jsonrpc: "2.0",
      id: "acp-approval",
      result: { outcome: { outcome: "selected", optionId: "allow-once" } },
    });
    const running = (await live()).body;
    expect(running).toMatchObject({ status: "running", turnId, approvals: [] });
    await accepted("stop", running, { turnId });
    expect(acp.frames[4]).toEqual({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: nativeId },
    });
    expect((await live()).body).toMatchObject({ status: "running", turnId, cancelling: true });
    acp.notify({ id: prompt.id, result: { stopReason: "cancelled" } });
    await expect
      .poll(async () => (await live()).body)
      .toMatchObject({
        status: "idle",
        turnId: null,
        completedTurnId: turnId,
        sendEnabled: true,
        stopEnabled: false,
        cancelling: false,
      });
  });

  it.each([{}])(
    "declines creation without a first message (%j) at HTTP admission",
    async (fields) => {
      const requestId = randomUUID();
      expect(
        await host.http("/managed/create", {
          agent: "antigravity",
          workspaceId: "workspace",
          bootId: host.bootId,
          requestId,
          ...fields,
        }),
      ).toMatchObject({
        status: 400,
        body: { error: "missing_prompt" },
      });
      expect(await host.http(`/requests/${requestId}`)).toEqual({
        status: 200,
        body: { found: false, requestId },
      });
      expect(acp.frames).toEqual([]);
    },
  );

  it.each([
    [
      "/managed/action",
      { agent: "antigravity", operation: "steer", text: "Add to turn" },
      "capability_unavailable",
    ],
    [
      "/managed/action",
      { agent: "antigravity", operation: "queue-steer", queuedSubmissionId: "not-native" },
      "capability_unavailable",
    ],
    [
      "/answer",
      { turnId: "fixture-turn", questionId: "question", answers: { question: ["A"] } },
      "question_unavailable",
    ],
  ] as const)("rejects unsupported %s payload %j", async (path, fields, error) => {
    const requestId = randomUUID();
    const state = await live();
    expect(
      await host.http(path, {
        sessionId,
        requestId,
        bootId: host.bootId,
        expectedRevision: state.body.revision,
        ...fields,
      }),
    ).toMatchObject({ status: 409, body: { error, controlOutcome: "not-dispatched" } });
    expect(await host.http(`/requests/${requestId}`)).toEqual({
      status: 200,
      body: { found: false, requestId },
    });
    expect(acp.frames.filter(({ method }) => method !== "initialize")).toEqual([]);
  });

  it("keeps Antigravity desktop history read only and offers the CLI's creation options", async () => {
    expect(
      await host.http("/managed/options?agent=antigravity&workspaceId=workspace"),
    ).toMatchObject({
      status: 200,
      body: {
        available: true,
        models: [
          { id: "flash", efforts: ["low", "high"] },
          { id: "sonnet", efforts: ["low", "high"] },
        ],
        permissionModes: [
          { id: "default" },
          { id: "accept-edits" },
          { id: "auto" },
          { id: "plan" },
        ],
      },
    });
    // The options came from a session without a message, which the CLI never stores.
    expect(acp.frames.filter((frame) => frame.method === "session/prompt")).toEqual([]);
    acp.frames.length = 0;
    const state = await live(localSessionId);
    expect(state).toMatchObject({
      status: 200,
      body: {
        status: "unsupported",
        sendEnabled: false,
        stopEnabled: false,
        reason: "session-read-only",
      },
    });
    expect(
      await host.http("/send", {
        sessionId: localSessionId,
        bootId: host.bootId,
        requestId: randomUUID(),
        expectedRevision: state.body.revision,
        text: "Continue read-only history",
      }),
    ).toMatchObject({
      status: 409,
      body: { error: "control_unavailable", controlOutcome: "not-dispatched" },
    });
    expect(acp.frames).toEqual([]);
  });
});

// The fixture replaces startup with its in-process ACP peer.
vi.mock(
  import("../../../../packages/backend/src/agents/acp/native-launch"),
  async (importOriginal) => ({
    ...(await importOriginal()),
    prepareAntigravityControlLaunch: vi.fn(async () => ({})),
    prepareAntigravityLaunch: vi.fn(async () => ({})),
  }),
);

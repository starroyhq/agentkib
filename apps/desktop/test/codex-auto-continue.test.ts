import { restrictCodexQueueFeatures } from "../../../packages/backend/src/agents/codex/codex-capability-projection";
import {
  consumeReadDelivery,
  type ReadDeliveryTicket,
} from "@agentkib/backend/read-delivery-coordination";
import {
  READ_DELIVERY_PREPARE,
  READ_DELIVERY_READ,
  type ReadDeliveryReply,
} from "@agentkib/backend/read-delivery-ipc";
import { openReadDeliveryService } from "@agentkib/backend/read-delivery-service";
import { BackendStore } from "../../../packages/backend/src/store";
import { unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createRequire } from "node:module";
import {
  closeSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os, { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync, StatementSync } from "node:sqlite";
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
import { HostReadRefusal, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import {
  delegatedWorkerControlOptions,
  enterWorkerProvider,
} from "../../../packages/backend/src/orchestration/worker-effect";
import { captureCodexQueueCapabilities } from "../../../packages/backend/src/agents/codex/codex-cold-capabilities";
import { codexQueueLocation } from "../../../packages/backend/src/agents/codex/codex-queue-read-binding";
import { checkedCodexExecutionDirectory } from "../../../packages/backend/src/agents/codex/codex-execution-directory";
import { WebAccessService } from "../electron/main/web/service";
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
import { CodexDesktopFollower } from "../../../packages/backend/src/agents/codex/desktop-follower";
import { ClaudeHostStateStore } from "../../../packages/backend/src/agents/claude/claude-host-state";
import { AUTO_CONTINUE_TEXT } from "../../../packages/backend/src/usage-limit";
import * as codexFollowerLocks from "../../../packages/backend/src/agents/codex/codex-follower-operation-lock";
import { CodexNativeAttachment } from "../../../packages/backend/src/agents/codex/codex-native-attachment";
import * as codexEntryRefusal from "../../../packages/backend/src/orchestration/codex-worker-entry-refusal";
import { CodexSessionProvider } from "../../../packages/backend/src/agents/codex/session-provider";
import { CodexModelTurns } from "../../../packages/backend/src/agents/codex/codex-model-turn-observation";
import { CodexUsageLimits } from "../../../packages/backend/src/agents/codex/usage-limits";
import { withPersonStop } from "../../../packages/backend/src/sessions/person-stop";
import {
  acceptNativeControlReceipt,
  isPendingNativeReceipt,
  readControlReceipt,
} from "../../../packages/backend/src/control-receipt";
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
import { snapshotHistoryFromPage } from "../../../packages/backend/src/session-snapshot-history";
import { SessionStreamHub } from "../../../packages/backend/src/session-stream";
import { CodexSessions } from "../../../packages/backend/src/agents/codex/codex-sessions";
import { requestProviderAccount } from "../../../packages/backend/src/sessions/providers";
import * as accountTerminal from "../../../packages/backend/src/sessions/interactive-terminal";
import { Commands } from "../../../packages/backend/src/commands";
import { nativeBindings } from "../../../packages/backend/src/native-files";
import { WebReadRequests } from "../../../packages/backend/src/web-read";
import { TypeScriptBackend } from "../../../packages/backend/src/index";
import { McpHub } from "../../../packages/backend/src/mcp-hub";
import { RemoteAgent } from "../../../packages/backend/src/remote-agent";
import { OrchestrationService } from "../../../packages/backend/src/orchestration-service";
import {
  defaultLeadScope,
  LeadRegistry,
} from "../../../packages/backend/src/orchestration-registry";
import { createLeadCallerWait } from "../../../packages/backend/src/orchestration/caller-wait";
import { queueReadFactsChanged } from "../../../packages/backend/src/sessions/queue-read-world";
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
import { cleanups, fixture, forkId, nativeId } from "./fixtures/codex-auto-continue";
import { apiKeyAccount, chatgptAccount, listedCodexModel } from "./fixtures/codex-account-protocol";
import { seedLeadFixture } from "./fixtures/seed-lead-fixture";
import { seedSerialQueueFixture } from "./fixtures/seed-serial-queue-fixture";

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

async function reopenHostQueue(
  f: ReturnType<typeof fixture>,
  publish?: ConstructorParameters<typeof WebReadRequests>[5],
) {
  await f.web.closeAsync();
  const web = new WebReadRequests(
    f.store,
    f.readers,
    f.root,
    () => 0n,
    { HOME: f.root, CODEX_HOME: f.home, PATH: f.bin },
    publish,
  );
  cleanups.push(() => web.closeAsync());
  return web;
}

function holdWriterLock(f: ReturnType<typeof fixture>) {
  const directory = path.join(f.home, "thread-writer-locks");
  mkdirSync(directory, { recursive: true });
  const release = acquirePortableFileLease(path.join(directory, `${nativeId}.lock`));
  cleanups.push(release);
  return release;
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

async function confirmCodexModel(web: WebReadRequests, sessionId: string, model = "model-a") {
  const current = () => web.request({ operation: "live", sessionId, experimentalEnabled: true });
  const live = await current();
  const receipt = await web.managedControl({
    operation: "settings",
    sessionId,
    requestId: randomUUID(),
    deviceId: "fixture",
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    experimentalEnabled: true,
    model,
  });
  expect(receipt, JSON.stringify(receipt)).toMatchObject({ accepted: true });
  return current();
}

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
      accountReply.resolve(chatgptAccount("fixture-user"));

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
      accountReply.resolve(chatgptAccount("fixture-user"));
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

  async function connectClaudeLead(f: ReturnType<typeof fixture>) {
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
    return { leadId, post };
  }

  it("passes the Claude bridge disconnect through to the native write boundary", async () => {
    const f = fixture(true, undefined, {}, undefined, undefined, () => false);
    const { leadId, post } = await connectClaudeLead(f);
    await expectRefusalAfterDisconnect(f, leadId, (signal) =>
      post("/v1/lead-call", { name: "worker_send", input }, signal),
    );
  });

  it.each([
    "before attachment evidence",
    "before attachment commit",
    "after attachment commit",
    "before business commit",
    "after business commit",
    "valid",
    "after attachment write",
  ] as const)(
    "applies the original Worker permission at cold Codex attachment (%s)",
    async (window) => {
      const f = fixture(true, undefined, {}, undefined, undefined, () => false);
      const { post } = await connectClaudeLead(f);
      const start = vi.mocked(CodexAppServerSession.start).getMockImplementation()!;
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const expire = () => clock.mockReturnValue(now + 35_001);
      if (window === "before attachment evidence") {
        const mark = CodexNativeAttachment.prototype.dispatched;
        vi.spyOn(CodexNativeAttachment.prototype, "dispatched").mockImplementation(function (
          this: CodexNativeAttachment,
          ...args
        ) {
          expire();
          return mark.apply(this, args);
        });
      }
      const frames: Array<{ method: string; params: Record<string, unknown> }> = [];
      vi.mocked(CodexAppServerSession.start).mockImplementation(async (...args) => {
        const emulator = await start(...args);
        const emulate = emulator.request.bind(emulator);
        const child = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(),
          stdin: new PassThrough(),
          exitCode: null,
          signalCode: null,
        });
        const pipe = Reflect.construct(CodexAppServerSession, [child]) as CodexAppServerSession;
        cleanups.push(() => {
          child.emit("close", 0);
          child.stdin.destroy();
          child.stdout.destroy();
        });
        child.stdin.on("data", (chunk: Buffer) => {
          const { id, method, params } = JSON.parse(chunk.toString()) as {
            id: number;
            method: string;
            params: Record<string, unknown>;
          };
          frames.push({ method, params });
          if (method === "thread/resume" && window === "after attachment write") {
            expire();
            child.emit("close", 1);
            return;
          }
          void emulate(method, params).then(
            (result) => child.stdout.write(JSON.stringify({ id, result }) + "\n"),
            (error: Error) =>
              child.stdout.write(
                JSON.stringify({ id, error: { code: -32603, message: error.message } }) + "\n",
              ),
          );
        });
        vi.spyOn(emulator, "request").mockImplementation((...call) =>
          call[0] === "thread/resume" || call[0] === "turn/start"
            ? pipe.request(...call)
            : emulate(...call),
        );
        return emulator;
      });

      const owners = new WeakMap<StatementSync, DatabaseSync>();
      type Step = "attachment" | "business";
      type Write = { requestId: string; step: Step };
      const staged = new WeakMap<DatabaseSync, Write>();
      const attempts: Write[] = [];
      const commits: Write[] = [];
      const prepare = DatabaseSync.prototype.prepare;
      vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(
        function (this: DatabaseSync, sql) {
          const statement = prepare.call(this, sql);
          if (sql.startsWith("UPDATE managed_commands SET evidence=")) owners.set(statement, this);
          return statement;
        },
      );
      const run = StatementSync.prototype.run;
      vi.spyOn(StatementSync.prototype, "run").mockImplementation(function (
        this: StatementSync,
        ...args: Parameters<StatementSync["run"]>
      ) {
        const result = Reflect.apply(run, this, args) as ReturnType<StatementSync["run"]>;
        const database = owners.get(this);
        const [evidence, , requestId, phase] = args;
        if (
          database &&
          typeof evidence === "string" &&
          typeof requestId === "string" &&
          Number(result.changes) === 1
        ) {
          const step =
            evidence.includes('"attachmentOnly":true') && phase === "prepared"
              ? "attachment"
              : phase === "dispatched" && attempts.some((prior) => prior.requestId === requestId)
                ? "business"
                : undefined;
          if (step) {
            const write = { requestId, step };
            attempts.push(write);
            staged.set(database, write);
            if (window === `before ${step} commit`) expire();
          }
        }
        return result;
      });
      const exec = DatabaseSync.prototype.exec;
      vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(
        function (this: DatabaseSync, sql) {
          exec.call(this, sql);
          const write = staged.get(this);
          if (sql !== "COMMIT" || !write) return;
          staged.delete(this);
          commits.push(write);
          if (window === `after ${write.step} commit`) expire();
        },
      );

      const reply = await post("/v1/lead-call", { name: "worker_send", input });
      expect(reply.status).toBe(200);
      const result = JSON.parse(reply.body.text);
      const accepted = window === "valid";
      const unknown = window === "after attachment write";
      const hasBusinessStep = accepted || window.includes("business");
      const expected = accepted ? "accepted" : unknown ? "unknown" : "not-dispatched";
      const attachment = { requestId: result.requestId, step: "attachment" };
      const business = { requestId: result.requestId, step: "business" };
      const beforeEvidence = window === "before attachment evidence";
      expect(attempts).toEqual(
        beforeEvidence ? [] : hasBusinessStep ? [attachment, business] : [attachment],
      );
      expect(commits).toEqual(
        beforeEvidence || window === "before attachment commit"
          ? []
          : hasBusinessStep && window !== "before business commit"
            ? [attachment, business]
            : [attachment],
      );
      expect(frames.map(({ method }) => method)).toEqual(
        accepted
          ? ["thread/resume", "turn/start"]
          : unknown || hasBusinessStep
            ? ["thread/resume"]
            : [],
      );
      if (accepted)
        expect(frames[1]?.params).toMatchObject({
          threadId: nativeId,
          clientUserMessageId: result.requestId,
        });
      expect(result).toMatchObject({
        accepted,
        ...(accepted
          ? {}
          : { reason: unknown ? "control-outcome-unconfirmed" : "lead-unavailable" }),
        controlOutcome: expected,
      });
      expect(readControlReceipt(f.root, { requestId: result.requestId, deviceId })).toMatchObject({
        sessionId: f.summary.id,
        status: expected,
      });
    },
  );
});

describe("cold Codex Worker dispatch account preflight", () => {
  async function leadWithColdWorker(review = false, beforeProviderRoute?: () => Promise<void>) {
    const f = fixture(false, undefined, {}, undefined, undefined, () => false);
    const provider = f.web.codexSessionProvider() as CodexSessionProvider;
    const leadId = "fixture-lead";
    const deviceId = "fixture";
    const authorId = "fixture-review-author";
    const service = new OrchestrationService(
      f.root,
      "fixture-boot",
      {
        control: (value, intent, _interaction, source) =>
          f.web.managedControl(
            value,
            false,
            intent ? undefined : delegatedWorkerControlOptions(source),
          ),
        cancelDeferredCodexSend: async (...args) => provider.cancelDeferredCodexSend(...args),
        deferCodexSend: async (...args) => {
          await beforeProviderRoute?.();
          return enterWorkerProvider(args[3]?.beforeWorkerDispatch, () =>
            provider.deferCodexSend(...args),
          );
        },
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
        return chatgptAccount("fixture-user");
      });

      const reply = JSON.parse((await client.callTool(sendTask)).content[0].text);
      const outcome = accepted ? "accepted" : "not-dispatched";
      expect(reply).toMatchObject({
        accepted,
        controlOutcome: outcome,
        ...(!accepted && { reason: "account_unavailable" }),
      });
      expect(f.methods.filter((method) => method === "account/read")).toHaveLength(
        accepted ? 4 : 1,
      );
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
      if (!reason) f.intercept((method) => (method === "account/read" ? account : undefined));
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
      expect(reads).toHaveLength(reason ? 1 : 2);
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
        retry.resolve(chatgptAccount("fixture-user"));
        await writeEntered.promise;
        expect(countStarts()).toBe(1);
        controller.abort(new Error("caller cancelled after native write"));
      }
      expect(await outcome).toMatch(/Request timed out|caller cancelled after native write/);
      await notification.promise;
      retry.resolve(chatgptAccount("fixture-user"));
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
    const before = service.registry.observeLead(leadId)!;
    const registration = vi.spyOn(service.registry, "rememberWorkerTask");
    const providerEntry = vi.spyOn(provider, "deferCodexSend");
    const refusedEntry = vi.spyOn(codexEntryRefusal, "recordCodexWorkerEntryRefusal");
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
    const receipt = () => readControlReceipt(f.root, { requestId: result.requestId, deviceId });
    const original = receipt();
    expect(original).toMatchObject({
      status: "not-dispatched",
      ack: {
        reason: "lead-unavailable",
        requestId: result.requestId,
        sessionId: f.summary.id,
      },
    });
    expect(refusedEntry).toHaveBeenCalledTimes(1);
    const [dataDir, request, workspaceId, reason] = refusedEntry.mock.calls[0]!;
    expect(workspaceId).toBe(f.summary.workspace_id);
    expect(
      codexEntryRefusal.recordCodexWorkerEntryRefusal(dataDir, request, workspaceId, reason),
    ).toEqual(original?.ack);
    expect(() =>
      codexEntryRefusal.recordCodexWorkerEntryRefusal(
        dataDir,
        { ...request, text: "Conflicting input" },
        workspaceId,
        reason,
      ),
    ).toThrow("request-id-reused-with-different-input");
    expect(receipt()).toEqual(original);
    expect(resolved.filter((id) => id === result.requestId)).toHaveLength(1);
    expect(registration).not.toHaveBeenCalled();
    expect(providerEntry).not.toHaveBeenCalled();
    expect(service.registry.observeLead(leadId)?.revision).toBe(before.revision + 1);
    expect(await provider.ownerWaitScheduleList()).toEqual([]);
    expect(service.registry.pendingWorkerTaskRequestIds(leadId, lane.id)).toEqual([]);
    expect(service.status(leadId)?.records.at(-1)).toMatchObject({ outcome: "refused" });
    release();
    expect(f.methods).not.toContain("turn/start");
  });

  it.each(["root commit", "provider route"] as const)(
    "keeps a cancelled Worker send bound to its original receipt at the %s",
    async (window) => {
      let cancelled = false;
      const wait = createLeadCallerWait(() => cancelled);
      const { f, service, leadId, deviceId, lane } = await leadWithColdWorker(false, async () => {
        if (window === "provider route") cancelled = true;
      });
      const provider = f.web.codexSessionProvider() as CodexSessionProvider;
      const providerEntry = vi.spyOn(provider, "deferCodexSend");
      const resolved: string[] = [];
      cleanups.push(observeManagedCommandResolutions(f.root, (id) => resolved.push(id)));
      const before = service.registry.observeLead(leadId)!;
      const afterRegistration: string[][] = [];
      const remember = service.registry.rememberWorkerTask.bind(service.registry);
      vi.spyOn(service.registry, "rememberWorkerTask").mockImplementation((...args) => {
        try {
          return remember(...args);
        } finally {
          afterRegistration.push(service.registry.pendingWorkerTaskRequestIds(leadId, lane.id));
        }
      });
      const run = StatementSync.prototype.run;
      let staged = 0;
      vi.spyOn(StatementSync.prototype, "run").mockImplementation(function (
        this: StatementSync,
        ...args: Parameters<StatementSync["run"]>
      ) {
        const result = Reflect.apply(run, this, args) as ReturnType<StatementSync["run"]>;
        if (this.sourceSQL.startsWith("INSERT OR IGNORE INTO orchestration_worker_tasks")) {
          staged += Number(result.changes);
          if (window === "root commit") cancelled = true;
        }
        return result;
      });

      const result = JSON.parse(
        (await service.call(leadId, sendTask.name, sendTask.arguments, { callerWait: wait })).text,
      );
      expect(result).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "lead-unavailable",
      });
      expect(staged).toBe(1);
      expect(afterRegistration).toEqual(window === "root commit" ? [[]] : [[result.requestId]]);
      expect(providerEntry).not.toHaveBeenCalled();
      expect(f.methods).not.toContain("turn/start");
      expect(service.registry.pendingWorkerTaskRequestIds(leadId, lane.id)).toEqual([]);
      if (window === "root commit")
        expect(service.registry.observeLead(leadId)?.revision).toBe(before.revision + 1);
      expect(readControlReceipt(f.root, { requestId: result.requestId, deviceId })).toMatchObject({
        status: "not-dispatched",
        ack: { reason: "lead-unavailable", requestId: result.requestId },
      });
      expect(resolved.filter((id) => id === result.requestId)).toHaveLength(1);
    },
  );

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
    const catalogOwner = openReadDeliveryService(f.root);
    cleanups.push(() => catalogOwner.close());
    new BackendStore(path.join(f.root, "agentkib.db"), {
      initializeSessionAffiliation: true,
    }).close();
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

  const stopWorker = { worker: "worker-1" };

  it.each([
    "before change",
    "root commit",
    "valid",
    "panel",
    "before dismiss",
    "valid dismiss",
  ] as const)(
    "uses this Worker stop's permission at Codex owner-wait cancellation (%s)",
    async (window) => {
      const { f, service, leadId, deviceId } = await leadWithColdWorker();
      const provider = f.web.codexSessionProvider() as CodexSessionProvider;
      vi.spyOn(CodexFollowerConnection, "supported").mockReturnValue(false);
      const locks = path.join(f.home, "thread-writer-locks");
      mkdirSync(locks, { recursive: true });
      cleanups.push(acquirePortableFileLease(path.join(locks, `${nativeId}.lock`)));
      const { client } = await connectLead(service, leadId);
      const waiting = JSON.parse((await client.callTool(sendTask)).content[0].text);
      expect(waiting).toMatchObject({ accepted: true, status: "waiting-for-owner" });
      const dismiss = window === "before dismiss" || window === "valid dismiss";
      if (dismiss) {
        const db = openManagedLedger(f.root)!;
        try {
          expect(
            db
              .prepare("UPDATE codex_owner_wait SET delivering=1,boot_id=? WHERE request_id=?")
              .run("old-runtime", waiting.requestId).changes,
          ).toBe(1);
        } finally {
          db.close();
        }
      }
      if (window === "panel") service.pause(leadId);

      let cancelled = false;
      const cancel = provider.cancelDeferredCodexSend.bind(provider);
      vi.spyOn(provider, "cancelDeferredCodexSend").mockImplementation((...args) => {
        if (window === "before change" || window === "before dismiss") cancelled = true;
        return cancel(...args);
      });
      const run = StatementSync.prototype.run;
      let staged = 0;
      vi.spyOn(StatementSync.prototype, "run").mockImplementation(function (
        this: StatementSync,
        ...args: Parameters<StatementSync["run"]>
      ) {
        const result = Reflect.apply(run, this, args) as ReturnType<StatementSync["run"]>;
        if (this.sourceSQL.startsWith("DELETE FROM codex_owner_wait")) {
          staged += Number(result.changes);
          if (window === "root commit") cancelled = true;
        }
        return result;
      });

      const result =
        window === "panel"
          ? await service.stopWorker(leadId, f.summary.id, deviceId)
          : JSON.parse(
              (
                await service.call(leadId, "worker_stop", stopWorker, {
                  callerWait: createLeadCallerWait(() => cancelled),
                })
              ).text,
            );
      const firstChange = window === "before change" || window === "before dismiss";
      const refused = firstChange || window === "root commit";
      expect(result).toMatchObject(
        refused
          ? { accepted: false, reason: "lead-unavailable", controlOutcome: "not-dispatched" }
          : dismiss
            ? {
                accepted: true,
                dismissed: true,
                controlOutcome: "unknown",
                requestId: waiting.requestId,
              }
            : { accepted: true, cancelled: true, requestId: waiting.requestId },
      );
      expect(staged).toBe(firstChange ? 0 : 1);
      const queued = withManagedLedgerReader(f.root, (db) =>
        db.prepare("SELECT request_id FROM codex_owner_wait WHERE session_id=?").get(f.summary.id),
      );
      expect(queued ?? undefined).toEqual(refused ? { request_id: waiting.requestId } : undefined);
      expect(f.methods).not.toContain("turn/interrupt");
      expect(readControlReceipt(f.root, { requestId: waiting.requestId, deviceId })).toMatchObject({
        ...(dismiss && !refused
          ? { status: "unknown", ack: { controlOutcome: "unknown" } }
          : { status: "accepted", ack: { status: refused ? "waiting-for-owner" : "cancelled" } }),
      });
    },
  );

  it.each([
    "before stdin",
    "after stdin",
    "valid",
    "panel",
    "missing handoff source",
    "unrelated handoff source",
  ] as const)(
    "uses this Worker stop's permission at the Codex App Server interrupt (%s)",
    async (window) => {
      const { f, service, leadId, deviceId } = await leadWithColdWorker();
      expect(await f.send()).toMatchObject({ accepted: true });
      const active = await f.live();
      expect(active).toMatchObject({ stopEnabled: true, turnId: expect.any(String) });
      if (window === "panel") service.pause(leadId);
      let cancelled = false;
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stdin: new PassThrough(),
        exitCode: null,
        signalCode: null,
      });
      const AppServer = CodexAppServerSession as unknown as new (
        child: ChildProcess,
      ) => CodexAppServerSession;
      const real = new AppServer(child as unknown as ChildProcess);
      cleanups.push(() => {
        child.emit("close", 0);
        child.stdin.destroy();
        child.stdout.destroy();
      });
      const frames: Array<Record<string, unknown>> = [];
      child.stdin.on("data", (chunk: Buffer) => {
        const frame = JSON.parse(chunk.toString());
        frames.push(frame);
        if (window === "after stdin") cancelled = true;
        child.stdout.write(JSON.stringify({ id: frame.id, result: {} }) + "\n");
      });
      const runner = f.servers.at(-1)! as unknown as CodexAppServerSession;
      const request = runner.request.bind(runner);
      vi.spyOn(runner, "request").mockImplementation((...args) => {
        if (args[0] !== "turn/interrupt") return request(...args);
        if (window === "before stdin") {
          const prepare = args[2];
          args[2] = () => {
            prepare?.();
            cancelled = true;
          };
        }
        if (window === "missing handoff source") args[4] = undefined;
        if (window === "unrelated handoff source") args[4] = () => {};
        return real.request(...args);
      });
      const result =
        window === "panel"
          ? await service.stopWorker(leadId, f.summary.id, deviceId)
          : JSON.parse(
              (
                await service.call(leadId, "worker_stop", stopWorker, {
                  callerWait: createLeadCallerWait(() => cancelled),
                })
              ).text,
            );
      const accepted = window === "after stdin" || window === "valid" || window === "panel";
      expect(frames).toEqual(
        accepted
          ? [
              {
                id: expect.any(Number),
                method: "turn/interrupt",
                params: { threadId: nativeId, turnId: active.turnId },
              },
            ]
          : [],
      );
      expect(result).toMatchObject(
        accepted
          ? { accepted: true }
          : { accepted: false, reason: "lead-unavailable", controlOutcome: "not-dispatched" },
      );
      expect(readControlReceipt(f.root, { requestId: result.requestId, deviceId })).toMatchObject({
        operation: "stop",
        status: accepted ? "accepted" : "not-dispatched",
      });
    },
  );

  it("retries the account read for an internally delivered review", async () => {
    const { f, service, leadId, lane } = await leadWithColdWorker(true);
    let reads = 0;
    f.intercept((method) => {
      if (method !== "account/read") return;
      if (++reads === 1) throw new CodexAppServerTimeout();
      return chatgptAccount("fixture-user");
    });
    const result = await service.call(leadId, "worker_review", {
      reviewer: lane.name,
      author: "worker-2",
      subject: "Synthetic review",
      text: "Review the change",
    });
    expect(result.isError).toBeFalsy();
    await service.catchUp();
    expect(reads).toBe(5);
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
  });

  it("withholds a new Worker review when its caller has stopped waiting", async () => {
    const { f, service, leadId, lane } = await leadWithColdWorker(true);
    const input = {
      reviewer: lane.name,
      author: "worker-2",
      subject: "Review",
      text: "Check the fixture",
    };
    const response = await service.call(leadId, "worker_review", input, {
      callerWait: createLeadCallerWait(() => true),
    });
    expect(JSON.parse(response.text)).toMatchObject({
      accepted: false,
      reason: "lead-unavailable",
    });
    await service.catchUp();
    expect(f.methods).not.toContain("turn/start");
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
      return chatgptAccount("fixture-user");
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
    expect(requests).toHaveLength(
      outcome === "logged out" || outcome === "no caller"
        ? 1
        : outcome === "verified"
          ? 5
          : outcome === "assignment revoked"
            ? 3
            : 2,
    );
    expect(new Set(requests).size).toBe(1);
    const nativeWrites = f.methods.filter((method) =>
      ["thread/resume", "turn/start"].includes(method),
    );
    expect(nativeWrites).toEqual(outcome === "verified" ? ["thread/resume", "turn/start"] : []);
    expect(f.methods).not.toContain("thread/queue/add");
    if (outcome === "verified") expect(result).toMatchObject({ accepted: true, requestId });
    else {
      expect(result).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason:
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
  it("keeps Worker restart distinct from a local stop when turn ownership is unresolved", async () => {
    const f = fixture(true);
    f.setServerUserAgent("agentkib/0.167.0 (Mac OS 26.0.0; arm64) fixture");
    const provider = f.web.codexSessionProvider();
    if (!(provider instanceof CodexSessionProvider)) throw new Error("missing Codex provider");
    const originalTurn = "notified-turn";
    f.intercept((method, _params, server) => {
      if (method === "turn/start") {
        server.emit("notification", {
          method: "turn/started",
          params: { threadId: nativeId, turn: { id: originalTurn, status: "inProgress" } },
        });
        return { turn: { id: "acknowledged-turn", status: "inProgress" } };
      }
      if (method === "turn/interrupt") {
        server.complete({ id: originalTurn, status: "interrupted" });
        return {};
      }
      if (method === "thread/queue/list") return { data: [], nextCursor: null };
    });
    const originalRequest = randomUUID();
    expect(await f.send({ requestId: originalRequest })).toMatchObject({
      accepted: false,
      controlOutcome: "unknown",
    });
    const live = await f.live();
    expect(live).toMatchObject({ turnId: originalTurn, stopEnabled: true });
    const before = f.methods.length;
    const begin = vi.fn();
    expect(
      await provider.restartWorker(
        {
          sessionId: f.summary.id,
          workspaceId: f.summary.workspace_id,
          deviceId: "project-owner",
          requestId: randomUUID(),
          runtimeBootId: String(live.runtimeBootId),
          expectedRevision: Number(live.revision),
          turnId: originalTurn,
          experimentalEnabled: true,
        },
        begin,
      ),
    ).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "control-outcome-unconfirmed",
    });
    expect(begin).not.toHaveBeenCalled();
    expect(f.methods.slice(before)).toEqual([]);
    expect(
      readControlReceipt(f.root, { requestId: originalRequest, deviceId: "fixture" }),
    ).toMatchObject({ status: "unknown" });
  });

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
    it("refuses a logged-out follow-up and preserves the old turn after login", async () => {
      const { f, lead } = await queuedWorker(workerUsage);
      let verified = false;
      const readAccount = vi.fn(() =>
        verified ? chatgptAccount("fixture-user") : { account: null, requiresOpenaiAuth: true },
      );
      f.intercept((method, params) => {
        if (method === "account/read") return readAccount();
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
      expect(accepted, JSON.stringify(accepted)).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "model-unverified",
      });
      expect(readAccount).toHaveBeenCalledTimes(3);
      expect(sent()).toBe(before);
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

  it("confirms the original receipt of a native Codex Worker queue without sending again", async () => {
    const { f, lead } = await queuedWorker(() => {});
    const count = () => f.methods.filter((method) => method === "thread/queue/add").length;
    const before = count();
    const sent = JSON.parse(
      (
        await lead.call("project-agent", "worker_send", {
          worker: "worker-1",
          text: "Synthetic queued task",
        })
      ).text,
    );
    expect(sent).toMatchObject({ accepted: true, operation: "queue-add" });
    expect(
      readControlReceipt(f.root, { requestId: sent.requestId, deviceId: "fixture" }),
    ).toMatchObject({ status: "accepted", operation: "queue-add" });
    for (let read = 0; read < 3; read++) {
      const receipt = await lead.call("project-agent", "worker_read", {
        worker: "worker-1",
        requestId: sent.requestId,
      });
      expect(JSON.parse(receipt.text)).toMatchObject({
        receipt: { requestId: sent.requestId, controlOutcome: "accepted" },
      });
    }
    expect(count()).toBe(before + 1);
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
      const sendTask = () =>
        lead.call("project-agent", "worker_send", {
          worker: "worker-1",
          text: "Do the first task.",
        });
      if (retirement !== "idle retirement") {
        expect(JSON.parse((await sendTask()).text)).toMatchObject({
          accepted: false,
          reason: "model-unverified",
          controlOutcome: "not-dispatched",
        });
        expect(f.methods.filter((method) => method === "thread/start")).toHaveLength(1);
        expect(f.methods).not.toContain("turn/start");
        const state = await web.request({
          operation: "live",
          sessionId: worker,
          experimentalEnabled: true,
        });
        expect(
          await web.managedControl({
            operation: "settings",
            sessionId: worker,
            model: "model-a",
            requestId: randomUUID(),
            deviceId: "fixture",
            runtimeBootId: state.runtimeBootId,
            expectedRevision: state.revision,
            experimentalEnabled: true,
          }),
        ).toMatchObject({ accepted: true });
      }
      const result = await sendTask();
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
    const beforeSelection = (await codex({ operation: "live" })) as Record<string, unknown>;
    expect(
      await codex({
        operation: "settings",
        requestId: randomUUID(),
        deviceId,
        runtimeBootId: beforeSelection.runtimeBootId,
        expectedRevision: beforeSelection.revision,
        model: "model-a",
      }),
    ).toMatchObject({ accepted: true });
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
    const settingsLive = (await codex({ operation: "live" })) as Record<string, unknown>;
    expect(
      await codex({
        operation: "settings",
        model: "model-a",
        requestId: randomUUID(),
        deviceId,
        runtimeBootId: settingsLive.runtimeBootId,
        expectedRevision: settingsLive.revision,
      }),
    ).toMatchObject({ accepted: true });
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

  async function coldCodexLeadWithReports(userId = "test-user", workspaceId = "test-account") {
    const f = fixture();
    const id = f.summary.id;
    const device = "fixture";
    writeFileSync(path.join(f.home, "auth.json"), "isolated synthetic login");
    f.intercept((method) => {
      if (method === "accountSession/list")
        return {
          activeSessionId: "login",
          sessions: [
            {
              sessionId: "login",
              isActive: true,
              userId,
              selectedWorkspaceAccountId: workspaceId,
            },
          ],
        };
    });
    expect(await f.send()).toMatchObject({ accepted: true });
    f.servers.at(-1)!.complete();
    await f.live();
    const reportId = randomUUID();
    const registry = new LeadRegistry(f.root, "before-restart");
    registry.create({
      sessionId: id,
      deviceId: device,
      createdAt: new Date().toISOString(),
      paused: true,
      reason: "usage-limit",
      scope: defaultLeadScope([f.summary.workspace_id]),
    });
    seedLeadFixture(registry, id, (lead) => {
      lead.reportDeliveries = [{ reportId, text: "Retained Worker report" }];
    });
    await f.web.closeAsync();
    const web = new WebReadRequests(f.store, f.readers, f.root, () => 0n, {
      CODEX_HOME: f.home,
      HOME: f.root,
      PATH: f.bin,
    });
    cleanups.push(() => web.closeAsync());
    const live = () => web.request({ operation: "live", sessionId: id, experimentalEnabled: true });
    const selection = await live();
    expect(
      await web.managedControl({
        operation: "settings",
        sessionId: id,
        requestId: randomUUID(),
        deviceId: device,
        runtimeBootId: selection.runtimeBootId,
        expectedRevision: selection.revision,
        experimentalEnabled: true,
        model: "model-a",
      }),
    ).toMatchObject({ accepted: true });
    const delivered = Promise.withResolvers<void>();
    const reports = reportControls({ ...f, web, live });
    const service = new OrchestrationService(
      f.root,
      "after-restart",
      {
        live,
        control: (value) => web.managedControl(value),
        events: async () => [],
        session: (sessionId) =>
          sessionId === id
            ? { agent: "codex", workspaceId: f.summary.workspace_id, title: null }
            : null,
        managed: async () => true,
        workspaces: () => [{ id: f.summary.workspace_id, name: "Fixture" }],
        refreshWorkerUsageLimit: (sessionId, scope) =>
          web.refreshWorkerUsageLimit(sessionId, "codex", scope),
        coldLeadQuotaAvailable: (sessionId) => sessionId === id,
      },
      (sessionId) => sessionId === id,
      (sessionId, deviceId, text, guard, reportId, _timing, options) =>
        reports.send(sessionId, deviceId, text, guard, reportId, options),
      undefined,
      undefined,
      () => {
        if (
          !service.registry
            .get(id)
            ?.reportDeliveries?.some((report) => report.reportId === reportId)
        )
          delivered.resolve();
      },
    );
    cleanups.push(() => service.close());
    const waiting = () =>
      service.registry.get(id)?.reportDeliveries?.map((report) => report.reportId);
    const nativeStarts = () => f.requests.filter(({ method }) => method === "turn/start").slice(1);
    return {
      f,
      id,
      device,
      web,
      live,
      service,
      nativeStarts,
      waiting,
      reportId,
      delivered: delivered.promise,
    };
  }

  it.each([
    { userId: "test-user", workspace: "test-account", quotaAccount: "other-account" },
    { userId: "", workspace: "test-account", quotaAccount: "test-account" },
    { userId: "test-user", workspace: "", quotaAccount: "test-account" },
  ])(
    "keeps cold Codex reports held without matching identity ($userId, $workspace, $quotaAccount)",
    async ({ userId, workspace, quotaAccount }) => {
      const { f, id, service, nativeStarts, waiting, reportId } = await coldCodexLeadWithReports(
        userId,
        workspace,
      );
      f.setRateLimits({ ordinaryUsageAllowed: true, accountId: quotaAccount });
      await service.catchUp();
      expect(service.leadPauseReason(id)).toBe("usage-limit");
      expect(waiting()).toEqual([reportId]);
      expect(nativeStarts()).toHaveLength(0);
    },
  );

  it.each(["send", "queue-add"] as const)(
    "keeps cold Codex reports held after a personal %s was not dispatched",
    async (operation) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { f, id, device, web, live, service, nativeStarts, waiting, reportId, delivered } =
        await coldCodexLeadWithReports();
      const coldReads = vi.spyOn(web, "refreshWorkerUsageLimit");
      f.setRateLimits({ ordinaryUsageAllowed: false, accountId: "test-account" });
      if (operation === "queue-add") await service.catchUp();
      expect(waiting()).toEqual([reportId]);
      const state = await live();
      service.laneControlled(id, operation);
      expect(
        await web.managedControl({
          operation,
          sessionId: id,
          requestId: randomUUID(),
          deviceId: device,
          runtimeBootId: state.runtimeBootId,
          expectedRevision: Number(state.revision) + 1_000,
          experimentalEnabled: true,
          text: "Personal test message",
        }),
      ).toMatchObject({ controlOutcome: "not-dispatched" });
      await service.catchUp();
      expect(coldReads).toHaveBeenCalledTimes(operation === "queue-add" ? 2 : 1);
      expect(service.leadPauseReason(id)).toBe("usage-limit");
      expect(waiting()).toEqual([reportId]);
      expect(nativeStarts()).toEqual([]);

      f.setRateLimits({ ordinaryUsageAllowed: true, accountId: "test-account" });
      vi.setSystemTime(Date.now() + 61_000);
      await service.catchUp();
      await delivered;
      expect(nativeStarts()).toEqual([
        expect.objectContaining({
          params: expect.objectContaining({
            clientUserMessageId: reportId,
          }),
        }),
      ]);
      await service.catchUp();
      expect(nativeStarts()).toHaveLength(1);
      expect(waiting()).toEqual([]);
    },
  );

  it("shows a user action when cold Codex quota checks expire and rechecks before releasing reports", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { f, id, device, service, nativeStarts, waiting, reportId, delivered } =
      await coldCodexLeadWithReports();
    f.setRateLimits({ ordinaryUsageAllowed: false, accountId: "test-account" });
    await service.catchUp();
    expect(await service.overview(id)).toMatchObject({ recovering: true });
    const reads = () => f.methods.filter((method) => method === "account/rateLimits/read").length;
    const opened = Date.now();
    vi.setSystemTime(opened + 60_000);
    await service.catchUp();
    expect(reads()).toBe(2);
    vi.setSystemTime(opened + 5 * 60_000);
    await service.catchUp();
    expect(service.roles().get(id)).toMatchObject({ paused: true, requiresUser: true });
    expect(await service.overview(id)).not.toHaveProperty("recovering");
    vi.setSystemTime(opened + 24 * 60 * 60_000);
    await service.catchUp();
    expect(reads()).toBe(2);
    expect(nativeStarts()).toHaveLength(0);
    expect(waiting()).toEqual([reportId]);

    f.setRateLimits({ ordinaryUsageAllowed: true, accountId: "test-account" });
    expect(service.resume(id, device).reason).toBe("usage-limit");
    await delivered;
    expect(reads()).toBe(3);
    expect(nativeStarts()).toHaveLength(1);
    await service.catchUp();
    expect(nativeStarts()).toHaveLength(1);
    expect(waiting()).toEqual([]);
  });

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

  async function workerSettingsFixture(f: ReturnType<typeof fixture>, deferredSend = false) {
    const provider = f.web.codexSessionProvider() as CodexSessionProvider;
    const leadId = "project-agent";
    const deviceId = "fixture";
    const lead = new OrchestrationService(
      f.root,
      "fixture-boot",
      {
        control: (value) => f.web.managedControl(value),
        live: (id) => provider.workerLive(id, true),
        projectAgentPlatform: "darwin",
        restart: (request, beforeDispatch, source) =>
          f.web.sessionProviders.restartWorker("codex", request, beforeDispatch, source),
        ...(deferredSend && {
          deferCodexSend: (...args: Parameters<typeof provider.deferCodexSend>) =>
            provider.deferCodexSend(...args),
        }),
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

  it.each([
    "before-ack",
    "after-ack",
    "after-ack-with-selection",
    "at-interrupt-write",
    "account-change-at-write",
    "account-change-before-preflight",
    "same-account-rechecked-before-preflight",
    "changed-account-rechecked-before-preflight",
    "silent-account-change-before-preflight",
    "unreadable-account-before-preflight",
    "account-change-during-preflight",
    "routing-ready-before-preflight",
    "after-interrupt-write",
    "account-change-after-interrupt",
    "late-account-loss-before-resume",
    "late-native-turn-before-resume",
    "new-writer-account-change",
    "stable",
    "sequential-unattributed",
    "other-thread",
  ] as const)("keeps Worker restart tied to one native turn (%s)", async (scenario) => {
    const f = fixture(true);
    f.setServerUserAgent("agentkib/0.167.0 (Mac OS 26.0.0; arm64) fixture");
    const initialTurn = randomUUID();
    const otherTurn = randomUUID();
    let account = "account-a";
    let accountReadUnavailable = false;
    let changeDuringAccountRead = false;
    const started = (turnId: string, threadId = nativeId) => ({
      method: "turn/started",
      params: { threadId, turn: { id: turnId, status: "inProgress" } },
    });
    f.intercept((method, params, server) => {
      if (method === "account/read") {
        if (accountReadUnavailable) throw new Error("account read unavailable");
        if (changeDuringAccountRead) {
          changeDuringAccountRead = false;
          server.emit("notification", { method: "account/updated", params: { reason: "unknown" } });
        }
        const login =
          scenario === "new-writer-account-change" && f.servers.indexOf(server) > 0
            ? "account-b"
            : account;
        return chatgptAccount(login, "restart-workspace");
      }
      if (method === "turn/start") {
        server.emit("notification", started(scenario === "before-ack" ? otherTurn : initialTurn));
        return { turn: { id: initialTurn, status: "inProgress" } };
      }
      if (method === "turn/interrupt") {
        server.complete({ id: params.turnId, status: "interrupted" });
        if (scenario === "account-change-after-interrupt")
          server.emit("notification", { method: "account/updated", params: { reason: "unknown" } });
        if (scenario === "after-interrupt-write") {
          server.emit("notification", started(otherTurn));
          server.complete({ id: otherTurn });
        }
        return {};
      }
      if (method === "thread/queue/list") return { data: [], nextCursor: null };
    });
    const requestId = randomUUID();
    expect(await f.send({ requestId })).toMatchObject(
      scenario === "before-ack"
        ? { accepted: false, controlOutcome: "unknown" }
        : { accepted: true },
    );
    const { call, deviceId, lead, leadId } = await workerSettingsFixture(f);
    if (scenario === "after-ack-with-selection")
      expect(await f.send({ operation: "settings", model: "model-a" })).toMatchObject({
        accepted: true,
      });
    const server = f.servers.at(-1)!;
    if (scenario.endsWith("before-preflight")) {
      if (scenario.includes("account-change") || scenario.startsWith("changed-account"))
        account = "account-b";
      if (!scenario.startsWith("silent") && !scenario.startsWith("unreadable"))
        server.emit("notification", {
          method: "account/updated",
          params: {
            reason: scenario.startsWith("routing-ready") ? "workspaceRoutingReady" : "unknown",
          },
        });
      if (scenario.includes("rechecked"))
        expect(await call("worker_settings")).toMatchObject({
          settings: { nextTurnModelAvailability: { available: false, reason: "model-unverified" } },
        });
    }
    accountReadUnavailable = scenario === "unreadable-account-before-preflight";
    changeDuringAccountRead = scenario === "account-change-during-preflight";
    if (scenario === "sequential-unattributed") server.complete({ id: initialTurn });
    if (scenario === "other-thread") server.emit("notification", started(otherTurn, randomUUID()));
    if (scenario.startsWith("after-ack") || scenario === "sequential-unattributed")
      server.emit("notification", started(otherTurn));
    if (scenario === "at-interrupt-write" || scenario === "account-change-at-write")
      f.beforeNativeDispatch((method) => {
        if (method !== "turn/interrupt") return;
        server.emit(
          "notification",
          scenario === "at-interrupt-write"
            ? started(otherTurn)
            : { method: "account/updated", params: { reason: "unknown" } },
        );
      });
    if (
      scenario === "late-account-loss-before-resume" ||
      scenario === "late-native-turn-before-resume"
    )
      f.beforeNativeDispatch((method) => {
        if (method !== "thread/resume") return;
        server.emit(
          "notification",
          scenario === "late-native-turn-before-resume"
            ? started(otherTurn)
            : { method: "account/updated", params: { reason: "unknown" } },
        );
      });
    const expectedTurn =
      scenario === "before-ack" ||
      scenario.startsWith("after-ack") ||
      scenario === "sequential-unattributed"
        ? otherTurn
        : initialTurn;
    expect(await f.live()).toMatchObject({ turnId: expectedTurn, stopEnabled: true });
    const before = f.requests.length;
    const result = await call("worker_restart");
    const nativeWrites = f.requests
      .slice(before)
      .filter(({ method }) => ["turn/interrupt", "thread/resume"].includes(method));
    const accepted = ["stable", "other-thread", "routing-ready-before-preflight"].includes(
      scenario,
    );
    const wrote =
      accepted ||
      [
        "after-interrupt-write",
        "account-change-after-interrupt",
        "late-account-loss-before-resume",
        "late-native-turn-before-resume",
        "new-writer-account-change",
      ].includes(scenario);
    expect(nativeWrites).toEqual([
      ...(wrote
        ? [{ method: "turn/interrupt", params: { threadId: nativeId, turnId: expectedTurn } }]
        : []),
      ...(accepted
        ? [{ method: "thread/resume", params: expect.objectContaining({ threadId: nativeId }) }]
        : []),
    ]);
    expect(result).toMatchObject(
      accepted
        ? { accepted: true, controlOutcome: "accepted" }
        : {
            accepted: false,
            reason:
              scenario === "before-ack" || wrote
                ? "control-outcome-unconfirmed"
                : "model-unverified",
          },
    );
    const restart = lead.status(leadId)?.records.filter(({ kind }) => kind === "restart");
    expect(restart ?? []).toHaveLength(wrote ? 1 : 0);
    expect(readControlReceipt(f.root, { requestId, deviceId })).toMatchObject({
      status: scenario === "before-ack" ? "unknown" : "accepted",
    });
    if (
      scenario === "changed-account-rechecked-before-preflight" ||
      scenario === "sequential-unattributed"
    ) {
      const beforeStop = f.requests.length;
      expect(await f.send({ operation: "stop", turnId: expectedTurn })).toMatchObject({
        accepted: true,
      });
      expect(
        f.requests.slice(beforeStop).filter(({ method }) => method === "turn/interrupt"),
      ).toEqual([
        { method: "turn/interrupt", params: { threadId: nativeId, turnId: expectedTurn } },
      ]);
      expect(lead.status(leadId)?.records.filter(({ kind }) => kind === "restart") ?? []).toEqual(
        [],
      );
    }
  });

  it.each([
    ["routed", "worker_restart", true],
    ["unrouted", "worker_restart", true],
    ["unrouted-newly-unlisted", "worker_restart", false],
    ["api-key", "worker_restart", false],
    ["no-subject", "worker_restart", false],
    ["routing-missing", "worker_restart", false],
    ["api-key", "stop", true],
    ["no-subject", "stop", true],
    ["routing-missing", "stop", true],
  ] as const)(
    "distinguishes Codex login use from transfer (%s, %s)",
    async (shape, action, accepted) => {
      const f = fixture(true);
      f.setServerUserAgent("agentkib/0.167.0 (Mac OS 26.0.0; arm64) fixture");
      const routed = chatgptAccount("account-a", "restart-workspace");
      const account =
        shape === "api-key"
          ? apiKeyAccount
          : shape === "no-subject"
            ? { ...routed, userId: undefined, workspaceRouting: undefined }
            : shape === "routing-missing"
              ? { ...routed, workspaceRouting: undefined }
              : shape.startsWith("unrouted")
                ? { ...routed, workspaceRouting: null }
                : routed;
      const turnId = randomUUID();
      f.intercept((method, params, server) => {
        if (method === "account/read") return account;
        if (method === "turn/start") return { turn: { id: turnId, status: "inProgress" } };
        if (method === "turn/interrupt") {
          server.complete({ id: params.turnId, status: "interrupted" });
          return {};
        }
        if (method === "thread/queue/list") return { data: [], nextCursor: null };
      });
      const requestId = randomUUID();
      expect(await f.send({ requestId })).toMatchObject({ accepted: true });
      const { call, deviceId, lead, leadId } = await workerSettingsFixture(f);
      if (shape === "unrouted-newly-unlisted") {
        f.setModels([listedCodexModel("model-b")]);
        expect(await call("worker_settings")).toMatchObject({
          settings: { nextTurnModelAvailability: { available: false, reason: "model-unverified" } },
        });
      }
      const before = f.requests.length;
      const stopId = randomUUID();
      const result =
        action === "stop"
          ? await f.sendWithState(await f.live(), { operation: "stop", requestId: stopId, turnId })
          : await call(action);
      expect(
        f.requests
          .slice(before)
          .filter(({ method }) => ["turn/interrupt", "thread/resume"].includes(method)),
      ).toEqual(
        accepted
          ? [
              { method: "turn/interrupt", params: { threadId: nativeId, turnId } },
              ...(action === "stop"
                ? []
                : [
                    {
                      method: "thread/resume",
                      params: expect.objectContaining({ threadId: nativeId }),
                    },
                  ]),
            ]
          : [],
      );
      expect(result).toMatchObject(
        accepted
          ? { accepted: true }
          : { accepted: false, controlOutcome: "not-dispatched", reason: "model-unverified" },
      );
      const restarts = lead.status(leadId)?.records.filter(({ kind }) => kind === "restart") ?? [];
      expect(restarts).toHaveLength(accepted && action === "worker_restart" ? 1 : 0);
      if (accepted && action === "worker_restart") {
        expect(restarts[0]).toMatchObject({ outcome: "accepted" });
        expect(
          readControlReceipt(f.root, { requestId: restarts[0]!.requestId!, deviceId }),
        ).toMatchObject({
          status: "accepted",
        });
      }
      if (!accepted) expect(await f.live()).toMatchObject({ status: "running", turnId });
      expect(readControlReceipt(f.root, { requestId, deviceId })).toMatchObject({
        status: "accepted",
      });
    },
  );

  async function openRestartMcp(service: OrchestrationService, leadId: string) {
    const requireBackend = createRequire(
      new URL("../../../packages/backend/package.json", import.meta.url),
    );
    const { Client } = requireBackend("@modelcontextprotocol/sdk/client/index.js");
    const { StreamableHTTPClientTransport } = requireBackend(
      "@modelcontextprotocol/sdk/client/streamableHttp.js",
    );
    const endpoint = await service.leadEndpoint(leadId);
    const client = new Client({ name: "worker-restart-evidence", version: "0" });
    const transport = new StreamableHTTPClientTransport(new URL(endpoint!.url));
    cleanups.push(() => client.close());
    await client.connect(transport);
    return { client, transport };
  }

  it
    .skipIf(process.platform === "win32")
    .each([
      "cancel preflight",
      "cancel before commit",
      "cancel before interrupt write",
      "cancel after interrupt",
      "cancel before resume write",
      "cancel after resume",
      "valid",
    ] as const)(
    "R17 restart keeps MCP evidence through native stdio (%s)",
    async (timing) => {
      const requestId = randomUUID();
      const turnId = randomUUID();
      const otherClient = randomUUID();
      const otherThread = randomUUID();
      const f = fixture(true);
      const frames = path.join(f.root, "restart-frames.jsonl");
      const release = path.join(f.root, "release-start-notification");
      const server = {
        account: chatgptAccount("account-a", "restart-workspace"),
        model: { ...listedCodexModel("model-a"), serviceTiers: [{ id: "priority" }] },
        workspace: f.workspace,
        threadId: nativeId,
        turnId,
        otherClient,
        otherThread,
        mode: "healthy",
        frames,
        release,
      };
      const script = fileURLToPath(
        new URL("./fixtures/codex-worker-restart-server.cjs", import.meta.url),
      );
      writeFileSync(
        path.join(f.bin, "codex"),
        [
          `#!${process.execPath}`,
          `process.env.AGENTKIB_RESTART_TEST_SERVER = ${JSON.stringify(JSON.stringify(server))};`,
          `require(${JSON.stringify(script)});`,
          "",
        ].join("\n"),
      );
      writeFileSync(frames, "");
      f.start.mockRestore();
      const readFrames = () =>
        readFileSync(frames, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map(
            (line) =>
              JSON.parse(line) as {
                method: string;
                params: { threadId?: string; turnId?: string };
              },
          );
      const writes = (since: number) =>
        readFrames()
          .slice(since)
          .filter(({ method }) =>
            ["turn/interrupt", "thread/resume", "turn/start"].includes(method),
          );
      const receipt = (id: string) => readControlReceipt(f.root, { requestId: id, deviceId });

      expect(await f.send({ requestId })).toMatchObject({ accepted: true });
      const { lead, leadId, deviceId } = await workerSettingsFixture(f);
      expect(await f.live()).toMatchObject({ status: "running", turnId, stopEnabled: true });
      const beforeRestart = readFrames().length;

      const { client, transport } = await openRestartMcp(lead, leadId);
      const spec = (await client.listTools()).tools.find(
        (tool: { name: string }) => tool.name === "worker_restart",
      );
      expect(spec?.annotations?.readOnlyHint).toBe(false);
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
      const finished = Promise.withResolvers<Awaited<ReturnType<typeof lead.call>>>();
      const through = lead.call.bind(lead);
      let activeWait: ReturnType<typeof createLeadCallerWait> | undefined;
      vi.spyOn(lead, "call").mockImplementation(async (...args) => {
        if (args[1] === "worker_restart") activeWait = args[3]?.callerWait;
        const result = await through(...args);
        if (args[1] === "worker_restart") finished.resolve(result);
        return result;
      });
      const sqlOwners = new WeakMap<StatementSync, DatabaseSync>();
      const staged = new Map<DatabaseSync, string>();
      const changes: Array<[string, number, boolean | undefined]> = [];
      const committed: string[] = [];
      const prepare = DatabaseSync.prototype.prepare;
      vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(
        function (this: DatabaseSync, sql) {
          const stmt = prepare.call(this, sql);
          if (/INSERT INTO orchestration_worker_restarts/.test(sql)) sqlOwners.set(stmt, this);
          return stmt;
        },
      );
      const run = StatementSync.prototype.run;
      vi.spyOn(StatementSync.prototype, "run").mockImplementation(function (
        this: StatementSync,
        ...args
      ) {
        const result = Reflect.apply(run, this, args);
        const owner = sqlOwners.get(this);
        if (owner) {
          changes.push([String(args[0]), Number(result.changes), activeWait?.abandoned()]);
          staged.set(owner, String(args[0]));
          if (timing === "cancel before commit") activeWait?.settle();
        }
        return result;
      });
      const exec = DatabaseSync.prototype.exec;
      vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(
        function (this: DatabaseSync, sql) {
          exec.call(this, sql);
          if (sql === "COMMIT" && staged.has(this)) committed.push(staged.get(this)!);
          if (sql === "COMMIT" || sql === "ROLLBACK") staged.delete(this);
        },
      );
      const blocked = Promise.withResolvers<void>();
      const proceed = Promise.withResolvers<void>();
      const realRequest = CodexAppServerSession.prototype.request;
      const afterInterrupt = timing === "cancel after interrupt";
      const afterResume = timing === "cancel after resume";
      const target = afterResume
        ? "thread/resume"
        : afterInterrupt
          ? "turn/interrupt"
          : "thread/queue/list";
      let held = false;
      vi.spyOn(CodexAppServerSession.prototype, "request").mockImplementation(async function (
        this: CodexAppServerSession,
        ...args
      ) {
        if (
          activeWait &&
          ((timing === "cancel before interrupt write" && args[0] === "turn/interrupt") ||
            (timing === "cancel before resume write" && args[0] === "thread/resume"))
        ) {
          const dispatch = args[2];
          args[2] = () => {
            dispatch?.();
            activeWait?.settle();
          };
        }
        const result = await realRequest.apply(this, args);
        if (args[0] === target && !held && activeWait) {
          held = true;
          blocked.resolve();
          await proceed.promise;
        }
        return result;
      });
      const controller = new AbortController();
      const resultPromise = client
        .callTool({ name: "worker_restart", arguments: { worker: "worker-1" } }, undefined, {
          timeout: 10000,
          signal: controller.signal,
        })
        .then(
          () => "success",
          (error: Error) => error.message,
        );
      try {
        await Promise.race([
          blocked.promise,
          finished.promise.then((result) => {
            throw new Error("Ended before native pause: " + JSON.stringify(result));
          }),
        ]);
        expect(activeWait?.abandoned()).toBe(false);
        const prior = writes(beforeRestart).map((x) => x.method);
        if (timing === "cancel preflight" || afterInterrupt || afterResume) {
          controller.abort(new Error("cancel restart"));
          expect(await resultPromise).toContain("cancel restart");
          await notification.promise;
          await vi.waitFor(() => expect(activeWait?.abandoned()).toBe(true), {
            timeout: 1500,
            interval: 10,
          });
        }
        expect(prior).toEqual(
          afterResume
            ? ["turn/interrupt", "thread/resume"]
            : afterInterrupt
              ? ["turn/interrupt"]
              : [],
        );
        if (!afterResume && !afterInterrupt) {
          expect(changes).toHaveLength(0);
          expect(committed).toHaveLength(0);
        }
      } finally {
        proceed.resolve();
      }
      const restart = JSON.parse((await finished.promise).text);
      await resultPromise;
      const restarts = lead.status(leadId)?.records.filter(({ kind }) => kind === "restart") ?? [];
      const received = writes(beforeRestart);
      const matching = received.filter(
        (frame) =>
          frame.method === "turn/interrupt" &&
          frame.params.threadId === nativeId &&
          frame.params.turnId === turnId,
      );
      const resumed = received.filter(
        (frame) => frame.method === "thread/resume" && frame.params.threadId === nativeId,
      );
      const proof = restart.requestId ? receipt(restart.requestId) : undefined;
      const preflight = timing === "cancel preflight";
      const rolledBack = timing === "cancel before commit";
      const beforeInterrupt = timing === "cancel before interrupt write";
      const incomplete = afterInterrupt || timing === "cancel before resume write";
      if (preflight || rolledBack) {
        expect.soft(changes).toHaveLength(rolledBack ? 1 : 0);
        expect.soft(committed).toEqual([]);
        expect.soft(restarts).toEqual([]);
        expect.soft(received).toEqual([]);
        expect(restart).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
        expect(await f.live()).toMatchObject({ status: "running", turnId });
      } else {
        const status = beforeInterrupt ? "not-dispatched" : incomplete ? "unknown" : "accepted";
        expect.soft(matching).toHaveLength(beforeInterrupt ? 0 : 1);
        expect.soft(resumed).toHaveLength(status === "accepted" ? 1 : 0);
        expect.soft(received).toHaveLength(status === "accepted" ? 2 : beforeInterrupt ? 0 : 1);
        expect(changes).toEqual([[restart.requestId, 1, false]]);
        expect(committed).toEqual([restart.requestId]);
        expect(restarts).toMatchObject([{ requestId: restart.requestId, outcome: status }]);
        expect(proof).toMatchObject({ status, operation: "worker-restart" });
        expect(restart).toMatchObject({ accepted: status === "accepted", controlOutcome: status });
      }
    },
    20000,
  );

  // The app-server fixture is a Node shebang launcher. This group exercises the real stdio parser.
  it
    .skipIf(process.platform === "win32")
    .each([
      "healthy",
      "same-client",
      "different-thread",
      "before-ack",
      "after-ack-same-write",
      "after-ack-separate",
      "interrupted",
    ] as const)(
    "keeps Worker restart bound to its original client over stdio (%s)",
    async (mode) => {
      const requestId = randomUUID();
      const turnId = randomUUID();
      const otherClient = randomUUID();
      const otherThread = randomUUID();
      const f = fixture(true);
      const frames = path.join(f.root, "restart-frames.jsonl");
      const release = path.join(f.root, "release-start-notification");
      const server = {
        account: chatgptAccount("account-a", "restart-workspace"),
        model: { ...listedCodexModel("model-a"), serviceTiers: [{ id: "priority" }] },
        workspace: f.workspace,
        threadId: nativeId,
        turnId,
        otherClient,
        otherThread,
        mode,
        frames,
        release,
      };
      const script = fileURLToPath(
        new URL("./fixtures/codex-worker-restart-server.cjs", import.meta.url),
      );
      writeFileSync(
        path.join(f.bin, "codex"),
        [
          `#!${process.execPath}`,
          `process.env.AGENTKIB_RESTART_TEST_SERVER = ${JSON.stringify(JSON.stringify(server))};`,
          `require(${JSON.stringify(script)});`,
          "",
        ].join("\n"),
      );
      writeFileSync(frames, "");
      f.start.mockRestore();
      // These observers pass through to the real provider. They show processing order,
      // including the case where both protocol frames arrive in one stdout write.
      const replies = vi.spyOn(CodexModelTurns.prototype, "observeReply");
      const notifications = vi.spyOn(CodexModelTurns.prototype, "notification");
      const ownership = vi.spyOn(CodexModelTurns.prototype, "captureTurnOwnership");
      const foreignFrame = () => {
        const index = notifications.mock.calls.findIndex(([, value]) => {
          const frame = value as {
            params?: { threadId?: string; turn?: { id?: string; items?: { clientId?: string }[] } };
          };
          return (
            frame.params?.threadId === nativeId &&
            frame.params.turn?.id === turnId &&
            frame.params.turn.items?.some(({ clientId }) => clientId === otherClient)
          );
        });
        return notifications.mock.invocationCallOrder[index];
      };
      const readFrames = () =>
        readFileSync(frames, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { method: string; params: unknown });
      const writes = (since: number) =>
        readFrames()
          .slice(since)
          .filter(({ method }) =>
            ["turn/interrupt", "thread/resume", "turn/start"].includes(method),
          );
      const receipt = (id: string) =>
        readControlReceipt(f.root, { requestId: id, deviceId: "fixture" });

      const opened = await f.send({ requestId });
      const replyIndex = replies.mock.calls.findIndex(
        ([observation]) => observation?.requestId === requestId,
      );
      const ackOrder = replies.mock.invocationCallOrder[replyIndex];
      expect(ackOrder).toBeDefined();
      if (mode === "before-ack") {
        expect(opened).toMatchObject({ accepted: false, controlOutcome: "unknown" });
        expect(receipt(requestId)).toMatchObject({ status: "unknown" });
        expect(foreignFrame()).toBeLessThan(ackOrder!);
        return;
      }

      expect(opened).toMatchObject({ accepted: true });
      const { call, lead, leadId } = await workerSettingsFixture(f);
      const conflictBeforeInterrupt =
        mode === "after-ack-same-write" || mode === "after-ack-separate";
      if (mode === "after-ack-separate") writeFileSync(release, "");
      if (conflictBeforeInterrupt) {
        await vi.waitFor(() => expect(foreignFrame()).toBeGreaterThan(ackOrder!));
      }
      expect(await f.live()).toMatchObject({ status: "running", turnId, stopEnabled: true });
      const beforeRestart = readFrames().length;
      const restart = await call("worker_restart");
      const restarts = lead.status(leadId)?.records.filter(({ kind }) => kind === "restart") ?? [];
      const ownershipIndex = ownership.mock.calls.findIndex(([id]) => id === turnId);
      const ownershipOrder = ownership.mock.invocationCallOrder[ownershipIndex];
      expect(ownershipOrder).toBeDefined();
      expect(receipt(requestId)).toMatchObject({ status: "accepted" });

      const interrupt = { method: "turn/interrupt", params: { threadId: nativeId, turnId } };
      if (conflictBeforeInterrupt) {
        expect(foreignFrame()).toBeLessThan(ownershipOrder!);
        expect(writes(beforeRestart)).toEqual([]);
        expect(restarts).toHaveLength(0);
        expect(restart).toMatchObject({ accepted: false, reason: "model-unverified" });
        const beforeStop = readFrames().length;
        expect(await f.send({ operation: "stop", turnId })).toMatchObject({ accepted: true });
        expect(writes(beforeStop)).toEqual([interrupt]);
      } else if (mode === "interrupted") {
        expect(foreignFrame()).toBeGreaterThan(ownershipOrder!);
        expect(writes(beforeRestart)).toEqual([interrupt]);
        expect(restarts).toHaveLength(1);
        expect(restart).toMatchObject({
          accepted: false,
          outcome: "unknown",
          reason: "control-outcome-unconfirmed",
        });
        expect(restarts[0]?.requestId).toBe(restart.requestId);
        expect(receipt(restart.requestId)).toMatchObject({
          status: "unknown",
          operation: "worker-restart",
        });
        const beforeRetry = readFrames().length;
        expect(await call("worker_restart")).toMatchObject({
          accepted: false,
          requestId: restart.requestId,
        });
        expect(writes(beforeRetry)).toEqual([]);
      } else {
        expect(writes(beforeRestart)).toEqual([
          interrupt,
          { method: "thread/resume", params: expect.objectContaining({ threadId: nativeId }) },
        ]);
        expect(restarts).toHaveLength(1);
        expect(restart).toMatchObject({ accepted: true, controlOutcome: "accepted" });
        expect(restarts[0]?.requestId).toBe(restart.requestId);
        expect(receipt(restart.requestId)).toMatchObject({
          status: "accepted",
          operation: "worker-restart",
        });
      }
    },
  );

  it.each([
    ["same-client before restart", false],
    ["same-client at interrupt", false],
    ["foreign-client", true],
    ["foreign-thread", true],
    ["routed effort withdrawn", false],
    ["routed service tier withdrawn", false],
    ["routed model omitted without prior success", false],
    ["routed model omitted with prior success", true],
    ["routed combination retained", true],
  ] as const)(
    "requires current attribution and original catalog evidence before Worker transfer (%s)",
    async (scenario, transferable) => {
      const f = fixture(true);
      f.setServerUserAgent("agentkib/0.167.0 (Mac OS 26.0.0; arm64) fixture");
      const account = chatgptAccount("account-a", "restart-workspace");
      const catalog = { ...listedCodexModel("model-a"), serviceTiers: [{ id: "priority" }] };
      f.setModels([catalog]);
      f.setPolicyReply({ reasoningEffort: "low", serviceTier: "priority" });
      const requestId = randomUUID();
      const turnId = randomUUID();
      const otherTurn = randomUUID();
      const firstTurn = randomUUID();
      const firstRequestId = randomUUID();
      const priorSuccess = scenario === "routed model omitted with prior success";
      const userMessage = (clientId: string) => ({
        id: randomUUID(),
        type: "userMessage",
        clientId,
        content: [{ type: "text", text: "Worker input" }],
      });
      f.intercept((method, params, server) => {
        if (method === "account/read") return account;
        if (method === "turn/start") {
          const first = priorSuccess && params.clientUserMessageId === firstRequestId;
          return {
            turn: {
              id: first ? firstTurn : turnId,
              status: "inProgress",
              items: [userMessage(first ? firstRequestId : requestId)],
            },
          };
        }
        if (method === "turn/interrupt") {
          server.complete({ id: params.turnId, status: "interrupted" });
          return {};
        }
      });
      if (priorSuccess) {
        expect(await f.send({ requestId: firstRequestId })).toMatchObject({ accepted: true });
        f.servers.at(-1)!.complete({ id: firstTurn, status: "completed" });
        expect(await f.live()).toMatchObject({ status: "idle" });
      }
      expect(await f.send({ requestId })).toMatchObject({ accepted: true });
      const { call, deviceId, lead, leadId } = await workerSettingsFixture(f);
      const notifyRelatedTerminal = () =>
        f.servers.at(-1)!.emit("notification", {
          method: "turn/completed",
          params: {
            threadId: scenario === "foreign-thread" ? randomUUID() : nativeId,
            turn: {
              id: otherTurn,
              status: "completed",
              items: [userMessage(scenario === "foreign-client" ? randomUUID() : requestId)],
            },
          },
        });
      let reachedInterrupt = false;
      if (scenario === "same-client at interrupt") {
        f.beforeNativeDispatch((method) => {
          if (method !== "turn/interrupt" || reachedInterrupt) return;
          reachedInterrupt = true;
          notifyRelatedTerminal();
        });
      } else if (!scenario.startsWith("routed")) {
        notifyRelatedTerminal();
      }
      if (scenario === "routed effort withdrawn")
        f.setModels([
          {
            ...catalog,
            defaultReasoningEffort: "high",
            supportedReasoningEfforts: [{ reasoningEffort: "high" }],
          },
        ]);
      if (scenario === "routed service tier withdrawn") f.setModels([listedCodexModel("model-a")]);
      if (scenario.startsWith("routed model omitted")) f.setModels([listedCodexModel("model-b")]);
      if (scenario.startsWith("routed")) {
        const settings = await call("worker_settings");
        expect(settings).toMatchObject({
          settings: { nextTurnModelAvailability: { available: transferable } },
        });
      }
      expect(await f.live()).toMatchObject({ status: "running", turnId, stopEnabled: true });
      const beforeRestart = f.requests.length;
      const restart = await call("worker_restart");
      if (scenario === "same-client at interrupt") expect(reachedInterrupt).toBe(true);
      expect(readControlReceipt(f.root, { requestId, deviceId })).toMatchObject({
        status: "accepted",
      });
      const writes = (since: number) =>
        f.requests
          .slice(since)
          .filter(({ method }) => ["turn/interrupt", "thread/resume"].includes(method));
      const interrupt = { method: "turn/interrupt", params: { threadId: nativeId, turnId } };
      expect(writes(beforeRestart)).toEqual(
        transferable
          ? [
              interrupt,
              {
                method: "thread/resume",
                params: expect.objectContaining({ threadId: nativeId }),
              },
            ]
          : [],
      );
      expect(restart).toMatchObject(
        transferable
          ? { accepted: true, controlOutcome: "accepted" }
          : { accepted: false, controlOutcome: "not-dispatched", reason: "model-unverified" },
      );
      expect(
        lead.status(leadId)?.records.filter(({ kind }) => kind === "restart") ?? [],
      ).toHaveLength(transferable ? 1 : 0);
      if (transferable) return;

      const live = await f.live();
      expect(live).toMatchObject({ status: "running", turnId, stopEnabled: true });
      const beforeStop = f.requests.length;
      expect(await f.sendWithState(live, { operation: "stop", turnId })).toMatchObject({
        accepted: true,
      });
      expect(writes(beforeStop)).toEqual([interrupt]);
    },
  );

  it.each(["unchanged", "other-thread", "conflicting", "completed-replacement"] as const)(
    "checks current-turn position again at the actual steer write (%s)",
    async (scenario) => {
      const f = fixture(true);
      expect(await f.send()).toMatchObject({ accepted: true });
      const live = await f.live();
      expect(live).toMatchObject({ turnId: "new-turn", status: "running" });
      const replacement = randomUUID();
      let reached = false;
      f.beforeNativeDispatch((method, server) => {
        if (method !== "turn/steer") return;
        reached = true;
        if (scenario === "unchanged") return;
        if (scenario === "completed-replacement") server.complete();
        server.emit("notification", {
          method: "turn/started",
          params: {
            threadId: scenario === "other-thread" ? randomUUID() : nativeId,
            turn: { id: replacement, status: "inProgress" },
          },
        });
        if (scenario === "completed-replacement") server.complete({ id: replacement });
      });
      const requestId = randomUUID();
      const before = f.requests.length;
      const result = await f.sendWithState(live, {
        operation: "steer",
        turnId: live.turnId,
        requestId,
      });
      expect(reached).toBe(true);
      const allowed = scenario === "unchanged" || scenario === "other-thread";
      expect(f.requests.slice(before).filter(({ method }) => method === "turn/steer")).toEqual(
        allowed
          ? [
              {
                method: "turn/steer",
                params: expect.objectContaining({
                  expectedTurnId: live.turnId,
                  clientUserMessageId: requestId,
                }),
              },
            ]
          : [],
      );
      expect(result).toMatchObject(
        allowed
          ? { accepted: true }
          : {
              accepted: false,
              controlOutcome: "not-dispatched",
              reason: "model-unverified",
            },
      );
      expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
        status: allowed ? "accepted" : "not-dispatched",
      });
    },
  );

  it.each([
    "before-reply",
    "during-read",
    "after-attach",
    "same",
    "closed",
    "after-terminal",
    "other-thread",
    "single",
  ] as const)(
    "merges cold resume occupancy with newer native notifications (%s)",
    async (evidence) => {
      const f = fixture(true);
      f.setServerUserAgent("agentkib/0.167.0 (Mac OS 26.0.0; arm64) fixture");
      const initial = randomUUID();
      const later = randomUUID();
      const started = (id: string, threadId = nativeId) => ({
        method: "turn/started",
        params: { threadId, turn: { id, status: "inProgress" } },
      });
      f.setPolicyReply({
        thread: {
          id: nativeId,
          cwd: f.workspace,
          status: { type: "active", activeFlags: [] },
          turns: [],
        },
        initialTurnsPage: {
          data: [
            {
              id: initial,
              status: evidence === "closed" ? "completed" : "inProgress",
              itemsView: "full",
              items: [],
            },
          ],
          nextCursor: null,
        },
      });
      f.intercept((method, params, server) => {
        if (method === "thread/resume" && evidence === "before-reply")
          server.emit("notification", started(later));
        if (method === "thread/queue/list") {
          if (evidence === "after-terminal") server.complete({ id: initial });
          if (
            ["during-read", "closed", "after-terminal", "same", "other-thread"].includes(evidence)
          )
            server.emit(
              "notification",
              started(
                evidence === "same" ? initial : later,
                evidence === "other-thread" ? forkId : nativeId,
              ),
            );
          return { data: [], nextCursor: null };
        }
        if (method === "turn/steer") return { turnId: params.expectedTurnId };
      });
      const original = randomUUID();
      expect(await f.send({ requestId: original })).toMatchObject({ accepted: false });
      expect(f.requests.filter(({ method }) => method === "turn/start")).toEqual([]);
      if (evidence === "after-attach") f.servers.at(-1)!.emit("notification", started(later));
      const latest = ["same", "other-thread", "single"].includes(evidence) ? initial : later;
      const live = await f.live();
      expect(live).toMatchObject({ status: "running", turnId: latest });
      const requestId = randomUUID();
      const blocked = ["before-reply", "during-read", "after-attach"].includes(evidence);
      expect(
        await f.sendWithState(live, { operation: "steer", turnId: latest, requestId }),
      ).toMatchObject(
        blocked ? { accepted: false, reason: "model-unverified" } : { accepted: true },
      );
      expect(f.requests.filter(({ method }) => method === "turn/steer")).toEqual(
        blocked
          ? []
          : [
              {
                method: "turn/steer",
                params: expect.objectContaining({
                  expectedTurnId: latest,
                  clientUserMessageId: requestId,
                }),
              },
            ],
      );
    },
  );

  it.each(["missing", "stream", "history", "both"] as const)(
    "clears the real Worker write gate only after exact native completion (%s)",
    async (evidence) => {
      const f = fixture(true);
      const provider = f.web.codexSessionProvider() as CodexSessionProvider;
      const sessionId = f.summary.id;
      const firstTurn = randomUUID();
      const nextTurn = randomUUID();
      const firstId = randomUUID();
      f.intercept((method, params, server) => {
        if (method !== "turn/start") return;
        const id = params.clientUserMessageId === firstId ? firstTurn : nextTurn;
        server.emit("notification", {
          method: "turn/started",
          params: { threadId: nativeId, turn: { id, status: "inProgress", items: [] } },
        });
        return { turn: { id, status: "inProgress", items: [] } };
      });
      expect(await f.send({ requestId: firstId })).toMatchObject({ accepted: true });
      const server = f.servers.at(-1)!;
      expect(await provider.workerLive(sessionId, false)).toMatchObject({
        status: "running",
        turnId: firstTurn,
      });
      if (evidence === "history" || evidence === "both") {
        const now = Date.now();
        const rows = [
          {
            timestamp: new Date(now - 2000).toISOString(),
            type: "session_meta",
            payload: { id: nativeId, cwd: f.workspace, source: "cli" },
          },
          {
            timestamp: new Date(now - 1000).toISOString(),
            type: "event_msg",
            payload: { type: "task_started", turn_id: firstTurn },
          },
          {
            timestamp: new Date(now).toISOString(),
            type: "event_msg",
            payload: {
              type: "task_complete",
              turn_id: firstTurn,
              last_agent_message: "Verified completion",
            },
          },
        ];
        writeFileSync(
          f.compressedTranscript.slice(0, -4),
          rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
        );
      }
      if (evidence === "stream") server.complete({ id: firstTurn });
      const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 20_001);
      const finished = evidence !== "missing";
      try {
        expect(await provider.workerLive(sessionId, false)).toMatchObject(
          finished ? { status: "idle", turnId: null } : { status: "running", turnId: firstTurn },
        );
      } finally {
        clock.mockRestore();
      }
      if (evidence === "both") server.complete({ id: firstTurn });
      const retryId = randomUUID();
      expect(await f.send({ requestId: retryId })).toMatchObject({ accepted: finished });
      expect(
        f.requests
          .filter(({ method }) => method === "turn/start")
          .map(({ params }) => params.clientUserMessageId),
      ).toEqual(finished ? [firstId, retryId] : [firstId]);
      expect(f.servers.at(-1)).toBe(server);
    },
  );

  it("keeps the first cold account change when the catalog fence sees the original account again", async () => {
    const f = fixture();
    const original = chatgptAccount("account-a");
    f.intercept((method) => (method === "account/read" ? original : undefined));
    expect(await f.send()).toMatchObject({ accepted: true });
    f.servers.at(-1)!.complete();
    await f.live();
    const { call } = await workerSettingsFixture(f, true);
    await f.web.managedLifecycle({
      operation: "release",
      sessionId: f.summary.id,
      deviceId: "fixture",
      requestId: randomUUID(),
    });
    const accounts = [chatgptAccount("account-b"), original];
    f.intercept((method) =>
      method === "account/read" ? (accounts.shift() ?? original) : undefined,
    );
    const begin = f.methods.length;
    for (let attempt = 0; attempt < 2; attempt++)
      expect(await call("worker_send", { text: "Keep the original draft" })).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
      });
    expect(f.methods.slice(begin)).not.toContain("thread/resume");
    expect(f.methods.slice(begin)).not.toContain("turn/start");
  });

  it("checks the current standard catalog before a Project Agent can send with a saved model", async () => {
    const f = fixture();
    expect(await f.send()).toMatchObject({ accepted: true });
    f.servers.at(-1)!.complete();
    expect(await f.live()).toMatchObject({ status: "idle" });
    const { call } = await workerSettingsFixture(f, true);
    f.intercept((method) =>
      method === "account/read"
        ? chatgptAccount("worker-account-b")
        : method === "model/list"
          ? { data: [listedCodexModel("model-b")], nextCursor: null }
          : undefined,
    );
    expect(await call("worker_settings")).toMatchObject({
      settings: {
        model: { id: "model-a" },
        nextTurnModelAvailability: { available: false, reason: "model-unverified" },
      },
      options: { models: [{ id: "model-b" }] },
    });
    const frames = () => f.requests.filter(({ method }) => method === "turn/start");
    const send = () => call("worker_send", { title: "Review", text: "Keep the Worker draft" });
    expect(await send()).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
    expect(frames()).toHaveLength(1);
    expect(await call("worker_settings", { modelId: "model-b" })).toMatchObject({ accepted: true });
    expect(await send()).toMatchObject({ accepted: true });
    expect(frames()).toHaveLength(2);
    expect(frames().at(-1)?.params).toMatchObject({ model: "model-b" });
  });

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
      expect(f.methods.filter((method) => method === "model/list")).toHaveLength(catalogReads + 2);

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
      const afterResume = method === "thread/queue/list";
      expect(await f.send()).toMatchObject({
        accepted: false,
        controlOutcome: afterResume ? "unknown" : "not-dispatched",
      });
      expect(f.methods).toContain(method);
      expect(f.methods.filter((name) => name === "thread/resume")).toHaveLength(
        Number(afterResume),
      );
      expect(f.methods).not.toContain("turn/start");
      expect(readUnknownManagedCommands(f.root, f.summary.id)).toHaveLength(Number(afterResume));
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
      if (accountMode === "external")
        f.intercept((method) =>
          method === "account/read" ? { account: null, requiresOpenaiAuth: false } : undefined,
        );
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
      seedSerialQueueFixture(store, stateKey!, (state) => {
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

  it("delivers the native person-stop pause through the desktop queue route", async () => {
    const { f, sessionId, itemId } = await pausedHostQueue();
    const request = async (input: unknown) => {
      const operation = (input as { operation: string }).operation;
      if (operation === "catalog") return { sessions: [f.summary] };
      if (operation === "live") return f.live();
      if (operation === "queue-list") return f.web.managedQueueList({ operation, sessionId });
      throw new Error(operation);
    };
    const service = new WebAccessService({
      dataDir: f.root,
      staticDir: f.root,
      runtimeRequest: request,
      managedRequest: request,
      workspaceRequest: async () => [{ id: "workspace", name: "Workspace", path: f.workspace }],
      verifiedCodex: true,
      verifiedExperimental: true,
    });
    await service.initialize();
    try {
      expect(
        await service.localRequest(`/codex/queue?sessionId=${encodeURIComponent(sessionId)}`),
      ).toMatchObject({
        status: 200,
        body: {
          sessionId,
          paused: true,
          requiresResume: true,
          reason: "cancelled",
          data: [{ id: itemId, text: "Retained input" }],
        },
      });
    } finally {
      await service.shutdown();
    }
  });

  it.each(["queue text", "managed archive"] as const)(
    "discards a paused queue after a committed %s change even when the value was restored",
    async (change) => {
      const { f, sessionId, itemId } = await pausedHostQueue();
      const bootId = String((await f.live()).runtimeBootId);
      const store = new ClaudeHostStateStore(f.root, bootId, { workerSessionId: () => sessionId });
      const [queueKey] = store.keysWithPrefix(`serial-session-queue:${sessionId}:`);
      expect(queueKey).toBeDefined();
      const entered = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<unknown>();
      f.intercept((method) => {
        if (method !== "thread/queue/list") return;
        entered.resolve();
        return reply.promise;
      });
      const read = () => f.web.managedQueueList({ operation: "queue-list", sessionId });
      const pending = read();
      try {
        await entered.promise;
        if (change === "queue text") {
          const original = store.peek(queueKey!)!.work.find(({ id }) => id === itemId)!.input;
          const edit = (input: unknown) => {
            seedSerialQueueFixture(store, queueKey!, (state) => {
              state.work.find(({ id }) => id === itemId)!.input = input;
            });
            queueReadFactsChanged(f.root, "queue", [sessionId]);
          };
          edit([{ type: "text", text: "Edited while reading" }]);
          edit(original);
          expect(store.peek(queueKey!)!.work.find(({ id }) => id === itemId)!.input).toEqual(
            original,
          );
        } else {
          const record = readManagedRecord(f.root, sessionId)!;
          saveManagedRecord(f.root, { ...record, archived: true });
          saveManagedRecord(f.root, record);
        }
      } finally {
        reply.resolve({ data: [], nextCursor: null });
      }
      await expect(pending).rejects.toThrow("session-unavailable");
      f.intercept(() => undefined);
      expect(await read()).toMatchObject({ paused: true, data: [{ id: itemId }] });
      expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
    },
  );

  it.each(["reply", "native failure", "replaced directory", "missing directory"] as const)(
    "discards a paused host queue across an in-flight HOME change (%s)",
    async (outcome) => {
      const { f, sessionId, itemId } = await pausedHostQueue();
      const read = () => f.web.managedQueueList({ operation: "queue-list", sessionId });
      const alternate = path.join(f.root, "alternate-home");
      const selected = path.join(f.root, "selected-home");
      mkdirSync(alternate);
      symlinkSync(f.home, selected, "junction");
      vi.spyOn(f.readers, "codexHome").mockReturnValue(selected);
      const entered = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<unknown>();
      f.intercept((method) => {
        if (method !== "thread/queue/list") return;
        entered.resolve();
        return reply.promise;
      });
      const pending = read();
      await entered.promise;
      let changed: string;
      if (outcome === "replaced directory") {
        changed = f.home;
        renameSync(f.home, path.join(f.root, "original-home"));
        mkdirSync(f.home);
      } else {
        changed = selected;
        unlinkSync(selected);
        if (outcome !== "missing directory") symlinkSync(alternate, selected, "junction");
      }
      try {
        if (outcome === "native failure") reply.reject(new Error("synthetic native list failure"));
        else reply.resolve({ data: [{ id: "old-native-item" }], nextCursor: null });
        const reason =
          outcome === "missing directory" ? "codex-home-unavailable" : "codex-home-changed";
        await expect(pending).rejects.toThrow(reason);
      } finally {
        if (outcome === "replaced directory") {
          rmSync(changed, { recursive: true });
          renameSync(path.join(f.root, "original-home"), f.home);
        } else {
          if (outcome !== "missing directory") unlinkSync(changed);
          symlinkSync(f.home, changed, "junction");
        }
      }
      f.intercept(() => undefined);
      expect(await read()).toMatchObject({ paused: true, data: [{ id: itemId }] });
      expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
    },
  );

  it("does not read a paused host queue under a different Codex home", async () => {
    const { f, sessionId, itemId } = await pausedHostQueue();
    const read = () => f.web.managedQueueList({ operation: "queue-list", sessionId });
    const original = readManagedRecord(f.root, sessionId);
    const nextHome = path.join(f.root, "another-codex-home");
    mkdirSync(nextHome);
    const home = vi.spyOn(f.readers, "codexHome").mockReturnValue(nextHome);
    const methods = [...f.methods];
    await expect(read()).rejects.toThrow(/^codex-home-changed$/);
    expect(f.methods).toEqual(methods);
    expect(readManagedRecord(f.root, sessionId)).toEqual(original);
    home.mockRestore();
    expect(await read()).toMatchObject({ paused: true, data: [{ id: itemId }] });
  });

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

      const current = () =>
        web.request({ operation: "live", sessionId, experimentalEnabled: true });
      if (transition === "host restart") {
        const persisted = await current();
        expect(
          await web.managedControl({
            operation: "settings",
            sessionId,
            requestId: randomUUID(),
            deviceId: "fixture",
            runtimeBootId: persisted.runtimeBootId,
            expectedRevision: persisted.revision,
            experimentalEnabled: true,
            model: "model-a",
          }),
        ).toMatchObject({ accepted: true });
      }
      const live = await current();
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
      if (scenario === "unchanged") await confirmCodexModel(web, f.summary.id);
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
    // A later delivery rechecks the account even when its model list is still fresh.
    expect(f.servers).toHaveLength(2);
    expect(f.servers.every((server) => server.closed)).toBe(true);
    expect(f.methods.filter((method) => method === "account/read")).toHaveLength(4);
    expect(f.methods.filter((method) => method === "model/list")).toHaveLength(2);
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

describe("Codex local in-place registration", () => {
  const timestamp = new Date("2026-10-08T09:10:00Z");
  const createdAt = new Date("2026-10-07T09:10:00Z");
  const addNativeTimes = (f: ReturnType<typeof fixture>) => {
    const nativeDb = new DatabaseSync(path.join(f.home, "state_5.sqlite"));
    try {
      nativeDb.exec("ALTER TABLE threads ADD COLUMN created_at_ms INTEGER");
      nativeDb.exec("ALTER TABLE threads ADD COLUMN updated_at_ms INTEGER");
      nativeDb
        .prepare("UPDATE threads SET created_at_ms=?, updated_at_ms=?")
        .run(createdAt.getTime(), timestamp.getTime());
    } finally {
      nativeDb.close();
    }
  };

  it("registers the native identity once with no process, changed transcript or L1 activity", async () => {
    const f = fixture(true);
    const transcript = f.compressedTranscript;
    utimesSync(transcript, timestamp, timestamp);
    addNativeTimes(f);
    const original = readFileSync(transcript);
    const initialTime = (await f.readers.resolve(f.summary.id)).native.updated_at;
    expect(Date.parse(initialTime!)).toBe(timestamp.getTime());
    const provider = f.web.codexSessionProvider();
    const [first, again] = await Promise.all([
      provider.registerInPlace(f.summary.id, "workspace"),
      provider.registerInPlace(f.summary.id, "workspace"),
    ]);
    expect(first).toEqual({ sessionId: f.summary.id, updatedAt: initialTime });
    expect(again).toEqual(first);
    expect(readManagedRecord(f.root, f.summary.id)).toMatchObject({
      id: f.summary.id,
      native_id: nativeId,
      adopted: true,
      released: false,
      created_at: expect.stringMatching(/^2026-10-07T09:10:00/),
    });
    expect(readFileSync(transcript)).toEqual(original);
    expect(statSync(transcript).mtimeMs).toBe(timestamp.getTime());
    expect(
      withManagedLedgerReader(f.root, (database) =>
        database
          .prepare("SELECT 1 FROM sqlite_master WHERE name='managed_session_activity_v1'")
          .get(),
      ),
    ).toBeUndefined();
    expect(f.version).not.toHaveBeenCalled();
    expect(f.servers).toEqual([]);
    expect(f.follower).not.toHaveBeenCalled();
  });

  it("refuses a different workspace and a proven external writer without registering", async () => {
    const f = fixture(true);
    addNativeTimes(f);
    const provider = f.web.codexSessionProvider();
    await expect(provider.registerInPlace(f.summary.id, "different")).rejects.toThrow(
      "session-workspace-mismatch",
    );
    const writerLocks = path.join(f.home, "thread-writer-locks");
    mkdirSync(writerLocks);
    const release = acquirePortableFileLease(path.join(writerLocks, nativeId + ".lock"));
    try {
      await expect(provider.registerInPlace(f.summary.id, "workspace")).rejects.toThrow(
        "codex-owner-busy",
      );
    } finally {
      release();
    }
    expect(readManagedRecord(f.root, f.summary.id)).toBeNull();
    expect(f.servers).toEqual([]);
    expect(f.follower).not.toHaveBeenCalled();
  });

  it("leaves an existing owner of the same native ID intact", async () => {
    const f = fixture(true);
    addNativeTimes(f);
    saveManagedRecord(f.root, { id: "other-owner", native_id: nativeId, released: false });
    await expect(
      f.web.codexSessionProvider().registerInPlace(f.summary.id, "workspace"),
    ).rejects.toThrow("session-not-adoptable");
    expect(readManagedRecord(f.root, f.summary.id)).toBeNull();
    expect(readManagedRecord(f.root, "other-owner")?.native_id).toBe(nativeId);
    expect(f.servers).toEqual([]);
  });
});

describe("Codex Plan mode", () => {
  it.each([
    [false, "complete"],
    [true, "complete"],
    [false, "incomplete"],
    [true, "incomplete"],
    [false, "denied"],
    [true, "denied"],
  ] as const)(
    "distinguishes missing settings evidence (resident %s, %s)",
    async (resident, catalog) => {
      const f = fixture();
      expect(await f.send()).toMatchObject({ accepted: true });
      f.servers.at(-1)!.complete();
      expect(await f.live()).toMatchObject({ status: "idle" });
      if (catalog === "denied") {
        f.intercept((method) =>
          method === "turn/start"
            ? new CodexAppServerError({ code: 400, message: "model_not_in_accessible_catalog" })
            : undefined,
        );
        expect(await f.send()).toMatchObject({ accepted: false, reason: "account-restricted" });
      }
      if (!resident)
        expect(
          await f.web.managedLifecycle({
            operation: "release",
            sessionId: f.summary.id,
            deviceId: "fixture",
            requestId: randomUUID(),
          }),
        ).toMatchObject({ accepted: true });
      f.intercept((method) =>
        method === "model/list"
          ? {
              data: [listedCodexModel("model-b")],
              nextCursor: catalog === "complete" ? null : "next-page",
            }
          : undefined,
      );
      const start = f.requests.length;
      const requestId = randomUUID();
      expect(await f.send({ operation: "settings", model: "model-a", requestId })).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason:
          catalog === "denied"
            ? "account-restricted"
            : catalog === "incomplete"
              ? "model-unverified"
              : "unsupported-model",
      });
      expect(
        f.requests
          .slice(start)
          .filter(({ method }) =>
            ["thread/resume", "thread/settings/update", "turn/start"].includes(method),
          ),
      ).toEqual([]);
      expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
        status: "not-dispatched",
      });
    },
  );
  it.each(["stable", "changed"] as const)(
    "revalidates attachment configuration at the native write boundary (%s)",
    async (configuration) => {
      const f = fixture();
      const requestId = randomUUID();
      let reachedBoundary = 0;
      f.beforeNativeDispatch((method) => {
        if (method === "thread/resume") {
          reachedBoundary++;
          if (configuration === "changed")
            writeFileSync(path.join(f.home, "config.toml"), 'model = "model-b"\n');
        }
        return undefined;
      });
      const result = await f.send({ requestId });
      const stable = configuration === "stable";
      expect(reachedBoundary).toBe(1);
      expect(
        f.methods.filter((method) => method === "thread/resume" || method === "turn/start"),
      ).toEqual(stable ? ["thread/resume", "turn/start"] : []);
      expect(result).toMatchObject(
        stable
          ? { accepted: true }
          : {
              accepted: false,
              controlOutcome: "not-dispatched",
              reason: "model-unverified",
            },
      );
    },
  );

  it.each(["stable", "before-preflight", "during-catalog"] as const)(
    "revalidates Plan support before the direct turn is written (%s)",
    async (stage) => {
      const f = fixture();
      expect(await f.send()).toMatchObject({ accepted: true });
      f.servers.at(-1)!.complete();
      expect(await f.live()).toMatchObject({ status: "idle" });
      expect(await f.send({ operation: "settings", mode: "plan" })).toMatchObject({
        accepted: true,
      });
      if (stage === "before-preflight") f.setCollaborationModes({ data: [] });
      if (stage === "during-catalog") {
        f.intercept((method) => {
          if (method === "model/list") f.setCollaborationModes({ data: [] });
        });
      }
      const start = f.requests.length;
      const response = await f.send();
      const methods = f.requests.slice(start).map(({ method }) => method);
      const stable = stage === "stable";
      expect(methods.filter((method) => method === "turn/start")).toHaveLength(stable ? 1 : 0);
      expect(response).toMatchObject(
        stable
          ? { accepted: true }
          : {
              accepted: false,
              controlOutcome: "not-dispatched",
            },
      );
      if (!stable)
        expect(methods.filter((method) => method === "collaborationMode/list")).toHaveLength(
          stage === "before-preflight" ? 1 : 2,
        );
    },
  );
  it.each([
    ["send", "same"],
    ["send", "switched"],
    ["send", "reselected"],
    ["compact", "same"],
    ["compact", "switched"],
    ["compact", "reselected"],
  ] as const)(
    "r7 first import keeps a saved model tied to the choosing account for %s (%s)",
    async (operation, identity) => {
      const f = fixture();
      let account = chatgptAccount("account-a", "same-workspace");
      f.intercept((method) => (method === "account/read" ? account : undefined));
      f.setModels([listedCodexModel("model-a"), listedCodexModel("model-b", false)]);
      expect(await control(f, "settings", { model: "model-b" })).toMatchObject({ accepted: true });
      if (identity !== "same") account = chatgptAccount("account-b", "same-workspace");
      if (identity === "reselected")
        expect(await control(f, "settings", { model: "model-b" })).toMatchObject({
          accepted: true,
        });
      const from = f.requests.length;
      const result = await control(f, operation);
      const frames = f.requests
        .slice(from)
        .filter(({ method }) =>
          ["thread/resume", "turn/start", "thread/compact/start"].includes(method),
        );
      if (identity === "switched") {
        expect(result).toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: "model-unverified",
        });
        expect(frames).toEqual([]);
      } else {
        expect(result).toMatchObject({ accepted: true });
        expect(frames[0]).toMatchObject({ method: "thread/resume", params: { model: "model-b" } });
        expect(frames.map(({ method }) => method)).toEqual([
          "thread/resume",
          operation === "send" ? "turn/start" : "thread/compact/start",
        ]);
      }
    },
  );

  it.each(["send", "compact", "resume"] as const)(
    "r7 %s keeps the original attach outcome when native settings conflict",
    async (operation) => {
      for (const difference of [
        "matching",
        "model",
        "effort",
        "tier",
        "wrong-thread",
        "missing-thread",
      ]) {
        const f = fixture();
        const account = chatgptAccount("account-a");
        f.intercept((method) => (method === "account/read" ? account : undefined));
        f.setModels([{ ...listedCodexModel("model-a"), serviceTiers: [{ id: "priority" }] }]);
        f.setPolicyReply({ reasoningEffort: "low", serviceTier: "priority" });
        expect(await f.send()).toMatchObject({ accepted: true });
        f.servers.at(-1)!.complete({ status: "failed" });
        expect(await f.live()).toMatchObject({ status: "idle" });
        await f.web.managedLifecycle({
          operation: "release",
          sessionId: f.summary.id,
          requestId: randomUUID(),
          deviceId: "fixture",
        });
        f.setPolicyReply({
          reasoningEffort: "low",
          serviceTier: difference === "tier" ? null : "priority",
          ...(difference === "wrong-thread" && {
            thread: { id: forkId, cwd: f.workspace, status: { type: "idle" }, turns: [] },
          }),
          ...(difference === "missing-thread" && { thread: undefined }),
          collaborationMode: {
            mode: "default",
            settings: {
              model: difference === "model" ? "model-b" : "model-a",
              reasoning_effort: difference === "effort" ? "high" : "low",
            },
          },
        });
        const live = await f.live();
        const request = {
          operation,
          sessionId: f.summary.id,
          requestId: randomUUID(),
          deviceId: "fixture",
          runtimeBootId: live.runtimeBootId,
          expectedRevision: live.revision,
          experimentalEnabled: true,
          ...(operation === "send" && { text: "Continue the same task" }),
        };
        const run = () =>
          operation === "resume" ? f.web.managedResume(request) : f.web.managedControl(request);
        const from = f.requests.length;
        const result = await run();
        const frames = () =>
          f.requests
            .slice(from)
            .map(({ method }) => method)
            .filter((method) =>
              ["thread/resume", "thread/compact/start", "turn/start"].includes(method),
            );
        if (difference === "matching") {
          expect(result).toMatchObject({ accepted: true });
          expect(frames()).toEqual(
            operation === "resume"
              ? ["thread/resume"]
              : ["thread/resume", operation === "send" ? "turn/start" : "thread/compact/start"],
          );
        } else {
          expect(result).toMatchObject({
            accepted: false,
            controlOutcome: "unknown",
            reason: "control-outcome-unconfirmed",
          });
          expect(await run()).toMatchObject({ accepted: false, controlOutcome: "unknown" });
          expect(
            readControlReceipt(f.root, {
              requestId: request.requestId,
              deviceId: request.deviceId,
            }),
          ).toMatchObject({
            found: true,
            status: "unknown",
            requestId: request.requestId,
          });
          expect(frames()).toEqual(["thread/resume"]);
        }
      }
    },
  );

  it.each(["send", "compact"] as const)(
    "r8 keeps an explicit native refusal separate from an unconfirmed %s attachment",
    async (operation) => {
      const f = fixture();
      const denied = new CodexAppServerError({ code: -32602, message: "Invalid parameters" });
      f.setFailure(denied);
      const live = await f.live();
      const requestId = randomUUID();
      const request = {
        operation,
        sessionId: f.summary.id,
        requestId,
        deviceId: "fixture",
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        ...(operation === "send" && { text: "Continue after checking the attachment" }),
      };
      const from = f.methods.length;
      for (let i = 0; i < 2; i++)
        expect(await f.web.managedControl(request)).toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
        });
      expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
        status: "not-dispatched",
      });
      expect(
        f.methods
          .slice(from)
          .filter((method) =>
            ["thread/resume", "turn/start", "thread/compact/start"].includes(method),
          ),
      ).toEqual(["thread/resume"]);
    },
  );

  it.each([
    "matching",
    "model",
    "effort",
    "camel-effort",
    "wrong-thread",
    "partial-policy",
    "late",
    "restored",
  ] as const)(
    "r8 uses the latest native mode evidence for a current turn (%s)",
    async (variant) => {
      const f = fixture();
      f.setModels([listedCodexModel("model-a"), listedCodexModel("model-b", false)]);
      f.setPolicyReply({ reasoningEffort: "low" });
      expect(await f.send()).toMatchObject({ accepted: true });
      const server = f.servers.at(-1)!;
      const { native_settings } = readManagedRecord(f.root, f.summary.id)!;
      const notify = (value: typeof variant) =>
        server.emit("notification", {
          method: "thread/settings/updated",
          params: {
            threadId: value === "wrong-thread" ? forkId : nativeId,
            threadSettings: {
              ...native_settings,
              collaborationMode: {
                mode: "default",
                settings: {
                  model: ["model", "late", "wrong-thread"].includes(value) ? "model-b" : "model-a",
                  reasoning_effort: value === "effort" ? "high" : "low",
                  ...(value === "camel-effort" && { reasoningEffort: "high" }),
                },
              },
            },
          },
        });
      if (variant === "late") {
        f.beforeNativeDispatch((method) => {
          if (method === "turn/steer") notify(variant);
          return undefined;
        });
      } else if (variant === "restored") {
        notify("model");
        const off = f.methods.length;
        await f.live();
        expect(await f.send({ operation: "steer", turnId: "new-turn" })).toMatchObject({
          reason: "model-unverified",
        });
        expect(f.methods.slice(off)).not.toContain("turn/steer");
        notify("matching");
      } else if (variant === "partial-policy") {
        server.emit("notification", {
          method: "thread/settings/updated",
          params: { threadId: nativeId, threadSettings: { approvalPolicy: "on-request" } },
        });
      } else notify(variant);
      const live = await f.live();
      const from = f.methods.length;
      const allowed = ["matching", "wrong-thread", "partial-policy", "restored"].includes(variant);
      expect(await f.sendWithState(live, { operation: "steer", turnId: "new-turn" })).toMatchObject(
        allowed
          ? { accepted: true }
          : { accepted: false, reason: "model-unverified", controlOutcome: "not-dispatched" },
      );
      expect(f.methods.slice(from).filter((method) => method === "turn/steer")).toHaveLength(
        allowed ? 1 : 0,
      );
    },
  );

  it.each(["rejected", "other-turn", "early-rejected", "healthy"] as const)(
    "r8 relates compaction completion to its own model use (%s)",
    async (variant) => {
      const f = fixture();
      f.setModels([listedCodexModel("model-a")]);
      expect(await f.send()).toMatchObject({ accepted: true });
      const server = f.servers.at(-1)!;
      server.complete({ status: "failed" });
      const denial = { status: "failed", error: { message: "model_not_in_accessible_catalog" } };
      if (variant === "early-rejected")
        f.intercept((method) => {
          if (method !== "thread/compact/start") return undefined;
          server.emit("notification", {
            method: "turn/started",
            params: { threadId: nativeId, turn: { id: "compact-turn", status: "inProgress" } },
          });
          server.complete({ id: "compact-turn", ...denial });
          return {};
        });
      const from = f.methods.length;
      expect(await f.send({ operation: "compact", text: undefined })).toMatchObject({
        accepted: true,
      });
      expect(
        f.methods.slice(from).filter((method) => method === "thread/compact/start"),
      ).toHaveLength(1);
      if (variant !== "early-rejected")
        expect(await f.live()).toMatchObject({ status: "running", turnId: "compact-turn" });
      if (variant === "other-turn") server.complete({ id: "other-turn", ...denial });
      if (variant === "rejected") server.complete({ id: "compact-turn", ...denial });
      if (variant === "healthy" || variant === "other-turn")
        server.complete({ id: "compact-turn" });
      expect(await f.live()).toMatchObject({ status: "idle" });
      const denied = variant === "rejected" || variant === "early-rejected";
      const options = await f.web.sessionProviderOptions("codex");
      expect(options.models[0]?.availability).toMatchObject(
        denied
          ? { available: false, reason: "account-restricted" }
          : { available: true, verification: "on-use" },
      );
      const first = f.methods.length;
      if (denied) {
        expect(
          await f.web.sessionProviderCreate("codex", {
            workspaceId: "workspace",
            policyId: "workspace-write-on-request",
            model: "model-a",
            requestId: randomUUID(),
            deviceId: "fixture",
          }),
        ).toMatchObject({ accepted: false, reason: "account-restricted" });
        expect(f.methods.slice(first)).not.toContain("thread/start");
      } else {
        f.setModels([listedCodexModel("model-b")]);
        expect(await f.send()).toMatchObject({ accepted: false, reason: "model-unverified" });
        expect(f.methods.slice(first)).not.toContain("turn/start");
      }
    },
  );

  it.each([
    "queue-add",
    "queue-update",
    "goal-start",
    "goal-update",
    "goal-resume",
    "goal-pause",
  ] as const)(
    "r8 checks the operative native combination for %s without fencing goal management",
    async (action) => {
      const f = fixture();
      f.setModels([listedCodexModel("model-a"), listedCodexModel("model-b", false)]);
      f.setPolicyReply({ reasoningEffort: "low" });
      expect(await f.send()).toMatchObject({ accepted: true });
      const server = f.servers.at(-1)!;
      const goal = {
        objective: "Existing goal",
        status: action === "goal-resume" ? "paused" : "active",
      };
      const queue = [{ id: "pending", input: [{ type: "text", text: "Queued draft" }] }];
      f.intercept((method, params) => {
        if (method === "thread/queue/list") return { data: queue, nextCursor: null };
        if (method === "thread/queue/update") return { queuedSubmission: queue[0] };
        if (method === "thread/goal/set") return { goal: { ...goal, ...params } };
      });
      const isGoal = action.startsWith("goal-");
      if (isGoal) server.complete({ status: "failed" });
      if (isGoal && action !== "goal-start")
        server.emit("notification", {
          method: "thread/goal/updated",
          params: { threadId: nativeId, goal },
        });
      const current = readManagedRecord(f.root, f.summary.id)!.native_settings!;
      const target = isGoal
        ? "thread/goal/set"
        : action === "queue-add"
          ? "thread/queue/add"
          : "thread/queue/update";
      const request = {
        operation: action === "goal-start" || action === "goal-update" ? "goal-set" : action,
        ...(isGoal ? { text: undefined } : { queuedSubmissionId: "pending" }),
        ...((action === "goal-start" || action === "goal-update") && {
          goal: {
            objective: "Explicit new objective",
            intent: action === "goal-start" ? "start" : "update",
          },
        }),
      };
      for (const matching of [false, true]) {
        server.emit("notification", {
          method: "thread/settings/updated",
          params: {
            threadId: nativeId,
            threadSettings: {
              ...current,
              collaborationMode: {
                mode: "default",
                settings: { model: matching ? "model-a" : "model-b", reasoning_effort: "low" },
              },
            },
          },
        });
        const from = f.methods.length;
        const accepted = matching || action === "goal-pause";
        expect(await f.send(request)).toMatchObject(
          accepted
            ? { accepted: true }
            : { accepted: false, reason: "model-unverified", controlOutcome: "not-dispatched" },
        );
        expect(f.methods.slice(from).filter((method) => method === target)).toHaveLength(
          Number(accepted),
        );
        if (action === "goal-pause") break;
      }
    },
  );

  it.each([
    "late-rejection",
    "noticed-same",
    "noticed-different",
    "other-turn",
    "stable-success",
    "contrary-failure",
    "start-rpc-lost-unidentified",
    "start-rpc-lost-with-client",
  ] as const)(
    "r7 keeps delayed completion evidence with the accepted turn (%s)",
    async (scenario) => {
      const f = fixture();
      const a = chatgptAccount("account-a", "same-workspace");
      let account: unknown = a;
      let nextTurn = "initial-turn";
      const lost = scenario.startsWith("start-rpc-lost-");
      const identified = scenario === "start-rpc-lost-with-client";
      const requestId = randomUUID();
      const denial = {
        status: "failed",
        error: {
          message: "Native refused the model",
          codexErrorInfo: "modelNotFound",
          additionalDetails: "model_not_in_accessible_catalog",
        },
      };
      f.intercept((method, _params, server) => {
        if (method === "account/read") return account;
        if (method !== "turn/start") return;
        const turn = { id: nextTurn, status: "inProgress" };
        if (lost && nextTurn === "initial-turn") {
          server.emit("notification", {
            method: "turn/started",
            params: { threadId: nativeId, turn },
          });
          return new CodexAppServerError({ code: -32603, message: "missing turn acknowledgment" });
        }
        return { turn };
      });
      const before = await f.live();
      const sendOriginal = () => f.sendWithState(before, { requestId });
      const first = await sendOriginal();
      expect(first).toMatchObject(
        lost ? { accepted: false, controlOutcome: "unknown" } : { accepted: true },
      );
      const server = f.servers.at(-1)!;
      const finish = (turn: Record<string, unknown> = {}) =>
        server.complete({ id: "initial-turn", ...turn });
      if (
        ["late-rejection", "other-turn", "stable-success", "contrary-failure"].includes(scenario)
      ) {
        finish();
        expect(await f.live()).toMatchObject({ status: "idle" });
      }
      if (scenario.startsWith("noticed")) {
        server.emit("notification", { method: "account/updated", params: { reason: "unknown" } });
        if (scenario === "noticed-different") {
          account = chatgptAccount("account-b", "same-workspace");
          await f.web.sessionProviderOptions("codex");
        }
      }
      if (scenario === "other-turn") finish({ ...denial, id: "different-turn" });
      else if (scenario === "contrary-failure")
        finish({ status: "failed", error: { message: "server_busy" } });
      else if (scenario !== "stable-success")
        finish({
          ...denial,
          ...(identified && {
            items: [{ id: "original-input", type: "userMessage", clientId: requestId }],
          }),
        });
      await f.live();
      const blocked = ["late-rejection", "noticed-same", "start-rpc-lost-with-client"].includes(
        scenario,
      );
      expect(await f.web.sessionProviderOptions("codex")).toMatchObject({
        models: [
          {
            id: "model-a",
            availability: blocked
              ? { available: false, reason: "account-restricted" }
              : { available: true, verification: "on-use" },
          },
        ],
      });
      expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
        status: lost ? "unknown" : "accepted",
      });
      if (lost) {
        expect(await sendOriginal()).toMatchObject({ accepted: false });
        expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
          status: "unknown",
        });
        expect(
          f.requests.filter(({ method }) => method === "turn/start").map(({ params }) => params),
        ).toMatchObject([{ clientUserMessageId: requestId }]);
        const from = f.requests.length;
        f.setStartThreadId(randomUUID());
        expect(
          await f.web.sessionProviderCreate("codex", {
            workspaceId: "workspace",
            policyId: "workspace-write-on-request",
            model: "model-a",
            requestId: randomUUID(),
            deviceId: "fixture",
          }),
        ).toMatchObject(
          identified
            ? { accepted: false, reason: "account-restricted", controlOutcome: "not-dispatched" }
            : { accepted: true },
        );
        expect(
          f.requests.slice(from).filter(({ method }) => method === "thread/start"),
        ).toHaveLength(identified ? 0 : 1);
      }
      if (["stable-success", "contrary-failure", "late-rejection"].includes(scenario)) {
        f.setModels([listedCodexModel("model-b")]);
        nextTurn = "next-turn";
        const from = f.requests.length;
        const result = await control(f, "send");
        expect(result).toMatchObject(
          scenario === "stable-success"
            ? { accepted: true }
            : { accepted: false, controlOutcome: "not-dispatched" },
        );
        expect(f.requests.slice(from).filter(({ method }) => method === "turn/start")).toHaveLength(
          scenario === "stable-success" ? 1 : 0,
        );
      }
    },
  );
  async function control(
    f: ReturnType<typeof fixture>,
    operation: "send" | "settings" | "compact",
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

  it.each([
    ["cold", undefined],
    ["cold", "workspace-1"],
    ["resident", undefined],
  ] as const)(
    "uses the current account for %s settings, Worker observation and saving with the same auth file (route %s)",
    async (location, routing) => {
      const f = fixture();
      writeFileSync(path.join(f.home, "auth.json"), "unchanged synthetic credentials");
      f.setModels([listedCodexModel("model-a")]);
      if (location === "resident") {
        expect(await f.send()).toMatchObject({ accepted: true });
        f.servers.at(-1)!.complete();
        expect(await f.live()).toMatchObject({ status: "idle" });
      }
      let model = "model-a";
      const readAccount = vi.fn(() => chatgptAccount(model, routing));
      f.intercept((method) =>
        method === "account/read"
          ? readAccount()
          : method === "model/list"
            ? { data: [listedCodexModel(model, model === "model-a")], nextCursor: null }
            : undefined,
      );
      const observe = () => f.web.workerSettingsObservation(f.summary.id, "codex", "worker");
      expect(await f.web.sessionProviderOptions("codex")).toMatchObject({
        models: [
          {
            id: "model-a",
            isDefault: false,
            availability: { available: true, verification: "on-use" },
          },
        ],
        defaults: { model: null, effort: null, serviceTier: null },
      });
      expect(await settingsState(f)).toMatchObject({ models: [{ id: "model-a" }] });
      if (location === "resident")
        expect(await observe()).toMatchObject({ models: [{ id: "model-a" }] });

      model = "model-b";
      const readsBeforeSwitch = readAccount.mock.calls.length;
      expect(await settingsState(f)).toMatchObject({ models: [{ id: "model-b" }] });
      expect(readAccount.mock.calls.length).toBeGreaterThan(readsBeforeSwitch);
      if (location === "resident")
        expect(await observe()).toMatchObject({ models: [{ id: "model-b" }] });
      expect(await f.web.sessionProviderOptions("codex")).toMatchObject({
        models: [{ id: "model-b" }],
        defaults: { model: null },
      });
      const before = readManagedRecord(f.root, f.summary.id);
      const refusal = await control(f, "settings", { model: "model-a" });
      expect(refusal).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "unsupported-model",
      });
      expect(readManagedRecord(f.root, f.summary.id)).toEqual(before);
      if (location === "resident") {
        const starts = f.methods.filter((method) => method === "turn/start").length;
        expect(await control(f, "send")).toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: "model-unverified",
        });
        expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(starts);
      }
      expect(await control(f, "settings", { model: "model-b" })).toMatchObject({ accepted: true });
      expect(await observe()).toMatchObject({ models: [{ id: "model-b" }] });
    },
  );

  it("revalidates the selected account model before creating a native thread", async () => {
    const f = fixture();
    f.setModels([listedCodexModel("model-b")]);
    f.intercept((method) => (method === "account/read" ? chatgptAccount("account-b") : undefined));
    const create = (model: string) =>
      f.web.sessionProviderCreate("codex", {
        workspaceId: "workspace",
        deviceId: "fixture",
        requestId: randomUUID(),
        policyId: "workspace-write-on-request",
        model,
      });
    expect(await create("model-a")).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "unsupported-model",
    });
    expect(f.methods).not.toContain("thread/start");
    expect(await create("model-b")).toMatchObject({ accepted: true });
    expect(f.requests.filter(({ method }) => method === "thread/start")).toMatchObject([
      { params: { model: "model-b" } },
    ]);
  });

  it("shares one cold directory read and discards it if the standard account changes while it is open", async () => {
    const f = fixture();
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let user = "account-a";
    f.intercept((method) => {
      if (method === "account/read") return chatgptAccount(user);
      if (method === "model/list") {
        const model = user === "account-a" ? "model-a" : "model-b";
        reading.resolve();
        return release.promise.then(() => ({ data: [listedCodexModel(model)], nextCursor: null }));
      }
    });
    const pending = Array.from({ length: 5 }, () => f.web.sessionProviderOptions("codex"));
    await reading.promise;
    user = "account-b";
    release.resolve();
    for (const result of await Promise.all(pending))
      expect(result).toMatchObject({ available: false, reason: "session-retiring", models: [] });
    expect(f.methods.filter((method) => method === "model/list")).toHaveLength(1);
    expect(await f.web.sessionProviderOptions("codex")).toMatchObject({
      models: [{ id: "model-b", availability: { available: true, verification: "on-use" } }],
      defaults: { model: null },
    });
  });

  it("keeps the directory for a different account when the resident account changes", async () => {
    const f = fixture();
    expect(await f.send()).toMatchObject({ accepted: true });
    const resident = f.servers.at(-1)!;
    resident.complete();
    expect(await f.live()).toMatchObject({ status: "idle" });
    const readCold = vi.fn(() => ({ data: [listedCodexModel("model-b")], nextCursor: null }));
    f.intercept((method, _params, server) => {
      const user = server === resident ? "account-a" : "account-b";
      if (method === "account/read") return chatgptAccount(user, "shared-workspace");
      if (method === "model/list" && server !== resident) return readCold();
    });
    expect(await settingsState(f)).toMatchObject({ models: [{ id: "model-a" }] });
    const options = () => f.web.sessionProviderOptions("codex");
    expect(await options()).toMatchObject({
      models: [{ id: "model-b" }],
      defaults: { model: null },
    });
    expect(await options()).toMatchObject({ models: [{ id: "model-b" }] });
    expect(readCold).toHaveBeenCalledTimes(1);
    resident.emit("notification", { method: "account/updated", params: { reason: "unknown" } });
    expect(await options()).toMatchObject({ models: [{ id: "model-b" }] });
    expect(readCold).toHaveBeenCalledTimes(1);
  });

  it("marks a signed-out catalog unverified and refuses to send through its stale selection", async () => {
    const f = fixture();
    expect(await f.send()).toMatchObject({ accepted: true });
    f.servers.at(-1)!.complete();
    expect(await f.live()).toMatchObject({ status: "idle" });
    f.intercept((method) =>
      method === "account/read" ? { account: null, requiresOpenaiAuth: true } : undefined,
    );
    expect(await f.web.sessionProviderOptions("codex")).toMatchObject({
      defaults: { model: null },
      models: [
        {
          id: "model-a",
          isDefault: false,
          availability: { available: false, reason: "model-unverified" },
        },
      ],
    });
    expect(await control(f, "send")).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "model-unverified",
    });
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
  });

  it.each([undefined, "workspace-a"])(
    "carries a successfully executed model in the same account and never offers an unlisted model for a new choice (route %s)",
    async (routing) => {
      const f = fixture();
      let user = "account-a";
      f.intercept((method) =>
        method === "account/read" ? chatgptAccount(user, routing) : undefined,
      );
      expect(await f.send()).toMatchObject({ accepted: true });
      const resident = f.servers.at(-1)!;
      resident.complete();
      expect(await f.live()).toMatchObject({ status: "idle" });
      f.setModels([listedCodexModel("model-b")]);
      expect(await control(f, "settings", { model: "model-a" })).toMatchObject({
        accepted: false,
        reason: "unsupported-model",
      });
      expect(await control(f, "send")).toMatchObject({ accepted: true });
      expect(
        f.requests.filter(({ method }) => method === "turn/start").at(-1)?.params,
      ).toMatchObject({ model: "model-a" });
      resident.complete();
      expect(await f.live()).toMatchObject({ status: "idle" });
      user = "account-b";
      expect(await control(f, "send")).toMatchObject({
        accepted: false,
        reason: "model-unverified",
      });
      expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(2);
    },
  );

  it.each([
    "same",
    "stale switch",
    "unconfirmed switch",
    "confirmed switch",
    "stale logout",
  ] as const)(
    "preserves later account refusal evidence when a cold read reports %s",
    async (scenario) => {
      const f = fixture();
      const a = chatgptAccount("account-a", "same-workspace");
      const b = chatgptAccount("account-b", "same-workspace");
      f.intercept((method) => (method === "account/read" ? a : undefined));
      expect(await f.send()).toMatchObject({ accepted: true });
      f.servers.at(-1)!.complete();
      expect(await f.live()).toMatchObject({ status: "idle" });

      const entered = Promise.withResolvers<void>();
      const firstRead = Promise.withResolvers<unknown>();
      const late = ["same", "stale switch", "stale logout"].includes(scenario);
      let initial = true;
      let current = a;
      f.intercept((method) => {
        if (method !== "account/read") return;
        if (late && initial) {
          initial = false;
          entered.resolve();
          return firstRead.promise;
        }
        return current;
      });
      const options = () => f.web.sessionProviderOptions("codex");
      const pending = late ? options() : undefined;
      if (pending) await entered.promise;
      try {
        f.setTurnFailure(
          new CodexAppServerError({ code: 400, message: "model_not_in_accessible_catalog" }),
        );
        expect(await control(f, "send")).toMatchObject({ reason: "account-restricted" });
        f.setTurnFailure(undefined);
      } finally {
        firstRead.resolve(
          scenario === "stale switch"
            ? b
            : scenario === "stale logout"
              ? { account: null, requiresOpenaiAuth: true }
              : a,
        );
      }
      const denied = { available: false, reason: "account-restricted" };
      const offered = { available: true, verification: "on-use" };
      if (pending) {
        expect(await pending).toMatchObject(
          scenario === "same"
            ? { models: [{ id: "model-a", availability: denied }] }
            : { available: false, reason: "session-retiring", models: [] },
        );
      } else {
        let sample = 0;
        const confirmed = scenario === "confirmed switch";
        current = confirmed ? b : a;
        f.intercept((method) =>
          method === "account/read" ? (++sample === 1 ? b : current) : undefined,
        );
        expect(await options()).toMatchObject(
          confirmed
            ? { models: [{ id: "model-a", availability: offered }] }
            : { available: false, reason: "session-retiring", models: [] },
        );
      }
      const availability = scenario === "confirmed switch" ? offered : denied;
      expect(await options()).toMatchObject({ models: [{ id: "model-a", availability }] });
      expect(
        await f.web.managedLifecycle({
          operation: "release",
          sessionId: f.summary.id,
          requestId: randomUUID(),
          deviceId: "fixture",
        }),
      ).toMatchObject({ accepted: true });
      expect(await options()).toMatchObject({ models: [{ id: "model-a", availability }] });

      const from = f.requests.length;
      expect(
        await f.web.sessionProviderCreate("codex", {
          workspaceId: "workspace",
          policyId: "workspace-write-on-request",
          model: "model-a",
          requestId: randomUUID(),
          deviceId: "fixture",
        }),
      ).toMatchObject(
        scenario === "confirmed switch"
          ? { accepted: true }
          : { accepted: false, reason: "account-restricted" },
      );
      expect(f.requests.slice(from).filter(({ method }) => method === "thread/start")).toHaveLength(
        scenario === "confirmed switch" ? 1 : 0,
      );
    },
  );

  it.each([
    ["pending first sample", "refusal"],
    ["pending confirmation", "refusal"],
    ["pending first sample", "identity notification"],
    ["pending confirmation", "identity notification"],
  ] as const)(
    "keeps new account evidence while a cold account change has %s (%s)",
    async (phase, event) => {
      const f = fixture();
      const a = chatgptAccount("account-a", "same-workspace");
      const b = chatgptAccount("account-b", "same-workspace");
      f.intercept((method) => (method === "account/read" ? a : undefined));
      expect(await f.send()).toMatchObject({ accepted: true });
      const resident = f.servers.at(-1)!;
      resident.complete();
      expect(await f.live()).toMatchObject({ status: "idle" });
      if (event === "refusal") {
        expect(await f.send()).toMatchObject({ accepted: true });
        expect(await f.live()).toMatchObject({ status: "running" });
      }

      const entered = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<unknown>();
      let read = 0;
      f.intercept((method, _params, server) => {
        if (method !== "account/read") return;
        if (server === resident) return a;
        read++;
        if (read === (phase === "pending first sample" ? 1 : 2)) {
          entered.resolve();
          return reply.promise;
        }
        return phase === "pending confirmation" && read === 1 ? b : a;
      });
      const pending = f.web.sessionProviderOptions("codex");
      await Promise.race([
        entered.promise,
        pending.then(() => {
          throw new Error("Expected account lookup");
        }),
      ]);
      try {
        if (event === "refusal")
          resident.complete({
            status: "failed",
            error: {
              message: "The model is unavailable",
              codexErrorInfo: "modelNotFound",
              additionalDetails: "model_not_in_accessible_catalog",
            },
          });
        else
          resident.emit("notification", {
            method: "account/updated",
            params: { reason: "unknown" },
          });
        expect(await f.live()).toMatchObject({ status: "idle" });
      } finally {
        reply.resolve(b);
      }
      expect(await pending).toMatchObject({
        available: false,
        reason: "session-retiring",
        models: [],
      });
      expect(
        await f.web.managedLifecycle({
          operation: "release",
          sessionId: f.summary.id,
          requestId: randomUUID(),
          deviceId: "fixture",
        }),
      ).toMatchObject({ accepted: true });
      expect(await f.web.sessionProviderOptions("codex")).toMatchObject({
        models: [
          {
            id: "model-a",
            availability:
              event === "refusal"
                ? { available: false, reason: "account-restricted" }
                : { available: true, verification: "on-use" },
          },
        ],
      });
      const from = f.requests.length;
      expect(
        await f.web.sessionProviderCreate("codex", {
          workspaceId: "workspace",
          policyId: "workspace-write-on-request",
          model: "model-a",
          requestId: randomUUID(),
          deviceId: "fixture",
        }),
      ).toMatchObject(
        event === "refusal"
          ? { accepted: false, reason: "account-restricted" }
          : { accepted: true },
      );
      expect(f.requests.slice(from).some(({ method }) => method === "thread/start")).toBe(
        event !== "refusal",
      );
    },
  );

  it("orders two native refusals of the same model around an account change", async () => {
    const f = fixture();
    const a = chatgptAccount("account-a", "same-workspace");
    const b = chatgptAccount("account-b", "same-workspace");
    let turn = 0;
    f.intercept((method) => {
      if (method === "account/read") return a;
      if (method === "turn/start")
        return { turn: { id: `native-turn-${++turn}`, status: "inProgress" } };
    });
    expect(await f.send()).toMatchObject({ accepted: true });
    const resident = f.servers.at(-1)!;
    const complete = (id: string, status: string, error?: Record<string, unknown>) => {
      if (error) resident.complete({ id, status, error });
      else resident.complete({ id, status });
    };
    complete("native-turn-1", "completed");
    expect(await f.live()).toMatchObject({ status: "idle" });
    expect(await f.send()).toMatchObject({ accepted: true });
    expect(await f.live()).toMatchObject({ status: "running", turnId: "native-turn-2" });
    const error = {
      message: "The model is unavailable",
      codexErrorInfo: "modelNotFound",
      additionalDetails: "model_not_in_accessible_catalog",
    };
    complete("native-turn-1", "failed", error);
    const denied = { available: false, reason: "account-restricted" };
    expect(await settingsState(f)).toMatchObject({
      models: [{ id: "model-a", availability: denied }],
    });

    const entered = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<unknown>();
    let phase = 0;
    f.intercept((method, _params, server) => {
      if (method !== "account/read") return;
      if (server === resident) return a;
      phase++;
      if (phase === 1) return b;
      if (phase === 2) {
        entered.resolve();
        return reply.promise;
      }
      return a;
    });
    const pending = f.web.sessionProviderOptions("codex");
    await Promise.race([
      entered.promise,
      pending.then(() => {
        throw new Error("Expected second account lookup");
      }),
    ]);
    try {
      complete("native-turn-2", "failed", error);
      expect(await f.live()).toMatchObject({ status: "idle" });
    } finally {
      reply.resolve(b);
    }
    expect(await pending).toMatchObject({
      available: false,
      reason: "session-retiring",
      models: [],
    });
    expect(
      await f.web.managedLifecycle({
        operation: "release",
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
      }),
    ).toMatchObject({ accepted: true });
    expect(await f.web.sessionProviderOptions("codex")).toMatchObject({
      models: [{ id: "model-a", availability: denied }],
    });
  });

  it.each(["current refusal", "other turn", "ordinary success"] as const)(
    "projects a consistent denial version when settings delivery overlaps %s",
    async (scenario) => {
      const f = fixture();
      expect(await f.send()).toMatchObject({ accepted: true });
      const server = f.servers.at(-1)!;
      const entered = Promise.withResolvers<void>();
      const preset = Promise.withResolvers<unknown>();
      let pending = true;
      f.intercept((method) => {
        if (method !== "collaborationMode/list" || !pending) return;
        pending = false;
        entered.resolve();
        return preset.promise;
      });
      const reading = settingsState(f);
      await Promise.race([
        entered.promise,
        reading.then(() => {
          throw new Error("Expected mode lookup");
        }),
      ]);
      try {
        if (scenario !== "ordinary success")
          server.complete({
            id: scenario === "current refusal" ? "new-turn" : "different-turn",
            status: "failed",
            error: {
              message: "The model is unavailable",
              codexErrorInfo: "modelNotFound",
              additionalDetails: "model_not_in_accessible_catalog",
            },
          });
        else server.complete();
        const live = await f.live();
        if (scenario !== "other turn") expect(live.status).toBe("idle");
      } finally {
        preset.resolve({
          data: [
            { mode: "plan", name: "Plan" },
            { mode: "default", name: "Default" },
          ],
        });
      }
      expect(await reading).toMatchObject(
        scenario === "current refusal"
          ? {
              models: [
                { id: "model-a", availability: { available: false, reason: "account-restricted" } },
              ],
              nextTurnModelAvailability: { available: false, reason: "account-restricted" },
            }
          : {
              models: [
                { id: "model-a", availability: { available: true, verification: "on-use" } },
              ],
              nextTurnModelAvailability: { available: true },
            },
      );
    },
  );

  it("does not deliver managed settings from a directory superseded by a Worker read", async () => {
    const f = fixture();
    expect(await f.send()).toMatchObject({ accepted: true });
    const entered = Promise.withResolvers<void>();
    const modes = Promise.withResolvers<unknown>();
    let pending = true;
    f.intercept((method) => {
      if (method !== "collaborationMode/list" || !pending) return;
      pending = false;
      entered.resolve();
      return modes.promise;
    });
    const reading = settingsState(f);
    await Promise.race([
      entered.promise,
      reading.then(() => {
        throw new Error("Expected mode lookup");
      }),
    ]);
    const superseded = expect(reading).rejects.toThrow("model-unverified");
    const from = f.requests.length;
    try {
      f.setModels([listedCodexModel("model-b")]);
      expect(await f.web.workerSettingsObservation(f.summary.id, "codex", "worker")).toMatchObject({
        models: [{ id: "model-b" }],
      });
    } finally {
      modes.resolve({ data: [{ mode: "plan", name: "Plan" }] });
    }
    await superseded;
    expect(await settingsState(f)).toMatchObject({ models: [{ id: "model-b" }] });
    expect(f.requests.slice(from).map(({ method }) => method)).not.toContain("turn/start");
  });

  it("keeps an unlisted candidate on an incomplete page unverified", async () => {
    const f = fixture();
    f.intercept((method) =>
      method === "model/list"
        ? { data: [listedCodexModel("model-b")], nextCursor: "100" }
        : undefined,
    );
    expect(
      await f.web.sessionProviderCreate("codex", {
        workspaceId: "workspace",
        deviceId: "fixture",
        requestId: randomUUID(),
        policyId: "workspace-write-on-request",
        model: "model-a",
      }),
    ).toMatchObject({ accepted: false, reason: "model-unverified" });
    expect(f.methods).not.toContain("thread/start");
  });

  it("keeps the account refusal on replay and sends again only after explicit model selection", async () => {
    const f = fixture();
    f.setModels([listedCodexModel("model-a"), listedCodexModel("model-b", false)]);
    expect(await f.send()).toMatchObject({ accepted: true });
    f.servers.at(-1)!.complete();
    expect(await f.live()).toMatchObject({ status: "idle" });
    f.setTurnFailure(
      new CodexAppServerError({ code: 400, message: "model_not_in_accessible_catalog" }),
    );
    const requestId = randomUUID();
    const request = { requestId, text: "Keep this draft" };
    expect(await control(f, "send", request)).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "account-restricted",
    });
    expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
      status: "not-dispatched",
      ack: { reason: "account-restricted" },
    });
    expect(await control(f, "send", request)).toMatchObject({
      accepted: false,
      reason: "account-restricted",
    });
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(2);
    expect(await control(f, "send", { text: request.text })).toMatchObject({
      accepted: false,
      reason: "account-restricted",
    });
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(2);
    expect(await control(f, "settings", { model: "model-b" })).toMatchObject({ accepted: true });
    f.setTurnFailure(undefined);
    expect(await control(f, "send", { text: request.text })).toMatchObject({ accepted: true });
    expect(f.requests.filter(({ method }) => method === "turn/start").at(-1)?.params).toMatchObject(
      {
        model: "model-b",
      },
    );
  });

  it.each([true, false])(
    "rechecks a returned account without reusing its previous model denial (notification %s)",
    async (notify) => {
      const f = fixture();
      let account = "account-a";
      f.intercept((method) =>
        method === "account/read" ? chatgptAccount(account, "same-workspace") : undefined,
      );
      expect(await f.send()).toMatchObject({ accepted: true });
      const resident = f.servers.at(-1)!;
      resident.complete();
      expect(await f.live()).toMatchObject({ status: "idle" });
      f.setTurnFailure(
        new CodexAppServerError({ code: 400, message: "model_not_in_accessible_catalog" }),
      );
      expect(await control(f, "send")).toMatchObject({ reason: "account-restricted" });
      f.setTurnFailure(undefined);
      const options = () => f.web.sessionProviderOptions("codex");
      expect(await options()).toMatchObject({
        models: [
          { id: "model-a", availability: { available: false, reason: "account-restricted" } },
        ],
        defaults: { model: null },
      });
      for (const switched of ["account-b", "account-a"]) {
        if (notify)
          resident.emit("notification", {
            method: "account/updated",
            params: { reason: "unknown" },
          });
        account = switched;
        expect(await settingsState(f)).toMatchObject({
          models: [{ id: "model-a", availability: { available: true } }],
        });
        expect(await options()).toMatchObject({
          models: [{ id: "model-a", availability: { available: true, verification: "on-use" } }],
          defaults: { model: null },
        });
      }
      expect(await control(f, "settings", { model: "model-a" })).toMatchObject({ accepted: true });
      expect(await control(f, "send")).toMatchObject({ accepted: true });
      expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(3);
    },
  );

  it.each([
    ["empty response", false],
    ["empty response", true],
    ["missing user", false],
    ["missing user", true],
    ["malformed route", false],
    ["malformed route", true],
    ["known account switch", true],
  ] as const)(
    "keeps the last denial until a verified account change (%s, released: %s)",
    async (scenario, released) => {
      const f = fixture();
      const a = chatgptAccount("account-a", "same-workspace");
      let account: unknown = a;
      f.intercept((method) => (method === "account/read" ? account : undefined));
      expect(await f.send()).toMatchObject({ accepted: true });
      f.servers.at(-1)!.complete();
      expect(await f.live()).toMatchObject({ status: "idle" });
      f.setTurnFailure(
        new CodexAppServerError({ code: 400, message: "model_not_in_accessible_catalog" }),
      );
      const requestId = randomUUID();
      expect(await control(f, "send", { requestId })).toMatchObject({
        reason: "account-restricted",
      });
      expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
        status: "not-dispatched",
        ack: { reason: "account-restricted" },
      });
      f.setTurnFailure(undefined);
      const options = () => f.web.sessionProviderOptions("codex");
      const denied = { available: false, reason: "account-restricted" };
      const offered = { available: true, verification: "on-use" };
      expect(await options()).toMatchObject({ models: [{ id: "model-a", availability: denied }] });
      const release = async () =>
        expect(
          await f.web.managedLifecycle({
            operation: "release",
            sessionId: f.summary.id,
            requestId: randomUUID(),
            deviceId: "fixture",
          }),
        ).toMatchObject({ accepted: true });
      if (released) await release();
      const switched = scenario === "known account switch";
      account = {
        "empty response": {},
        "missing user": { ...a, userId: null },
        "malformed route": { ...a, workspaceRouting: {} },
        "known account switch": chatgptAccount("account-b", "same-workspace"),
      }[scenario];
      expect(await options()).toMatchObject({
        models: [
          {
            id: "model-a",
            availability: switched ? offered : { available: false, reason: "model-unverified" },
          },
        ],
      });
      account = a;
      if (!released) await release();
      expect(await options()).toMatchObject({
        models: [{ id: "model-a", availability: switched ? offered : denied }],
      });
      const first = f.requests.length;
      expect(
        await f.web.sessionProviderCreate("codex", {
          workspaceId: "workspace",
          policyId: "workspace-write-on-request",
          model: "model-a",
          requestId: randomUUID(),
          deviceId: "fixture",
        }),
      ).toMatchObject(
        switched ? { accepted: true } : { accepted: false, reason: "account-restricted" },
      );
      expect(
        f.requests.slice(first).filter(({ method }) => method === "thread/start"),
      ).toHaveLength(switched ? 1 : 0);
    },
  );

  it.each([false, true])(
    "checks account evidence after reading the send catalog (missing plan type: %s)",
    async (missingPlanType) => {
      const f = fixture();
      const account = chatgptAccount("account-a", "routing-a");
      let nextIsPostCatalog = false;
      let postCatalogObserved = 0;
      f.intercept((method) => {
        if (method === "model/list") nextIsPostCatalog = true;
        if (method !== "account/read") return;
        if (!nextIsPostCatalog) return account;
        nextIsPostCatalog = false;
        postCatalogObserved++;
        return missingPlanType
          ? { ...account, account: { type: "chatgpt", email: account.account.email } }
          : account;
      });
      expect(await f.send()).toMatchObject(
        missingPlanType
          ? { accepted: false, reason: "model-unverified", controlOutcome: "not-dispatched" }
          : { accepted: true },
      );
      expect(postCatalogObserved).toBeGreaterThan(0);
      expect(
        f.methods.filter((method) => method === "thread/resume" || method === "turn/start"),
      ).toEqual(missingPlanType ? [] : ["thread/resume", "turn/start"]);
    },
  );

  it.each([false, true])(
    "saves an API key model choice only on the connection that will use it (resident: %s)",
    async (resident) => {
      const f = fixture();
      f.setModels([listedCodexModel("model-a"), listedCodexModel("model-b", false)]);
      f.intercept((method) => (method === "account/read" ? apiKeyAccount : undefined));
      if (resident) {
        expect(await f.send()).toMatchObject({ accepted: true });
        f.servers.at(-1)!.complete();
        expect(await f.live()).toMatchObject({ status: "idle" });
      }
      const original = await settingsState(f);
      const before = f.requests.length;
      expect(await control(f, "settings", { model: "model-b" })).toMatchObject(
        resident ? { accepted: true } : { accepted: false, reason: "model-unverified" },
      );
      if (resident) {
        expect(await control(f, "send")).toMatchObject({ accepted: true });
        expect(
          f.requests.slice(before).filter(({ method }) => method === "turn/start"),
        ).toMatchObject([{ params: { model: "model-b" } }]);
      } else {
        expect(await settingsState(f)).toMatchObject({ settings: original.settings });
        expect(
          f.requests
            .slice(before)
            .filter(({ method }) =>
              ["thread/resume", "thread/settings/update", "turn/start"].includes(method),
            ),
        ).toEqual([]);
      }
    },
  );

  it("records a resident account's rejection independently of the cold account", async () => {
    const f = fixture();
    const a = chatgptAccount("account-a", "same-workspace");
    const b = chatgptAccount("account-b", "same-workspace");
    f.intercept((method) => (method === "account/read" ? a : undefined));
    expect(await f.send()).toMatchObject({ accepted: true });
    const resident = f.servers.at(-1)!;
    resident.complete();
    expect(await f.live()).toMatchObject({ status: "idle" });
    f.intercept((method, _params, server) =>
      method === "account/read" ? (server === resident ? a : b) : undefined,
    );
    const options = () => f.web.sessionProviderOptions("codex");
    const offered = { available: true, verification: "on-use" };
    const denied = { available: false, reason: "account-restricted" };
    expect(await options()).toMatchObject({ models: [{ id: "model-a", availability: offered }] });

    f.setTurnFailure(
      new CodexAppServerError({
        code: 400,
        message: "Account fixture detail",
        data: { error: { subreason: "model_not_in_accessible_catalog" } },
      }),
    );
    const requestId = randomUUID();
    expect(await control(f, "send", { requestId })).toMatchObject({ reason: "account-restricted" });
    f.setTurnFailure(undefined);
    expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
      status: "not-dispatched",
      ack: { reason: "account-restricted" },
    });
    expect(await settingsState(f)).toMatchObject({
      models: [{ id: "model-a", availability: denied }],
    });
    const first = f.requests.length;
    expect(await control(f, "send")).toMatchObject({
      accepted: false,
      reason: "account-restricted",
    });
    expect(await options()).toMatchObject({ models: [{ id: "model-a", availability: offered }] });
    expect(
      await f.web.sessionProviderCreate("codex", {
        workspaceId: "workspace",
        policyId: "workspace-write-on-request",
        model: "model-a",
        requestId: randomUUID(),
        deviceId: "fixture",
      }),
    ).toMatchObject({ accepted: true });
    expect(
      f.requests
        .slice(first)
        .filter(({ method }) => method === "turn/start" || method === "thread/start")
        .map(({ method }) => method),
    ).toEqual(["thread/start"]);
  });

  it("restores fresh cold options and explicit settings after one malformed account sample", async () => {
    const f = fixture();
    const a = chatgptAccount("account-a", "same-workspace");
    let account: unknown = a;
    f.intercept((method) => (method === "account/read" ? account : undefined));
    const options = () => f.web.sessionProviderOptions("codex");
    const offered = { available: true, verification: "on-use" };
    expect(await options()).toMatchObject({ models: [{ id: "model-a", availability: offered }] });
    account = {};
    expect(await options()).toMatchObject({
      models: [
        {
          id: "model-a",
          availability: { available: false, reason: "model-unverified" },
        },
      ],
    });
    account = a;
    for (let i = 0; i < 2; i++) {
      expect(await options()).toMatchObject({ models: [{ id: "model-a", availability: offered }] });
    }
    expect(await control(f, "settings", { model: "model-a" })).toMatchObject({ accepted: true });
    expect(await control(f, "send")).toMatchObject({ accepted: true });
    expect(f.requests.filter(({ method }) => method === "turn/start")).toMatchObject([
      { params: { model: "model-a" } },
    ]);
  });

  it.each([
    "stable",
    "malformed",
    "notification before its first reply",
    "RPC error on first read",
    "RPC error on last read",
    "timeout on first read",
    "timeout on last read",
  ])("rechecks cross-connection execution proof after a cold sample is %s", async (scenario) => {
    const f = fixture();
    const a = chatgptAccount("account-a", "same-workspace");
    let account: unknown = a;
    f.intercept((method) => (method === "account/read" ? account : undefined));
    expect(await f.send()).toMatchObject({ accepted: true });
    f.servers.at(-1)!.complete();
    expect(await f.live()).toMatchObject({ status: "idle" });
    const options = () => f.web.sessionProviderOptions("codex");
    if (scenario === "malformed") {
      account = {};
      expect(await options()).toMatchObject({
        models: [
          {
            id: "model-a",
            availability: { available: false, reason: "model-unverified" },
          },
        ],
      });
      account = a;
    } else if (scenario === "notification before its first reply") {
      let delivered = false;
      f.intercept((method, _params, server) => {
        if (method !== "account/read") return;
        if (!delivered) {
          delivered = true;
          server.emit("notification", {
            method: "account/updated",
            params: { reason: "unknown" },
          });
        }
        return a;
      });
      expect(await options()).toMatchObject({ available: false, reason: "session-retiring" });
      expect(delivered).toBe(true);
    } else if (scenario !== "stable") {
      const fault = scenario.startsWith("RPC error")
        ? new CodexAppServerError({ code: -32603, message: "Fixture account read failed" })
        : new CodexAppServerTimeout();
      const read = vi.fn((method: string) => {
        if (method !== "account/read") return;
        const count = read.mock.calls.filter(([name]) => name === "account/read").length;
        return count === (scenario.endsWith("first read") ? 1 : 2) ? fault : a;
      });
      f.intercept(read);
      expect(await options()).toMatchObject({ available: false, reason: "account_unavailable" });
      expect(read.mock.calls.filter(([name]) => name === "account/read")).toHaveLength(
        scenario.endsWith("first read") ? 1 : 2,
      );
      f.intercept((method) => (method === "account/read" ? a : undefined));
    }
    expect(
      await f.web.managedLifecycle({
        operation: "release",
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
      }),
    ).toMatchObject({ accepted: true });
    f.setModels([listedCodexModel("model-b")]);
    expect(await options()).toMatchObject({
      models: [{ id: "model-b", availability: { available: true } }],
    });
    const first = f.requests.length;
    const stillCurrent = scenario === "stable";
    expect(await control(f, "send")).toMatchObject(
      stillCurrent
        ? { accepted: true }
        : {
            accepted: false,
            reason: "model-unverified",
            controlOutcome: "not-dispatched",
          },
    );
    expect(
      f.requests
        .slice(first)
        .filter(({ method }) => method === "thread/resume" || method === "turn/start")
        .map(({ method }) => method),
    ).toEqual(stillCurrent ? ["thread/resume", "turn/start"] : []);
  });

  it.each([
    [
      "RPC busy overrides fixed text",
      false,
      false,
      "model_not_in_accessible_catalog",
      "server_busy",
    ],
    [
      "RPC busy with an echoed marker",
      false,
      false,
      "invalid task, sample input: model_not_in_accessible_catalog",
      "server_busy",
    ],
    [
      "RPC unrelated text",
      false,
      false,
      "invalid task, sample input: model_not_in_accessible_catalog",
      undefined,
    ],
    ["RPC fixed text", false, true, "model_not_in_accessible_catalog", undefined],
    [
      "RPC structured denial",
      false,
      true,
      "Account fixture detail",
      "model_not_in_accessible_catalog",
    ],
    [
      "terminal busy overrides fixed text",
      true,
      false,
      "model_not_in_accessible_catalog",
      "serverOverloaded",
    ],
    [
      "terminal unrelated text",
      true,
      false,
      "invalid task, sample input: model_not_in_accessible_catalog",
      undefined,
    ],
    ["terminal fixed text", true, true, "model_not_in_accessible_catalog", undefined],
    [
      "terminal model-not-found with exact catalog detail",
      true,
      true,
      "Account fixture detail",
      "modelNotFound",
    ],
  ] as const)(
    "authorizes a native account refusal only from its explicit evidence (%s)",
    async (_label, terminal, restricted, message, classification) => {
      const f = fixture();
      const account = chatgptAccount("account-a", "same-workspace");
      f.intercept((method) => (method === "account/read" ? account : undefined));
      expect(await f.send()).toMatchObject({ accepted: true });
      const resident = f.servers.at(-1)!;
      resident.complete();
      expect(await f.live()).toMatchObject({ status: "idle" });
      if (!terminal)
        f.setTurnFailure(
          new CodexAppServerError({
            code: 400,
            message,
            data: classification && {
              error: { code: "model_not_found", subreason: classification },
            },
          }),
        );
      const requestId = randomUUID();
      const result = await control(f, "send", { requestId });
      f.setTurnFailure(undefined);
      if (terminal) {
        expect(result).toMatchObject({ accepted: true });
        resident.complete({
          status: "failed",
          error: {
            message,
            codexErrorInfo: classification ?? null,
            additionalDetails:
              classification === "modelNotFound" ? "model_not_in_accessible_catalog" : null,
          },
        });
        expect(await f.live()).toMatchObject({ status: "idle" });
        expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
          status: "accepted",
        });
      } else if (restricted) {
        expect(result).toMatchObject({
          accepted: false,
          reason: "account-restricted",
          controlOutcome: "not-dispatched",
        });
      } else {
        expect(result).toMatchObject({ accepted: false });
        expect(result.reason).not.toBe("account-restricted");
      }
      const options = await f.web.sessionProviderOptions("codex");
      expect(options).toMatchObject({
        models: [
          {
            id: "model-a",
            availability: restricted
              ? { available: false, reason: "account-restricted" }
              : { available: true, verification: "on-use" },
          },
        ],
      });
      const first = f.requests.length;
      expect(
        await f.web.sessionProviderCreate("codex", {
          workspaceId: "workspace",
          policyId: "workspace-write-on-request",
          model: "model-a",
          requestId: randomUUID(),
          deviceId: "fixture",
        }),
      ).toMatchObject(
        restricted ? { accepted: false, reason: "account-restricted" } : { accepted: true },
      );
      expect(
        f.requests.slice(first).filter(({ method }) => method === "thread/start"),
      ).toHaveLength(restricted ? 0 : 1);
    },
  );

  it("refuses to resume a released session on a model missing from the new standard catalog", async () => {
    const f = fixture();
    expect(await f.send()).toMatchObject({ accepted: true });
    f.servers.at(-1)!.complete();
    const live = await f.live();
    expect(live.status).toBe("idle");
    expect(
      await f.web.managedLifecycle({
        operation: "release",
        sessionId: f.summary.id,
        deviceId: "fixture",
        requestId: randomUUID(),
      }),
    ).toMatchObject({ accepted: true });
    let model = "model-b";
    f.intercept((method) =>
      method === "account/read"
        ? chatgptAccount("alternate-account")
        : method === "model/list"
          ? { data: [listedCodexModel(model)] }
          : undefined,
    );
    const resume = async () => {
      const current = await f.live();
      return f.web.managedResume({
        operation: "resume",
        sessionId: f.summary.id,
        deviceId: "fixture",
        requestId: randomUUID(),
        runtimeBootId: current.runtimeBootId,
        expectedRevision: current.revision,
        experimentalEnabled: true,
      });
    };
    const resumes = () => f.requests.filter(({ method }) => method === "thread/resume");
    const count = resumes().length;
    expect(await resume()).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "model-unverified",
    });
    expect(resumes()).toHaveLength(count);
    expect(readManagedRecord(f.root, f.summary.id)).toMatchObject({
      released: true,
      model: "model-a",
    });
    model = "model-a";
    expect(await resume()).toMatchObject({ accepted: false, reason: "model-unverified" });
    expect(resumes()).toHaveLength(count);
    expect(await control(f, "settings", { model: "model-a" })).toMatchObject({ accepted: true });
    expect(await resume()).toMatchObject({ accepted: true });
    expect(resumes()).toHaveLength(count + 1);
  });

  it.each([
    [undefined, false],
    [undefined, true],
    ["workspace-a", false],
    ["workspace-a", true],
  ] as const)(
    "requires an explicit same-name selection after the account changes (route %s, settings read %s)",
    async (routing, readSettings) => {
      const f = fixture();
      let account = "account-a";
      f.setModels([listedCodexModel("model-a"), listedCodexModel("model-b", false)]);
      f.intercept((method) =>
        method === "account/read" ? chatgptAccount(account, routing) : undefined,
      );
      expect(await f.send()).toMatchObject({ accepted: true });
      const resident = f.servers.at(-1)!;
      resident.complete();
      await f.live();
      const select = () => control(f, "settings", { model: "model-b" });
      expect(await select()).toMatchObject({ accepted: true });
      expect(await control(f, "send")).toMatchObject({ accepted: true });
      resident.complete();
      await f.live();
      account = "account-b";
      if (readSettings)
        expect(await settingsState(f)).toMatchObject({
          nextTurnModelAvailability: { available: false, reason: "model-unverified" },
        });
      const frames = () => f.requests.filter(({ method }) => method === "turn/start");
      const before = frames().length;
      expect(await control(f, "send")).toMatchObject({
        accepted: false,
        reason: "model-unverified",
        controlOutcome: "not-dispatched",
      });
      expect(frames()).toHaveLength(before);
      expect(await select()).toMatchObject({ accepted: true });
      expect(await control(f, "send")).toMatchObject({ accepted: true });
      expect(frames().slice(before)).toMatchObject([{ params: { model: "model-b" } }]);
    },
  );

  it.each([true, false])(
    "carries the same successful model through cold reads only without an account switch (%s)",
    async (switched) => {
      const f = fixture();
      let account = "account-a";
      f.intercept((method) =>
        method === "account/read" ? chatgptAccount(account, "workspace-a") : undefined,
      );
      expect(await f.send()).toMatchObject({ accepted: true });
      f.servers.at(-1)!.complete();
      await f.live();
      expect(
        await f.web.managedLifecycle({
          operation: "release",
          sessionId: f.summary.id,
          deviceId: "fixture",
          requestId: randomUUID(),
        }),
      ).toMatchObject({ accepted: true });
      for (const user of ["account-a", switched ? "account-b" : "account-a", "account-a"]) {
        account = user;
        expect(await f.web.sessionProviderOptions("codex")).toMatchObject({ available: true });
      }
      f.setModels([listedCodexModel("model-b")]);
      const live = await f.live();
      const resume = await f.web.managedResume({
        operation: "resume",
        sessionId: f.summary.id,
        deviceId: "fixture",
        requestId: randomUUID(),
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
      });
      expect(resume).toMatchObject(
        switched ? { accepted: false, reason: "model-unverified" } : { accepted: true },
      );
      expect(f.requests.filter(({ method }) => method === "thread/resume").slice(1)).toHaveLength(
        switched ? 0 : 1,
      );
    },
  );

  it.each([
    ["older failure", "RPC error"],
    ["newer failure", "RPC error"],
    ["older failure", "invalid reply"],
    ["newer failure", "invalid reply"],
  ] as const)(
    "orders overlapping cold account samples before reusing cross-connection execution proof (%s, %s)",
    async (scenario, kind) => {
      const f = fixture();
      const account = chatgptAccount("account-a", "same-workspace");
      f.intercept((method) => (method === "account/read" ? account : undefined));
      expect(await f.send()).toMatchObject({ accepted: true });
      f.servers.at(-1)!.complete();
      expect(await f.live()).toMatchObject({ status: "idle" });
      const oldStarted = Promise.withResolvers<void>();
      const oldResult = Promise.withResolvers<unknown>();
      const fail = new CodexAppServerError({ code: -32603, message: "Fixture read failed" });
      const invalid = { ...account, account: { type: "chatgpt", email: account.account.email } };
      let oldPending = true;
      f.intercept((method) => {
        if (method !== "account/read") return;
        if (oldPending) {
          oldPending = false;
          oldStarted.resolve();
          return oldResult.promise;
        }
        return scenario === "older failure" ? account : kind === "RPC error" ? fail : invalid;
      });
      const old = f.web.sessionProviderOptions("codex");
      await oldStarted.promise;
      try {
        await expect(control(f, "settings", { model: "model-a" })).resolves.toMatchObject(
          scenario === "older failure"
            ? { accepted: true }
            : kind === "RPC error"
              ? { accepted: false, error: "account_unavailable" }
              : { accepted: false, reason: "model-unverified" },
        );
      } finally {
        if (scenario === "older failure") {
          if (kind === "RPC error") oldResult.reject(fail);
          else oldResult.resolve(invalid);
        } else {
          f.intercept((method) => (method === "account/read" ? account : undefined));
          oldResult.resolve(account);
        }
      }
      await expect(old).resolves.toMatchObject(
        scenario === "older failure"
          ? {
              available: false,
              reason: kind === "RPC error" ? "account_unavailable" : "session-retiring",
              models: [],
            }
          : { available: false, reason: "session-retiring", models: [] },
      );
      expect(
        await f.web.managedLifecycle({
          operation: "release",
          sessionId: f.summary.id,
          requestId: randomUUID(),
          deviceId: "fixture",
        }),
      ).toMatchObject({ accepted: true });
      const before = f.requests.length;
      expect(await control(f, "send")).toMatchObject(
        scenario === "older failure"
          ? { accepted: true }
          : { accepted: false, reason: "model-unverified" },
      );
      expect(f.requests.slice(before).filter(({ method }) => method === "turn/start")).toHaveLength(
        scenario === "older failure" ? 1 : 0,
      );
    },
  );

  it.each([
    ["steer", "turn/steer"],
    ["queue-add", "thread/queue/add"],
  ] as const)("binds the first accepted turn before a later %s", async (operation, method) => {
    const f = fixture();
    let user = "account-a";
    f.intercept((name) =>
      name === "account/read" ? chatgptAccount(user, "workspace-a") : undefined,
    );
    const created = await f.web.sessionProviderCreate("codex", {
      requestId: randomUUID(),
      deviceId: "fixture",
      workspaceId: "workspace",
      policyId: "workspace-write-on-request",
    });
    expect(created).toMatchObject({ accepted: true });
    const id = String(created.sessionId);
    const write = async (kind: string) => {
      const live = await f.web.request({
        operation: "live",
        sessionId: id,
        experimentalEnabled: true,
      });
      return f.web.managedControl({
        operation: kind,
        sessionId: id,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        ...(live.turnId ? { turnId: live.turnId } : {}),
        text: "Explicit message",
        experimentalEnabled: true,
      });
    };
    expect(await write("send")).toMatchObject({ accepted: true });
    expect(await write(operation)).toMatchObject({ accepted: true });
    user = "account-b";
    expect(await write(operation)).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "model-unverified",
    });
    expect(f.methods.filter((name) => name === method)).toHaveLength(1);
  });

  it.each([
    "same login",
    "unlisted",
    "notification then release",
    "malformed routing",
    "changed configuration",
    "effort removed from catalog",
    "different tier in the attach reply",
    "different mode in the attach reply",
  ] as const)(
    "checks the original binding with a fresh no-routing catalog on cold resume (%s)",
    async (scenario) => {
      const f = fixture();
      const account = chatgptAccount("account-a");
      let current: unknown = account;
      const combination = { ...listedCodexModel("model-a"), serviceTiers: [{ id: "priority" }] };
      f.setModels([combination]);
      f.setPolicyReply({ reasoningEffort: "low", serviceTier: "priority" });
      f.intercept((method) => (method === "account/read" ? current : undefined));
      expect(await f.send()).toMatchObject({ accepted: true });
      const resident = f.servers.at(-1)!;
      resident.emit("notification", {
        method: "turn/completed",
        params: { threadId: nativeId, turn: { id: "new-turn", status: "failed" } },
      });
      await expect.poll(f.live).toMatchObject({ status: "idle" });
      if (scenario === "notification then release")
        resident.emit("notification", { method: "account/updated", params: { reason: "unknown" } });
      await f.web.managedLifecycle({
        operation: "release",
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
      });
      if (scenario === "unlisted") f.setModels([listedCodexModel("model-b")]);
      if (scenario === "malformed routing") current = { ...account, workspaceRouting: {} };
      if (scenario === "changed configuration")
        writeFileSync(path.join(f.home, "config.toml"), 'model_provider = "other"');
      if (scenario === "effort removed from catalog")
        f.setModels([{ ...combination, supportedReasoningEfforts: [{ reasoningEffort: "high" }] }]);
      if (scenario === "different tier in the attach reply")
        f.setPolicyReply({ reasoningEffort: "low", serviceTier: null });
      if (scenario === "different mode in the attach reply")
        f.setPolicyReply({
          reasoningEffort: "low",
          serviceTier: "priority",
          collaborationMode: {
            mode: "plan",
            settings: { model: "model-a", reasoning_effort: "low" },
          },
        });
      const live = await f.live();
      const from = f.requests.length;
      const response = await f.web.managedResume({
        operation: "resume",
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
      });
      const observed = f.requests.slice(from);
      expect(observed.filter(({ method }) => method === "model/list")).toHaveLength(1);
      if (scenario === "same login") {
        expect(response).toMatchObject({ accepted: true });
        expect(observed.filter(({ method }) => method === "thread/resume")).toEqual([
          expect.objectContaining({
            params: expect.objectContaining({ threadId: nativeId, model: "model-a" }),
          }),
        ]);
      } else if (
        scenario === "different tier in the attach reply" ||
        scenario === "different mode in the attach reply"
      ) {
        expect(response).toMatchObject({ accepted: false, controlOutcome: "unknown" });
        expect(observed.filter(({ method }) => method === "thread/resume")).toHaveLength(1);
        expect(observed.some(({ method }) => method === "turn/start")).toBe(false);
        expect(readManagedRecord(f.root, f.summary.id)).toMatchObject({
          effort: "low",
          service_tier: "priority",
        });
      } else {
        expect(response).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
        expect(observed.some(({ method }) => method === "thread/resume")).toBe(false);
      }
    },
  );

  it.each(["settings", "options"] as const)(
    "retires successful evidence when the first cold %s read already belongs to B",
    async (entry) => {
      const f = fixture();
      let user = "account-a";
      f.intercept((name) =>
        name === "account/read" ? chatgptAccount(user, "workspace-a") : undefined,
      );
      expect(await f.send()).toMatchObject({ accepted: true });
      f.servers.at(-1)!.complete();
      await f.live();
      await f.web.managedLifecycle({
        operation: "release",
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
      });
      user = "account-b";
      if (entry === "settings") expect(await settingsState(f)).toMatchObject({ available: true });
      else expect(await f.web.sessionProviderOptions("codex")).toMatchObject({ available: true });
      user = "account-a";
      f.setModels([listedCodexModel("model-b")]);
      const live = await f.live();
      const before = f.methods.filter((name) => name === "thread/resume").length;
      expect(
        await f.web.managedResume({
          operation: "resume",
          sessionId: f.summary.id,
          requestId: randomUUID(),
          deviceId: "fixture",
          runtimeBootId: live.runtimeBootId,
          expectedRevision: live.revision,
          experimentalEnabled: true,
        }),
      ).toMatchObject({ accepted: false, reason: "model-unverified" });
      expect(f.methods.filter((name) => name === "thread/resume")).toHaveLength(before);
    },
  );

  it.each([true, false])(
    "updates options after direct queue add rejects the model (%s)",
    async (restricted) => {
      const f = fixture();
      const account = chatgptAccount("account-a", "workspace-a");
      f.setServerUserAgent("agentkib/0.177.1");
      f.intercept((method) => (method === "account/read" ? account : undefined));
      expect(await f.send()).toMatchObject({ accepted: true });
      f.intercept((method) => {
        if (method === "account/read") return account;
        if (method === "thread/queue/add")
          return new CodexAppServerError({
            code: 400,
            message: "Synthetic native error",
            data: {
              error: { subreason: restricted ? "model_not_in_accessible_catalog" : "server_busy" },
            },
          });
      });
      const live = await f.live();
      const requestId = randomUUID();
      const request = { operation: "queue-add", requestId, text: "Queued input" };
      expect(await f.sendWithState(live, request)).toMatchObject({
        accepted: false,
        controlOutcome: "unknown",
      });
      expect(await f.sendWithState(live, request)).toMatchObject({ controlOutcome: "unknown" });
      expect(f.methods.filter((method) => method === "thread/queue/add")).toHaveLength(1);
      expect(await f.web.sessionProviderOptions("codex")).toMatchObject({
        models: [
          {
            id: "model-a",
            availability: restricted
              ? { available: false, reason: "account-restricted" }
              : { available: true, verification: "on-use" },
          },
        ],
      });
    },
  );

  it.each(["effort", "tier"] as const)(
    "preserves the staged model and blocks sending after its %s is removed",
    async (part) => {
      const f = fixture();
      const a = listedCodexModel("model-a");
      const b = listedCodexModel("model-b", false);
      const withHigh = [
        ...b.supportedReasoningEfforts,
        { reasoningEffort: "high", description: "High" },
      ];
      const withFast = [{ id: "priority", name: "Fast" }];
      const rows = (narrowed: boolean) => [
        a,
        {
          ...b,
          supportedReasoningEfforts:
            part === "effort" && !narrowed ? withHigh : b.supportedReasoningEfforts,
          serviceTiers: part === "tier" && !narrowed ? withFast : [],
        },
      ];
      f.setModels(rows(false));
      expect(await f.send()).toMatchObject({ accepted: true });
      f.servers.at(-1)!.complete();
      await f.live();
      expect(
        await control(f, "settings", {
          model: "model-b",
          ...(part === "effort" ? { effort: "high" } : { serviceTier: "priority" }),
        }),
      ).toMatchObject({ accepted: true });
      f.setModels(rows(true));
      expect(await control(f, "send")).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "model-unverified",
      });
      expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
      f.setModels(rows(false));
      expect(await control(f, "send")).toMatchObject({ accepted: true });
      expect(f.requests.findLast(({ method }) => method === "turn/start")?.params).toMatchObject({
        model: "model-b",
        ...(part === "effort" ? { effort: "high" } : { serviceTier: "priority" }),
      });
    },
  );

  it("keeps an observed turn unknown and removes native account text from its receipt", async () => {
    const f = fixture();
    expect(await f.send()).toMatchObject({ accepted: true });
    f.servers.at(-1)!.complete();
    expect(await f.live()).toMatchObject({ status: "idle" });
    const raw = "private-fixture@example.invalid";
    f.intercept((method, _params, server) => {
      if (method !== "turn/start") return;
      server.emit("notification", {
        method: "turn/started",
        params: {
          threadId: nativeId,
          turn: { id: "observed-turn", items: [], status: "inProgress" },
        },
      });
      return new CodexAppServerError({
        code: 400,
        message: raw,
        data: { error: { code: "model_not_found", subreason: "model_not_in_accessible_catalog" } },
      });
    });
    const requestId = randomUUID();
    const request = {
      requestId,
      text: "Preserve the original intent",
      expectedRevision: (await f.live()).revision,
    };
    expect(await control(f, "send", request)).toMatchObject({
      accepted: false,
      controlOutcome: "unknown",
    });
    expect(await f.live()).toMatchObject({ status: "outcome-unknown", turnId: "observed-turn" });
    expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
      status: "unknown",
    });
    expect(await control(f, "send", request)).toMatchObject({
      accepted: false,
      controlOutcome: "unknown",
    });
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(2);
    expect(
      JSON.stringify(
        withManagedLedgerReader(f.root, (db) =>
          db.prepare("SELECT result FROM managed_commands WHERE request_id=?").get(requestId),
        ),
      ),
    ).not.toContain(raw);
  });

  it("keeps account read failures out of options and the durable send result", async () => {
    const f = fixture();
    expect(await f.send()).toMatchObject({ accepted: true });
    f.servers.at(-1)!.complete();
    expect(await f.live()).toMatchObject({ status: "idle" });
    const raw = "private-account-read@example.invalid";
    f.intercept((method) =>
      method === "account/read"
        ? new CodexAppServerError({ code: -32603, message: raw, data: { detail: raw } })
        : undefined,
    );
    const options = await f.web.sessionProviderOptions("codex");
    expect(options).toMatchObject({ available: false, reason: "account_unavailable" });
    const requestId = randomUUID();
    const result = await control(f, "send", { requestId });
    expect(result).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      error: "account_unavailable",
    });
    const stored = withManagedLedgerReader(f.root, (db) =>
      db.prepare("SELECT result FROM managed_commands WHERE request_id=?").get(requestId),
    );
    expect(stored?.result).toEqual(expect.stringContaining("account_unavailable"));
    expect(JSON.stringify({ options, result, stored })).not.toContain(raw);
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
  });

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
        ...(when === "before native write"
          ? { error: "account_unavailable" }
          : { reason: "model-unverified" }),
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
    ["effort", { model: "model-a", effort: "high" }],
    ["Fast", { model: "model-a", serviceTier: "priority" }],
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
        expect(await control(f, "send")).toMatchObject({ accepted: true });
        server.complete();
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
    const send = async (revision: unknown) =>
      restarted.managedControl({
        operation: "send",
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: state.runtimeBootId,
        expectedRevision: revision,
        experimentalEnabled: true,
        text: "Continue after clear",
      });
    const before = f.methods.length;
    expect(await send(state.revision)).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "model-unverified",
    });
    expect(f.methods.slice(before)).not.toContain("thread/resume");
    expect(f.methods.slice(before)).not.toContain("turn/start");
    expect(
      await restarted.managedControl({
        operation: "settings",
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: state.runtimeBootId,
        expectedRevision: state.revision,
        experimentalEnabled: true,
        model: "model-a",
        effort: null,
        serviceTier: null,
      }),
    ).toMatchObject({ accepted: true });
    const selected = await restarted.request({
      operation: "live",
      sessionId: f.summary.id,
      experimentalEnabled: true,
    });
    expect(await send(selected.revision)).toMatchObject({ accepted: true });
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

  it.each([true, false])(
    "applies the same model admission to a fork after a native catalog rejection (%s)",
    async (restricted) => {
      const f = fixture();
      f.setModels(catalog);
      f.setSourceSettings("model-a", "low");
      expect(
        await action(f, f.summary.id, "settings", { model: "model-a", effort: "low" }),
      ).toMatchObject({ accepted: true });
      expect(await f.send()).toMatchObject({ accepted: true });
      f.servers.at(-1)!.complete();
      await f.live();
      if (restricted) {
        f.setTurnFailure(
          new CodexAppServerError({ code: 400, message: "model_not_in_accessible_catalog" }),
        );
        expect(await action(f, f.summary.id, "send")).toMatchObject({
          reason: "account-restricted",
        });
        f.setTurnFailure(undefined);
      }
      expect(await forkResult(f)).toMatchObject(
        restricted
          ? { accepted: false, reason: "account-restricted", controlOutcome: "not-dispatched" }
          : { accepted: true },
      );
      expect(f.requests.filter(({ method }) => method === "thread/fork")).toHaveLength(
        restricted ? 0 : 1,
      );
    },
  );

  it("does not fork an unlisted inherited selection without execution evidence", async () => {
    const f = fixture();
    f.setModels(catalog);
    f.setSourceSettings("unlisted-source-model", "low");
    expect(await forkResult(f)).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "model-unverified",
    });
    expect(f.methods).not.toContain("thread/fork");
    expect(readUnknownManagedCommands(f.root, f.summary.id)).toEqual([]);
  });

  it("preserves the inherited selection when the app-server cannot verify its catalog", async () => {
    const f = fixture();
    f.setSourceSettings("model-a", "low");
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
    expect(await action(f, id, "send")).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
    });
    expect(f.methods).not.toContain("thread/resume");
    expect(f.methods).not.toContain("turn/start");
    expect(readManagedRecord(f.root, id)?.model).toBe("model-a");
  });

  it.each([
    [{ model: "invented-model" }, "unsupported-model"],
    [{ model: "model-a", effort: "invented-effort" }, "unsupported-effort"],
  ] as const)("continues to validate explicit user settings %s", async (settings, error) => {
    const f = fixture();
    f.setModels(catalog);
    const id = await fork(f);
    const before = readManagedRecord(f.root, id);
    const result = await action(f, id, "settings", settings);
    expect(result).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
    });
    expect(result.reason ?? result.error).toBe(error);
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
    f.setPolicyReply({ reasoningEffort: "low" });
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
      f.setSourceSettings("source-model", "low");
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
        { params: { model: "source-model", effort: "low" } },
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
    expect(rejected).toMatchObject({ accepted: false, controlOutcome: "unknown" });
    expect(f.methods.filter((method) => method === "thread/resume")).toHaveLength(1);
    expect(f.methods).not.toContain("turn/start");
    expect(readUnknownManagedCommands(f.root, f.summary.id)).toHaveLength(1);
    expect(
      readControlReceipt(f.root, { requestId: rejected.requestId, deviceId: "fixture" }),
    ).toMatchObject({ status: "unknown" });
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
      await confirmCodexModel(f.web, f.summary.id);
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
    await confirmCodexModel(f.web, f.summary.id);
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
      const selected = proof ? await confirmCodexModel(restarted, f.summary.id) : live;
      const result = await restarted.managedControl({
        operation: "send",
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: selected.runtimeBootId,
        expectedRevision: selected.revision,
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

  it.each(["idle", "active"] as const)(
    "uses independent resident idle evidence for a partial Codex resume page (%s)",
    async (status) => {
      const f = fixture(true);
      f.setServerUserAgent("agentkib/0.167.0");
      f.setPolicyReply({
        thread: { id: nativeId, cwd: f.workspace, status: { type: status }, turns: [] },
        initialTurnsPage: {
          data: [
            {
              id: "partial-active",
              status: status === "active" ? "inProgress" : "completed",
              items: [],
            },
          ],
          nextCursor: "older-turns",
        },
      });
      const first = await f.send();
      expect(first).toMatchObject({ accepted: status === "idle" });
      if (status === "idle") {
        expect(f.methods).not.toContain("thread/read");
        return;
      }
      const active = await f.live();
      expect(active).toMatchObject({ status: "running", turnId: "partial-active" });
      f.intercept((method, params) =>
        method === "turn/steer" ? { turnId: params.expectedTurnId } : undefined,
      );
      const steered = await f.sendWithState(active, {
        operation: "steer",
        turnId: "partial-active",
      });
      expect(steered).toMatchObject({
        accepted: false,
        reason: "model-unverified",
        controlOutcome: "not-dispatched",
      });
      expect(f.methods).not.toContain("turn/steer");
      f.setReadTurns([{ id: "partial-active", status: "completed", items: [] }]);
      f.servers.at(-1)!.complete({ id: "partial-active" });
      expect(
        await f.web.managedReconcile({
          operation: "reconcile",
          sessionId: f.summary.id,
          deviceId: "fixture",
          requestId: randomUUID(),
        }),
      ).toMatchObject({ reconciled: true });
      expect(await f.send()).toMatchObject({ accepted: true });
      expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
    },
  );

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
      controlOutcome: "unknown",
    });
    expect(readUnknownManagedCommands(f.root, f.summary.id)).toHaveLength(1);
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
      const atWrite = readUnknownManagedCommands(f.root, f.summary.id);
      expect(atWrite).toEqual([expect.objectContaining({ requestId })]);
      expect(atWrite[0]?.evidence?.attachmentOnly === true).toBe(method === "thread/resume");
      const closing = f.web.closeAsync();
      const sent = await sending;
      await closing;
      expect(sent).toMatchObject({ controlOutcome: "unknown" });
      const unresolved = readUnknownManagedCommands(f.root, f.summary.id);
      expect(unresolved).toEqual(atWrite);
      expect(f.methods.filter((name) => name === "turn/start")).toHaveLength(
        Number(method === "turn/start"),
      );
      expect(commandOperations(f.root, f.summary.id)).toEqual(["send"]);
      expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
        status: "unknown",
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

  it("settles and replays a confirmed native Codex queue withdrawal", async () => {
    const f = fixture();
    f.setServerUserAgent("agentkib/0.167.0");
    expect(await f.send()).toMatchObject({ accepted: true });

    const pending = { id: "native-item", clientUserMessageId: randomUUID() };
    let queue = [pending];
    f.intercept((method, params) => {
      if (method === "thread/queue/list") return { data: queue, nextCursor: null };
      if (method === "thread/queue/delete") {
        expect(params).toEqual({ threadId: nativeId, queuedSubmissionId: pending.id });
        queue = [];
        return { deleted: true };
      }
    });
    const live = await f.live();
    const request = {
      operation: "queue-delete",
      queuedSubmissionId: pending.id,
      sessionId: f.summary.id,
      requestId: randomUUID(),
      deviceId: "fixture",
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
    };
    const reply = await f.web.managedControl(request);
    expect(reply).toMatchObject({ accepted: true, completed: true });
    expect(
      readControlReceipt(f.root, {
        requestId: request.requestId,
        deviceId: request.deviceId,
      }),
    ).toMatchObject({
      operation: "queue-delete",
      status: "accepted",
      ack: reply,
    });
    await expect(f.web.managedControl(request)).resolves.toEqual(reply);
    expect(f.methods.filter((method) => method === "thread/queue/delete")).toHaveLength(1);
  });

  it.each(["resident", "temporary reader"] as const)(
    "discards an in-flight native queue after a binding change with a %s",
    async (mode) => {
      const f = fixture();
      const sessionId = f.summary.id;
      expect(await f.send()).toMatchObject({ accepted: true });
      let web = f.web;
      if (mode === "temporary reader") web = await reopenHostQueue(f);
      const alternate = path.join(f.root, "another-home");
      mkdirSync(alternate);
      const home = vi.spyOn(f.readers, "codexHome");
      const entered = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<unknown>();
      f.intercept((method) => {
        if (method !== "thread/queue/list") return;
        entered.resolve();
        return reply.promise;
      });
      const reading = web.managedQueueList({ operation: "queue-list", sessionId });
      await entered.promise;
      home.mockReturnValue(alternate);
      reply.resolve({ data: [{ id: "old-native-item" }], nextCursor: null });
      await expect(reading).rejects.toThrow(/^codex-home-changed$/);
      home.mockRestore();
      f.intercept(() => undefined);
      expect(await web.managedQueueList({ operation: "queue-list", sessionId })).toMatchObject({
        data: [],
        complete: true,
      });
      expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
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
        const afterWrite = { complete: true, data: [{ id: "after-write" }] };
        if (userAgent) {
          // The hosted queue changes eligibility during dispatch. A read already
          // in progress must not claim the post-write result under its old witness.
          await expect(second).rejects.toThrow("session-unavailable");
          await expect(later).rejects.toThrow("session-unavailable");
        } else {
          await expect(second).resolves.toMatchObject(afterWrite);
          await expect(later).resolves.toMatchObject(afterWrite);
        }
        await expect(f.web.managedQueueList(request)).resolves.toMatchObject(afterWrite);
        expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(2);
        expect(f.servers).toHaveLength(3);
      } finally {
        allowClose.resolve();
        for (const page of pages) page.resolve({ data: [], nextCursor: null });
        await Promise.allSettled([second, later]);
      }
    },
  );

  it("requires the resident thread binding even without a native queue", async () => {
    const f = fixture();
    f.setServerUserAgent("agentkib/0.147.0");
    f.withoutQueue();
    await f.send();
    await f.send({ operation: "queue-add", text: "Hosted input" });
    await f.send({ operation: "queue-pause" });
    const request = { operation: "queue-list", sessionId: f.summary.id };
    const current = { complete: true, data: [{ text: "Hosted input" }] };
    await expect(f.web.managedQueueList(request)).resolves.toMatchObject(current);
    const native = vi.spyOn(ManagedCodexState.prototype, "nativeId", "get");
    native.mockReturnValue("different-native-thread");
    try {
      await expect(f.web.managedQueueList(request)).rejects.toMatchObject({
        refusal: { category: "ineligible", code: "native-session-unconfirmed" },
      });
    } finally {
      native.mockRestore();
    }
    await expect(f.web.managedQueueList(request)).resolves.toMatchObject(current);
  });

  it("projects an unregistered binding refusal without replacing the witness", async () => {
    const f = fixture();
    await f.send();
    const record = readManagedRecord(f.root, f.summary.id)!;
    const refusal = new HostReadRefusal("fixture-new-capability-refusal", "ineligible");
    const queues = captureCodexQueueCapabilities({ dataDir: f.root, store: f.store }, record, {
      assertHome: () => f.home,
      homeEntry: () => f.home,
      userHomeEntries: () => [f.home, f.root],
      cwd: () => {
        throw refusal;
      },
    });
    const observed = queues.deliveryRefusal(undefined);
    expect(observed).toBe(refusal);
    const features = { "queue-list": { available: true }, "queue-delete": { available: true } };
    restrictCodexQueueFeatures(features, observed!.refusal.code);
    expect(features).toEqual({
      "queue-list": { available: false, reason: "fixture-new-capability-refusal" },
      "queue-delete": { available: false, reason: "fixture-new-capability-refusal" },
    });
  });

  it("binds execution-directory safety to every runtime user-home input", async () => {
    const f = fixture(true);
    const record = {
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
    } as const;
    saveManagedRecord(f.root, record);
    const checks = {
      assertHome: () => f.home,
      homeEntry: () => f.home,
      userHomeEntries: () => [f.home, f.root],
      cwd: (_record, _observeEntry, observeSafety) =>
        checkedCodexExecutionDirectory(f.workspace, { HOME: f.root }, observeSafety),
    };
    expect(() => codexQueueLocation({ store: f.store }, record, checks)).not.toThrow();
    const unsafe = {
      ...checks,
      cwd: (_record, _observeEntry, observeSafety) =>
        checkedCodexExecutionDirectory(f.root, { HOME: f.root }, observeSafety),
    };
    expect(() => codexQueueLocation({ store: f.store }, record, unsafe)).toThrow(
      expect.objectContaining({
        refusal: expect.objectContaining({ code: REMOTE_ERROR_CODES.codexSessionDirectoryUnsafe }),
      }),
    );
  });

  const coldQueueRead = ["thread/read", "thread/queue/list"];
  const recheckedColdQueueRead = [...coldQueueRead, "thread/read"];
  it.each([
    ["normal page", "complete", coldQueueRead],
    ["stable source", "partial", recheckedColdQueueRead],
    ["physical directory alias", "partial", recheckedColdQueueRead],
    ["changed thread", "thread-identity-mismatch", recheckedColdQueueRead],
    [
      "changed to sibling",
      REMOTE_ERROR_CODES.codexSessionDirectoryUnverified,
      recheckedColdQueueRead,
    ],
    [
      "changed to subdirectory",
      REMOTE_ERROR_CODES.codexSessionDirectoryUnverified,
      recheckedColdQueueRead,
    ],
    ["missing directory", REMOTE_ERROR_CODES.codexSessionDirectoryMissing, ["thread/read"]],
    ["refusal on page read", "original refusal", coldQueueRead],
    ["failed directory recheck", "original I/O failure", recheckedColdQueueRead],
  ] as const)(
    "observes the original native source when reading a hosted queue: %s",
    async (scenario, expected, calls) => {
      const f = fixture();
      const sessionId = f.summary.id;
      const firstDirectory =
        scenario === "changed to sibling" ? path.join(f.workspace, "original") : f.workspace;
      const otherDirectory = path.join(f.workspace, "alternate");
      mkdirSync(firstDirectory, { recursive: true });
      mkdirSync(otherDirectory);
      const alias = path.join(f.root, "native-directory-alias");
      if (scenario === "physical directory alias") symlinkSync(firstDirectory, alias, "junction");
      f.setCwd(firstDirectory);
      f.setServerUserAgent("agentkib/0.167.0");
      await f.send();
      await f.send({ operation: "queue-add", text: "Hosted input" });
      await f.send({ operation: "queue-pause" });
      const runner = f.servers.at(-1)!;
      runner.complete();
      await runner.close();
      saveManagedRecord(f.root, { ...readManagedRecord(f.root, sessionId)!, released: false });
      const alternate = path.join(f.root, "another-home");
      mkdirSync(alternate);
      const home = vi.spyOn(f.readers, "codexHome");
      const refusal = new HostReadRefusal("fixture-new-read-refusal", "ineligible");
      const verificationFailure = new Error("Fixture directory recheck failed");
      let identityReads = 0;
      f.intercept((method) => {
        if (method === "thread/read") {
          identityReads++;
          if (scenario === "missing directory")
            return { thread: { id: nativeId, cwd: path.join(f.workspace, "missing") } };
          if (identityReads !== 2) return;
          if (scenario === "changed thread")
            return { thread: { id: "a-different-thread", cwd: firstDirectory } };
          if (scenario === "failed directory recheck") return verificationFailure;
          if (scenario === "changed to sibling" || scenario === "changed to subdirectory")
            return { thread: { id: nativeId, cwd: otherDirectory } };
          if (scenario === "physical directory alias")
            return { thread: { id: nativeId, cwd: alias } };
        }
        if (method !== "thread/queue/list") return;
        if (scenario === "normal page") return { data: [{ id: "native-entry" }], nextCursor: null };
        if (scenario === "refusal on page read") {
          home.mockReturnValue(alternate);
          return refusal;
        }
        return new Error("Fixture native queue page unavailable");
      });
      const request = { operation: "queue-list", sessionId };
      const beforeRead = f.methods.length;
      try {
        const reading = f.web.managedQueueList(request);
        if (expected === "complete")
          await expect(reading).resolves.toMatchObject({
            complete: true,
            data: [{ id: "native-entry" }, { text: "Hosted input" }],
          });
        else if (expected === "partial")
          await expect(reading).resolves.toMatchObject({
            complete: false,
            data: [{ text: "Hosted input" }],
          });
        else if (expected === "original refusal") await expect(reading).rejects.toBe(refusal);
        else if (expected === "original I/O failure")
          await expect(reading).rejects.toBe(verificationFailure);
        else
          await expect(reading).rejects.toMatchObject({
            refusal: { category: "ineligible", code: expected },
          });
        expect(f.methods.slice(beforeRead)).toEqual(calls);
      } finally {
        home.mockRestore();
      }
      f.intercept((method) =>
        method === "thread/queue/list" ? { data: [{ id: "fresh" }], nextCursor: null } : undefined,
      );
      const beforeRecovery = f.methods.length;
      await expect(f.web.managedQueueList(request)).resolves.toMatchObject({
        complete: true,
        data: [{ id: "fresh" }, { text: "Hosted input" }],
      });
      expect(f.methods.slice(beforeRecovery)).toEqual(coldQueueRead);
    },
  );

  it.each(["transport closed", "witnessed refusal"] as const)(
    "can open a writer while a cold reader gets a %s during identity verification",
    async (scenario) => {
      const f = fixture();
      await f.send();
      const managed = f.servers.at(-1)!;
      managed.complete();
      await managed.close();
      saveManagedRecord(f.root, { ...readManagedRecord(f.root, f.summary.id)!, released: false });
      const verifying = Promise.withResolvers<void>();
      const thread = Promise.withResolvers<unknown>();
      const refusal = new HostReadRefusal("fixture-preflight-refusal", "ineligible");
      let reader: (typeof f.servers)[number] | undefined;
      f.intercept((method, _params, server) => {
        if (method !== "thread/read" || reader) return;
        reader = server;
        const close = server.close.bind(server);
        server.close = async () => {
          await close();
          thread.reject(
            scenario === "witnessed refusal"
              ? refusal
              : new Error("Codex app-server session closed"),
          );
        };
        verifying.resolve();
        return thread.promise;
      });
      const read = f.web.managedQueueList({ operation: "queue-list", sessionId: f.summary.id });
      const settled = Promise.allSettled([read]);
      await verifying.promise;
      try {
        await expect(f.send()).resolves.toMatchObject({ accepted: true });
        if (scenario === "witnessed refusal") await expect(read).rejects.toBe(refusal);
        else await expect(read).resolves.toMatchObject({ complete: true, data: [] });
        expect(reader?.closed).toBe(true);
        expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(2);
        expect(f.servers).toHaveLength(3);
      } finally {
        thread.resolve({ thread: { id: nativeId, cwd: f.workspace } });
        await settled;
      }
    },
  );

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
          controlOutcome: "unknown",
          reason: "control-outcome-unconfirmed",
        });
        expect(turn).toBeUndefined();
      }
      expect(readUnknownManagedCommands(f.root, f.summary.id)).toHaveLength(nativeMatch ? 0 : 1);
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
      controlOutcome: "unknown",
    });
    expect(readUnknownManagedCommands(f.root, f.summary.id)).toHaveLength(1);
    expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
      found: true,
      status: "unknown",
      operation: "send",
    });
    expect(commandOperations(f.root, f.summary.id)).toEqual(["send"]);
    f.setFailure(undefined);
    expect(await f.live()).toMatchObject({
      sendEnabled: false,
      reason: "control-outcome-unconfirmed",
    });
    expect(f.methods.filter((method) => method === "thread/resume")).toHaveLength(1);
    expect(f.follower).not.toHaveBeenCalled();
    expect(f.methods).not.toContain("turn/start");
    expect(await f.send()).toMatchObject({
      accepted: false,
      reason: "control-outcome-unconfirmed",
    });
    expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(0);
  });

  it("keeps an attachment-only receipt pending when native input recovery is requested", async () => {
    const f = fixture();
    f.setFailure(new CodexAppServerTimeout());
    const requestId = randomUUID();
    expect(await f.send({ requestId })).toMatchObject({
      accepted: false,
      controlOutcome: "unknown",
    });
    const receipt = readControlReceipt(f.root, { requestId, deviceId: "fixture" });
    if (!isPendingNativeReceipt(receipt)) throw new Error("expected the original pending receipt");
    expect(acceptNativeControlReceipt(f.root, "fixture", receipt)).toMatchObject({
      status: "unknown",
    });
    expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toEqual(receipt);
    expect(f.methods.filter((method) => method === "thread/resume")).toHaveLength(1);
    expect(f.methods).not.toContain("turn/start");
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
    const readCapabilities = () =>
      f.web.managedQuery({
        operation: "capabilities",
        sessionId: f.summary.id,
        experimentalEnabled: true,
      });
    expect(await readCapabilities()).toMatchObject({
      features: { send: { available: false }, settings: { available: false } },
    });
    expect(f.requests.filter(({ method }) => method === "thread/read")).toEqual([]);
    expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
      status: "unknown",
    });
    const live = await f.live();
    const capabilities = await readCapabilities();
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

  it.each(["single", "missing", "same-turn-repeat", "foreign-neighbor", "conflict"] as const)(
    "reconciles a lost turn response on restart only for the same request ID (match: %s)",
    async (proof) => {
      const f = fixture();
      const firstLive = await f.live();
      const requestId = randomUUID();
      const matches = proof !== "missing" && proof !== "conflict";
      f.setTurnFailure(new Error("native turn response lost"));
      expect(await f.sendWithState(firstLive, { requestId })).toMatchObject({
        controlOutcome: "unknown",
      });
      await f.web.closeAsync();
      const row = (id: string, clientId: string) => ({
        id,
        status: "completed",
        items: [{ id: `input-${id}`, type: "userMessage", clientId, content: [] }],
      });
      const first = row("started-before-shutdown", proof === "missing" ? randomUUID() : requestId);
      f.setReadTurns([
        first,
        ...(proof === "same-turn-repeat" ? [first] : []),
        ...(proof === "foreign-neighbor" || proof === "conflict"
          ? [row("another-turn", proof === "conflict" ? requestId : randomUUID())]
          : []),
      ]);
      const readStart = f.requests.length;
      const restarted = new WebReadRequests(f.store, f.readers, f.root, () => 0n, {
        CODEX_HOME: f.home,
        HOME: f.root,
        PATH: f.bin,
      });
      cleanups.push(() => restarted.closeAsync());
      const readCapabilities = () =>
        restarted.managedQuery({
          operation: "capabilities",
          sessionId: f.summary.id,
          experimentalEnabled: true,
        });
      expect(await readCapabilities()).toMatchObject({
        features: { send: { available: false }, settings: { available: false } },
      });
      expect(f.requests.slice(readStart)).toEqual([]);
      expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
        status: "unknown",
      });
      const live = await restarted.request({
        operation: "live",
        sessionId: f.summary.id,
        experimentalEnabled: true,
      });
      const capabilities = await readCapabilities();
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

  it.each(["reconcile", "inspect", "live"] as const)(
    "keeps conflicting recovered Codex input under its original receipt via %s",
    async (via) => {
      const f = fixture();
      expect(await f.send()).toMatchObject({ accepted: true });
      const runner = f.servers.at(-1)!;
      runner.complete();
      const requestId = randomUUID();
      f.setTurnFailure(new Error("native turn response lost"));
      expect(await f.send({ requestId })).toMatchObject({ controlOutcome: "unknown" });
      f.setTurnFailure(undefined);
      const row = (id: string) => ({
        id,
        status: "completed",
        items: [{ id: `input-${id}`, type: "userMessage", clientId: requestId, content: [] }],
      });
      f.setReadTurns([row("first-match"), row("second-match")]);
      const before = f.requests.length;
      const sessionId = f.summary.id;
      const result =
        via === "reconcile"
          ? await f.web.managedReconcile({
              operation: "reconcile",
              sessionId,
              deviceId: "fixture",
              requestId: randomUUID(),
            })
          : via === "inspect"
            ? await f.web.managedQuery({
                operation: "inspect",
                sessionId,
                experimentalEnabled: true,
              })
            : await f.live();
      expect(result).toMatchObject({ reason: "control-outcome-unconfirmed" });
      expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
        status: "unknown",
      });
      expect(f.requests.slice(before)).toEqual([
        { method: "thread/read", params: { threadId: nativeId, includeTurns: true } },
        ...(via === "inspect"
          ? [{ method: "thread/read", params: { threadId: nativeId, includeTurns: false } }]
          : []),
      ]);
    },
  );

  it.each([
    ["reconcile", "none"],
    ["inspect", "none"],
    ["live", "none"],
    ["reconcile", "partial"],
    ["inspect", "partial"],
    ["live", "partial"],
  ] as const)(
    "keeps recovering Codex occupancy with %s while receipt evidence is %s",
    async (via, coverage) => {
      const f = fixture();
      expect(await f.send()).toMatchObject({ accepted: true });
      const runner = f.servers.at(-1)!;
      runner.complete();
      const requestId = randomUUID();
      f.setTurnFailure(new Error("native turn response lost"));
      expect(await f.send({ requestId })).toMatchObject({ controlOutcome: "unknown" });
      f.setTurnFailure(undefined);
      const unrelatedTurn = randomUUID();
      const sessionId = f.summary.id;
      const another = randomUUID();
      if (coverage === "partial") {
        claimManagedCommand(f.root, another, sessionId, "fixture", "fixture", {
          executionMode: "codex-managed",
          operation: "send",
          workspaceId: "workspace",
        });
        dispatchManagedCommand(f.root, another);
      }
      const row = (clientId: string, id = "resolved-send") => ({
        id,
        status: "completed",
        items: [{ id: `input-${id}`, type: "userMessage", clientId, content: [] }],
      });
      f.setReadTurns([
        ...(coverage === "partial" ? [row(requestId)] : []),
        { id: unrelatedTurn, status: "inProgress", items: [] },
      ]);
      if (via === "reconcile")
        await f.web.managedReconcile({
          operation: "reconcile",
          sessionId,
          deviceId: "fixture",
          requestId: randomUUID(),
        });
      else if (via === "inspect")
        await f.web.managedQuery({ operation: "inspect", sessionId, experimentalEnabled: true });
      else await f.live();
      if (coverage === "none")
        expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
          status: "unknown",
        });
      else
        expect(
          readControlReceipt(f.root, { requestId: another, deviceId: "fixture" }),
        ).toMatchObject({ status: "unknown" });
      // The next page proves delivery of the original write, but does not end the
      // unrelated, previously observed turn. A receipt can only resolve the first fact.
      f.setReadTurns([
        row(requestId),
        ...(coverage === "partial" ? [row(another, "resolved-additional-send")] : []),
      ]);
      const receipt = await f.web.managedReconcile({
        operation: "reconcile",
        sessionId,
        deviceId: "fixture",
        requestId: randomUUID(),
      });
      expect(receipt).toMatchObject({ reconciled: true });
      expect(readControlReceipt(f.root, { requestId, deviceId: "fixture" })).toMatchObject({
        status: "accepted",
      });
      const frames = () => f.requests.filter(({ method }) => method === "turn/start").length;
      const withoutNext = frames();
      expect(await f.send()).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
      expect(frames()).toBe(withoutNext);
      runner.complete({ id: unrelatedTurn });
      expect(await f.send()).toMatchObject({ accepted: true });
      expect(frames()).toBe(withoutNext + 1);
    },
  );

  it.each([
    "proved",
    "same-round-rollout",
    "conflicting-rollout",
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
    const proved = previous === "proved" || previous === "same-round-rollout";
    const round = (turnId: string, clientId: string) => ({
      type: "event_msg",
      payload: {
        type: "item_completed",
        thread_id: nativeId,
        turn_id: turnId,
        item: { type: "UserMessage", client_id: clientId },
      },
    });
    const rows = [
      round(
        "previous-turn",
        proved || previous === "conflicting-rollout" ? requestId : randomUUID(),
      ),
      ...(previous === "same-round-rollout" ? [round("previous-turn", requestId)] : []),
      ...(previous === "conflicting-rollout" ? [round("another-turn", requestId)] : []),
    ];
    writeFileSync(transcript, f.history + rows.map((row) => JSON.stringify(row) + "\n").join(""));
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
    const stillFenced = busy || previous === "native-queue" || previous === "conflicting-rollout";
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
      status: proved ? "accepted" : "unknown",
    });
    expect(readUnknownManagedCommands(f.root, f.summary.id).map((row) => row.requestId)).toEqual(
      busy || previous === "conflicting-rollout"
        ? [requestId]
        : previous === "native-queue"
          ? [queuedId]
          : [],
    );
    if (stillFenced) return;

    expect(await restarted.managedControl(request)).toMatchObject({
      requestId,
      accepted: proved,
      controlOutcome: proved ? "accepted" : "unknown",
    });
    expect(f.requests).toEqual(calls);
    const controls = await provider.workerLive(f.summary.id, true, "send");
    expect(controls.sendEnabled).toBe(true);
    const selected = await confirmCodexModel(restarted, f.summary.id);
    const nextId = randomUUID();
    expect(
      await restarted.managedControl({
        ...request,
        text: "Next delegation",
        requestId: nextId,
        runtimeBootId: selected.runtimeBootId,
        expectedRevision: selected.revision,
      }),
    ).toMatchObject({ accepted: true, requestId: nextId });
    expect(
      f.requests
        .filter(({ method }) => method === "turn/start")
        .map(({ params }) => (params as { clientUserMessageId: string }).clientUserMessageId),
    ).toEqual([requestId, nextId]);
    expect(receipt()).toMatchObject({ status: proved ? "accepted" : "unknown" });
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

  it.each(["idle", "leave", "explicit", "cold release"] as const)(
    "projects the released queue after %s without reclaiming it on read",
    async (cause) => {
      vi.useFakeTimers();
      const publish = vi.fn();
      const f = fixture(false, undefined, {}, publish);
      f.setServerUserAgent("agentkib/0.167.0");
      const sessionId = f.summary.id;
      let web = f.web;
      const capabilities = () =>
        web.managedQuery({ operation: "capabilities", sessionId, experimentalEnabled: true });
      const queue = () => web.managedQueueList({ operation: "queue-list", sessionId });
      expect(await capabilities()).not.toMatchObject({
        features: { "queue-list": { reason: REMOTE_ERROR_CODES.sessionReleased } },
      });
      expect(await f.send()).toMatchObject({ accepted: true });
      expect(await queue()).toMatchObject({ data: [], complete: true });
      f.servers[0]!.complete();
      expect(await f.live()).toMatchObject({ status: "idle" });
      publish.mockClear();
      if (cause === "cold release") web = await reopenHostQueue(f, publish);
      if (cause === "explicit" || cause === "cold release") {
        expect(
          await web.managedLifecycle({
            operation: "release",
            sessionId,
            requestId: randomUUID(),
            deviceId: "fixture",
          }),
        ).toMatchObject({ accepted: true, released: true });
      } else {
        if (cause === "leave") f.leave();
        await vi.advanceTimersByTimeAsync(cause === "leave" ? 1_000 : 61_000);
        f.observe();
      }
      expect(f.servers[0]!.closed).toBe(true);
      const durable = readManagedRecord(f.root, sessionId);
      expect(durable?.released).toBe(true);
      const methods = [...f.methods];
      expect(await capabilities()).toMatchObject({
        features: {
          "queue-list": { available: false, reason: REMOTE_ERROR_CODES.sessionReleased },
          send: { available: true },
        },
      });
      await expect(queue()).rejects.toThrow(/^session-released$/);
      await expect(queue()).rejects.toThrow(/^session-released$/);
      expect(f.methods).toEqual(methods);
      expect(f.start).toHaveBeenCalledTimes(1);
      expect(readManagedRecord(f.root, sessionId)).toEqual(durable);
      expect(publish.mock.calls.filter(([, type]) => type === "invalidate")).toEqual([
        [sessionId, "invalidate", { domains: ["capabilities", "ownership"] }],
      ]);
    },
  );

  it.each(["cold restart", "in-flight probe"] as const)(
    "refuses release evidence from a different current Codex home after %s",
    async (timing) => {
      const f = fixture();
      const sessionId = f.summary.id;
      expect(await f.send()).toMatchObject({ accepted: true });
      f.servers[0]!.complete();
      await f.live();
      await f.web.managedLifecycle({
        operation: "release",
        sessionId,
        requestId: randomUUID(),
        deviceId: "fixture",
      });
      const web = await reopenHostQueue(f);
      const nextHome = path.join(f.root, "another-codex-home");
      mkdirSync(nextHome);
      const home = vi.spyOn(f.readers, "codexHome");
      const checking = Promise.withResolvers<void>();
      const resumeCheck = Promise.withResolvers<boolean>();
      if (timing === "in-flight probe") {
        vi.spyOn(CodexDesktopFollower.prototype, "handoffLive").mockImplementationOnce(() => {
          checking.resolve();
          return resumeCheck.promise;
        });
      } else home.mockReturnValue(nextHome);
      // Both homes can resolve the same original native ID and directory in this fixture.
      expect(f.readers.verifiedCodexControlDirectory(nativeId)).toMatchObject({
        id: nativeId,
        cwd: f.workspace,
      });
      const record = readManagedRecord(f.root, sessionId);
      const methods = [...f.methods];
      const response = web.managedQuery({
        operation: "capabilities",
        sessionId,
        experimentalEnabled: true,
      });
      if (timing === "in-flight probe") {
        try {
          await checking.promise;
          home.mockReturnValue(nextHome);
        } finally {
          resumeCheck.resolve(false);
        }
      }
      if (timing === "in-flight probe")
        await expect(response).rejects.toMatchObject({ refusal: { code: "codex-home-changed" } });
      else
        await expect(response).resolves.toMatchObject({
          features: { "queue-list": { available: false, reason: "codex-home-changed" } },
        });
      await expect(web.managedQueueList({ operation: "queue-list", sessionId })).rejects.toThrow(
        /^codex-home-changed$/,
      );
      expect(readManagedRecord(f.root, sessionId)).toEqual(record);
      expect(f.methods).toEqual(methods);
      expect(f.start).toHaveBeenCalledTimes(1);
    },
  );

  it.each([true, false])(
    "reproves a missing legacy cwd from native evidence (%s)",
    async (proven) => {
      const f = fixture();
      const sessionId = f.summary.id;
      expect(await f.send()).toMatchObject({ accepted: true });
      f.servers[0]!.complete();
      await f.live();
      await f.web.managedLifecycle({
        operation: "release",
        sessionId,
        requestId: randomUUID(),
        deviceId: "fixture",
      });
      const record = readManagedRecord(f.root, sessionId)!;
      delete record.cwd;
      saveManagedRecord(f.root, record);
      const web = await reopenHostQueue(f);
      if (!proven) vi.spyOn(f.readers, "verifiedCodexControlDirectory").mockReturnValue(undefined);
      const reason = proven
        ? REMOTE_ERROR_CODES.sessionReleased
        : "codex-session-directory-unverified";
      expect(
        await web.managedQuery({ operation: "capabilities", sessionId, experimentalEnabled: true }),
      ).toMatchObject({ features: { "queue-list": { available: false, reason } } });
      await expect(web.managedQueueList({ operation: "queue-list", sessionId })).rejects.toThrow(
        reason,
      );
      expect(readManagedRecord(f.root, sessionId)).toEqual(record);
      expect(f.start).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["explicit", "idle", "closing", "unknown close"] as const)(
    "rechecks hot queue capabilities after a preflight crosses %s",
    async (transition) => {
      vi.useFakeTimers();
      const f = fixture();
      f.setServerUserAgent("agentkib/0.167.0");
      const sessionId = f.summary.id;
      expect(await f.send()).toMatchObject({ accepted: true });
      const runner = f.servers[0]!;
      runner.complete();
      expect(await f.live()).toMatchObject({ status: "idle" });
      const query = () =>
        f.web.managedQuery({ operation: "capabilities", sessionId, experimentalEnabled: true });
      expect(await query()).toMatchObject({ features: { "queue-list": { available: true } } });
      if (transition === "idle") await vi.advanceTimersByTimeAsync(59_999);

      const checking = Promise.withResolvers<void>();
      const preflight = Promise.withResolvers<Awaited<ReturnType<typeof f.version>>>();
      f.version.mockImplementationOnce(() => {
        checking.resolve();
        return preflight.promise;
      });
      const delayed = query();
      const startedClose = Promise.withResolvers<void>();
      const allowClose = Promise.withResolvers<void>();
      let release: Promise<unknown> | undefined;
      try {
        await checking.promise;
        if (transition === "idle") {
          await vi.advanceTimersByTimeAsync(1_001);
          expect(runner.closed).toBe(true);
        } else {
          if (transition === "closing") {
            const close = runner.close.bind(runner);
            vi.spyOn(runner, "close").mockImplementationOnce(async () => {
              startedClose.resolve();
              await allowClose.promise;
              await close();
            });
          }
          if (transition === "unknown close")
            runner.closeFailure = new Error("native close failed");
          release = f.web.managedLifecycle({
            operation: "release",
            sessionId,
            requestId: randomUUID(),
            deviceId: "fixture",
          });
          if (transition === "closing") await startedClose.promise;
          else if (transition === "unknown close")
            expect(await release).toMatchObject({ accepted: false, controlOutcome: "unknown" });
          else expect(await release).toMatchObject({ accepted: true, released: true });
        }
        const reason =
          transition === "closing"
            ? "session-retiring"
            : transition === "unknown close"
              ? "control-outcome-unconfirmed"
              : "session-released";
        expect(readManagedRecord(f.root, sessionId)?.released).toBe(
          transition === "idle" || transition === "explicit",
        );
        preflight.resolve({ executable: "fixture", reason: null });
        await expect(delayed).rejects.toMatchObject({ refusal: { code: reason } });
        expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
      } finally {
        preflight.resolve({ executable: "fixture", reason: null });
        allowClose.resolve();
        await release;
        if (transition === "unknown close") {
          runner.closeFailure = undefined;
          await runner.close();
        }
      }
    },
  );

  it("rejects a held queue capability observation if its physical HOME is replaced", async () => {
    const f = fixture();
    f.setServerUserAgent("agentkib/0.167.0");
    const sessionId = f.summary.id;
    expect(await f.send()).toMatchObject({ accepted: true });
    const checking = Promise.withResolvers<void>();
    const preflight = Promise.withResolvers<Awaited<ReturnType<typeof f.version>>>();
    f.version.mockImplementationOnce(() => {
      checking.resolve();
      return preflight.promise;
    });
    const capabilities = () =>
      f.web.managedQuery({ operation: "capabilities", sessionId, experimentalEnabled: true });
    const pending = capabilities();
    await checking.promise;
    const saved = path.join(f.root, "original-home");
    renameSync(f.home, saved);
    mkdirSync(f.home);
    try {
      preflight.resolve({ executable: "fixture", reason: null });
      await expect(pending).rejects.toMatchObject({
        refusal: { code: "codex-home-changed" },
      });
    } finally {
      rmSync(f.home, { recursive: true });
      renameSync(saved, f.home);
    }
    expect(await capabilities()).toMatchObject({ features: { "queue-list": { available: true } } });
  });

  it("does not apply release evidence from an earlier binding after a capability probe", async () => {
    const f = fixture();
    const sessionId = f.summary.id;
    expect(await f.send()).toMatchObject({ accepted: true });
    f.servers[0]!.complete();
    expect(await f.live()).toMatchObject({ status: "idle" });
    await f.web.managedLifecycle({
      operation: "release",
      sessionId,
      requestId: randomUUID(),
      deviceId: "fixture",
    });
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<boolean>();
    vi.spyOn(CodexDesktopFollower.prototype, "handoffLive").mockImplementationOnce(() => {
      entered.resolve();
      return finish.promise;
    });
    const reply = f.web.managedQuery({
      operation: "capabilities",
      sessionId,
      experimentalEnabled: true,
    });
    try {
      await entered.promise;
      const record = readManagedRecord(f.root, sessionId)!;
      expect(record.released).toBe(true);
      saveManagedRecord(f.root, { ...record, native_id: forkId });
    } finally {
      finish.resolve(false);
    }
    await expect(reply).rejects.toMatchObject({
      refusal: { code: REMOTE_ERROR_CODES.sessionUnavailable },
    });
  });

  it("reads live, history and capabilities without validating unrelated managed records", async () => {
    const f = fixture();
    expect(await f.send()).toMatchObject({ accepted: true });
    const sessionId = f.summary.id;
    const row = readManagedRecord(f.root, sessionId)!;
    for (let index = 0; index < 32; index++) {
      saveManagedRecord(f.root, { ...row, id: randomUUID(), workspace_id: `unrelated-${index}` });
    }
    Object.assign(f.readers, { codexThreadWritten: () => false });
    const workspacePath = vi.spyOn(f.store, "workspacePath");
    expect(await f.web.request({ operation: "live", sessionId })).toMatchObject({ sessionId });
    expect(await f.web.request({ operation: "events", sessionId, limit: 10 })).toHaveProperty(
      "events",
    );
    expect(
      await f.web.managedQuery({ operation: "capabilities", sessionId, experimentalEnabled: true }),
    ).toHaveProperty("features");
    expect(workspacePath.mock.calls.filter(([id]) => id.startsWith("unrelated-"))).toEqual([]);
  });

  it.each([
    { change: "unrelated insert", newerRows: 1, delivered: true },
    { change: "selected binding changed", newerRows: 0, delivered: false },
    { change: "the session moved to row 20,000", newerRows: 19_999, delivered: true },
    { change: "the session moved to row 20,001", newerRows: 20_000, delivered: false },
  ])(
    "revalidates the selected history after $change during native I/O",
    async ({ newerRows, delivered }) => {
      const f = fixture(true);
      expect(await f.send()).toMatchObject({ accepted: true });
      f.servers[0]!.complete();
      expect(await f.live()).toMatchObject({ status: "idle" });
      const sessionId = f.summary.id;
      await f.web.managedLifecycle({
        operation: "release",
        sessionId,
        requestId: randomUUID(),
        deviceId: "fixture",
      });
      const pending = Promise.withResolvers<void>();
      const readStarted = Promise.withResolvers<void>();
      const readNative = f.readers.eventsForNative.bind(f.readers);
      vi.spyOn(f.readers, "eventsForNative").mockImplementationOnce(async (...args) => {
        const page = await readNative(...args);
        readStarted.resolve();
        await pending.promise;
        return page;
      });
      const history = f.web.request({ operation: "events", sessionId, limit: 10 });
      try {
        await expect(
          Promise.race([
            readStarted.promise.then(() => "reading"),
            history.then(() => "delivered"),
          ]),
        ).resolves.toBe("reading");
        const row = readManagedRecord(f.root, sessionId)!;
        if (newerRows === 0) {
          saveManagedRecord(f.root, { ...row, cwd: path.join(f.workspace, "different-target") });
        } else if (newerRows === 1) {
          saveManagedRecord(f.root, { ...row, id: randomUUID(), native_id: randomUUID() });
        } else {
          // Commit the newer records together so the request resumes at the exact rank under test.
          const database = openManagedLedger(f.root)!;
          try {
            const insert = database.prepare("INSERT INTO managed_sessions(id,record) VALUES(?,?)");
            database.exec("BEGIN");
            for (let index = 0; index < newerRows; index++) {
              const id = randomUUID();
              insert.run(id, JSON.stringify({ ...row, id, native_id: randomUUID() }));
            }
            database.exec("COMMIT");
          } finally {
            database.close();
          }
        }
      } finally {
        pending.resolve();
      }
      if (delivered) {
        await expect(history).resolves.toMatchObject({
          events: [{ content: "Earlier user input" }, { content: "Earlier answer" }],
        });
      } else await expect(history).rejects.toThrow("session-unavailable");
    },
  );

  it.each(["send", "resume", "refused resume", "resume with observer failure"] as const)(
    "publishes queue ownership only after a settled Codex %s",
    async (operation) => {
      const publish = vi.fn();
      const f = fixture(false, undefined, {}, publish);
      f.setServerUserAgent("agentkib/0.167.0");
      const sessionId = f.summary.id;
      expect(await f.send()).toMatchObject({ accepted: true });
      f.servers[0]!.complete();
      const before = await f.live();
      expect(before.status).toBe("idle");
      await f.web.managedLifecycle({
        operation: "release",
        sessionId,
        requestId: randomUUID(),
        deviceId: "fixture",
      });
      const live = await f.live();
      const started = Promise.withResolvers<void>();
      const rpcReply = Promise.withResolvers<void>();
      type Server = (typeof f.servers)[number];
      const protocol = Object.getPrototypeOf(f.servers[0]) as Pick<Server, "request">;
      const nativeRequest = protocol.request;
      vi.spyOn(protocol, "request").mockImplementation(
        async function (this: Server, method, params, dispatch) {
          const response = await nativeRequest.call(this, method, params, dispatch);
          if (method === "thread/resume") {
            started.resolve();
            await rpcReply.promise;
          }
          return response;
        },
      );
      publish.mockClear();
      if (operation === "resume with observer failure") {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        publish.mockImplementation((_, type, payload) => {
          if (type === "invalidate" && payload.domains.includes("ownership"))
            throw new Error("observer failed");
        });
      }
      const changes = () =>
        publish.mock.calls.filter(
          ([, type, payload]) => type === "invalidate" && payload.domains.includes("ownership"),
        );
      const request = {
        sessionId,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
      };
      const pending =
        operation === "send"
          ? f.sendWithState(live, request)
          : f.web.managedResume({ ...request, operation: "resume" });
      try {
        await started.promise;
        expect(changes()).toEqual([]);
      } finally {
        if (operation === "refused resume") rpcReply.reject(new Error("resume result lost"));
        else rpcReply.resolve();
      }
      if (operation === "refused resume") {
        expect(await pending).toMatchObject({ accepted: false, controlOutcome: "unknown" });
        expect(changes()).toEqual([]);
        expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
      } else {
        expect(await pending).toMatchObject({ accepted: true });
        expect(changes()).toEqual([
          [sessionId, "invalidate", { domains: ["capabilities", "ownership"] }],
        ]);
        expect(readManagedRecord(f.root, sessionId)?.released).toBe(false);
        expect(await f.web.managedQueueList({ operation: "queue-list", sessionId })).toMatchObject({
          data: [],
          complete: true,
        });
        expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(
          operation === "send" ? 2 : 1,
        );
      }
    },
  );

  it.each(["current", "native ID", "Codex home", "waiting home"] as const)(
    "checks %s before publishing an owner-wait queue",
    async (binding) => {
      const f = fixture();
      const sessionId = f.summary.id;
      expect(await f.send()).toMatchObject({ accepted: true });
      f.servers[0]!.complete();
      expect(await f.live()).toMatchObject({ status: "idle" });
      await f.web.managedLifecycle({
        operation: "release",
        sessionId,
        requestId: randomUUID(),
        deviceId: "fixture",
      });
      holdWriterLock(f);
      const requestId = randomUUID();
      const live = await f.live();
      expect(live).toMatchObject({ ownerWaitAvailable: true });
      expect(await f.sendWithState(live, { deviceId: "desktop-local", requestId })).toMatchObject({
        accepted: true,
        status: "waiting-for-owner",
      });
      expect(readManagedRecord(f.root, sessionId)?.released).toBe(true);
      const methods = [...f.methods];
      if (binding === "native ID")
        saveManagedRecord(f.root, { ...readManagedRecord(f.root, sessionId)!, native_id: forkId });
      if (binding === "Codex home" || binding === "waiting home") {
        const nextHome = path.join(f.root, "another-codex-home");
        mkdirSync(nextHome);
        vi.spyOn(f.readers, "codexHome").mockReturnValue(nextHome);
        if (binding === "waiting home")
          saveManagedRecord(f.root, { ...readManagedRecord(f.root, sessionId)!, home: nextHome });
      }
      const caps = await f.web.managedQuery({
        operation: "capabilities",
        sessionId,
        experimentalEnabled: true,
      });
      const queue = f.web.managedQueueList({ operation: "queue-list", sessionId });
      if (binding !== "current") {
        expect.soft(caps).not.toHaveProperty("ownerWaitQueue");
        expect.soft(caps).toMatchObject({
          features: {
            "queue-list": { available: false },
            "queue-delete": { available: false },
            send: { available: false },
          },
        });
        await expect(queue).rejects.toThrow(
          binding === "native ID" ? "session-unavailable" : "codex-home-changed",
        );
        await expect(
          f.sendWithState(live, {
            operation: "queue-delete",
            deviceId: "desktop-local",
            queuedSubmissionId: requestId,
          }),
        ).rejects.toThrow(binding === "native ID" ? "session-unavailable" : "codex-home-changed");
        expect(hasOwnerWait(f.root, sessionId)).toBe(true);
        expect(f.methods).toEqual(methods);
        return;
      }
      expect(caps).toMatchObject({
        ownerWaitQueue: true,
        features: { "queue-list": { available: true } },
      });
      expect(await queue).toMatchObject({
        data: [{ id: requestId, ownerWait: true, status: "pending" }],
      });
      expect(f.methods).toEqual(methods);
    },
  );

  it.each(["queue", "capabilities"] as const)(
    "pins the HOME before resolving an indexed owner-wait %s",
    async (operation) => {
      vi.useFakeTimers();
      const f = fixture();
      const sessionId = f.summary.id;
      const unlock = holdWriterLock(f);
      const requestId = randomUUID();
      expect(await f.send({ deviceId: "desktop-local", requestId })).toMatchObject({
        accepted: true,
        status: "waiting-for-owner",
      });
      expect(readManagedRecord(f.root, sessionId)).toBeNull();
      const entered = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<void>();
      const resolve = f.readers.resolve.bind(f.readers);
      vi.spyOn(f.readers, "resolve").mockImplementationOnce(async (id) => {
        entered.resolve();
        await reply.promise;
        return resolve(id);
      });
      const displacedHome = path.join(f.root, "displaced-indexed-home");
      const read = () =>
        operation === "queue"
          ? f.web.managedQueueList({ operation: "queue-list", sessionId })
          : f.web.managedQuery({ operation: "capabilities", sessionId, experimentalEnabled: true });
      const methods = [...f.methods];
      const pending = read();
      try {
        await entered.promise;
        unlock();
        renameSync(f.home, displacedHome);
        mkdirSync(f.home);
      } finally {
        reply.resolve();
      }
      await expect(pending).rejects.toMatchObject({ refusal: { code: "codex-home-changed" } });
      rmSync(f.home, { recursive: true });
      renameSync(displacedHome, f.home);
      holdWriterLock(f);
      expect(await read()).toMatchObject(
        operation === "queue" ? { data: [{ id: requestId }] } : { ownerWaitQueue: true },
      );
      expect(f.methods).toEqual(methods);
    },
  );

  it.each(
    (["queue", "owner-only queue", "capabilities"] as const).flatMap((operation) =>
      (["archive", "remove", "archive and restore", "identical scan"] as const).map((change) => ({
        operation,
        change,
      })),
    ),
  )(
    "checks the indexed owner observation during $operation after $change",
    async ({ operation, change }) => {
      const f = fixture(true);
      const sessionId = f.summary.id;
      const summary = f.store.sessions.get(sessionId);
      expect(summary).toBeTruthy();
      const indexed = { ...summary!, native_ref: nativeId };
      holdWriterLock(f);
      const requestId = randomUUID();
      expect(await f.send({ deviceId: "desktop-local", requestId })).toMatchObject({
        accepted: true,
        status: "waiting-for-owner",
      });
      expect(readManagedRecord(f.root, sessionId)).toBeNull();
      const entered = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<void>();
      const resolve = f.readers.resolve.bind(f.readers);
      vi.spyOn(f.readers, "resolve").mockImplementationOnce(async (id) => {
        try {
          return await resolve(id);
        } finally {
          entered.resolve();
          await reply.promise;
        }
      });
      const read = () =>
        operation === "capabilities"
          ? f.web.managedQuery({ operation, sessionId, experimentalEnabled: true })
          : f.web.managedQueueList({
              operation: "queue-list",
              sessionId,
              ...(operation === "owner-only queue" && { ownerWaitOnly: true }),
            });
      const methods = [...f.methods];
      const pending = read();
      try {
        await entered.promise;
        if (change === "remove") f.store.sessions.sync("workspace", "codex", []);
        else if (change !== "identical scan")
          f.store.sessions.sync("workspace", "codex", [{ ...indexed, archived: true }]);
        if (change === "identical scan" || change === "archive and restore")
          f.store.sessions.sync("workspace", "codex", [indexed]);
      } finally {
        reply.resolve();
      }
      if (change === "identical scan") {
        expect(await pending).toMatchObject(
          operation === "capabilities" ? { ownerWaitQueue: true } : { data: [{ id: requestId }] },
        );
      } else await expect(pending).rejects.toThrow(/session-(unavailable|archived)/);
      expect(f.methods).toEqual(methods);
      expect(hasOwnerWait(f.root, sessionId)).toBe(true);
      f.store.sessions.sync("workspace", "codex", [indexed]);
      expect(await read()).toMatchObject(
        operation === "capabilities" ? { ownerWaitQueue: true } : { data: [{ id: requestId }] },
      );
    },
  );

  it.each(
    (["before preparation", "before handoff"] as const).flatMap((stage) =>
      (["archive", "remove", "archive and restore", "identical scan"] as const).map((change) => ({
        stage,
        change,
      })),
    ),
  )(
    "preserves the indexed owner-wait proof through $stage after $change",
    async ({ stage, change }) => {
      const f = fixture(true);
      const sessionId = f.summary.id;
      const indexed = { ...f.store.sessions.get(sessionId)!, native_ref: nativeId };
      holdWriterLock(f);
      const requestId = randomUUID();
      expect(await f.send({ deviceId: "desktop-local", requestId })).toMatchObject({
        accepted: true,
        status: "waiting-for-owner",
      });
      expect(readManagedRecord(f.root, sessionId)).toBeNull();
      const client = {};
      const input = { operation: "queue-list", sessionId, ownerWaitOnly: true };
      const service = openReadDeliveryService(f.root);
      const unchanged = [...f.methods];
      const binding = "a".repeat(43);
      try {
        const reply = await service.request(
          client,
          READ_DELIVERY_READ,
          { deliveryRequestId: randomUUID(), host: { request: input } },
          () => true,
          async () => ({ result: await f.web.managedQueueList(input) }),
        );
        const { candidate } = reply.result as ReadDeliveryReply<unknown>;
        expect(reply.result).toMatchObject({
          result: { data: [{ id: requestId, ownerWait: true }] },
          candidate: {
            target: { sessionId, operation: "queue-list", role: "owner-wait" },
            source: {
              kind: "registered",
              sessionId,
              workspaceId: indexed.workspace_id,
              directories: expect.arrayContaining([
                expect.objectContaining({ role: "home", entry: f.home, state: "directory" }),
                expect.objectContaining({
                  role: "registered-home",
                  entry: f.home,
                  state: "directory",
                }),
                ...["workspace", "registered-workspace", "execution-directory"].map((role) =>
                  expect.objectContaining({ role, entry: f.workspace, state: "directory" }),
                ),
              ]),
            },
          },
        });
        expect(candidate?.source?.directories).toHaveLength(5);
        const prepare = () =>
          service.request(
            client,
            READ_DELIVERY_PREPARE,
            { candidate: candidate!.id, binding, target: candidate!.target },
            () => true,
            async () => ({}),
          );
        let prepared = stage === "before handoff" ? await prepare() : undefined;
        if (prepared) expect(prepared).toHaveProperty("result.slot");
        if (change === "remove") f.store.sessions.sync("workspace", "codex", []);
        else if (change !== "identical scan")
          f.store.sessions.sync("workspace", "codex", [{ ...indexed, archived: true }]);
        if (change === "identical scan" || change === "archive and restore")
          f.store.sessions.sync("workspace", "codex", [indexed]);

        prepared ??= await prepare();
        const receive = vi.fn();
        const handoff = () =>
          consumeReadDelivery(
            f.root,
            candidate!.instance,
            prepared.result as ReadDeliveryTicket,
            binding,
            receive,
          );
        if (change === "identical scan") {
          expect(prepared).toHaveProperty("result.slot");
          handoff();
          expect(receive).toHaveBeenCalledOnce();
        } else {
          if (stage === "before preparation") {
            expect(prepared).toMatchObject({ error: { data: { detail: "session-unavailable" } } });
          } else {
            expect(handoff).toThrow();
          }
          expect(receive).not.toHaveBeenCalled();
        }
        expect(hasOwnerWait(f.root, sessionId)).toBe(true);
        expect(f.methods).toEqual(unchanged);
      } finally {
        service.close();
      }
    },
  );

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
      mutate: vi.fn<CodexFollowerBridge["mutate"]>(
        async (_method, _params, _revision, onDispatch, beforeWrite) => {
          onDispatch();
          beforeWrite?.();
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

  it("retains only the followed terminal turn's plan in provider live reads", async () => {
    const { f, state } = followerFixture({ turn: true });
    expect(await f.live()).toMatchObject({ executionMode: "codex-follower" });

    const turnId = "followed-turn";
    type NativeTurn = { turnId: string; status: string; items: unknown[] };
    const todo = (status: string) => ({
      id: "todo-1",
      type: "todo-list",
      plan: [{ step: "Read the offline note", status }],
    });
    const observedLive = (revision: number, active: boolean, turns: NativeTurn[]) => {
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
              requests: [],
              threadRuntimeStatus: { type: active ? "active" : "idle" },
              turns,
            },
          },
        },
      });
      return f.live();
    };
    expect(
      await observedLive(2, true, [{ turnId, status: "inProgress", items: [todo("inProgress")] }]),
    ).toMatchObject({
      executionMode: "codex-follower",
      status: "running",
      turnId,
      planProgress: { turnId, currentStepId: "step:1" },
    });

    const completed = { turnId, status: "completed", items: [todo("completed")] };
    expect(await observedLive(3, false, [completed])).toMatchObject({
      executionMode: "codex-follower",
      status: "idle",
      turnId: null,
      planProgress: { turnId, currentStepId: null, steps: [{ status: "completed" }] },
    });
    expect(await observedLive(4, false, [completed, completed])).toMatchObject({
      executionMode: "codex-follower",
      status: "idle",
      planProgress: null,
    });

    const next = { turnId: "next-followed-turn", status: "inProgress", items: [] };
    expect(await observedLive(5, true, [completed, next])).toMatchObject({
      executionMode: "codex-follower",
      status: "running",
      turnId: next.turnId,
      planProgress: null,
    });

    expect(
      await observedLive(6, false, [completed, { ...next, status: "completed" }]),
    ).toMatchObject({
      executionMode: "codex-follower",
      status: "idle",
      planProgress: null,
    });
    expect(await observedLive(7, false, [{ ...completed, status: "unknown" }])).toMatchObject({
      executionMode: "codex-follower",
      status: "unsupported",
      planProgress: null,
    });
  });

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
      undefined,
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
    const source = vi.fn();
    expect(
      await provider.workerDesktopSend(
        {
          operation: "send",
          sessionId: f.summary.id,
          requestId,
          deviceId: "fixture-worker-lead",
          runtimeBootId: state.runtimeBootId,
          expectedRevision: state.revision,
          experimentalEnabled: true,
          text: "Continue",
        },
        source,
      ),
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
      source,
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
      3,
      expect.any(Function),
      undefined,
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
    expect(bridge.mutate).toHaveBeenCalledExactlyOnceWith(
      "thread-follower-start-turn",
      {
        conversationId: nativeId,
        turnStart: { request: { threadId: nativeId, clientUserMessageId: requestId, input } },
      },
      3,
      expect.any(Function),
      undefined,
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
    expect(bridge.mutate).toHaveBeenCalledExactlyOnceWith(
      "thread-follower-interrupt-turn",
      { conversationId: nativeId, mode: "user-stop", expectedTurnId: "followed-turn" },
      2,
      expect.any(Function),
      undefined,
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
    expect(bridge.mutate).toHaveBeenCalledExactlyOnceWith(
      "thread-follower-command-approval-decision",
      { conversationId: nativeId, requestId: "approval-1", decision: "accept" },
      4,
      expect.any(Function),
      undefined,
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
        undefined,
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
        undefined,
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
        undefined,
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
      const changed = await enqueue();
      expect(changed, JSON.stringify(changed)).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "model-unverified",
      });
      expect(checked).toBe(1);

      expect(
        f.methods.filter(
          (method) => method.startsWith("thread/queue/") && method !== "thread/queue/list",
        ),
      ).toEqual(["thread/queue/add"]);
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

  it.each([
    "unique",
    "absent",
    "conflicting",
    "start-lost",
    "malformed-add",
    "auto-start",
  ] as const)(
    "settles a hosted input with unique native history at the first check (%s)",
    async (evidence) => {
      const f = fixture();
      f.setServerUserAgent("agentkib/0.167.0");
      const provider = f.web.codexSessionProvider() as CodexSessionProvider;
      expect(await f.send()).toMatchObject({ accepted: true });
      for (const text of ["First hosted input", "Next hosted input"])
        expect(await f.send({ operation: "queue-add", text })).toMatchObject({ accepted: true });
      f.servers.at(-1)!.complete();
      const [row] = await provider.ownerWaitScheduleList();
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
      let added = false;
      f.intercept((method, params, server) => {
        if (method === "thread/queue/add") {
          expect(params.clientUserMessageId).toBe(requestId);
          added = true;
          if (evidence === "auto-start") {
            server.emit("notification", {
              method: "turn/started",
              params: { threadId: nativeId, turn: { id: "first", status: "inProgress" } },
            });
            return { queuedSubmission: { id: "our-native-item", clientUserMessageId: requestId } };
          }
          if (evidence === "malformed-add") return {};
          if (evidence !== "start-lost") return new Error("lost add response");
          return { queuedSubmission: { id: "our-native-item", clientUserMessageId: requestId } };
        }
        if (method === "thread/queue/start") return new Error("lost start response");
        if (method === "thread/queue/delete") return { deleted: false };
        if (added && method === "thread/queue/list") return { data: [], nextCursor: null };
        if (added && method === "thread/read")
          return {
            thread: {
              id: nativeId,
              cwd: f.workspace,
              status: { type: "idle" },
              turns: (evidence === "conflicting" ? ["first", "second"] : ["first"]).map((id) => ({
                id,
                itemsView: "full",
                status: evidence === "auto-start" ? "inProgress" : "completed",
                items: [
                  {
                    id: randomUUID(),
                    type: "userMessage",
                    clientId: evidence === "absent" ? randomUUID() : requestId,
                    content: [{ type: "text", text: "First hosted input" }],
                  },
                ],
              })),
            },
          };
      });
      const from = f.requests.length;
      const accepted = evidence !== "absent" && evidence !== "conflicting";
      expect(
        await provider.ownerWaitSchedule({
          ...request,
          operation: "schedule-dispatch",
          permitId: permit.permitId,
        }),
      ).toMatchObject({ accepted, controlOutcome: accepted ? "accepted" : "unknown" });
      expect(
        await f.web.managedQueueList({ operation: "queue-list", sessionId: row!.sessionId }),
      ).toMatchObject({
        paused: !accepted,
        data: [
          ...(!accepted ? [{ id: itemId, requestId, status: "unknown" }] : []),
          { text: "Next hosted input", status: "pending" },
        ],
      });
      expect(
        f.requests
          .slice(from)
          .filter(({ method }) => ["thread/queue/add", "thread/queue/start"].includes(method))
          .map(({ method }) => method),
      ).toEqual(["thread/queue/add", ...(evidence === "start-lost" ? ["thread/queue/start"] : [])]);
      expect(await f.live()).toMatchObject(
        evidence === "auto-start"
          ? { status: "running", turnId: "first" }
          : { status: "idle", turnId: null },
      );
    },
  );

  it.each([
    "lost",
    "malformed",
    "with-notification",
    "terminal",
    "finish",
    "newer",
    "reconcile",
  ] as const)(
    "uses the first hosted receipt's verified history to fence the FIFO and direct input (%s)",
    async (evidence) => {
      const f = fixture();
      f.setServerUserAgent("agentkib/0.167.0");
      const provider = f.web.codexSessionProvider() as CodexSessionProvider;
      expect(await f.send()).toMatchObject({ accepted: true });
      const active = randomUUID();
      const newer = randomUUID();
      const server = f.servers.at(-1)!;
      const start = (id: string) =>
        server.emit("notification", {
          method: "turn/started",
          params: { threadId: nativeId, turn: { id, status: "inProgress" } },
        });
      for (const text of ["First hosted input", "Next hosted input"])
        expect(await f.send({ operation: "queue-add", text })).toMatchObject({ accepted: true });
      server.complete();
      const [first] = await provider.ownerWaitScheduleList();
      const dispatchHead = async (row: typeof first) => {
        const { itemId, deviceId, requestId } = row!.next!;
        const request = {
          agent: "codex",
          hostQueue: true,
          sessionId: row!.sessionId,
          runtimeBootId: row!.runtimeBootId,
          expectedRevision: row!.revision,
          itemId,
          deviceId,
          requestId,
        };
        const permit = await provider.ownerWaitSchedule({
          ...request,
          operation: "schedule-prepare",
        });
        return provider.ownerWaitSchedule({
          ...request,
          operation: "schedule-dispatch",
          permitId: permit.permitId,
        });
      };
      const firstId = first!.next!.requestId;
      let lostAdd = false;
      let published = false;
      f.intercept((method, params) => {
        if (method === "thread/queue/add") {
          if (params.clientUserMessageId !== firstId)
            return {
              queuedSubmission: { id: "tail-row", clientUserMessageId: params.clientUserMessageId },
            };
          lostAdd = true;
          if (evidence === "malformed") return {};
          return new Error("lost native add reply");
        }
        if (method === "thread/queue/start")
          return { turn: { id: "tail-turn", status: "inProgress" } };
        if (lostAdd && method === "thread/queue/list") return { data: [], nextCursor: null };
        if (!lostAdd || method !== "thread/read") return;
        if (evidence === "reconcile" && !published) {
          published = true;
          return {
            thread: { id: nativeId, cwd: f.workspace, status: { type: "idle" }, turns: [] },
          };
        }
        if (!published && evidence === "with-notification") start(active);
        if (!published && evidence === "newer") {
          start(newer);
          server.complete({ id: newer });
        }
        published = true;
        return {
          thread: {
            id: nativeId,
            cwd: f.workspace,
            status: { type: evidence === "terminal" ? "idle" : "active" },
            turns: [
              {
                id: active,
                status: evidence === "terminal" ? "completed" : "inProgress",
                itemsView: "full",
                items: [
                  {
                    id: randomUUID(),
                    type: "userMessage",
                    clientId: firstId,
                    content: [{ type: "text", text: "First hosted input" }],
                  },
                ],
              },
            ],
          },
        };
      });
      const before = f.requests.length;
      expect(await dispatchHead(first)).toMatchObject(
        evidence === "reconcile"
          ? { accepted: false, controlOutcome: "unknown" }
          : { accepted: true, controlOutcome: "accepted" },
      );
      if (evidence === "reconcile") await provider.ownerWaitScheduleList();
      const queue = await f.web.managedQueueList({
        operation: "queue-list",
        sessionId: f.summary.id,
      });
      expect(queue).toMatchObject({
        paused: false,
        data: [{ text: "Next hosted input", status: "pending" }],
      });
      const [next] = await provider.ownerWaitScheduleList();
      const canDispatch = evidence === "terminal";
      const writeFrames = () =>
        f.requests
          .slice(before)
          .filter(({ method }) =>
            ["turn/start", "thread/queue/add", "thread/queue/start"].includes(method),
          );
      if (!canDispatch) {
        const live = await f.live();
        expect(live).toMatchObject(
          evidence === "newer"
            ? { status: "idle", turnId: null }
            : { status: "running", turnId: active },
        );
        if (next?.next) await dispatchHead(next);
        await f.send({ requestId: randomUUID() }).catch(() => undefined);
        expect(writeFrames()).toEqual([
          {
            method: "thread/queue/add",
            params: expect.objectContaining({ clientUserMessageId: firstId }),
          },
        ]);
        if (evidence !== "finish") return;
        server.complete({ id: active });
      }
      const [ready] = await provider.ownerWaitScheduleList();
      expect(ready?.next?.requestId).toBe(queue.data[0]!.requestId);
      expect(await dispatchHead(ready)).toMatchObject({
        accepted: true,
        controlOutcome: "accepted",
      });
      expect(writeFrames()).toEqual([
        {
          method: "thread/queue/add",
          params: expect.objectContaining({ clientUserMessageId: firstId }),
        },
        {
          method: "thread/queue/add",
          params: expect.objectContaining({ clientUserMessageId: ready!.next!.requestId }),
        },
        {
          method: "thread/queue/start",
          params: { threadId: nativeId, queuedSubmissionId: "tail-row" },
        },
      ]);
    },
  );

  it.each([
    ["first-read", "mixed", "fifo"],
    ["first-read", "mixed", "direct"],
    ["reconcile", "mixed", "fifo"],
    ["reconcile", "mixed", "direct"],
    ["first-read", "two-active", "fifo"],
    ["first-read", "two-active-reversed", "fifo"],
    ["reconcile", "two-active", "fifo"],
    ["first-read", "ended", "fifo"],
    ["reconcile", "ended", "direct"],
    ["first-read", "active-no-turn", "fifo"],
    ["first-read", "bad-row", "fifo"],
    ["first-read", "missing-page", "fifo"],
    ["first-read", "contradictory-turn", "direct"],
    ["first-read", "no-match", "fifo"],
    ["reconcile", "multiple-matches", "fifo"],
    ["first-read", "newer-notification", "fifo"],
  ] as const)(
    "independently consumes the whole hosted history page (%s, %s, %s)",
    async (stage, page, followup) => {
      const f = fixture(true);
      f.setServerUserAgent("agentkib/0.167.0");
      const provider = f.web.codexSessionProvider() as CodexSessionProvider;
      expect(await f.send()).toMatchObject({ accepted: true });
      const native = f.servers.at(-1)!;
      const headTurn = randomUUID();
      const otherTurn = randomUUID();
      const conflictingTurn = randomUUID();
      const foreignClient = randomUUID();
      const followedByTail = followup === "fifo";
      for (const text of ["Hosted head", ...(followedByTail ? ["Hosted tail"] : [])])
        expect(await f.send({ operation: "queue-add", text })).toMatchObject({ accepted: true });
      native.complete();
      const [first] = await provider.ownerWaitScheduleList();
      const headId = first!.next!.requestId;
      const schedule = async (row: typeof first) => {
        const { itemId, deviceId, requestId } = row!.next!;
        const request = {
          agent: "codex",
          hostQueue: true,
          sessionId: row!.sessionId,
          runtimeBootId: row!.runtimeBootId,
          expectedRevision: row!.revision,
          itemId,
          deviceId,
          requestId,
        };
        const { permitId } = await provider.ownerWaitSchedule({
          ...request,
          operation: "schedule-prepare",
        });
        expect(permitId).toEqual(expect.any(String));
        return provider.ownerWaitSchedule({ ...request, operation: "schedule-dispatch", permitId });
      };
      const item = (id: string, clientId: string, status: "inProgress" | "completed") => ({
        id,
        status,
        itemsView: "full",
        items: [{ type: "userMessage", id: randomUUID(), clientId, content: [] }],
      });
      const completeThread = (turns: unknown[], status: "active" | "idle") => ({
        thread: { id: nativeId, cwd: f.workspace, status: { type: status }, turns },
      });
      let headSent = false;
      let readCount = 0;
      const twoActive = page.startsWith("two-active");
      f.intercept((method, params) => {
        if (method === "thread/queue/add" && params.clientUserMessageId === headId) {
          headSent = true;
          return new Error("native add response lost");
        }
        if (method === "thread/queue/add")
          return {
            queuedSubmission: { id: "tail-row", clientUserMessageId: params.clientUserMessageId },
          };
        if (method === "thread/queue/start" || method === "turn/start")
          return { turn: { id: "newly-dispatched", status: "inProgress", items: [] } };
        if (!headSent) return;
        if (method === "thread/queue/list") return { data: [], nextCursor: null };
        if (method !== "thread/read") return;
        readCount++;
        if (stage === "reconcile" && readCount === 1) return completeThread([], "idle");
        if (page === "no-match")
          return completeThread([item(otherTurn, foreignClient, "inProgress")], "active");
        if (page === "multiple-matches")
          return completeThread(
            [item(headTurn, headId, "completed"), item(otherTurn, headId, "inProgress")],
            "active",
          );
        const head = item(
          headTurn,
          headId,
          page.startsWith("two-active") ? "inProgress" : "completed",
        );
        const other = item(otherTurn, foreignClient, page === "ended" ? "completed" : "inProgress");
        if (page === "newer-notification") {
          native.emit("notification", {
            method: "turn/started",
            params: { threadId: nativeId, turn: { id: conflictingTurn, status: "inProgress" } },
          });
          native.complete({ id: conflictingTurn });
        }
        if (page === "active-no-turn") return completeThread([head], "active");
        if (page === "bad-row") return completeThread([head, { status: "inProgress" }], "idle");
        if (page === "missing-page")
          return { thread: { id: nativeId, status: { type: "active" } } };
        if (page === "contradictory-turn")
          return completeThread([head, other, { ...other, status: "completed" }], "active");
        if (page === "two-active-reversed") return completeThread([other, head], "active");
        return completeThread([head, other], page === "ended" ? "idle" : "active");
      });

      const from = f.requests.length;
      const headResult = await schedule(first);
      const noMatch = page === "no-match" || page === "multiple-matches" || page === "missing-page";
      expect(headResult).toMatchObject({
        accepted: !noMatch && stage === "first-read",
        controlOutcome: noMatch || stage === "reconcile" ? "unknown" : "accepted",
      });
      if (twoActive) {
        if (stage === "reconcile") await provider.ownerWaitScheduleList();
        native.complete({ id: headTurn });
      }
      const [next] = await provider.ownerWaitScheduleList();
      const live = await f.live();
      const frames = () =>
        f.requests
          .slice(from)
          .filter(({ method }) =>
            ["thread/queue/add", "thread/queue/start", "turn/start"].includes(method),
          );
      const expectedHead = {
        method: "thread/queue/add",
        params: expect.objectContaining({ clientUserMessageId: headId }),
      };
      const canWrite = page === "ended";
      if (followup === "direct") {
        const directId = randomUUID();
        const result = await f.sendWithState(live, { requestId: directId });
        expect(result).toMatchObject(
          canWrite ? { accepted: true } : { accepted: false, controlOutcome: "not-dispatched" },
        );
        if (!canWrite) expect(result.error ?? result.reason).toBe("session-busy");
        expect(frames()).toEqual(
          canWrite
            ? [
                expectedHead,
                {
                  method: "turn/start",
                  params: expect.objectContaining({
                    threadId: nativeId,
                    clientUserMessageId: directId,
                  }),
                },
              ]
            : [expectedHead],
        );
        return;
      }
      if (next?.next) {
        if (canWrite) await schedule(next);
        else
          expect(await schedule(next)).toMatchObject({
            accepted: false,
            controlOutcome: "not-dispatched",
          });
      }
      if (canWrite) {
        expect(next?.next).toBeTruthy();
        expect(frames().map(({ method }) => method)).toEqual([
          "thread/queue/add",
          "thread/queue/add",
          "thread/queue/start",
        ]);
        expect(frames()[1]?.params).toMatchObject({
          threadId: nativeId,
          clientUserMessageId: next!.next!.requestId,
        });
        expect(frames()[2]?.params).toMatchObject({
          threadId: nativeId,
          queuedSubmissionId: "tail-row",
        });
        return;
      }
      if (page === "mixed" || page === "no-match" || page === "multiple-matches")
        expect(live).toMatchObject({ turnId: otherTurn, status: "running" });
      expect(frames()).toEqual([expectedHead]);
      const queue = () =>
        f.web.managedQueueList({ operation: "queue-list", sessionId: f.summary.id });
      expect((await queue()).data).toEqual([
        ...(noMatch ? [expect.objectContaining({ requestId: headId, status: "unknown" })] : []),
        expect.objectContaining({ text: "Hosted tail", status: "pending" }),
      ]);
      if (!twoActive) return;
      native.complete({ id: otherTurn });
      await f.live();
      const [ready] = await provider.ownerWaitScheduleList();
      expect(ready?.next).toBeTruthy();
      expect(await schedule(ready)).toMatchObject({ accepted: true, controlOutcome: "accepted" });
      expect(frames().map(({ method }) => method)).toEqual([
        "thread/queue/add",
        "thread/queue/add",
        "thread/queue/start",
      ]);
    },
  );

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

  it.each([
    ["add-response", "nested-model", "not-dispatched"],
    ["add-response", "effort-alias", "not-dispatched"],
    ["add-response", "native-model", "not-dispatched"],
    ["add-response", "model-round-trip", "not-dispatched"],
    ["add-response", "unconfirmed-delete", "unknown"],
    ["add-response", "same-combination", "accepted"],
    ["add-response", "another-thread", "accepted"],
    ["before-add", "nested-model", "not-dispatched"],
    ["before-start", "nested-model", "not-dispatched"],
    ["before-start", "native-model", "not-dispatched"],
    ["before-start", "model-round-trip", "not-dispatched"],
    ["before-start", "policy-only", "not-dispatched"],
    ["before-start", "same-combination", "accepted"],
    ["before-settings", "nested-model", "not-dispatched"],
    ["settings-confirmation", "model-round-trip", "not-dispatched"],
    ["settings-confirmation", "same-combination", "accepted"],
    ["legacy-before-start", "nested-model", "not-dispatched"],
    ["legacy-before-start", "same-combination", "accepted"],
  ] as const)(
    "dispatches the hosted queue at %s only with continuous native settings (%s)",
    async (stage, change, outcome) => {
      const f = fixture();
      const legacy = stage === "legacy-before-start";
      f.setServerUserAgent(legacy ? "agentkib/0.147.0" : "agentkib/0.167.0");
      if (legacy) f.withoutQueue();
      const provider = f.web.codexSessionProvider() as CodexSessionProvider;
      const model = { ...listedCodexModel("model-a"), serviceTiers: [{ id: "priority" }] };
      f.setModels([model, { ...model, ...listedCodexModel("model-b", false) }]);
      f.setPolicyReply({ reasoningEffort: "low", serviceTier: "priority" });
      expect(await f.send()).toMatchObject({ accepted: true });
      const server = f.servers.at(-1)!;
      expect(await f.send({ operation: "queue-add", text: "Keep the queue draft" })).toMatchObject({
        accepted: true,
      });
      server.complete();
      const changesSettings = stage === "before-settings" || stage === "settings-confirmation";
      if (changesSettings)
        expect(await f.send({ operation: "settings", model: "model-b" })).toMatchObject({
          accepted: true,
        });
      const [row] = await provider.ownerWaitScheduleList();
      const next = row!.next!;
      const request = {
        agent: "codex",
        hostQueue: true,
        sessionId: row!.sessionId,
        runtimeBootId: row!.runtimeBootId,
        expectedRevision: row!.revision,
        itemId: next.itemId,
        deviceId: next.deviceId,
        requestId: next.requestId,
      };
      const permit = await provider.ownerWaitSchedule({
        ...request,
        operation: "schedule-prepare",
      });
      expect(permit).toMatchObject({ accepted: true });
      const original = readManagedRecord(f.root, f.summary.id)!.native_settings;
      if (!original || typeof original !== "object" || Array.isArray(original))
        throw new Error("Expected native settings from the original turn");
      const turnMethod = legacy ? "turn/start" : "thread/queue/start";
      const notify = (settings: unknown, threadId = nativeId) =>
        server.emit("notification", {
          method: "thread/settings/updated",
          params: { threadId, threadSettings: settings },
        });
      const observe = (baseline: object, expected: string) => {
        const other = expected === "model-a" ? "model-b" : "model-a";
        const actual =
          change === "native-model" || change === "model-round-trip" ? other : expected;
        const nested = ["nested-model", "unconfirmed-delete", "another-thread"].includes(change)
          ? other
          : actual;
        const consistent = (model: string) => ({
          ...baseline,
          model,
          collaborationMode: {
            mode: "default",
            settings: { model, reasoning_effort: "low" },
          },
        });
        if (change === "policy-only") {
          notify({ approvalPolicy: "never" });
          return;
        }
        if (stage === "settings-confirmation" && change === "model-round-trip")
          notify(consistent(expected));
        const settings = {
          ...consistent(actual),
          collaborationMode: {
            mode: "default",
            settings: {
              model: nested,
              reasoning_effort: "low",
              ...(change === "effort-alias" && { reasoningEffort: "high" }),
            },
          },
        };
        notify(settings, change === "another-thread" ? forkId : nativeId);
        if (change === "model-round-trip") notify(consistent(expected));
      };
      const methodAt = new Map([
        ["before-add", "thread/queue/add"],
        ["before-start", "thread/queue/start"],
        ["before-settings", "thread/settings/update"],
        ["legacy-before-start", "turn/start"],
      ]);
      f.beforeNativeDispatch((method) => {
        if (method === methodAt.get(stage)) observe(original, "model-a");
        return undefined;
      });
      f.intercept((method, params) => {
        if (method === "thread/settings/update") {
          if (stage === "settings-confirmation") observe(params, "model-b");
          return {};
        }
        if (method === "thread/queue/add") {
          if (stage === "add-response") observe(original, "model-a");
          return {
            queuedSubmission: {
              id: "only-host-item",
              clientUserMessageId: params.clientUserMessageId,
            },
          };
        }
        if (method === "thread/queue/delete") return { deleted: change !== "unconfirmed-delete" };
        if (method === turnMethod) return { turn: { id: "host-turn", status: "inProgress" } };
      });
      const before = f.requests.length;
      expect(
        await provider.ownerWaitSchedule({
          ...request,
          operation: "schedule-dispatch",
          permitId: permit.permitId,
        }),
      ).toMatchObject({ accepted: outcome === "accepted", controlOutcome: outcome });
      const calls = f.requests.slice(before);
      const frames = (method: string) => calls.filter((call) => call.method === method);
      const added =
        stage === "add-response" ||
        stage === "before-start" ||
        (stage === "settings-confirmation" && outcome === "accepted");
      expect(frames("thread/settings/update")).toHaveLength(
        stage === "settings-confirmation" ? 1 : 0,
      );
      expect(frames("thread/queue/add")).toHaveLength(added ? 1 : 0);
      expect(frames(turnMethod)).toHaveLength(outcome === "accepted" ? 1 : 0);
      expect(frames("thread/queue/delete")).toEqual(
        added && outcome !== "accepted"
          ? [
              {
                method: "thread/queue/delete",
                params: { threadId: nativeId, queuedSubmissionId: "only-host-item" },
              },
            ]
          : [],
      );
      if (outcome === "unknown") {
        expect(
          await f.web.managedQueueList({ operation: "queue-list", sessionId: row!.sessionId }),
        ).toMatchObject({
          data: [{ id: next.itemId, requestId: next.requestId, status: "unknown" }],
        });
      }
    },
  );

  it.each([
    "account-after-add",
    "effort-after-add",
    "tier-after-add",
    "unconfirmed-delete",
    "mode-after-add",
    "plan-confirmed",
    "unrelated-catalog-change",
    "effort-after-settings",
  ] as const)("revalidates the hosted queue at %s", async (change) => {
    const f = fixture();
    f.setServerUserAgent("agentkib/0.167.0");
    const provider = f.web.codexSessionProvider() as CodexSessionProvider;
    const model = { ...listedCodexModel("model-a"), serviceTiers: [{ id: "priority" }] };
    const other = { ...model, ...listedCodexModel("model-b", false) };
    const withoutLow = (option: typeof model) => ({
      ...option,
      defaultReasoningEffort: "high",
      supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }],
    });
    f.setModels([model, other]);
    f.setPolicyReply({ reasoningEffort: "low", serviceTier: "priority" });
    expect(await f.send()).toMatchObject({ accepted: true });
    if (change === "mode-after-add" || change === "plan-confirmed")
      expect(await f.send({ operation: "settings", mode: "plan" })).toMatchObject({
        accepted: true,
      });
    if (change === "effort-after-settings") {
      f.servers.at(-1)!.complete();
      expect(await f.send({ operation: "settings", model: other.id })).toMatchObject({
        accepted: true,
      });
    }
    expect(await f.send({ operation: "queue-add", text: "Keep this task" })).toMatchObject({
      accepted: true,
    });
    if (change !== "effort-after-settings") f.servers.at(-1)!.complete();
    const [row] = await provider.ownerWaitScheduleList();
    const next = row!.next!;
    const request = {
      agent: "codex",
      hostQueue: true,
      sessionId: row!.sessionId,
      runtimeBootId: row!.runtimeBootId,
      expectedRevision: row!.revision,
      itemId: next.itemId,
      deviceId: next.deviceId,
      requestId: next.requestId,
    };
    const permit = await provider.ownerWaitSchedule({ ...request, operation: "schedule-prepare" });
    expect(permit).toMatchObject({ accepted: true });
    let switched = false;
    f.intercept((method, params, server) => {
      if (method === "account/read" && switched) return chatgptAccount("different-account");
      if (method === "thread/settings/update") {
        if (change === "effort-after-settings") f.setModels([model, withoutLow(other)]);
        server.emit("notification", {
          method: "thread/settings/updated",
          params: { threadId: nativeId, threadSettings: params },
        });
        return {};
      }
      if (method === "thread/queue/add") {
        if (change === "account-after-add") switched = true;
        if (change === "effort-after-add") f.setModels([withoutLow(model), other]);
        if (change === "tier-after-add" || change === "unconfirmed-delete")
          f.setModels([{ ...model, serviceTiers: [] }, other]);
        if (change === "mode-after-add") f.setCollaborationModes({ data: [] });
        if (change === "unrelated-catalog-change") f.setModels([model]);
        return {
          queuedSubmission: {
            id: "only-host-item",
            clientUserMessageId: params.clientUserMessageId,
          },
        };
      }
      if (method === "thread/queue/delete") return { deleted: change !== "unconfirmed-delete" };
      if (method === "thread/queue/start")
        return { turn: { id: "host-turn", status: "inProgress" } };
    });
    const before = f.requests.length;
    const healthy = change === "unrelated-catalog-change" || change === "plan-confirmed";
    const outcome = healthy
      ? "accepted"
      : change === "unconfirmed-delete"
        ? "unknown"
        : "not-dispatched";
    expect(
      await provider.ownerWaitSchedule({
        ...request,
        operation: "schedule-dispatch",
        permitId: permit.permitId,
      }),
    ).toMatchObject({ accepted: healthy, controlOutcome: outcome });
    const calls = f.requests.slice(before);
    const methods = calls.map(({ method }) => method);
    const recheckAfter =
      change === "effort-after-settings" ? "thread/settings/update" : "thread/queue/add";
    if (change === "mode-after-add" || change === "plan-confirmed") {
      expect(calls.slice(0, methods.indexOf("thread/queue/add"))).toContainEqual(
        expect.objectContaining({
          method: "thread/settings/update",
          params: expect.objectContaining({
            collaborationMode: {
              mode: "plan",
              settings: {
                model: model.id,
                reasoning_effort: "low",
                developer_instructions: null,
              },
            },
          }),
        }),
      );
    }
    expect(methods).toContain(recheckAfter);
    if (change === "effort-after-settings") expect(methods).not.toContain("thread/queue/add");
    expect(methods.filter((method) => method === "thread/queue/start")).toHaveLength(
      healthy ? 1 : 0,
    );
    if (change !== "account-after-add")
      expect(methods.slice(methods.indexOf(recheckAfter) + 1)).toContain("model/list");
    expect(calls.filter(({ method }) => method === "turn/start")).toEqual([]);
    expect(calls.filter(({ method }) => method === "thread/queue/delete")).toEqual(
      healthy || change === "effort-after-settings"
        ? []
        : [
            {
              method: "thread/queue/delete",
              params: { threadId: nativeId, queuedSubmissionId: "only-host-item" },
            },
          ],
    );
  });

  it.each(["native", "legacy"] as const)(
    "keeps a hosted %s queue item out of native dispatch after the account catalog changes",
    async (mode) => {
      const f = fixture();
      f.setServerUserAgent(`agentkib/${mode === "native" ? "0.167.0" : "0.147.0"}`);
      if (mode === "legacy") f.withoutQueue();
      const provider = f.web.codexSessionProvider() as CodexSessionProvider;
      expect(await f.send()).toMatchObject({ accepted: true });
      expect(await f.send({ operation: "queue-add", text: "Keep this pending" })).toMatchObject({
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
        if (method === "account/read") return chatgptAccount("account-b");
        if (method === "model/list")
          return { data: [listedCodexModel("model-b")], nextCursor: null };
      });
      const first = f.requests.length;
      expect(
        await provider.ownerWaitSchedule({
          ...request,
          operation: "schedule-dispatch",
          permitId: permit.permitId,
          restrictNativePolicy: true,
        }),
      ).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
      expect(
        f.requests
          .slice(first)
          .some(({ method }) =>
            [
              "thread/settings/update",
              "thread/queue/add",
              "thread/queue/start",
              "turn/start",
            ].includes(method),
          ),
      ).toBe(false);
      const queue = await f.web.managedQueueList({
        operation: "queue-list",
        sessionId: row!.sessionId,
      });
      expect(queue.data).toMatchObject([{ id: row!.next!.itemId }]);
    },
  );

  it.each([
    ["native", true],
    ["legacy", true],
    ["native", false],
    ["legacy", false],
  ] as const)(
    "updates the %s queue model default only for an explicit catalog refusal (%s)",
    async (mode, restricted) => {
      const f = fixture();
      f.setServerUserAgent(`agentkib/${mode === "native" ? "0.167.0" : "0.147.0"}`);
      if (mode === "legacy") f.withoutQueue();
      const provider = f.web.codexSessionProvider() as CodexSessionProvider;
      expect(await f.send()).toMatchObject({ accepted: true });
      expect(
        await f.send({ operation: "queue-add", text: "Retain the original queued input" }),
      ).toMatchObject({ accepted: true });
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
      const start = mode === "native" ? "thread/queue/start" : "turn/start";
      f.intercept((method) =>
        method === start
          ? new CodexAppServerError({
              code: 400,
              message: restricted ? "model_not_in_accessible_catalog" : "server_busy",
            })
          : undefined,
      );
      const before = f.requests.length;
      expect(
        await provider.ownerWaitSchedule({
          ...request,
          operation: "schedule-dispatch",
          permitId: permit.permitId,
          restrictNativePolicy: true,
        }),
      ).toMatchObject({ accepted: false, controlOutcome: "unknown" });
      expect(f.requests.slice(before).filter(({ method }) => method === start)).toHaveLength(1);
      expect(await f.web.sessionProviderOptions("codex")).toMatchObject({
        defaults: { model: null },
        models: [
          {
            id: "model-a",
            availability: restricted
              ? { available: false, reason: "account-restricted" }
              : { available: true, verification: "on-use" },
          },
        ],
      });
      const queue = await f.web.managedQueueList({
        operation: "queue-list",
        sessionId: row!.sessionId,
      });
      expect(queue.data).toMatchObject([{ id: row!.next!.itemId }]);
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

  it.each([
    { method: "turn/start", expires: false },
    { method: "turn/start", expires: true },
    { method: "thread/queue/add", expires: false },
    { method: "thread/queue/add", expires: true },
    { method: "thread/queue/start", expires: false },
    { method: "thread/queue/start", expires: true },
  ])(
    "checks hosted $method at actual stdin after dispatch bookkeeping (expires=$expires)",
    async ({ method, expires }) => {
      const f = fixture();
      f.setServerUserAgent(method === "turn/start" ? "agentkib/0.147.0" : "agentkib/0.167.0");
      if (method === "turn/start") f.withoutQueue();
      const provider = f.web.codexSessionProvider() as CodexSessionProvider;
      const workerId = f.summary.id;
      const leadId = "project-agent";
      const lead = new OrchestrationService(
        f.root,
        "fixture-boot",
        {
          control: (request, _intent, _interaction, source) =>
            provider.workerTurnSend(request, source),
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
      await lead.assignWorkers({
        sessionId: leadId,
        deviceId: "fixture",
        workspaceId: "workspace",
        workers: [workerId],
      });
      expect(await f.send()).toMatchObject({ accepted: true });
      const queued = await lead.call(leadId, "worker_send", {
        worker: "worker-1",
        mode: "queue",
        text: "Hosted input",
      });
      expect(JSON.parse(queued.text)).toMatchObject({ accepted: true, operation: "queue-add" });
      const resident = f.servers.at(-1)!;
      resident.complete();
      const [row] = await provider.ownerWaitScheduleList();
      expect(row).toMatchObject({ hostQueue: true, next: { itemId: expect.any(String) } });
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
      expect(permit).toMatchObject({ accepted: true, expiresAt: expect.any(Number) });
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        exitCode: null,
        signalCode: null,
      });
      const wire = Reflect.construct(CodexAppServerSession, [child]) as CodexAppServerSession;
      const frames: Array<Record<string, unknown>> = [];
      child.stdin.on("data", (bytes: Buffer) => {
        const frame = JSON.parse(bytes.toString());
        frames.push(frame);
        const result =
          frame.method === "thread/queue/add"
            ? {
                queuedSubmission: {
                  id: "staged-input",
                  clientUserMessageId: frame.params.clientUserMessageId,
                },
              }
            : frame.method === "thread/queue/delete"
              ? { deleted: true }
              : { turn: { id: "hosted-turn", status: "inProgress" } };
        child.stdout.write(JSON.stringify({ id: frame.id, result }) + "\n");
      });
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
      cleanups.push(() => {
        child.emit("close", 0);
        child.stdin.destroy();
        child.stdout.destroy();
        clock.mockRestore();
      });
      const native = resident as unknown as CodexAppServerSession;
      const realRequest = native.request.bind(native);
      let marked = false;
      vi.spyOn(native, "request").mockImplementation((...args) => {
        if (
          !["turn/start", "thread/queue/add", "thread/queue/start", "thread/queue/delete"].includes(
            args[0],
          )
        )
          return realRequest(...args);
        if (args[0] === method) {
          const mark = args[2];
          args[2] = () => {
            mark?.();
            marked = true;
            clock.mockReturnValue(Number(permit.expiresAt) + Number(expires));
          };
        }
        return wire.request(...args);
      });
      const result = await provider.ownerWaitSchedule({
        ...request,
        operation: "schedule-dispatch",
        permitId: permit.permitId,
      });
      expect(marked).toBe(true);
      expect(result).toMatchObject({
        accepted: !expires,
        controlOutcome: expires ? "not-dispatched" : "accepted",
        scheduleNative: !expires || method === "thread/queue/start",
      });
      expect(frames.map((frame) => frame.method)).toEqual(
        method === "turn/start"
          ? expires
            ? []
            : ["turn/start"]
          : expires
            ? method === "thread/queue/add"
              ? []
              : ["thread/queue/add", "thread/queue/delete"]
            : ["thread/queue/add", "thread/queue/start"],
      );
      if (!expires)
        expect(frames[0]?.params).toMatchObject({
          threadId: nativeId,
          clientUserMessageId: request.requestId,
          input: [expect.objectContaining({ text: "Hosted input" })],
        });
    },
  );

  it.each([
    "continuous authorization",
    "pause",
    "pause then resume",
    "pause then resume at start handoff",
    "pause then resume before dispatch",
    "pause after start",
    "unconfirmed withdrawal",
  ] as const)(
    "preserves a Codex native queue attempt across the add reply (%s)",
    async (change) => {
      const f = fixture();
      f.setServerUserAgent("agentkib/0.167.0");
      const provider = f.web.codexSessionProvider() as CodexSessionProvider;
      const workerId = f.summary.id;
      const leadId = "project-agent";
      const lead = new OrchestrationService(
        f.root,
        "fixture-boot",
        {
          control: (request, _intent, _interaction, source) =>
            provider.workerTurnSend(request, source),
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
            text: "Hosted input",
          })
        ).text,
      );
      expect(queued).toMatchObject({
        accepted: true,
        operation: "queue-add",
        requestId: expect.any(String),
      });
      const resident = f.servers.at(-1)!;
      resident.complete();

      const scheduled = async () => {
        const [row] = await provider.ownerWaitScheduleList();
        expect(row).toMatchObject({ hostQueue: true, next: { itemId: expect.any(String) } });
        return {
          agent: "codex",
          hostQueue: true,
          sessionId: row!.sessionId,
          runtimeBootId: row!.runtimeBootId,
          expectedRevision: row!.revision,
          itemId: row!.next!.itemId,
          requestId: row!.next!.requestId,
          deviceId: row!.next!.deviceId,
        };
      };
      type Scheduled = Awaited<ReturnType<typeof scheduled>>;
      const dispatch = async (request: Scheduled, afterPrepare?: () => void) => {
        const permit = await provider.ownerWaitSchedule({
          ...request,
          operation: "schedule-prepare",
        });
        expect(permit).toMatchObject({ accepted: true });
        afterPrepare?.();
        return provider.ownerWaitSchedule({
          ...request,
          operation: "schedule-dispatch",
          permitId: permit.permitId,
        });
      };
      const original = await scheduled();
      const readReceipt = () =>
        readControlReceipt(f.root, { requestId: queued.requestId, deviceId: "fixture" });
      const acceptance = readReceipt();
      expect(acceptance).toMatchObject({ status: "accepted", operation: "queue-add" });

      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        exitCode: null,
        signalCode: null,
      });
      const wire = Reflect.construct(CodexAppServerSession, [child]) as CodexAppServerSession;
      const frames: { id: unknown; method: string; params: Record<string, unknown> }[] = [];
      const pauseStates: (boolean | undefined)[] = [];
      const pause = () => {
        lead.pause(leadId);
        pauseStates.push(lead.status(leadId)?.paused);
      };
      const resume = () => {
        lead.resume(leadId, "fixture");
        pauseStates.push(lead.status(leadId)?.paused);
      };
      const withdraw = change !== "continuous authorization" && change !== "pause after start";
      const confirmWithdrawal = change !== "unconfirmed withdrawal";
      const unissued = change === "pause then resume before dispatch";
      const nativeMethods = [
        "turn/start",
        "thread/queue/add",
        "thread/queue/start",
        "thread/queue/delete",
      ];
      child.stdin.on("data", (bytes: Buffer) => {
        const frame = JSON.parse(bytes.toString()) as (typeof frames)[number];
        frames.push(frame);
        const reply = (result: unknown) =>
          child.stdout.write(JSON.stringify({ id: frame.id, result }) + "\n");
        if (frame.method === "thread/queue/add") {
          const firstAttempt = frame.params.clientUserMessageId === original.requestId;
          setImmediate(() => {
            if (firstAttempt && withdraw && change !== "pause then resume at start handoff") {
              pause();
              if (change !== "pause") resume();
            }
            setImmediate(() =>
              reply({
                queuedSubmission: {
                  id: firstAttempt ? "staged-input" : "retried-input",
                  clientUserMessageId: frame.params.clientUserMessageId,
                },
              }),
            );
          });
        } else if (frame.method === "thread/queue/delete") {
          reply({ deleted: confirmWithdrawal });
        } else {
          if (change === "pause after start") pause();
          reply({ turn: { id: "hosted-turn", status: "inProgress" } });
        }
      });
      cleanups.push(() => {
        child.emit("close", 0);
        child.stdin.destroy();
        child.stdout.destroy();
      });
      const native = resident as unknown as CodexAppServerSession;
      const requestNative = native.request.bind(native);
      vi.spyOn(native, "request").mockImplementation((...args) => {
        if (!nativeMethods.includes(args[0])) return requestNative(...args);
        if (
          change === "pause then resume at start handoff" &&
          frames.length === 1 &&
          args[0] === "thread/queue/start"
        ) {
          const mark = args[2];
          args[2] = () => {
            mark?.();
            pause();
            resume();
          };
        }
        return wire.request(...args);
      });

      const result = await dispatch(
        original,
        unissued
          ? () => {
              pause();
              resume();
            }
          : undefined,
      );
      expect.soft(result).toMatchObject({
        accepted: !withdraw,
        controlOutcome: withdraw ? (confirmWithdrawal ? "not-dispatched" : "unknown") : "accepted",
        ...(confirmWithdrawal ? { scheduleNative: !unissued } : { schedulePaused: true }),
      });
      if (unissued) expect(frames).toEqual([]);
      else {
        expect(frames.map(({ method }) => method)).toEqual([
          "thread/queue/add",
          withdraw ? "thread/queue/delete" : "thread/queue/start",
        ]);
        expect(frames[0]?.params).toMatchObject({
          threadId: nativeId,
          clientUserMessageId: original.requestId,
          input: [expect.objectContaining({ text: "Hosted input" })],
        });
        expect(frames[1]?.params).toMatchObject({
          threadId: nativeId,
          queuedSubmissionId: "staged-input",
        });
      }
      expect(pauseStates).toEqual(
        change === "continuous authorization"
          ? []
          : change === "pause" || change === "pause after start"
            ? [true]
            : [true, false],
      );
      if (!withdraw) return;

      expect(readReceipt()).toEqual(acceptance);
      const queue = await f.web.managedQueueList({ operation: "queue-list", sessionId: workerId });
      expect(queue).toMatchObject({
        paused: !confirmWithdrawal,
        data: [{ id: original.itemId, status: confirmWithdrawal ? "pending" : "unknown" }],
      });
      if (!confirmWithdrawal) {
        expect(queue.data[0]?.requestId).toBe(original.requestId);
        expect(
          (await provider.ownerWaitScheduleList()).find(({ sessionId }) => sessionId === workerId)
            ?.next,
        ).toBeFalsy();
        expect(frames).toHaveLength(2);
        return;
      }
      if (change === "pause") {
        expect(
          (await provider.ownerWaitScheduleList()).find(({ sessionId }) => sessionId === workerId)
            ?.next,
        ).toBeFalsy();
        resume();
      }
      const firstFrameCount = frames.length;
      const retry = await scheduled();
      expect(retry.itemId).toBe(original.itemId);
      expect(retry.requestId).not.toBe(original.requestId);
      expect(await dispatch(retry)).toMatchObject({ accepted: true, controlOutcome: "accepted" });
      expect(frames.slice(firstFrameCount)).toMatchObject([
        {
          method: "thread/queue/add",
          params: {
            threadId: nativeId,
            clientUserMessageId: retry.requestId,
            input: [{ type: "text", text: "Hosted input" }],
          },
        },
        {
          method: "thread/queue/start",
          params: { threadId: nativeId, queuedSubmissionId: "retried-input" },
        },
      ]);
      expect(readReceipt()).toEqual(acceptance);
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
      if (scenario === "switched account") {
        const beforeSelection = f.methods.length;
        expect(await f.send({ text: "Dispatch on the available account" })).toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: "model-unverified",
        });
        expect(f.methods.slice(beforeSelection)).not.toContain("thread/resume");
        expect(f.methods.slice(beforeSelection)).not.toContain("turn/start");
        await confirmCodexModel(f.web, f.summary.id);
      }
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

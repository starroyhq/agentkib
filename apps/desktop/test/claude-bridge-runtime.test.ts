// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { createServer, request, Server, ServerResponse, type IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { TypeScriptBackend } from "../../../packages/backend/src/index";
import { SessionReaders } from "../../../packages/backend/src/session-readers";
import { BackendStore } from "../../../packages/backend/src/store";
import { McpHub } from "../../../packages/backend/src/mcp-hub";
import { OrchestrationService } from "../../../packages/backend/src/orchestration-service";
import { LeadRegistry } from "../../../packages/backend/src/orchestration-registry";
import { RemoteAgent } from "../../../packages/backend/src/remote-agent";
import { Commands } from "../../../packages/backend/src/commands";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
  observeManagedCommandResolutions,
  readPendingManagedCommands,
} from "../../../packages/backend/src/managed-ledger";
import * as ledger from "../../../packages/backend/src/managed-ledger";
import { ClaudeBridge } from "../../../packages/backend/src/agents/claude/claude-bridge";
import * as bridgeFiles from "../../../packages/backend/src/agents/claude/claude-bridge-files";
import { ClaudeSessions } from "../../../packages/backend/src/agents/claude/claude-sessions";
import { ClaudeSessionOwnerProbe } from "../../../packages/backend/src/agents/claude/claude-session-owner";
import * as terminalTurnEvidence from "../../../packages/backend/src/agents/claude/claude-terminal-turn-evidence";
import { ClaudeHandoverModelObservation } from "../../../packages/backend/src/agents/claude/claude-handover-model-observation";
import { ClaudeManagedReadOwner } from "../../../packages/backend/src/agents/claude/claude-managed-read";
import * as managedRecords from "../../../packages/backend/src/agents/claude/claude-managed-record";
import { ClaudeManagedRunnerProcess } from "../../../packages/backend/src/agents/claude/claude-managed-runner";
import { MacOwnedProcessTree } from "../../../packages/backend/src/mac-owned-process-tree";
import { ClaudeAutomaticReconciliation } from "../../../packages/backend/src/agents/claude/claude-automatic-reconciliation";
import { ClaudeSessionProvider } from "../../../packages/backend/src/agents/claude/session-provider";
import { readClaudeHandoverSettings } from "../../../packages/backend/src/agents/claude/claude-terminal-handover-settings";
import { ClaudeHostStateStore } from "../../../packages/backend/src/agents/claude/claude-host-state";
import { HistorySearch } from "../../../packages/backend/src/history-search";
import { existingFileLeaseBusy } from "../../../packages/backend/src/managed-session-lock";
import { SessionCatalogStream } from "../../../packages/backend/src/session-catalog-stream";
import * as nativeLogs from "../../../packages/backend/src/session-log-reader";
import { SessionStreamHub } from "../../../packages/backend/src/session-stream";
import { WebReadRequests } from "../../../packages/backend/src/web-read";
import { ConversationHub } from "../electron/main/conversation-hub";
import {
  WebAccessService,
  createWebControlState,
  HOSTED_ORIGIN,
} from "../electron/main/web/service";
import { RuntimeRequestError } from "../electron/main/runtime-host";
import {
  CLAUDE_BRIDGE_PATHS,
  CLAUDE_BRIDGE_LEASE_REFUSALS_FEATURE,
  CLAUDE_BRIDGE_LONG_MESSAGES_FEATURE,
  CLAUDE_BRIDGE_PLUGIN_VERSION,
  CONVERSATION_PROTOCOL_VERSION,
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  RUNTIME_METHODS,
  SESSION_MESSAGE_LIMITS,
  SESSION_EVENT_NOTIFICATION,
  SESSION_NOTIFICATION_INTERACTIONS_CHANGED,
  type SessionNotificationInteractions,
  type ClaudeBridgeCommand,
  type ClaudeBridgeConnection,
  type ClaudeBridgeSnapshot,
  type ClaudeBridgeTicket,
  type SessionActivity,
  type SessionStreamEvent,
  type SessionSubscription,
} from "@agentkib/runtime-protocol";
import {
  applyConversationCatalogPatch,
  conversationCatalogPatch,
  type ConversationSessionSummary,
} from "@agentkib/web-client";
import { createFakeClaude, processAlive } from "./fixtures/claude-fake-cli";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs };
});

interface HttpResult<T> {
  status: number;
  body: T;
  cookies?: string[];
}
interface LiveState {
  executionMode: string;
  status: string;
  revision: number;
  runtimeBootId: string;
  sendEnabled: boolean;
  stopEnabled: boolean;
  turnId?: string;
  messageTextLimitBytes?: number;
  activities?: readonly SessionActivity[];
}

it("waits for an already opened Claude Worker before checking where to send", async () => {
  const opening = Promise.withResolvers<boolean>();
  const adopt = vi.fn(() => opening.promise);
  const provider = new ClaudeSessionProvider(
    {
      sessionOperations: new Map(),
      adoptExitedTerminal: adopt,
      idleSendRefusal: async () => null,
    } as unknown as ClaudeManagedReadOwner,
    { sessionOperations: new Map() } as unknown as ClaudeBridge,
    (_value, result) => result,
    () => undefined,
  );
  const live = { status: "running", executionMode: "claude-managed" };
  const workerLive = { ...live, workerContinuationSupported: true };
  vi.spyOn(provider, "executionSource").mockReturnValue(null);
  const native = vi.spyOn(provider, "native").mockResolvedValue(live);
  const first = provider.adoptOpenedWorker("fixture-worker", "workspace", () => true);
  const duplicate = provider.adoptOpenedWorker("fixture-worker", "workspace", () => true);

  const send = provider.workerLive("fixture-worker", "send");
  expect(native).not.toHaveBeenCalled();
  expect(adopt).toHaveBeenCalledOnce();
  // Supervision still samples immediately and cannot create a handover.
  expect(await provider.workerLive("fixture-worker")).toEqual(workerLive);
  expect(native).toHaveBeenCalledOnce();
  opening.resolve(true);

  expect(await Promise.all([first, duplicate, send])).toEqual([true, true, workerLive]);
  expect(native).toHaveBeenCalledTimes(2);
});

it("keeps a Web terminal queue deletion on the approved route when the writer changes", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "ak-claude-delete-route-"));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  const bootId = "queue-route-fixture";
  const managed = vi.fn().mockResolvedValue({ accepted: true });
  const terminal = vi.fn().mockResolvedValue({ accepted: true });
  const provider = new ClaudeSessionProvider(
    {
      dataDir,
      bootId,
      sessionOperations: new Map([["queue-delete", managed]]),
    } as unknown as ClaudeManagedReadOwner,
    {
      sessionOperations: new Map([["queue-delete", terminal]]),
    } as unknown as ClaudeBridge,
    (_value, result) => result,
    () => undefined,
  );
  const executionSource = vi.spyOn(provider, "executionSource").mockReturnValue("agentkib");
  const request = {
    operation: "queue-delete",
    sessionId: randomUUID(),
    requestId: randomUUID(),
    deviceId: "browser-device-a",
    runtimeBootId: bootId,
    expectedRevision: 4,
    experimentalEnabled: true,
    queuedSubmissionId: randomUUID(),
  };
  const expectedClaudeQueueMode = "claude-follower";
  await expect(provider.native({ ...request, expectedClaudeQueueMode })).resolves.toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    error: REMOTE_ERROR_CODES.staleClaudeRevision,
  });
  expect(managed).not.toHaveBeenCalled();
  expect(terminal).not.toHaveBeenCalled();

  executionSource.mockReturnValue("terminal");
  const sameRoute = { ...request, requestId: randomUUID() };
  await expect(provider.native({ ...sameRoute, expectedClaudeQueueMode })).resolves.toEqual({
    accepted: true,
  });
  expect(terminal).toHaveBeenCalledExactlyOnceWith(sameRoute);
});

it("advertises direct-send-only review delivery for a terminal Worker", async () => {
  const provider = new ClaudeSessionProvider(
    { sessionOperations: new Map() } as unknown as ClaudeManagedReadOwner,
    {
      sessionOperations: new Map(),
      live: () => ({ status: "running", queueEnabled: true }),
    } as unknown as ClaudeBridge,
    (_value, result) => result,
    () => undefined,
  );
  vi.spyOn(provider, "executionSource").mockReturnValue("terminal");
  expect(await provider.workerLive("worker", "send")).toMatchObject({
    status: "running",
    queueEnabled: true,
    workerReviewSendOnly: true,
  });
});

it("keeps an eligible Worker dispatchable while the composer shows automatic adoption", async () => {
  const adoption = Promise.withResolvers<boolean>();
  const idleSendRefusal = vi.fn<() => Promise<string | null>>().mockResolvedValue(null);
  const provider = new ClaudeSessionProvider(
    {
      sessionOperations: new Map(),
      adoptExitedTerminal: () => adoption.promise,
      idleSendRefusal,
    } as unknown as ClaudeManagedReadOwner,
    { sessionOperations: new Map() } as unknown as ClaudeBridge,
    (_value, result) => result,
    () => undefined,
  );
  vi.spyOn(provider, "executionSource").mockReturnValue(null);
  const starting = { status: "starting", sendEnabled: false, executionMode: "claude-managed" };
  const native = vi.spyOn(provider, "native").mockResolvedValue(starting);
  const pending = provider.adoptOpenedWorker("worker", "workspace", () => true);
  try {
    expect(await provider.live("worker", true)).toEqual(starting);
    expect(await provider.workerLive("worker")).toEqual({
      ...starting,
      status: "idle",
      sendEnabled: true,
      workerContinuationSupported: true,
    });
    idleSendRefusal.mockResolvedValueOnce(REMOTE_ERROR_CODES.claudeOwnerBusy);
    expect(await provider.workerLive("worker")).toMatchObject({
      reason: REMOTE_ERROR_CODES.claudeOwnerBusy,
      sendEnabled: false,
    });
    native.mockResolvedValue({ ...starting, executionLocation: "agentkib" });
    expect(await provider.workerLive("worker")).toMatchObject({
      status: "starting",
      sendEnabled: false,
    });
  } finally {
    adoption.resolve(false);
    await pending;
  }
});

it("rechecks a late terminal exit on send only while the Worker view remains open", async () => {
  const adopt = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  const provider = new ClaudeSessionProvider(
    {
      sessionOperations: new Map(),
      adoptExitedTerminal: adopt,
      idleSendRefusal: async () => null,
    } as unknown as ClaudeManagedReadOwner,
    { sessionOperations: new Map() } as unknown as ClaudeBridge,
    (_value, result) => result,
    () => undefined,
  );
  vi.spyOn(provider, "executionSource").mockReturnValue(null);
  vi.spyOn(provider, "native").mockResolvedValue({ status: "running" });
  expect(await provider.adoptOpenedWorker("fixture-worker", "workspace", () => true)).toBe(false);
  await provider.workerLive("fixture-worker");
  expect(adopt).toHaveBeenCalledTimes(1);
  await provider.workerLive("fixture-worker", "send");
  expect(adopt).toHaveBeenCalledTimes(2);
  provider.closeOpenedWorker();
  await provider.workerLive("fixture-worker", "send");
  expect(adopt).toHaveBeenCalledTimes(2);
});

it("does not replace unverified Worker permissions with defaults", async () => {
  const root = mkdtempSync(join(tmpdir(), "ak-worker-permission-read-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const transcript = join(root, "fixture.jsonl");
  const sessionId = randomUUID();
  const permission = JSON.stringify({ sessionId, type: "permission-mode", permissionMode: "plan" });
  // An incomplete tail cannot prove the earlier mode is still in effect.
  writeFileSync(transcript, permission + "\n" + '{"type":"permission-mode"');
  await expect(readClaudeHandoverSettings(transcript, sessionId, undefined, true)).rejects.toThrow(
    REMOTE_ERROR_CODES.claudeTerminalHandoverPermissionUnconfirmed,
  );
});

describe.skipIf(process.platform !== "darwin")(
  "real Backend and Web original Claude bridge",
  () => {
    let directory: string;
    let backend: TypeScriptBackend;
    let hub: ConversationHub;
    let service: WebAccessService;
    let tickScheduler: () => Promise<void>;
    let port: number;
    let sessionId: string;
    let nativeId: string;
    let workspace: string;
    let source: string;
    let sourceBytes: string;
    let cookie = "";
    let csrf = "";
    let bootId = "";
    let deviceId: string;
    let ticket: ClaudeBridgeTicket;
    let binding: ClaudeBridgeConnection;
    let instanceId: string;
    let seq: number;
    let snapshot: ClaudeBridgeSnapshot;
    let received: ClaudeBridgeCommand[];
    let beforeExplicitHandover: (() => void) | undefined;
    let beforeSettingsDispatch: ((requestId: unknown) => Promise<void>) | undefined;
    let onSessionEvent: ((event: SessionStreamEvent) => void) | undefined;
    let interactionNotices: SessionNotificationInteractions[];
    const processScans: Array<Parameters<Commands["run"]>[2]> = [];

    async function rpc<T>(method: string, params: unknown = {}): Promise<T> {
      const reply = await backend.handleAsync({ jsonrpc: "2.0", id: randomUUID(), method, params });
      if (reply.error) throw new RuntimeRequestError(reply.error);
      return reply.result as T;
    }
    function http<T>(
      path: string,
      body?: Record<string, unknown>,
      identity = cookie,
    ): Promise<HttpResult<T>> {
      return new Promise((resolve, reject) => {
        const req = request(
          {
            hostname: "127.0.0.1",
            port,
            path: `/api/web/v1${path}`,
            method: body ? "POST" : "GET",
            headers: {
              Connection: "close",
              ...(identity ? { Cookie: identity } : {}),
              ...(body
                ? {
                    "Content-Type": "application/json",
                    Origin: `http://127.0.0.1:${port}`,
                    "X-CSRF-Token": csrf,
                    "X-AgentKib-Protocol": "2",
                  }
                : {}),
            },
          },
          (response) => {
            const chunks: Buffer[] = [];
            response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
            response.on("end", () =>
              resolve({
                status: response.statusCode!,
                body: JSON.parse(Buffer.concat(chunks).toString()) as T,
                cookies: response.headers["set-cookie"],
              }),
            );
          },
        );
        req.on("error", reject);
        req.end(body ? JSON.stringify(body) : undefined);
      });
    }
    function plugin<T>(
      path: string,
      body: unknown,
      authenticated = true,
      socketPath = ticket.socketPath,
    ): Promise<HttpResult<T>> {
      return new Promise((resolve, reject) => {
        const req = request(
          {
            socketPath,
            path,
            method: "POST",
            headers: {
              Host: "localhost",
              "Content-Type": "application/json",
              Connection: "close",
              ...(authenticated ? { Authorization: `Bearer ${binding.token}` } : {}),
            },
          },
          (response) => {
            const chunks: Buffer[] = [];
            response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
            response.on("end", () =>
              resolve({
                status: response.statusCode!,
                body: JSON.parse(Buffer.concat(chunks).toString()) as T,
              }),
            );
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify(body));
      });
    }
    const lease = () => ({
      bindingId: binding.bindingId,
      leaseId: binding.leaseId,
      nativeId,
      cwd: workspace,
      instanceId,
    });
    async function events(event: Record<string, unknown>) {
      const result = await plugin(CLAUDE_BRIDGE_PATHS.events, {
        ...lease(),
        events: [{ seq: ++seq, event }],
      });
      expect(result.status, JSON.stringify(result.body)).toBe(200);
    }
    async function connect({
      pluginVersion = "0.4.0",
      handover = false,
      longMessages = false,
    } = {}) {
      const result = await rpc<{ challenge: string }>("claude.managed", {
        operation: "bridge-challenge",
        sessionId,
        deviceId: "agentkib-local-owner",
      });
      ticket = JSON.parse(
        Buffer.from(result.challenge, "base64url").toString(),
      ) as ClaudeBridgeTicket;
      instanceId = randomUUID();
      const identity = {
        protocol: 1,
        nativeId,
        cwd: workspace,
        cliVersion: "2.1.301",
        pluginVersion,
        ...(longMessages && { clientFeatures: [CLAUDE_BRIDGE_LONG_MESSAGES_FEATURE] }),
        nativeCapabilities: {
          version: 1 as const,
          available: [
            "session-identity",
            "session-messages",
            "session-usage",
            "credential-store",
            "credential-read",
          ],
        },
        instanceId,
      };
      const paired = await plugin<ClaudeBridgeConnection>(
        CLAUDE_BRIDGE_PATHS.pair,
        { ...identity, ticket: ticket.ticket },
        false,
      );
      expect(paired.status).toBe(200);
      binding = paired.body;
      snapshot = {
        ...identity,
        protocol: 1,
        cliVersion: "2.1.301",
        pluginVersion,
        nativeCapabilities: {
          version: 1 as const,
          available: [
            "session-identity",
            "session-messages",
            "session-usage",
            "credential-store",
            "credential-read",
          ],
        },
        revision: 1,
        currentTurnId: null,
        status: "idle",
        ...(handover ? { model: "loopback-model" } : {}),
        waiting: null,
        messages: [{ role: "user", text: "Synthetic original history" }],
        toolItems: [],
        streamText: "",
        usage: null,
        outbox: [],
        capabilities: {
          read: true,
          send: true,
          steer: true,
          queue: true,
          stop: true,
          ...(handover ? { handover: true } : {}),
          approve: false,
          answer: false,
        },
      };
      seq = 0;
      await events({ type: "snapshot", snapshot });
    }
    async function live() {
      const result = await http<LiveState>(`/live?sessionId=${sessionId}`);
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      return result.body;
    }
    async function commands(waitMs = 0) {
      const result = await plugin<{ commands: ClaudeBridgeCommand[] }>(
        CLAUDE_BRIDGE_PATHS.commands,
        { ...lease(), afterCommandId: null, waitMs },
      );
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      received.push(...result.body.commands);
      return result.body.commands;
    }
    async function accept(command: ClaudeBridgeCommand, turnId: string, revision: number) {
      const result = await plugin(CLAUDE_BRIDGE_PATHS.results, {
        ...lease(),
        commandId: command.commandId,
        status: "accepted",
        turnId,
        revision,
      });
      expect(result.status, JSON.stringify(result.body)).toBe(200);
    }
    beforeEach(async () => {
      beforeExplicitHandover = undefined;
      beforeSettingsDispatch = undefined;
      onSessionEvent = undefined;
      interactionNotices = [];
      processScans.length = 0;
      directory = realpathSync(mkdtempSync(join(tmpdir(), "ak-claude-bridge-runtime-")));
      const fixtureCli = join(directory, "bin", "claude");
      const run = Commands.prototype.run;
      vi.spyOn(Commands.prototype, "run").mockImplementation(
        function (this: Commands, program, args, options) {
          if (program === fixtureCli && args.join(" ") === "auth status --json")
            return Promise.resolve({
              success: true,
              bytes: Buffer.from('{"loggedIn":true}'),
              error: "",
              truncated: false,
              exitCode: 0,
            });
          if (
            program === "/bin/ps" &&
            args.length === 2 &&
            args[0] === "-axo" &&
            args[1] === "pid=,pgid=,lstart=,command="
          ) {
            // This fixture starts no execution worker. A global process scan can exceed
            // its test budget during startup or exit; ownership parsing has separate tests.
            processScans.push(options);
            return Promise.resolve({
              success: true,
              bytes: Buffer.alloc(0),
              error: "",
              truncated: false,
              exitCode: 0,
            });
          }
          return run.call(this, program, args, options);
        },
      );
      const data = join(directory, "data");
      workspace = join(directory, "workspace");
      const home = join(directory, "home");
      const history = join(home, ".claude", "projects", "synthetic");
      const bin = join(directory, "bin");
      for (const value of [data, workspace, home, history, bin, join(directory, "host")])
        mkdirSync(value, { recursive: true });
      nativeId = randomUUID();
      source = join(history, `${nativeId}.jsonl`);
      sourceBytes =
        JSON.stringify({
          type: "user",
          uuid: randomUUID(),
          parentUuid: null,
          sessionId: nativeId,
          cwd: workspace,
          timestamp: "2026-10-16T00:00:00Z",
          message: { role: "user", content: "Synthetic original history" },
        }) + "\n";
      writeFileSync(source, sourceBytes);
      writeFileSync(
        join(bin, "claude"),
        `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(join(directory, "unexpected-cli"))}, JSON.stringify(process.argv.slice(2))+'\\n');if(process.argv[2]==='--version'){console.log('2.1.301 (Claude Code)');process.exit(0);}if(process.argv[2]==='agents'&&process.argv[3]==='--json'){console.log('[]');process.exit(0);}process.exit(99);\n`,
        { mode: 0o700 },
      );
      writeFileSync(
        join(data, "preferences.json"),
        JSON.stringify({ session_index_enabled: true, session_content_search_enabled: false }),
      );
      const store = new BackendStore(join(data, "agentkib.db"));
      store.sql.run(
        "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
        "workspace",
        workspace,
        "Isolated",
        "healthy",
        "2026-10-16T00:00:00Z",
      );
      // Seed the same metadata that the native startup watcher will confirm.
      const fixtureEnvironment = {
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CONFIG_DIR: join(home, ".claude"),
      };
      const listing = new ClaudeSessions(fixtureEnvironment).list(null);
      expect(listing.sessions).toHaveLength(1);
      store.sessions.sync(
        "workspace",
        "claude-code",
        listing.sessions.map(({ session, cwd }) => ({ ...session, cwd })),
      );
      sessionId = store.sessions.id("claude-code", nativeId);
      store.close();
      vi.spyOn(McpHub.prototype, "start").mockResolvedValue();
      vi.spyOn(RemoteAgent.prototype, "start").mockResolvedValue();
      hub = new ConversationHub(rpc);
      backend = new TypeScriptBackend(
        {
          ...fixtureEnvironment,
          CODEX_HOME: join(home, ".codex"),
          AGENTKIB_HOME: join(home, ".agentkib"),
          PATH: bin,
          AGENTKIB_CLAUDE_PLUGIN_DIR: join(directory, "plugin"),
          // Earlier bridge behavior is still the explicit rollback mode.
          AGENTKIB_CLAUDE_MANAGED_OWNERSHIP: "0",
        },
        (method, params) => {
          hub.notification(method, params);
          if (method === SESSION_EVENT_NOTIFICATION) onSessionEvent?.(params as SessionStreamEvent);
          if (method === SESSION_NOTIFICATION_INTERACTIONS_CHANGED)
            interactionNotices.push(params as SessionNotificationInteractions);
        },
      );
      await rpc("backend.initialize", { dataDir: data });
      const listener = createServer();
      await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
      port = (listener.address() as { port: number }).port;
      await new Promise<void>((resolve) => listener.close(() => resolve()));
      const shared = createWebControlState();
      service = new WebAccessService({
        dataDir: join(directory, "host"),
        staticDir: directory,
        desktopOrigin: "app://bundle",
        conversationHub: hub,
        sessionRequest: (params) => {
          const { operation, requestId } = params.host.request;
          if (operation === "handover-terminal") beforeExplicitHandover?.();
          if (operation === "settings" && beforeSettingsDispatch)
            return beforeSettingsDispatch(requestId).then(() =>
              rpc(RUNTIME_METHODS.sessionRequest, params),
            );
          return rpc(RUNTIME_METHODS.sessionRequest, params);
        },
        receiptRequest: (params) => rpc("control.receipt", params),
        workspaceRequest: async () => [{ id: "workspace", name: "Isolated", path: workspace }],
        verifiedClaudeManaged: true,
        enableClaudeScheduler: true,
        sharedControl: shared,
      });
      await service.initialize();
      tickScheduler = () => shared.claudeScheduler!.tick();
      clearInterval(
        (shared.claudeScheduler as unknown as { timer?: ReturnType<typeof setInterval> }).timer,
      );
      await service.request({
        operation: "configure",
        enabled: true,
        port,
        externalOrigin: "",
        experimentalEnabled: true,
        allowedWorkspaceIds: ["workspace"],
      });
      cookie = csrf = bootId = "";
      const access = await http<{ csrfToken: string; bootId: string }>("/access");
      cookie = access.cookies![0]!.split(";")[0]!;
      csrf = access.body.csrfToken;
      bootId = access.body.bootId;
      const code = (await service.request({ operation: "generate-code", access: "full" })).code!
        .value;
      const paired = await http<{ device: { id: string } }>("/pair", {
        code,
        name: "Bridge test phone",
      });
      expect(paired.status).toBe(200);
      deviceId = paired.body.device.id;
      received = [];
    });
    afterEach(async () => {
      // A timed-out hook can finish after the next fixture has replaced these bindings.
      const fixture = { service, backend, directory, source, sourceBytes };
      vi.restoreAllMocks();
      try {
        await fixture.service?.dispose();
        await fixture.backend?.close();
        if (fixture.source) expect(readFileSync(fixture.source, "utf8")).toBe(fixture.sourceBytes);
        if (existsSync(join(fixture.directory, "unexpected-cli"))) {
          const frames = readFileSync(join(fixture.directory, "unexpected-cli"), "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as string[]);
          expect(
            frames.every(
              (args) =>
                (args.length === 1 && args[0] === "--version") ||
                (args.length === 2 && args[0] === "agents" && args[1] === "--json"),
            ),
          ).toBe(true);
        }
      } finally {
        if (fixture.directory) rmSync(fixture.directory, { recursive: true, force: true });
      }
    });

    it("shares a completed directory projection with paired display reads while keeping scope reads fresh", async () => {
      const request = vi.spyOn(WebReadRequests.prototype, "request");
      const projections = () =>
        request.mock.calls.filter(([params]) => params.operation === "catalog").length;
      const subscription = await rpc<SessionSubscription>(RUNTIME_METHODS.sessionsSubscribe, {
        sessionId: "",
      });
      expect(subscription.events[0]?.payload.live).toMatchObject({
        sessions: [expect.objectContaining({ id: sessionId })],
      });
      expect(projections()).toBe(1);
      await rpc(RUNTIME_METHODS.sessionsUnsubscribe, {
        subscriptionId: subscription.subscriptionId,
      });

      const display = await http<{ sessions: ConversationSessionSummary[] }>("/catalog");
      expect(display.status).toBe(200);
      expect(display.body.sessions).toContainEqual(expect.objectContaining({ id: sessionId }));
      expect(projections()).toBe(1);

      const scoped = await rpc<{ sessions: ConversationSessionSummary[] }>(
        RUNTIME_METHODS.sessionRequest,
        { host: { request: { operation: "catalog", readerScope: "local" } } },
      );
      expect(scoped.sessions).toContainEqual(expect.objectContaining({ id: sessionId }));
      expect(projections()).toBe(2);

      const assignment = await rpc<{ sessions: ConversationSessionSummary[] }>(
        RUNTIME_METHODS.sessionRequest,
        { host: { request: { operation: "catalog", assignmentScopeCheck: true } } },
      );
      expect(assignment.sessions).toContainEqual(expect.objectContaining({ id: sessionId }));
      expect(projections()).toBe(3);
    });

    it("distinguishes an unregistered workspace from an unindexed session during automatic pairing", async () => {
      const discovery = join(directory, "home", ".agentkib", "claude-bridge", "auto-v1.json");
      await vi.waitFor(() => expect(existsSync(discovery)).toBe(true));
      const { socketPath, autoKey } = JSON.parse(readFileSync(discovery, "utf8")) as {
        socketPath: string;
        autoKey: string;
      };
      const hello = {
        autoKey,
        protocol: 1,
        cliVersion: "2.1.301",
        pluginVersion: "0.4.0",
        nativeCapabilities: {
          version: 1,
          available: [
            "session-identity",
            "session-messages",
            "session-usage",
            "credential-store",
            "credential-read",
          ],
        },
        instanceId: randomUUID(),
      };
      const autoPair = (id: string, cwd: string) =>
        plugin(CLAUDE_BRIDGE_PATHS.autoPair, { ...hello, nativeId: id, cwd }, false, socketPath);

      const unregistered = await autoPair(nativeId, join(directory, "home"));
      expect(unregistered.status).toBe(409);
      expect(unregistered.body).toEqual({
        error: "bridge-auto-unavailable",
        reason: "workspace-not-registered",
      });
      const unindexed = await autoPair(randomUUID(), workspace);
      expect(unindexed.status).toBe(409);
      expect(unindexed.body).toEqual({
        error: "bridge-auto-unavailable",
        reason: "session-not-indexed",
      });
    });

    it("keeps indexed history while connecting the original execution host and denies Web bridge management", async () => {
      expect(await live()).toMatchObject({
        executionMode: "claude-managed",
        executionLocation: null,
        status: "idle",
        sendEnabled: true,
      });
      // This first live read loads the catalog to scope access, which samples terminal activity
      // for display. It also checks ownership separately before enabling send.
      expect(processScans).toHaveLength(2);
      for (const scan of processScans) {
        expect(scan).toMatchObject({
          timeout: 3000,
          limit: 4 * 1024 * 1024,
          strictOutput: true,
          env: { TZ: "UTC", LC_ALL: "C", LANG: "C" },
        });
      }
      expect(
        readFileSync(join(directory, "unexpected-cli"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
      ).toEqual([["--version"], ["agents", "--json"]]);
      await connect();
      expect(await live()).toMatchObject({
        executionMode: "claude-follower",
        status: "idle",
        sendEnabled: true,
      });
      const catalog = await http<{ sessions: { id: string }[] }>("/catalog");
      expect(catalog.body.sessions.map((row) => row.id)).toContain(sessionId);
      const history = await http<{ events: { content?: string }[] }>(
        `/events?sessionId=${sessionId}`,
      );
      expect(history.body.events.map((row) => row.content)).toContain("Synthetic original history");
      const capabilities = await http<{ features: Record<string, { available: boolean }> }>(
        `/managed/capabilities?sessionId=${sessionId}&agent=claude-code`,
      );
      expect(capabilities.body.features).toMatchObject({
        send: { available: true },
        attachments: { available: false },
        approve: { available: false },
        answer: { available: false },
      });
      expect(
        JSON.stringify([catalog.body, history.body, capabilities.body, await live()]),
      ).not.toContain(binding.token);
      for (const operation of ["bridge-status", "bridge-challenge", "bridge-disconnect"]) {
        expect((await http(`/managed/${operation}`, { bootId, sessionId })).status).not.toBe(200);
      }
      expect(await commands()).toEqual([]);
    });

    it.each([
      {
        field: "updated_at" as const,
        statement: "UPDATE conversation_sessions SET updated_at=? WHERE id=?",
        status: 200,
      },
      {
        field: "created_at" as const,
        statement: "UPDATE conversation_sessions SET created_at=? WHERE id=?",
        status: 500,
      },
    ])(
      "checks indexed history ownership after $field changes during a read",
      async ({ field, statement, status }) => {
        await connect();
        const pageRead = Promise.withResolvers<void>();
        const returnPage = Promise.withResolvers<void>();
        const read = SessionReaders.prototype.claudeEventsForSession;
        vi.spyOn(SessionReaders.prototype, "claudeEventsForSession").mockImplementation(
          async function (this: SessionReaders, ...args) {
            const page = await read.apply(this, args);
            if (args[0] === sessionId && args[1] === null) {
              pageRead.resolve();
              await returnPage.promise;
            }
            return page;
          },
        );
        const pending = http<{ events: { content?: string }[] }>(`/events?sessionId=${sessionId}`);
        let history: Awaited<typeof pending>;
        try {
          await Promise.race([
            pageRead.promise,
            pending.then(({ status }) => {
              throw new Error(`History returned ${status} before reading the native transcript`);
            }),
          ]);
          const index = new BackendStore(join(directory, "data", "agentkib.db"));
          try {
            index.sql.run(statement, "2050-01-01T00:00:00+00:00", sessionId);
            expect(index.sessions.get(sessionId)?.[field]).toBe("2050-01-01T00:00:00Z");
          } finally {
            index.close();
          }
        } finally {
          returnPage.resolve();
          history = await pending;
        }
        expect(history.status).toBe(status);
        if (status === 200)
          expect(history.body.events.map((event) => event.content)).toContain(
            "Synthetic original history",
          );
      },
    );

    it("exposes terminal subagents through bridge live and the session stream", async () => {
      await connect();
      expect(await live()).not.toHaveProperty("activities");

      const id = randomUUID();
      await events({
        type: "snapshot",
        snapshot: {
          ...snapshot,
          revision: 2,
          terminalSubagents: [{ id, title: "Read the test report", status: "completed" }],
        },
      });
      const expected = [
        {
          id: expect.stringMatching(/^[a-f0-9]{64}$/),
          title: "Read the test report",
          kind: "subagent",
          status: "completed",
        },
      ];
      const current = await live();
      expect(current.activities).toEqual(expected);
      expect(JSON.stringify(current.activities)).not.toContain(id);
      const subscription = await rpc<SessionSubscription>(RUNTIME_METHODS.sessionsSubscribe, {
        sessionId,
      });
      try {
        expect(subscription.events[0]).toMatchObject({
          type: "snapshot",
          payload: { live: { activities: current.activities } },
        });
      } finally {
        await rpc(RUNTIME_METHODS.sessionsUnsubscribe, {
          subscriptionId: subscription.subscriptionId,
        });
      }
    });

    it("admits fresh input after verified terminal idle without rewriting an older receipt", async () => {
      await connect();
      const initial = await live();
      const earlier = randomUUID();
      const pollEarlier = commands(2_000);
      const earlierSend = http("/send", {
        sessionId,
        bootId,
        requestId: earlier,
        expectedRevision: initial.revision,
        text: "Previous message with an unknown acknowledgement",
      });
      const [oldCommand] = await pollEarlier;
      expect(oldCommand).toMatchObject({ kind: "send", requestId: earlier });
      const earlierCommand = oldCommand!.commandId;
      expect(await live()).toMatchObject({ status: "idle", sendEnabled: false });
      expect(
        await plugin(CLAUDE_BRIDGE_PATHS.results, {
          ...lease(),
          commandId: earlierCommand,
          status: "unknown",
          revision: 1,
        }),
      ).toMatchObject({ status: 200 });
      expect((await earlierSend).body).toMatchObject({ controlOutcome: "unknown" });
      expect(await live()).toMatchObject({ status: "idle", sendEnabled: true });
      const turnId = randomUUID();
      await events({ type: "turn-start", turnId, revision: 2 });
      expect(await live()).toMatchObject({
        status: "running",
        sendEnabled: false,
        stopEnabled: true,
      });
      await events({
        type: "turn-complete",
        turnId,
        text: "Synthetic reply",
        aborted: false,
        revision: 3,
      });
      expect(await live()).toMatchObject({ status: "idle", sendEnabled: true });
      await events({ type: "snapshot", snapshot: { ...snapshot, revision: 4 } });
      expect(await live()).toMatchObject({ status: "idle", sendEnabled: true });
      await events({ type: "gap", revision: 5 });
      expect(await live()).toMatchObject({ status: "unsupported", sendEnabled: false });
      await events({
        type: "snapshot",
        snapshot: { ...snapshot, revision: 6, status: "running", currentTurnId: randomUUID() },
      });
      expect(await live()).toMatchObject({
        status: "running",
        sendEnabled: false,
        steerEnabled: true,
        stopEnabled: true,
        queueEnabled: true,
      });
      await events({ type: "snapshot", snapshot: { ...snapshot, revision: 7 } });
      const current = await live();
      const body = {
        sessionId,
        bootId,
        expectedRevision: current.revision,
        requestId: randomUUID(),
        text: "A different user message",
      };
      const pendingCommands = commands(2_000);
      const sent = http("/send", body);
      const [command] = await pendingCommands;
      expect(command).toMatchObject({ kind: "send", text: body.text, requestId: body.requestId });
      const nextTurn = randomUUID();
      await events({ type: "turn-start", turnId: nextTurn, revision: 8 });
      await accept(command!, nextTurn, 8);
      expect((await sent).status).toBe(200);
      expect((await http(`/requests/${earlier}`)).body).toMatchObject({
        status: "unknown",
        ack: null,
      });
      expect(await live()).toMatchObject({
        status: "running",
        turnId: nextTurn,
        stopEnabled: true,
      });
      const late = await plugin(CLAUDE_BRIDGE_PATHS.results, {
        ...lease(),
        commandId: earlierCommand,
        status: "accepted",
        turnId,
        revision: 3,
      });
      expect(late.status).toBe(200);
      expect((await http(`/requests/${earlier}`)).body).toMatchObject({ status: "accepted" });
      expect(await live()).toMatchObject({
        status: "running",
        sendEnabled: false,
        turnId: nextTurn,
      });
      await events({
        type: "turn-complete",
        turnId: nextTurn,
        text: "Reply",
        aborted: false,
        revision: 9,
      });
      expect((await http(`/requests/${body.requestId}`)).body).toMatchObject({
        completionObserved: true,
      });
      expect(await commands()).toEqual([]);
      expect(received).toMatchObject([
        { kind: "send", requestId: earlier },
        { kind: "send", requestId: body.requestId },
      ]);
    });

    it("dispatches one original-terminal send, replays its receipt, and cancels that exact turn", async () => {
      await connect();
      const initial = await live();
      const requestId = randomUUID();
      const body = {
        sessionId,
        bootId,
        expectedRevision: initial.revision,
        requestId,
        text: "One native bridge send",
      };
      const pendingCommands = commands(2_000);
      const sent = http("/send", body);
      const [command] = await pendingCommands;
      expect(command).toMatchObject({ kind: "send", text: body.text, requestId });
      const turnId = randomUUID();
      await events({ type: "turn-start", turnId, revision: 2 });
      await accept(command!, turnId, 2);
      expect((await sent).status).toBe(200);
      const receipt = await http(`/requests/${requestId}`);
      expect(receipt.body).toMatchObject({
        found: true,
        executionMode: "claude-follower",
        status: "accepted",
      });
      expect((await http("/send", body)).status).toBe(200);
      expect(await commands()).toEqual([]);
      const running = await live();
      expect(running).toMatchObject({
        status: "running",
        sendEnabled: false,
        stopEnabled: true,
        turnId,
      });
      const nextCommands = commands(2_000);
      const stopped = http("/stop", {
        sessionId,
        bootId,
        expectedRevision: running.revision,
        requestId: randomUUID(),
        turnId,
      });
      const [stop] = await nextCommands;
      expect(stop).toMatchObject({ kind: "stop", turnId });
      await events({ type: "turn-complete", turnId, text: "", aborted: true, revision: 3 });
      await accept(stop!, turnId, 3);
      expect((await stopped).status).toBe(200);
      expect((await live()).status).toBe("idle");
      expect(received.map((row) => row.kind)).toEqual(["send", "stop"]);
      expect((await http(`/requests/${requestId}`)).body).toMatchObject({
        completionObserved: true,
      });
    });

    it("negotiates expanded prompt bytes with the original terminal and forwards UTF-8 intact", async () => {
      await connect({ pluginVersion: CLAUDE_BRIDGE_PLUGIN_VERSION, longMessages: true });
      expect(binding.features).toContain(CLAUDE_BRIDGE_LONG_MESSAGES_FEATURE);
      const initial = await live();
      expect(initial.messageTextLimitBytes).toBe(SESSION_MESSAGE_LIMITS.bytes);
      const text = "长报告正文".repeat(40_000);
      const requestId = randomUUID();
      const pendingCommands = commands(2_000);
      const result = http("/send", {
        sessionId,
        bootId,
        expectedRevision: initial.revision,
        requestId,
        text,
      });
      const [command] = await pendingCommands;
      expect(command).toMatchObject({ kind: "send", requestId });
      expect(command?.kind === "send" && command.text === text).toBe(true);
      const turnId = randomUUID();
      await events({ type: "turn-start", turnId, revision: 2 });
      await accept(command!, turnId, 2);
      expect(await result).toMatchObject({ status: 200, body: { accepted: true } });
      expect(await commands()).toEqual([]);
    });

    it("rejects an oversized prompt before dispatch to an older terminal plugin", async () => {
      await connect();
      const initial = await live();
      expect(initial.messageTextLimitBytes).toBe(SESSION_MESSAGE_LIMITS.legacyBytes);
      const result = await http("/send", {
        sessionId,
        bootId,
        expectedRevision: initial.revision,
        requestId: randomUUID(),
        text: "长报告正文".repeat(40_000),
      });
      expect(result.body).toMatchObject({
        error: "invalid_text",
        controlOutcome: "not-dispatched",
      });
      expect(await commands()).toEqual([]);
    });

    it("observes consecutive terminal approvals without a catalog subscription or their contents", async () => {
      await connect();
      const turnId = randomUUID();
      for (const [index, toolUseId] of ["native-tool-a", "native-tool-b"].entries()) {
        await events({
          type: "snapshot",
          snapshot: {
            ...snapshot,
            revision: index + 2,
            currentTurnId: turnId,
            status: "waiting",
            waiting: "permission",
            pendingApprovalDetails: {
              toolUseId,
              turnId,
              toolName: "Bash",
              input: { command: "synthetic notification secret" },
            },
          },
        });
      }
      expect(interactionNotices).toEqual([
        { sessionId, approval: [JSON.stringify([turnId, "native-tool-a"])], question: [] },
        { sessionId, approval: [JSON.stringify([turnId, "native-tool-b"])], question: [] },
      ]);
      expect(JSON.stringify(interactionNotices)).not.toContain("synthetic notification secret");
    });

    it.each(["same turn", "new turn without its native prompt yet"])(
      "projects native completion only to its witnessed turn: %s",
      async (scenario) => {
        await connect({ pluginVersion: "0.5.12" });
        const view = async () => {
          const subscription = await rpc<SessionSubscription>(RUNTIME_METHODS.sessionsSubscribe, {
            sessionId,
          });
          await rpc(RUNTIME_METHODS.sessionsUnsubscribe, {
            subscriptionId: subscription.subscriptionId,
          });
          return subscription.events[0]?.payload;
        };
        const append = async (...rows: Record<string, unknown>[]) => {
          for (const row of rows)
            sourceBytes += JSON.stringify({ sessionId: nativeId, cwd: workspace, ...row }) + "\n";
          writeFileSync(source, sourceBytes);
          // Finish indexing this file version before opening a fresh snapshot.
          // This test checks turn evidence, independently of indexing races.
          await rpc(RUNTIME_METHODS.refreshWorkspaceSessions, {
            workspaceId: "workspace",
            force: true,
          });
        };
        const turnId = randomUUID();
        const promptId = randomUUID();
        const answerId = randomUUID();
        await append({
          type: "user",
          uuid: promptId,
          timestamp: "2026-10-16T00:01:00Z",
          message: { role: "user", content: "Finish probe" },
        });
        await events({ type: "turn-start", turnId, revision: 2 });
        expect(await view()).toMatchObject({
          live: { status: "running", turnId, stopEnabled: true },
        });
        const currentTurnId = scenario === "same turn" ? turnId : randomUUID();
        if (currentTurnId !== turnId) {
          await events({ type: "turn-start", turnId: currentTurnId, revision: 3 });
          expect(await view()).toMatchObject({
            live: { status: "running", turnId: currentTurnId },
          });
        }
        await append({
          type: "assistant",
          uuid: answerId,
          parentUuid: promptId,
          timestamp: "2026-10-16T00:01:01Z",
          message: { role: "assistant", content: "Native final reply", stop_reason: "end_turn" },
        });
        expect(await view()).toMatchObject({ live: { status: "running", turnId: currentTurnId } });
        await append({
          type: "system",
          subtype: "turn_duration",
          uuid: randomUUID(),
          parentUuid: answerId,
          timestamp: "2026-10-16T00:01:01Z",
          durationMs: 1_000,
        });
        const awaitingCompletion =
          currentTurnId === turnId
            ? {
                status: "idle",
                turnId: null,
                sendEnabled: false,
                steerEnabled: false,
                stopEnabled: false,
              }
            : { status: "running", turnId: currentTurnId, sendEnabled: false, stopEnabled: true };
        expect(await view()).toMatchObject({
          live: awaitingCompletion,
          items: expect.arrayContaining([
            expect.objectContaining({ id: answerId, content: "Native final reply" }),
          ]),
        });
        // The composer refreshes through /live when focused, separate from the stream.
        expect(await live()).toMatchObject(awaitingCompletion);
        // Control admission still sees the native lease.
        expect(
          await rpc(RUNTIME_METHODS.claudeManaged, {
            operation: "live",
            sessionId,
            experimentalEnabled: true,
          }),
        ).toMatchObject({
          status: "running",
          turnId: currentTurnId,
          sendEnabled: false,
          stopEnabled: true,
        });
        await events({
          type: "turn-complete",
          turnId,
          text: "Native final reply",
          aborted: false,
          revision: 4,
        });
        if (currentTurnId !== turnId) {
          expect(await live()).toMatchObject({ status: "running", turnId: currentTurnId });
          return;
        }
        const usage = { tokens: 20, window: 100, percent: 20, observedAt: 1 };
        const ready = { ...snapshot, revision: 4, usage };
        await events({ type: "snapshot", snapshot: ready });
        const readyLive = await live();
        expect(readyLive).toMatchObject({ status: "idle", sendEnabled: true });
        await events({
          type: "snapshot",
          snapshot: { ...ready, usage: { ...usage, observedAt: 2 } },
        });
        expect(await live()).toMatchObject({
          status: "idle",
          sendEnabled: true,
          revision: readyLive.revision,
          usage: { updatedAt: new Date(2).toISOString() },
        });
        await events({
          type: "snapshot",
          snapshot: { ...ready, capabilities: { ...ready.capabilities, send: false } },
        });
        expect(await live()).toMatchObject({
          status: "idle",
          sendEnabled: false,
          revision: readyLive.revision + 1,
        });
      },
    );

    it("keeps an unselected catalog row on the raw lease while detail settles from native history", async () => {
      await connect({ pluginVersion: "0.5.12" });
      const directory = await rpc<SessionSubscription>(RUNTIME_METHODS.sessionsSubscribe, {
        sessionId: "",
      });
      let rows = (directory.events[0]?.payload.live as { sessions: ConversationSessionSummary[] })
        .sessions;
      const row = () => rows.find((candidate) => candidate.id === sessionId);
      expect(row()?.continuation?.status).toBe("idle");
      const directoryUpdate = vi.spyOn(SessionCatalogStream.prototype, "update");
      const waiters = new Set<(event: SessionStreamEvent) => void>();
      const next = (accept: (event: SessionStreamEvent) => boolean) =>
        new Promise<SessionStreamEvent>((resolve) => {
          const inspect = (event: SessionStreamEvent) => {
            if (!accept(event)) return;
            waiters.delete(inspect);
            resolve(event);
          };
          waiters.add(inspect);
        });
      const catalogFrame = (event: SessionStreamEvent) =>
        event.subscriptionId === directory.subscriptionId && event.type === "invalidate";
      const catalogStatuses: Array<string | undefined> = [];
      onSessionEvent = (event) => {
        if (catalogFrame(event)) {
          const patch = conversationCatalogPatch(event.payload);
          if (patch) {
            rows = applyConversationCatalogPatch(rows, patch, (replacement) => replacement);
            catalogStatuses.push(row()?.continuation?.status);
          }
        }
        for (const waiter of waiters) waiter(event);
      };

      const append = (...records: Record<string, unknown>[]) => {
        for (const record of records)
          sourceBytes += JSON.stringify({ sessionId: nativeId, cwd: workspace, ...record }) + "\n";
        writeFileSync(source, sourceBytes);
      };
      const turnId = randomUUID();
      const promptId = randomUUID();
      const replyId = randomUUID();
      append({
        type: "user",
        uuid: promptId,
        timestamp: "2026-10-16T00:01:00Z",
        message: { role: "user", content: "Finish probe" },
      });
      const running = next(
        (event) => catalogFrame(event) && row()?.continuation?.status === "running",
      );
      await events({ type: "turn-start", turnId, revision: 2 });
      await running;
      const detail = await rpc<SessionSubscription>(RUNTIME_METHODS.sessionsSubscribe, {
        sessionId,
      });
      expect(detail.events[0]?.payload).toMatchObject({ live: { status: "running", turnId } });
      const detailFrame = (event: SessionStreamEvent) =>
        event.subscriptionId === detail.subscriptionId;
      const settled = next(
        (event) =>
          detailFrame(event) &&
          event.type === "snapshot" &&
          (event.payload.live as LiveState).status === "idle" &&
          Array.isArray(event.payload.items) &&
          event.payload.items.some((item) => item.id === replyId),
      );
      append(
        {
          type: "assistant",
          uuid: replyId,
          parentUuid: promptId,
          timestamp: "2026-10-16T00:01:01Z",
          message: { role: "assistant", content: "Native final reply", stop_reason: "end_turn" },
        },
        {
          type: "system",
          subtype: "turn_duration",
          uuid: randomUUID(),
          parentUuid: replyId,
          timestamp: "2026-10-16T00:01:01Z",
          durationMs: 1_000,
        },
      );
      await settled;

      const lateText = next((event) => detailFrame(event) && event.type === "state");
      await events({ type: "text", turnId, text: "Late stream text", revision: 3 });
      expect((await lateText).payload).toMatchObject({ status: "idle", sendEnabled: false });
      expect(directoryUpdate).toHaveBeenLastCalledWith(
        expect.anything(),
        sessionId,
        expect.objectContaining({ status: "running", turnId }),
        expect.objectContaining({
          boot: expect.any(String),
          registry: expect.any(Number),
          attribution: expect.any(Number),
        }),
      );

      const updated = next((event) => catalogFrame(event) && row()?.title === "Reconciled title");
      append({ type: "custom-title", customTitle: "Reconciled title" });
      await updated;
      expect(row()?.continuation?.status).toBe("running");
      expect(await live()).toMatchObject({ status: "idle", sendEnabled: false });

      const catalogRefresh = vi.spyOn(SessionCatalogStream.prototype, "invalidate");
      const completed = next(catalogFrame);
      const directoryInvalidated = next(
        (event) => catalogFrame(event) && !conversationCatalogPatch(event.payload),
      );
      let refreshesAtCompletion = 0;
      const invalidated = next((event) => {
        if (!detailFrame(event) || event.type !== "invalidate") return false;
        refreshesAtCompletion = catalogRefresh.mock.calls.length;
        return true;
      });
      await events({
        type: "turn-complete",
        turnId,
        text: "Native final reply",
        aborted: false,
        revision: 4,
      });
      expect((await invalidated).payload.domains).toEqual(["history", "catalog", "receipts"]);
      expect((await completed).payload).toEqual({
        domains: ["catalog"],
        catalogPatch: {
          updates: [
            {
              sessionId,
              workspaceId: "workspace",
              auxiliary: false,
              activityVersion: expect.any(Number),
              externalTurn: null,
              continuation: {
                status: "idle",
                executionLocation: "terminal",
                ownershipReason: null,
              },
            },
          ],
        },
      });
      // Reader-scoped receipts still need the full catalog. The detail invalidation
      // must not separately queue another global refresh. Later read-state polling
      // may independently invalidate the catalog during the settle window.
      expect(refreshesAtCompletion).toBe(1);
      expect((await directoryInvalidated).payload).toEqual({ domains: ["catalog"] });
      const refreshed = await rpc<{ sessions: ConversationSessionSummary[] }>(
        RUNTIME_METHODS.sessionRequest,
        { host: { request: { operation: "catalog" } } },
      );
      rows = refreshed.sessions;
      catalogStatuses.push(row()?.continuation?.status);
      expect(row()?.continuation?.status).toBe("idle");
      expect(await live()).toMatchObject({ status: "idle" });
      expect(
        catalogStatuses.filter((status, index) => status !== catalogStatuses[index - 1]),
      ).toEqual(["running", "idle"]);
    }, 20_000);

    async function prepareTerminalHandover() {
      sourceBytes +=
        JSON.stringify({ type: "permission-mode", sessionId: nativeId, permissionMode: "plan" }) +
        "\n";
      writeFileSync(source, sourceBytes);
      const foreground = vi
        .spyOn(ClaudeSessionOwnerProbe.prototype, "foregroundProcess")
        .mockResolvedValue({ pid: process.pid, start: "2026-10-19 00:00:00" });
      await connect({ handover: true });
      const capabilities = await http<{ features: Record<string, { available: boolean }> }>(
        `/managed/capabilities?sessionId=${sessionId}&agent=claude-code`,
      );
      expect(capabilities.body.features).toMatchObject({
        "handover-terminal": { available: true },
      });
      return {
        foreground,
        body: {
          agent: "claude-code",
          operation: "handover-terminal",
          sessionId,
          bootId,
          expectedRevision: (await live()).revision,
          requestId: randomUUID(),
          handoffConfirmed: true,
        },
      };
    }

    async function replyToTerminalExit(
      body: Record<string, unknown>,
      status: "rejected" | "exit-initiated",
    ) {
      const polled = commands(2_000);
      const request = http("/managed/action", body);
      const offered = await polled;
      expect(offered).toEqual([expect.objectContaining({ kind: "handover-exit" })]);
      const result = await plugin(CLAUDE_BRIDGE_PATHS.results, {
        ...lease(),
        commandId: offered[0]!.commandId,
        status,
        revision: snapshot.revision,
      });
      expect(result).toMatchObject({ status: 200, body: { ok: true } });
      return request;
    }

    it("returns the foreground reason when native confirmation is lost before exit", async () => {
      const { body, foreground } = await prepareTerminalHandover();
      // The earlier public capability and live checks saw the process. Only the
      // native check inside the explicitly admitted handover loses that evidence.
      beforeExplicitHandover = () => foreground.mockResolvedValue(undefined);

      expect(await http("/managed/action", body)).toMatchObject({
        status: 409,
        body: {
          error: REMOTE_ERROR_CODES.claudeTerminalForegroundUnconfirmed,
          controlOutcome: "not-dispatched",
        },
      });
      expect(await commands()).toEqual([]);
      expect((await http(`/requests/${body.requestId}`)).body).toMatchObject({ found: false });
    });

    it("returns the exit refusal after the terminal bridge explicitly rejects it", async () => {
      const { body } = await prepareTerminalHandover();
      const result = await replyToTerminalExit(body, "rejected");
      expect(result).toMatchObject({
        status: 409,
        body: {
          error: REMOTE_ERROR_CODES.claudeTerminalExitRefused,
          controlOutcome: "not-dispatched",
        },
      });
      expect((await http(`/requests/${body.requestId}`)).body).toMatchObject({
        found: true,
        status: "not-dispatched",
      });
      expect(await commands()).toEqual([]);
    });

    it("keeps an initiated but unconfirmed terminal exit in receipt reconciliation", async () => {
      const { body } = await prepareTerminalHandover();
      const exitProbe = vi
        .spyOn(ClaudeSessionOwnerProbe.prototype, "foregroundProcessExited")
        .mockResolvedValue(false);
      expect(await replyToTerminalExit(body, "exit-initiated")).toMatchObject({
        status: REMOTE_ERROR_CONTRACT.outcomeUnknown.http.overrides.runtimeResponseUnconfirmed,
        body: { error: REMOTE_ERROR_CODES.outcomeUnknown, controlOutcome: "unknown" },
      });
      expect(exitProbe).toHaveBeenCalled();
      expect((await http(`/requests/${body.requestId}`)).body).toMatchObject({
        found: true,
        status: "unknown",
      });
      expect(await http("/managed/action", body)).toMatchObject({
        status: REMOTE_ERROR_CONTRACT.outcomeUnknown.http.status,
        body: { error: REMOTE_ERROR_CODES.outcomeUnknown, controlOutcome: "unknown" },
      });
      expect(await commands()).toEqual([]);
      expect(received.map(({ kind }) => kind)).toEqual(["handover-exit"]);
    }, 20_000);

    it("retains the original offline binding through history growth and a real backend restart", async () => {
      const manage = (operation: string) =>
        rpc<Record<string, unknown>>("claude.managed", {
          operation,
          sessionId,
          deviceId: "agentkib-local-owner",
        });
      expect(await manage("bridge-status")).toMatchObject({ connected: false, hasBinding: false });
      await connect();
      expect(await manage("bridge-status")).toMatchObject({ connected: true, hasBinding: true });
      sourceBytes +=
        JSON.stringify({
          type: "assistant",
          uuid: randomUUID(),
          sessionId: nativeId,
          cwd: workspace,
          timestamp: "2026-10-16T00:01:00Z",
          message: { role: "assistant", content: "Synthetic appended history" },
        }) + "\n";
      writeFileSync(source, sourceBytes);
      await events({ type: "invalidated", reason: "synthetic-terminal-exit", revision: 2 });
      expect(await manage("bridge-status")).toMatchObject({ connected: false, hasBinding: true });
      const environment = backend.environment;
      await backend.close();
      backend = new TypeScriptBackend(environment);
      await rpc("backend.initialize", { dataDir: join(directory, "data") });
      const status = await manage("bridge-status");
      expect(status).toMatchObject({ connected: false, hasBinding: true });
      expect(JSON.stringify(status)).not.toContain(binding.token);
      expect(JSON.stringify(status)).not.toContain(binding.bindingId);
      expect(JSON.stringify(status)).not.toContain(binding.credentialPath);
      await expect.poll(() => existsSync(ticket.socketPath)).toBe(true);
      const identity = {
        protocol: snapshot.protocol,
        nativeId,
        cwd: workspace,
        cliVersion: snapshot.cliVersion,
        pluginVersion: snapshot.pluginVersion,
        nativeCapabilities: snapshot.nativeCapabilities,
        instanceId,
        bindingId: binding.bindingId,
      };
      const reconnected = await plugin<ClaudeBridgeConnection>(
        CLAUDE_BRIDGE_PATHS.reconnect,
        identity,
      );
      expect(reconnected.status).toBe(200);
      binding = reconnected.body;
      seq = 0;
      expect(await manage("bridge-status")).toMatchObject({ connected: false, hasBinding: true });
      await events({ type: "snapshot", snapshot });
      expect(await manage("bridge-status")).toMatchObject({ connected: true, hasBinding: true });
      await manage("bridge-disconnect");
      expect(await manage("bridge-status")).toMatchObject({ connected: false, hasBinding: false });
      expect(await plugin(CLAUDE_BRIDGE_PATHS.reconnect, identity)).toMatchObject({
        status: 410,
        body: { error: "bridge-binding-revoked" },
      });
    });

    function appendEndedTerminalHistory(permissionMode: "plan" | "acceptEdits" | null = "plan") {
      sourceBytes += [
        {
          type: "assistant",
          uuid: randomUUID(),
          parentUuid: JSON.parse(sourceBytes).uuid,
          message: {
            role: "assistant",
            model: "loopback-model",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Synthetic original reply" }],
          },
        },
        ...(permissionMode ? [{ type: "permission-mode", permissionMode }] : []),
      ]
        .map(
          (row) =>
            JSON.stringify({
              ...row,
              sessionId: nativeId,
              cwd: workspace,
              timestamp: "2026-10-16T00:01:00Z",
            }) + "\n",
        )
        .join("");
      writeFileSync(source, sourceBytes);
    }

    async function disconnectTerminalForAdoption(permissionMode?: "plan" | "acceptEdits" | null) {
      appendEndedTerminalHistory(permissionMode);
      await events({ type: "invalidated", reason: "native-session-ended", revision: 2 });
    }

    function installFixtureClaude(cli: ReturnType<typeof createFakeClaude>) {
      const executable = join(directory, "bin", "claude");
      const [shebang, ...script] = readFileSync(cli.executable, "utf8").split("\n");
      const { FAKE_PLAN, FAKE_LOG } = cli.environment;
      writeFileSync(
        executable,
        [
          shebang,
          "if (process.argv[2] === '--version') { console.log('2.1.301 (Claude Code)'); process.exit(0); }",
          "if (process.argv[2] === 'agents') { console.log('[]'); process.exit(0); }",
          `Object.assign(process.env, ${JSON.stringify({ FAKE_PLAN, FAKE_LOG })});`,
          ...script,
        ].join("\n"),
      );
    }

    function installScriptedCli(prefix: string) {
      const cli = createFakeClaude(prefix);
      onTestFinished(() => rmSync(cli.root, { recursive: true, force: true }));
      installFixtureClaude(cli);
      return cli;
    }

    async function awaitBridgeEvent<T>(event: Promise<T>, expected: string): Promise<T> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          event,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`Claude fixture did not observe ${expected}`)),
              9_000,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }

    async function readRestorableRevision(beforeObserve?: (available: boolean) => Promise<void>) {
      const subscription = await rpc<SessionSubscription>(RUNTIME_METHODS.sessionsSubscribe, {
        sessionId,
      });
      const updated = Promise.withResolvers<void>();
      onSessionEvent = (event) => {
        if (
          event.subscriptionId === subscription.subscriptionId &&
          event.type === "invalidate" &&
          Array.isArray(event.payload.domains) &&
          event.payload.domains.includes("settings")
        )
          updated.resolve();
      };
      const read = () =>
        http<{ revision: number; writable: { restoreDefaults: { available: boolean } } }>(
          `/managed/settings?sessionId=${sessionId}`,
        );
      try {
        let response = await read();
        expect(response.status).toBe(200);
        const available = response.body.writable.restoreDefaults.available;
        await beforeObserve?.(available);
        if (!available) {
          await awaitBridgeEvent(updated.promise, "settings invalidation for restore availability");
          response = await read();
        }
        expect(response).toMatchObject({
          status: 200,
          body: { writable: { restoreDefaults: { available: true } } },
        });
        return response.body.revision;
      } finally {
        onSessionEvent = undefined;
        await rpc(RUNTIME_METHODS.sessionsUnsubscribe, {
          subscriptionId: subscription.subscriptionId,
        });
      }
    }

    async function handBackOnMaintenanceWithoutPlugin(managedRecord: string) {
      const dataDir = join(directory, "data");
      const environment = backend.environment;
      const finished = Promise.withResolvers<void>();
      await backend.close();
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const foreground = mockResumedTerminal(managedRecord);
      const check = ClaudeSessionOwnerProbe.prototype.check;
      const ownership = vi
        .spyOn(ClaudeSessionOwnerProbe.prototype, "check")
        .mockImplementation(function (this: ClaudeSessionOwnerProbe, id, ...rest) {
          return id === nativeId
            ? Promise.resolve({ kind: "interactive", pid: process.pid, source: "registry" })
            : check.call(this, id, ...rest);
        });
      try {
        backend = new TypeScriptBackend(environment, (method, params) => {
          if (method === SESSION_EVENT_NOTIFICATION) onSessionEvent?.(params as SessionStreamEvent);
        });
        await rpc("backend.initialize", { dataDir });
        const subscription = await rpc<SessionSubscription>(RUNTIME_METHODS.sessionsSubscribe, {
          sessionId,
        });
        onSessionEvent = (event) => {
          if (
            event.subscriptionId === subscription.subscriptionId &&
            event.type === "state" &&
            JSON.parse(readFileSync(managedRecord, "utf8")).terminalReturn === "terminal"
          )
            finished.resolve();
        };
        try {
          expect(
            await rpc("claude.managed", {
              operation: "live",
              sessionId,
              deviceId: "agentkib-local-owner",
              experimentalEnabled: true,
            }),
          ).toMatchObject({ ownershipReason: "claude-owner-busy" });
          // Run the maintenance clock once; the actual committed handback signals completion.
          await vi.advanceTimersByTimeAsync(3_000);
          await finished.promise;
        } finally {
          onSessionEvent = undefined;
          await rpc(RUNTIME_METHODS.sessionsUnsubscribe, {
            subscriptionId: subscription.subscriptionId,
          });
        }
      } finally {
        foreground.mockRestore();
        ownership.mockRestore();
        vi.useRealTimers();
      }
    }

    function appendTerminalLocalCommand(command: string, withTurn: boolean) {
      let parentUuid = sourceBytes
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line))
        .findLast(({ uuid }) => typeof uuid === "string").uuid;
      const append = (row: Record<string, unknown>) => {
        const uuid = randomUUID();
        sourceBytes +=
          JSON.stringify({
            ...row,
            uuid,
            parentUuid,
            sessionId: nativeId,
            cwd: workspace,
            entrypoint: "cli",
            timestamp: new Date().toISOString(),
          }) + "\n";
        parentUuid = uuid;
      };
      const user = (content: string) => ({ type: "user", message: { role: "user", content } });
      const system = (content: string) => ({ type: "system", subtype: "local_command", content });
      if (withTurn) {
        append({ ...user("A typed prompt before the local command"), promptSource: "typed" });
        append({
          type: "assistant",
          message: {
            role: "assistant",
            model: "loopback-model",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "The completed terminal reply" }],
          },
        });
        append({ type: "system", subtype: "turn_duration", durationMs: 12 });
      }
      append({
        ...user("<local-command-caveat>CLI-only command</local-command-caveat>"),
        isMeta: true,
      });
      append(
        command === "/rename"
          ? system(`${command} Synthetic title`)
          : user(`<command-name>${command}</command-name>`),
      );
      const output = "<local-command-stdout>Synthetic command output</local-command-stdout>";
      append(command === "/rename" ? system(output) : user(output));
      writeFileSync(source, sourceBytes);
    }

    it.each([
      { scenario: "terminal exits then backend restarts" },
      { scenario: "selected Worker remains open across restart", openBeforeExit: true },
      { scenario: "terminal exits between backend boots", exitWhileStopped: true },
      { scenario: "terminal exits with a trailing /model", command: "/model" },
      { scenario: "terminal exits with a trailing /rename", command: "/rename" },
      { scenario: "terminal exits with a trailing /compact", command: "/compact" },
      {
        scenario: "manual release without terminal return",
        manual: true,
        reason: "claude-terminal-handover-not-resumed",
      },
      {
        scenario: "manual release verified by a terminal reconnect",
        manual: true,
        connectAfterRelease: true,
      },
      { scenario: "maintenance returns ownership without plugin", withoutPlugin: true },
      { scenario: "a second terminal return after adoption", returnAfterWork: true },
      { scenario: "old record with automatic return followed by restart", oldRecord: true },
      {
        scenario: "old record with manual release and a trailing /model",
        oldRecord: true,
        manual: true,
        command: "/model",
        reason: "claude-terminal-handover-resume-unconfirmed",
      },
      { scenario: "a separate running turn resumes from the upgrade journal", upgrade: true },
      {
        scenario: "terminal exits then backend restarts without opening the Worker",
        neverOpen: true,
      },
    ])(
      "uses verified terminal return with $scenario",
      async ({
        manual,
        connectAfterRelease,
        command,
        openBeforeExit,
        exitWhileStopped,
        oldRecord,
        neverOpen,
        withoutPlugin,
        returnAfterWork,
        upgrade,
        reason,
      }) => {
        const cli = installScriptedCli("ak-claude-worker-exited-before-restart-");
        cli.setPlan({ lifecycle: true });
        await connect({ pluginVersion: "0.5.17", handover: true });
        const originalLease = binding.leaseId;
        const data = join(directory, "data");
        const managedRecord = join(data, "claude-managed", `${sessionId}.json`);
        const deviceId = "agentkib-local-owner";
        const manage = <T>(operation: string, fields: Record<string, unknown> = {}) =>
          rpc<T>("claude.managed", { sessionId, operation, deviceId, ...fields });
        const control = async (operation: string) => {
          const before = await live();
          return manage(operation, {
            requestId: randomUUID(),
            runtimeBootId: before.runtimeBootId,
            expectedRevision: before.revision,
            ...(operation === "adopt-terminal" && { experimentalEnabled: true }),
          });
        };
        const createManaged = (options: Record<string, unknown> = {}) =>
          rpc<{ sessionId: string; sourceSessionId: string }>("claude.managed", {
            operation: "create",
            deviceId,
            workspaceId: "workspace",
            requestId: randomUUID(),
            ...options,
          });
        const sendManaged = async (id: string, requestId: string, text: string) => {
          const current = await manage<LiveState>("live", { sessionId: id });
          return manage("send", {
            sessionId: id,
            requestId,
            runtimeBootId: current.runtimeBootId,
            expectedRevision: current.revision,
            experimentalEnabled: true,
            text,
          });
        };
        const { sessionId: lead } = await createManaged();
        expect(
          await manage("lead-assign-workers", { sessionId: lead, workers: [sessionId] }),
        ).toMatchObject({
          lead: { workers: [{ name: "worker-1", sessionId }] },
        });

        const observe = () =>
          rpc<boolean>(RUNTIME_METHODS.sessionRequest, {
            host: { request: { operation: "observe-worker", sessionId } },
          });
        const record = () => JSON.parse(readFileSync(managedRecord, "utf8"));
        const reconnect = async () => {
          instanceId = randomUUID();
          const resumed = await plugin<ClaudeBridgeConnection>(CLAUDE_BRIDGE_PATHS.reconnect, {
            protocol: snapshot.protocol,
            nativeId,
            cwd: workspace,
            cliVersion: snapshot.cliVersion,
            pluginVersion: snapshot.pluginVersion,
            nativeCapabilities: snapshot.nativeCapabilities,
            clientFeatures: [CLAUDE_BRIDGE_LEASE_REFUSALS_FEATURE],
            instanceId,
            bindingId: binding.bindingId,
          });
          expect(resumed.status, JSON.stringify(resumed.body)).toBe(200);
          expect(resumed.body.leaseId).not.toBe(binding.leaseId);
          binding = resumed.body;
          seq = 0;
          await events({ type: "snapshot", snapshot: { ...snapshot, instanceId } });
        };
        await disconnectTerminalForAdoption();
        expect(await control("adopt-terminal")).toMatchObject({ accepted: true });
        if (manual) {
          expect(await control("release")).toMatchObject({ accepted: true, completed: true });
          expect(record()).toMatchObject({ released: true, terminalReturn: "manual" });
          if (connectAfterRelease) {
            expect(await observe()).toBe(false);
            expect(await manage("live", { experimentalEnabled: true })).toMatchObject({
              terminalHandover: { automaticReason: "claude-terminal-handover-not-resumed" },
            });
          }
        }

        if (withoutPlugin) {
          await handBackOnMaintenanceWithoutPlugin(managedRecord);
          expect(record()).toMatchObject({ released: true, terminalReturn: "terminal" });
        }
        const terminalReturned = !withoutPlugin && (!manual || connectAfterRelease === true);
        const terminal = terminalReturned ? mockResumedTerminal(managedRecord) : undefined;
        if (terminal) {
          try {
            await reconnect();
            expect(record()).toMatchObject({ released: true, terminalReturn: "terminal" });
            if (command) appendTerminalLocalCommand(command, true);
            if (openBeforeExit) expect(await observe()).toBe(false);
          } finally {
            if (!exitWhileStopped) terminal.mockRestore();
          }
          if (!exitWhileStopped)
            await events({ type: "invalidated", reason: "native-session-ended", revision: 2 });
          if (connectAfterRelease)
            expect(await manage("live", { experimentalEnabled: true })).not.toHaveProperty(
              "terminalHandover.automaticReason",
            );
        } else if (command) {
          // The v0.37.2 manual record has a command tail but no terminal return.
          appendTerminalLocalCommand(command, false);
        }
        expect(await manage("bridge-status")).toMatchObject({
          connected: exitWhileStopped === true,
          hasBinding: true,
        });
        expect(record()).toMatchObject({
          released: true,
          terminalHandoverLeaseId: originalLease,
        });
        const { runtimeBootId: previousBoot } = await live();
        let interrupted: { sessionId: string; turnId: string } | undefined;
        let upgradeDecision: Awaited<ReturnType<TypeScriptBackend["prepareUpgradeQuitWork"]>>;
        const oldText = "One managed turn interrupted for the upgrade";
        const quitJournal = join(data, "quit-work.json");
        if (upgrade) {
          // Populate the ordinary upgrade journal with an independently managed active turn.
          cli.setPlan({ lifecycle: true, noResult: true });
          const owned = await createManaged({ model: "fixture-model", permissionMode: "plan" });
          interrupted = { sessionId: owned.sessionId, turnId: randomUUID() };
          expect(await sendManaged(owned.sessionId, interrupted.turnId, oldText)).toMatchObject({
            accepted: true,
          });
          const file = join(dirname(source), `${owned.sourceSessionId}.jsonl`);
          writeFileSync(
            file,
            JSON.stringify({
              type: "user",
              uuid: interrupted.turnId,
              sessionId: owned.sourceSessionId,
              cwd: workspace,
              entrypoint: "sdk-cli",
              timestamp: new Date().toISOString(),
              message: { role: "user", content: oldText },
            }) + "\n",
          );
          expect(await manage("live", { sessionId: owned.sessionId })).toMatchObject({
            status: "running",
            turnId: interrupted.turnId,
          });
          upgradeDecision = await backend.prepareUpgradeQuitWork();
          expect(upgradeDecision).toMatchObject({ resume: true });
        }
        const environment = backend.environment;
        if (!withoutPlugin) {
          try {
            await backend.closeAsync(upgradeDecision, upgrade === true);
          } finally {
            if (exitWhileStopped) terminal?.mockRestore();
          }
        }
        if (interrupted) {
          expect(JSON.parse(readFileSync(quitJournal, "utf8"))).toMatchObject({
            entries: [{ ...interrupted, phase: "pending", upgrade: true }],
          });
          cli.setPlan({ lifecycle: true });
        }
        if (oldRecord) {
          // Synthesize the v0.37.2 managed record. The real DB retains its handover receipts.
          const previous = record();
          delete previous.terminalReturn;
          writeFileSync(managedRecord, JSON.stringify(previous));
        }
        if (!withoutPlugin) {
          backend = new TypeScriptBackend(environment, (method, params) => {
            if (method === SESSION_EVENT_NOTIFICATION)
              onSessionEvent?.(params as SessionStreamEvent);
          });
          await rpc("backend.initialize", { dataDir: data });
        }
        const worker = await live();
        if (!withoutPlugin) expect(worker.runtimeBootId).not.toBe(previousBoot);
        expect(JSON.parse(readFileSync(managedRecord, "utf8"))).toMatchObject({ released: true });

        // A read-only request leaves ownership unchanged. Opening the verified Worker
        // grants permission to attempt adoption and the next dispatch observes its result.
        const resumeStarted = Promise.withResolvers<void>();
        const allowResume = Promise.withResolvers<void>();
        try {
          if (interrupted) {
            const resume = ClaudeManagedReadOwner.prototype.resumeAfterQuit;
            const hold = vi
              .spyOn(ClaudeManagedReadOwner.prototype, "resumeAfterQuit")
              .mockImplementation(async function (this: ClaudeManagedReadOwner, ...args) {
                resumeStarted.resolve();
                await allowResume.promise;
                return resume.apply(this, args);
              });
            onTestFinished(() => {
              allowResume.resolve();
              hold.mockRestore();
            });
            backend.activateQuitWork();
            await Promise.race([
              resumeStarted.promise,
              rpc(RUNTIME_METHODS.quitWorkList).then(() => {
                throw new Error("the upgrade journal did not start its continuation");
              }),
            ]);
          }
          // A still-open window reports again after the new backend is ready.
          const opened = !neverOpen && (await observe());
          if (reason && !neverOpen)
            expect(await manage("live", { experimentalEnabled: true })).toMatchObject({
              terminalHandover: { automaticReason: reason },
            });

          const leadText = "Start the synthetic lead's scoped Worker tools";
          expect(await sendManaged(lead, randomUUID(), leadText)).toMatchObject({ accepted: true });
          const leadArgs = cli.frames().find(({ args }) => args?.includes("--mcp-config"))!.args;
          const config = JSON.parse(
            readFileSync(leadArgs[leadArgs.indexOf("--mcp-config") + 1], "utf8"),
          );
          const requireBackend = createRequire(
            new URL("../../../packages/backend/package.json", import.meta.url),
          );
          const { Client } = requireBackend("@modelcontextprotocol/sdk/client/index.js");
          const { StreamableHTTPClientTransport } = requireBackend(
            "@modelcontextprotocol/sdk/client/streamableHttp.js",
          );
          const client = new Client({ name: "synthetic-lead", version: "1.0.0" });
          try {
            await client.connect(
              new StreamableHTTPClientTransport(new URL(config.mcpServers.agentkib_workers.url)),
            );
            const call = async (name: string, args: Record<string, unknown> = {}) => {
              const result = await client.callTool({ name, arguments: args });
              return JSON.parse(result.content[0].text);
            };
            const text = "Exactly one managed delegation after restarting";
            const finished = Promise.withResolvers<SessionStreamEvent>();
            const subscription = reason
              ? undefined
              : await rpc<SessionSubscription>(RUNTIME_METHODS.sessionsSubscribe, { sessionId });
            if (subscription)
              onSessionEvent = (event) => {
                if (
                  event.subscriptionId === subscription.subscriptionId &&
                  event.type === "state" &&
                  event.payload.lastOutcome === "succeeded"
                )
                  finished.resolve(event);
              };
            const sent = await call("worker_send", { worker: "worker-1", text });
            const nativeInputs = () =>
              cli
                .frames()
                .filter((frame) => frame.type === "user" && frame.message.content === text);
            const record = JSON.parse(readFileSync(managedRecord, "utf8"));
            if (reason) {
              expect(opened).toBe(false);
              expect(sent).toMatchObject({
                accepted: false,
                reason,
                controlOutcome: "not-dispatched",
              });
              expect(await call("worker_list")).toMatchObject({
                workers: [{ worker: "worker-1", status: "unavailable", reason }],
              });
              expect(nativeInputs()).toEqual([]);
              expect(record).toMatchObject({ released: true });
              if (manual) {
                const stored = new ClaudeHostStateStore(data, worker.runtimeBootId);
                expect(stored.peek(sessionId)).toMatchObject({ paused: true, reason: "released" });
              }
            } else {
              expect(sent, JSON.stringify(sent)).toMatchObject({
                accepted: true,
                operation: "send",
              });
              expect(opened).toBe(!neverOpen);
              const completion = await finished.promise;
              const frames = nativeInputs();
              expect(frames).toHaveLength(1);
              expect(completion.payload.turnId).toBe(frames[0].uuid);
              expect(record).toMatchObject({ adopted: true, released: false });
              expect(record).not.toHaveProperty("terminalReturn");
              expect(await live()).toMatchObject({ executionMode: "claude-managed" });
              onSessionEvent = undefined;
              await rpc(RUNTIME_METHODS.sessionsUnsubscribe, {
                subscriptionId: subscription!.subscriptionId,
              });
              if (returnAfterWork) {
                const foreground = mockResumedTerminal(managedRecord);
                try {
                  await reconnect();
                } finally {
                  foreground.mockRestore();
                }
                const terminalText = "One Worker task after returning to the terminal";
                const delivery = call("worker_send", { worker: "worker-1", text: terminalText });
                const offered = commands(2_000);
                try {
                  const pending = await Promise.race([
                    offered,
                    delivery.then((result) => {
                      expect(result).toMatchObject({ accepted: true });
                      return offered;
                    }),
                  ]);
                  expect(pending).toEqual([
                    expect.objectContaining({ kind: "send", text: terminalText }),
                  ]);
                  const turnId = randomUUID();
                  await events({ type: "turn-start", turnId, revision: 2 });
                  await accept(pending[0]!, turnId, 2);
                  expect(await delivery).toMatchObject({ accepted: true, operation: "send" });
                } finally {
                  await delivery.catch(() => undefined);
                }
                expect(await commands()).toEqual([]);
                expect(
                  cli
                    .frames()
                    .filter(
                      ({ type, message }) => type === "user" && message.content === terminalText,
                    ),
                ).toHaveLength(0);
              }
            }
          } finally {
            await client.close();
          }
        } finally {
          allowResume.resolve();
        }
        if (interrupted) {
          expect(await rpc(RUNTIME_METHODS.quitWorkList)).toEqual([]);
          expect(JSON.parse(readFileSync(quitJournal, "utf8"))).toMatchObject({
            entries: [{ ...interrupted, phase: "continued", upgrade: true }],
          });
          const frames = cli.frames().filter((frame) => frame.type === "user");
          expect(frames.filter((frame) => frame.message.content === oldText)).toHaveLength(1);
          expect(
            frames.filter(
              (frame) =>
                typeof frame.message.content === "string" &&
                frame.message.content.includes("interrupted by an AgentKib upgrade"),
            ),
          ).toHaveLength(1);
        }
      },
      20_000,
    );

    it.each([
      { sourceKind: "bound terminal", recordedMode: "plan", launchMode: "plan" },
      { sourceKind: "bound terminal", recordedMode: "plan", launchMode: "plan", longTail: true },
      { sourceKind: "bound terminal", recordedMode: null, launchMode: "default" },
      { sourceKind: "unbound terminal", recordedMode: "acceptEdits", launchMode: "acceptEdits" },
      { sourceKind: "unbound terminal", recordedMode: null, launchMode: "default" },
      {
        sourceKind: "unbound terminal",
        recordedMode: "acceptEdits",
        launchMode: "acceptEdits",
        staged: "model",
      },
      {
        sourceKind: "unbound terminal",
        recordedMode: "acceptEdits",
        launchMode: "plan",
        staged: "plan",
      },
      { sourceKind: "unbound terminal", recordedMode: "plan", launchMode: "plan", staged: "auto" },
      {
        sourceKind: "unbound terminal",
        recordedMode: "acceptEdits",
        launchMode: "default",
        staged: "future-mode",
      },
      { sourceKind: "fresh managed", recordedMode: null, launchMode: null },
      { sourceKind: "idle managed", recordedMode: null, launchMode: null },
    ] as const)(
      "assigns and sends the first Worker task without opening $sourceKind (permission: $recordedMode, long tail: $longTail, staged: $staged)",
      async ({ sourceKind, recordedMode, launchMode, ...options }) => {
        const cli = installScriptedCli("ak-claude-idle-worker-assignment-");
        cli.setPlan({ lifecycle: true });
        if (sourceKind === "bound terminal") {
          await connect({ pluginVersion: "0.5.17", handover: true });
          await disconnectTerminalForAdoption(recordedMode);
        } else if (sourceKind === "unbound terminal") {
          appendEndedTerminalHistory(recordedMode);
        }
        if ("longTail" in options) {
          const metadata = JSON.stringify({
            type: "api-request-blob",
            sessionId: nativeId,
            padding: "x".repeat(63 * 1024),
          });
          sourceBytes += (metadata + "\n").repeat(80);
          writeFileSync(source, sourceBytes);
        }
        const manage = <T>(operation: string, fields: Record<string, unknown>) =>
          rpc<T>("claude.managed", { operation, deviceId: "agentkib-local-owner", ...fields });
        const create = () =>
          manage<{ sessionId: string; sourceSessionId: string }>("create", {
            workspaceId: "workspace",
            requestId: randomUUID(),
          });
        const worker = sourceKind.endsWith("managed")
          ? await create()
          : { sessionId, sourceSessionId: nativeId };
        const observeTurn = async () => {
          const stream = await rpc<SessionSubscription>(RUNTIME_METHODS.sessionsSubscribe, {
            sessionId: worker.sessionId,
          });
          const finished = Promise.withResolvers<SessionStreamEvent>();
          onSessionEvent = (event) => {
            if (
              event.subscriptionId === stream.subscriptionId &&
              event.type === "state" &&
              event.payload.lastOutcome === "succeeded"
            )
              finished.resolve(event);
          };
          return {
            finished: () => awaitBridgeEvent(finished.promise, "the Worker turn completing"),
            close: () => {
              onSessionEvent = undefined;
              return rpc(RUNTIME_METHODS.sessionsUnsubscribe, {
                subscriptionId: stream.subscriptionId,
              });
            },
          };
        };
        const sendMessage = async (sessionId: string, text: string) => {
          const live = await manage<LiveState>("live", { sessionId });
          return manage("send", {
            sessionId,
            requestId: randomUUID(),
            runtimeBootId: live.runtimeBootId,
            expectedRevision: live.revision,
            experimentalEnabled: true,
            text,
          });
        };
        if (sourceKind === "idle managed") {
          const first = await observeTurn();
          try {
            expect(
              await sendMessage(worker.sessionId, "Complete one turn before assignment"),
            ).toMatchObject({ accepted: true });
            await first.finished();
          } finally {
            await first.close();
          }
        }
        const { sessionId: lead } = await create();
        const record = join(directory, "data", "claude-managed", `${worker.sessionId}.json`);
        const readRecord = () =>
          existsSync(record)
            ? { bytes: readFileSync(record, "utf8"), modified: statSync(record).mtimeMs }
            : null;
        const before = readRecord();
        const terminalModified = statSync(source).mtimeMs;
        const nativeInputs = () =>
          cli
            .frames()
            .filter(
              ({ type, session_id }) => type === "user" && session_id === worker.sourceSessionId,
            );
        const beforeInputs = nativeInputs();
        expect(
          await manage("lead-assignment-options", {
            sessionId: lead,
            candidateIds: [worker.sessionId],
          }),
        ).toMatchObject({
          capable: true,
          candidates: [
            {
              sessionId: worker.sessionId,
              reason: null,
              eligibility: { availability: { available: true } },
            },
          ],
        });
        expect(
          await manage("lead-assign-workers", { sessionId: lead, workers: [worker.sessionId] }),
        ).toMatchObject({
          lead: { workers: [{ name: "worker-1", sessionId: worker.sessionId }] },
        });
        expect(readRecord()).toEqual(before);
        expect(statSync(source).mtimeMs).toBe(terminalModified);
        expect(nativeInputs()).toEqual(beforeInputs);

        expect(await sendMessage(lead, "Start the scoped Worker tools")).toMatchObject({
          accepted: true,
        });
        const leadArgs = cli.frames().findLast(({ args }) => Array.isArray(args))!.args as string[];
        const config = JSON.parse(
          readFileSync(leadArgs[leadArgs.indexOf("--mcp-config") + 1]!, "utf8"),
        );
        const requireBackend = createRequire(
          new URL("../../../packages/backend/package.json", import.meta.url),
        );
        const { Client } = requireBackend("@modelcontextprotocol/sdk/client/index.js");
        const { StreamableHTTPClientTransport } = requireBackend(
          "@modelcontextprotocol/sdk/client/streamableHttp.js",
        );
        const client = new Client({ name: "synthetic-lead", version: "1.0.0" });
        const turn = await observeTurn();
        try {
          await client.connect(
            new StreamableHTTPClientTransport(new URL(config.mcpServers.agentkib_workers.url)),
          );
          const staged = "staged" in options ? options.staged : undefined;
          const host = new ClaudeHostStateStore(join(directory, "data"), bootId);
          if (staged === "model") {
            const updated = await client.callTool({
              name: "worker_settings",
              arguments: { worker: "worker-1", modelId: "fixture-model", reasoningEffort: "high" },
            });
            expect(JSON.parse(updated.content[0].text)).toMatchObject({ accepted: true });
          } else if (staged === "plan") {
            const current = await manage<LiveState>("live", { sessionId: worker.sessionId });
            expect(
              await manage("settings", {
                sessionId: worker.sessionId,
                requestId: randomUUID(),
                runtimeBootId: current.runtimeBootId,
                expectedRevision: current.revision,
                experimentalEnabled: true,
                permissionMode: "plan",
              }),
            ).toMatchObject({ accepted: true });
          } else if (staged === "auto" || staged === "future-mode") {
            host.update(worker.sessionId, (state) => {
              Object.assign(state.settings, { permissionMode: staged });
            });
          }
          if (!staged && sourceKind === "unbound terminal" && recordedMode === "acceptEdits") {
            const readingList = new AsyncLocalStorage<boolean>();
            const call = OrchestrationService.prototype.call;
            const endpoint = vi
              .spyOn(OrchestrationService.prototype, "call")
              .mockImplementation(function (this: OrchestrationService, ...args) {
                return readingList.run(args[1] === "worker_list", () => call.apply(this, args));
              });
            const original = ClaudeSessions.prototype.targetedSource;
            const locate = vi.fn();
            const targeted = vi
              .spyOn(ClaudeSessions.prototype, "targetedSource")
              .mockImplementation(function (this: ClaudeSessions, match, workspace) {
                if (
                  readingList.getStore() &&
                  (typeof match === "string" ? match === nativeId : match(nativeId))
                )
                  locate();
                return original.call(this, match, workspace);
              });
            try {
              for (let request = 1; request <= 2; request++) {
                const listed = await client.callTool({ name: "worker_list", arguments: {} });
                expect(JSON.parse(listed.content[0].text)).toMatchObject({
                  workers: [{ worker: "worker-1", status: "idle" }],
                });
                expect(locate).toHaveBeenCalledTimes(request);
              }
            } finally {
              targeted.mockRestore();
              endpoint.mockRestore();
            }
          }
          const send = async () => {
            const result = await client.callTool({
              name: "worker_send",
              arguments: { worker: "worker-1", text: "One task on the assigned Claude session" },
            });
            return JSON.parse(result.content[0].text);
          };
          if (sourceKind === "unbound terminal" && recordedMode === "acceptEdits") {
            const check = ClaudeSessionOwnerProbe.prototype.check;
            const terminal = vi
              .spyOn(ClaudeSessionOwnerProbe.prototype, "check")
              .mockImplementation(function (this: ClaudeSessionOwnerProbe, id, ...args) {
                return id === nativeId
                  ? Promise.resolve({ kind: "interactive", pid: 201, source: "ps" })
                  : check.call(this, id, ...args);
              });
            try {
              expect(await send()).toMatchObject({
                accepted: false,
                reason: "claude-owner-busy",
                controlOutcome: "not-dispatched",
              });
              expect(existsSync(record)).toBe(false);
              expect(nativeInputs()).toEqual([]);
            } finally {
              terminal.mockRestore();
            }
          }
          const sent = await send();
          expect(sent).toMatchObject({ accepted: true, operation: "send" });
          expect(await turn.finished()).toMatchObject({ payload: { turnId: sent.requestId } });
          expect(nativeInputs()).toEqual([
            ...beforeInputs,
            expect.objectContaining({ uuid: sent.requestId }),
          ]);
          expect(JSON.parse(readFileSync(record, "utf8"))).toMatchObject({ released: false });
          if (launchMode) {
            const args = cli
              .frames()
              .find((frame) => frame.args?.includes(`--resume=${worker.sourceSessionId}`))?.args;
            expect(args).toEqual(expect.arrayContaining(["--permission-mode", launchMode]));
            const settings = host.read(worker.sessionId).settings;
            if (staged === "model") {
              expect(args).toEqual(
                expect.arrayContaining(["--model", "fixture-model", "--effort", "high"]),
              );
              expect(settings).toEqual({
                model: "fixture-model",
                effort: "high",
                permissionMode: launchMode,
              });
            } else {
              expect(args).not.toContain("--model");
              expect(args).not.toContain("--effort");
              expect(settings).toEqual({ permissionMode: launchMode });
            }
          }
        } finally {
          await client.close();
          await turn.close();
        }
      },
    );

    it.each([
      "opened after terminal exit",
      "still open after a backend restart",
      "opened after terminal exit and later resumed in the terminal",
      "opened after terminal exit and resumed during a Worker live read",
      "opened after a long terminal turn and later resumed in the terminal",
      "opened after a long terminal turn without a proved model",
      "opened after a long terminal turn and resumed without a model override",
      "opened after a long terminal turn and a native wake prevents restoring defaults",
    ] as const)(
      "takes over a disconnected assigned Claude Worker when %s",
      async (scenario) => {
        const cli = installScriptedCli("ak-claude-worker-adoption-");
        cli.setPlan({ lifecycle: true });
        await connect({ pluginVersion: "0.5.17", handover: true });
        const local = "agentkib-local-owner";
        const claude = <T>(operation: string, fields: Record<string, unknown>) =>
          rpc<T>("claude.managed", { operation, deviceId: local, ...fields });
        const { sessionId: lead } = await claude<{ sessionId: string }>("create", {
          workspaceId: "workspace",
          requestId: randomUUID(),
        });
        expect(
          await claude("lead-assign-workers", { sessionId: lead, workers: [sessionId] }),
        ).toMatchObject({ lead: { workers: [{ name: "worker-1", sessionId }] } });
        const observe = (viewed: string | null = sessionId) =>
          rpc<boolean>(RUNTIME_METHODS.sessionRequest, {
            host: { request: { operation: "observe-worker", sessionId: viewed } },
          });
        // Opening a still-connected Worker must leave its terminal in control.
        expect(await observe()).toBe(false);
        expect(await live()).toMatchObject({ executionMode: "claude-follower" });
        if (scenario === "still open after a backend restart") {
          const environment = backend.environment;
          await backend.close();
          backend = new TypeScriptBackend(environment, (method, params) => {
            if (method === SESSION_EVENT_NOTIFICATION)
              onSessionEvent?.(params as SessionStreamEvent);
          });
          await rpc("backend.initialize", { dataDir: join(directory, "data") });

          await claude("bridge-challenge", { sessionId });
          const reconnected = await plugin<ClaudeBridgeConnection>(CLAUDE_BRIDGE_PATHS.reconnect, {
            protocol: snapshot.protocol,
            nativeId,
            cwd: workspace,
            cliVersion: snapshot.cliVersion,
            pluginVersion: snapshot.pluginVersion,
            nativeCapabilities: snapshot.nativeCapabilities,
            instanceId,
            bindingId: binding.bindingId,
          });
          expect(reconnected.status).toBe(200);
          binding = reconnected.body;
          seq = 0;
          await events({ type: "snapshot", snapshot });
          // The desktop's ready handler replays the still-open view without another navigation.
          expect(await observe()).toBe(false);
        } else {
          expect(await observe(null)).toBe(false);
        }
        const leadLive = await claude<LiveState>("live", { sessionId: lead });
        expect(
          await claude("send", {
            sessionId: lead,
            requestId: randomUUID(),
            runtimeBootId: leadLive.runtimeBootId,
            expectedRevision: leadLive.revision,
            experimentalEnabled: true,
            text: "Start the scoped Worker tools",
          }),
        ).toMatchObject({ accepted: true });
        const leadArgs = cli.frames().find(({ args }) => Array.isArray(args))!.args as string[];
        expect(leadArgs).toContain("--mcp-config");
        const config = JSON.parse(
          readFileSync(leadArgs[leadArgs.indexOf("--mcp-config") + 1]!, "utf8"),
        );
        const requireBackend = createRequire(
          new URL("../../../packages/backend/package.json", import.meta.url),
        );
        const { Client } = requireBackend("@modelcontextprotocol/sdk/client/index.js");
        const { StreamableHTTPClientTransport } = requireBackend(
          "@modelcontextprotocol/sdk/client/streamableHttp.js",
        );
        const client = new Client({ name: "synthetic-lead", version: "1.0.0" });
        let modelView: SessionSubscription | undefined;
        try {
          await client.connect(
            new StreamableHTTPClientTransport(new URL(config.mcpServers.agentkib_workers.url)),
          );
          const target = { worker: "worker-1" };
          const call = async (name: string, input: Record<string, unknown> = {}) => {
            const result = await client.callTool({ name, arguments: input });
            return JSON.parse(result.content[0].text);
          };
          const send = (text: string) => call("worker_send", { ...target, text });
          const waitForCommand = async (sent: ReturnType<typeof send>) => {
            const offered = commands(2_000);
            const result = await Promise.race([
              offered,
              sent.then((result) => {
                expect(result, JSON.stringify(result)).toMatchObject({ accepted: true });
                return offered;
              }),
            ]);
            expect(result).toHaveLength(1);
            return result[0]!;
          };
          const expectUnknownModel = async () => {
            const settings = await http(`/managed/settings?sessionId=${sessionId}`);
            expect(settings).toMatchObject({ status: 200 });
            for (const field of ["current", "selected", "defaults"])
              expect(settings.body).not.toHaveProperty(`${field}.modelId`);
            return settings;
          };
          expect(await call("worker_read", target)).toMatchObject({ status: "idle" });
          const nativeWakePending =
            scenario ===
            "opened after a long terminal turn and a native wake prevents restoring defaults";
          const nativeModelResume =
            nativeWakePending ||
            scenario === "opened after a long terminal turn and resumed without a model override";
          const unprovedModel =
            nativeModelResume ||
            scenario === "opened after a long terminal turn without a proved model";
          const longTerminalTurn =
            unprovedModel ||
            scenario === "opened after a long terminal turn and later resumed in the terminal";
          const selectedModel = unprovedModel ? "selected-fixture-model" : "loopback-model";
          const resumedModel = "proved-continuation-model";
          if (longTerminalTurn) {
            const baseline = "One terminal delegation before exit";
            const sent = send(baseline);
            const command = await waitForCommand(sent);
            expect(command).toMatchObject({ kind: "send", text: baseline });
            const { uuid: promptId } = JSON.parse(sourceBytes) as { uuid: string };
            await events({ type: "turn-start", turnId: promptId, revision: 2 });
            await accept(command, promptId, 2);
            expect(await sent).toMatchObject({
              accepted: true,
              operation: "send",
              requestId: command.requestId,
            });
            expect(await commands()).toEqual([]);
            expect(received.splice(0)).toEqual([
              expect.objectContaining({ kind: "send", text: baseline }),
            ]);
            await events({
              type: "turn-complete",
              turnId: promptId,
              text: "Synthetic original reply",
              aborted: false,
              revision: 3,
            });

            // The terminal records the original turn on both sides of the tail limit.
            // The request blobs contain no parent-chain or compact boundary evidence.
            // In the unproved variant the only reply belongs to a detached branch.
            const terminal = {
              sessionId: nativeId,
              cwd: workspace,
              entrypoint: "cli",
              timestamp: "2026-10-16T00:00:00Z",
            };
            const replyId = randomUUID();
            const fixturePadding = "x".repeat(64 * 1024);
            sourceBytes = [
              {
                ...terminal,
                type: "user",
                uuid: promptId,
                parentUuid: null,
                message: { role: "user", content: baseline },
              },
              ...Array.from({ length: 153 }, () => ({
                ...terminal,
                type: "api-request-blob",
                fixturePadding,
              })),
              {
                ...terminal,
                type: "assistant",
                uuid: replyId,
                parentUuid: unprovedModel ? randomUUID() : promptId,
                message: {
                  role: "assistant",
                  model: "loopback-model",
                  stop_reason: "end_turn",
                  content: [{ type: "text", text: "Synthetic original reply" }],
                },
              },
              {
                ...terminal,
                type: "system",
                subtype: "turn_duration",
                uuid: randomUUID(),
                parentUuid: replyId,
                durationMs: 1200,
              },
              { ...terminal, type: "permission-mode", permissionMode: "plan" },
            ]
              .map((row) => JSON.stringify(row) + "\n")
              .join("");
            expect(Buffer.byteLength(sourceBytes)).toBeGreaterThan(10_000_000);
            writeFileSync(source, sourceBytes);
            expect(
              sourceBytes
                .slice(-terminalTurnEvidence.MAX_CLAUDE_TAIL_BYTES)
                .includes(`"uuid":"${promptId}"`),
            ).toBe(false);
            expect(sourceBytes.includes("compact_boundary")).toBe(false);
            await events({ type: "invalidated", reason: "native-session-ended", revision: 4 });
          } else {
            await disconnectTerminalForAdoption();
          }

          const ready = { status: "idle", sendEnabled: true };
          expect(await call("worker_list")).toMatchObject({ workers: [{ status: "idle" }] });
          expect(await call("worker_read", target)).toMatchObject({ status: "idle" });
          const managedRecord = join(directory, "data", "claude-managed", `${sessionId}.json`);
          if (scenario !== "still open after a backend restart") {
            expect(await live()).toMatchObject(ready);
            const stream = await rpc<SessionSubscription>(RUNTIME_METHODS.sessionsSubscribe, {
              sessionId,
            });
            try {
              expect(await call("worker_read", target)).toMatchObject({ status: "idle" });
              expect(existsSync(managedRecord)).toBe(false);
            } finally {
              await rpc(RUNTIME_METHODS.sessionsUnsubscribe, {
                subscriptionId: stream.subscriptionId,
              });
            }

            expect(await observe()).toBe(true);
            expect(await observe()).toBe(false);
            expect(await call("worker_read", target)).toMatchObject({ status: "idle" });
            if (unprovedModel) {
              cli.setPlan({
                lifecycle: true,
                afterInitialize: [
                  {
                    type: "system",
                    subtype: "init",
                    model: "fixture-model",
                    permissionMode: "plan",
                  },
                ],
                controlResponses: {
                  initialize: {
                    current_permission_mode: "plan",
                    models: [
                      {
                        value: "fixture-model",
                        displayName: "Fixture default",
                        supportedEffortLevels: ["low", "high"],
                      },
                      {
                        value: resumedModel,
                        displayName: "Historical actual",
                        supportedEffortLevels: ["high", "max"],
                      },
                      {
                        value: selectedModel,
                        displayName: "Explicit choice",
                        supportedEffortLevels: ["high", "max"],
                      },
                    ],
                  },
                },
              });
              expect(await call("worker_settings", target)).toMatchObject({
                settings: { model: null, editable: true },
                writable: { modelId: true },
                options: {
                  models: expect.arrayContaining([
                    expect.objectContaining({ id: selectedModel, label: "Explicit choice" }),
                  ]),
                },
              });
              expect(await expectUnknownModel()).toMatchObject({
                body: { selected: { permissionMode: "plan" } },
              });
              if (!nativeModelResume) {
                expect(
                  await call("worker_settings", {
                    ...target,
                    modelId: selectedModel,
                    reasoningEffort: "max",
                  }),
                ).toMatchObject({ accepted: true });
                expect(await call("worker_settings", target)).toMatchObject({
                  settings: { model: { id: selectedModel } },
                });
              }
            } else if (longTerminalTurn) {
              expect(await call("worker_settings", target)).toMatchObject({
                settings: { model: { id: "loopback-model" } },
              });
            }
          } else {
            expect(existsSync(managedRecord)).toBe(false);
          }

          const turnFinished = Promise.withResolvers<SessionStreamEvent>();
          const finishSubscription = await rpc<SessionSubscription>(
            RUNTIME_METHODS.sessionsSubscribe,
            { sessionId },
          );
          // These settings checks keep the conversation open, including between turns.
          if (nativeModelResume) modelView = finishSubscription;
          onSessionEvent = (event) => {
            if (
              event.subscriptionId === finishSubscription.subscriptionId &&
              event.type === "state" &&
              event.payload.lastOutcome === "succeeded"
            )
              turnFinished.resolve(event);
          };
          expect(cli.frames().filter(({ type }) => type === "user")).toHaveLength(1);
          const work = await call("worker_send", { ...target, text: "One managed delegation" });
          expect(work).toMatchObject({ accepted: true, operation: "send" });
          expect(JSON.parse(readFileSync(managedRecord, "utf8"))).toMatchObject({
            adopted: true,
            released: false,
          });
          const launch = cli
            .frames()
            .find(
              ({ args }) =>
                args?.includes(`--resume=${nativeId}`) &&
                !args.includes("--no-session-persistence"),
            );
          expect(launch?.args).toEqual(expect.arrayContaining(["--permission-mode", "plan"]));
          // Queue admission acknowledges a pipe write, which can finish before the CLI reads it.
          const completion = await awaitBridgeEvent(
            turnFinished.promise,
            "the first managed turn completing",
          );
          onSessionEvent = undefined;
          const closeDetail = async () => {
            await rpc(RUNTIME_METHODS.sessionsUnsubscribe, {
              subscriptionId: finishSubscription.subscriptionId,
            });
            modelView = undefined;
          };
          // Keep the same detail view open through model proof and restore. Closing it
          // between reads lets maintenance retire the idle CLI under test.
          if (!modelView) await closeDetail();
          const userFrames = cli.frames().filter(({ type }) => type === "user");
          expect(userFrames.map(({ message }) => message.content)).toEqual([
            "Start the scoped Worker tools",
            "One managed delegation",
          ]);
          if (nativeModelResume) {
            expect(launch?.args.some((arg: string) => /^--(model|effort)(=|$)/.test(arg))).toBe(
              false,
            );
            const input = userFrames[1]!;
            expect(completion.payload).toMatchObject({ turnId: input.uuid, model: null });
            // A stable, completed turn with no native reply proof must not enumerate other sessions.
            const probing = new AsyncLocalStorage<boolean>();
            const nativeList = ClaudeSessions.prototype.list;
            const enumerations: Array<Parameters<typeof nativeList>> = [];
            const enumerate = vi
              .spyOn(ClaudeSessions.prototype, "list")
              .mockImplementation(function (this: ClaudeSessions, ...args) {
                // The independently scheduled directory index may run during these requests.
                if (probing.getStore() && args[0] === null) enumerations.push(args);
                return nativeList.apply(this, args);
              });
            try {
              await probing.run(true, async () => {
                for (let i = 0; i < 4; i++) {
                  const [active, settings] = await Promise.all([
                    claude("live", { sessionId }),
                    claude("settings-state", { sessionId }),
                  ]);
                  expect(active).toMatchObject({ model: null });
                  expect(settings).toMatchObject({ current: { model: null } });
                }
              });
              expect(enumerations).toEqual([]);
            } finally {
              enumerate.mockRestore();
            }

            let parentUuid = JSON.parse(sourceBytes.slice(0, sourceBytes.indexOf("\n"))).uuid;
            const appendProof = (input: { uuid: string; message: unknown }, model: string) => {
              const replyId = randomUUID();
              const endId = randomUUID();
              const written = [
                { type: "user", uuid: input.uuid, parentUuid, message: input.message },
                {
                  type: "assistant",
                  uuid: replyId,
                  parentUuid: input.uuid,
                  message: {
                    role: "assistant",
                    model,
                    stop_reason: "end_turn",
                    content: [{ type: "text", text: "Synthetic hosted reply" }],
                  },
                },
                {
                  type: "system",
                  subtype: "turn_duration",
                  uuid: endId,
                  parentUuid: replyId,
                  durationMs: 1200,
                },
              ]
                .map(
                  (row) =>
                    JSON.stringify({
                      sessionId: nativeId,
                      cwd: workspace,
                      entrypoint: "sdk-cli",
                      timestamp: "2026-10-16T00:03:00Z",
                      ...row,
                    }) + "\n",
                )
                .join("");
              appendFileSync(source, written);
              sourceBytes += written;
              parentUuid = replyId;
            };
            const readSettings = () => http(`/managed/settings?sessionId=${sessionId}`);
            const publicRequest = (path: string, body?: Record<string, unknown>) =>
              nativeWakePending ? service.localRequest(path, body) : http(path, body);
            const settingsBody = (revision: number, fields: Record<string, unknown>) => ({
              agent: "claude-code",
              operation: "settings",
              sessionId,
              bootId,
              requestId: randomUUID(),
              expectedRevision: revision,
              ...fields,
            });
            const changeSettings = async (fields: Record<string, unknown>) => {
              const current = await live();
              return claude<Record<string, unknown>>("settings", {
                sessionId,
                requestId: randomUUID(),
                runtimeBootId: current.runtimeBootId,
                expectedRevision: current.revision,
                experimentalEnabled: true,
                ...fields,
              });
            };
            const completeWorkerTurn = async (text: string) => {
              const before = (await live()).turnId;
              const settled = Promise.withResolvers<SessionStreamEvent>();
              onSessionEvent = (event) => {
                if (
                  event.subscriptionId === finishSubscription.subscriptionId &&
                  event.type === "state" &&
                  event.payload.lastOutcome === "succeeded" &&
                  event.payload.turnId !== before
                )
                  settled.resolve(event);
              };
              try {
                expect(await send(text)).toMatchObject({ accepted: true });
                const { payload } = await awaitBridgeEvent(
                  settled.promise,
                  `managed completion of "${text}"`,
                );
                const inputs = cli
                  .frames()
                  .filter((frame) => frame.type === "user" && frame.message.content === text);
                expect(inputs).toHaveLength(1);
                expect(payload.turnId).toBe(inputs[0].uuid);
                return inputs[0];
              } finally {
                onSessionEvent = undefined;
              }
            };

            const displayAfterProof = async (
              input: { uuid: string; message: unknown },
              model: string,
            ) => {
              const changed = Promise.withResolvers<void>();
              onSessionEvent = (event) => {
                if (
                  event.subscriptionId === finishSubscription.subscriptionId &&
                  event.type === "invalidate" &&
                  Array.isArray(event.payload.domains) &&
                  event.payload.domains.includes("settings")
                )
                  changed.resolve();
              };
              try {
                appendProof(input, model);
                await readSettings();
                await awaitBridgeEvent(
                  changed.promise,
                  "settings invalidation after transcript model proof",
                );
                return await readSettings();
              } finally {
                onSessionEvent = undefined;
              }
            };

            // Change the otherwise stable transcript so model evidence tries a new read.
            const title = JSON.stringify({ type: "custom-title", sessionId: nativeId }) + "\n";
            appendFileSync(source, title);
            sourceBytes += title;
            const headerReading = Promise.withResolvers<number>();
            const releaseHeader = Promise.withResolvers<void>();
            const verify = terminalTurnEvidence.verifyClaudeManagedCompletionModel;
            const held = vi
              .spyOn(terminalTurnEvidence, "verifyClaudeManagedCompletionModel")
              .mockImplementation((file, native, turn, checkBudget, verifyIdentity) => {
                if (file !== source || !verifyIdentity)
                  return verify(file, native, turn, checkBudget, verifyIdentity);
                // Hold only the ownership proof's header, even if the detail view also reads history.
                return verify(file, native, turn, checkBudget, (log, version, budget) =>
                  verifyIdentity(
                    {
                      ...log,
                      readCurrent: async (buffer, offset, length, position) => {
                        if (position === 0) {
                          headerReading.resolve(length);
                          await releaseHeader.promise;
                        }
                        return log.readCurrent(buffer, offset, length, position);
                      },
                    },
                    version,
                    budget,
                  ),
                );
              });
            const reading = claude("settings-state", { sessionId });
            try {
              expect(
                await awaitBridgeEvent(headerReading.promise, "the handover identity header read"),
              ).toBe(64 * 1024);
              // The first settings read returns before background evidence is ready.
              expect(await reading).toMatchObject({ current: { model: null } });
              expect(
                await publicRequest(
                  "/managed/action",
                  settingsBody((await live()).revision, { effort: "max" }),
                ),
              ).toMatchObject({
                status: 409,
                body: {
                  error: REMOTE_ERROR_CODES.nativeModelUnconfirmed,
                  controlOutcome: "not-dispatched",
                },
              });
            } finally {
              releaseHeader.resolve();
              held.mockRestore();
            }

            const current = await live();
            const edit = settingsBody(current.revision, { model: selectedModel, effort: "max" });
            const admitted = Promise.withResolvers<void>();
            const releaseDispatch = Promise.withResolvers<void>();
            let dispatches = 0;
            beforeSettingsDispatch = async (requestId) => {
              if (requestId !== edit.requestId) return;
              dispatches++;
              admitted.resolve();
              await releaseDispatch.promise;
            };
            let settings: Awaited<ReturnType<typeof readSettings>>;
            try {
              // The public preflight admits the explicit model before the proof changes the revision.
              const editing = publicRequest("/managed/action", edit);
              try {
                await awaitBridgeEvent(
                  Promise.race([
                    admitted.promise,
                    editing.then(({ body }) => {
                      throw new Error(`Settings refused before dispatch: ${JSON.stringify(body)}`);
                    }),
                  ]),
                  "the admitted settings request reaching the host boundary",
                );
                settings = await displayAfterProof(input, resumedModel);
                expect((await live()).revision).toBeGreaterThan(current.revision);
              } finally {
                releaseDispatch.resolve();
                await editing;
              }
              const refused = await editing;
              expect(refused).toMatchObject({
                status: 409,
                body: {
                  error: REMOTE_ERROR_CODES.staleState,
                  reason: REMOTE_ERROR_CODES.staleClaudeRevision,
                  controlOutcome: "not-dispatched",
                },
              });
              const receiptPath = `/requests/${edit.requestId}`;
              const receipt = await publicRequest(receiptPath);
              expect(receipt).toMatchObject({
                status: 200,
                body: {
                  found: true,
                  operation: "settings",
                  status: "not-dispatched",
                  ack: {
                    requestId: edit.requestId,
                    sessionId,
                    runtimeBootId: current.runtimeBootId,
                    accepted: false,
                    completed: false,
                    controlOutcome: "not-dispatched",
                    reason: REMOTE_ERROR_CODES.staleClaudeRevision,
                  },
                },
              });
              expect(await publicRequest("/managed/action", edit)).toMatchObject({
                status: refused.status,
                body: refused.body,
              });
              expect((await publicRequest(receiptPath)).body).toEqual(receipt.body);
              expect(dispatches).toBe(1);
            } finally {
              beforeSettingsDispatch = undefined;
            }
            expect(settings).toMatchObject({
              status: 200,
              body: {
                current: { modelId: resumedModel },
                writable: {
                  effort: { available: false, reason: REMOTE_ERROR_CODES.nativeModelUnconfirmed },
                },
              },
            });
            expect(settings.body).not.toHaveProperty("selected.modelId");
            const resumedLive = await live();
            expect(resumedLive).toMatchObject({ model: resumedModel });
            const host = new ClaudeHostStateStore(
              join(directory, "data"),
              resumedLive.runtimeBootId,
            );
            expect(host.read(sessionId).settings.model).toBeUndefined();
            expect(await call("worker_settings", target)).toMatchObject({
              settings: { model: { id: resumedModel }, reasoningEffort: null },
              writable: { reasoningEffort: false, modelId: true },
            });
            expect(
              await call("worker_settings", { ...target, reasoningEffort: "max" }),
            ).toMatchObject({
              accepted: false,
              reason: REMOTE_ERROR_CODES.nativeModelUnconfirmed,
            });
            expect(
              cli
                .frames()
                .some(({ request }) =>
                  ["set_model", "apply_flag_settings"].includes(request?.subtype),
                ),
            ).toBe(false);

            const beforeExplicitSelection = cli.frames().length;
            expect(
              await call("worker_settings", {
                ...target,
                modelId: selectedModel,
                reasoningEffort: "max",
              }),
            ).toMatchObject({ accepted: true });
            expect(await readSettings()).toMatchObject({
              body: { selected: { modelId: selectedModel, effort: "max" } },
            });
            const started = Promise.withResolvers<ClaudeManagedRunnerProcess>();
            const nativeSend = ClaudeManagedRunnerProcess.prototype.send;
            const capture = vi
              .spyOn(ClaudeManagedRunnerProcess.prototype, "send")
              .mockImplementationOnce(function (this: ClaudeManagedRunnerProcess, ...args) {
                started.resolve(this);
                return nativeSend.apply(this, args);
              });
            const explicitInput = await completeWorkerTurn(
              "One delegation using the selected model",
            );
            const runner = await started.promise;
            capture.mockRestore();
            appendProof(explicitInput, selectedModel);
            const explicitFrames = cli.frames().slice(beforeExplicitSelection);
            const beforeExplicitInput = explicitFrames.slice(
              0,
              explicitFrames.findIndex(({ uuid }) => uuid === explicitInput.uuid),
            );
            const explicitLaunch = beforeExplicitInput.find(
              ({ args }) => args?.includes(`--resume=${nativeId}`) && args.includes("--model"),
            );
            if (explicitLaunch) {
              const { args } = explicitLaunch;
              expect(args[args.indexOf("--model") + 1]).toBe(selectedModel);
              expect(args[args.indexOf("--effort") + 1]).toBe("max");
              expect(args).toContain("--effort");
            } else {
              expect(beforeExplicitInput.map(({ request }) => request)).toEqual(
                expect.arrayContaining([
                  { subtype: "set_model", model: selectedModel },
                  { subtype: "apply_flag_settings", settings: { effortLevel: "max" } },
                ]),
              );
            }

            const pid = runner.processId;
            expect(pid).not.toBeNull();
            await readRestorableRevision();
            if (nativeWakePending) {
              // The native scheduler can wake before AgentKib sends another input.
              runner.state.backgroundTasksEnabled = true;
              runner.state.pendingWakes = 1;
              const observed = runner.optionsSnapshot.settings;
              expect(observed.effort).toBe("max");
              expect(await readSettings()).toMatchObject({
                body: {
                  writable: {
                    model: { available: true },
                    effort: { available: true },
                    permissionMode: { available: true },
                    restoreDefaults: { available: false },
                  },
                },
              });
              expect(await changeSettings({ resetDefaults: true })).toMatchObject({
                accepted: false,
                controlOutcome: "not-dispatched",
              });
              expect(runner.processId).toBe(pid);
              expect(host.read(sessionId).settings).toMatchObject({
                model: selectedModel,
                effort: "max",
              });
              runner.state.frame({
                type: "assistant",
                parent_tool_use_id: null,
                message: {
                  id: randomUUID(),
                  model: selectedModel,
                  usage: { input_tokens: 7 },
                  content: [{ type: "text", text: "Native scheduled turn" }],
                },
              });
              expect(runner.state).toMatchObject({
                turnOrigin: "self",
                status: "running",
                model: selectedModel,
              });
              expect(runner.state.turnId).not.toBe(explicitInput.uuid);
              expect(runner.optionsSnapshot.settings).toEqual(observed);
              expect(cli.frames().filter(({ type }) => type === "user")).toHaveLength(3);
              await closeDetail();
              return;
            }
            const shutdownEntered = Promise.withResolvers<void>();
            const allowShutdown = Promise.withResolvers<void>();
            const shutdown = runner.shutdown.bind(runner);
            vi.spyOn(runner, "shutdown").mockImplementationOnce(async () => {
              shutdownEntered.resolve();
              await allowShutdown.promise;
              await shutdown();
            });
            const reset = changeSettings({ resetDefaults: true });
            try {
              await Promise.race([
                shutdownEntered.promise,
                reset.then(() => {
                  throw new Error("Reset finished before the old CLI started retiring");
                }),
              ]);
              expect(processAlive(pid!)).toBe(true);
              expect(host.read(sessionId).settings.model).toBe(selectedModel);
            } finally {
              allowShutdown.resolve();
            }
            const result = await reset;
            expect(
              result,
              JSON.stringify({ error: result.error, cleanup: runner.cleanupError }),
            ).toMatchObject({ accepted: true });
            expect(runner.hasWorker).toBe(false);
            expect(processAlive(pid!)).toBe(false);
            await expectUnknownModel();
            expect(await live()).toMatchObject({ model: null });
            expect(host.read(sessionId).nativeHandoverModel).toMatchObject({
              baselineTurnId: explicitInput.uuid,
            });
            const finalNativeModel = "next-native-default-model";
            const beforeNativeSend = cli.frames().length;
            const finalInput = await completeWorkerTurn(
              "One delegation after restoring native settings",
            );
            const resumedProcesses = cli
              .frames()
              .slice(beforeNativeSend)
              .filter(
                ({ args }) =>
                  args?.includes(`--resume=${nativeId}`) &&
                  !args.includes("--no-session-persistence"),
              );
            expect(resumedProcesses).toHaveLength(1);
            expect(
              resumedProcesses[0].args.some((arg: string) => /^--(model|effort)(=|$)/.test(arg)),
            ).toBe(false);
            await expectUnknownModel();
            expect(await displayAfterProof(finalInput, finalNativeModel)).toMatchObject({
              body: { current: { modelId: finalNativeModel } },
            });
            expect(host.read(sessionId).settings.model).toBeUndefined();
            await closeDetail();
          } else {
            expect(launch?.args).toEqual(expect.arrayContaining(["--model", selectedModel]));
            if (unprovedModel)
              expect(launch?.args).toEqual(expect.arrayContaining(["--effort", "max"]));
          }
          const switchDuringRead =
            scenario === "opened after terminal exit and resumed during a Worker live read";
          if (
            !switchDuringRead &&
            !longTerminalTurn &&
            scenario !== "opened after terminal exit and later resumed in the terminal"
          )
            return;

          const text = "One terminal delegation after resuming";
          const sampledManaged = Promise.withResolvers<LiveState>();
          const resumeRead = Promise.withResolvers<void>();
          const native = ClaudeSessionProvider.prototype.native;
          const holdLive = switchDuringRead
            ? vi
                .spyOn(ClaudeSessionProvider.prototype, "native")
                .mockImplementation(async function (this: ClaudeSessionProvider, input) {
                  const result = await native.call(this, input);
                  if (input.sessionId === sessionId && input.operation === "live") {
                    sampledManaged.resolve(result as LiveState);
                    await resumeRead.promise;
                  }
                  return result;
                })
            : undefined;
          const duringRead = switchDuringRead ? send(text) : undefined;
          try {
            if (duringRead) {
              const stale = await Promise.race([
                sampledManaged.promise,
                duringRead.then((result) => {
                  throw new Error(`Worker returned before handback: ${JSON.stringify(result)}`);
                }),
              ]);
              expect(stale.executionMode).toBe("claude-managed");
            }
            const terminalOwner = mockResumedTerminal(managedRecord);
            const originalBinding = binding;
            instanceId = randomUUID();
            const resumed = await plugin<ClaudeBridgeConnection>(CLAUDE_BRIDGE_PATHS.reconnect, {
              protocol: snapshot.protocol,
              nativeId,
              cwd: workspace,
              cliVersion: snapshot.cliVersion,
              pluginVersion: snapshot.pluginVersion,
              nativeCapabilities: snapshot.nativeCapabilities,
              clientFeatures: [CLAUDE_BRIDGE_LEASE_REFUSALS_FEATURE],
              instanceId,
              bindingId: originalBinding.bindingId,
            });
            terminalOwner.mockRestore();
            expect(resumed.status, JSON.stringify(resumed.body)).toBe(200);
            expect(resumed.body.bindingId).toBe(originalBinding.bindingId);
            expect(resumed.body.leaseId).not.toBe(originalBinding.leaseId);
            expect(JSON.parse(readFileSync(managedRecord, "utf8"))).toMatchObject({
              released: true,
            });
            binding = resumed.body;
            seq = 0;
            await events({ type: "snapshot", snapshot: { ...snapshot, instanceId } });
            holdLive?.mockRestore();
            expect(await live()).toMatchObject({
              executionMode: "claude-follower",
              executionLocation: "terminal",
              sendEnabled: true,
            });
            expect(await call("worker_list")).toMatchObject({
              workers: [{ worker: target.worker, status: "idle" }],
            });
          } finally {
            holdLive?.mockRestore();
            resumeRead.resolve();
          }
          const terminal = duringRead ?? send(text);
          const command = await waitForCommand(terminal);
          expect(command).toMatchObject({ kind: "send", text });
          const turnId = randomUUID();
          await events({ type: "turn-start", turnId, revision: 2 });
          await accept(command, turnId, 2);
          const dispatched = await terminal;
          expect(dispatched).toMatchObject({
            accepted: true,
            operation: "send",
            requestId: command.requestId,
          });
          expect(
            await rpc(RUNTIME_METHODS.controlReceipt, {
              requestId: dispatched.requestId,
              deviceId: local,
            }),
          ).toMatchObject({ status: "accepted", executionMode: "claude-follower" });
          expect(await call("worker_list")).toMatchObject({
            workers: [{ worker: target.worker, status: "running" }],
          });
          expect(await commands()).toEqual([]);
          expect(received).toEqual([expect.objectContaining({ kind: "send", text })]);
          expect(cli.frames().some(({ message }) => message?.content === text)).toBe(false);
          if (switchDuringRead || longTerminalTurn) return;

          await events({
            type: "turn-complete",
            turnId,
            text: "Terminal reply",
            aborted: false,
            revision: 3,
          });
          await events({
            type: "snapshot",
            snapshot: {
              ...snapshot,
              instanceId,
              revision: 4,
              capabilities: { ...snapshot.capabilities, send: false },
              outbox: [
                {
                  id: randomUUID(),
                  kind: "queue",
                  status: "pending",
                  text: "Already in the terminal's queue",
                  createdAt: Date.now(),
                },
              ],
            },
          });
          expect(await live()).toMatchObject({
            status: "idle",
            sendEnabled: false,
            queueEnabled: true,
          });
          const queuedText = "Queue a delegation behind waiting terminal work";
          const queued = send(queuedText);
          const queuedCommand = await waitForCommand(queued);
          expect(queuedCommand).toMatchObject({ kind: "queue", text: queuedText });
          expect(
            await plugin(CLAUDE_BRIDGE_PATHS.results, {
              ...lease(),
              commandId: queuedCommand.commandId,
              status: "accepted",
              revision: 4,
            }),
          ).toMatchObject({ status: 200 });
          expect(await queued).toMatchObject({ accepted: true, operation: "queue-add" });
          expect(await commands()).toEqual([]);
          expect(received).toEqual([
            expect.objectContaining({ kind: "send", text }),
            expect.objectContaining({ kind: "queue", text: queuedText }),
          ]);
          expect(cli.frames().some(({ message }) => message?.content === queuedText)).toBe(false);

          await events({
            type: "snapshot",
            snapshot: {
              ...snapshot,
              instanceId,
              revision: 5,
              capabilities: { ...snapshot.capabilities, send: false, steer: false, queue: false },
            },
          });
          const reason = REMOTE_ERROR_CODES.workerStaleOrDisabledControl;
          expect(await call("worker_list")).toMatchObject({
            workers: [{ worker: target.worker, status: "unavailable", reason }],
          });
          expect(await call("worker_read", target)).toMatchObject({
            status: "unavailable",
            reason,
          });
          expect(await send("Cannot dispatch without a writable lease")).toMatchObject({
            accepted: false,
            reason: REMOTE_ERROR_CODES.workerNotControllable,
            reasonDetail: reason,
            controlOutcome: "not-dispatched",
          });
          expect(await commands()).toEqual([]);
        } finally {
          if (modelView)
            await rpc(RUNTIME_METHODS.sessionsUnsubscribe, {
              subscriptionId: modelView.subscriptionId,
            });
          await client.close();
        }
      },
      20_000,
    );

    it.each(["adopt-terminal", "send"])(
      "refuses stale model and permissions when the transcript changes in the last ownership check (%s)",
      async (operation) => {
        await connect({ handover: true });
        await disconnectTerminalForAdoption();
        const before = await live();
        const cli = createFakeClaude("ak-claude-stale-handover-");
        onTestFinished(() => rmSync(cli.root, { recursive: true, force: true }));
        cli.setPlan({ lifecycle: true, noResult: true });
        installFixtureClaude(cli);

        let appendAtOwnerCheck = false;
        let transcriptChanged = false;
        const readModel = terminalTurnEvidence.readClaudeTerminalMainModel;
        vi.spyOn(terminalTurnEvidence, "readClaudeTerminalMainModel").mockImplementationOnce(
          async (...args) => {
            const model = await readModel(...args);
            expect(model).toBe("loopback-model");
            appendAtOwnerCheck = true;
            return model;
          },
        );
        const check = ClaudeSessionOwnerProbe.prototype.check;
        vi.spyOn(ClaudeSessionOwnerProbe.prototype, "check").mockImplementation(async function (
          this: ClaudeSessionOwnerProbe,
          ...args
        ) {
          if (!appendAtOwnerCheck || transcriptChanged) return check.apply(this, args);
          expect(args[0]).toBe(nativeId);
          const previousReply = JSON.parse(sourceBytes.trim().split("\n")[1]!).uuid as string;
          const prompt = randomUUID();
          sourceBytes += [
            {
              type: "user",
              uuid: prompt,
              parentUuid: previousReply,
              message: { role: "user", content: "Synthetic native turn during takeover" },
            },
            {
              type: "assistant",
              uuid: randomUUID(),
              parentUuid: prompt,
              message: {
                role: "assistant",
                model: "claude-fable-5-2",
                stop_reason: "end_turn",
                content: [{ type: "text", text: "Synthetic native reply during takeover" }],
              },
            },
            { type: "permission-mode", permissionMode: "default" },
          ]
            .map(
              (row) =>
                JSON.stringify({
                  ...row,
                  sessionId: nativeId,
                  cwd: workspace,
                  timestamp: "2026-10-16T00:02:00Z",
                }) + "\n",
            )
            .join("");
          writeFileSync(source, sourceBytes);
          transcriptChanged = true;
          return { kind: "idle" };
        });

        const attempt = rpc("claude.managed", {
          operation,
          sessionId,
          requestId: randomUUID(),
          deviceId: "agentkib-local-owner",
          runtimeBootId: before.runtimeBootId,
          expectedRevision: before.revision,
          experimentalEnabled: true,
          ...(operation === "send" ? { text: "First managed input" } : {}),
        });
        if (operation === "send")
          await expect(attempt).resolves.toMatchObject({
            accepted: false,
            controlOutcome: "not-dispatched",
            error: "claude-session-fingerprint-changed",
          });
        else await expect(attempt).rejects.toThrow("claude-session-fingerprint-changed");
        expect(transcriptChanged).toBe(true);
        expect(existsSync(join(directory, "data", "claude-managed", `${sessionId}.json`))).toBe(
          false,
        );
        expect(await live()).toMatchObject({ executionMode: before.executionMode });
        expect(cli.frames().filter((frame) => frame.type === "user")).toEqual([]);
      },
    );

    it.each(["adopt-terminal", "send"])(
      "imports reports merged while the handover reads the terminal model (%s)",
      async (operation) => {
        const local = "agentkib-local-owner";
        await connect({ pluginVersion: "0.5.17", handover: true });
        expect(
          await plugin(CLAUDE_BRIDGE_PATHS.commands, {
            ...lease(),
            afterCommandId: null,
            waitMs: 0,
            leadTools: true,
          }),
        ).toMatchObject({ status: 200 });
        const leadChanged = vi.spyOn(ClaudeBridge.prototype, "leadChanged");
        await rpc("claude.managed", { operation: "lead-designate", sessionId, deviceId: local });
        const bridge = leadChanged.mock.contexts[0] as ClaudeBridge;
        await disconnectTerminalForAdoption();
        const before = await live();
        const firstId = randomUUID();
        const secondId = randomUUID();
        const first = "Synthetic first Worker report";
        const second = "Synthetic merged Worker report";
        expect(bridge.queueReport(sessionId, first, firstId)).toBe(false);

        const reading = Promise.withResolvers<void>();
        const readModel = Promise.withResolvers<void>();
        const actualRead = terminalTurnEvidence.readClaudeTerminalMainModel;
        vi.spyOn(terminalTurnEvidence, "readClaudeTerminalMainModel").mockImplementationOnce(
          async (...args) => {
            reading.resolve();
            await readModel.promise;
            return actualRead(...args);
          },
        );
        if (operation === "send") {
          const cli = createFakeClaude("ak-claude-handover-reports-");
          onTestFinished(() => rmSync(cli.root, { recursive: true, force: true }));
          cli.setPlan({ lifecycle: true, noResult: true });
          installFixtureClaude(cli);
        }
        const attempt = rpc("claude.managed", {
          operation,
          sessionId,
          requestId: randomUUID(),
          deviceId: local,
          runtimeBootId: before.runtimeBootId,
          expectedRevision: before.revision,
          experimentalEnabled: true,
          ...(operation === "send" ? { text: "First managed input" } : {}),
        });
        try {
          await Promise.race([
            reading.promise,
            attempt.then(() => {
              throw new Error("handover finished before reading the terminal model");
            }),
          ]);
          expect(bridge.queueReport(sessionId, second, secondId)).toBe(true);
          expect(bridge.queuedReports(sessionId)).toBe(1);
        } finally {
          readModel.resolve();
        }
        expect(await attempt).toMatchObject({ accepted: true });
        expect(bridge.queuedReports(sessionId)).toBe(0);
        const host = new ClaudeHostStateStore(join(directory, "data"), before.runtimeBootId);
        expect(host.read(sessionId).work.filter(({ kind }) => kind === "report")).toMatchObject([
          { input: `${first}\n\n${second}`, workerReportIds: [firstId, secondId] },
        ]);
      },
    );

    it.each(["unreadable", "valid"])("guards settings with %s jobs", async (reservation) => {
      const cli = installScriptedCli("ak-claude-stage-with-unreadable-reservation-");
      const result = { type: "result", subtype: "success", is_error: false };
      // Let the fixture end the turn only after the settings GET and write have returned.
      appendFileSync(
        join(directory, "bin", "claude"),
        `\nprocess.on('SIGUSR2', () => send(${JSON.stringify(result)}));\n`,
      );
      cli.setPlan({ lifecycle: true, noResult: true });
      await rpc("claude.managed", { operation: "background-tasks", enabled: false });
      await connect({ handover: true });
      await disconnectTerminalForAdoption();
      const before = await live();
      const control = (operation: string, fields: Record<string, unknown>) =>
        rpc("claude.managed", {
          operation,
          sessionId,
          deviceId: "agentkib-local-owner",
          requestId: randomUUID(),
          runtimeBootId: before.runtimeBootId,
          experimentalEnabled: true,
          ...fields,
        });
      expect(await control("adopt-terminal", { expectedRevision: before.revision })).toMatchObject({
        accepted: true,
      });

      const initial = {
        model: "fixture-model",
        effort: "high",
        permissionMode: "acceptEdits",
      } as const;
      const host = new ClaudeHostStateStore(join(directory, "data"), before.runtimeBootId);
      host.update(sessionId, (state) => {
        state.settings = { ...state.settings, ...initial };
        state.revision++;
      });
      const managed = await live();
      const subscription = await rpc<SessionSubscription>(RUNTIME_METHODS.sessionsSubscribe, {
        sessionId,
      });
      const turnId = randomUUID();
      const ended = Promise.withResolvers<void>();
      onSessionEvent = (event) => {
        if (
          event.subscriptionId === subscription.subscriptionId &&
          event.type === "state" &&
          event.payload.turnId === turnId &&
          event.payload.status === "idle" &&
          event.payload.lastOutcome === "succeeded"
        )
          ended.resolve();
      };
      const send = ClaudeManagedRunnerProcess.prototype.send;
      const started = Promise.withResolvers<ClaudeManagedRunnerProcess>();
      const capture = vi
        .spyOn(ClaudeManagedRunnerProcess.prototype, "send")
        .mockImplementationOnce(function (this: ClaudeManagedRunnerProcess, ...args) {
          started.resolve(this);
          return send.apply(this, args);
        });
      const file = join(workspace, ".claude", "scheduled_tasks.json");
      mkdirSync(dirname(file), { recursive: true });
      const scheduled = reservation === "valid";
      writeFileSync(
        file,
        scheduled
          ? JSON.stringify({ tasks: [{ createdBySessionId: nativeId, createdAt: Date.now() }] })
          : "{broken JSON",
      );
      const open = vi.spyOn(fsPromises, "open");
      const readSettings = () =>
        http<{ revision: number }>(`/managed/settings?sessionId=${sessionId}`);
      try {
        expect(
          await control("send", {
            requestId: turnId,
            text: "Start a managed turn",
            expectedRevision: managed.revision,
          }),
        ).toMatchObject({ accepted: true });
        const runner = await started.promise;
        const pid = runner.processId;
        expect(pid).toBeTypeOf("number");
        expect(runner.optionsSnapshot.settingsAcknowledged).toBe(true);
        expect(await live()).toMatchObject({ status: "running", turnId });

        const running = await readSettings();
        if (scheduled) {
          expect(runner.sessionId).toBe(nativeId);
          expect(running).toMatchObject({
            status: 200,
            body: { writable: { effort: { available: false } } },
          });
          expect(
            await control("settings", { expectedRevision: running.body.revision, effort: "low" }),
          ).toMatchObject({
            accepted: false,
            controlOutcome: "not-dispatched",
            error: "control-preflight-rejected",
          });
          expect(host.read(sessionId).settings).toMatchObject(initial);

          process.kill(pid!, "SIGUSR2");
          await ended.promise;
          const idle = await live();
          expect(idle).toMatchObject({ status: "idle" });
          expect(
            await control("send", {
              text: "Send after the turn",
              expectedRevision: idle.revision,
            }),
          ).toMatchObject({ accepted: true });
          expect(runner.processId).toBe(pid);
          expect(cli.frames().filter((frame) => frame.type === "user")).toHaveLength(2);
          return;
        }
        expect(running).toMatchObject({
          status: 200,
          body: {
            current: {
              modelId: initial.model,
              effort: initial.effort,
              permissionMode: initial.permissionMode,
            },
            writable: {
              model: { available: true },
              effort: { available: true },
              permissionMode: { available: true },
              restoreDefaults: { available: false },
            },
          },
        });
        expect(
          await control("settings", { expectedRevision: running.body.revision, effort: "low" }),
        ).toMatchObject({ accepted: true, appliesTo: "next-turn" });
        expect(await live()).toMatchObject({ status: "running", turnId });
        expect(runner.optionsSnapshot.settings).toMatchObject(initial);
        expect(open).not.toHaveBeenCalledWith(file, expect.anything());

        process.kill(pid!, "SIGUSR2");
        await ended.promise;
        const idle = await readSettings();
        expect(idle).toMatchObject({
          status: 200,
          body: { writable: { restoreDefaults: { available: false } } },
        });
        expect(
          await control("settings", {
            resetDefaults: true,
            expectedRevision: idle.body.revision,
          }),
        ).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
        expect(open).toHaveBeenCalledWith(file, expect.anything());
        expect(runner.processId).toBe(pid);
        expect(processAlive(pid!)).toBe(true);
        expect(host.read(sessionId).settings).toMatchObject({ ...initial, effort: "low" });
      } finally {
        open.mockRestore();
        capture.mockRestore();
        onSessionEvent = undefined;
        await rpc(RUNTIME_METHODS.sessionsUnsubscribe, {
          subscriptionId: subscription.subscriptionId,
        });
      }
    });

    it("rechecks native reservations on restore after observing an empty schedule", async () => {
      const deviceId = "agentkib-local-owner";
      const cli = installScriptedCli("ak-claude-restore-reservation-");
      cli.setPlan({ lifecycle: true });
      await connect({ handover: true });
      await disconnectTerminalForAdoption();
      const before = await live();
      const control = (operation: string, fields: Record<string, unknown>) =>
        rpc("claude.managed", {
          operation,
          sessionId,
          deviceId,
          requestId: randomUUID(),
          runtimeBootId: before.runtimeBootId,
          experimentalEnabled: true,
          ...fields,
        });
      expect(await control("adopt-terminal", { expectedRevision: before.revision })).toMatchObject({
        accepted: true,
      });

      const selected = { model: "selected-fixture-model", effort: "max" } as const;
      const host = new ClaudeHostStateStore(join(directory, "data"), before.runtimeBootId);
      host.update(sessionId, (state) => {
        state.settings = { ...state.settings, ...selected };
        state.revision++;
      });
      const managed = await live();
      const subscription = await rpc<SessionSubscription>(RUNTIME_METHODS.sessionsSubscribe, {
        sessionId,
      });
      const ended = Promise.withResolvers<void>();
      onSessionEvent = (event) => {
        if (
          event.subscriptionId === subscription.subscriptionId &&
          event.type === "state" &&
          event.payload.lastOutcome === "succeeded"
        )
          ended.resolve();
      };
      const send = ClaudeManagedRunnerProcess.prototype.send;
      const started = Promise.withResolvers<ClaudeManagedRunnerProcess>();
      const capture = vi
        .spyOn(ClaudeManagedRunnerProcess.prototype, "send")
        .mockImplementationOnce(function (this: ClaudeManagedRunnerProcess, ...args) {
          started.resolve(this);
          return send.apply(this, args);
        });
      try {
        expect(
          await control("send", {
            text: "Start a managed worker",
            expectedRevision: managed.revision,
          }),
        ).toMatchObject({ accepted: true });
        await ended.promise;
      } finally {
        capture.mockRestore();
        onSessionEvent = undefined;
        await rpc(RUNTIME_METHODS.sessionsUnsubscribe, {
          subscriptionId: subscription.subscriptionId,
        });
      }
      const runner = await started.promise;
      const pid = runner.processId;
      expect(pid).toBeTypeOf("number");

      const file = join(workspace, ".claude", "scheduled_tasks.json");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ tasks: [] }));
      const opened = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const { open } = await vi.importActual<typeof fsPromises>("node:fs/promises");
      let scheduleReads = 0;
      const hold = vi.spyOn(fsPromises, "open").mockImplementation(async (path, ...args) => {
        if (path === file) {
          scheduleReads++;
          opened.resolve();
          await release.promise;
        }
        return open(path, ...args);
      });
      // Keep the observed empty result fresh in projection while the file changes underneath it.
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6_000);
      try {
        const expectedRevision = await readRestorableRevision(async (available) => {
          expect(available).toBe(false);
          await opened.promise;
          release.resolve();
        });
        expect(scheduleReads).toBe(1);
        writeFileSync(file, JSON.stringify({ tasks: [{ createdBySessionId: runner.sessionId }] }));
        expect(await control("settings", { resetDefaults: true, expectedRevision })).toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
          error: "control-preflight-rejected",
        });
        expect(scheduleReads).toBe(2);
        expect(runner.processId).toBe(pid);
        expect(processAlive(pid!)).toBe(true);
        expect(host.read(sessionId).settings).toMatchObject(selected);
      } finally {
        release.resolve();
        hold.mockRestore();
        clock.mockRestore();
      }
    });

    it("pairs the settings model and revision when native evidence commits during the read", async () => {
      const deviceId = "agentkib-local-owner";
      await connect({ handover: true });
      // A terminal transcript with valid identity but no completed model proof.
      sourceBytes +=
        JSON.stringify({
          type: "permission-mode",
          permissionMode: "plan",
          sessionId: nativeId,
          cwd: workspace,
          timestamp: "2026-10-16T00:01:00Z",
        }) + "\n";
      writeFileSync(source, sourceBytes);
      await events({ type: "invalidated", reason: "native-session-ended", revision: 2 });
      const terminal = await live();
      const control = (operation: string, fields?: Record<string, unknown>) =>
        rpc("claude.managed", {
          operation,
          sessionId,
          deviceId,
          runtimeBootId: terminal.runtimeBootId,
          experimentalEnabled: true,
          ...fields,
        });
      expect(
        await control("adopt-terminal", {
          requestId: randomUUID(),
          expectedRevision: terminal.revision,
        }),
      ).toMatchObject({ accepted: true });
      const before = await live();
      expect(before).toMatchObject({ executionMode: "claude-managed", model: null });
      const model = "claude-fable-5-2";
      const host = new ClaudeHostStateStore(join(directory, "data"), before.runtimeBootId);
      const read = new AsyncLocalStorage<boolean>();
      let committed = false;
      const observe = ClaudeHandoverModelObservation.prototype.observe;
      const observation = vi
        .spyOn(ClaudeHandoverModelObservation.prototype, "observe")
        .mockImplementation(function (this: ClaudeHandoverModelObservation, record, state) {
          if (!committed && read.getStore() && record?.id === sessionId) {
            // The live projection has captured its host state. Complete the real settings
            // transaction before the request can assemble the rest of its response.
            const generation = state.nativeHandoverModel?.generation;
            expect(generation).toBeTypeOf("number");
            committed = host.confirmNativeHandoverModel(
              sessionId,
              generation!,
              randomUUID(),
              model,
            );
            expect(committed).toBe(true);
            return;
          }
          return observe.call(this, record, state);
        });
      const settings = () =>
        control("settings-state") as Promise<{
          current: { model: string | null };
          revision: number;
        }>;
      const concurrent = await read.run(true, settings).finally(() => observation.mockRestore());
      expect(committed).toBe(true);
      // The reads can overlap. Both complete snapshots are valid, but a mix is not.
      const current = concurrent.current.model === model ? concurrent : await settings();
      if (current !== concurrent) {
        expect(concurrent).toMatchObject({ current: { model: null }, revision: before.revision });
      }
      expect(current).toMatchObject({ current: { model }, revision: before.revision + 1 });
      expect(
        await control("settings", {
          requestId: randomUUID(),
          expectedRevision: current.revision,
          permissionMode: "acceptEdits",
        }),
      ).toMatchObject({ accepted: true, settings: { permissionMode: "acceptEdits" } });
    });

    it.each([true, false])(
      "reads only the proved main-thread model after terminal exit (proof: %s)",
      async (proved) => {
        const local = "agentkib-local-owner";
        const model = "claude-fable-5-2";
        const old = { model: "claude-haiku-5-5", effort: null, permissionMode: "plan" } as const;
        const host = new ClaudeHostStateStore(
          join(directory, "data"),
          String((await live()).runtimeBootId),
        );
        host.update(sessionId, (state) => {
          state.settings = { model: old.model, permissionMode: "plan" };
          state.lastConfirmedOptions = {
            options: { models: [], commands: [], settings: old },
            selection: state.settings,
            permissionMode: "plan",
          };
        });
        await connect({ handover: true });
        await events({ type: "snapshot", snapshot: { ...snapshot, model } });
        const settings = () => http(`/managed/settings?sessionId=${sessionId}`);
        expect(await settings()).toMatchObject({
          status: 200,
          body: { executionMode: "claude-follower", current: { modelId: model } },
        });
        const rows = [
          ...(proved
            ? [
                {
                  type: "assistant",
                  uuid: randomUUID(),
                  parentUuid: JSON.parse(sourceBytes).uuid,
                  message: {
                    role: "assistant",
                    model,
                    stop_reason: "end_turn",
                    content: [{ type: "text", text: "Main thread Fable reply" }],
                  },
                },
              ]
            : []),
          {
            type: "assistant",
            uuid: randomUUID(),
            parentUuid: randomUUID(),
            message: {
              role: "assistant",
              model: old.model,
              stop_reason: "end_turn",
              content: [{ type: "text", text: "Unmarked detached Haiku reply" }],
            },
          },
          { type: "permission-mode", permissionMode: "plan" },
        ];
        for (const row of rows)
          sourceBytes +=
            JSON.stringify({
              ...row,
              sessionId: nativeId,
              cwd: workspace,
              timestamp: "2026-10-16T00:01:00Z",
            }) + "\n";
        writeFileSync(source, sourceBytes);
        await events({ type: "invalidated", reason: "native-session-ended", revision: 2 });
        const disconnected = await settings();
        expect(disconnected).toMatchObject({
          status: 200,
          body: {
            available: false,
            applicationStatus: proved ? "confirmed" : "unknown",
          },
        });
        expect(disconnected.body).toHaveProperty("current", proved ? { modelId: model } : {});
        const before = await live();
        const adopt = () =>
          rpc("claude.managed", {
            operation: "adopt-terminal",
            sessionId,
            requestId: randomUUID(),
            deviceId: local,
            runtimeBootId: before.runtimeBootId,
            expectedRevision: before.revision,
            experimentalEnabled: true,
          });
        expect(await adopt()).toMatchObject({ accepted: true });
        expect(host.read(sessionId).lastConfirmedOptions).toBeUndefined();
        if (proved) {
          expect(await settings()).toMatchObject({
            status: 200,
            body: {
              executionMode: "claude-managed",
              selected: { modelId: model, permissionMode: "plan" },
            },
          });

          const cli = createFakeClaude("ak-claude-adopted-settings-");
          onTestFinished(() => rmSync(cli.root, { recursive: true, force: true }));
          const modelOption = {
            displayName: "Fable 5.2",
            supportedEffortLevels: ["high", "max"],
          };
          const plan = {
            noResult: true,
            lifecycle: true,
            afterInitialize: [{ type: "system", subtype: "init", model, permissionMode: "plan" }],
          };
          const initializeWith = (choice: { value: string; resolvedModel?: string }) =>
            cli.setPlan({
              ...plan,
              controlResponses: {
                initialize: {
                  current_permission_mode: "plan",
                  models: [{ ...modelOption, ...choice }],
                },
              },
            });
          initializeWith({ value: "fable", resolvedModel: model });
          installFixtureClaude(cli);
          const control = async (operation: string, fields: Record<string, unknown> = {}) => {
            const current = await live();
            return rpc("claude.managed", {
              operation,
              sessionId,
              deviceId: local,
              runtimeBootId: current.runtimeBootId,
              expectedRevision: current.revision,
              experimentalEnabled: true,
              ...fields,
            });
          };
          const resume = `--resume=${nativeId}`;
          expect(await control("settings-prepare")).toMatchObject({
            models: [{ id: "fable", resolvedModel: model, efforts: ["high", "max"] }],
          });
          expect(cli.frames().filter((frame) => frame.args)).toEqual([
            expect.objectContaining({
              args: expect.arrayContaining([resume, "--no-session-persistence", "--safe-mode"]),
            }),
          ]);
          expect(cli.frames().filter((frame) => frame.type === "user")).toEqual([]);
          expect(
            await control("settings", { requestId: randomUUID(), model, effort: "max" }),
          ).toMatchObject({ accepted: true, settings: { model: "fable", effort: "max" } });
          expect(await settings()).toMatchObject({
            status: 200,
            body: { selected: { modelId: "fable", effort: "max" } },
          });
          // On resume this CLI lists the concrete ID alone, while the override is still an alias.
          initializeWith({ value: model });
          expect(
            await control("send", { requestId: randomUUID(), text: "First managed input" }),
          ).toMatchObject({ accepted: true });
          const realLaunch = cli
            .frames()
            .filter((frame) => frame.args)
            .at(-1)?.args;
          expect(realLaunch).toContain(resume);
          expect(realLaunch).not.toContain("--no-session-persistence");
          expect(
            realLaunch?.slice(realLaunch.indexOf("--model"), realLaunch.indexOf("--model") + 2),
          ).toEqual(["--model", "fable"]);
          expect(
            realLaunch?.slice(realLaunch.indexOf("--effort"), realLaunch.indexOf("--effort") + 2),
          ).toEqual(["--effort", "max"]);
          expect(await settings()).toMatchObject({
            status: 200,
            body: {
              current: { modelId: model, effort: "max" },
              selected: { modelId: model, effort: "max" },
            },
          });
          expect(host.read(sessionId).settings.model).toBe("fable");
        } else {
          expect(await settings()).toMatchObject({
            status: 200,
            body: { executionMode: "claude-managed", selected: { permissionMode: "plan" } },
          });
          expect(host.read(sessionId).settings.model).toBeUndefined();
        }
      },
    );

    function mockResumedTerminal(managedRecord: string) {
      const { terminalHandoverAt } = JSON.parse(readFileSync(managedRecord, "utf8"));
      // lstart has second precision. Advance the observed process start without waiting.
      const started = new Date(Date.parse(terminalHandoverAt) + 1_000).toISOString();
      return vi.spyOn(ClaudeSessionOwnerProbe.prototype, "foregroundProcess").mockResolvedValue({
        pid: process.pid,
        start: started.slice(0, 19).replace("T", " "),
      });
    }

    async function pairLanFixture() {
      const listener = createServer();
      await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
      const mobilePort = (listener.address() as { port: number }).port;
      await new Promise<void>((resolve) => listener.close(() => resolve()));
      const address = "192.168.20.10";
      const lan = new WebAccessService({
        mode: "lan",
        dataDir: join(directory, "phone-host"),
        staticDir: directory,
        addresses: () => [{ name: "fixture", address }],
        conversationHub: hub,
        sessionRequest: (params) => rpc(RUNTIME_METHODS.sessionRequest, params),
        workspaceRequest: async () => [{ id: "workspace", name: "Isolated", path: workspace }],
        verifiedClaudeManaged: true,
      });
      onTestFinished(() => lan.dispose());
      await lan.initialize();
      const listen = Server.prototype.listen;
      const localOnly = vi.spyOn(Server.prototype, "listen").mockImplementation(function (
        this: Server,
        ...args: unknown[]
      ) {
        if (args[0] === mobilePort && args[1] === address) args[1] = "127.0.0.1";
        return Reflect.apply(listen, this, args);
      } as typeof listen);
      try {
        await lan.request({
          operation: "configure",
          enabled: true,
          port: mobilePort,
          externalOrigin: HOSTED_ORIGIN,
          experimentalEnabled: true,
          allowPlaintext: true,
          lanAddress: address,
          allowedWorkspaceIds: ["workspace"],
        });
      } finally {
        localOnly.mockRestore();
      }

      const headers: Record<string, string> = {
        Host: `${address}:${mobilePort}`,
        Origin: HOSTED_ORIGIN,
      };
      const call = (route: string, options: { signal?: AbortSignal; body?: string } = {}) =>
        new Promise<IncomingMessage>((resolve, reject) => {
          const req = request(
            {
              host: "127.0.0.1",
              port: mobilePort,
              path: `/api/web/v1${route}`,
              method: options.body ? "POST" : "GET",
              headers,
              signal: options.signal,
            },
            resolve,
          );
          req.on("error", reject);
          req.end(options.body);
        });
      async function pairedJson<T>(route: string, body?: string): Promise<T> {
        const response = await call(route, { body });
        const bytes: Buffer[] = [];
        for await (const chunk of response) bytes.push(chunk);
        const data = Buffer.concat(bytes).toString("utf8");
        expect(response.statusCode).toBe(200);
        return JSON.parse(data) as T;
      }
      const { bearerToken, csrfToken } = await pairedJson<{
        bearerToken: string;
        csrfToken: string;
      }>("/access");
      headers.Authorization = `Bearer ${bearerToken}`;
      headers["Content-Type"] = "application/json";
      headers["X-CSRF-Token"] = csrfToken;
      headers["X-AgentKib-Protocol"] = "2";
      const code = (await lan.request({ operation: "generate-code", access: "full" })).code!.value;
      const { pending } = await pairedJson<{ pending: { id: string } }>(
        "/pair",
        JSON.stringify({ code, name: "Synthetic phone" }),
      );
      await lan.request({ operation: "approve", id: pending.id, send: true, approve: false });
      expect(await pairedJson("/access")).toMatchObject({ device: { send: true } });
      return call;
    }

    async function startAndAwaitDiscovery<T>(start: () => Promise<T>): Promise<T> {
      const discovery = join(directory, "home", ".agentkib", "claude-bridge", "auto-v1.json");
      const ready = Promise.withResolvers<void>();
      const write = bridgeFiles.privateJson;
      const observer = vi.spyOn(bridgeFiles, "privateJson").mockImplementation((file, value) => {
        write(file, value);
        if (file === discovery) ready.resolve();
      });
      try {
        const started = await start();
        await awaitBridgeEvent(ready.promise, "bridge discovery publication");
        return started;
      } finally {
        observer.mockRestore();
      }
    }

    async function useStrictOwnership() {
      const environment = { ...backend.environment };
      delete environment.AGENTKIB_CLAUDE_MANAGED_OWNERSHIP;
      await backend.close();
      backend = new TypeScriptBackend(environment, (method, params) => {
        hub.notification(method, params);
        if (method === SESSION_EVENT_NOTIFICATION) onSessionEvent?.(params as SessionStreamEvent);
      });
      await rpc("backend.initialize", { dataDir: join(directory, "data") });
    }

    it("keeps discovery read-only until the user explicitly pairs a terminal", async () => {
      await startAndAwaitDiscovery(useStrictOwnership);
      const discovery = join(directory, "home", ".agentkib", "claude-bridge", "auto-v1.json");
      const { socketPath, autoKey } = JSON.parse(readFileSync(discovery, "utf8"));
      expect(
        await plugin(
          CLAUDE_BRIDGE_PATHS.autoPair,
          {
            autoKey,
            protocol: 1,
            cliVersion: "2.1.301",
            pluginVersion: "0.4.0",
            nativeCapabilities: {
              version: 1,
              available: [
                "session-identity",
                "session-messages",
                "session-usage",
                "credential-store",
                "credential-read",
              ],
            },
            instanceId: randomUUID(),
            nativeId,
            cwd: workspace,
          },
          false,
          socketPath,
        ),
      ).toMatchObject({
        status: 409,
        body: { error: "bridge-auto-unavailable", reason: "auto-connect-disabled" },
      });
      expect(existsSync(join(directory, "data", "claude-bridge", "bindings-v1.json"))).toBe(false);
      await connect();
      expect(await live()).toMatchObject({ executionMode: "claude-follower", sendEnabled: true });
    });

    it.each(["auto-pair", "reconnect"] as const)(
      "keeps a managed Project Agent when its original terminal requests %s",
      async (route) => {
        await useStrictOwnership();
        const local = "agentkib-local-owner";
        await connect({ pluginVersion: "0.5.17", handover: true });
        await disconnectTerminalForAdoption();
        const before = await live();
        expect(
          await rpc("claude.managed", {
            operation: "adopt-terminal",
            sessionId,
            deviceId: local,
            requestId: randomUUID(),
            runtimeBootId: before.runtimeBootId,
            expectedRevision: before.revision,
            experimentalEnabled: true,
          }),
        ).toMatchObject({ accepted: true });
        await rpc("claude.managed", { operation: "lead-designate", sessionId, deviceId: local });
        const record = join(directory, "data", "claude-managed", `${sessionId}.json`);
        mockResumedTerminal(record);
        const identity = {
          protocol: snapshot.protocol,
          nativeId,
          cwd: workspace,
          cliVersion: snapshot.cliVersion,
          pluginVersion: snapshot.pluginVersion,
          nativeCapabilities: snapshot.nativeCapabilities,
          clientFeatures: [CLAUDE_BRIDGE_LEASE_REFUSALS_FEATURE],
          instanceId: randomUUID(),
        };
        const response =
          route === "reconnect"
            ? await plugin(CLAUDE_BRIDGE_PATHS.reconnect, {
                ...identity,
                bindingId: binding.bindingId,
              })
            : await plugin(
                CLAUDE_BRIDGE_PATHS.autoPair,
                {
                  ...identity,
                  autoKey: JSON.parse(
                    readFileSync(
                      join(directory, "home", ".agentkib", "claude-bridge", "auto-v1.json"),
                      "utf8",
                    ),
                  ).autoKey,
                },
                false,
              );
        expect(response.status).toBe(409);
        expect(JSON.parse(readFileSync(record, "utf8"))).toMatchObject({ released: false });
        expect(await live()).toMatchObject({ executionMode: "claude-managed" });
      },
    );

    async function seedLegacyTerminalWorker(runtimeBootId: string) {
      const local = "agentkib-local-owner";
      const lead = await rpc<{ sessionId: string }>("claude.managed", {
        operation: "create",
        workspaceId: "workspace",
        deviceId: local,
        requestId: randomUUID(),
      });
      await rpc("claude.managed", {
        operation: "lead-designate",
        sessionId: lead.sessionId,
        deviceId: local,
      });
      const data = join(directory, "data");
      const registry = new LeadRegistry(data, runtimeBootId);
      registry.registerWorkers(
        lead.sessionId,
        () => [
          {
            id: randomUUID(),
            name: "worker-1",
            agent: "claude-code",
            sessionId,
            workspaceId: "workspace",
            policyId: null,
            title: null,
            createdAt: new Date().toISOString(),
            reportedTurns: [],
            lastReport: null,
          },
        ],
        null,
      );
      return { data, registry };
    }

    it("migrates an old terminal lead explicitly and delivers its undelivered report once", async () => {
      const local = "agentkib-local-owner";
      const data = join(directory, "data");
      const reportText = "Synthetic terminal backlog";
      const cli = installScriptedCli("ak-legacy-lead-migrate-");
      cli.setPlan({ lifecycle: true });
      await connect({ pluginVersion: "0.5.17", handover: true });
      expect(
        await plugin(CLAUDE_BRIDGE_PATHS.commands, {
          ...lease(),
          afterCommandId: null,
          waitMs: 0,
          leadTools: true,
        }),
      ).toMatchObject({ status: 200 });
      const changed = vi.spyOn(ClaudeBridge.prototype, "leadChanged");
      await rpc("claude.managed", { operation: "lead-designate", sessionId, deviceId: local });
      const bridge = changed.mock.contexts[0] as ClaudeBridge;
      const report = randomUUID();
      expect(bridge.queueReport(sessionId, reportText, report)).toBe(false);
      const originalLead = new LeadRegistry(data, (await live()).runtimeBootId).get(sessionId);
      await disconnectTerminalForAdoption();
      await useStrictOwnership();
      const before = await live();
      const state = new ClaudeHostStateStore(data, before.runtimeBootId);
      const adoption = {
        operation: "adopt-terminal",
        sessionId,
        requestId: randomUUID(),
        deviceId: local,
        runtimeBootId: before.runtimeBootId,
        expectedRevision: before.revision,
        experimentalEnabled: true,
      };
      expect(
        await rpc("claude.managed", {
          operation: "capabilities",
          sessionId,
          experimentalEnabled: true,
        }),
      ).toMatchObject({ features: { "adopt-terminal": { available: true } } });
      expect(state.peek(sessionId)?.work ?? []).toEqual([]);
      const adopted = await rpc("claude.managed", adoption);
      expect(adopted).toMatchObject({ accepted: true });
      expect(await rpc("claude.managed", adoption)).toEqual(adopted);
      expect(new LeadRegistry(data, before.runtimeBootId).get(sessionId)).toMatchObject({
        deviceId: originalLead!.deviceId,
        createdAt: originalLead!.createdAt,
        scope: originalLead!.scope,
        lanes: originalLead!.lanes,
      });
      expect(state.read(sessionId).work).toEqual([
        expect.objectContaining({ kind: "report", deviceId: local, workerReportIds: [report] }),
      ]);
      const delivered = Promise.withResolvers<void>();
      const complete = ClaudeHostStateStore.prototype.complete;
      const observer = vi
        .spyOn(ClaudeHostStateStore.prototype, "complete")
        .mockImplementation(function (this: ClaudeHostStateStore, ...args) {
          const result = complete.apply(this, args);
          if (args[0] === sessionId && args[2].success) delivered.resolve();
          return result;
        });
      try {
        await tickScheduler();
        await awaitBridgeEvent(delivered.promise, "legacy lead report delivery");
        await useStrictOwnership();
        const replay = await rpc("claude.managed", adoption);
        expect(replay).toEqual(adopted);
        expect((await live()).executionMode).toBe("claude-managed");
        expect(
          new ClaudeHostStateStore(data, (await live()).runtimeBootId).read(sessionId).work,
        ).not.toContainEqual(
          expect.objectContaining({ status: "pending", workerReportIds: [report] }),
        );
        expect(cli.frames().filter(({ args }) => Array.isArray(args))).toEqual([
          expect.objectContaining({ args: expect.arrayContaining([`--resume=${nativeId}`]) }),
        ]);
        expect(
          JSON.parse(readFileSync(join(data, "claude-managed", `${sessionId}.json`), "utf8")),
        ).toMatchObject({ nativeId, released: false });
        expect(
          cli
            .frames()
            .filter(({ type }) => type === "user")
            .map(({ message }) => message.content),
        ).toEqual([reportText]);
      } finally {
        observer.mockRestore();
      }
    });

    it("does not automatically adopt a legacy Claude Worker after its terminal exits", async () => {
      await useStrictOwnership();
      await connect({ pluginVersion: "0.5.17", handover: true });
      const { data, registry } = await seedLegacyTerminalWorker((await live()).runtimeBootId);
      await disconnectTerminalForAdoption();
      const adopt = vi.spyOn(ClaudeManagedReadOwner.prototype, "adoptTerminal");
      expect(
        await rpc(RUNTIME_METHODS.sessionRequest, {
          host: { request: { operation: "observe-worker", sessionId } },
        }),
      ).toBe(false);
      expect(adopt).not.toHaveBeenCalled();
      expect(existsSync(join(data, "claude-managed", `${sessionId}.json`))).toBe(false);
      expect(registry.leadOfLane(sessionId)?.lane.sessionId).toBe(sessionId);
    });

    it("rechecks a legacy terminal role before offering an already claimed command", async () => {
      await useStrictOwnership();
      await connect({ pluginVersion: "0.5.17", handover: true });
      const before = await live();
      const requestId = randomUUID();
      const operation = {
        sessionId,
        bootId,
        requestId,
        expectedRevision: before.revision,
        text: "Refuse before offering the command to the terminal",
      };
      const prepared = Promise.withResolvers<void>();
      const claim = ledger.claimManagedCommand;
      const observer = vi.spyOn(ledger, "claimManagedCommand").mockImplementation((...args) => {
        const result = claim(...args);
        if (args[1] === requestId) prepared.resolve();
        return result;
      });
      const request = http("/send", operation);
      const dataDir = join(directory, "data");
      try {
        await awaitBridgeEvent(prepared.promise, "terminal input receipt claim");
        expect(readPendingManagedCommands(dataDir, sessionId)).toMatchObject([
          { requestId, phase: "prepared" },
        ]);
      } finally {
        observer.mockRestore();
      }
      await seedLegacyTerminalWorker(before.runtimeBootId);
      expect(await commands()).toEqual([]);
      const refusal = {
        controlOutcome: "not-dispatched",
        reason: REMOTE_ERROR_CODES.claudeOwnerBusy,
      };
      expect(await request).toMatchObject({
        status: 409,
        body: { controlOutcome: "not-dispatched", error: REMOTE_ERROR_CODES.claudeOwnerBusy },
      });
      expect(await rpc(RUNTIME_METHODS.controlReceipt, { requestId, deviceId })).toMatchObject({
        status: "not-dispatched",
        ack: refusal,
      });
      const blocked = await live();
      expect(blocked).toMatchObject({ sendEnabled: false });
      const local = "agentkib-local-owner";
      const nextId = randomUUID();
      const fields = {
        operation: "send",
        sessionId,
        requestId: nextId,
        deviceId: local,
        runtimeBootId: blocked.runtimeBootId,
        expectedRevision: blocked.revision,
        experimentalEnabled: true,
        text: "Refuse the legacy terminal path at admission too",
      };
      const firstRefusal = await rpc("claude.managed", fields);
      expect(firstRefusal).toMatchObject(refusal);
      expect(await rpc("claude.managed", fields)).toEqual(firstRefusal);
      expect(
        await rpc(RUNTIME_METHODS.controlReceipt, { requestId: nextId, deviceId: local }),
      ).toMatchObject({ status: "not-dispatched", ack: refusal });
      expect(received).toEqual([]);
    });

    it.each(["automatic", "missing provenance"] as const)(
      "requires explicit pairing after restart for an old %s terminal binding",
      async (provenance) => {
        await useStrictOwnership();
        await connect({ pluginVersion: "0.5.17", handover: true });
        await disconnectTerminalForAdoption();
        const dataDir = join(directory, "data");
        const registryPath = join(dataDir, "claude-bridge", "bindings-v1.json");
        const provenancePath = join(dataDir, "claude-bridge", "auto-v1.json");
        const registryBefore = readFileSync(registryPath, "utf8");
        const environment = backend.environment;
        await backend.close();
        if (provenance === "automatic") {
          const stored = JSON.parse(readFileSync(provenancePath, "utf8"));
          writeFileSync(
            provenancePath,
            JSON.stringify({ ...stored, autoBindings: [binding.bindingId] }),
          );
        } else rmSync(provenancePath);
        backend = new TypeScriptBackend(environment);
        await startAndAwaitDiscovery(() => rpc("backend.initialize", { dataDir }));

        expect(
          await plugin(CLAUDE_BRIDGE_PATHS.reconnect, {
            protocol: snapshot.protocol,
            nativeId,
            cwd: workspace,
            cliVersion: snapshot.cliVersion,
            pluginVersion: snapshot.pluginVersion,
            nativeCapabilities: snapshot.nativeCapabilities,
            instanceId: randomUUID(),
            bindingId: binding.bindingId,
          }),
        ).toMatchObject({
          status: 409,
          body: { error: "bridge-lease-expired", reason: "auto-connect-disabled" },
        });
        expect(readFileSync(registryPath, "utf8")).toBe(registryBefore);
        expect(existsSync(binding.credentialPath)).toBe(true);
        expect(
          await rpc("claude.managed", {
            operation: "bridge-status",
            sessionId,
            deviceId: "agentkib-local-owner",
          }),
        ).toMatchObject({ connected: false, hasBinding: true });
      },
    );

    it("still lets an ordinary Claude conversation explicitly return to its terminal", async () => {
      await useStrictOwnership();
      await connect({ pluginVersion: "0.5.17", handover: true });
      await disconnectTerminalForAdoption();
      const control = async (operation: "adopt-terminal" | "release") => {
        const before = await live();
        return rpc("claude.managed", {
          operation,
          sessionId,
          deviceId: "agentkib-local-owner",
          requestId: randomUUID(),
          runtimeBootId: before.runtimeBootId,
          expectedRevision: before.revision,
          ...(operation === "adopt-terminal" && { experimentalEnabled: true }),
        });
      };
      expect(await control("adopt-terminal")).toMatchObject({ accepted: true });
      expect(await control("release")).toMatchObject({ accepted: true, completed: true });
      const record = join(directory, "data", "claude-managed", `${sessionId}.json`);
      expect(JSON.parse(readFileSync(record, "utf8"))).toMatchObject({
        released: true,
        terminalReturn: "manual",
      });
      const released = await live();
      const original = readFileSync(source, "utf8");
      expect(
        await rpc("claude.managed", {
          operation: "delete",
          sessionId,
          deviceId: "agentkib-local-owner",
          requestId: randomUUID(),
          runtimeBootId: released.runtimeBootId,
          expectedRevision: released.revision,
          experimentalEnabled: true,
        }),
      ).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
      expect(readFileSync(source, "utf8")).toBe(original);
      mockResumedTerminal(record);
      const reconnected = await plugin<ClaudeBridgeConnection>(CLAUDE_BRIDGE_PATHS.reconnect, {
        protocol: snapshot.protocol,
        nativeId,
        cwd: workspace,
        cliVersion: snapshot.cliVersion,
        pluginVersion: snapshot.pluginVersion,
        nativeCapabilities: snapshot.nativeCapabilities,
        clientFeatures: [CLAUDE_BRIDGE_LEASE_REFUSALS_FEATURE],
        bindingId: binding.bindingId,
        instanceId: randomUUID(),
      });
      expect(reconnected.status).toBe(200);
      expect(reconnected.body.leaseId).not.toBe(binding.leaseId);
    });

    it("does not start an idle external Claude history on its original thread", async () => {
      await useStrictOwnership();
      const cli = installScriptedCli("ak-claude-external-history-");
      cli.setPlan({ lifecycle: true });
      appendEndedTerminalHistory("plan");
      const original = readFileSync(source, "utf8");
      const before = await live();
      const history = await http<{ events: Array<{ content?: string }> }>(
        `/events?sessionId=${sessionId}`,
      );
      expect(history.status).toBe(200);
      expect(history.body.events.map(({ content }) => content)).toContain(
        "Synthetic original history",
      );
      expect(cli.frames().filter((frame) => frame.args)).toEqual([]);
      expect.soft(before.sendEnabled).toBe(false);

      const response = await backend.handleAsync({
        jsonrpc: "2.0",
        id: randomUUID(),
        method: "claude.managed",
        params: {
          operation: "send",
          sessionId,
          deviceId: "agentkib-local-owner",
          requestId: randomUUID(),
          runtimeBootId: before.runtimeBootId,
          expectedRevision: before.revision,
          experimentalEnabled: true,
          text: "Never start the original thread",
        },
      });
      if (!response.error)
        expect(response.result).toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
        });
      expect(cli.frames().filter((frame) => frame.args)).toEqual([]);
      expect(
        await rpc("claude.managed", {
          operation: "capabilities",
          sessionId,
          experimentalEnabled: true,
        }),
      ).toMatchObject({ features: { delete: { available: false } } });
      expect(
        await rpc("claude.managed", {
          operation: "delete",
          sessionId,
          deviceId: "agentkib-local-owner",
          requestId: randomUUID(),
          runtimeBootId: before.runtimeBootId,
          expectedRevision: before.revision,
          experimentalEnabled: true,
        }),
      ).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
      expect(readFileSync(source, "utf8")).toBe(original);
    });

    it("refuses an ordinary Claude handback while its host queue has pending input", async () => {
      await useStrictOwnership();
      const local = "agentkib-local-owner";
      const managed = await rpc<{ sessionId: string }>("claude.managed", {
        operation: "create",
        workspaceId: "workspace",
        deviceId: local,
        requestId: randomUUID(),
      });
      const request = async (operation: string, extra: Record<string, unknown> = {}) => {
        const before = await rpc<LiveState>("claude.managed", {
          operation: "live",
          sessionId: managed.sessionId,
          experimentalEnabled: true,
        });
        return rpc("claude.managed", {
          operation,
          sessionId: managed.sessionId,
          deviceId: local,
          requestId: randomUUID(),
          runtimeBootId: before.runtimeBootId,
          expectedRevision: before.revision,
          ...(operation === "queue-add" && { experimentalEnabled: true }),
          ...extra,
        });
      };
      const queued = (await request("queue-add", { text: "Keep this pending" })) as {
        queuedSubmission: { id: string };
      };
      expect(queued).toMatchObject({
        accepted: true,
      });
      const data = join(directory, "data");
      const host = new ClaudeHostStateStore(data, (await live()).runtimeBootId);
      expect(host.peek(managed.sessionId)?.work).toMatchObject([
        { status: "pending", input: "Keep this pending" },
      ]);
      expect(
        await rpc("claude.managed", {
          operation: "capabilities",
          sessionId: managed.sessionId,
          experimentalEnabled: true,
        }),
      ).toMatchObject({
        features: { release: { available: false, reason: REMOTE_ERROR_CODES.hostQueuePending } },
      });
      const before = await rpc<LiveState>("claude.managed", {
        operation: "live",
        sessionId: managed.sessionId,
        experimentalEnabled: true,
      });
      const requestId = randomUUID();
      const fields = {
        requestId,
        expectedRevision: before.revision,
        runtimeBootId: before.runtimeBootId,
      };
      const refusal = {
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: REMOTE_ERROR_CODES.hostQueuePending,
      };
      const webRequestId = randomUUID();
      const webRelease = {
        agent: "claude-code",
        sessionId: managed.sessionId,
        bootId,
        expectedRevision: before.revision,
        requestId: webRequestId,
      };
      expect(await http("/managed/release", webRelease)).toMatchObject({
        status: 409,
        body: { error: REMOTE_ERROR_CODES.hostQueuePending, controlOutcome: "not-dispatched" },
      });
      expect(await http(`/requests/${webRequestId}`)).toMatchObject({
        body: { found: true, status: "not-dispatched" },
      });
      const refused = await request("release", fields);
      expect(refused).toMatchObject(refusal);
      expect(
        await rpc(RUNTIME_METHODS.controlReceipt, { requestId, deviceId: local }),
      ).toMatchObject({ found: true, status: "not-dispatched", ack: refusal });
      expect(host.peek(managed.sessionId)?.work).toMatchObject([
        { status: "pending", input: "Keep this pending" },
      ]);
      const record = join(data, "claude-managed", `${managed.sessionId}.json`);
      expect(JSON.parse(readFileSync(record, "utf8"))).toMatchObject({ released: false });
      expect(
        await request("queue-delete", {
          queuedSubmissionId: queued.queuedSubmission.id,
          experimentalEnabled: true,
        }),
      ).toMatchObject({ accepted: true });
      expect(await request("release", fields)).toEqual(refused);
      expect(await request("release")).toMatchObject({ accepted: true });
    });

    it("stops the managed CLI when the terminal takes the native lock without handing off", async () => {
      await useStrictOwnership();
      const cli = installScriptedCli("ak-claude-active-handback-");
      cli.setPlan({ noResult: true, lifecycle: true });
      const local = "agentkib-local-owner";
      await connect({ pluginVersion: "0.5.17", handover: true });
      await disconnectTerminalForAdoption();
      const before = await live();
      expect(
        await rpc("claude.managed", {
          operation: "adopt-terminal",
          sessionId,
          deviceId: local,
          requestId: randomUUID(),
          runtimeBootId: before.runtimeBootId,
          expectedRevision: before.revision,
          experimentalEnabled: true,
        }),
      ).toMatchObject({ accepted: true });
      const adopted = await live();
      const turnId = randomUUID();
      expect(
        await rpc("claude.managed", {
          operation: "send",
          sessionId,
          deviceId: local,
          requestId: turnId,
          runtimeBootId: adopted.runtimeBootId,
          expectedRevision: adopted.revision,
          experimentalEnabled: true,
          text: "A managed turn held open until the terminal resumes",
        }),
      ).toMatchObject({ accepted: true });
      expect(await live()).toMatchObject({ status: "running", turnId });

      const managedRecord = join(directory, "data", "claude-managed", `${sessionId}.json`);
      mockResumedTerminal(managedRecord);
      const check = ClaudeSessionOwnerProbe.prototype.check;
      const owner = vi
        .spyOn(ClaudeSessionOwnerProbe.prototype, "check")
        .mockImplementation(function (this: ClaudeSessionOwnerProbe, id, ...rest) {
          return id === nativeId
            ? Promise.resolve({ kind: "interactive", pid: process.pid, source: "registry" })
            : check.call(this, id, ...rest);
        });
      const runnerEnd = Promise.withResolvers<void>();
      const saved = Promise.withResolvers<void>();
      const write = managedRecords.writeClaudeRecord;
      const observer = vi
        .spyOn(managedRecords, "writeClaudeRecord")
        .mockImplementation((...args) => {
          const written = write(...args);
          const [, record] = args;
          if (
            record.id === sessionId &&
            record.snapshot.status === "idle" &&
            record.snapshot.lastOutcome === "cancelled"
          )
            saved.resolve();
          return written;
        });
      onTestFinished(() => observer.mockRestore());
      const shutdown = ClaudeManagedRunnerProcess.prototype.shutdown;
      vi.spyOn(ClaudeManagedRunnerProcess.prototype, "shutdown").mockImplementation(
        async function (this: ClaudeManagedRunnerProcess) {
          const pid = this.processId;
          expect(pid).toBeTypeOf("number");
          await shutdown.call(this);
          expect(processAlive(pid!)).toBe(false);
          runnerEnd.resolve();
        },
      );
      const resumed = await plugin<ClaudeBridgeConnection>(CLAUDE_BRIDGE_PATHS.reconnect, {
        protocol: snapshot.protocol,
        cliVersion: snapshot.cliVersion,
        pluginVersion: snapshot.pluginVersion,
        nativeCapabilities: snapshot.nativeCapabilities,
        clientFeatures: [CLAUDE_BRIDGE_LEASE_REFUSALS_FEATURE],
        nativeId,
        cwd: workspace,
        bindingId: binding.bindingId,
        instanceId: randomUUID(),
      });
      expect(resumed.status).toBe(409);
      try {
        await awaitBridgeEvent(runnerEnd.promise, "managed CLI exit under an external lock");
        await awaitBridgeEvent(saved.promise, "persisted cancelled turn");
        expect(JSON.parse(readFileSync(managedRecord, "utf8"))).toMatchObject({
          released: false,
          snapshot: { status: "idle", lastOutcome: "cancelled" },
        });
        expect(
          new ClaudeHostStateStore(join(directory, "data"), before.runtimeBootId).peek(sessionId),
        ).toMatchObject({ paused: true, reason: "owner-opened-elsewhere" });
      } finally {
        owner.mockRestore();
      }
    });

    it.each([false, true])(
      "checks a disconnected lead with pending reports without opening its view (manual release: %s)",
      async (manual) => {
        const cli = installScriptedCli("ak-claude-unopened-lead-return-");
        cli.setPlan({ lifecycle: true });
        const data = join(directory, "data");
        const file = join(data, "claude-managed", `${sessionId}.json`);
        const deviceId = "agentkib-local-owner";
        const manage = <T>(operation: string, fields: Record<string, unknown> = {}) =>
          rpc<T>("claude.managed", { sessionId, operation, deviceId, ...fields });
        const ownership = async (operation: string) => {
          const current = await live();
          return manage(operation, {
            requestId: randomUUID(),
            runtimeBootId: current.runtimeBootId,
            expectedRevision: current.revision,
            ...(operation === "adopt-terminal" && { experimentalEnabled: true }),
          });
        };
        await connect({ pluginVersion: "0.5.17", handover: true });
        await disconnectTerminalForAdoption();
        expect(await ownership("adopt-terminal")).toMatchObject({ accepted: true });
        const worker = await rpc<{ sessionId: string }>("claude.managed", {
          operation: "create",
          deviceId,
          workspaceId: "workspace",
          requestId: randomUUID(),
        });
        expect(await manage("lead-assign-workers", { workers: [worker.sessionId] })).toMatchObject({
          lead: { workers: [{ sessionId: worker.sessionId }] },
        });

        if (manual) {
          expect(await ownership("release")).toMatchObject({ accepted: true });
        } else {
          const resumedInstance = randomUUID();
          const owner = mockResumedTerminal(file);
          try {
            const resumed = await plugin<ClaudeBridgeConnection>(CLAUDE_BRIDGE_PATHS.reconnect, {
              protocol: snapshot.protocol,
              nativeId,
              cwd: workspace,
              cliVersion: snapshot.cliVersion,
              pluginVersion: snapshot.pluginVersion,
              nativeCapabilities: snapshot.nativeCapabilities,
              clientFeatures: [CLAUDE_BRIDGE_LEASE_REFUSALS_FEATURE],
              instanceId: resumedInstance,
              bindingId: binding.bindingId,
            });
            expect(resumed.status, JSON.stringify(resumed.body)).toBe(200);
            binding = resumed.body;
            instanceId = resumedInstance;
            seq = 0;
            await events({ type: "snapshot", snapshot: { ...snapshot, instanceId } });
          } finally {
            owner.mockRestore();
          }
          await events({ type: "invalidated", reason: "native-session-ended", revision: 2 });
        }

        const environment = backend.environment;
        await backend.closeAsync();
        const capture = Promise.withResolvers<OrchestrationService>();
        const overview = OrchestrationService.prototype.overview;
        const wrap = vi
          .spyOn(OrchestrationService.prototype, "overview")
          .mockImplementation(function (this: OrchestrationService, ...args) {
            capture.resolve(this);
            return overview.apply(this, args);
          });
        backend = new TypeScriptBackend(environment, () => {});
        await rpc("backend.initialize", { dataDir: data });
        await manage("lead-status");
        const orchestration = await capture.promise;
        wrap.mockRestore();

        const host = new ClaudeHostStateStore(data, (await live()).runtimeBootId);
        const reportText = "The Worker completed its synthetic report";
        const reportId = randomUUID();
        await orchestration.sendReport(sessionId, deviceId, reportText, undefined, reportId);
        expect(orchestration.queuedReports(sessionId)).toBe(1);

        let pendingText: string | undefined;
        if (manual) {
          pendingText = "Keep this queued original input paused";
          const id = randomUUID();
          const objective = "Keep the original goal paused";
          host.update(sessionId, (state) => {
            state.work.push({
              id,
              requestId: id,
              deviceId,
              originDeviceId: deviceId,
              kind: "queue",
              status: "pending",
              input: pendingText,
              requiresAttachments: false,
              createdAt: new Date().toISOString(),
              report: null,
              usage: null,
            });
            state.goal = {
              id: randomUUID(),
              generation: randomUUID(),
              objective,
              status: "paused",
              reason: "released",
              deviceId,
              tokenBudget: null,
              tokensUsed: 0,
              lastReport: null,
            };
          });
        }

        for (let scan = 0; scan < 5; scan++) {
          await orchestration.catchUp();
          await tickScheduler();
        }
        const native = cli.frames().filter(({ type }) => type === "user");
        const record = JSON.parse(readFileSync(file, "utf8"));
        if (manual) {
          expect(record).toMatchObject({ released: true, terminalReturn: "manual" });
          expect(host.peek(sessionId)).toMatchObject({
            paused: true,
            reason: "released",
            work: [{ status: "pending", input: pendingText }],
            goal: { status: "paused", reason: "released" },
          });
          expect(orchestration.queuedReports(sessionId)).toBe(1);
          expect(native).toEqual([]);
        } else {
          expect(record).toMatchObject({ released: false, adopted: true });
          expect(record).not.toHaveProperty("terminalReturn");
          expect(native.map(({ message }) => message.content)).toEqual([reportText]);
          expect(orchestration.queuedReports(sessionId)).toBe(0);
        }
      },
    );

    it("settles an abandoned remote takeover after startup without a subscriber", async () => {
      const deviceId = "agentkib-local-owner";
      await connect({ pluginVersion: "0.5.17", handover: true });
      await disconnectTerminalForAdoption();
      const dataDir = join(directory, "data");
      const { runtimeBootId } = await live();
      const requestId = randomUUID();
      claimManagedCommand(dataDir, requestId, sessionId, requestId, deviceId, {
        operation: "handover-terminal",
        executionMode: "claude-follower",
        workspaceId: "workspace",
        bindingId: binding.bindingId,
        nativeId,
        runtimeBootId,
      });
      dispatchManagedCommand(dataDir, requestId);
      const resolved = Promise.withResolvers<void>();
      const unsubscribe = observeManagedCommandResolutions(dataDir, (id) => {
        if (id === requestId) resolved.resolve();
      });
      try {
        const environment = backend.environment;
        await backend.close();
        backend = new TypeScriptBackend(environment);
        await rpc("backend.initialize", { dataDir });
        await resolved.promise;
      } finally {
        unsubscribe();
      }
      expect(await rpc(RUNTIME_METHODS.controlReceipt, { requestId, deviceId })).toMatchObject({
        status: "unknown",
        ack: { accepted: false, completed: false, reason: "control-outcome-unconfirmed" },
      });
      expect(await live()).toMatchObject({ sendEnabled: true });
      expect(readFileSync(source, "utf8")).toBe(sourceBytes);
    }, 20_000);

    it("checks the exact terminal input after the writer exits and restores takeover", async () => {
      await connect({ pluginVersion: "0.5.17", handover: true });
      const previous = await live();
      const requestId = randomUUID();
      const dataDir = join(directory, "data");
      const text = "Message recorded by the terminal before exit";
      const pendingCommands = commands(2_000);
      const sent = http("/send", {
        sessionId,
        bootId,
        requestId,
        expectedRevision: previous.revision,
        text,
      });
      const [command] = await pendingCommands;
      expect(command).toMatchObject({ kind: "send", requestId, text });
      expect(
        await plugin(CLAUDE_BRIDGE_PATHS.results, {
          ...lease(),
          commandId: command!.commandId,
          status: "unknown",
          revision: 1,
        }),
      ).toMatchObject({ status: 200 });
      expect((await sent).body).toMatchObject({ controlOutcome: "unknown" });
      const resolved = Promise.withResolvers<void>();
      const unsubscribe = observeManagedCommandResolutions(dataDir, (id) => {
        if (id === requestId) resolved.resolve();
      });
      try {
        await disconnectTerminalForAdoption();
        sourceBytes +=
          JSON.stringify({
            type: "user",
            uuid: randomUUID(),
            sessionId: nativeId,
            entrypoint: "cli",
            cwd: workspace,
            message: { role: "user", content: text },
          }) + "\n";
        writeFileSync(source, sourceBytes);
        await live();
        await resolved.promise;
        expect(await rpc(RUNTIME_METHODS.controlReceipt, { requestId, deviceId })).toMatchObject({
          status: "accepted",
          completionObserved: false,
        });
        expect(await live()).toMatchObject({ sendEnabled: true });
        expect(received).toHaveLength(1);
        expect(readFileSync(source, "utf8")).toBe(sourceBytes);
      } finally {
        unsubscribe();
      }
    }, 20_000);

    it("publishes a quiet delegated turn after terminal release, restart and a window send", async () => {
      const cli = installScriptedCli("ak-claude-live-after-restart-");
      cli.setPlan({ lifecycle: true });
      const deviceId = "agentkib-local-owner";
      const dataDir = join(directory, "data");
      const manage = <T>(operation: string, fields: Record<string, unknown> = {}) =>
        rpc<T>("claude.managed", { sessionId, operation, deviceId, ...fields });
      const liveState = (id = sessionId) =>
        manage<LiveState>("live", { sessionId: id, experimentalEnabled: true });
      const control = async (operation: string, fields: Record<string, unknown> = {}) => {
        const before = await liveState(String(fields.sessionId ?? sessionId));
        return manage(operation, {
          requestId: randomUUID(),
          runtimeBootId: before.runtimeBootId,
          expectedRevision: before.revision,
          ...(operation !== "release" && { experimentalEnabled: true }),
          ...fields,
        });
      };
      await connect({ pluginVersion: "0.5.17", handover: true });
      await disconnectTerminalForAdoption();
      expect(await control("adopt-terminal")).toMatchObject({ accepted: true });
      expect(await control("release")).toMatchObject({ accepted: true, completed: true });
      const previousBoot = (await liveState()).runtimeBootId;
      const environment = backend.environment;
      await backend.close();
      let probe!: Parameters<ClaudeAutomaticReconciliation["start"]>[0];
      const startReconciliation = ClaudeAutomaticReconciliation.prototype.start;
      vi.spyOn(ClaudeAutomaticReconciliation.prototype, "start").mockImplementationOnce(function (
        this: ClaudeAutomaticReconciliation,
        ...args
      ) {
        [probe] = args;
        startReconciliation.apply(this, args);
      });
      backend = new TypeScriptBackend(environment, (method, params) => {
        hub.notification(method, params);
        if (method === SESSION_EVENT_NOTIFICATION) onSessionEvent?.(params as SessionStreamEvent);
      });
      await rpc("backend.initialize", { dataDir });
      expect((await liveState()).runtimeBootId).not.toBe(previousBoot);

      const desktop = await rpc<SessionSubscription>(RUNTIME_METHODS.sessionsSubscribe, {
        sessionId,
      });
      const firstTurn = randomUUID();
      const completed = Promise.withResolvers<void>();
      const events: SessionStreamEvent[] = [];
      onSessionEvent = (event) => {
        if (event.type === "state" && event.subscriptionId === desktop.subscriptionId) {
          events.push(event);
          if (event.payload.turnId === firstTurn && event.payload.lastOutcome === "succeeded")
            completed.resolve();
        }
      };
      expect(
        await control("send", { requestId: firstTurn, text: "Continue from the window" }),
      ).toMatchObject({ accepted: true });
      await completed.promise;
      const { sessionId: lead } = await rpc<{ sessionId: string }>("claude.managed", {
        operation: "create",
        deviceId,
        workspaceId: "workspace",
        requestId: randomUUID(),
      });
      expect(
        await manage("lead-assign-workers", { sessionId: lead, workers: [sessionId] }),
      ).toMatchObject({ lead: { workers: [{ name: "worker-1", sessionId }] } });
      expect(
        await control("send", { sessionId: lead, text: "Start the lead's Worker tools" }),
      ).toMatchObject({ accepted: true });

      const args = cli.frames().find(({ args }) => args?.includes("--mcp-config"))!.args;
      const config = JSON.parse(readFileSync(args[args.indexOf("--mcp-config") + 1], "utf8"));
      const requireBackend = createRequire(
        new URL("../../../packages/backend/package.json", import.meta.url),
      );
      const { Client } = requireBackend("@modelcontextprotocol/sdk/client/index.js");
      const { StreamableHTTPClientTransport } = requireBackend(
        "@modelcontextprotocol/sdk/client/streamableHttp.js",
      );
      const client = new Client({ name: "synthetic-lead", version: "1.0.0" });
      const mobile = await pairLanFixture();
      const abort = new AbortController();
      onTestFinished(() => abort.abort());
      try {
        await client.connect(
          new StreamableHTTPClientTransport(new URL(config.mcpServers.agentkib_workers.url)),
        );
        const stream = `/stream?sessionId=${sessionId}&protocolVersion=${CONVERSATION_PROTOCOL_VERSION}`;
        const paired = await fetch(`http://127.0.0.1:${port}/api/web/v1${stream}`, {
          headers: { Cookie: cookie },
          signal: abort.signal,
        });
        expect(paired.status).toBe(200);
        const phone = await mobile(stream, { signal: abort.signal });
        expect(phone.statusCode).toBe(200);
        const readers: AsyncIterable<Uint8Array>[] = [paired.body!, phone];
        const catalog = await rpc<SessionSubscription>(RUNTIME_METHODS.sessionsSubscribe, {
          sessionId: "",
        });
        expect(catalog.events[0]?.payload.live).toMatchObject({
          sessions: expect.arrayContaining([expect.objectContaining({ id: sessionId })]),
        });
        const sidebar = vi.spyOn(SessionStreamHub.prototype, "catalogContinuation");
        // The accepted write is the last native progress. No model or lifecycle frame follows.
        cli.setPlan({ noResult: true });
        const from = events.length;
        const publication = vi.spyOn(SessionStreamHub.prototype, "publish");
        const inputWritten = Promise.withResolvers<string>();
        const dispatchContinues = Promise.withResolvers<void>();
        const runnerSend = ClaudeManagedRunnerProcess.prototype.send;
        vi.spyOn(ClaudeManagedRunnerProcess.prototype, "send").mockImplementationOnce(
          async function (this: ClaudeManagedRunnerProcess, ...args) {
            await runnerSend.apply(this, args);
            inputWritten.resolve(args[2]);
            await dispatchContinues.promise;
          },
        );
        const delegation = client.callTool({
          name: "worker_send",
          arguments: { worker: "worker-1", text: "Quiet delegated turn" },
        });
        try {
          const written = await Promise.race([
            inputWritten.promise,
            delegation.then(() => {
              throw new Error("Delegation settled before writing to the runner");
            }),
          ]);
          const pending = () => readPendingManagedCommands(dataDir, sessionId);
          expect(pending()).toMatchObject([{ requestId: written, phase: "dispatched" }]);
          expect(await probe(sessionId, true)).toBe(false);
          expect(pending()).toMatchObject([{ requestId: written, phase: "dispatched" }]);
          expect(publication).not.toHaveBeenCalledWith(
            sessionId,
            "state",
            { reconciliation: { phase: "reconciling" } },
            expect.anything(),
            undefined,
            true,
          );
        } finally {
          dispatchContinues.resolve();
        }
        const result = await delegation;
        const report = JSON.parse(result.content[0].text);
        expect(report).toMatchObject({ accepted: true, operation: "send" });
        expect(readPendingManagedCommands(dataDir, sessionId)).toEqual([]);
        const running = {
          status: "running",
          stopEnabled: true,
          sendEnabled: false,
          reconciliation: null,
        };
        expect(await liveState()).toMatchObject(running);
        expect(publication).toHaveBeenCalledWith(
          sessionId,
          "state",
          expect.objectContaining(running),
          expect.objectContaining(running),
          undefined,
        );
        expect(
          events
            .slice(from)
            .some(
              (event) => event.payload.status === "running" && event.payload.stopEnabled === true,
            ),
        ).toBe(true);
        expect(await live()).toMatchObject(running);
        for (const [transport, reader] of readers.entries()) {
          let buffer = "";
          const decode = new TextDecoder();
          let published = false;
          for await (const chunk of reader) {
            buffer += decode.decode(chunk, { stream: true });
            const frames = buffer.split("\n\n");
            buffer = frames.pop() ?? "";
            published = frames.some((frame) => {
              const data = frame.split("\n").find((line) => line.startsWith("data: "));
              if (!data) return false;
              const event = JSON.parse(data.slice(6)) as SessionStreamEvent;
              if (event.type !== "state" || event.payload.turnId !== report.requestId) return false;
              expect(
                event.payload,
                transport === 0 ? "paired Web frame" : "LAN phone frame",
              ).toMatchObject({ ...running, stopEnabled: transport === 0 });
              return true;
            });
            if (published) break;
          }
          expect(published).toBe(true);
        }
        expect(sidebar).toHaveBeenCalledWith(sessionId, expect.objectContaining(running));
        const { sessions } = await rpc<{ sessions: ConversationSessionSummary[] }>(
          RUNTIME_METHODS.sessionRequest,
          {
            host: { request: { operation: "catalog" } },
          },
        );
        expect(sessions.find((row) => row.id === sessionId)).toMatchObject({
          executionMode: "claude-managed",
          continuation: { status: "running" },
        });
      } finally {
        abort.abort();
        await client.close();
      }
    }, 20_000);

    it("settles a delivered legacy queue item in the first paired live snapshot", async () => {
      const cli = installScriptedCli("ak-claude-legacy-schedule-");
      await connect({ pluginVersion: "0.5.17", handover: true });
      await disconnectTerminalForAdoption();
      const deviceId = "agentkib-local-owner";
      const before = await live();
      expect(
        await rpc("claude.managed", {
          operation: "adopt-terminal",
          sessionId,
          deviceId,
          requestId: randomUUID(),
          runtimeBootId: before.runtimeBootId,
          expectedRevision: before.revision,
          experimentalEnabled: true,
        }),
      ).toMatchObject({ accepted: true });
      expect(await live()).toMatchObject({ status: "idle", reconciliation: null });

      const data = join(directory, "data");
      const host = new ClaudeHostStateStore(data, before.runtimeBootId);
      const requestId = randomUUID();
      const originRequestId = randomUUID();
      claimManagedCommand(data, requestId, sessionId, "legacy-queued-input", deviceId, {
        operation: "send",
        executionMode: "claude-managed",
        workspaceId: "workspace",
      });
      dispatchManagedCommand(data, requestId);
      finishManagedCommand(data, requestId, { accepted: true, completed: true });
      host.update(sessionId, (state) => {
        state.paused = true;
        state.reason = "scheduled-outcome-unknown";
        state.work.push({
          id: randomUUID(),
          requestId,
          originRequestId,
          deviceId,
          originDeviceId: deviceId,
          kind: "queue",
          status: "pending",
          input: "Delivered before restart",
          requiresAttachments: false,
          createdAt: new Date().toISOString(),
          report: null,
          usage: null,
        });
      });
      expect(host.peek(sessionId)).toMatchObject({ paused: true, work: [{ status: "pending" }] });

      const first = await live();
      expect(host.peek(sessionId)).toMatchObject({
        paused: false,
        reason: null,
        settledRequests: [originRequestId],
        work: [{ requestId, status: "succeeded", input: "" }],
      });
      expect(first).toMatchObject({
        status: "idle",
        reconciliation: null,
        schedule: { paused: false },
      });
      expect(await live()).toMatchObject({
        revision: first.revision,
        schedule: first.schedule,
        reconciliation: null,
      });
      expect(cli.frames().filter((entry) => entry.type === "user")).toEqual([]);
    });

    it("keeps cleanup failures unconfirmed on paired live reads and the active stream", async () => {
      const cli = installScriptedCli("ak-claude-cleanup-projection-");
      cli.setPlan({ noResult: true });
      await connect({ pluginVersion: "0.5.17", handover: true });
      await disconnectTerminalForAdoption();

      async function control(operation: string, fields: Record<string, unknown> = {}) {
        const before = await live();
        return rpc("claude.managed", {
          operation,
          sessionId,
          requestId: randomUUID(),
          deviceId: "agentkib-local-owner",
          runtimeBootId: before.runtimeBootId,
          expectedRevision: before.revision,
          experimentalEnabled: true,
          ...fields,
        });
      }
      expect(await control("adopt-terminal")).toMatchObject({ accepted: true });
      const abort = new AbortController();
      onTestFinished(() => abort.abort());
      const stream = await fetch(
        `http://127.0.0.1:${port}/api/web/v1/stream?sessionId=${sessionId}&protocolVersion=${CONVERSATION_PROTOCOL_VERSION}`,
        { headers: { Cookie: cookie }, signal: abort.signal },
      );
      expect(stream.status).toBe(200);
      const chunks = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
      let buffered = "";
      async function stateFrame(status: string) {
        for (;;) {
          const boundary = buffered.indexOf("\n\n");
          if (boundary === -1) {
            const chunk = await chunks.read();
            if (chunk.done) throw new Error(`Stream ended before ${status}`);
            buffered += chunk.value;
            continue;
          }
          const frame = buffered.slice(0, boundary);
          buffered = buffered.slice(boundary + 2);
          const data = frame.split("\n").find((line) => line.startsWith("data: "));
          if (!data) continue;
          const event = JSON.parse(data.slice(6)) as SessionStreamEvent;
          if (event.type === "state" && event.payload.status === status) return event.payload;
        }
      }

      let runner: ClaudeManagedRunnerProcess | undefined;
      const send = ClaudeManagedRunnerProcess.prototype.send;
      vi.spyOn(ClaudeManagedRunnerProcess.prototype, "send").mockImplementationOnce(function (
        this: ClaudeManagedRunnerProcess,
        ...args
      ) {
        runner = this;
        return send.apply(this, args);
      });
      try {
        expect(await control("send", { text: "Keep the synthetic writer running" })).toMatchObject({
          accepted: true,
        });
        const running = { status: "running", stopEnabled: true, reconciliation: null };
        expect(await stateFrame("running")).toMatchObject(running);
        expect(await live()).toMatchObject(running);
        expect(runner?.hasWorker).toBe(true);

        vi.spyOn(MacOwnedProcessTree.prototype, "terminate").mockRejectedValueOnce(
          new Error("fixture owned process tree could not be verified"),
        );
        await expect(runner!.shutdown()).rejects.toThrow("Claude process cleanup unconfirmed");
        expect(runner?.hasWorker).toBe(true);
        const unconfirmed = {
          status: "outcome-unknown",
          sendEnabled: false,
          reconciliation: { phase: "unconfirmed" },
        };
        const frame = await stateFrame("outcome-unknown");
        expect.soft(frame).toMatchObject(unconfirmed);
        expect(await live()).toMatchObject(unconfirmed);
      } finally {
        abort.abort();
        await runner?.shutdown();
      }
    });

    it("opens a cold paired stream and refreshes capabilities while a real reconciliation holds the session", async () => {
      await connect({ pluginVersion: "0.5.17", handover: true });
      await disconnectTerminalForAdoption();
      const before = await live();
      expect(
        await rpc("claude.managed", {
          operation: "adopt-terminal",
          sessionId,
          deviceId: "agentkib-local-owner",
          requestId: randomUUID(),
          runtimeBootId: before.runtimeBootId,
          expectedRevision: before.revision,
          experimentalEnabled: true,
        }),
      ).toMatchObject({ accepted: true });
      const recordPath = join(directory, "data", "claude-managed", `${sessionId}.json`);
      const record = JSON.parse(readFileSync(recordPath, "utf8"));
      record.snapshot = {
        ...record.snapshot,
        status: "outcome-unknown",
        reason: "control-outcome-unconfirmed",
        turnId: randomUUID(),
        turnOrigin: "host",
        sendEnabled: false,
      };

      await rpc(RUNTIME_METHODS.refreshWorkspaceSessions, {
        workspaceId: "workspace",
        force: true,
      });
      const readHistory = vi.spyOn(ClaudeManagedReadOwner.prototype, "events");
      const warm = await rpc<SessionSubscription>(RUNTIME_METHODS.sessionsSubscribe, { sessionId });
      expect(JSON.stringify(warm.events[0]?.payload.items)).toContain("Synthetic original history");
      await rpc(RUNTIME_METHODS.sessionsUnsubscribe, { subscriptionId: warm.subscriptionId });
      expect(readHistory).toHaveBeenCalledTimes(1);
      writeFileSync(recordPath, JSON.stringify(record));
      claimManagedCommand(
        join(directory, "data"),
        record.snapshot.turnId,
        sessionId,
        "synthetic-orphaned-send",
        "agentkib-local-owner",
        {
          operation: "send",
          executionMode: "claude-managed",
          workspaceId: "workspace",
          runtimeBootId: "previous-runtime",
        },
      );
      dispatchManagedCommand(join(directory, "data"), record.snapshot.turnId);
      const refreshSearch = vi.spyOn(HistorySearch.prototype, "refresh");

      let entered!: () => void;
      const probeEntered = new Promise<void>((resolve) => (entered = resolve));
      let release!: () => void;
      const resumeProbe = new Promise<void>((resolve) => (release = resolve));
      let checking = false;
      const publish = SessionStreamHub.prototype.publish;
      vi.spyOn(SessionStreamHub.prototype, "publish").mockImplementation(function (
        this: SessionStreamHub,
        ...args
      ) {
        if (args[0] === sessionId && args[1] === "state")
          checking = (args[2].reconciliation as { phase?: string } | null)?.phase === "reconciling";
        return publish.apply(this, args);
      });
      const probe = ClaudeSessionOwnerProbe.prototype.check;
      vi.spyOn(ClaudeSessionOwnerProbe.prototype, "check").mockImplementation(async function (
        this: ClaudeSessionOwnerProbe,
        ...args
      ) {
        if (!checking || args[0] !== nativeId) return probe.apply(this, args);
        entered();
        await resumeProbe;
        return { kind: "interactive", pid: process.pid, source: "ps" };
      });

      const abort = new AbortController();
      onTestFinished(() => abort.abort());
      const capabilities = () => http(`/managed/capabilities?sessionId=${sessionId}`);
      const attempt = http("/managed/reconcile", {
        agent: "claude-code",
        sessionId,
        bootId,
        requestId: randomUUID(),
      });
      try {
        await Promise.race([
          probeEntered,
          attempt.then((reply) => {
            throw new Error(
              `Reconcile settled before the ownership probe (${reply.status}): ${JSON.stringify(reply.body)}`,
            );
          }),
        ]);
        expect(await capabilities()).toMatchObject({
          status: 200,
          body: { features: { reconcile: { available: false, reason: "reconciling" } } },
        });
        const response = await fetch(
          `http://127.0.0.1:${port}/api/web/v1/stream?sessionId=${sessionId}&protocolVersion=${CONVERSATION_PROTOCOL_VERSION}`,
          { headers: { Cookie: cookie }, signal: abort.signal },
        );
        expect(response.status).toBe(200);
        const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = "";
        async function nextEvent(match: (event: SessionStreamEvent) => boolean) {
          for (;;) {
            const boundary = buffer.indexOf("\n\n");
            if (boundary < 0) {
              const chunk = await reader.read();
              if (chunk.done) throw new Error("Paired stream ended before the expected update");
              buffer += chunk.value;
              continue;
            }
            const frame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            if (!frame.includes("event: session-event\n")) continue;
            const data = frame.split("\n").find((line) => line.startsWith("data: "));
            const event = JSON.parse(data!.slice(6)) as SessionStreamEvent;
            if (match(event)) return event;
          }
        }
        const initial = await nextEvent((event) => event.type === "snapshot");
        expect(initial.payload).toMatchObject({
          live: { reconciliation: { phase: "reconciling" }, sendEnabled: true },
          items: [],
          replaceItems: false,
        });

        release();
        const failed = { phase: "unconfirmed" };
        expect(await attempt).toMatchObject({
          status: 200,
          body: { reconciled: false, live: { reconciliation: failed } },
        });
        expect(await nextEvent((event) => event.type === "state")).toMatchObject({
          payload: { reconciliation: failed },
        });
        await nextEvent(
          (event) =>
            event.type === "invalidate" &&
            Array.isArray(event.payload.domains) &&
            event.payload.domains.includes("capabilities"),
        );
        expect(await capabilities()).toMatchObject({
          status: 200,
          body: { features: { reconcile: { available: true } } },
        });
        expect(await live()).toMatchObject({
          reconciliation: failed,
          settings: { applicationStatus: "pending" },
        });
        const history = await nextEvent(
          (event) =>
            event.type === "snapshot" &&
            Array.isArray(event.payload.items) &&
            event.payload.items.length > 0,
        );
        expect(JSON.stringify(history.payload.items)).toContain("Synthetic original history");
        expect(readHistory).toHaveBeenCalledTimes(1);
        expect(refreshSearch).not.toHaveBeenCalledWith(sessionId);
      } finally {
        release();
        await attempt.catch(() => undefined);
        abort.abort();
      }
    });

    it("keeps a transferred session managed despite its old binding and restores its terminal eligibility on reconnect", async () => {
      const local = "agentkib-local-owner";
      const claude = <T>(operation: string, fields: Record<string, unknown> = {}) =>
        rpc<T>("claude.managed", { operation, deviceId: local, ...fields });
      const { sessionId: lead } = await claude<{ sessionId: string }>("create", {
        workspaceId: "workspace",
        requestId: randomUUID(),
      });
      const assignment = () =>
        claude("lead-assignment-options", { sessionId: lead, candidateIds: [sessionId] });
      const capabilities = () =>
        http(`/managed/capabilities?sessionId=${sessionId}&agent=claude-code`);
      const settings = () => http(`/managed/settings?sessionId=${sessionId}`);
      const reconcile = (requestId = randomUUID()) => claude("reconcile", { sessionId, requestId });
      const catalogRow = async () => {
        const { sessions } = await rpc<{ sessions: ConversationSessionSummary[] }>(
          RUNTIME_METHODS.sessionRequest,
          { host: { request: { operation: "catalog" } } },
        );
        return sessions.find((row) => row.id === sessionId);
      };
      const unconfirmed = {
        continuation: {
          status: "outcome-unknown",
          reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
        },
      };
      const expectWorker = async (executionSide: "agentkib" | "terminal" | null) =>
        expect(await assignment()).toMatchObject({
          capable: true,
          candidates: [
            {
              sessionId,
              reason: null,
              eligibility: { executionSide, availability: { available: true } },
            },
          ],
        });

      await connect({ pluginVersion: "0.5.12", handover: true });
      await expectWorker("terminal");
      const priorBinding = binding.bindingId;
      const identity = {
        protocol: snapshot.protocol,
        nativeId,
        cwd: workspace,
        cliVersion: snapshot.cliVersion,
        pluginVersion: snapshot.pluginVersion,
        nativeCapabilities: snapshot.nativeCapabilities,
        instanceId,
      };
      const reconnect = { ...identity, bindingId: priorBinding };
      await disconnectTerminalForAdoption();
      expect(await claude("bridge-status", { sessionId })).toMatchObject({
        connected: false,
        hasBinding: true,
      });
      await expectWorker(null);

      const data = join(directory, "data");
      const pendingHandover = randomUUID();
      claimManagedCommand(data, pendingHandover, sessionId, "a".repeat(64), local, {
        operation: "adopt-terminal",
        executionMode: "claude-managed",
      });
      dispatchManagedCommand(data, pendingHandover);
      expect.soft(await catalogRow()).toMatchObject(unconfirmed);
      expect(await live()).toMatchObject({ status: "outcome-unknown", sendEnabled: false });
      expect(await assignment()).toMatchObject({
        candidates: [{ sessionId, reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed }],
      });
      finishManagedCommand(data, pendingHandover, {
        accepted: false,
        controlOutcome: "not-dispatched",
      });

      const before = await live();
      expect(
        await claude("adopt-terminal", {
          sessionId,
          requestId: randomUUID(),
          runtimeBootId: before.runtimeBootId,
          expectedRevision: before.revision,
          experimentalEnabled: true,
        }),
      ).toMatchObject({ accepted: true });
      const managedRecord = join(data, "claude-managed", `${sessionId}.json`);
      expect(JSON.parse(readFileSync(managedRecord, "utf8"))).toMatchObject({
        adopted: true,
        released: false,
      });
      const saved = JSON.parse(
        readFileSync(join(data, "claude-bridge", "bindings-v1.json"), "utf8"),
      ) as {
        bindings: Array<{ bindingId: string; revoked: boolean }>;
      };
      expect(saved.bindings.some((row) => row.bindingId === priorBinding && !row.revoked)).toBe(
        true,
      );
      expect(await live()).toMatchObject({
        executionMode: "claude-managed",
        execution: { owner: "agentkib", observed: false },
        status: "idle",
      });
      expect(await capabilities()).toMatchObject({
        status: 200,
        body: {
          executionMode: "claude-managed",
          execution: { owner: "agentkib", observed: false },
          returnToTerminal: true,
          features: { settings: { available: true }, release: { available: true } },
        },
      });
      expect(await plugin(CLAUDE_BRIDGE_PATHS.reconnect, reconnect)).toMatchObject({
        status: 409,
        body: { error: "bridge-lease-expired", reason: "session-already-managed" },
      });
      expect(
        (await plugin(CLAUDE_BRIDGE_PATHS.reconnect, { ...reconnect, nativeId: randomUUID() }))
          .body,
      ).toEqual({
        error: "bridge-lease-expired",
      });
      expect((await plugin(CLAUDE_BRIDGE_PATHS.reconnect, reconnect, false)).body).toEqual({
        error: "bridge-authorization-required",
      });
      const discovery = JSON.parse(
        readFileSync(join(directory, "home", ".agentkib", "claude-bridge", "auto-v1.json"), "utf8"),
      );
      expect(
        await plugin(
          CLAUDE_BRIDGE_PATHS.autoPair,
          { ...identity, autoKey: discovery.autoKey },
          false,
          discovery.socketPath,
        ),
      ).toMatchObject({
        status: 409,
        body: { error: "bridge-auto-unavailable", reason: "session-already-managed" },
      });
      expect(await settings()).toMatchObject({
        status: 200,
        body: {
          executionMode: "claude-managed",
          selected: { modelId: "loopback-model", permissionMode: "plan" },
        },
      });
      expect(await catalogRow()).toMatchObject({
        executionMode: "claude-managed",
        continuation: { executionLocation: "agentkib", status: "idle" },
      });
      await expectWorker("agentkib");

      // A malformed managed target must not replace its readable native index row.
      const validRecord = readFileSync(managedRecord, "utf8");
      const otherWorkspace = join(directory, "wrong-workspace");
      mkdirSync(otherWorkspace);
      writeFileSync(
        managedRecord,
        JSON.stringify({ ...JSON.parse(validRecord), workspace: otherWorkspace }),
      );
      const nativeRow = await catalogRow();
      expect.soft(nativeRow).toMatchObject({ id: sessionId, workspace_id: "workspace" });
      expect.soft(nativeRow).not.toMatchObject({ continuation: { executionLocation: "agentkib" } });
      expect.soft(nativeRow?.executionMode).not.toBe("claude-managed");
      writeFileSync(managedRecord, validRecord);

      // A dispatched ownership change is a fence for another writer.
      const pending = randomUUID();
      const release = async () => {
        const state = await live();
        return claude("release", {
          sessionId,
          requestId: randomUUID(),
          runtimeBootId: state.runtimeBootId,
          expectedRevision: state.revision,
        });
      };
      claimManagedCommand(data, pending, sessionId, "a".repeat(64), local, {
        operation: "adopt-terminal",
        executionMode: "claude-managed",
      });
      dispatchManagedCommand(data, pending);
      expect.soft(await catalogRow()).toMatchObject(unconfirmed);
      expect(await live()).toMatchObject({
        executionMode: "claude-managed",
        status: "outcome-unknown",
        sendEnabled: false,
      });
      expect(await capabilities()).toMatchObject({
        body: {
          executionMode: "claude-managed",
          features: { settings: { available: false }, release: { available: false } },
        },
      });
      await expect(release()).resolves.toMatchObject({
        controlOutcome: "not-dispatched",
        reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
      });
      expect(await assignment()).toMatchObject({
        candidates: [
          {
            sessionId,
            reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
            eligibility: {
              availability: {
                available: false,
                reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
              },
            },
          },
        ],
      });
      finishManagedCommand(data, pending, { accepted: false, controlOutcome: "not-dispatched" });
      expect.soft(await catalogRow()).toMatchObject({
        continuation: { executionLocation: "agentkib", status: "idle" },
      });
      expect(await live()).toMatchObject({ status: "idle" });

      // A restarted runtime can have an accepted send and a stored running turn without a runner.
      const idleBytes = readFileSync(managedRecord, "utf8");
      const cold = JSON.parse(idleBytes);
      cold.snapshot = { ...cold.snapshot, status: "running", turnOrigin: "host" };
      writeFileSync(managedRecord, JSON.stringify(cold));
      expect(await assignment()).toMatchObject({
        candidates: [{ sessionId, reason: null }],
      });
      expect(await catalogRow()).toMatchObject({
        continuation: {
          status: "idle",
        },
      });
      writeFileSync(managedRecord, idleBytes);

      // The original SDK prompt and final reply are durable, but the runner is gone.
      const finishedTurn = randomUUID();
      const attachment = randomUUID();
      const finishedReply = randomUUID();
      const sdkRows = (rows: Record<string, unknown>[]) =>
        rows
          .map(
            (row) =>
              JSON.stringify({
                sessionId: nativeId,
                cwd: workspace,
                entrypoint: "sdk-cli",
                ...row,
              }) + "\n",
          )
          .join("");
      const input = {
        type: "user",
        uuid: finishedTurn,
        message: { role: "user", content: "Synthetic managed request" },
      };
      const unknown = {
        ...cold,
        snapshot: { ...cold.snapshot, status: "outcome-unknown", turnId: finishedTurn },
      };
      writeFileSync(managedRecord, JSON.stringify(unknown));
      expect(await assignment()).toMatchObject({
        candidates: [{ sessionId, reason: null }],
      });
      sourceBytes += sdkRows([
        input,
        { type: "attachment", uuid: attachment, parentUuid: finishedTurn },
        {
          type: "assistant",
          uuid: finishedReply,
          parentUuid: attachment,
          message: {
            role: "assistant",
            model: "loopback-model",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Synthetic managed reply" }],
          },
        },
        {
          type: "system",
          subtype: "stop_hook_summary",
          uuid: randomUUID(),
          parentUuid: finishedReply,
        },
        { type: "api-request-blob", message: { role: "user", content: "Synthetic metadata" } },
        { type: "permission-mode", permissionMode: "plan" },
      ]);
      writeFileSync(
        source,
        sourceBytes + sdkRows([{ ...input, uuid: randomUUID(), parentUuid: finishedReply }]),
      );
      expect(await assignment()).toMatchObject({
        candidates: [{ sessionId, reason: null }],
      });
      writeFileSync(source, sourceBytes);
      claimManagedCommand(data, finishedTurn, sessionId, "c".repeat(64), local, {
        operation: "send",
        executionMode: "claude-managed",
        workspaceId: "workspace",
      });
      dispatchManagedCommand(data, finishedTurn);
      finishManagedCommand(data, finishedTurn, { accepted: true, completed: false });
      const unrelated = randomUUID();
      claimManagedCommand(data, unrelated, sessionId, "b".repeat(64), local, {
        operation: "stop",
        executionMode: "claude-managed",
      });
      expect(await assignment()).toMatchObject({
        candidates: [{ sessionId, reason: null }],
      });
      dispatchManagedCommand(data, unrelated);
      expect(await assignment()).toMatchObject({
        candidates: [{ sessionId, reason: null }],
      });
      finishManagedCommand(data, unrelated, { accepted: false, controlOutcome: "not-dispatched" });

      // The old prompt has a final reply, but a newer steer was accepted before the runner exited
      // without a native start frame. The old turn's completion cannot settle the newer input.
      const pendingSteer = randomUUID();
      claimManagedCommand(data, pendingSteer, sessionId, "d".repeat(64), local, {
        operation: "steer",
        executionMode: "claude-managed",
        workspaceId: "workspace",
        turnId: finishedTurn,
      });
      dispatchManagedCommand(data, pendingSteer);
      finishManagedCommand(data, pendingSteer, {
        accepted: true,
        completed: false,
        controlOutcome: "accepted",
        turnId: finishedTurn,
      });
      writeFileSync(
        managedRecord,
        JSON.stringify({
          ...unknown,
          completedRequests: [finishedTurn],
          snapshot: { ...unknown.snapshot, pendingSteeringIds: [pendingSteer] },
        }),
      );
      expect(await assignment()).toMatchObject({
        candidates: [{ sessionId, reason: null }],
      });
      expect(await live()).toMatchObject({ status: "idle", sendEnabled: true });
      expect(
        await rpc(RUNTIME_METHODS.controlReceipt, { requestId: pendingSteer, deviceId: local }),
      ).toMatchObject({ status: "accepted", completionObserved: false });
      expect(JSON.parse(readFileSync(managedRecord, "utf8"))).toMatchObject({
        snapshot: { status: "outcome-unknown", pendingSteeringIds: [pendingSteer] },
        completedRequests: [finishedTurn],
      });

      writeFileSync(
        managedRecord,
        JSON.stringify({
          ...unknown,
          snapshot: {
            ...unknown.snapshot,
            status: "running",
            turnOrigin: "self",
            pendingSteeringIds: [pendingSteer],
          },
        }),
      );
      expect(await assignment()).toMatchObject({
        candidates: [{ sessionId, reason: null }],
      });
      expect(await live()).toMatchObject({ status: "idle", sendEnabled: true });

      // Return to the case with no pending input to verify ordinary cold recovery still works.
      finishManagedCommand(data, pendingSteer, {
        accepted: false,
        controlOutcome: "not-dispatched",
      });
      writeFileSync(managedRecord, JSON.stringify(unknown));
      await expectWorker("agentkib");

      // An unresolved settings command does not block assignment or input.
      const settingsId = randomUUID();
      const claim = (id: string, operation: string, runtimeBootId: string) =>
        claimManagedCommand(data, id, sessionId, "e".repeat(64), local, {
          operation,
          executionMode: "claude-managed",
          workspaceId: "workspace",
          runtimeBootId,
        });
      claim(settingsId, "settings", before.runtimeBootId);
      dispatchManagedCommand(data, settingsId);
      writeFileSync(
        managedRecord,
        JSON.stringify({
          ...unknown,
          completedRequests: [finishedTurn],
          snapshot: {
            ...unknown.snapshot,
            reason: "claude-unrequested-turn: synthetic frame after completion",
            terminalResult: { turnId: finishedTurn, success: true },
          },
        }),
      );
      expect(await assignment()).toMatchObject({
        candidates: [{ sessionId, reason: null }],
      });
      expect(await live()).toMatchObject({ status: "idle", sendEnabled: true });
      const receipt = (requestId: string) =>
        rpc(RUNTIME_METHODS.controlReceipt, { requestId, deviceId: local });
      expect(await receipt(settingsId)).toMatchObject({ status: "unknown", ack: null });
      expect(await capabilities()).toMatchObject({
        body: { features: { reconcile: { available: true } } },
      });
      const reconcileId = randomUUID();
      const reconciled = await reconcile(reconcileId);
      expect(reconciled).toMatchObject({ reconciled: true, live: { status: "idle" } });
      expect(await reconcile(reconcileId)).toEqual(reconciled);
      expect(await receipt(settingsId)).toMatchObject({
        status: "unknown",
        completionObserved: false,
        ack: { recovery: "orphaned-claude-command", controlOutcome: "unknown" },
      });
      expect(await live()).toMatchObject({ status: "idle", sendEnabled: true });
      await expectWorker("agentkib");
      expect(JSON.parse(readFileSync(managedRecord, "utf8"))).toMatchObject({
        adopted: true,
        released: false,
        terminalHandover: true,
        snapshot: { status: "idle", turnId: finishedTurn, lastOutcome: "succeeded" },
        completedRequests: [finishedTurn],
      });
      expect(
        await rpc(RUNTIME_METHODS.controlReceipt, { requestId: finishedTurn, deviceId: local }),
      ).toMatchObject({
        status: "accepted",
        completionObserved: true,
      });
      expect(
        await claude("lead-assign-workers", { sessionId: lead, workers: [sessionId] }),
      ).toMatchObject({
        lead: { workers: [expect.objectContaining({ sessionId })] },
      });
      await claude("lead-worker-remove", { sessionId: lead, worker: sessionId });

      const steerId = randomUUID();
      claimManagedCommand(data, steerId, sessionId, "f".repeat(64), local, {
        operation: "steer",
        executionMode: "claude-managed",
        workspaceId: "workspace",
        turnId: finishedTurn,
      });
      dispatchManagedCommand(data, steerId);
      finishManagedCommand(data, steerId, {
        accepted: true,
        completed: false,
        controlOutcome: "accepted",
        requestId: steerId,
        sessionId,
      });
      const pendingSteeringIds = [steerId];
      writeFileSync(
        managedRecord,
        JSON.stringify({
          ...unknown,
          completedRequests: [finishedTurn],
          snapshot: {
            ...unknown.snapshot,
            reason: "claude-unrequested-turn: synthetic invalid result",
            pendingSteeringIds,
            steeringRecovery: { version: 1, inputIds: pendingSteeringIds },
          },
        }),
      );
      expect(await receipt(steerId)).toMatchObject({
        status: "accepted",
        completionObserved: false,
      });
      expect(await live()).toMatchObject({ status: "idle", sendEnabled: true });
      expect(await reconcile()).toMatchObject({ reconciled: true, live: { status: "idle" } });
      expect(await receipt(steerId)).toMatchObject({
        status: "unknown",
        completionObserved: false,
        ack: { recovery: "orphaned-claude-command" },
      });

      const preparedStop = randomUUID();
      claim(preparedStop, "stop", (await live()).runtimeBootId);
      const unmatchedTurn = randomUUID();
      const unconfirmedStop = { ...unknown.snapshot, turnId: unmatchedTurn };
      writeFileSync(
        managedRecord,
        JSON.stringify({
          ...unknown,
          completedRequests: [finishedTurn],
          snapshot: unconfirmedStop,
        }),
      );
      expect(await reconcile()).toMatchObject({
        reconciled: true,
        live: { status: "idle", lastOutcome: null, turnId: null },
      });
      expect(await receipt(preparedStop)).toMatchObject({
        ack: { controlOutcome: "not-dispatched", recovery: "orphaned-claude-command" },
      });

      // A dispatched control can lose its acknowledgement without any native conclusion for it.
      const manualStop = randomUUID();
      claim(manualStop, "stop", (await live()).runtimeBootId);
      dispatchManagedCommand(data, manualStop);
      writeFileSync(
        managedRecord,
        JSON.stringify({
          ...unknown,
          completedRequests: [finishedTurn],
          snapshot: { ...unconfirmedStop, reason: "Claude process cleanup unconfirmed: fixture" },
        }),
      );
      expect(await capabilities()).toMatchObject({
        body: {
          features: {
            reconcile: { available: false, reason: REMOTE_ERROR_CODES.claudeOwnerCheckUnavailable },
          },
        },
      });
      expect(await reconcile()).toMatchObject({ reconciled: false });
      expect(await live()).toMatchObject({ status: "outcome-unknown", sendEnabled: false });
      expect(await receipt(manualStop)).toMatchObject({ status: "unknown", ack: null });
      writeFileSync(
        managedRecord,
        JSON.stringify({
          ...unknown,
          completedRequests: [finishedTurn],
          snapshot: unconfirmedStop,
        }),
      );
      const check = vi.spyOn(ClaudeSessionOwnerProbe.prototype, "check").mockResolvedValue({
        kind: "interactive",
        pid: process.pid,
        source: "ps",
      });
      try {
        expect(await reconcile()).toMatchObject({
          reconciled: false,
          reason: REMOTE_ERROR_CODES.claudeOwnerBusy,
        });
        expect(await receipt(manualStop)).toMatchObject({ status: "unknown", ack: null });
      } finally {
        check.mockRestore();
      }
      expect(await reconcile()).toMatchObject({
        reconciled: true,
        live: { status: "idle", lastOutcome: null, turnId: null },
      });
      expect(await receipt(manualStop)).toMatchObject({
        status: "unknown",
        completionObserved: false,
        ack: { recovery: "orphaned-claude-command", controlOutcome: "unknown" },
      });
      expect(await live()).toMatchObject({ status: "idle", sendEnabled: true });
      expect(readFileSync(source, "utf8")).toBe(sourceBytes);
      const cliCalls = readFileSync(join(directory, "unexpected-cli"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(cliCalls.every((args) => args[0] === "--version" || args[0] === "agents")).toBe(true);

      const host = new ClaudeHostStateStore(data, (await live()).runtimeBootId);
      const item = randomUUID();
      host.update(sessionId, (state) => {
        state.work.push({
          id: item,
          requestId: item,
          deviceId: local,
          originDeviceId: local,
          kind: "queue",
          status: "unknown",
          input: "Synthetic queued input",
          requiresAttachments: false,
          createdAt: new Date().toISOString(),
          report: null,
          usage: null,
        });
      });
      const releaseSettingsId = randomUUID();
      claim(releaseSettingsId, "settings", before.runtimeBootId);
      dispatchManagedCommand(data, releaseSettingsId);
      const refusal = { available: false, reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed };
      expect(await capabilities()).toMatchObject({
        body: { returnToTerminal: true, features: { release: refusal } },
      });
      expect(await release()).toMatchObject({
        controlOutcome: "not-dispatched",
        reason: refusal.reason,
      });
      expect(host.read(sessionId).work.find((entry) => entry.id === item)).toMatchObject({
        status: "unknown",
      });
      finishManagedCommand(data, releaseSettingsId, { accepted: false, controlOutcome: "unknown" });
      host.update(sessionId, (state) => {
        const unknown = state.work.find((entry) => entry.id === item)!;
        unknown.status = "cancelled";
        unknown.outcomeUnconfirmed = true;
      });
      expect(await release()).toMatchObject({ accepted: true, completed: true });
      expect(await plugin(CLAUDE_BRIDGE_PATHS.reconnect, reconnect)).toMatchObject({
        status: 409,
        body: { error: "bridge-lease-expired", reason: "session-already-managed" },
      });
      instanceId = randomUUID();
      mockResumedTerminal(managedRecord);
      const reconnected = await plugin<ClaudeBridgeConnection>(CLAUDE_BRIDGE_PATHS.reconnect, {
        ...reconnect,
        instanceId,
      });
      expect(reconnected.status).toBe(200);
      expect(reconnected.body.bindingId).toBe(priorBinding);
      binding = reconnected.body;
      seq = 0;
      const unobservedSettings = { available: false, applicationStatus: "unknown", current: {} };
      const pendingSettings = await settings();
      expect(pendingSettings).toMatchObject({
        status: 200,
        body: { executionMode: "claude-follower", ...unobservedSettings },
      });
      expect(pendingSettings.body).not.toHaveProperty("historicalSettings");
      expect(await live()).toMatchObject({
        executionMode: "claude-follower",
        status: "unsupported",
        permission: { mode: null },
        settings: unobservedSettings,
        modelPickerEnabled: false,
      });

      sourceBytes +=
        JSON.stringify({
          type: "permission-mode",
          permissionMode: "acceptEdits",
          sessionId: nativeId,
          cwd: workspace,
          timestamp: "2026-10-16T00:02:00Z",
        }) + "\n";
      writeFileSync(source, sourceBytes);
      await events({
        type: "snapshot",
        snapshot: { ...snapshot, instanceId, model: "claude-sonnet-4-5" },
      });
      expect(await live()).toMatchObject({
        executionMode: "claude-follower",
        executionLocation: "terminal",
        execution: { owner: "terminal", observed: true },
        status: "idle",
        permission: { mode: "acceptEdits" },
      });
      expect(await capabilities()).toMatchObject({
        body: { executionMode: "claude-follower", features: { settings: { available: false } } },
      });
      expect(await settings()).toMatchObject({
        status: 200,
        body: {
          executionMode: "claude-follower",
          available: true,
          applicationStatus: "confirmed",
          current: { modelId: "claude-sonnet-4-5", permissionMode: "acceptEdits" },
        },
      });
      expect(await catalogRow()).toMatchObject({
        continuation: { executionLocation: "terminal", status: "idle" },
      });
      await expectWorker("terminal");
    });

    it("keeps a handed-back owner released and its report pending when the first snapshot fails", async () => {
      const local = "agentkib-local-owner";
      await connect({ pluginVersion: "0.5.17", handover: true });
      await disconnectTerminalForAdoption();
      const before = await live();
      expect(
        await rpc("claude.managed", {
          operation: "adopt-terminal",
          sessionId,
          deviceId: local,
          requestId: randomUUID(),
          runtimeBootId: before.runtimeBootId,
          expectedRevision: before.revision,
          experimentalEnabled: true,
        }),
      ).toMatchObject({ accepted: true });

      const data = join(directory, "data");
      const managedRecord = join(data, "claude-managed", `${sessionId}.json`);
      const record = JSON.parse(readFileSync(managedRecord, "utf8"));
      const claimDispatched = (operation: "send" | "settings", runtimeBootId: string) => {
        const id = randomUUID();
        claimManagedCommand(data, id, sessionId, "a".repeat(64), local, {
          operation,
          executionMode: "claude-managed",
          workspaceId: "workspace",
          runtimeBootId,
        });
        dispatchManagedCommand(data, id);
        return id;
      };
      const settingsId = claimDispatched("settings", "previous-runtime");
      writeFileSync(
        managedRecord,
        JSON.stringify({
          ...record,
          snapshot: {
            ...record.snapshot,
            status: "outcome-unknown",
            turnOrigin: "host",
            turnId: randomUUID(),
          },
        }),
      );
      expect(await live()).toMatchObject({
        executionMode: "claude-managed",
        status: "idle",
        turnId: null,
        lastOutcome: null,
        sendEnabled: true,
      });
      expect(
        await rpc(RUNTIME_METHODS.controlReceipt, { requestId: settingsId, deviceId: local }),
      ).toMatchObject({
        status: "unknown",
        completionObserved: false,
        ack: {
          requestId: settingsId,
          controlOutcome: "unknown",
          recovery: "orphaned-claude-command",
        },
      });
      await rpc("claude.managed", { operation: "lead-designate", sessionId, deviceId: local });

      const inputId = claimDispatched("send", before.runtimeBootId);
      mockResumedTerminal(managedRecord);
      const resumedInstance = randomUUID();
      const reconnect = () =>
        plugin<ClaudeBridgeConnection>(CLAUDE_BRIDGE_PATHS.reconnect, {
          protocol: snapshot.protocol,
          cliVersion: snapshot.cliVersion,
          pluginVersion: snapshot.pluginVersion,
          nativeCapabilities: snapshot.nativeCapabilities,
          clientFeatures: [CLAUDE_BRIDGE_LEASE_REFUSALS_FEATURE],
          nativeId,
          cwd: workspace,
          bindingId: binding.bindingId,
          instanceId: resumedInstance,
        });
      const send = vi.spyOn(ClaudeManagedRunnerProcess.prototype, "send");
      const host = new ClaudeHostStateStore(data, before.runtimeBootId);
      const report = { id: randomUUID(), text: "One synthetic pending Worker report" };
      host.addReport(sessionId, local, report.text, report.id);
      const resumed = await reconnect();
      expect(
        await rpc(RUNTIME_METHODS.controlReceipt, { requestId: inputId, deviceId: local }),
      ).toMatchObject({
        status: "unknown",
        ack: { recovery: "orphaned-claude-command", controlOutcome: "unknown" },
      });
      expect(resumed.status).toBe(200);
      expect(resumed.body.bindingId).toBe(binding.bindingId);
      expect(resumed.body.leaseId).not.toBe(binding.leaseId);
      expect(JSON.parse(readFileSync(managedRecord, "utf8"))).toMatchObject({ released: true });
      binding = resumed.body;
      instanceId = resumedInstance;
      seq = 0;
      const firstSnapshot = {
        ...lease(),
        events: [
          { seq: ++seq, event: { type: "snapshot", snapshot: { ...snapshot, instanceId } } },
        ],
      };
      // Fail before delivery to the real bridge. The reconnect and later retry use its socket.
      const unavailableSocket = join(dirname(ticket.socketPath), "snapshot-503.sock");
      const unavailable = createServer((req, res) => {
        req.resume();
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "service_unavailable" }));
      });
      await new Promise<void>((resolve, reject) => {
        unavailable.once("error", reject);
        unavailable.listen(unavailableSocket, resolve);
      });
      try {
        expect(
          await plugin(CLAUDE_BRIDGE_PATHS.events, firstSnapshot, true, unavailableSocket),
        ).toMatchObject({ status: 503 });
      } finally {
        await new Promise<void>((resolve) => unavailable.close(() => resolve()));
      }

      const bridgeStatus = () =>
        rpc("claude.managed", { operation: "bridge-status", sessionId, deviceId: local });
      const managedLock = join(data, "claude-managed", `${sessionId}.lock`);
      expect(await bridgeStatus()).toMatchObject({ connected: false, hasBinding: true });
      expect(JSON.parse(readFileSync(managedRecord, "utf8"))).toMatchObject({ released: true });
      expect(existingFileLeaseBusy(managedLock)).toBe(false);
      expect(host.peek(sessionId)?.work).toMatchObject([
        { kind: "report", status: "pending", workerReportIds: [report.id] },
      ]);

      for (let retry = 0; retry < 2; retry++) {
        expect(await plugin(CLAUDE_BRIDGE_PATHS.events, firstSnapshot)).toMatchObject({
          status: 200,
          body: { ackSeq: 1 },
        });
      }
      expect(await bridgeStatus()).toMatchObject({ connected: true, hasBinding: true });
      expect(await live()).toMatchObject({
        executionMode: "claude-follower",
        execution: { owner: "terminal", observed: true },
        status: "idle",
        sendEnabled: true,
      });
      const pollReports = async (reportAckIds: string[]) => {
        const result = await plugin<{ lead: { reports: unknown[] } }>(
          CLAUDE_BRIDGE_PATHS.commands,
          {
            ...lease(),
            afterCommandId: null,
            waitMs: 0,
            leadTools: true,
            reportAckIds,
          },
        );
        expect(result.status, JSON.stringify(result.body)).toBe(200);
        return result.body.lead.reports;
      };
      expect(await pollReports([])).toEqual([report]);
      expect(host.peek(sessionId)?.work).toEqual([]);
      expect(await pollReports([report.id])).toEqual([]);
      expect(await pollReports([report.id])).toEqual([]);
      expect(JSON.parse(readFileSync(managedRecord, "utf8"))).toMatchObject({ released: true });
      expect(existingFileLeaseBusy(managedLock)).toBe(false);
      expect(send).not.toHaveBeenCalled();
    });

    it("waits for the managed CLI to exit before handing an active turn back to the resumed terminal", async () => {
      const cli = installScriptedCli("ak-claude-active-handback-");
      cli.setPlan({ noResult: true, lifecycle: true });
      const local = "agentkib-local-owner";
      await connect({ pluginVersion: "0.5.17", handover: true });
      await disconnectTerminalForAdoption();
      const before = await live();
      expect(
        await rpc("claude.managed", {
          operation: "adopt-terminal",
          sessionId,
          deviceId: local,
          requestId: randomUUID(),
          runtimeBootId: before.runtimeBootId,
          expectedRevision: before.revision,
          experimentalEnabled: true,
        }),
      ).toMatchObject({ accepted: true });
      const adopted = await live();
      const turnId = randomUUID();
      expect(
        await rpc("claude.managed", {
          operation: "send",
          sessionId,
          deviceId: local,
          requestId: turnId,
          runtimeBootId: adopted.runtimeBootId,
          expectedRevision: adopted.revision,
          experimentalEnabled: true,
          text: "A managed turn held open until the terminal resumes",
        }),
      ).toMatchObject({ accepted: true });
      expect(await live()).toMatchObject({ status: "running", turnId });

      const managedRecord = join(directory, "data", "claude-managed", `${sessionId}.json`);
      mockResumedTerminal(managedRecord);
      const shutdown = ClaudeManagedRunnerProcess.prototype.shutdown;
      let managedPid: number | undefined;
      vi.spyOn(ClaudeManagedRunnerProcess.prototype, "shutdown").mockImplementation(
        async function (this: ClaudeManagedRunnerProcess) {
          managedPid = this.processId;
          expect(managedPid).toBeTypeOf("number");
          expect(processAlive(managedPid!)).toBe(true);
          await shutdown.call(this);
        },
      );
      const resumed = await plugin<ClaudeBridgeConnection>(CLAUDE_BRIDGE_PATHS.reconnect, {
        protocol: snapshot.protocol,
        cliVersion: snapshot.cliVersion,
        pluginVersion: snapshot.pluginVersion,
        nativeCapabilities: snapshot.nativeCapabilities,
        clientFeatures: [CLAUDE_BRIDGE_LEASE_REFUSALS_FEATURE],
        nativeId,
        cwd: workspace,
        bindingId: binding.bindingId,
        instanceId: randomUUID(),
      });
      expect(resumed.status).toBe(200);
      expect(resumed.body.bindingId).toBe(binding.bindingId);
      expect(resumed.body.leaseId).not.toBe(binding.leaseId);
      expect(managedPid).toBeTypeOf("number");
      expect(processAlive(managedPid!)).toBe(false);
      expect(JSON.parse(readFileSync(managedRecord, "utf8"))).toMatchObject({
        released: true,
        snapshot: { status: "idle", lastOutcome: "cancelled" },
      });
    });

    it("preserves the binding when an auto-pair claimant disconnects during managed handback", async () => {
      const cli = installScriptedCli("ak-claude-disconnected-handback-");
      cli.setPlan({ noResult: true, lifecycle: true });
      await connect({ pluginVersion: "0.5.17", handover: true });
      await disconnectTerminalForAdoption();
      const local = "agentkib-local-owner";
      const control = async (operation: string, fields: Record<string, unknown> = {}) => {
        const current = await live();
        return rpc("claude.managed", {
          operation,
          sessionId,
          deviceId: local,
          requestId: randomUUID(),
          runtimeBootId: current.runtimeBootId,
          expectedRevision: current.revision,
          experimentalEnabled: true,
          ...fields,
        });
      };
      expect(await control("adopt-terminal")).toMatchObject({ accepted: true });
      const turnId = randomUUID();
      expect(
        await control("send", { requestId: turnId, text: "Hold the managed turn" }),
      ).toMatchObject({
        accepted: true,
      });
      expect(await live()).toMatchObject({ status: "running", turnId });

      const managedRecord = join(directory, "data", "claude-managed", `${sessionId}.json`);
      const ownershipRechecked = Promise.withResolvers<void>();
      const allowOwnershipProof = Promise.withResolvers<void>();
      const foreground = mockResumedTerminal(managedRecord);
      const proveForeground = foreground.getMockImplementation()!;
      foreground.mockImplementationOnce(proveForeground).mockImplementationOnce(async (...args) => {
        ownershipRechecked.resolve();
        await allowOwnershipProof.promise;
        return proveForeground(...args);
      });
      const shutdown = vi.spyOn(ClaudeManagedRunnerProcess.prototype, "shutdown");
      const hello = {
        protocol: snapshot.protocol,
        cliVersion: snapshot.cliVersion,
        pluginVersion: snapshot.pluginVersion,
        nativeCapabilities: snapshot.nativeCapabilities,
        clientFeatures: [CLAUDE_BRIDGE_LEASE_REFUSALS_FEATURE],
        nativeId,
        cwd: workspace,
      };
      const abandonedInstance = randomUUID();
      const claimFinished = Promise.withResolvers<void>();
      const acquire = ClaudeManagedReadOwner.prototype.acquireNativeTerminal;
      const observeAcquisition = vi
        .spyOn(ClaudeManagedReadOwner.prototype, "acquireNativeTerminal")
        .mockImplementation(async function (this: ClaudeManagedReadOwner, ...args) {
          try {
            await acquire.apply(this, args);
          } finally {
            if (args[1].instanceId === abandonedInstance) claimFinished.resolve();
          }
        });
      const responseClosed = Promise.withResolvers<ServerResponse>();
      const emit = Server.prototype.emit;
      const observeResponse = vi.spyOn(Server.prototype, "emit").mockImplementation(function (
        this: Server,
        event,
        ...args
      ) {
        const response = args[1];
        if (
          event === "request" &&
          response instanceof ServerResponse &&
          response.req.url === CLAUDE_BRIDGE_PATHS.autoPair
        )
          response.once("close", () => responseClosed.resolve(response));
        return emit.call(this, event, ...args);
      });
      const { autoKey, socketPath } = JSON.parse(
        readFileSync(join(directory, "home", ".agentkib", "claude-bridge", "auto-v1.json"), "utf8"),
      ) as { autoKey: string; socketPath: string };
      const unexpectedReply = Promise.withResolvers<Error>();
      const claimant = request({
        socketPath,
        path: CLAUDE_BRIDGE_PATHS.autoPair,
        method: "POST",
        headers: { Host: "localhost", "Content-Type": "application/json", Connection: "close" },
      });
      claimant.once("error", (error) => unexpectedReply.resolve(error));
      claimant.once("response", (response) => {
        response.resume();
        unexpectedReply.resolve(new Error(`Auto-pair replied early with ${response.statusCode}`));
      });
      claimant.end(JSON.stringify({ ...hello, autoKey, instanceId: abandonedInstance }));
      try {
        await Promise.race([
          ownershipRechecked.promise,
          claimFinished.promise.then(() => {
            throw new Error("Auto-pair completed before the second foreground check");
          }),
          unexpectedReply.promise.then((error) => {
            throw error;
          }),
        ]);
        expect(shutdown).toHaveBeenCalledOnce();
        claimant.destroy();
        const closed = await responseClosed.promise;
        expect(closed.destroyed).toBe(true);
        expect(closed.writableEnded).toBe(false);
        allowOwnershipProof.resolve();
        await claimFinished.promise;
      } finally {
        claimant.destroy();
        allowOwnershipProof.resolve();
        observeResponse.mockRestore();
        observeAcquisition.mockRestore();
      }

      const readRecord = () => JSON.parse(readFileSync(managedRecord, "utf8"));
      const current = readRecord();
      expect(current).toMatchObject({ released: true, snapshot: { status: "idle" } });
      if ("terminalReturn" in current) expect(current.terminalReturn).toBe("terminal");
      expect(existsSync(binding.credentialPath)).toBe(true);
      expect(
        await rpc("claude.managed", { operation: "bridge-status", sessionId, deviceId: local }),
      ).toMatchObject({ hasBinding: true, connected: false });
      const resumedInstance = randomUUID();
      const resumed = await plugin<ClaudeBridgeConnection>(CLAUDE_BRIDGE_PATHS.reconnect, {
        ...hello,
        bindingId: binding.bindingId,
        instanceId: resumedInstance,
      });
      expect(resumed.status).toBe(200);
      expect(resumed.body.bindingId).toBe(binding.bindingId);
      expect(resumed.body.leaseId).not.toBe(binding.leaseId);
      binding = resumed.body;
      instanceId = resumedInstance;
      seq = 0;
      await events({ type: "snapshot", snapshot: { ...snapshot, instanceId } });
      expect(await live()).toMatchObject({ executionMode: "claude-follower", status: "idle" });
      const returned = readRecord();
      expect(returned).toMatchObject({ released: true });
      if ("terminalReturn" in returned) expect(returned.terminalReturn).toBe("terminal");
    });

    it("keeps the original receipt readable after the bound terminal disconnects", async () => {
      await connect();
      const initial = await live();
      const requestId = randomUUID();
      const pending = http("/send", {
        sessionId,
        bootId,
        expectedRevision: initial.revision,
        requestId,
        text: "Synthetic unconfirmed native command",
      });
      expect(await commands(2_000)).toHaveLength(1);
      await events({ type: "invalidated", reason: "synthetic-terminal-exit", revision: 2 });
      expect((await pending).body).toMatchObject({ controlOutcome: "unknown" });
      const manage = (operation: string) =>
        rpc<Record<string, unknown>>("claude.managed", {
          operation,
          sessionId,
          deviceId: "agentkib-local-owner",
        });
      expect(await manage("bridge-status")).toMatchObject({
        connected: false,
        hasBinding: true,
        reason: "claude-bridge-not-connected",
      });
      expect((await http(`/requests/${requestId}`)).body).toMatchObject({ status: "unknown" });
      await manage("bridge-disconnect");
      expect((await http(`/requests/${requestId}`)).body).toMatchObject({ status: "unknown" });
    });

    it("revokes a queued Web command before plugin dispatch", async () => {
      await connect();
      const initial = await live();
      const sent = http("/send", {
        sessionId,
        bootId,
        expectedRevision: initial.revision,
        requestId: randomUUID(),
        text: "Must remain undispatched",
      });
      await expect
        .poll(() =>
          rpc<LiveState>("claude.managed", {
            operation: "live",
            sessionId,
            experimentalEnabled: true,
          }),
        )
        .toMatchObject({ status: "idle", sendEnabled: false });
      await service.request({ operation: "revoke", id: deviceId });
      expect(await commands()).toEqual([]);
      const response = await sent;
      expect(response.body).not.toMatchObject({ accepted: true });
      expect(received).toEqual([]);
      expect((await http(`/live?sessionId=${sessionId}`)).status).not.toBe(200);
    });
  },
);

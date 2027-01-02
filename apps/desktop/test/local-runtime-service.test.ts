// @vitest-environment node
import { spawn } from "node:child_process";
import { PassThrough, Writable } from "node:stream";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { TLSSocket } from "node:tls";
import { TypeScriptBackend } from "@agentkib/backend";
import { Commands } from "../../../packages/backend/src/commands";
import {
  connectLocalRuntime,
  LOCAL_RUNTIME_IDENTITY,
  LOCAL_RUNTIME_PRESENCE,
  LOCAL_RUNTIME_REPLACEMENT_QUIT,
  type LocalRuntimeReplacementQuitReply,
  LOCAL_RUNTIME_PRESENCE_CHANGED,
  LOCAL_RUNTIME_SCOPE_SHADOW,
  localRuntimePaths,
  type LocalRuntimePresence,
} from "@agentkib/backend/local-runtime-ipc";
import {
  LocalRuntimeScopeShadow,
  serveLocalRuntime,
} from "@agentkib/backend/local-runtime-service";
import {
  BACKEND_INITIALIZE,
  BACKEND_PLAN_DISCOVERY,
  BACKEND_PLAN_WORKSPACE,
} from "@agentkib/backend/migration";
import {
  PROTOCOL_VERSION,
  REMOTE_ERROR_CODES,
  RUNTIME_METHODS,
  SESSION_EVENT_NOTIFICATION,
  type QuitWorkPreview,
  type RuntimeHandshakeResult,
  type ScopeRegistry,
  type ScopeVersion,
  type ScopedSessionReply,
  type SessionStreamEvent,
  type SessionSubscription,
  type UserTodoEntry,
} from "@agentkib/runtime-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readRuntimeDiagnostics } from "../electron/main/runtime-diagnostics-report";
import { WebAccessService, type HostSessionRequest } from "../electron/main/web/service";
import { HostScopeReplica } from "../electron/main/web/scope-replica";
import { ClaudeManagedReadOwner } from "../../../packages/backend/src/agents/claude/claude-managed-read";
import { DevinSessionProvider } from "../../../packages/backend/src/agents/devin/session-provider";
import { DshBridge } from "../../../packages/backend/src/agents/dsh/dsh-bridge";
import { Git } from "../../../packages/backend/src/git";
import { LocalCosts } from "../../../packages/backend/src/local-costs";
import { localRuntimeTracePaths } from "../../../packages/backend/src/local-runtime-trace";
import { acquirePortableFileLease } from "../../../packages/backend/src/managed-session-lock";
import { SessionIndex } from "../../../packages/backend/src/session-index";
import { SessionReaders, type NativeListing } from "../../../packages/backend/src/session-readers";
import {
  isScopedSubscriptionRequest,
  SessionStreamHub,
} from "../../../packages/backend/src/session-stream";
import {
  activateSharedSlotLease,
  beginSharedSlotLease,
  readSharedSlotLease,
} from "../../../packages/backend/src/sessions/shared-slot-leases";
import { parseAcpJson, stringifyAcpJson } from "../../../packages/backend/src/acp-json";
import { AntigravityAcp } from "../../../packages/backend/src/agents/antigravity/antigravity-acp";
import * as nativeLaunch from "../../../packages/backend/src/agents/acp/native-launch";
import { antigravitySharedProcess } from "../../../packages/backend/src/agents/antigravity/shared-process-host";
import { acquireAntigravityAuthLease } from "../../../packages/backend/src/agents/antigravity/shared-process-ownership";
import { macProcessExecutableIdentity } from "../../../packages/backend/src/mac-owned-process-tree";
import { QuitWork } from "../../../packages/backend/src/sessions/quit-work";
import { BackendStore } from "../../../packages/backend/src/store";
import type {
  DiscoveryPlan,
  DiscoverySnapshot,
  WorkspaceInspection,
  WorkspacePlan,
} from "../../../packages/backend/src/workspaces";

import {
  consumeReadDelivery,
  type ReadDeliveryTicket,
} from "@agentkib/backend/read-delivery-coordination";
import {
  READ_DELIVERY_PREPARE,
  READ_DELIVERY_READ,
  type ReadDeliveryReply,
} from "@agentkib/backend/read-delivery-ipc";

const cleanups: Array<() => void | Promise<void>> = [];
const APP_VERSION = "1.0.0";
const NEXT_APP_VERSION = "1.1.0";
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

function client(socket: Socket) {
  let nextId = 0;
  const pending = new Map<number, (value: { result?: unknown; error?: unknown }) => void>();
  const presence: LocalRuntimePresence[] = [];
  const frames = new EventEmitter();
  const lines = createInterface({ input: socket });
  lines.on("line", (line) => {
    const value = JSON.parse(line);
    if (value.method === LOCAL_RUNTIME_PRESENCE_CHANGED) presence.push(value.params);
    frames.emit("frame", value);
    pending.get(value.id)?.(value);
    pending.delete(value.id);
  });
  cleanups.push(() => {
    socket.destroy();
  });
  return {
    request: async <T>(
      method: string,
      params: unknown = {},
      write: (line: string) => void = (line) => socket.write(line),
    ) => {
      const id = ++nextId;
      const response = new Promise<{ result?: unknown; error?: unknown }>((resolve) => {
        pending.set(id, resolve);
      });
      write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      const reply = await response;
      if (reply.error) throw new Error(JSON.stringify(reply.error));
      return reply.result as T;
    },
    closed: () => once(socket, "close"),
    frames,
    presence,
    socket,
  };
}

async function prepare() {
  const directory = mkdtempSync(path.join(realpathSync(tmpdir()), "akrt-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const endpoint = path.join(directory, "ipc");
  const dataDir = path.join(directory, "data");
  const legacyDevDataDir = path.join(directory, "legacy-dev");
  const home = path.join(directory, "home");
  mkdirSync(dataDir);
  mkdirSync(home);
  const portProbe = createServer().listen(0, "127.0.0.1");
  await once(portProbe, "listening");
  const address = portProbe.address();
  if (!address || typeof address === "string") throw new Error("Fixture port unavailable");
  await new Promise<void>((resolve) => portProbe.close(() => resolve()));
  writeFileSync(
    path.join(dataDir, "preferences.json"),
    JSON.stringify({
      mcp_network: { port: address.port, lan_enabled: false, lan_risk_accepted: false },
    }),
  );
  const environment = {
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    CODEX_HOME: path.join(home, ".codex"),
    DEVIN_SESSIONS_DIR: path.join(home, "devin"),
    AGENTKIB_HOME: path.join(home, ".agentkib"),
    AGENTKIB_APP_FLAVOR: "ai.agentkib.dev",
    AGENTKIB_LEGACY_DEV_DATA_DIR: legacyDevDataDir,
  };
  const serve = async (idleTimeoutMs = 250, version = APP_VERSION) => {
    const daemon = await serveLocalRuntime(
      endpoint,
      dataDir,
      { ...environment, AGENTKIB_APP_VERSION: version },
      idleTimeoutMs,
    );
    cleanups.push(daemon.close);
    return daemon;
  };
  const connect = async () => client(await connectLocalRuntime(endpoint));
  const attach = async (
    name: string,
    protocolVersion = PROTOCOL_VERSION as number,
    version = APP_VERSION,
  ) => {
    const desktop = await connect();
    const handshake = await desktop.request<RuntimeHandshakeResult & { boot: string }>(
      RUNTIME_METHODS.handshake,
      {
        protocolVersion,
        client: { name, version },
      },
    );
    await desktop.request(BACKEND_INITIALIZE, { dataDir });
    return { ...desktop, handshake };
  };
  return {
    attach,
    connect,
    dataDir,
    directory,
    endpoint,
    legacyDevDataDir,
    mcpPort: address.port,
    serve,
  };
}

async function fixture() {
  const setup = await prepare();
  return { ...setup, daemon: await setup.serve() };
}

it.skipIf(process.platform !== "darwin")(
  "keeps host shutdown pending until a shared process opened outside WebRead retires",
  async () => {
    const setup = await fixture();
    const authBase = path.join(setup.directory, "home", ".gemini");
    const run = Commands.prototype.run;
    vi.spyOn(Commands.prototype, "run").mockImplementation(
      function (this: Commands, program, args, options) {
        if (program !== "/bin/ps") return run.call(this, program, args, options);
        return Promise.resolve({
          bytes: Buffer.from(`1 0 /sbin/launchd\n${process.pid} 1 /fixture/backend\n`),
          error: "",
          success: true,
          truncated: false,
          exitCode: 0,
        });
      },
    );
    const nativeId = randomUUID();
    mkdirSync(authBase);
    mkdirSync(path.join(authBase, "antigravity-cli"), { recursive: true });
    writeFileSync(
      path.join(authBase, "antigravity-cli", "antigravity-oauth-token-unified"),
      "fixture-token",
      { mode: 0o600 },
    );
    const executable = realpathSync(process.execPath);
    const ticket = {} as nativeLaunch.AcpLaunchTicket;
    vi.spyOn(nativeLaunch, "prepareAntigravityControlLaunch").mockResolvedValue(ticket);
    const child = spawn(executable, ["-e", "process.stdin.resume()"], {
      detached: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const exited = once(child, "close");
    cleanups.push(async () => {
      child.stdin.end();
      await exited;
    });
    await once(child, "spawn");
    const shutdownStarted = Promise.withResolvers<void>();
    let confirmGroupExit: (() => void) | undefined;
    vi.spyOn(AntigravityAcp, "spawn").mockImplementation((_ticket, _args, _cwd, _env, options) => {
      const input = new PassThrough();
      const writer = new Writable({
        write(chunk, _encoding, done) {
          const frame = parseAcpJson(chunk) as { id: bigint; method: string };
          const result =
            frame.method === "initialize"
              ? {
                  protocolVersion: 1n,
                  agentInfo: { name: "Antigravity ACP Server", version: "1.5.27" },
                  agentCapabilities: {
                    loadSession: true,
                    sessionCapabilities: { resume: {}, close: {} },
                  },
                }
              : frame.method === "session/new"
                ? { sessionId: nativeId }
                : {};
          input.write(stringifyAcpJson({ jsonrpc: "2.0", id: frame.id, result }) + "\n");
          done();
        },
      });
      const client = new AntigravityAcp(input, writer, { sharedSessions: {}, timeout: 500 });
      vi.spyOn(client, "childPid", "get").mockReturnValue(child.pid!);
      const shutdown = client.shutdown.bind(client);
      vi.spyOn(client, "shutdown").mockImplementation(() => {
        shutdown();
        shutdownStarted.resolve();
      });
      confirmGroupExit = options?.afterExit;
      return client;
    });
    const owner = antigravitySharedProcess({
      authBase,
      dataDir: setup.dataDir,
      bindingHostId: "fixture-epoch",
      executable,
      environment: { HOME: path.dirname(authBase) },
    });
    const session = await owner.create({ workspace: setup.dataDir, onEvent: () => {} });
    const slotDir = path.join(setup.dataDir, "antigravity", "shared-slots", session.lease.slotId);
    writeFileSync(path.join(slotDir, "antigravity-oauth-token-unified"), "fixture-token", {
      mode: 0o600,
    });
    writeFileSync(path.join(slotDir, "antigravity-oauth-token-unified.tmp-old-pid"), "stale");
    await session.close();
    const finished = vi.fn();
    const closing = setup.daemon.close();
    void closing.then(finished);
    const first = await Promise.race([
      shutdownStarted.promise.then(() => "shutdown"),
      closing.then(() => "closed"),
    ]);
    try {
      expect(first).toBe("shutdown");
      expect(finished).not.toHaveBeenCalled();
      expect(readSharedSlotLease(setup.dataDir, authBase)?.state).toBe("active");
      expect(existsSync(path.join(slotDir, "antigravity-oauth-token-unified"))).toBe(true);
      expect(() => acquireAntigravityAuthLease(authBase, setup.dataDir)).toThrow(
        "session-managed-by-another-runtime",
      );
    } finally {
      child.stdin.end();
      await exited;
      confirmGroupExit?.();
      await closing;
    }
    expect(readSharedSlotLease(setup.dataDir, authBase)).toMatchObject({
      ...session.lease,
      state: "retired",
    });
    expect(existsSync(path.join(slotDir, "antigravity-oauth-token-unified"))).toBe(false);
    expect(existsSync(path.join(slotDir, "antigravity-oauth-token-unified.tmp-old-pid"))).toBe(
      true,
    );
    acquireAntigravityAuthLease(authBase, setup.dataDir)();
  },
);

it.skipIf(process.platform !== "darwin")(
  "reconciles an exited shared ACP lease before the next zero-message runtime is ready",
  async () => {
    const setup = await prepare();
    const authBase = path.join(setup.directory, "home", ".gemini");
    mkdirSync(authBase);
    const unlock = acquireAntigravityAuthLease(authBase, setup.dataDir);
    cleanups.push(unlock);
    const reservation = beginSharedSlotLease(setup.dataDir, {
      authBase,
      slotId: "synthetic-shared-slot",
      hostInstanceId: "prior-backend",
      bindingHostId: "binding-epoch",
    });
    if (reservation.status !== "reserved") throw new Error("could not reserve fixture lease");
    const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    const exited = once(child, "exit");
    cleanups.push(async () => {
      child.stdin.end();
      await exited;
    });
    await once(child, "spawn");
    const pid = child.pid!;
    const identity = macProcessExecutableIdentity(pid);
    if (!identity) throw new Error("missing fixture process identity");
    const { pgid, startTime } = identity;
    expect(
      activateSharedSlotLease(setup.dataDir, reservation.lease, { pid, pgid, startTime }),
    ).toBe(true);
    unlock();
    const active = readSharedSlotLease(setup.dataDir, authBase);
    expect(active?.state).toBe("active");

    const live = await setup.serve();
    // A live process without its old host lock is still not known to have exited.
    expect(readSharedSlotLease(setup.dataDir, authBase)).toEqual(active);
    expect(child.exitCode).toBeNull();
    await live.close();
    child.stdin.end();
    await exited;

    const otherHost = acquireAntigravityAuthLease(authBase, setup.dataDir);
    cleanups.push(otherHost);
    const busy = await setup.serve();
    expect(readSharedSlotLease(setup.dataDir, authBase)).toEqual(active);
    await busy.close();
    otherHost();

    const kill = process.kill;
    const probe = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid === -pgid && signal === 0)
        throw Object.assign(new Error("denied"), { code: "EPERM" });
      return kill(pid, signal);
    });
    const unknown = await setup.serve();
    try {
      expect(readSharedSlotLease(setup.dataDir, authBase)).toEqual(active);
      expect(probe).toHaveBeenCalledWith(-pgid, 0);
      expect(probe.mock.calls.filter(([pid]) => pid === -pgid)).toEqual([[-pgid, 0]]);
    } finally {
      probe.mockRestore();
      await unknown.close();
    }

    const cold = await setup.serve();
    const desktop = await setup.attach("zero-message-restart");
    expect(desktop.handshake.boot).toBeTruthy();
    expect(readSharedSlotLease(setup.dataDir, authBase)).toEqual({
      ...active,
      state: "retired",
      recordedAt: expect.any(Number),
    });
    await cold.close();
  },
);

it("binds prepared Codex queue reads to their admitted runtime connection", async () => {
  const setup = await fixture();
  const owner = await setup.attach("queue-reader");
  const workspace = await planNewWorkspace(owner, setup.directory);
  await registerWorkspace(owner, workspace);
  const nativeId = randomUUID();
  const store = new BackendStore(path.join(setup.dataDir, "agentkib.db"));
  let sessionId: string;
  try {
    store.sessions.sync(workspace.id, "codex", [
      {
        native_ref: nativeId,
        agent: "codex",
        title: "Synthetic read source",
        created_at: workspaceTime,
        updated_at: workspaceTime,
        message_count: 0,
        git_branch: null,
        archived: false,
        sidechain: false,
        availability: "readable",
        origin: "interactive",
        cwd: workspace.path,
      },
    ]);
    sessionId = store.sessions.id("codex", nativeId);
  } finally {
    store.close();
  }
  const upstream = {
    deliveryRequestId: "queue-reader-request",
    host: {
      target: "codex",
      request: {
        operation: "queue-list",
        sessionId,
        ownerWaitOnly: true,
      },
    },
  };
  const unadmitted = await setup.connect();
  await expect(unadmitted.request(READ_DELIVERY_READ, upstream)).rejects.toThrow(
    "Local runtime is unavailable for this client",
  );
  const other = await setup.attach("other-queue-reader");
  await expect(
    owner.request(READ_DELIVERY_READ, {
      host: { request: { operation: "queue-add", sessionId: "s", text: "fixture text" } },
    }),
  ).rejects.toThrow("invalid-request");

  const pending = await owner.request<ReadDeliveryReply<unknown>>(READ_DELIVERY_READ, upstream);
  expect(pending.result).toEqual({ data: [], complete: true, nextCursor: null });
  const candidate = pending.candidate;
  expect(candidate).toBeDefined();
  const binding = "a".repeat(43);
  const attempt = { candidate: candidate!.id, binding, target: candidate!.target };
  await expect(other.request(READ_DELIVERY_PREPARE, attempt)).rejects.toThrow(
    REMOTE_ERROR_CODES.sessionUnavailable,
  );
  for (const mismatch of [
    { requestId: "different-request" },
    { sessionId: "different-session" },
    { operation: "capabilities" },
    { role: "capabilities" },
  ]) {
    await expect(
      owner.request(READ_DELIVERY_PREPARE, {
        ...attempt,
        target: { ...attempt.target, ...mismatch },
      }),
    ).rejects.toThrow(REMOTE_ERROR_CODES.sessionUnavailable);
  }
  const ticket = await owner.request<ReadDeliveryTicket>(READ_DELIVERY_PREPARE, attempt);
  expect(ticket.instance).toBe(candidate!.instance);
  const handoff = vi.fn(() => pending.result);
  expect(consumeReadDelivery(setup.dataDir, candidate!.instance, ticket, binding, handoff)).toEqual(
    pending.result,
  );
  expect(() =>
    consumeReadDelivery(setup.dataDir, candidate!.instance, ticket, binding, handoff),
  ).toThrow();
  expect(handoff).toHaveBeenCalledTimes(1);
});

it("limits provider account actions to the admitted desktop socket and fixed inputs", async () => {
  const setup = await fixture();
  const method = "localRuntime.agentAccount";
  const unknownAction = { agent: "codex", action: "logout" };
  const unadmitted = await setup.connect();
  await expect(unadmitted.request(method, unknownAction)).rejects.toThrow(
    "Local runtime is unavailable for this client",
  );
  const desktop = await setup.attach("account-test");
  for (const request of [
    unknownAction,
    { agent: "cursor", action: "login" },
    { agent: "codex", action: "login", executable: "/untrusted" },
    { agent: "antigravity", action: "login", cwd: "/untrusted" },
  ])
    await expect(desktop.request(method, request)).rejects.toThrow("invalid_agent_account_request");
  await expect(
    desktop.request(method, { agent: "antigravity", action: "status" }),
  ).resolves.toMatchObject({ state: "unsupported", loginAvailable: expect.any(Boolean) });
});

it("keeps shared IPC connected while checking 129 distinct todo sources", async () => {
  const runtime = await fixture();
  const desktop = await runtime.attach("todo-summary");
  const workspace = { id: "workspace", path: runtime.dataDir, name: "Workspace" };
  const entries: UserTodoEntry[] = Array.from({ length: 129 }, (_, index) => ({
    id: randomUUID(),
    number: index + 1,
    revision: 1,
    workspaceId: workspace.id,
    kind: "action",
    state: "open",
    deferred: false,
    urgency: "normal",
    title: "Fixture",
    body: "Fixture",
    createdAt: "2026-12-04T00:00:00Z",
    updatedAt: "2026-12-04T00:00:00Z",
    source: { state: "released", sessionId: `source-${index}` },
  }));
  const batchStarted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let active = 0;
  let peak = 0;
  const original = TypeScriptBackend.prototype.handleAsync;
  vi.spyOn(TypeScriptBackend.prototype, "handleAsync").mockImplementation(
    async function (this: TypeScriptBackend, value, onAbort) {
      const rpc = value as { id: unknown; method: string; params: HostSessionRequest };
      if (rpc.method !== RUNTIME_METHODS.sessionRequest) return original.call(this, value, onAbort);
      const request = rpc.params.host.request;
      const reply = (result: unknown) => ({ jsonrpc: "2.0", id: rpc.id, result });
      if (request.operation === "user-todo") return reply({ count: entries.length, entries });
      if (request.operation === "catalog") return reply({ sessions: [], workspaces: [workspace] });
      if (request.operation !== "catalog-scope") return original.call(this, value, onAbort);
      peak = Math.max(peak, ++active);
      if (active === 8) batchStarted.resolve();
      await release.promise;
      active--;
      return reply({
        handled: true,
        session: {
          id: request.sessionId,
          agent: "codex",
          workspace_id: workspace.id,
          workspaceRegistered: true,
        },
      });
    },
  );
  const closed = desktop.closed().then(() => {
    throw new Error("Todo reads disconnected shared IPC");
  });
  const scopeReplica = new HostScopeReplica({
    registry: () => desktop.request<ScopeRegistry>(RUNTIME_METHODS.scopeRegistry),
    version: () => desktop.request<ScopeVersion>(RUNTIME_METHODS.scopeVersion),
  });
  scopeReplica.connect(desktop.handshake.boot);
  await scopeReplica.verifiedCatalogScope();
  const web = new WebAccessService({
    scopeReplica: () => scopeReplica,
    dataDir: runtime.dataDir,
    staticDir: runtime.dataDir,
    supportsCatalogScope: true,
    workspaceRequest: async () => [workspace],
    sessionRequest: (request) =>
      Promise.race([desktop.request(RUNTIME_METHODS.sessionRequest, request), closed]),
  });
  const pending = Promise.race([web.localRequest("catalog?taskSummary=1"), closed]);
  try {
    await Promise.race([
      batchStarted.promise,
      pending.then(() => {
        throw new Error("Summary finished before checking its links");
      }),
    ]);
    // This request enters the same socket behind the first batch. The runtime must
    // reach it while the source lookups are held, without filling its connection.
    await Promise.race([desktop.request(RUNTIME_METHODS.listWorkspaces), closed]);
    expect(peak).toBe(8);
    release.resolve();
    expect(await pending).toMatchObject({
      status: 200,
      body: { taskSummary: { userTodos: { entries } } },
    });
    expect(await desktop.request(RUNTIME_METHODS.listWorkspaces)).toEqual(expect.any(Array));
  } finally {
    release.resolve();
    await web.dispose();
  }
});

it("rechecks a deferred update before shutting down the last desktop's runtime", async () => {
  const runtime = await prepare();
  let queue: Awaited<ReturnType<DshBridge["quitQueue"]>> = [
    {
      sessionId: "native-queue",
      title: "Pending DSH work",
      agent: "deepseek-harness",
      signature: "same-writer:pending",
      count: 1,
    },
  ];
  let observe = () => {};
  vi.spyOn(DshBridge.prototype, "quitQueue").mockImplementation(async () => {
    observe();
    return queue;
  });
  const stop = vi.spyOn(DshBridge.prototype, "close");
  const daemon = await runtime.serve();
  const quitting = await runtime.attach("quitting");
  const nextRead = () =>
    new Promise<void>((resolve) => {
      observe = resolve;
    });
  const first = nextRead();
  await quitting.request(RUNTIME_METHODS.shutdown, { reason: "application-update" });
  await first;
  expect(stop).not.toHaveBeenCalled();
  queue = null;
  await nextRead();
  expect(stop).not.toHaveBeenCalled();
  queue = [];
  await daemon.closed;
  expect(stop).toHaveBeenCalledOnce();
});

it("preserves a changed native queue if it changed after the desktop approved quit", async () => {
  const runtime = await prepare();
  const pending = {
    sessionId: "native-queue",
    title: "Pending DSH work",
    agent: "deepseek-harness",
    signature: "same-writer:first",
    count: 1,
  };
  const readQueue = vi.spyOn(DshBridge.prototype, "quitQueue").mockResolvedValue([pending]);
  const stop = vi.spyOn(DshBridge.prototype, "close");
  const daemon = await runtime.serve();
  const quitting = await runtime.attach("quitting");
  const preview = await quitting.request<QuitWorkPreview>(RUNTIME_METHODS.quitWorkPrepare);
  expect(preview.work).toEqual([
    expect.objectContaining({ title: pending.title, resumable: false }),
  ]);
  const admission = { ticket: preview.ticket, reserve: false };
  await expect(quitting.request(RUNTIME_METHODS.quitWorkPrepare, { admission })).resolves.toEqual({
    allowed: true,
  });
  const rechecked = Promise.withResolvers<void>();
  readQueue.mockImplementationOnce(async () => {
    rechecked.resolve();
    return [{ ...pending, signature: "same-writer:replacement" }];
  });
  await quitting.request(RUNTIME_METHODS.shutdown, {
    quitWork: { ticket: preview.ticket, resume: false },
  });
  await rechecked.promise;
  expect(stop).not.toHaveBeenCalled();
  readQueue.mockResolvedValue([]);
  await daemon.closed;
  expect(stop).toHaveBeenCalledOnce();
});

it("carries the last desktop's confirmed install admission through shared shutdown", async () => {
  const runtime = await prepare();
  const queue = [
    {
      sessionId: "native-queue",
      title: "Pending DSH work",
      agent: "deepseek-harness",
      signature: "same-writer:pending",
      count: 2,
    },
  ];
  const readQueue = vi.spyOn(DshBridge.prototype, "quitQueue").mockResolvedValue(queue);
  const daemon = await runtime.serve(60_000);
  const quitting = await runtime.attach("quitting");
  const preview = await quitting.request<QuitWorkPreview>(RUNTIME_METHODS.quitWorkPrepare);
  const admission = { ticket: preview.ticket, reserve: true };
  expect(await quitting.request(RUNTIME_METHODS.quitWorkPrepare, { admission })).toEqual({
    allowed: true,
  });
  expect(readQueue).toHaveBeenCalledTimes(2);
  await quitting.request(RUNTIME_METHODS.shutdown, {
    reason: "application-update",
    quitWork: { ticket: preview.ticket, resume: true },
  });
  await daemon.closed;
  expect(readQueue).toHaveBeenCalledTimes(2);
  const journal = JSON.parse(readFileSync(path.join(runtime.dataDir, "quit-work.json"), "utf8"));
  expect(journal.entries).toEqual([
    expect.objectContaining({ sessionId: "native-queue", nativeQueueCount: 2, phase: "manual" }),
  ]);

  const successor = await runtime.serve(60_000, NEXT_APP_VERSION);
  const desktop = await runtime.attach("successor", PROTOCOL_VERSION, NEXT_APP_VERSION);
  const manual = await desktop.request(RUNTIME_METHODS.quitWorkList);
  expect(manual).toEqual([
    expect.objectContaining({ title: "Pending DSH work", openSession: true, resumable: false }),
  ]);
  await successor.close();
});

it("only lets a replacement confirm its own current preview after all old desktops leave", async () => {
  const runtime = await prepare();
  const queue = {
    sessionId: "native-queue",
    title: "Pending DSH work",
    agent: "deepseek-harness",
    signature: "same-writer:pending",
    count: 1,
  };
  const readQueue = vi.spyOn(DshBridge.prototype, "quitQueue").mockResolvedValue([queue]);
  const daemon = await runtime.serve(60_000);
  const desktop = await runtime.attach("old desktop");
  const successor = await runtime.connect();
  const identify = () =>
    successor.request(LOCAL_RUNTIME_IDENTITY, { requesterVersion: NEXT_APP_VERSION });
  const prepareQuit = () =>
    successor.request<LocalRuntimeReplacementQuitReply>(LOCAL_RUNTIME_REPLACEMENT_QUIT, {
      action: "prepare",
    });
  expect(await prepareQuit()).toEqual({ status: "blocked", reason: "expired" });
  expect(await identify()).toEqual({ version: APP_VERSION, replacementQuit: 1 });
  expect(await prepareQuit()).toEqual({ status: "blocked", reason: "desktops" });
  await desktop.request(RUNTIME_METHODS.shutdown);
  const prepared = await prepareQuit();
  expect(prepared).toMatchObject({
    status: "preview",
    preview: { work: [expect.objectContaining({ title: queue.title, resumable: false })] },
  });
  if (prepared.status !== "preview") throw new Error("Replacement preview unavailable");
  const confirmation = { action: "confirm", ticket: prepared.preview.ticket, resume: true };
  const otherSocket = await runtime.connect();
  await otherSocket.request(LOCAL_RUNTIME_IDENTITY, { requesterVersion: NEXT_APP_VERSION });
  expect(await otherSocket.request(LOCAL_RUNTIME_REPLACEMENT_QUIT, confirmation)).toEqual({
    status: "blocked",
    reason: "changed",
  });
  readQueue.mockResolvedValue([{ ...queue, signature: "same-writer:later" }]);
  expect(await successor.request(LOCAL_RUNTIME_REPLACEMENT_QUIT, confirmation)).toEqual({
    status: "blocked",
    reason: "changed",
  });
  readQueue.mockResolvedValue(null);
  const unreadable = await prepareQuit();
  if (unreadable.status !== "preview") throw new Error("Replacement preview unavailable");
  expect(unreadable.preview.reason).toBe(REMOTE_ERROR_CODES.quitWorkQueueUnconfirmed);
  const request = { ...confirmation, ticket: unreadable.preview.ticket };
  const entered = Promise.withResolvers<void>();
  const allow = Promise.withResolvers<void>();
  readQueue.mockImplementationOnce(async () => {
    entered.resolve();
    await allow.promise;
    return null;
  });
  const first = successor.request(LOCAL_RUNTIME_REPLACEMENT_QUIT, request);
  try {
    await entered.promise;
    expect(await successor.request(LOCAL_RUNTIME_REPLACEMENT_QUIT, request)).toEqual({
      status: "blocked",
      reason: "busy",
    });
  } finally {
    allow.resolve();
  }
  expect(await first).toEqual({ status: "closing" });
  await daemon.closed;
});

it.each([true, false])(
  "releases the last desktop after an unreadable native queue was allowed (ticket %s)",
  async (withTicket) => {
    const runtime = await prepare();
    vi.spyOn(DshBridge.prototype, "quitQueue").mockResolvedValue(null);
    const stop = vi.spyOn(DshBridge.prototype, "close");
    const daemon = await runtime.serve();
    const quitting = await runtime.attach("quitting");
    const preview = withTicket
      ? await quitting.request<QuitWorkPreview>(RUNTIME_METHODS.quitWorkPrepare)
      : undefined;
    if (preview) expect(preview.reason).toBe(REMOTE_ERROR_CODES.quitWorkQueueUnconfirmed);
    const confirmation = preview ? { ticket: preview.ticket } : { allowUnconfirmed: true };
    await expect(
      quitting.request(RUNTIME_METHODS.quitWorkPrepare, {
        admission: { reserve: false, ...confirmation },
      }),
    ).resolves.toEqual({ allowed: true });
    const disposition = preview
      ? { quitWork: { ticket: preview.ticket, resume: false } }
      : { reason: "user-quit", allowUnconfirmed: true };
    await quitting.request(RUNTIME_METHODS.shutdown, disposition);
    await daemon.closed;
    expect(stop).toHaveBeenCalledOnce();
  },
);

it.each([
  ["devices.json", "{"],
  ["identity.json", "{}"],
])("keeps the backend available when peer %s cannot be loaded", async (name, contents) => {
  const runtime = await prepare();
  const remoteDirectory = path.join(runtime.dataDir, "remote");
  const file = path.join(remoteDirectory, name);
  mkdirSync(remoteDirectory);
  writeFileSync(file, contents);
  await runtime.serve();

  const desktop = await runtime.attach("desktop");
  await expect(desktop.request(RUNTIME_METHODS.runtimeInfo)).resolves.toMatchObject({
    boot: desktop.handshake.boot,
  });
  await expect(desktop.request(RUNTIME_METHODS.listWorkspaces)).resolves.toEqual([]);
  for (const request of [
    { operation: "status" },
    { operation: "configure", enabled: true, address: "127.0.0.1:0", name: "Fixture" },
  ]) {
    await expect(desktop.request(RUNTIME_METHODS.remoteRequest, request)).rejects.toThrow(
      JSON.stringify({
        detail: REMOTE_ERROR_CODES.invalidSavedConfiguration,
        stage: "not-dispatched",
      }),
    );
  }
  expect(readFileSync(file, "utf8")).toBe(contents);
  expect(
    existsSync(
      path.join(remoteDirectory, name === "devices.json" ? "identity.json" : "devices.json"),
    ),
  ).toBe(false);
});

type DesktopClient = ReturnType<typeof client>;

interface ScopeVersion {
  boot: string;
  registry: number;
  attribution: number;
  digest: string;
}

interface ScopeRegistry extends ScopeVersion {
  workspaces: { id: string; name: string; path: string }[];
  indexEnabled: boolean;
}

const workspaceTime = "2026-11-29T00:00:00Z";
const workspaceContext = { agent_homes: [], agentkib_home: null };
const workspaceInspection = {
  summary: {
    manifest_workspace_id: null,
    status: "healthy",
    asset_count: 0,
    warning_count: 0,
    scanned_at: workspaceTime,
  },
  assets: [],
  error: null,
} satisfies WorkspaceInspection;

async function planNewWorkspace(desktop: DesktopClient, directory: string, name = "workspace") {
  const workspace = path.join(directory, name);
  mkdirSync(workspace);
  return desktop.request<WorkspacePlan>(BACKEND_PLAN_WORKSPACE, {
    operation: "add",
    path: workspace,
    context: workspaceContext,
  });
}

async function registerWorkspace(desktop: DesktopClient, plan: WorkspacePlan) {
  await desktop.request(RUNTIME_METHODS.addWorkspace, {
    path: plan.path,
    _plan: plan,
    _inspection: workspaceInspection,
  });
}

async function refreshDiscovery(
  desktop: DesktopClient,
  candidates: DiscoverySnapshot["candidates"] = [],
) {
  const snapshot = {
    candidates,
    installations: [],
    home_assets: [],
    errors: [],
    source_diagnostics: [],
  } satisfies DiscoverySnapshot;
  const plan = await desktop.request<DiscoveryPlan>(BACKEND_PLAN_DISCOVERY, {
    snapshot,
    context: workspaceContext,
  });
  return desktop.request(RUNTIME_METHODS.refreshDiscovery, {
    _plan: plan,
    _snapshot: snapshot,
    _inspections: plan.workspaces.map(({ id }) => ({ id, inspection: workspaceInspection })),
    _queuedAt: workspaceTime,
    _startedAt: workspaceTime,
  });
}

async function scopeFixture() {
  const runtime = await fixture();
  const desktop = await runtime.attach("desktop");
  const workspace = await planNewWorkspace(desktop, runtime.directory);
  await registerWorkspace(desktop, workspace);
  const version = await desktop.request<ScopeVersion>("scope.version");
  return { desktop, version, workspace };
}

async function scopedSubscriptionFixture() {
  const runtime = await fixture();
  const subscriber = await runtime.attach("subscriber");
  const other = await runtime.attach("other");
  const workspace = await planNewWorkspace(subscriber, runtime.directory);
  await registerWorkspace(subscriber, workspace);

  const nativeAgent = "devin";
  const nativeId = randomUUID();
  const seedSession = () => {
    const store = new BackendStore(path.join(runtime.dataDir, "agentkib.db"));
    try {
      store.sessions.sync(workspace.id, nativeAgent, [
        {
          native_ref: nativeId,
          agent: nativeAgent,
          title: "Synthetic subscription source",
          created_at: workspaceTime,
          updated_at: workspaceTime,
          message_count: 0,
          git_branch: null,
          archived: false,
          sidechain: false,
          availability: "readable",
          origin: "interactive",
          cwd: workspace.path,
        },
      ]);
      return store.sessions.id(nativeAgent, nativeId);
    } finally {
      store.close();
    }
  };
  const sessionId = seedSession();
  vi.spyOn(DevinSessionProvider.prototype, "live").mockResolvedValue({
    sessionId,
    workspaceId: workspace.id,
    status: "idle",
  });
  const history = { events: [], next_cursor: null, warnings: [] };
  const readHistory = vi.spyOn(SessionReaders.prototype, "events").mockResolvedValue(history);
  const subscribe = () =>
    subscriber.request<ScopedSessionReply<SessionSubscription>>(RUNTIME_METHODS.sessionRequest, {
      host: {
        scope: { workspaces: [workspace.id] },
        request: { operation: "subscribe", sessionId },
      },
    });
  const exclude = () => other.request(RUNTIME_METHODS.excludeWorkspace, { id: workspace.id });
  const unsubscribe = (client: DesktopClient, subscriptionId: string) =>
    client.request(RUNTIME_METHODS.sessionsUnsubscribe, { subscriptionId });
  const unrelatedChange = async () => {
    const unrelated = await planNewWorkspace(other, runtime.directory, "unrelated");
    await registerWorkspace(other, unrelated);
    await other.request(RUNTIME_METHODS.excludeWorkspace, { id: unrelated.id });
  };
  const restore = async () => {
    await registerWorkspace(other, workspace);
    seedSession();
  };
  return {
    subscriber,
    other,
    workspace,
    subscribe,
    exclude,
    restore,
    unsubscribe,
    readHistory,
    history,
    unrelatedChange,
  };
}

function holdScopedSubscriptionReply() {
  const completed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  cleanups.push(() => release.resolve());
  const handleAsync = TypeScriptBackend.prototype.handleAsync;
  vi.spyOn(TypeScriptBackend.prototype, "handleAsync").mockImplementation(
    async function (this: TypeScriptBackend, value, onAbort) {
      const reply = await handleAsync.call(this, value, onAbort);
      if (isScopedSubscriptionRequest(value) && !reply.error) {
        completed.resolve();
        await release.promise;
      }
      return reply;
    },
  );
  return { completed, release };
}

describe("scoped subscriptions over shared IPC", () => {
  it("returns only terminal state after another client excludes the workspace during seed", async () => {
    const f = await scopedSubscriptionFixture();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    cleanups.push(() => release.resolve());
    f.readHistory.mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return f.history;
    });
    const pending = f.subscribe();
    await Promise.race([
      started.promise,
      pending.then(() => {
        throw new Error("Subscription settled before reading its seed");
      }),
    ]);
    await f.exclude();
    release.resolve();

    const { scope, result } = await pending;
    expect(scope.session).toMatchObject({ workspaceId: f.workspace.id, changed: true });
    expect(result.events).toMatchObject([
      { type: "invalidate", payload: { reason: "access-changed", terminal: true } },
    ]);
    expect(result.events[0]?.payload).toEqual({ reason: "access-changed", terminal: true });
    await expect(f.unsubscribe(f.subscriber, result.subscriptionId)).resolves.toEqual({
      removed: false,
    });
  });

  it("discards a seed that outlived its binding even after the original workspace returns", async () => {
    const f = await scopedSubscriptionFixture();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    cleanups.push(() => release.resolve());
    f.readHistory.mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return f.history;
    });
    const pending = f.subscribe();
    await Promise.race([
      started.promise,
      pending.then(() => {
        throw new Error("Subscription settled before reading its seed");
      }),
    ]);
    await f.exclude();
    await f.restore();
    const fresh = await f.subscribe();
    expect(fresh.result.events[0]?.type).toBe("snapshot");
    expect(fresh.scope.session?.changed).toBeUndefined();

    release.resolve();
    const old = await pending;
    expect(old.scope.session).toMatchObject({ workspaceId: f.workspace.id, changed: true });
    expect(old.result.events[0]?.payload).toEqual({ reason: "access-changed", terminal: true });
  });

  it("routes active termination only to the owning socket and removes its subscription", async () => {
    const f = await scopedSubscriptionFixture();
    const { scope, result } = await f.subscribe();
    expect(scope.session).toMatchObject({ workspaceId: f.workspace.id, registered: true });
    expect(result.events).toMatchObject([{ type: "snapshot" }]);
    await expect(f.unsubscribe(f.other, result.subscriptionId)).resolves.toEqual({
      removed: false,
    });

    const ended = Promise.withResolvers<SessionStreamEvent>();
    const otherFrames: unknown[] = [];
    f.subscriber.frames.on("frame", (frame) => {
      if (frame.method === SESSION_EVENT_NOTIFICATION && frame.params.payload.terminal)
        ended.resolve(frame.params);
    });
    f.other.frames.on("frame", (frame) => {
      if (frame.method === SESSION_EVENT_NOTIFICATION) otherFrames.push(frame.params);
    });
    await f.exclude();
    expect(await ended.promise).toMatchObject({
      subscriptionId: result.subscriptionId,
      type: "invalidate",
      payload: { reason: "access-changed", terminal: true },
    });
    // The request reply is a barrier for any earlier frames on the other socket.
    await f.other.request(RUNTIME_METHODS.scopeVersion);
    expect(otherFrames).toEqual([]);
    await expect(f.unsubscribe(f.subscriber, result.subscriptionId)).resolves.toEqual({
      removed: false,
    });
  });

  it("fences a scoped seed when its RPC completed before the socket owns its subscription", async () => {
    const f = await scopedSubscriptionFixture();
    const { completed, release } = holdScopedSubscriptionReply();
    const pending = f.subscribe();
    await Promise.race([
      completed.promise,
      pending.then(() => {
        throw new Error("Subscription settled before the transport handoff");
      }),
    ]);
    await f.exclude();
    const { boot, registry, attribution } = await f.other.request<ScopeVersion>("scope.version");
    release.resolve();

    const { scope, result } = await pending;
    expect(scope).toMatchObject({
      boot,
      registry,
      attribution,
      session: { workspaceId: f.workspace.id, changed: true },
    });
    expect(result.events).toEqual([
      expect.objectContaining({
        type: "invalidate",
        payload: { reason: "access-changed", terminal: true },
      }),
    ]);
    await expect(f.unsubscribe(f.subscriber, result.subscriptionId)).resolves.toEqual({
      removed: false,
    });
  });

  it("keeps the checked seed across an unrelated change at transport egress", async () => {
    const f = await scopedSubscriptionFixture();
    const { completed, release } = holdScopedSubscriptionReply();
    const pending = f.subscribe();
    await Promise.race([
      completed.promise,
      pending.then(() => {
        throw new Error("Subscription settled before the transport handoff");
      }),
    ]);
    await f.unrelatedChange();
    const { boot, registry, attribution } = await f.other.request<ScopeVersion>("scope.version");
    release.resolve();

    const { scope, result } = await pending;
    expect(scope).toMatchObject({
      boot,
      registry,
      attribution,
      session: { workspaceId: f.workspace.id, registered: true },
    });
    expect(scope.session?.changed).toBeUndefined();
    expect(result.events).toMatchObject([{ type: "snapshot" }]);
    await expect(f.unsubscribe(f.subscriber, result.subscriptionId)).resolves.toEqual({
      removed: true,
    });
  });
});

describe("runtime scope registry", () => {
  it("shares the boot identifier across handshake, info and registry until a restart", async () => {
    const runtime = await fixture();
    const first = await runtime.attach("first");
    const snapshot = await first.request<ScopeRegistry>("scope.registry");
    expect(snapshot).toEqual({
      boot: first.handshake.boot,
      registry: 1,
      attribution: 1,
      digest: expect.any(String),
      workspaces: [],
      indexEnabled: true,
    });
    expect(snapshot.boot).toBeTruthy();
    expect(snapshot.digest).toBeTruthy();
    const { boot, registry, attribution, digest } = snapshot;
    await expect(first.request("scope.version")).resolves.toEqual({
      boot,
      registry,
      attribution,
      digest,
    });
    await expect(first.request(RUNTIME_METHODS.runtimeInfo)).resolves.toMatchObject({
      boot: snapshot.boot,
    });

    await registerWorkspace(first, await planNewWorkspace(first, runtime.directory));
    await runtime.daemon.close();
    await runtime.serve();
    const second = await runtime.attach("second");
    expect(second.handshake.boot).not.toBe(snapshot.boot);
    const restarted = await second.request<ScopeVersion>("scope.version");
    expect(restarted).toMatchObject({
      boot: second.handshake.boot,
      registry: 1,
      attribution: 1,
    });
    expect(restarted.digest).not.toBe(snapshot.digest);
  });

  it("broadcasts registration to both attached clients before returning the write", async () => {
    const runtime = await fixture();
    const first = await runtime.attach("first");
    const second = await runtime.attach("second");
    const workspace = await planNewWorkspace(first, runtime.directory);
    const before = await first.request<ScopeVersion>("scope.version");
    const order: string[] = [];
    const firstChange = Promise.withResolvers<unknown>();
    const secondChange = Promise.withResolvers<unknown>();
    first.frames.on("frame", (frame) => {
      if (frame.method === "scope.changed") {
        order.push("notification");
        firstChange.resolve(frame.params);
      } else if (frame.result?.id === workspace.id) {
        order.push("response");
      }
    });
    second.frames.on("frame", (frame) => {
      if (frame.method === "scope.changed") secondChange.resolve(frame.params);
    });

    await registerWorkspace(first, workspace);
    const after = {
      registry: before.registry + 1,
      attribution: before.attribution,
      boot: before.boot,
    };
    expect(await Promise.all([firstChange.promise, secondChange.promise])).toEqual([after, after]);
    expect(order).toEqual(["notification", "response"]);
    const snapshot = await second.request<ScopeRegistry>("scope.registry");
    expect(snapshot).toEqual({
      ...after,
      digest: expect.any(String),
      workspaces: [{ id: workspace.id, name: "workspace", path: workspace.path }],
      indexEnabled: true,
    });
    expect(snapshot.digest).not.toBe(before.digest);
  });

  it("advances the registry version when refreshing a workspace", async () => {
    const { desktop, version, workspace } = await scopeFixture();
    const plan = await desktop.request<WorkspacePlan>(BACKEND_PLAN_WORKSPACE, {
      operation: "refresh",
      id: workspace.id,
      context: workspaceContext,
    });
    await desktop.request(RUNTIME_METHODS.refreshWorkspace, {
      id: workspace.id,
      _plan: plan,
      _inspection: workspaceInspection,
    });
    await expect(desktop.request("scope.version")).resolves.toEqual({
      ...version,
      registry: version.registry + 1,
    });
  });

  it("recomputes the digest from the current registration even without a version notification", async () => {
    const runtime = await fixture();
    const desktop = await runtime.attach("desktop");
    const workspace = await planNewWorkspace(desktop, runtime.directory);
    await registerWorkspace(desktop, workspace);
    const before = await desktop.request<ScopeVersion>("scope.version");
    const moved = path.join(runtime.directory, "moved-workspace");
    mkdirSync(moved);
    const db = new DatabaseSync(path.join(runtime.dataDir, "agentkib.db"));
    try {
      db.prepare("UPDATE workspaces SET canonical_path=? WHERE id=?").run(moved, workspace.id);
    } finally {
      db.close();
    }

    const after = await desktop.request<ScopeRegistry>("scope.registry");
    expect(after).toMatchObject({
      boot: before.boot,
      registry: before.registry,
      attribution: before.attribution,
      workspaces: [{ id: workspace.id, path: moved }],
    });
    expect(after.digest).not.toBe(before.digest);
    await expect(desktop.request("scope.version")).resolves.toEqual({
      ...before,
      digest: after.digest,
    });
  });

  it("removes the workspace and advances both versions on exclusion", async () => {
    const { desktop, version, workspace } = await scopeFixture();
    await desktop.request(RUNTIME_METHODS.excludeWorkspace, { id: workspace.id });
    const snapshot = await desktop.request<ScopeRegistry>("scope.registry");
    expect(snapshot).toMatchObject({
      registry: version.registry + 1,
      attribution: version.attribution + 1,
      workspaces: [],
    });
    expect(snapshot.digest).not.toBe(version.digest);
  });

  it("advances the registry version and invalidates the catalog on restoring an exclusion", async () => {
    const { desktop, workspace } = await scopeFixture();
    await desktop.request(RUNTIME_METHODS.excludeWorkspace, { id: workspace.id });
    const beforeRestore = await desktop.request<ScopeVersion>("scope.version");
    const invalidate = vi.spyOn(SessionStreamHub.prototype, "invalidateCatalog");
    await desktop.request(RUNTIME_METHODS.restoreExcludedWorkspace, { path: workspace.path });
    await expect(desktop.request("scope.version")).resolves.toEqual({
      ...beforeRestore,
      registry: beforeRestore.registry + 1,
    });
    expect(invalidate).toHaveBeenCalledOnce();
    await expect(desktop.request("scope.registry")).resolves.toMatchObject({ workspaces: [] });
  });

  it("keeps a manually added workspace registered while its directory is unavailable", async () => {
    const { desktop, version, workspace } = await scopeFixture();
    const offline = workspace.path + ".offline";
    fs.renameSync(workspace.path, offline);
    await expect(refreshDiscovery(desktop)).resolves.toMatchObject({
      status: { state: "succeeded" },
    });
    await expect(desktop.request<ScopeRegistry>("scope.registry")).resolves.toMatchObject({
      ...version,
      registry: version.registry + 1,
      workspaces: [{ id: workspace.id, path: workspace.path }],
    });
    const listedWorkspace = (status: string) => [
      {
        id: workspace.id,
        path: workspace.path,
        status,
        sources: [expect.objectContaining({ evidence: "manual" })],
      },
    ];
    await expect(desktop.request(RUNTIME_METHODS.listWorkspaces)).resolves.toMatchObject(
      listedWorkspace("attention"),
    );

    fs.renameSync(offline, workspace.path);
    await expect(refreshDiscovery(desktop)).resolves.toMatchObject({
      status: { state: "succeeded" },
    });
    await expect(desktop.request(RUNTIME_METHODS.listWorkspaces)).resolves.toMatchObject(
      listedWorkspace("healthy"),
    );
    await expect(desktop.request<ScopeVersion>("scope.version")).resolves.toEqual({
      ...version,
      registry: version.registry + 2,
    });
  });

  it("advances both versions when discovery drops a missing discovery-only workspace", async () => {
    const runtime = await fixture();
    const desktop = await runtime.attach("desktop");
    const workspace = path.join(runtime.directory, "discovered");
    mkdirSync(workspace);
    await refreshDiscovery(desktop, [
      {
        path: workspace,
        evidence: "scan-marker",
        source_agent: null,
        last_active_at: workspaceTime,
        session_count: 0,
        repository_group_id: null,
      },
    ]);
    const version = await desktop.request<ScopeRegistry>("scope.registry");
    expect(version.workspaces).toMatchObject([{ path: workspace }]);

    rmSync(workspace, { recursive: true });
    await expect(refreshDiscovery(desktop)).resolves.toMatchObject({
      status: { state: "succeeded" },
    });
    const after = await desktop.request<ScopeRegistry>("scope.registry");
    expect(after).toMatchObject({
      registry: version.registry + 1,
      attribution: version.attribution + 1,
      workspaces: [],
    });
    expect(after.digest).not.toBe(version.digest);
  });

  it("advances the registry version when explicitly clearing an empty session index", async () => {
    const { desktop, version, workspace } = await scopeFixture();
    await desktop.request(RUNTIME_METHODS.clearSessionIndex, { workspaceId: workspace.id });
    await expect(desktop.request("scope.version")).resolves.toEqual({
      ...version,
      registry: version.registry + 1,
    });
  });

  it("advances the registry version and changes the digest when toggling indexing", async () => {
    const { desktop, version } = await scopeFixture();
    await desktop.request(RUNTIME_METHODS.setSessionIndexEnabled, { enabled: false });
    const disabled = await desktop.request<ScopeRegistry>("scope.registry");
    expect(disabled).toMatchObject({ registry: version.registry + 1, indexEnabled: false });
    expect(disabled.digest).not.toBe(version.digest);
    await desktop.request(RUNTIME_METHODS.setSessionIndexEnabled, { enabled: true });
    await expect(desktop.request("scope.registry")).resolves.toMatchObject({
      registry: disabled.registry + 1,
      indexEnabled: true,
      digest: version.digest,
    });
  });

  it("publishes a persisted indexing change even if cleaning up its temp path fails", async () => {
    const runtime = await fixture();
    const desktop = await runtime.attach("desktop");
    const before = await desktop.request<ScopeVersion>("scope.version");
    const events: unknown[] = [];
    desktop.frames.on("frame", (frame) => {
      if (frame.method === "scope.changed") events.push(frame.params);
    });
    const cleanup = fs.rmSync;
    const failure = vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
      if (String(target).startsWith(path.join(runtime.dataDir, "preferences.json.")))
        throw new Error("injected preferences temp cleanup failure");
      cleanup(target, options);
    });
    syncBuiltinESMExports();
    try {
      await expect(
        desktop.request(RUNTIME_METHODS.setSessionIndexEnabled, { enabled: false }),
      ).rejects.toThrow("injected preferences temp cleanup failure");
    } finally {
      failure.mockRestore();
      syncBuiltinESMExports();
    }
    const after = await desktop.request<ScopeRegistry>("scope.registry");
    expect(after).toMatchObject({ registry: before.registry + 1, indexEnabled: false });
    expect(after.digest).not.toBe(before.digest);
    expect(events).toEqual([
      { boot: before.boot, registry: before.registry + 1, attribution: before.attribution },
    ]);
  });

  it("keeps both versions unchanged when a native scan indexes a new session", async () => {
    const { desktop, version, workspace } = await scopeFixture();
    const listings: Record<string, NativeListing> = {
      "claude-code": {
        sessions: [
          {
            native_ref: randomUUID(),
            agent: "claude-code",
            title: "Synthetic new session",
            created_at: workspaceTime,
            updated_at: workspaceTime,
            message_count: 1,
            git_branch: null,
            archived: false,
            sidechain: false,
            availability: "readable",
            origin: "interactive",
            cwd: workspace.path,
          },
        ],
        incomplete: false,
      },
    };
    vi.spyOn(SessionReaders.prototype, "list").mockImplementation(
      async (agent) => listings[agent] ?? { sessions: [], incomplete: false },
    );
    await desktop.request(RUNTIME_METHODS.refreshWorkspaceSessions, {
      workspaceId: workspace.id,
      force: true,
    });
    await expect(
      desktop.request(RUNTIME_METHODS.workspaceSessions, { workspaceId: workspace.id }),
    ).resolves.toMatchObject([{ title: "Synthetic new session", workspace_id: workspace.id }]);
    await expect(desktop.request("scope.version")).resolves.toEqual(version);
  });
});

describe("shared local runtime service", () => {
  it("traces authenticated requests in the runtime profile without storing request values", async () => {
    const runtime = await fixture();
    const desktop = await runtime.attach("private-device-name");
    await desktop.request(RUNTIME_METHODS.listScanRoots);
    await desktop.request(RUNTIME_METHODS.sessionRequest, {
      host: {
        request: {
          operation: "catalog",
          readerScope: "account:private-reader",
          catalogCaller: "remote",
        },
      },
    });
    await desktop.request(RUNTIME_METHODS.sessionsSubscribe, { sessionId: "" });
    await desktop.request(RUNTIME_METHODS.claudeManaged, { operation: "schedule-list" });
    await expect(
      desktop.request(RUNTIME_METHODS.sessionRequest, {
        operation: "live",
        sessionId: "synthetic-missing-session",
      }),
    ).rejects.toThrow();
    await runtime.daemon.close();
    const contents = readFileSync(localRuntimeTracePaths(runtime.dataDir)[0]!, "utf8");
    const rows = contents
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "runtime", state: "started" }),
        expect.objectContaining({ kind: "catalog-read", caller: "remote", count: 1 }),
        expect.objectContaining({ kind: "catalog-read", caller: "stream-reconcile", count: 1 }),
        ...[
          "ledger",
          "index-rows",
          "aliases",
          "external-turns",
          "claude-records",
          "projection",
          "serialization",
        ].map((stage) =>
          expect.objectContaining({
            kind: "catalog-read-stage",
            stage,
            durationMs: expect.any(Number),
          }),
        ),
        expect.objectContaining({
          kind: "request",
          method: RUNTIME_METHODS.listScanRoots,
          lane: "read",
          outcome: "completed",
        }),
        expect.objectContaining({
          kind: "request",
          method: RUNTIME_METHODS.claudeManaged,
          operation: "schedule-list",
          outcome: "completed",
        }),
        expect.objectContaining({
          kind: "request",
          method: RUNTIME_METHODS.sessionRequest,
          operation: "live",
          stage: "runtime-dispatch",
          outcome: "failed",
          reason: expect.any(String),
        }),
      ]),
    );
    for (const value of [
      "private-device-name",
      "private-reader",
      "synthetic-missing-session",
      runtime.dataDir,
    ])
      expect(contents).not.toContain(value);
    expect(rows.filter((row) => row.kind === "request").every((row) => !row.session)).toBe(true);
  });

  it("joins matching workspace reads until execution starts, within the same reader scope", async () => {
    const runtime = await fixture();
    const desktop = await runtime.attach("desktop");
    const second = await runtime.attach("second");
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const read = vi.spyOn(SessionIndex.prototype, "read").mockImplementation(() => {
      started.resolve();
      return release.promise.then(() => []);
    });
    const params = { workspaceId: "workspace", readerScope: "account:one" };
    const frames: string[] = [];
    const buffer = (line: string) => frames.push(line);
    const firstRead = desktop.request(RUNTIME_METHODS.workspaceSessions, params, buffer);
    const matchingRead = desktop.request(RUNTIME_METHODS.workspaceSessions, params, buffer);
    const otherRead = desktop.request(
      RUNTIME_METHODS.workspaceSessions,
      { ...params, readerScope: "account:two" },
      buffer,
    );
    desktop.socket.write(frames.join(""));
    await started.promise;
    const freshRead = second.request(RUNTIME_METHODS.workspaceSessions, params);
    try {
      await second.request(RUNTIME_METHODS.runtimeInfo);
      expect(read).toHaveBeenCalledTimes(3);
    } finally {
      release.resolve();
    }
    expect(await Promise.all([firstRead, matchingRead, otherRead, freshRead])).toEqual([
      [],
      [],
      [],
      [],
    ]);
    await second.request(RUNTIME_METHODS.workspaceSessions, params);
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("keeps an in-flight shadow outside the foreground IPC limit and stall aliases", async () => {
    const runtime = await fixture();
    const desktop = await runtime.attach("desktop");
    const disconnected = desktop.closed().then(() => {
      throw new Error("The desktop IPC socket was closed by a shadow probe");
    });
    const startedShadow = Promise.withResolvers<unknown>();
    const releaseShadow = Promise.withResolvers<void>();
    const startedForeground = Promise.withResolvers<void>();
    const releaseForeground = Promise.withResolvers<void>();
    const original = TypeScriptBackend.prototype.handleAsync;
    const sessionId = "fixture-private-shadow-session";
    const input = {
      host: {
        request: { operation: "catalog-scope", sessionId },
        scope: { workspaces: "registered" },
      },
    };
    let waiting = 0;
    let shadows = 0;
    vi.spyOn(TypeScriptBackend.prototype, "handleAsync").mockImplementation(
      function (this: TypeScriptBackend, frame, onAbort) {
        const rpc = frame as { id: unknown; method: string };
        if (rpc.method === RUNTIME_METHODS.sessionRequest) {
          shadows++;
          startedShadow.resolve(frame);
          return releaseShadow.promise.then(() => ({ jsonrpc: "2.0", id: rpc.id, result: true }));
        }
        if (rpc.method === RUNTIME_METHODS.workspaceSessions) {
          if (++waiting === 127) startedForeground.resolve();
          return releaseForeground.promise.then(() => ({ jsonrpc: "2.0", id: rpc.id, result: [] }));
        }
        return original.call(this, frame, onAbort);
      },
    );

    // Observe the real admission result even when the daemon drops the optional
    // reply to keep it out of the foreground output buffer.
    const decisions = new EventEmitter();
    const decide = LocalRuntimeScopeShadow.prototype.request;
    vi.spyOn(LocalRuntimeScopeShadow.prototype, "request").mockImplementation(function (
      this: LocalRuntimeScopeShadow,
      ...args
    ) {
      const decision = decide.apply(this, args);
      decisions.emit("decision", decision);
      return decision;
    });
    const probe = (params: unknown) => {
      const decision = once(decisions, "decision").then(([result]) => result);
      const received = desktop
        .request(LOCAL_RUNTIME_SCOPE_SHADOW, params)
        .then((result) => ({ result }));
      return Promise.race([decision, received, disconnected]);
    };

    // Receiving a required reply does not guarantee the server's write has
    // completed, in particular when using a Windows named pipe.
    const flushForeground = async () => {
      const sent = Promise.withResolvers<void>();
      const write = TLSSocket.prototype.write;
      const observer = vi.spyOn(TLSSocket.prototype, "write").mockImplementation(function (
        this: TLSSocket,
        ...args
      ) {
        const [frame] = args;
        if (
          this !== desktop.socket &&
          typeof frame === "string" &&
          frame.includes('"app_version":')
        )
          return write.call(this, frame, (error) => (error ? sent.reject(error) : sent.resolve()));
        return Reflect.apply(write, this, args);
      });
      try {
        await Promise.race([
          Promise.all([desktop.request(RUNTIME_METHODS.runtimeInfo), sent.promise]),
          disconnected,
        ]);
      } finally {
        observer.mockRestore();
      }
    };
    await flushForeground();
    await expect(
      probe({
        host: { ...input.host, request: { ...input.host.request, operation: "events" } },
      }),
    ).resolves.toMatchObject({ error: { code: -32602, message: "Invalid parameters" } });
    expect(shadows).toBe(0);
    await flushForeground();

    let now = performance.now();
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const shadow = probe(input);
    const foreground: Promise<unknown>[] = [];
    try {
      expect(await Promise.race([startedShadow.promise, shadow, disconnected])).toMatchObject({
        method: RUNTIME_METHODS.sessionRequest,
        params: input,
      });

      // The next foreground request records a stall while the shadow probe is active.
      now += 2_201;
      const batch: string[] = [];
      for (let index = 0; index < 127; index++) {
        foreground.push(
          desktop.request(RUNTIME_METHODS.workspaceSessions, {}, (line) => batch.push(line)),
        );
      }
      desktop.socket.write(batch.join(""));
      await Promise.race([startedForeground.promise, disconnected]);

      const skipped = probe(input);
      const foregroundAtLimit = desktop.request(RUNTIME_METHODS.runtimeInfo);
      await expect(skipped).resolves.toMatchObject({ result: null });
      await expect(Promise.race([foregroundAtLimit, disconnected])).resolves.toMatchObject({
        boot: desktop.handshake.boot,
      });
      releaseShadow.resolve();
      await expect(shadow).resolves.toMatchObject({ result: true });
      // Once the probe settles, existing foreground work still prevents a second probe.
      await expect(probe(input)).resolves.toMatchObject({ result: null });
      expect(shadows).toBe(1);
    } finally {
      releaseShadow.resolve();
      releaseForeground.resolve();
    }
    await Promise.race([Promise.all(foreground), disconnected]);
    await runtime.daemon.close();
    const diagnostics = await readRuntimeDiagnostics(runtime.dataDir);
    expect(diagnostics.recentStalls.flatMap(({ active }) => active)).toContainEqual({
      method: LOCAL_RUNTIME_SCOPE_SHADOW,
    });
    expect(JSON.stringify(diagnostics)).not.toContain(sessionId);
    expect(
      diagnostics.recentStalls.flatMap(({ active }) => active).every(({ session }) => !session),
    ).toBe(true);
  });

  it("drops a shadow reply behind foreground TLS write backlog", async () => {
    const runtime = await fixture();
    const desktop = await runtime.attach("desktop");
    const accepted = Promise.withResolvers<unknown>();
    const release = Promise.withResolvers<void>();
    const checkedOutput = Promise.withResolvers<void>();
    const original = TypeScriptBackend.prototype.handleAsync;
    vi.spyOn(TypeScriptBackend.prototype, "handleAsync").mockImplementation(
      function (this: TypeScriptBackend, frame, onAbort) {
        const rpc = frame as { id: unknown; method: string };
        if (rpc.method !== RUNTIME_METHODS.sessionRequest)
          return original.call(this, frame, onAbort);
        accepted.resolve(rpc.id);
        return release.promise.then(() => ({ jsonrpc: "2.0", id: rpc.id, result: true }));
      },
    );
    const replies = vi.fn();
    desktop.frames.on("frame", replies);
    const shadow = desktop.request(LOCAL_RUNTIME_SCOPE_SHADOW, {
      host: {
        request: { operation: "catalog-scope", sessionId: "outbound-backlog-fixture" },
        scope: { workspaces: "registered" },
      },
    });
    try {
      const id = await Promise.race([accepted.promise, shadow]);
      expect(id).toEqual(expect.any(Number));
      const backlog = vi
        .spyOn(TLSSocket.prototype, "writableLength", "get")
        .mockImplementation(() => {
          checkedOutput.resolve();
          return 64;
        });
      try {
        release.resolve();
        await checkedOutput.promise;
      } finally {
        backlog.mockRestore();
      }
      await expect(desktop.request(RUNTIME_METHODS.runtimeInfo)).resolves.toMatchObject({
        boot: desktop.handshake.boot,
      });
      expect(replies).not.toHaveBeenCalledWith(expect.objectContaining({ id }));
    } finally {
      release.resolve();
    }
  });

  it("serves the host workspace lookup when the read lane is full", async () => {
    const runtime = await fixture();
    const desktop = await runtime.attach("desktop");
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let active = 0;
    const hang = () => {
      if (++active === 12) started.resolve();
      return release.promise.then(() => []);
    };
    vi.spyOn(SessionIndex.prototype, "read").mockImplementation(hang);
    vi.spyOn(Git.prototype, "request").mockImplementation(hang);
    const pending = [
      ...Array.from({ length: 8 }, (_, id) =>
        desktop.request(RUNTIME_METHODS.workspaceSessions, { workspaceId: String(id) }),
      ),
      ...Array.from({ length: 4 }, () => desktop.request(RUNTIME_METHODS.workspaceGitHistory)),
    ];
    try {
      await started.promise;
      await expect(desktop.request(RUNTIME_METHODS.listScanRoots)).rejects.toThrow(
        '{"code":-32000,"message":"AgentKib command failed","data":{"detail":"queue-full","stage":"not-dispatched"}}',
      );
      await expect(desktop.request(RUNTIME_METHODS.listWorkspaces)).resolves.toEqual([]);
    } finally {
      release.resolve();
    }
    await Promise.all(pending);
    await runtime.daemon.close();
    const trace = readFileSync(localRuntimeTracePaths(runtime.dataDir)[0]!, "utf8");
    const rows = trace
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(rows).toContainEqual(
      expect.objectContaining({
        kind: "request",
        method: RUNTIME_METHODS.listScanRoots,
        outcome: "refused",
        reason: "queue-full",
      }),
    );
  });

  it("shares one backend and session source across clients of the same version", async () => {
    const runtime = await fixture();
    const stable = await runtime.attach("stable");
    const first = await stable.request<SessionSubscription>(RUNTIME_METHODS.sessionsSubscribe, {
      sessionId: "",
    });
    const dev = await runtime.attach("dev");
    const second = await dev.request<SessionSubscription>(RUNTIME_METHODS.sessionsSubscribe, {
      sessionId: "",
    });
    expect(second.subscriptionId).not.toBe(first.subscriptionId);
    expect(second.events[0]).toMatchObject({
      epoch: first.events[0]!.epoch,
      runtimeBootId: first.events[0]!.runtimeBootId,
    });
    expect(
      await dev.request(RUNTIME_METHODS.sessionsUnsubscribe, {
        subscriptionId: first.subscriptionId,
      }),
    ).toEqual({ removed: false });

    const closed = stable.closed();
    await stable.request(RUNTIME_METHODS.shutdown);
    await closed;
    await expect(dev.request(RUNTIME_METHODS.runtimeInfo)).resolves.toMatchObject({
      data_dir: runtime.dataDir,
    });
    expect(
      await dev.request(RUNTIME_METHODS.sessionsUnsubscribe, {
        subscriptionId: second.subscriptionId,
      }),
    ).toEqual({ removed: true });

    dev.socket.destroy();
    await runtime.daemon.closed;
    await expect(connectLocalRuntime(runtime.endpoint)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("applies quit work only when the last desktop explicitly leaves and the runtime stops", async () => {
    const runtime = await fixture();
    const stop = vi.spyOn(QuitWork.prototype, "stop");
    const leaving = await runtime.attach("leaving");
    const remaining = await runtime.attach("remaining");

    const leavingClosed = leaving.closed();
    await leaving.request(RUNTIME_METHODS.shutdown, {
      quitWork: { ticket: randomUUID(), resume: true },
    });
    await leavingClosed;
    expect(stop).not.toHaveBeenCalled();

    const decision = { ticket: randomUUID(), resume: false };
    const remainingClosed = remaining.closed();
    await remaining.request(RUNTIME_METHODS.shutdown, { quitWork: decision });
    await remainingClosed;
    expect(stop).not.toHaveBeenCalled();
    await runtime.daemon.closed;
    expect(stop).toHaveBeenCalledExactlyOnceWith(decision);
  });

  it.each(["resume", "manual", "replacement", "application-update"] as const)(
    "recovers the right work on shared runtime replacement (%s)",
    async (mode) => {
      const explicit = mode === "resume" || mode === "manual";
      const resumeSelected = mode !== "manual";
      const runtime = await prepare();
      const oldRuntime = await runtime.serve(1_250);
      const sessionId = "managed-claude-session";
      const turnId = randomUUID();
      const evidence = { turnId, checkpoint: "native-transcript-verified" };
      const catalogRow = {
        id: sessionId,
        agent: "claude-code",
        title: "Managed Claude",
        availability: "readable",
        continuation: { status: "running", executionLocation: "agentkib" },
      };
      vi.spyOn(ClaudeManagedReadOwner.prototype, "catalog").mockReturnValue([
        catalogRow,
        {
          ...catalogRow,
          id: "terminal-session",
          continuation: { status: "running", executionLocation: "terminal" },
        },
      ]);
      const candidate = vi
        .spyOn(ClaudeManagedReadOwner.prototype, "quitCandidate")
        .mockResolvedValue({ turnId });
      const interrupt = vi
        .spyOn(ClaudeManagedReadOwner.prototype, "interruptForQuit")
        .mockResolvedValue(evidence);
      const checkAfterQuit = vi
        .spyOn(ClaudeManagedReadOwner.prototype, "checkAfterQuit")
        .mockResolvedValue(true);
      const resume = vi
        .spyOn(ClaudeManagedReadOwner.prototype, "resumeAfterQuit")
        .mockResolvedValue("continued");

      const quitting = await runtime.attach("quitting");
      await expect(
        quitting.request(RUNTIME_METHODS.setQuitResumePreference, { value: !resumeSelected }),
      ).resolves.toMatchObject({ resume_after_quit: !resumeSelected });
      const preview = explicit
        ? await quitting.request<QuitWorkPreview>(RUNTIME_METHODS.quitWorkPrepare)
        : undefined;
      if (preview) {
        expect(preview.resumeByDefault).toBe(!resumeSelected);
        expect(preview.work).toEqual([
          {
            id: expect.any(String),
            title: "Managed Claude",
            agent: "claude-code",
            resumable: true,
          },
        ]);
      }

      const upgrade = await runtime.connect();
      const upgradeClosed = upgrade.closed();
      await expect(
        upgrade.request(
          LOCAL_RUNTIME_IDENTITY,
          mode === "application-update" ? {} : { requesterVersion: NEXT_APP_VERSION },
        ),
      ).resolves.toEqual({
        version: APP_VERSION,
        ...(mode !== "application-update" && { replacementQuit: 1 }),
      });
      await expect(quitting.request(LOCAL_RUNTIME_PRESENCE)).resolves.toEqual({
        peers: 0,
        primary: true,
      });
      expect(interrupt).not.toHaveBeenCalled();
      await quitting.request(
        RUNTIME_METHODS.shutdown,
        preview
          ? { quitWork: { ticket: preview.ticket, resume: resumeSelected } }
          : mode === "application-update"
            ? { reason: mode }
            : {},
      );
      await expect(
        upgrade.request(RUNTIME_METHODS.handshake, {
          protocolVersion: PROTOCOL_VERSION,
          client: { name: "upgrade", version: NEXT_APP_VERSION },
        }),
      ).rejects.toThrow("Local runtime version does not match");
      await expect(
        upgrade.request(BACKEND_INITIALIZE, { dataDir: runtime.dataDir }),
      ).rejects.toThrow("Local runtime is unavailable for this client");
      await expect(runtime.serve(250, NEXT_APP_VERSION)).rejects.toThrow(
        "session-managed-by-another-runtime",
      );
      await oldRuntime.closed;
      await upgradeClosed;
      expect(candidate).toHaveBeenCalledExactlyOnceWith(sessionId, expect.any(Function));
      expect(interrupt).toHaveBeenCalledExactlyOnceWith(sessionId, turnId);
      expect(resume).not.toHaveBeenCalled();

      await runtime.serve(250, NEXT_APP_VERSION);
      expect(resume).not.toHaveBeenCalled();
      const reopened = await runtime.attach("reopened", PROTOCOL_VERSION, NEXT_APP_VERSION);
      await expect(reopened.request(LOCAL_RUNTIME_IDENTITY)).resolves.toEqual({
        version: NEXT_APP_VERSION,
      });
      await reopened.request(BACKEND_INITIALIZE, { dataDir: runtime.dataDir });
      const interrupted = await reopened.request(RUNTIME_METHODS.quitWorkList);
      if (resumeSelected) {
        expect(interrupted).toEqual([]);
        expect(resume).toHaveBeenCalledExactlyOnceWith(
          sessionId,
          evidence,
          preview?.work[0]?.id ?? expect.any(String),
          expect.stringContaining(
            preview ? "interrupted when AgentKib quit" : "interrupted by an AgentKib upgrade",
          ),
          expect.any(Function),
        );
      } else {
        expect(resume).not.toHaveBeenCalled();
        expect(checkAfterQuit).toHaveBeenCalledExactlyOnceWith(
          sessionId,
          evidence,
          expect.any(Function),
        );
        expect(interrupted).toEqual([
          {
            ...preview?.work[0],
            sessionId,
            status: "interrupted",
          },
        ]);
      }
    },
  );

  it("does not apply replacement policy to a confirmed quit without a ticket", async () => {
    const runtime = await prepare();
    const daemon = await runtime.serve();
    const prepareWork = vi.spyOn(QuitWork.prototype, "prepare");
    const quitting = await runtime.attach("quitting");
    const upgrade = await runtime.connect();
    await upgrade.request(LOCAL_RUNTIME_IDENTITY, { requesterVersion: NEXT_APP_VERSION });
    await quitting.request(RUNTIME_METHODS.shutdown, { reason: "user-quit" });
    await daemon.closed;
    expect(prepareWork).not.toHaveBeenCalled();
  });

  it("drops the quit decision when a desktop of the same version reopens the shared runtime", async () => {
    const runtime = await prepare();
    const daemon = await runtime.serve(750);
    const stop = vi.spyOn(QuitWork.prototype, "stop");
    const leaving = await runtime.attach("leaving");
    const leavingClosed = leaving.closed();
    await leaving.request(RUNTIME_METHODS.shutdown, {
      quitWork: { ticket: randomUUID(), resume: true },
    });
    await leavingClosed;
    const reopened = await runtime.connect();
    await expect(reopened.request(LOCAL_RUNTIME_IDENTITY)).resolves.toEqual({
      version: APP_VERSION,
    });
    await reopened.request(RUNTIME_METHODS.handshake, {
      protocolVersion: PROTOCOL_VERSION,
      client: { name: "reopened", version: APP_VERSION },
    });
    await reopened.request(BACKEND_INITIALIZE, { dataDir: runtime.dataDir });
    expect(stop).not.toHaveBeenCalled();

    reopened.socket.destroy();
    await daemon.closed;
    expect(stop).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it("does not let a competing launch or unauthenticated client own the backend", async () => {
    const runtime = await fixture();
    const desktop = await runtime.attach("desktop");
    await expect(runtime.serve()).rejects.toThrow("session-managed-by-another-runtime");
    const raw = createConnection(localRuntimePaths(runtime.endpoint).endpoint);
    const closed = once(raw, "close");
    raw.write("agentkib.handshake\n");
    await closed;
    await expect(runtime.attach("old", PROTOCOL_VERSION - 1)).rejects.toThrow(
      "Incompatible protocol version",
    );
    await expect(desktop.request(RUNTIME_METHODS.runtimeInfo)).resolves.toMatchObject({
      data_dir: runtime.dataDir,
    });
  });

  it("assigns primary duties to the earliest compatible client and announces failover", async () => {
    const runtime = await fixture();
    const stable = await runtime.attach("stable");
    await expect(stable.request(LOCAL_RUNTIME_PRESENCE)).resolves.toEqual({
      peers: 0,
      primary: true,
    });
    const dev = await runtime.attach("dev");
    await expect(dev.request(LOCAL_RUNTIME_PRESENCE)).resolves.toEqual({
      peers: 1,
      primary: false,
    });
    await expect.poll(() => stable.presence.at(-1)).toEqual({ peers: 1, primary: true });

    const closed = stable.closed();
    await stable.request(RUNTIME_METHODS.shutdown);
    await closed;
    await expect.poll(() => dev.presence.at(-1)).toEqual({ peers: 0, primary: true });

    const relaunchedStable = await runtime.attach("stable");
    await expect(relaunchedStable.request(LOCAL_RUNTIME_PRESENCE)).resolves.toEqual({
      peers: 1,
      primary: false,
    });
    await expect.poll(() => dev.presence.at(-1)).toEqual({ peers: 1, primary: true });
  });

  it("restores the remaining client's cost observer when the latest observer leaves", async () => {
    const runtime = await fixture();
    const cost = vi.spyOn(LocalCosts.prototype, "observe").mockResolvedValue(undefined);
    const stable = await runtime.attach("stable");
    const dev = await runtime.attach("dev");
    await stable.request(RUNTIME_METHODS.observeLocalCosts, { provider: "codex" });
    await dev.request(RUNTIME_METHODS.observeLocalCosts, { provider: null });
    expect(cost).toHaveBeenLastCalledWith("codex", false);
    await dev.request(RUNTIME_METHODS.observeLocalCosts, { provider: "claude" });
    expect(cost).toHaveBeenLastCalledWith("claude", false);

    const closed = dev.closed();
    await dev.request(RUNTIME_METHODS.shutdown);
    await closed;
    await expect.poll(() => cost.mock.calls.at(-1)?.[0]).toBe("codex");
    await stable.request(RUNTIME_METHODS.observeLocalCosts, { provider: null });
    expect(cost).toHaveBeenLastCalledWith(null, false);
  });

  it.each(["claude-bridge", "dsh-bridge"])(
    "rejects a held %s lease in the old Dev profile",
    async (bridge) => {
      const runtime = await prepare();
      const directory = path.join(runtime.legacyDevDataDir, bridge);
      mkdirSync(directory, { recursive: true });
      const release = acquirePortableFileLease(path.join(directory, "broker.lock"));
      try {
        await expect(runtime.serve()).rejects.toThrow(
          "older AgentKib runtime holds a local Agent bridge",
        );
        expect(existsSync(path.join(runtime.dataDir, "agentkib.db"))).toBe(false);
      } finally {
        release();
      }
      const daemon = await runtime.serve();
      await daemon.close();
    },
  );

  it("checks the older mandatory MCP listener before opening the shared database", async () => {
    const runtime = await prepare();
    const legacy = createServer((socket) => {
      socket.destroy();
    });
    legacy.listen(runtime.mcpPort, "127.0.0.1");
    await once(legacy, "listening");
    try {
      await expect(runtime.serve()).rejects.toThrow("local AgentKib MCP port is in use");
      expect(existsSync(path.join(runtime.dataDir, "agentkib.db"))).toBe(false);
      expect(legacy.listening).toBe(true);
    } finally {
      await new Promise<void>((resolve) => legacy.close(() => resolve()));
    }
  });
});

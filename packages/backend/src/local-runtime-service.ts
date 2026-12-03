import { randomBytes } from "node:crypto";
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setImmediate as nextIoTurn } from "node:timers/promises";
import type { Server } from "node:tls";
import {
  RUNTIME_METHODS,
  SESSION_EVENT_NOTIFICATION,
  type LocalCostProvider,
  type QuitWorkDecision,
} from "@agentkib/runtime-protocol";
import { TypeScriptBackend } from "./index";
import {
  catalogReadTraceEnabled,
  finishCatalogReadStage,
  startCatalogReadStage,
} from "./catalog-read-trace";
import { startLocalRuntimeDiagnostics } from "./local-runtime-activity";
import type { LocalRuntimeRequestObservation } from "./local-runtime-request-result";
import {
  assertPrivateRuntimePath,
  createLocalRuntimeServer,
  LOCAL_RUNTIME_IDENTITY,
  LOCAL_RUNTIME_PRESENCE,
  LOCAL_RUNTIME_PRESENCE_CHANGED,
  LOCAL_RUNTIME_SCOPE_SHADOW,
  localRuntimePaths,
  type LocalRuntimeIdentity,
  type LocalRuntimePresence,
} from "./local-runtime-ipc";
import { acquirePortableFileLease, existingFileLeaseBusy } from "./managed-session-lock";
import { BACKEND_INITIALIZE } from "./migration";
import { readPreferences } from "./preferences";
import { quitWorkDecisionSchema } from "./sessions/quit-work";
import { restrictRemotePath } from "./remote-tls";
import {
  finalizeScopedSubscriptionReply,
  isScopedSubscriptionRequest,
  scopeTerminated,
} from "./session-stream";

const MAX_CLIENTS = 32;
const MAX_PENDING_RPC = 128;
const MAX_FRAME_BYTES = 64 * 1024 * 1024;
const IDLE_TIMEOUT_MS = 15_000;
const REPLACEMENT_REQUEST_TTL_MS = 60_000;

type RecordValue = Record<string, unknown>;
type Client = { socket: Socket; requests: number; observesMemory: boolean; ending?: boolean };

function record(value: unknown): RecordValue | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as RecordValue)
    : undefined;
}

function request(method: string, params: unknown, id: unknown = 0) {
  return { jsonrpc: "2.0", id, method, params };
}

function failure(id: unknown, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

export function isLocalRuntimeScopeShadow(value: unknown): boolean {
  const frame = record(value);
  return frame?.jsonrpc === "2.0" && frame.method === LOCAL_RUNTIME_SCOPE_SHADOW;
}

/** One best-effort probe per backend, outside the ordinary RPC capacity. */
export class LocalRuntimeScopeShadow {
  #flight?: Promise<unknown>;

  async request(
    value: unknown,
    idle: () => boolean,
    dispatch: (value: unknown) => Promise<unknown>,
  ): Promise<unknown> {
    const frame = record(value);
    const id = frame?.id ?? null;
    const skipped = { jsonrpc: "2.0", id, result: null };
    if (this.#flight || !idle()) return skipped;
    const params = record(frame?.params);
    const host = record(params?.host);
    const input = record(host?.request);
    if (
      !params ||
      Object.keys(params).length !== 1 ||
      !host ||
      Object.keys(host).length !== 2 ||
      !record(host.scope) ||
      !input ||
      Object.keys(input).length !== 2 ||
      input.operation !== "catalog-scope" ||
      typeof input.sessionId !== "string" ||
      input.sessionId.length < 1 ||
      input.sessionId.length > 256
    )
      return failure(id, -32602, "Invalid parameters");

    const flight = nextIoTurn()
      .then(() =>
        idle() ? dispatch(request(RUNTIME_METHODS.sessionRequest, params, id)) : skipped,
      )
      .catch(() => skipped);
    this.#flight = flight;
    try {
      return await flight;
    } finally {
      this.#flight = undefined;
    }
  }

  drain() {
    return this.#flight;
  }
}

function unlinkPrivatePath(file: string, kind: "file" | "socket") {
  try {
    // The lease and parent-directory check already protect this pathname. A daemon may
    // have died between listen() creating its socket and tightening the mode.
    assertPrivateRuntimePath(file, kind, false);
    unlinkSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function privateRoot(root: string) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  assertPrivateRuntimePath(root, "directory");
  if (process.platform === "win32") restrictRemotePath(root, true);
}

async function assertNoLegacyRuntime(dataDir: string, environment: NodeJS.ProcessEnv) {
  const legacyDirs = new Set([dataDir, environment.AGENTKIB_LEGACY_DEV_DATA_DIR]);
  for (const directory of legacyDirs) {
    if (!directory) continue;
    for (const bridge of ["claude-bridge", "dsh-bridge"]) {
      if (existingFileLeaseBusy(path.join(directory, bridge, "broker.lock")))
        throw new Error(
          "An older AgentKib runtime holds a local Agent bridge. Close it and retry.",
        );
    }
  }

  // The attached backend opens SQLite before binding its mandatory MCP listener.
  // Refuse an existing listener before attempting our own database initialization.
  const network = record(readPreferences(dataDir).mcp_network);
  const configuredPort = network?.port;
  const port =
    typeof configuredPort === "number" &&
    Number.isInteger(configuredPort) &&
    configuredPort >= 1 &&
    configuredPort <= 65535 &&
    typeof network?.lan_enabled === "boolean" &&
    typeof network.lan_risk_accepted === "boolean"
      ? configuredPort
      : environment.AGENTKIB_APP_FLAVOR === "ai.agentkib.dev"
        ? 47654
        : 47653;
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      reject(
        new Error(
          "The local AgentKib MCP port is in use. Close any older AgentKib runtime and retry.",
        ),
      );
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED") resolve();
      else reject(new Error("Could not verify the local AgentKib MCP port", { cause: error }));
    });
    socket.setTimeout(1_000, () => {
      socket.destroy();
      reject(new Error("Timed out checking the local AgentKib MCP port"));
    });
  });
}

function writeFrame(
  client: Client,
  message: unknown,
  { bestEffort = false, catalog = false }: { bestEffort?: boolean; catalog?: boolean } = {},
) {
  const { socket } = client;
  if (socket.destroyed || socket.writableEnded || (bestEffort && socket.writableLength !== 0))
    return;
  const startedAt = catalog ? startCatalogReadStage() : undefined;
  const frame = `${JSON.stringify(message)}\n`;
  if (catalog) finishCatalogReadStage("serialization", startedAt);
  if (socket.writableLength + Buffer.byteLength(frame) > MAX_FRAME_BYTES) {
    if (!bestEffort) socket.destroy();
    return;
  }
  socket.write(frame);
}

function readFrames(socket: Socket, onFrame: (value: string) => void) {
  const decoder = new StringDecoder("utf8");
  let partial = "";
  let bytes = 0;
  socket.on("data", (chunk: Buffer) => {
    if (socket.writableEnded) return;
    const text = decoder.write(chunk);
    let start = 0;
    for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n", start)) {
      const line = text.slice(start, end);
      if (bytes + Buffer.byteLength(line) > MAX_FRAME_BYTES) return socket.destroy();
      onFrame(partial + line);
      if (socket.destroyed || socket.writableEnded) return;
      partial = "";
      bytes = 0;
      start = end + 1;
    }
    const tail = text.slice(start);
    bytes += Buffer.byteLength(tail);
    if (bytes > MAX_FRAME_BYTES) return socket.destroy();
    partial += tail;
  });
}

/** Own the one backend for this local user while any authenticated desktop is attached. */
export async function serveLocalRuntime(
  root: string,
  dataDir: string,
  environment: NodeJS.ProcessEnv,
  idleTimeoutMs = IDLE_TIMEOUT_MS,
  createNativeHistory?: () => import("./native-history-work").NativeHistoryWork,
  catalogCheckoutWorkerFilename?: string,
) {
  if (!path.isAbsolute(dataDir)) throw new Error("Local runtime data directory must be absolute");
  const paths = localRuntimePaths(root);
  const identity: LocalRuntimeIdentity = { version: environment.AGENTKIB_APP_VERSION ?? "0.13.0" };
  privateRoot(paths.root);
  const release = acquirePortableFileLease(paths.lock);
  const key = randomBytes(32);
  const clients = new Set<Client>();
  // Handshake completion orders the desktop duties, independent of socket accept order.
  const compatibleClients = new Set<Client>();
  const subscriptions = new Map<string, Client>();
  const costObservers = new Map<Client, LocalCostProvider>();
  const pending = new Set<Promise<void>>();
  const scopeShadow = new LocalRuntimeScopeShadow();
  let finishClose!: () => void;
  const closed = new Promise<void>((resolve) => {
    finishClose = resolve;
  });
  let listener: Server | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  let lastQuitDecision: QuitWorkDecision | undefined;
  let lastQuitAllowsUnconfirmed = false;
  let lastQuitReason: "application-update" | "user-quit" | undefined;
  let replacementExpiresAt = 0;
  let closing = false;
  let endpointOwned = false;
  let keyOwned = false;

  const backend = new TypeScriptBackend(
    environment,
    (method, params) => {
      const frame = { jsonrpc: "2.0", method, params };
      if (method === SESSION_EVENT_NOTIFICATION) {
        const id = record(params)?.subscriptionId;
        if (typeof id !== "string") return;
        const client = subscriptions.get(id);
        if (scopeTerminated(params)) subscriptions.delete(id);
        if (client) writeFrame(client, frame);
        return;
      }
      for (const client of compatibleClients) writeFrame(client, frame);
    },
    createNativeHistory,
    catalogCheckoutWorkerFilename,
  );
  const diagnostics = startLocalRuntimeDiagnostics(dataDir, (method) =>
    backend.runtimeMethodPolicy(method),
  );

  function presence(client: Client): LocalRuntimePresence {
    return {
      peers: compatibleClients.size - 1,
      primary: compatibleClients.values().next().value === client,
    };
  }

  function publishPresence() {
    for (const client of compatibleClients) {
      writeFrame(client, {
        jsonrpc: "2.0",
        method: LOCAL_RUNTIME_PRESENCE_CHANGED,
        params: presence(client),
      });
    }
  }

  function removeSubscription(id: string) {
    subscriptions.delete(id);
    return backend.handleAsync(
      request(RUNTIME_METHODS.sessionsUnsubscribe, { subscriptionId: id }),
    );
  }

  function observedCostProvider() {
    return [...costObservers.values()].at(-1) ?? null;
  }

  function onClientClose(client: Client) {
    clients.delete(client);
    const changed = compatibleClients.delete(client);
    if (closing) return;
    if (client.observesMemory && ![...clients].some((peer) => peer.observesMemory))
      void backend.handleAsync(request(RUNTIME_METHODS.nativeMemoryObserve, { active: false }));
    const previous = observedCostProvider();
    if (costObservers.delete(client) && observedCostProvider() !== previous)
      void backend.handleAsync(
        request(RUNTIME_METHODS.observeLocalCosts, { provider: observedCostProvider() }),
      );
    for (const [id, subscriber] of subscriptions)
      if (subscriber === client) void removeSubscription(id);
    if (changed) {
      publishPresence();
      scheduleIdleCheck();
    }
  }

  const admitted = (client: Client) => !closing && compatibleClients.has(client);

  async function dispatch(
    client: Client,
    value: unknown,
    observe: (observation: LocalRuntimeRequestObservation) => void,
  ) {
    const onAbort = () => observe("cancelled");
    const respond = (reply: unknown, catalog = false) => {
      writeFrame(client, reply, { catalog });
      return reply;
    };
    const incoming = record(value);
    const id = incoming?.id ?? null;
    const method = incoming?.method;
    const params = record(incoming?.params);
    if (!incoming || incoming.jsonrpc !== "2.0" || typeof method !== "string")
      return respond(failure(id, -32600, "Invalid JSON-RPC request"));
    if (method === LOCAL_RUNTIME_IDENTITY) {
      // An authenticated version probe is not a desktop joining the runtime.
      // Remember the replacement without disturbing compatible peers or a user's quit choice.
      if (
        !closing &&
        typeof params?.requesterVersion === "string" &&
        params.requesterVersion.length > 0 &&
        params.requesterVersion !== identity.version
      )
        replacementExpiresAt = performance.now() + REPLACEMENT_REQUEST_TTL_MS;
      return respond({ jsonrpc: "2.0", id, result: identity });
    }
    if (method === RUNTIME_METHODS.handshake) {
      const reply = await backend.handleAsync(value, onAbort);
      if (!reply.error && record(params?.client)?.version !== identity.version)
        return respond(failure(id, -32001, "Local runtime version does not match"));
      const joined =
        !reply.error &&
        !closing &&
        clients.has(client) &&
        !client.ending &&
        !compatibleClients.has(client);
      if (joined) {
        compatibleClients.add(client);
        lastQuitDecision = undefined;
        lastQuitAllowsUnconfirmed = false;
        lastQuitReason = undefined;
        clearTimeout(idleTimer);
      }
      respond(reply);
      if (joined) publishPresence();
      return reply;
    }
    if (!admitted(client)) {
      observe("not-dispatched");
      return respond(failure(id, -32001, "Local runtime is unavailable for this client"));
    }
    if (method === LOCAL_RUNTIME_PRESENCE)
      return respond({ jsonrpc: "2.0", id, result: presence(client) });
    if (
      method === RUNTIME_METHODS.quitWorkPrepare &&
      compatibleClients.size > 1 &&
      record(params?.admission)
    )
      return respond({ jsonrpc: "2.0", id, result: { allowed: true } });
    if (method === BACKEND_INITIALIZE) {
      // RuntimeRouter sends this on every window connection and transport reconnect.
      const exactDirectory =
        typeof params?.dataDir === "string" &&
        path.resolve(params.dataDir) === path.resolve(dataDir);
      const reply = respond(
        exactDirectory
          ? { jsonrpc: "2.0", id, result: null }
          : failure(id, -32602, "Local runtime data directory does not match"),
      );
      if (exactDirectory) backend.activateQuitWork();
      return reply;
    }
    if (method === RUNTIME_METHODS.shutdown) {
      // A quit decision can only accompany the last desktop leaving. The actual stop
      // still waits for idle; a desktop joining the same runtime cancels the decision.
      if (compatibleClients.size === 1) {
        lastQuitDecision = quitWorkDecisionSchema.safeParse(params?.quitWork).data;
        const reason = params?.reason;
        lastQuitAllowsUnconfirmed = reason === "user-quit" && params?.allowUnconfirmed === true;
        lastQuitReason =
          reason === "application-update" || reason === "user-quit" ? reason : undefined;
      }
      // A peer can quit as soon as it receives this reply, before this socket closes.
      client.ending = true;
      compatibleClients.delete(client);
      // DesktopRuntimeHost expects a reply and then an exit. This is just its transport.
      const reply = { jsonrpc: "2.0", id, result: null };
      client.socket.end(`${JSON.stringify(reply)}\n`);
      publishPresence();
      scheduleIdleCheck();
      return reply;
    }
    if (
      method === RUNTIME_METHODS.sessionsUnsubscribe &&
      typeof params?.subscriptionId === "string"
    ) {
      if (subscriptions.get(params.subscriptionId) !== client)
        return respond({ jsonrpc: "2.0", id, result: { removed: false } });
      subscriptions.delete(params.subscriptionId);
    }
    if (
      method === RUNTIME_METHODS.nativeMemoryObserve &&
      typeof params?.active === "boolean" &&
      Object.keys(params).length === 1
    ) {
      client.observesMemory = params.active;
      value = request(method, { active: [...clients].some((peer) => peer.observesMemory) }, id);
    }
    if (method === RUNTIME_METHODS.observeLocalCosts) {
      const provider = params?.provider;
      if (provider === "codex" || provider === "claude" || provider === null) {
        costObservers.delete(client);
        if (provider) costObservers.set(client, provider);
        value = request(method, { provider: observedCostProvider() }, id);
      }
    }
    const reply = await backend.handleAsync(value, onAbort);
    const scopedSubscription = isScopedSubscriptionRequest(value);
    if ((method === RUNTIME_METHODS.sessionsSubscribe || scopedSubscription) && !reply.error) {
      if (scopedSubscription)
        reply.result = finalizeScopedSubscriptionReply(reply.result, (result) =>
          backend.finalizeScopedSubscription(result),
        );
      const subscription = record(scopedSubscription ? record(reply.result)?.result : reply.result);
      const subscriptionId = subscription?.subscriptionId;
      if (
        scopedSubscription &&
        Array.isArray(subscription?.events) &&
        scopeTerminated(subscription.events[0])
      )
        return respond(reply);
      if (typeof subscriptionId === "string") {
        if (client.socket.destroyed || !clients.has(client)) {
          await removeSubscription(subscriptionId);
          return reply;
        }
        subscriptions.set(subscriptionId, client);
      }
    }
    const catalog =
      !reply.error &&
      catalogReadTraceEnabled() &&
      (method === RUNTIME_METHODS.sessionRequest
        ? record(record(params?.host)?.request)?.operation === "catalog"
        : method === RUNTIME_METHODS.webRequest && params?.operation === "catalog");
    return respond(reply, catalog);
  }

  function onClient(socket: Socket) {
    const client: Client = { socket, requests: 0, observesMemory: false };
    if (closing) return socket.destroy();
    clients.add(client);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => onClientClose(client));
    readFrames(socket, (line) => {
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        if (client.requests >= MAX_PENDING_RPC) return socket.destroy();
        const reply = failure(null, -32700, "Parse error");
        diagnostics.activity.begin("other")?.(reply, "not-dispatched");
        writeFrame(client, reply);
        return;
      }
      if (isLocalRuntimeScopeShadow(value)) {
        const finish = diagnostics.activity.beginRequest(value);
        const idle = () =>
          admitted(client) &&
          !client.ending &&
          !socket.destroyed &&
          !socket.writableEnded &&
          socket.writableLength === 0 &&
          pending.size === 0;
        void scopeShadow
          .request(value, idle, (probe) => backend.handleAsync(probe))
          .then((reply) => {
            writeFrame(client, reply, { bestEffort: true });
            finish?.(reply);
          });
        return;
      }
      if (client.requests >= MAX_PENDING_RPC) return socket.destroy();
      const finish = diagnostics.activity.beginRequest(value);
      let observation: LocalRuntimeRequestObservation | undefined;
      client.requests++;
      const task = dispatch(client, value, (result) => {
        observation = result;
      })
        .then(
          (reply) => finish?.(reply, observation),
          () => {
            socket.destroy();
            finish?.(undefined, observation);
          },
        )
        .finally(() => {
          client.requests--;
          pending.delete(task);
        });
      pending.add(task);
    });
    return socket;
  }

  async function close(quitWork?: QuitWorkDecision, upgrade = false) {
    if (closing) return closed;
    closing = true;
    clearTimeout(idleTimer);
    try {
      const stopped = new Promise<void>((resolve) => {
        if (!listener?.listening) resolve();
        else listener.close(() => resolve());
      });
      for (const client of clients) client.socket.destroy();
      // Read the live providers while they can still verify their exact active turns.
      const decision = upgrade ? await backend.prepareUpgradeQuitWork() : quitWork;
      backend.cancelPendingOperations();
      await Promise.allSettled([...pending, scopeShadow.drain()]);
      await backend.closeAsync(decision, upgrade);
      await stopped;
    } finally {
      await diagnostics.close();
      try {
        if (keyOwned) unlinkPrivatePath(paths.key, "file");
        if (endpointOwned && process.platform !== "win32")
          unlinkPrivatePath(paths.endpoint, "socket");
      } finally {
        release();
        finishClose();
      }
    }
  }

  const noActiveDesktops = () => !closing && compatibleClients.size === 0;

  function scheduleIdleCheck() {
    if (!noActiveDesktops()) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      void closeWhenIdle().catch(() => {
        process.exitCode = 1;
      });
    }, idleTimeoutMs);
  }

  async function closeWhenIdle() {
    if (!noActiveDesktops()) return;
    const decision = lastQuitDecision;
    const allowed = await backend.admitQuit(decision?.ticket, true, lastQuitAllowsUnconfirmed);
    if (!noActiveDesktops() || decision !== lastQuitDecision) {
      if (allowed) backend.cancelQuitAdmission();
      scheduleIdleCheck();
      return;
    }
    if (!allowed) {
      scheduleIdleCheck();
      return;
    }
    const upgrade =
      !decision &&
      lastQuitReason !== "user-quit" &&
      (lastQuitReason === "application-update" || performance.now() < replacementExpiresAt);
    await close(decision, upgrade);
  }

  try {
    await assertNoLegacyRuntime(dataDir, environment);
    unlinkPrivatePath(paths.key, "file");
    if (process.platform !== "win32") unlinkPrivatePath(paths.endpoint, "socket");
    const initialized = diagnostics.activity.begin(BACKEND_INITIALIZE);
    const init = await backend.handleAsync(request(BACKEND_INITIALIZE, { dataDir }));
    initialized?.(init);
    if (init.error) throw new Error("Local runtime initialization failed", { cause: init.error });
    const server = createLocalRuntimeServer(key, onClient);
    server.maxConnections = MAX_CLIENTS;
    listener = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(paths.endpoint, () => {
        server.off("error", reject);
        endpointOwned = true;
        resolve();
      });
    });
    server.on(
      "error",
      () =>
        void close().catch(() => {
          process.exitCode = 1;
        }),
    );
    if (process.platform !== "win32") restrictRemotePath(paths.endpoint);
    // Publish only after the full key and the accepting socket have private permissions.
    const temporaryKey = path.join(paths.root, `key-${randomBytes(12).toString("hex")}.tmp`);
    try {
      writeFileSync(temporaryKey, key, { mode: 0o600, flag: "wx" });
      if (process.platform === "win32") restrictRemotePath(temporaryKey);
      renameSync(temporaryKey, paths.key);
      keyOwned = true;
    } finally {
      unlinkPrivatePath(temporaryKey, "file");
    }
    scheduleIdleCheck();
    return { close, closed };
  } catch (error) {
    await close();
    throw error;
  }
}

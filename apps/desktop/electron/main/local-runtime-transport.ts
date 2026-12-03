import {
  LOCAL_RUNTIME_IDENTITY,
  LOCAL_RUNTIME_REPLACEMENT_QUIT,
  localRuntimeKeyGeneration,
  localRuntimeLeaseBusy,
  openLocalRuntime,
  tryAcquireLocalRuntimeLaunchLease,
  type LocalRuntimeIdentity,
  type LocalRuntimePresence,
  type LocalRuntimeReplacementQuitBlockedReason,
  type LocalRuntimeReplacementQuitReply,
  type LocalRuntimeReplacementQuitRequest,
} from "@agentkib/backend/local-runtime-ipc";
import { activatePackagedWindowsRuntime } from "@agentkib/backend/windows-store-process";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import type { Socket } from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import type { QuitWorkPreview } from "@agentkib/runtime-protocol";
import {
  RuntimeTransportCancelledError,
  type RuntimeTransport,
  type RuntimeTransportOptions,
} from "./runtime-transport";

const ATTACH_TIMEOUT_MS = 18_000;
const HANDOFF_TIMEOUT_MS = 60_000;
const IDENTITY_TIMEOUT_MS = 3_000;
const RETRY_MS = 120;
const REPLACEMENT_RETRY_DELAYS_MS = [1_000, 2_000, 3_000];
const REPLACEMENT_RETRY_WINDOW_MS = 8_000; // Six seconds of backoff plus the host's two-second admission check.

interface LocalRuntimeTransportConfig {
  root: string;
  dataDir: string;
  electronPath: string;
  spawnProcess?: typeof spawn;
  confirmReplacement?: (
    preview: QuitWorkPreview,
    signal: AbortSignal,
  ) => Promise<{ resume: boolean } | undefined>;
}

export function createLocalRuntimeTransport(
  options: RuntimeTransportOptions,
  config: LocalRuntimeTransportConfig,
): RuntimeTransport {
  return new LocalRuntimeTransport(options, config);
}

function canStartAfter(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ECONNREFUSED";
}

async function probeRuntime<T>(
  socket: Socket,
  signal: AbortSignal,
  method: string,
  params: unknown,
) {
  signal.throwIfAborted();
  const lines = createInterface({ input: socket, crlfDelay: Infinity });
  try {
    const id = method === LOCAL_RUNTIME_IDENTITY ? "local-runtime-identity" : method;
    const replyLine = once(lines, "line", {
      signal: AbortSignal.any([signal, AbortSignal.timeout(IDENTITY_TIMEOUT_MS)]),
    });
    socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    const [line] = await replyLine;
    const reply = JSON.parse(line) as {
      jsonrpc?: unknown;
      id?: unknown;
      result?: T;
      error?: { code?: unknown; message?: unknown };
    } | null;
    if (reply?.jsonrpc !== "2.0" || reply.id !== id)
      throw new Error("Invalid local runtime response");
    return reply;
  } finally {
    lines.close();
  }
}

async function identifyRuntime(
  socket: Socket,
  signal: AbortSignal,
  requesterVersion: string,
): Promise<LocalRuntimeIdentity | undefined> {
  const reply = await probeRuntime<LocalRuntimeIdentity>(socket, signal, LOCAL_RUNTIME_IDENTITY, {
    requesterVersion,
  });
  if (!reply.error && typeof reply.result?.version === "string" && reply.result.version)
    return reply.result;
  // Published services reject unadmitted requests. A legacy handshake would join the
  // service and discard the previous desktop's pending quit decision.
  if (
    reply.error?.code === -32001 &&
    reply.error.message === "Local runtime is unavailable for this client"
  )
    return undefined;
  throw new Error("Invalid local runtime identity response");
}

async function requestRuntimeReplacement(
  socket: Socket,
  signal: AbortSignal,
  requesterVersion: string,
  confirm: NonNullable<LocalRuntimeTransportConfig["confirmReplacement"]>,
  expiresAt: number,
): Promise<boolean> {
  let retryUntil: number | undefined;
  const retrySignal = () => {
    if (retryUntil === undefined) return signal;
    const remaining = Math.ceil(retryUntil - performance.now());
    return remaining > 0
      ? AbortSignal.any([signal, AbortSignal.timeout(remaining)])
      : AbortSignal.abort();
  };
  const request = async (params: LocalRuntimeReplacementQuitRequest) => {
    const reply = await probeRuntime<LocalRuntimeReplacementQuitReply>(
      socket,
      retrySignal(),
      LOCAL_RUNTIME_REPLACEMENT_QUIT,
      params,
    );
    if (!reply.error && reply.result) return reply.result;
    throw new Error("Invalid local runtime replacement response");
  };
  let retries = 0;
  let confirmedPreview = false;
  const waitForRetry = async (reason: LocalRuntimeReplacementQuitBlockedReason | undefined) => {
    if (reason === "desktops") return false;
    if (reason === "expired") expiresAt = 0;
    const wait = REPLACEMENT_RETRY_DELAYS_MS[retries++];
    if (wait === undefined) return false;
    retryUntil ??= performance.now() + REPLACEMENT_RETRY_WINDOW_MS;
    if (performance.now() + wait >= retryUntil) return false;
    await delay(wait, undefined, { signal: retrySignal() });
    return true;
  };
  while (!signal.aborted) {
    if (Date.now() >= expiresAt) {
      if ((await identifyRuntime(socket, retrySignal(), requesterVersion))?.replacementQuit !== 1)
        return false;
      expiresAt = Date.now() + HANDOFF_TIMEOUT_MS;
    }
    const prepared = await request({ action: "prepare" });
    if (prepared.status === "closing") return true;
    if (prepared.status === "blocked") {
      if (!(await waitForRetry(prepared.reason))) return false;
      continue;
    }
    if (
      prepared.status !== "preview" ||
      !prepared.preview?.ticket ||
      !Array.isArray(prepared.preview.work)
    )
      throw new Error("Invalid local runtime replacement preview");
    const { preview } = prepared;
    const decidingSince = performance.now();
    // Even identical display rows can describe a different native queue.
    const needsConfirmation = confirmedPreview || preview.work.length > 0 || !!preview.reason;
    const decision = needsConfirmation ? await confirm(preview, signal) : { resume: false };
    if (retryUntil !== undefined) retryUntil += performance.now() - decidingSince;
    if (signal.aborted) return false;
    if (!decision) throw new RuntimeTransportCancelledError();
    if (needsConfirmation) confirmedPreview = true;
    if (Date.now() >= expiresAt) {
      // The person may take longer than the daemon's replacement lease to decide.
      // Re-identify and show a fresh preview before any confirmation is sent.
      continue;
    }
    const reply = await request({
      action: "confirm",
      ticket: preview.ticket,
      resume: decision.resume,
    });
    if (reply.status === "closing") return true;
    if (reply.status !== "blocked")
      throw new Error("Invalid local runtime replacement confirmation");
    // The same ticket cannot be replayed if the list or presence changed.
    if (!(await waitForRetry(reply.reason))) return false;
  }
  return false;
}

/** The desktop owns this connection. The shared service is responsible for its own lifetime. */
class LocalRuntimeTransport extends EventEmitter implements RuntimeTransport {
  readonly #abort = new AbortController();
  #socket?: Socket;
  #exited = false;

  constructor(options: RuntimeTransportOptions, config: LocalRuntimeTransportConfig) {
    super();
    void this.#attach(options, config).catch((error: unknown) => {
      if (!this.#exited) this.emit("failure", error);
    });
  }

  get hasExited(): boolean {
    return this.#exited;
  }

  async #attach(options: RuntimeTransportOptions, config: LocalRuntimeTransportConfig) {
    const version = options.environment.AGENTKIB_APP_VERSION;
    if (!version) throw new Error("AgentKib local runtime version is missing");
    const signal = this.#abort.signal;
    let expiresAt = Date.now() + ATTACH_TIMEOUT_MS;
    let waitingForHandoff = false;
    let releaseLaunch: (() => void) | undefined;
    let launched = false;
    let lastError: unknown;
    try {
      while (!signal.aborted && Date.now() < expiresAt) {
        let connection: Awaited<ReturnType<typeof openLocalRuntime>>;
        try {
          connection = await openLocalRuntime(config.root);
        } catch (error) {
          if (!canStartAfter(error)) throw error;
          lastError = error;
          if (!launched && !signal.aborted && !localRuntimeLeaseBusy(config.root)) {
            releaseLaunch ??= tryAcquireLocalRuntimeLaunchLease(config.root);
            // Another owner may have started between checking the endpoint and taking the lease.
            if (releaseLaunch && !localRuntimeLeaseBusy(config.root)) {
              await this.#launch(options, config);
              launched = true;
            }
          }
          await delay(RETRY_MS, undefined, { signal });
          continue;
        }
        const { socket, generation } = connection;
        const disconnected = new AbortController();
        const onClose = () => disconnected.abort();
        socket.once("close", onClose);
        const probeSignal = AbortSignal.any([signal, disconnected.signal]);
        try {
          const identity = await identifyRuntime(socket, probeSignal, version);
          if (identity?.version === version && !probeSignal.aborted) {
            this.#connect(socket);
            return;
          }
          if (!waitingForHandoff) expiresAt = Date.now() + HANDOFF_TIMEOUT_MS;
          waitingForHandoff = true;
          // Compatibility: Hosts without replacementQuit only support waiting for the lease.
          if (identity?.replacementQuit === 1 && config.confirmReplacement) {
            const closing = await requestRuntimeReplacement(
              socket,
              probeSignal,
              version,
              config.confirmReplacement,
              expiresAt,
            ).catch((error: unknown) => {
              if (error instanceof RuntimeTransportCancelledError) throw error;
              // A lost reply doesn't authorize another confirm. Wait for the lease as before.
              return false;
            });
            if (closing) expiresAt = Date.now() + HANDOFF_TIMEOUT_MS;
          }
        } finally {
          socket.off("close", onClose);
          if (this.#socket !== socket) socket.destroy();
        }
        // Do not reconnect to the old endpoint while it drains. Even an unadmitted socket
        // would reset the idle timer on published services.
        while (localRuntimeLeaseBusy(config.root)) {
          // Another desktop can claim the lease before we see it free. A newly published
          // key belongs to that successor, so the next probe does not touch the old owner.
          const current = localRuntimeKeyGeneration(config.root);
          if (current && current !== generation) break;
          if (Date.now() >= expiresAt)
            throw new Error(
              "AgentKib is waiting for the previous local runtime to finish quitting",
            );
          await delay(RETRY_MS, undefined, { signal });
        }
        launched = false;
      }
      if (!signal.aborted)
        throw new Error("AgentKib local runtime did not become available", { cause: lastError });
    } finally {
      releaseLaunch?.();
    }
  }

  #connect(socket: Socket): void {
    this.#socket = socket;
    const lines = createInterface({ input: socket, crlfDelay: Infinity });
    lines.on("line", (line) => {
      try {
        this.emit("message", JSON.parse(line));
      } catch {
        this.emit("protocol-error", new Error("Invalid local runtime JSON"));
        socket.destroy();
      }
    });
    socket.on("error", (error: Error) => this.emit("failure", error));
    socket.once("close", () => {
      lines.close();
      this.#exit();
    });
    this.emit("spawn");
  }

  async #launch(options: RuntimeTransportOptions, config: LocalRuntimeTransportConfig) {
    const args = [options.executablePath, "--local-runtime", config.root, config.dataDir];
    const environment = { ...options.environment, ELECTRON_RUN_AS_NODE: "1" };
    if (process.windowsStore === true && !config.spawnProcess) {
      // Win32 Store apps normally start children outside the package. The bundled
      // runtime needs package access to load its bundled native libraries.
      activatePackagedWindowsRuntime();
      return;
    }
    const child = (config.spawnProcess ?? spawn)(config.electronPath, args, {
      detached: true,
      env: environment,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
  }

  send(message: unknown): Promise<void> {
    const socket = this.#socket;
    if (!socket || socket.destroyed)
      return Promise.reject(new Error("Local runtime is disconnected"));
    return new Promise((resolve, reject) => {
      socket.write(`${JSON.stringify(message)}\n`, (error) => (error ? reject(error) : resolve()));
    });
  }

  terminate(): void {
    this.#socket?.destroy();
    this.#exit();
  }

  forceKill(): void {
    this.terminate();
  }

  #exit() {
    if (this.#exited) return;
    this.#exited = true;
    this.#abort.abort();
    this.emit("exit", null, null);
  }
}
export function isRuntimePresence(value: unknown): value is LocalRuntimePresence {
  return (
    value != null &&
    typeof value === "object" &&
    "primary" in value &&
    typeof value.primary === "boolean" &&
    "peers" in value &&
    typeof value.peers === "number" &&
    Number.isSafeInteger(value.peers) &&
    value.peers >= 0
  );
}

import type { ChildProcess } from "node:child_process";
import { sqliteLockFailure } from "../../sqlite-lock-timing";
import { EventEmitter } from "node:events";
import spawn from "cross-spawn";
import { windowsProcessTree, type NativeProcessTree } from "../../native-process";
import { LeadCallerAbandonedError } from "../../orchestration/lead-caller-abandoned";
import { lexicalPathIdentity } from "../../paths";
import type { EffectSourceCheck } from "../../managed/effect-permission";
import { codexWorkerStopWriteSource } from "./worker-stop-authority";
import { createEffectPort, EffectNotEntered } from "../../managed/effect-port";

const REQUEST_FRAME_LIMIT = 4 * 1024 * 1024;
// History-bearing replies can exceed the request budget even when paginated resume is used.
const RESPONSE_FRAME_LIMIT = 64 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 12_000;
const SHUTDOWN_TIMEOUT_MS = 3_000;
const TERMINATION_TIMEOUT_MS = 1_000;
const MAX_METADATA_READERS = 4;

export const CODEX_ACCOUNT_LIMIT_METHOD = "account/rateLimits/read";
export const CODEX_ACCOUNT_LIMIT_PARAMS = { excludeResetCreditDetails: true };
export const CODEX_ACCOUNT_SESSIONS_METHOD = "accountSession/list";

export function codexAccountUpdateChangesIdentity(reason: unknown): boolean {
  return reason !== "workspaceRoutingReady";
}

type Response = { id?: unknown; result?: unknown; error?: unknown };

/** A native rejection is distinct from losing the response after a write. */
export class CodexAppServerError extends Error {
  readonly code?: number;
  readonly data?: unknown;

  constructor(value: unknown) {
    const error = isObject(value) ? value : {};
    super(
      typeof error.message === "string" ? error.message : "Codex app-server rejected the request",
    );
    this.name = "CodexAppServerError";
    this.code = typeof error.code === "number" ? error.code : undefined;
    this.data = error.data;
  }
}

export class CodexAppServerTimeout extends Error {
  constructor() {
    super("Codex app-server request timed out");
  }
}

export class CodexAppServerDisconnected extends Error {}

/** The request did not enter stdin and has no scheduled continuation. */
export class CodexAppServerWriteNotEntered extends Error {
  constructor(cause: Error) {
    super(cause.message, { cause });
  }
}

export function codexWriterBusy(error: unknown): boolean {
  return (
    error instanceof CodexAppServerError &&
    error.code === -32600 &&
    /\balready has an active writer\b/i.test(error.message)
  );
}

/** CLI 0.163.0's thread/delete answer for a thread whose rollout is already gone. */
export function codexThreadMissing(error: unknown): boolean {
  return (
    error instanceof CodexAppServerError &&
    error.code === -32600 &&
    /^no rollout found for thread id\b/i.test(error.message)
  );
}

/** A bounded, persistent app-server connection for managed AgentKib sessions. */
export class CodexAppServerSession extends EventEmitter {
  #child: ChildProcess;
  #frames = createEffectPort<Buffer, boolean>(
    (frame: Buffer) => Buffer.from(frame),
    (frame) => this.#child.stdin!.write(frame),
  );
  #tree?: NativeProcessTree;
  #pending = new Map<number, (value: Response) => void>();
  #responseBuffer?: Buffer;
  #responseLength = 0;
  #nextId = 0;
  #closed?: Error;
  #closing?: Promise<void>;
  #didClose = false;
  #exited: Promise<void>;
  /** What the server called itself when it started, naming its Codex release. */
  userAgent: string | null = null;

  private constructor(child: ChildProcess, tree?: NativeProcessTree) {
    super();
    this.#child = child;
    this.#tree = tree;
    child.stdout?.on("data", (chunk: Buffer) => this.#onData(chunk));
    const connectionError = (error: Error) =>
      this.#fail(new CodexAppServerDisconnected(error.message, { cause: error }));
    child.on("error", connectionError);
    child.stdin?.on("error", connectionError);
    this.#exited = new Promise((resolve) => {
      child.once("close", (code) => {
        this.#didClose = true;
        this.#fail(
          new CodexAppServerDisconnected(`Codex app-server exited (${code ?? "unknown"})`),
        );
        this.emit("close");
        resolve();
      });
    });
  }

  static async start(
    executable: string,
    workspace: string,
    home: string,
    environment: NodeJS.ProcessEnv,
    onNotification?: (notification: Record<string, unknown>) => void,
    onSessionStarted?: (session: CodexAppServerSession) => void,
  ): Promise<CodexAppServerSession> {
    const child = spawn(executable, ["app-server", "--stdio"], {
      cwd: workspace,
      env: { ...environment, CODEX_HOME: home },
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    let tree: NativeProcessTree | undefined;
    let session: CodexAppServerSession | undefined;
    try {
      if (process.platform === "win32" && child.pid) tree = windowsProcessTree(child.pid);
      session = new CodexAppServerSession(child, tree);
      if (onNotification) session.on("notification", onNotification);
      onSessionStarted?.(session);
      const initialized = await session.request("initialize", {
        clientInfo: { name: "agentkib", title: "AgentKib", version: "0.13.0" },
        capabilities: { experimentalApi: true },
      });
      if (isObject(initialized) && typeof initialized.userAgent === "string")
        session.userAgent = initialized.userAgent;
      session.#write(Buffer.from('{"method":"initialized","params":{}}\n'));
      return session;
    } catch (error) {
      if (session) {
        await session.close();
      } else {
        tree?.close();
        if (process.platform === "win32") child.kill("SIGKILL");
        else if (child.pid) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        }
      }
      throw error;
    }
  }

  get connected(): boolean {
    return !this.#closed && this.#child.exitCode === null && this.#child.signalCode === null;
  }

  /** A failed shutdown request does not prove that the process and stdio exited. */
  get closed(): boolean {
    return this.#didClose;
  }

  async request(
    method: string,
    params: unknown,
    onDispatch?: () => void,
    timeoutMs = REQUEST_TIMEOUT_MS,
    beforeWrite?: EffectSourceCheck,
    onResult?: (result: unknown) => void,
  ): Promise<unknown> {
    if (!this.connected)
      throw this.#closed ?? new CodexAppServerDisconnected("Codex app-server is unavailable");
    if (this.#pending.size >= 128) throw new Error("Codex app-server is busy");
    const id = ++this.#nextId;
    if (!Number.isSafeInteger(id)) throw new Error("Codex app-server request limit reached");
    const frame = Buffer.from(JSON.stringify({ id, method, params }) + "\n");
    if (frame.length > REQUEST_FRAME_LIMIT)
      throw new Error("Codex request exceeds the frame limit");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const response = new Promise<Response>((resolve, reject) => {
      timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new CodexAppServerTimeout());
      }, timeoutMs);
      this.#pending.set(id, (value) => {
        clearTimeout(timer);
        // Observe the reply before a later line in this stdout chunk can reach
        // the notification listeners. The caller still awaits delivery.
        if (value.error === undefined && "result" in value && onResult) {
          try {
            onResult(value.result);
          } catch (error) {
            reject(error);
            return;
          }
        }
        resolve(value);
      });
    });
    try {
      onDispatch?.();
      this.#write(frame, codexWorkerStopWriteSource(method, params, beforeWrite));
      const value = await response;
      if (value.error !== undefined) {
        if (value.error instanceof Error) throw value.error;
        throw new CodexAppServerError(value.error);
      }
      if (!("result" in value)) throw new Error("Codex app-server returned an invalid response");
      return value.result;
    } finally {
      clearTimeout(timer);
      this.#pending.delete(id);
    }
  }

  respond(id: unknown, result: unknown, beforeWrite?: EffectSourceCheck): void {
    this.#write(Buffer.from(JSON.stringify({ id, result }) + "\n"), beforeWrite);
  }

  respondError(id: unknown, code: number, message: string): void {
    this.#write(Buffer.from(JSON.stringify({ id, error: { code, message } }) + "\n"));
  }

  close(): Promise<void> {
    return (this.#closing ??= this.#close());
  }

  async #close(): Promise<void> {
    this.#fail(new CodexAppServerDisconnected("Codex app-server session closed"));
    try {
      if (this.#didClose) return;
      this.#child.stdin?.end();
      if (await settledWithin(this.#exited, SHUTDOWN_TIMEOUT_MS)) return;
      if (process.platform === "win32") {
        this.#tree?.terminate();
        if (!this.#tree) this.#child.kill("SIGKILL");
      } else if (this.#child.pid) {
        try {
          process.kill(-this.#child.pid, "SIGKILL");
        } catch {
          this.#child.kill("SIGKILL");
        }
      }
      // Killing a process (or its Windows job) only requests termination. Keep
      // its lease and workspace alive until the child and stdio actually close.
      if (!(await settledWithin(this.#exited, TERMINATION_TIMEOUT_MS)))
        throw new Error("Codex app-server process did not close after termination");
    } finally {
      this.#tree?.close();
    }
  }

  #write(frame: Buffer, beforeWrite?: EffectSourceCheck): void {
    if (frame.length > REQUEST_FRAME_LIMIT)
      throw new Error("Codex request exceeds the frame limit");
    const ticket = this.#frames.seal(
      frame,
      beforeWrite ? [beforeWrite, this.#assertWritable] : [this.#assertWritable],
    );
    try {
      this.#frames.enter(ticket);
    } catch (error) {
      if (!this.#frames.entered(ticket) && error instanceof EffectNotEntered) {
        const failure = error.failure;
        if (failure instanceof Error && sqliteLockFailure(failure))
          throw new CodexAppServerWriteNotEntered(failure);
        throw failure;
      }
      if (
        !(error instanceof LeadCallerAbandonedError) &&
        !(error instanceof EffectNotEntered) &&
        !(error instanceof CodexAppServerWriteNotEntered)
      )
        throw error;
      throw new Error("control-outcome-unconfirmed", { cause: error });
    }
  }

  #assertWritable = () => {
    if (!this.connected)
      throw this.#closed ?? new CodexAppServerDisconnected("Codex app-server is unavailable");
    if (!this.#child.stdin?.writable)
      throw new CodexAppServerDisconnected("Codex app-server stdin is unavailable");
  };

  #onData(chunk: Buffer): void {
    let offset = 0;
    while (!this.#closed && offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const end = newline < 0 ? chunk.length : newline;
      const length = this.#responseLength + end - offset;
      if (length > RESPONSE_FRAME_LIMIT) {
        this.#fail(new Error("Codex response exceeds the frame limit"));
        return;
      }
      let line: Buffer;
      if (newline >= 0 && !this.#responseBuffer) {
        line = chunk.subarray(offset, end);
      } else {
        let buffer = this.#responseBuffer;
        if (!buffer || buffer.length < length) {
          // Geometric growth keeps copies linear even when stdout splits a large reply.
          const capacity = Math.min(
            RESPONSE_FRAME_LIMIT,
            Math.max(length, buffer ? buffer.length * 2 : 4096),
          );
          const grown = Buffer.allocUnsafe(capacity);
          buffer?.copy(grown, 0, 0, this.#responseLength);
          this.#responseBuffer = buffer = grown;
        }
        chunk.copy(buffer, this.#responseLength, offset, end);
        if (newline < 0) {
          this.#responseLength = length;
          return;
        }
        line = buffer.subarray(0, length);
        this.#responseBuffer = undefined;
        this.#responseLength = 0;
      }
      offset = newline + 1;
      let value: unknown;
      try {
        value = JSON.parse(line.toString("utf8"));
      } catch {
        this.#fail(new Error("Codex returned malformed app-server data"));
        return;
      }
      if (!isObject(value)) continue;
      if (typeof value.id === "number" && typeof value.method !== "string") {
        const pending = this.#pending.get(value.id);
        if (pending) {
          pending(value as Response);
          this.#pending.delete(value.id);
        }
      } else if ("id" in value && typeof value.method === "string") {
        this.emit("serverRequest", value);
      } else if (typeof value.method === "string") {
        this.emit("notification", value);
      }
    }
  }

  #fail(error: Error): void {
    if (this.#closed) return;
    this.#closed = error;
    this.#responseBuffer = undefined;
    this.#responseLength = 0;
    for (const resolve of this.#pending.values()) resolve({ error });
    this.#pending.clear();
  }
}

async function settledWithin(promise: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Short-lived, bounded Codex app-server connection for thread metadata. */
export class CodexAppServerReader {
  #sessions = new Map<CodexAppServerSession, string>();
  #active = 0;
  #closed = false;
  #closing?: Promise<void>;

  constructor(readonly environment: NodeJS.ProcessEnv) {}

  close(): void {
    void this.closeAsync().catch(() => undefined);
  }

  closeAsync(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    const closing = Promise.allSettled(
      [...this.#sessions.keys()].map((session) => session.close()),
    ).then((results) => {
      const failed = results.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    });
    this.#closing = closing;
    return closing;
  }

  async readThread(
    executable: string,
    workspace: string,
    home: string,
    threadId: string,
  ): Promise<unknown> {
    return this.request(executable, workspace, home, "thread/read", {
      threadId,
      includeTurns: false,
    });
  }

  async readThreadGoal(
    executable: string,
    workspace: string,
    home: string,
    threadId: string,
    validateThread?: (thread: Record<string, unknown>) => void,
  ): Promise<{ thread: unknown; goal: unknown }> {
    const [thread, goal] = await this.requestMany(
      executable,
      workspace,
      home,
      [
        ["thread/read", { threadId, includeTurns: false }],
        ["thread/goal/get", { threadId }],
      ],
      (index, result) => {
        if (index === 0) {
          const nativeThread = isObject(result) ? result.thread : null;
          if (!isObject(nativeThread) || nativeThread.id !== threadId)
            throw new Error("thread-identity-mismatch");
          validateThread?.(nativeThread);
        }
      },
    );
    return { thread, goal };
  }

  async readColdLeadQuota(executable: string, workspace: string, home: string) {
    let accountChanged = false;
    const [before, quota, after] = await this.requestMany(executable, workspace, home, [
      [
        CODEX_ACCOUNT_SESSIONS_METHOD,
        {},
        (session) => {
          session.on("notification", (value: unknown) => {
            if (!isObject(value) || value.method !== "account/updated") return;
            const reason = isObject(value.params) ? value.params.reason : undefined;
            if (codexAccountUpdateChangesIdentity(reason)) accountChanged = true;
          });
        },
      ],
      [CODEX_ACCOUNT_LIMIT_METHOD, CODEX_ACCOUNT_LIMIT_PARAMS],
      [CODEX_ACCOUNT_SESSIONS_METHOD, {}],
    ]);
    if (!accountChanged) return { before, quota, after };
  }

  async request(
    executable: string,
    workspace: string,
    home: string,
    method: string,
    params: unknown,
  ): Promise<unknown> {
    const [result] = await this.requestMany(executable, workspace, home, [[method, params]]);
    return result;
  }

  async requestMany(
    executable: string,
    workspace: string,
    home: string,
    calls: Array<
      [method: string, params: unknown, onDispatch?: (session: CodexAppServerSession) => void]
    >,
    validateResult?: (index: number, result: unknown) => void,
    onCloseConfirmed?: () => void,
  ): Promise<unknown[]> {
    if (calls.length === 0 || calls.length > 16) throw new Error("invalid-app-server-call-count");
    return this.withSession(
      executable,
      workspace,
      home,
      async (opened) => {
        const results: unknown[] = [];
        for (const [index, [method, params, onDispatch]] of calls.entries()) {
          const result = onDispatch
            ? await opened.request(method, params, () => onDispatch(opened))
            : await opened.request(method, params);
          validateResult?.(index, result);
          results.push(result);
        }
        return results;
      },
      onCloseConfirmed,
    );
  }

  /** Use one bounded, short-lived metadata connection for a conditional sequence of reads. */
  async withSession<T>(
    executable: string,
    workspace: string,
    home: string,
    read: (session: CodexAppServerSession) => Promise<T>,
    onCloseConfirmed?: () => void,
  ): Promise<T> {
    if (this.#closed) throw new Error("Codex app-server reader is closed");
    const scope = JSON.stringify([lexicalPathIdentity(home), lexicalPathIdentity(workspace)]);
    if (
      this.#active >= MAX_METADATA_READERS ||
      [...this.#sessions].some(([session, owner]) => owner === scope && !session.connected)
    )
      throw new Error("Codex app-server reader is busy");
    this.#active++;
    let session: CodexAppServerSession | undefined;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.#active--;
      if (session) this.#sessions.delete(session);
    };
    try {
      const opened = await CodexAppServerSession.start(
        executable,
        workspace,
        home,
        this.environment,
        undefined,
        (started) => {
          session = started;
          this.#sessions.set(started, scope);
          started.once("close", release);
        },
      );
      if (this.#closed) throw new Error("Codex app-server reader is closed");
      return await read(opened);
    } finally {
      // A timed-out termination still occupies a slot until the child and its stdio close.
      await session?.close();
      release();
      if (session) onCloseConfirmed?.();
    }
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

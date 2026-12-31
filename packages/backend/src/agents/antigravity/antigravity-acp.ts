import type { EffectSourceCheck } from "../../managed/effect-permission";
import { AcpPromptSourceRefused, AcpUndispatchedError } from "../acp/prompt-dispatch";
import { writeAcpFrame, type AcpRequestTrace } from "../acp/frame-write";
import type { ChildProcess } from "node:child_process";
import { spawnVerifiedAcp, type AcpLaunchTicket } from "../acp/native-launch";
import { AcpReplayEnvelope } from "../acp/replay-envelope";
import type { Readable, Writable } from "node:stream";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { acpObject, parseAcpJson, stringifyAcpJson } from "../../acp-json";
import type { AcpPromptBlock } from "../../acp-prompt-attachments";
import { readAcpHandshake, type AcpHandshakeCapabilities } from "./acp-compatibility";
export {
  verifyAcpControlIdentity,
  ANTIGRAVITY_CLI_CONTROL_VERSION,
  readAcpHandshake as acpCompatibility,
  type AcpHandshakeCapabilities as AcpCompatibility,
} from "./acp-compatibility";
import { windowsProcessTree, type WindowsProcessTree } from "../../native-process";
import { absolute, id, isRecord, sessionId, type AcpId } from "./antigravity-frame-value";
import { traceAntigravityApprovalEnd } from "./approval-trace";
import { hasText } from "../../session-events";
import { MAX_IMAGE_RECORD_BYTES, MAX_SESSION_IMAGE_BYTES } from "../../session-images";
import {
  ACP_SESSION_QUEUE_LIMIT,
  AcpSessionCommandQueue,
  AcpSharedSessions,
} from "./acp-shared-sessions";

import { bindAcpPermission, type AcpPermission } from "../acp/permission-request";
import { authorizeAntigravityFrame, issueAntigravityWritePermit } from "./write-gate";
import { AcpResumeRefusals } from "./acp-resume-refusals";
import { observeD4Write, type AntigravityD4WriteObserver } from "./d4-write-observer";
export type { AcpPermission } from "../acp/permission-request";

export const MAX_ACP_FRAME_BYTES = 1024 * 1024;
export const MAX_ACP_PROMPT_BYTES = 64 * 1024;
const SHARED_PROMPT_TIMEOUT_MS = 5 * 60_000;
export type { AcpId } from "./antigravity-frame-value";
/** An MCP server the client offers to one ACP session, for example a host's own tools. */
export interface AcpMcpServer {
  type: "http";
  name: string;
  url: string;
  headers: { name: string; value: string }[];
}
export { AcpUndispatchedError };
export type AcpEvent =
  | {
      type: "response";
      id: AcpId;
      method: string;
      sessionId?: string;
      generation?: number;
      result?: unknown;
      error?: { code: bigint; message: string; data?: unknown };
    }
  | {
      type: "request-unknown";
      id: AcpId;
      sessionId: string | null;
      method: string;
      generation: number;
      reason: "timeout" | "closed" | "connection";
    }
  | {
      type: "session-update";
      sessionId: string;
      generation?: number;
      inputPosition?: number;
      update: Record<string, unknown>;
    }
  | { type: "permission"; id: AcpId; generation?: number; request: AcpPermission }
  | { type: "permission-cancelled"; id: AcpId; sessionId: string }
  | { type: "unsupported-request"; id: AcpId; method: string }
  | { type: "notification"; method: string; params: unknown };
const closedError = () => new Error("ACP connection is closed or unusable");
const timeoutError = () =>
  new Error("ACP operation timed out; completion is unknown and the client must be closed");
type CompactionRecord = {
  compactionId: string;
  position: number;
  status: string;
  terminal: boolean;
  summary?: Record<string, unknown>[] | null;
  chunks: Record<string, unknown>[];
  error?: string | null;
  _meta?: Record<string, unknown> | null;
};
const compactionTerminal = new Set(["completed", "failed", "cancelled"]);

/** Preview v1 extension: omitted fields are patches; first receipt fixes timeline position. */
export class AcpCompactionState {
  #records = new Map<string, CompactionRecord>();
  #nextPosition = 0;
  get active(): boolean {
    return [...this.#records.values()].some((record) => !record.terminal);
  }
  snapshot(): CompactionRecord[] {
    return structuredClone([...this.#records.values()]);
  }
  isTerminal(id: string): boolean {
    return this.#records.get(id)?.terminal === true;
  }
  apply(update: Record<string, unknown>): boolean {
    const position = this.#nextPosition++;
    const kind = update.sessionUpdate;
    if (kind !== "compaction_update" && kind !== "compaction_summary_chunk") return false;
    const id = update.compactionId;
    if (typeof id !== "string" || !id.trim() || Buffer.byteLength(id) > 256)
      throw new Error("Invalid ACP compaction ID");
    const previous = this.#records.get(id);
    if (kind === "compaction_summary_chunk") {
      if (!previous || previous.terminal || previous.status !== "in_progress")
        throw new Error("ACP compaction summary chunk outside active compaction");
      const chunk = {
        content: this.#content(update.content),
        ...(Object.hasOwn(update, "_meta") ? { _meta: this.#meta(update._meta) } : {}),
      };
      const next = { ...previous, chunks: [...previous.chunks, chunk] };
      this.#save(id, next);
      return true;
    }
    if (typeof update.status !== "string" || !update.status || update.status.length > 128)
      throw new Error("Invalid ACP compaction status");
    if (previous?.terminal && update.status === "in_progress")
      throw new Error("ACP compaction ID reused after completion");
    const next: CompactionRecord = previous
      ? structuredClone(previous)
      : { compactionId: id, position, status: update.status, terminal: false, chunks: [] };
    next.status = update.status;
    // Unknown future statuses cannot terminate an active compaction.
    next.terminal = next.terminal || compactionTerminal.has(update.status);
    if (Object.hasOwn(update, "summary")) {
      if (update.summary !== null && !Array.isArray(update.summary))
        throw new Error("Invalid ACP compaction summary");
      if (Array.isArray(update.summary) && update.summary.length && update.status !== "completed")
        throw new Error("ACP compaction summary is only valid on completion");
      next.summary =
        update.summary === null ? null : update.summary.map((block) => this.#content(block));
      next.chunks = [];
    }
    if (Object.hasOwn(update, "error")) {
      if (update.error !== null && typeof update.error !== "string")
        throw new Error("Invalid ACP compaction error");
      if (typeof update.error === "string" && update.status !== "failed")
        throw new Error("ACP compaction error is only valid on failure");
      next.error = update.error;
    }
    if (Object.hasOwn(update, "_meta")) {
      next._meta = this.#meta(update._meta);
    }
    this.#save(id, next);
    return true;
  }
  #meta(value: unknown): Record<string, unknown> | null {
    if (value !== null && (typeof value !== "object" || Array.isArray(value)))
      throw new Error("Invalid ACP compaction metadata");
    return value === null ? null : (structuredClone(value) as Record<string, unknown>);
  }
  #content(value: unknown): Record<string, unknown> {
    const block = acpObject(value);
    if (
      typeof block.type !== "string" ||
      !block.type ||
      (block.type === "text" && typeof block.text !== "string")
    )
      throw new Error("Invalid ACP compaction content block");
    return structuredClone(block);
  }
  #save(id: string, record: CompactionRecord): void {
    if (!this.#records.has(id) && this.#records.size >= 1024)
      throw new Error("ACP compaction history limit exceeded");
    const records = [...this.#records.values()].filter((entry) => entry.compactionId !== id);
    records.push(record);
    if (record.chunks.length > 4096 || Buffer.byteLength(stringifyAcpJson(records)) > 1024 * 1024)
      throw new Error("ACP compaction content limit exceeded");
    this.#records.set(id, record);
  }
}
type AcpTransportOptions = {
  timeout?: number;
  deadline?: number;
  version?: string;
  afterExit?(): void;
  sharedSessions?: { promptTimeout?: number };
  allowLargeReplayImages?: boolean;
  /** The caller reads history from its store, independently of the load handshake. */
  isolateReplayUpdates?: boolean;
  traceRequest?(method: string): AcpRequestTrace | undefined;
  observeD4Write?: AntigravityD4WriteObserver;
  stopChild?(pid: number): void;
};

type PendingRequest = {
  method: string;
  sessionId: string | null;
  generation: number;
  expiresAt: number;
  trace?: AcpRequestTrace;
  toolProgress?: Map<string, { rank: number; output: number }>;
};

// Tool content replaces the previous snapshot. Keep only the high-water mark,
// never the output itself. Even a stream of growing snapshots is frame-size bounded.
function toolOutputSize(content: unknown) {
  if (!Array.isArray(content)) return 0;
  let size = 0;
  for (const block of content) {
    if (!isRecord(block) || block.type !== "content" || !isRecord(block.content)) continue;
    const { type, text } = block.content;
    if (type === "text" && typeof text === "string")
      size += text.replace(/\p{White_Space}/gu, "").length;
  }
  return size;
}

// Called only for accepted updates. Tool IDs have already passed the per-session cap.
function promptProgress(prompt: PendingRequest, update: Record<string, unknown>) {
  const { sessionUpdate, toolCallId, content, status } = update;
  if (sessionUpdate === "agent_message_chunk" || sessionUpdate === "agent_thought_chunk")
    return (
      isRecord(content) &&
      content.type === "text" &&
      typeof content.text === "string" &&
      hasText(content.text)
    );
  if (
    (sessionUpdate !== "tool_call" && sessionUpdate !== "tool_call_update") ||
    typeof toolCallId !== "string" ||
    !toolCallId
  )
    return false;
  const states = (prompt.toolProgress ??= new Map());
  const previous = states.get(toolCallId);
  const rank =
    status === "completed" || status === "failed"
      ? 3
      : status === "in_progress"
        ? 2
        : status === "pending"
          ? 1
          : status === undefined && sessionUpdate === "tool_call_update"
            ? (previous?.rank ?? 0)
            : 0;
  if (previous && rank < previous.rank) return false;
  const output = rank === 2 ? toolOutputSize(content) : 0;
  if (previous?.rank === rank && output <= previous.output) return false;
  states.set(toolCallId, { rank, output });
  return true;
}

/** The leader can exit before the remaining members of its detached group. */
async function confirmGroupExit(pid: number, afterExit: () => void, shared: boolean) {
  const deadline = performance.now() + 2_000;
  for (;;) {
    try {
      process.kill(-pid, 0);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === "ESRCH") return afterExit();
      // Darwin can return EPERM while a shared group member is exiting.
      if (!shared || code !== "EPERM") return;
    }
    if (performance.now() >= deadline) return;
    await delay(25, undefined, { ref: false });
  }
}

/** Pull-based framed I/O applies stream backpressure while commands remain independently writable. */
export class AntigravityAcp {
  #closed = false;
  #fatal: Error | null = null;
  #initialized = false;
  #compatibility: AcpHandshakeCapabilities | null = null;
  #nextId = 1n;
  #pending = new Map<AcpId, PendingRequest>();
  readonly #shared?: AcpSharedSessions;
  readonly #retiredPrompts = new Map<AcpId, string>();
  readonly #resumeRefusals = new AcpResumeRefusals();
  readonly #lateCloseReceipts = new Map<AcpId, () => void>();
  readonly #unconfirmedCloses = new Map<string, AcpId | null>();
  #newUnconfirmed = false;
  readonly #localEvents: AcpEvent[] = [];
  readonly #commands = new AcpSessionCommandQueue((reason) => new AcpUndispatchedError(reason));
  #wakeRead?: () => void;
  #permissions = new Map<AcpId, AcpPermission>();
  #sessions = new Set<string>();
  #active = new Map<string, AcpId>();
  #cancelled = new Set<string>();
  #tail: Promise<unknown> = Promise.resolve();
  #queued = 0;
  #operationDeadline = Infinity;
  #reading = false;
  #frame: Buffer[] = [];
  #frameBytes = 0;
  #overflow?: AcpReplayEnvelope;
  #buffer: Buffer = Buffer.alloc(0);
  #readBytes = 0;
  #child?: ChildProcess;
  #tree?: WindowsProcessTree;
  constructor(
    readonly reader: Readable,
    readonly writer: Writable,
    readonly options: AcpTransportOptions = {},
  ) {
    if (
      !(options.timeout === undefined || (Number.isFinite(options.timeout) && options.timeout > 0))
    )
      throw new Error("ACP timeout must be positive");
    if (options.deadline !== undefined && !Number.isFinite(options.deadline))
      throw new Error("Invalid ACP deadline");
    if (options.sharedSessions) {
      const { promptTimeout } = options.sharedSessions;
      if (promptTimeout !== undefined && (!Number.isFinite(promptTimeout) || promptTimeout <= 0))
        throw new Error("ACP prompt timeout must be positive");
      this.#shared = new AcpSharedSessions((reason) => new AcpUndispatchedError(reason));
    }
    reader.on("error", (error) => this.#poison(error));
    writer.on("error", (error) => this.#poison(error));
  }
  static spawn(
    ticket: AcpLaunchTicket,
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv = process.env,
    options: AcpTransportOptions & {
      onSpawn?(client: AntigravityAcp, child: ChildProcess): void;
      beforeLoginRetirement?(): (() => void) | undefined;
      ownLoginRelease?(release: () => void): void;
      loginEnvironment?: NodeJS.ProcessEnv;
    } = {},
  ): AntigravityAcp {
    if (!path.isAbsolute(cwd)) throw new Error("ACP cwd must be absolute");
    if (
      options.timeout !== undefined &&
      (!Number.isFinite(options.timeout) || options.timeout <= 0)
    )
      throw new Error("ACP timeout must be positive");
    if (options.deadline !== undefined && !Number.isFinite(options.deadline))
      throw new Error("Invalid ACP deadline");
    const child = spawnVerifiedAcp(
      ticket,
      args,
      cwd,
      env,
      options.beforeLoginRetirement,
      options.ownLoginRelease,
      options.loginEnvironment,
    );
    const client = new AntigravityAcp(child.stdout!, child.stdin!, options);
    client.#child = child;
    child.on("error", (error) => client.#poison(error));
    if (process.platform === "win32" && child.pid) {
      try {
        client.#tree = windowsProcessTree(child.pid);
      } catch (error) {
        client.#poison(error as Error);
      }
    }
    if (options.afterExit) {
      const afterExit = options.afterExit;
      child.once("close", () => {
        client.shutdown();
        if (!child.pid) afterExit();
        else if (process.platform !== "win32")
          void confirmGroupExit(
            child.pid,
            afterExit,
            process.platform === "darwin" && options.sharedSessions !== undefined,
          ).catch(() => undefined);
      });
    }
    options.onSpawn?.(client, child);
    return client;
  }
  get compatibility(): AcpHandshakeCapabilities | null {
    return this.#compatibility;
  }
  get transportOpen(): boolean {
    return (
      !this.#closed &&
      !this.reader.destroyed &&
      !this.reader.readableEnded &&
      !this.writer.destroyed &&
      !this.writer.writableEnded
    );
  }
  get childPid(): number | undefined {
    return this.#child?.pid;
  }
  supportsSharedLifecycle(): boolean {
    const support = this.#ready();
    return !!(
      this.#shared &&
      support?.loadSession &&
      support.closeSession &&
      support.resumeSession
    );
  }
  /** Includes native prompts retained after a local timeout. */
  get promptAttachmentSupport() {
    return this.compatibility?.promptAttachments;
  }

  activePromptId(sessionId: string) {
    return this.#active.get(sessionId);
  }

  get sharedWorkPending(): boolean {
    return (
      !this.#shared || this.#shared.busy || this.#pending.size > 0 || this.#permissions.size > 0
    );
  }
  assertRepairCapacity() {
    if (this.#shared?.allSlotsHeldBy(() => true)) throw new AcpUndispatchedError("operation-busy");
  }
  get allSlotsAwaitingApproval(): boolean {
    return (
      this.#shared?.allSlotsHeldBy((id) =>
        [...this.#permissions.values()].some((p) => p.sessionId === id),
      ) ?? false
    );
  }
  /** An unidentified native session is never adopted by retrying its create. */
  get unconfirmedCreate(): boolean {
    return this.#newUnconfirmed;
  }
  /** Tool histories that cannot be reclaimed while retaining their replay fence. */
  get sharedNeedsIdleRecycle(): boolean {
    return this.#shared?.needsIdleRecycle === true;
  }
  initialize(beforeDispatch?: () => void): Promise<AcpId> {
    return this.#serialize(async () => {
      if (this.#initialized) throw new Error("ACP initialize already sent");
      this.#initialized = true;
      return this.#request(
        "initialize",
        {
          protocolVersion: 1n,
          clientCapabilities: { session: { compaction: {} } },
          clientInfo: { name: "agentkib", version: this.options.version ?? "0.13.0" },
        },
        null,
        beforeDispatch,
      );
    });
  }
  listSessions(cwd: string | null, cursor: string | null): Promise<AcpId> {
    return this.#serialize(() => {
      if (!this.#ready().listSessions)
        throw new Error("ACP capability is not supported: session/list");
      return this.#request(
        "session/list",
        { ...(cwd === null ? {} : { cwd: absolute(cwd) }), ...(cursor === null ? {} : { cursor }) },
        null,
      );
    });
  }
  deleteSession(value: string, beforeDispatch?: () => void): Promise<AcpId> {
    return this.#serialize(() => {
      if (!this.#ready().deleteSession) throw new AcpUndispatchedError("unsupported-operation");
      sessionId(value);
      if (this.#shared && this.#shared.phase(value) !== "closed")
        throw new AcpUndispatchedError("session-unavailable");
      return this.#request(
        "session/delete",
        { sessionId: value },
        this.#shared ? value : null,
        beforeDispatch,
      );
    }, value);
  }
  closeSession(
    value: string,
    beforeDispatch?: (checkDeadline: () => void) => void,
    onLateReceipt?: () => void,
  ): Promise<AcpId> {
    return this.#serialize(async () => {
      if (!this.#ready().closeSession) throw new AcpUndispatchedError("unsupported-operation");
      sessionId(value);
      const shared = this.#shared;
      const phase = shared?.phase(value);
      if ((!shared && !this.#sessions.has(value)) || phase === "detached" || phase === "attaching")
        throw new AcpUndispatchedError("session-unavailable");
      if (this.#hasPending(value, "session/close"))
        throw new AcpUndispatchedError("operation-busy");
      if (this.#unconfirmedCloses.has(value))
        throw new AcpUndispatchedError("control-outcome-unconfirmed");
      const closing = await this.#request("session/close", { sessionId: value }, value, () => {
        beforeDispatch?.(() => {
          if (performance.now() >= this.#operationDeadline)
            throw new AcpUndispatchedError("operation-busy");
        });
        if (!shared) return;
        if (onLateReceipt) this.#lateCloseReceipts.set(this.#nextId, onLateReceipt);
        shared.close(value);
        this.#sessions.delete(value);
        this.#active.delete(value);
        for (const [id, pending] of this.#pending)
          if (pending.sessionId === value) this.#retire(id, pending, "closed");
      });
      if (shared) {
        // The close is already on the wire. Completing its old approvals is
        // part of transport cleanup, even if the caller's deadline has passed.
        this.#operationDeadline = Infinity;
        await this.#cancelPermissions(value);
      }
      return closing;
    }, value);
  }
  extRequest(method: string, params: Record<string, unknown>, beforeDispatch?: () => void) {
    return this.#serialize(() => {
      this.#ready();
      if (!method.startsWith("_")) throw new AcpUndispatchedError("unsupported-operation");
      return this.#request(method, params, null, beforeDispatch);
    });
  }
  newSession(
    cwd: string,
    mcpServers: AcpMcpServer[] = [],
    beforeDispatch?: () => void,
  ): Promise<AcpId> {
    return this.#serialize(() => {
      this.#ready();
      if (this.#shared && (this.#newUnconfirmed || this.#sharedCreatePending()))
        throw new AcpUndispatchedError("operation-busy");
      this.#checkSharedCapacity();
      return this.#request("session/new", { cwd: absolute(cwd), mcpServers }, null, beforeDispatch);
    });
  }
  loadSession(
    value: string,
    cwd: string,
    mcpServers: AcpMcpServer[] = [],
    beforeDispatch?: () => void,
  ): Promise<AcpId> {
    return this.#attach("session/load", value, cwd, mcpServers, beforeDispatch);
  }
  resumeSession(
    value: string,
    cwd: string,
    mcpServers: AcpMcpServer[] = [],
    beforeDispatch?: () => void,
    onRefused?: () => boolean,
  ): Promise<AcpId> {
    return this.#attach("session/resume", value, cwd, mcpServers, beforeDispatch, onRefused);
  }
  #attach(
    method: "session/load" | "session/resume",
    value: string,
    cwd: string,
    mcpServers: AcpMcpServer[] = [],
    beforeDispatch?: () => void,
    onRefused?: () => boolean,
  ): Promise<AcpId> {
    return this.#serialize(() => {
      const compatibility = this.#ready();
      if (!(method === "session/load" ? compatibility.loadSession : compatibility.resumeSession))
        throw new Error(`ACP capability is not supported: ${method}`);
      sessionId(value);
      if (this.#active.has(value)) throw new Error("ACP session has an active turn");
      const phase = this.#shared?.phase(value);
      if (phase === "closing" || phase === "attaching" || phase === "attached")
        throw new AcpUndispatchedError("session-unavailable");
      if (phase === "detached") this.#checkSharedCapacity(this.#sharedCreatePending() ? 2 : 1);
      return this.#request(
        method,
        { sessionId: value, cwd: absolute(cwd), mcpServers },
        value,
        () => {
          beforeDispatch?.();
          this.#shared?.setPhase(value, "attaching");
        },
        this.#shared && onRefused && method === "session/resume"
          ? (id, generation) => this.#resumeRefusals.remember(id, value, generation, onRefused)
          : undefined,
      );
    }, value);
  }
  /** Sets one of the session's own options (`configOptions`), such as its mode or model. */
  setConfigOption(
    value: string,
    configId: string,
    option: string,
    beforeDispatch?: () => void,
  ): Promise<AcpId> {
    return this.#serialize(() => {
      this.#ready();
      this.#checkWritableSession(value);
      return this.#request(
        "session/set_config_option",
        { sessionId: value, configId, value: option },
        value,
        beforeDispatch,
      );
    }, value);
  }
  prompt(
    value: string,
    input: string | AcpPromptBlock[],
    beforeDispatch?: (request: AcpId) => void,
    source?: EffectSourceCheck,
  ): Promise<AcpId> {
    const shared = this.#shared;
    if (shared && (!this.transportOpen || shared.phase(value) !== "attached"))
      return Promise.reject(new AcpUndispatchedError("session-unavailable"));
    const generation = shared?.generation(value);
    const deadline = this.#deadline();
    const write = () =>
      this.#serialize(
        async () => {
          const support = this.#ready().promptAttachments;
          if (shared && shared.generation(value) !== generation)
            throw new AcpUndispatchedError("session-unavailable");
          this.#checkWritableSession(value);
          const prompt: AcpPromptBlock[] =
            typeof input === "string" ? [{ type: "text", text: input }] : input;
          const text = prompt
            .flatMap((block) => (block.type === "text" ? [block.text] : []))
            .join("");
          if (
            Buffer.byteLength(text) > MAX_ACP_PROMPT_BYTES ||
            (!hasText(text) && !prompt.some((block) => block.type !== "text"))
          )
            throw new AcpUndispatchedError(
              `ACP prompt must be 1–${MAX_ACP_PROMPT_BYTES} text bytes or contain attachments`,
            );
          if (
            prompt.some(
              (block) =>
                (block.type === "image" && !support?.image) ||
                (block.type === "resource" && !support?.embeddedContext) ||
                (block.type === "resource_link" && !support?.resourceLink),
            )
          )
            throw new AcpUndispatchedError("attachments-unsupported");
          const request = await this.#request(
            "session/prompt",
            { sessionId: value, prompt },
            value,
            () => beforeDispatch?.(this.#nextId),
            undefined,
            source,
          );
          this.#cancelled.delete(value);
          this.#active.set(value, request);
          if (typeof request === "bigint") shared?.startedPrompt(value, request);
          return request;
        },
        value,
        deadline,
      );
    return shared ? shared.prompt(value, deadline, write, this.#commands.count(value)) : write();
  }
  #checkWritableSession(value: string) {
    if (!this.#sessions.has(value)) throw new Error("ACP session is not attached");
    if (this.#active.has(value)) throw new Error("ACP session has an active turn");
    if (
      this.#shared &&
      (this.#shared.phase(value) !== "attached" ||
        this.#hasPending(value, "session/set_config_option"))
    )
      throw new AcpUndispatchedError("operation-busy");
  }

  cancel(value: string, beforeDispatch?: () => void): Promise<void> {
    return this.#serialize(async () => {
      this.#ready();
      if (!this.#active.has(value) || this.#cancelled.has(value))
        throw new AcpUndispatchedError("session-not-running");
      beforeDispatch?.();
      await this.#write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: value } });
      this.#cancelled.add(value);
      await this.#cancelPermissions(value);
    }, value);
  }
  async #cancelPermissions(session: string) {
    for (const [id, permission] of this.#permissions)
      if (permission.sessionId === session) await this.#respondPermission(id, null);
  }
  respondPermission(
    value: AcpId,
    option: string | null,
    beforeDispatch?: () => void,
    session?: string,
    onWrite?: (inputBoundary: number) => void,
  ): Promise<void> {
    const permission = this.#permissions.get(value);
    return this.#serialize(() => {
      if (
        (session !== undefined && permission?.sessionId !== session) ||
        this.#permissions.get(value) !== permission
      )
        throw new AcpUndispatchedError("approval-not-waiting");
      return this.#respondPermission(value, option, beforeDispatch, onWrite);
    }, permission?.sessionId ?? null);
  }
  async #respondPermission(
    value: AcpId,
    option: string | null,
    beforeDispatch?: () => void,
    onWrite?: (inputBoundary: number) => void,
  ): Promise<void> {
    this.#ready();
    const permission = this.#permissions.get(value);
    if (!permission) throw new AcpUndispatchedError("approval-not-waiting");
    if (
      option !== null &&
      (this.#cancelled.has(permission.sessionId) ||
        !permission.options.some((item) => item.optionId === option))
    )
      throw new AcpUndispatchedError("approval-not-waiting");
    await this.#write(
      {
        jsonrpc: "2.0",
        id: value,
        result: {
          outcome:
            option === null ? { outcome: "cancelled" } : { outcome: "selected", optionId: option },
        },
      },
      beforeDispatch,
      onWrite,
      undefined,
      () => traceAntigravityApprovalEnd(permission, "timed-out"),
    );
    traceAntigravityApprovalEnd(permission, option === null ? "cancelled" : "decision-written");
    this.#permissions.delete(value);
    // Only the last answer for this turn starts another native response window.
    const session = permission.sessionId;
    if (this.#shared && ![...this.#permissions.values()].some((p) => p.sessionId === session)) {
      const prompt = this.#activePrompt(session);
      if (prompt) {
        prompt.expiresAt = this.#promptDeadline();
        this.#wakeRead?.();
      }
    }
  }
  async nextEvent(timeout = this.options.timeout ?? 10_000): Promise<AcpEvent | null> {
    if (!Number.isFinite(timeout) || timeout < 0) throw new Error("Invalid ACP event timeout");
    if (this.#reading) throw new Error("ACP event stream already has a consumer");
    this.#reading = true;
    const deadline = Math.min(performance.now() + timeout, this.options.deadline ?? Infinity);
    try {
      for (;;) {
        if (this.#localEvents.length) return this.#localEvents.shift()!;
        this.#check();
        const nextDeadline = this.#shared
          ? await this.#serialize(() => this.#expireRequests(deadline), null, undefined, true)
          : deadline;
        if (this.#localEvents.length) continue;
        this.#check();
        const frame = await this.#readFrame(nextDeadline);
        if (frame === null) {
          if (!this.#shared || (nextDeadline === deadline && performance.now() >= deadline))
            return null;
          continue;
        }
        const event = await this.#serialize(
          () => this.#frameEvent(frame.value, frame.inputPosition),
          null,
          undefined,
          true,
        );
        if (event) return event;
        if (performance.now() >= deadline) return null;
      }
    } catch (error) {
      this.#poison(error as Error);
      if (this.#localEvents.length) return this.#localEvents.shift()!;
      throw error;
    } finally {
      this.#reading = false;
    }
  }
  async #event(
    value: Record<string, unknown>,
    inputPosition: number,
  ): Promise<AcpEvent | undefined> {
    if (value.jsonrpc !== "2.0")
      throw new Error("ACP protocol error: expected JSON-RPC 2.0 object");
    if (Object.hasOwn(value, "method")) {
      if (
        typeof value.method !== "string" ||
        Object.hasOwn(value, "result") ||
        Object.hasOwn(value, "error")
      )
        throw new Error("ACP protocol error: invalid request");
      const method = value.method,
        params = Object.hasOwn(value, "params") ? value.params : {};
      if (Object.hasOwn(value, "id")) {
        const request = id(value.id);
        if (method === "session/request_permission")
          return this.#permission(request, acpObject(params));
        await this.#write({
          jsonrpc: "2.0",
          id: request,
          error: { code: -32601n, message: "Unsupported client method" },
        });
        return { type: "unsupported-request", id: request, method };
      }
      if (method === "session/update") {
        const fields = acpObject(params);
        const update = fields.update;
        if (!isRecord(update) || typeof update.sessionUpdate !== "string") {
          if (
            typeof fields.sessionId === "string" &&
            fields.sessionId === this.#isolatedReplaySession()
          )
            return;
          throw new Error("ACP protocol error: invalid session update");
        }
        if (typeof fields.sessionId !== "string")
          throw new Error("ACP protocol error: invalid session update");
        if (this.#shared) {
          const session = fields.sessionId;
          if (!this.#acceptUpdate(session, update)) return;
          const prompt = this.#activePrompt(session);
          if (
            prompt &&
            prompt.generation === this.#shared.generation(session) &&
            !this.#cancelled.has(session) &&
            prompt.expiresAt > performance.now()
          ) {
            // Approval pauses the clock, but repeated tool snapshots must still be recognized afterward.
            const progressed = promptProgress(prompt, update);
            if (progressed && Number.isFinite(prompt.expiresAt))
              prompt.expiresAt = this.#promptDeadline();
          }
          return {
            type: "session-update",
            sessionId: fields.sessionId,
            generation: this.#shared.generation(fields.sessionId),
            inputPosition,
            update,
          };
        }
        if (
          !this.#sessions.has(fields.sessionId) &&
          ![...this.#pending.values()].some(
            (pending) =>
              // Devin announces a new session's commands before it answers session/new.
              pending.method === "session/new" ||
              (["session/load", "session/resume"].includes(pending.method) &&
                pending.sessionId === fields.sessionId),
          )
        )
          throw new Error("ACP protocol error: update for unattached session");
        return { type: "session-update", sessionId: fields.sessionId, update };
      }
      return { type: "notification", method, params };
    }
    const responseId = id(value.id),
      pending = this.#pending.get(responseId);
    const hasResult = Object.hasOwn(value, "result"),
      hasError = Object.hasOwn(value, "error");
    if (hasResult === hasError)
      throw new Error("ACP protocol error: response must contain result or error");
    let error: Extract<AcpEvent, { type: "response" }>["error"];
    let repairErrorData: unknown;
    if (hasError) {
      const fields = acpObject(value.error),
        code = id(fields.code);
      if (typeof code !== "bigint" || typeof fields.message !== "string")
        throw new Error("ACP protocol error: invalid RPC error");
      repairErrorData = fields.data;
      error = {
        code,
        message: fields.message,
        ...(fields.data === null || fields.data === undefined ? {} : { data: fields.data }),
      };
    }
    const repairError = error && { code: error.code, data: repairErrorData };
    if (!pending) {
      // IDs are dense and monotonic. The issued range is a constant-size ledger of
      // completed/retired requests, including IDs newer than any individual session.
      if (
        !this.#shared ||
        typeof responseId !== "bigint" ||
        responseId < 1n ||
        responseId >= this.#nextId
      )
        throw new Error("ACP protocol error: response id is not pending");
      const refusal = this.#resumeRefusals.consume(responseId, this.#shared, repairError);
      if (refusal?.confirmed) this.#confirmSharedClose(refusal.target);
      const session = this.#retiredPrompts.get(responseId);
      if (session !== undefined) {
        this.#retiredPrompts.delete(responseId);
        this.#shared.settledPrompt(session, responseId);
      }
      for (const [target, closeId] of this.#unconfirmedCloses) {
        if (closeId !== responseId) continue;
        const onReceipt = this.#lateCloseReceipts.get(responseId);
        this.#lateCloseReceipts.delete(responseId);
        if (error?.code === -32002n || (!error && isRecord(value.result))) {
          this.#unconfirmedCloses.delete(target);
          this.#confirmSharedClose(target);
          onReceipt?.();
        } else {
          // An inconclusive reply consumes the ID without releasing the fence.
          this.#unconfirmedCloses.set(target, null);
        }
        break;
      }
      return;
    }
    this.#pending.delete(responseId);
    this.#lateCloseReceipts.delete(responseId);
    const refusal = this.#resumeRefusals.consume(responseId, this.#shared, repairError);
    // A valid RPC response settles transport observability even if its result is unusable.
    pending.trace?.("acknowledged");
    if (refusal && (!refusal.matches || (error && !refusal.confirmed))) {
      if (refusal.matches) this.#shared?.close(refusal.target);
      return {
        type: "request-unknown",
        id: responseId,
        method: pending.method,
        sessionId: refusal.target,
        generation: pending.generation,
        reason: "connection",
      };
    }
    const session = pending.sessionId;
    let result = value.result;
    if (session !== null) {
      if (pending.method === "session/prompt") {
        this.#active.delete(session);
        await this.#cancelPermissions(session);
        if (typeof responseId === "bigint") this.#shared?.settledPrompt(session, responseId);
      } else if (pending.method === "session/close") {
        if (!error || error.code === -32002n) {
          error = undefined;
          result ??= {};
          this.#sessions.delete(session);
          this.#active.delete(session);
          await this.#cancelPermissions(session);
          this.#confirmSharedClose(session);
        }
      } else if (pending.method === "session/load" || pending.method === "session/resume") {
        this.#shared?.setPhase(session, error ? "closed" : "attached");
      }
    }
    if (!error) {
      if (pending.method === "initialize") this.#compatibility = readAcpHandshake(value.result);
      else if (pending.method === "session/new") {
        const fields = acpObject(value.result);
        if (typeof fields.sessionId !== "string")
          throw new Error("ACP protocol error: new session missing id");
        sessionId(fields.sessionId);
        if (this.#shared && this.#shared.phase(fields.sessionId) !== "detached")
          throw new Error("ACP protocol error: reused native session id");
        this.#shared?.setPhase(fields.sessionId, "attached");
        this.#sessions.add(fields.sessionId);
      } else if (
        ["session/load", "session/resume"].includes(pending.method) &&
        pending.sessionId !== null
      )
        this.#sessions.add(pending.sessionId);
    }
    return {
      type: "response",
      id: responseId,
      method: pending.method,
      ...(this.#shared &&
        session !== null && { sessionId: session, generation: pending.generation }),
      ...(error ? { error } : { result }),
    };
  }
  #confirmSharedClose(session: string) {
    this.#shared?.confirmedClose(session);
    for (const [id, retired] of this.#retiredPrompts)
      if (retired === session) this.#retiredPrompts.delete(id);
  }
  #hasPending(sessionId: string, method: string) {
    return [...this.#pending.values()].some(
      (entry) => entry.sessionId === sessionId && entry.method === method,
    );
  }
  #sharedCreatePending() {
    return [...this.#pending.values()].some(({ method }) => method === "session/new");
  }
  #checkSharedCapacity(required = 1) {
    this.#shared?.assertCapacity((session) => {
      if (
        this.#commands.count(session) ||
        [...this.#pending.values()].some(({ sessionId }) => sessionId === session) ||
        [...this.#permissions.values()].some(({ sessionId }) => sessionId === session) ||
        [...this.#retiredPrompts.values()].includes(session)
      )
        return false;
      this.#cancelled.delete(session);
      return true;
    }, required);
  }
  #acceptUpdate(session: string, update: Record<string, unknown>) {
    const shared = this.#shared!;
    const { sessionUpdate, toolCallId } = update;
    if (this.#hasPending(session, "session/load")) {
      if (typeof toolCallId === "string") shared.observeHistoricalTool(session, toolCallId);
      return true;
    }
    if (!this.#active.has(session) || shared.phase(session) !== "attached") return false;
    if (sessionUpdate === "tool_call")
      return typeof toolCallId === "string" && shared.observeTool(session, toolCallId);
    if (sessionUpdate === "tool_call_update" || toolCallId !== undefined)
      return typeof toolCallId === "string" && shared.isCurrentTool(session, toolCallId);
    return true;
  }
  #retire(id: AcpId, pending: PendingRequest, reason: "timeout" | "closed" | "connection") {
    this.#pending.delete(id);
    const { method, sessionId, generation } = pending;
    pending.trace?.("unconfirmed");
    if (reason !== "timeout") this.#resumeRefusals.delete(id);
    if (sessionId === null && method !== "session/new") return;
    if (sessionId !== null && method === "session/prompt") {
      this.#active.delete(sessionId);
      if (reason !== "connection") this.#retiredPrompts.set(id, sessionId);
    }
    this.#localEvents.push({ type: "request-unknown", id, method, sessionId, generation, reason });
  }
  async #expireRequests(deadline: number) {
    const now = performance.now();
    for (const [id, pending] of this.#pending) {
      const session = pending.sessionId;
      if (session === null && pending.method !== "session/new") continue;
      if (pending.expiresAt > now) {
        deadline = Math.min(deadline, pending.expiresAt);
        continue;
      }
      this.#retire(id, pending, "timeout");
      if (session !== null) {
        if (pending.method === "session/close") {
          this.#unconfirmedCloses.set(session, id);
          continue;
        }
        if (this.#shared) {
          if (this.#shared.generation(session) !== pending.generation) {
            this.#resumeRefusals.delete(id);
            continue;
          }
          this.#shared.close(session);
          this.#resumeRefusals.fenceTimeout(
            id,
            pending.generation,
            this.#shared.generation(session),
          );
        }
        this.#sessions.delete(session);
        await this.#cancelPermissions(session);
      } else {
        this.#newUnconfirmed = true;
      }
    }
    return deadline;
  }
  async #permission(
    requestId: AcpId,
    fields: Record<string, unknown>,
  ): Promise<AcpEvent | undefined> {
    this.#ready();
    const toolCall = acpObject(fields.toolCall);
    if (
      typeof fields.sessionId !== "string" ||
      typeof toolCall.toolCallId !== "string" ||
      !Array.isArray(fields.options) ||
      !fields.options.length
    )
      throw new Error("ACP protocol error: invalid permission request");
    const seen = new Set<string>();
    let duplicate = false;
    const rawOptions = fields.options.map(acpObject);
    const options = rawOptions.flatMap((fields) => {
      if (
        typeof fields.optionId !== "string" ||
        !fields.optionId ||
        typeof fields.name !== "string" ||
        typeof fields.kind !== "string"
      )
        throw new Error("ACP protocol error: invalid permission options");
      duplicate ||= seen.has(fields.optionId);
      seen.add(fields.optionId);
      if (Object.keys(fields).some((key) => !["optionId", "name", "kind"].includes(key))) return [];
      return [{ optionId: fields.optionId, name: fields.name, kind: fields.kind }];
    });
    if (this.#permissions.has(requestId) || this.#permissions.size >= 128)
      throw new Error("ACP protocol error: duplicate or too many permission requests");
    if (
      duplicate ||
      !this.#active.has(fields.sessionId) ||
      this.#cancelled.has(fields.sessionId) ||
      (this.#shared && !this.#shared.isCurrentTool(fields.sessionId, toolCall.toolCallId))
    ) {
      await this.#write({
        jsonrpc: "2.0",
        id: requestId,
        result: { outcome: { outcome: "cancelled" } },
      });
      if (this.#shared) return;
      return { type: "permission-cancelled", id: requestId, sessionId: fields.sessionId };
    }
    const paramsKnown = Object.keys(fields).every((key) =>
      ["sessionId", "toolCall", "options"].includes(key),
    );
    const request = { sessionId: fields.sessionId, toolCall, options: paramsKnown ? options : [] };
    bindAcpPermission(request, { params: fields, options: rawOptions });
    this.#permissions.set(requestId, request);
    // A pending permission holds the native slot while a person decides.
    // Cancellation, transport failure and session close remain independent.
    const prompt = this.#activePrompt(request.sessionId);
    if (this.#shared && prompt) prompt.expiresAt = Infinity;
    return {
      type: "permission",
      id: requestId,
      request,
      ...(this.#shared && { generation: this.#shared.generation(request.sessionId) }),
    };
  }
  #check(): void {
    if (this.#closed) throw this.#fatal ?? closedError();
  }
  #ready(): AcpHandshakeCapabilities {
    this.#check();
    if (!this.#compatibility) throw new Error("ACP initialize has not succeeded");
    return this.#compatibility;
  }
  async #request(
    method: string,
    params: unknown,
    session: string | null,
    beforeDispatch?: () => void,
    onWrite?: (id: AcpId, generation: number) => void,
    source?: EffectSourceCheck,
  ): Promise<AcpId> {
    if (this.#pending.size >= 128) throw new Error("Too many outstanding ACP requests");
    const request = this.#nextId;
    if (request === 9223372036854775807n) throw new Error("ACP request id exhausted");
    const trace = this.options.traceRequest?.(method);
    const pending = () => ({
      method,
      trace,
      sessionId: session,
      generation: session === null ? 0 : (this.#shared?.generation(session) ?? 0),
      expiresAt: method === "session/prompt" ? this.#promptDeadline() : this.#operationDeadline,
    });
    await this.#write(
      { jsonrpc: "2.0", id: request, method, params },
      () => {
        beforeDispatch?.();
        this.#nextId++;
        this.#pending.set(request, pending());
        this.#wakeRead?.();
      },
      onWrite && (() => onWrite(request, this.#pending.get(request)!.generation)),
      trace,
      undefined,
      source,
    ).catch((error: unknown) => {
      if (error instanceof AcpPromptSourceRefused) this.#pending.delete(request);
      throw error;
    });
    return request;
  }
  #activePrompt(session: string) {
    const id = this.#active.get(session);
    return id === undefined ? undefined : this.#pending.get(id);
  }
  #promptDeadline() {
    return (
      performance.now() + (this.options.sharedSessions?.promptTimeout ?? SHARED_PROMPT_TIMEOUT_MS)
    );
  }
  #deadline() {
    return Math.min(
      performance.now() + (this.options.timeout ?? 10_000),
      this.options.deadline ?? Infinity,
    );
  }
  #serialize<T>(
    operation: () => T | Promise<T>,
    session: string | null = null,
    deadline = this.#deadline(),
    event = false,
  ): Promise<T> {
    if (!this.#shared) {
      if (!event && this.#queued >= ACP_SESSION_QUEUE_LIMIT)
        return Promise.reject(new Error("ACP command queue is full"));
      if (!event) this.#queued++;
      const task = this.#tail.then(async () => {
        this.#check();
        if (performance.now() >= deadline) {
          const error = timeoutError();
          this.#poison(error);
          throw error;
        }
        this.#operationDeadline = deadline;
        try {
          return await operation();
        } finally {
          this.#operationDeadline = Infinity;
        }
      });
      this.#tail = task
        .finally(() => {
          if (!event) this.#queued--;
        })
        .catch(() => {});
      return task;
    }
    const shared = this.#shared;
    const generation = session === null ? 0 : shared.generation(session);
    return this.#commands.run(
      session,
      event ? Infinity : deadline,
      () => {
        if (event) this.#check();
        else if (
          !this.transportOpen ||
          (session !== null && shared.generation(session) !== generation)
        )
          throw new AcpUndispatchedError("session-unavailable");
        this.#operationDeadline = event ? Infinity : deadline;
        return Promise.resolve()
          .then(operation)
          .finally(() => {
            this.#operationDeadline = Infinity;
          });
      },
      {
        event,
        reserved: session !== null ? shared.queuedPrompts(session) : 0,
      },
    );
  }
  async #write(
    value: unknown,
    beforeDispatch?: () => void,
    onWrite?: (inputBoundary: number) => void,
    trace?: AcpRequestTrace,
    onTimeout?: () => void,
    source?: EffectSourceCheck,
  ): Promise<void> {
    let bytes: Buffer;
    let remaining: number;
    try {
      this.#check();
      bytes = Buffer.from(stringifyAcpJson(value) + "\n");
      if (bytes.length > MAX_ACP_FRAME_BYTES) {
        if (beforeDispatch) throw new AcpUndispatchedError("attachments_too_large");
        throw new Error("Outgoing ACP frame exceeds limit");
      }
      const now = performance.now();
      const deadline = Math.min(
        now + (this.options.timeout ?? 10_000),
        this.options.deadline ?? Infinity,
        this.#operationDeadline,
      );
      remaining = deadline - now;
      if (remaining <= 0) {
        if (this.#shared) throw new AcpUndispatchedError("operation-busy");
        const error = timeoutError();
        onTimeout?.();
        this.#poison(error);
        throw error;
      }
      if (beforeDispatch) observeD4Write(this.options.observeD4Write, "before-dispatch", value);
      const permit = beforeDispatch
        ? issueAntigravityWritePermit(
            beforeDispatch,
            deadline,
            (reason) => new AcpUndispatchedError(reason),
          )
        : undefined;
      permit?.consume();
      if (permit) observeD4Write(this.options.observeD4Write, "permit-consumed", value);
      authorizeAntigravityFrame(bytes.toString("utf8"), deadline);
    } catch (error) {
      trace?.("not-written");
      throw error;
    }
    try {
      await writeAcpFrame(
        this.writer,
        bytes,
        remaining,
        () => {
          const error = timeoutError();
          onTimeout?.();
          this.#poison(error);
          return error;
        },
        () => onWrite?.(this.#readBytes + this.reader.readableLength),
        () => observeD4Write(this.options.observeD4Write, "native-frame", value),
        trace,
        source,
      );
      this.#check();
    } catch (error) {
      if (error instanceof AcpPromptSourceRefused) trace?.("not-written");
      else this.#poison(error as Error);
      throw error;
    }
  }
  #replaySession() {
    if (this.#shared) return;
    for (const pending of this.#pending.values())
      if (pending.method === "session/load") return pending.sessionId;
  }
  #isolatedReplaySession() {
    if (this.options.isolateReplayUpdates && this.#pending.size === 1) return this.#replaySession();
  }
  #frameEvent(frame: Buffer | AcpReplayEnvelope, inputPosition: number) {
    if (frame instanceof AcpReplayEnvelope) {
      const session = this.#isolatedReplaySession();
      if (session && frame.matches(session)) return;
      throw new Error("ACP frame exceeds limit");
    }
    let value: Record<string, unknown>;
    try {
      value = this.#parseFrame(frame);
    } catch (error) {
      const session = this.#isolatedReplaySession();
      if (session) {
        const envelope = new AcpReplayEnvelope(Math.min(frame.length + 1, MAX_ACP_FRAME_BYTES));
        envelope.write(frame);
        if (envelope.matches(session)) return;
      }
      throw error;
    }
    return this.#event(value, inputPosition);
  }
  // A valid, previously stored image may exceed a normal RPC. Never expose larger
  // control messages or live updates to consumers.
  #parseFrame(frame: Buffer) {
    const value = acpObject(parseAcpJson(frame));
    if (frame.length <= MAX_ACP_FRAME_BYTES) return value;
    const session = this.options.allowLargeReplayImages && this.#replaySession();
    if (session && value.method === "session/update" && !Object.hasOwn(value, "id")) {
      const params = acpObject(value.params);
      const update = acpObject(params.update);
      if (params.sessionId === session && update.sessionUpdate === "user_message_chunk") {
        const content = acpObject(update.content);
        if (
          content.type === "image" &&
          typeof content.mimeType === "string" &&
          content.mimeType.startsWith("image/") &&
          typeof content.data === "string" &&
          frame.length - content.data.length <= MAX_ACP_FRAME_BYTES &&
          Buffer.byteLength(content.data, "base64") <= MAX_SESSION_IMAGE_BYTES &&
          /^[A-Za-z0-9+/]+={0,2}$/.test(content.data)
        )
          return value;
      }
    }
    throw new Error("ACP frame exceeds limit");
  }
  async #readFrame(
    deadline: number,
  ): Promise<{ value: Buffer | AcpReplayEnvelope; inputPosition: number } | null> {
    while (true) {
      this.#check();
      if (performance.now() >= deadline) {
        if (this.options.deadline !== undefined && performance.now() >= this.options.deadline)
          throw timeoutError();
        return null;
      }
      if (!this.#buffer.length) {
        const data = this.reader.read() as Buffer | null;
        if (data === null) {
          if (this.reader.readableEnded || this.reader.destroyed) throw closedError();
          const arrived = await new Promise<boolean>((resolve, reject) => {
            const finish = (result: boolean, error?: Error) => {
              clearTimeout(timer);
              this.#wakeRead = undefined;
              this.reader.off("readable", readable);
              this.reader.off("end", end);
              this.reader.off("close", end);
              this.reader.off("error", failed);
              if (error) reject(error);
              else resolve(result);
            };
            const readable = () => finish(true),
              end = () => finish(true),
              failed = (error: Error) => finish(false, error);
            const timer = setTimeout(
              () => finish(false),
              Math.max(0, deadline - performance.now()),
            );
            if (this.#shared) this.#wakeRead = () => finish(false);
            this.reader.once("readable", readable);
            this.reader.once("end", end);
            this.reader.once("close", end);
            this.reader.once("error", failed);
          });
          if (!arrived && this.#shared) return null;
          continue;
        }
        this.#readBytes += data.length;
        this.#buffer = data;
      }
      const newline = this.#buffer.indexOf(10),
        count = newline < 0 ? this.#buffer.length : newline + 1;
      const size = this.#frameBytes + count;
      if (
        !this.#overflow &&
        size > MAX_ACP_FRAME_BYTES &&
        (size > MAX_IMAGE_RECORD_BYTES ||
          !this.options.allowLargeReplayImages ||
          !this.#replaySession())
      ) {
        if (!this.#isolatedReplaySession()) throw new Error("ACP frame exceeds limit");
        this.#overflow = new AcpReplayEnvelope(MAX_ACP_FRAME_BYTES);
        for (const chunk of this.#frame) this.#overflow.write(chunk);
        this.#frame = [];
      }
      const chunk = this.#buffer.subarray(0, count);
      if (this.#overflow) this.#overflow.write(chunk);
      else this.#frame.push(chunk);
      this.#frameBytes = size;
      this.#buffer = this.#buffer.subarray(count);
      if (newline >= 0) {
        const value = this.#overflow ?? Buffer.concat(this.#frame, this.#frameBytes);
        const inputPosition = this.#readBytes - this.#buffer.length - this.#frameBytes;
        this.#overflow = undefined;
        this.#frame = [];
        this.#frameBytes = 0;
        return { value, inputPosition };
      }
    }
  }
  #poison(error: Error): void {
    if (this.#closed) return;
    this.#fatal = error;
    this.shutdown();
  }
  shutdown(): void {
    if (this.#closed) return;
    const approvalPhase = this.#fatal || !this.transportOpen ? "disconnected" : "closed";
    this.#closed = true;
    if (this.#shared) {
      for (const [id, pending] of this.#pending) this.#retire(id, pending, "connection");
      this.#shared.shutdown();
      this.#commands.shutdown();
      this.#retiredPrompts.clear();
      this.#unconfirmedCloses.clear();
      this.#lateCloseReceipts.clear();
      this.#resumeRefusals.clear();
    } else {
      for (const pending of this.#pending.values()) pending.trace?.("unconfirmed");
    }
    for (const permission of this.#permissions.values())
      traceAntigravityApprovalEnd(permission, approvalPhase);
    this.#permissions.clear();
    this.#pending.clear();
    this.writer.destroy();
    this.reader.destroy();
    if (this.#tree) {
      const tree = this.#tree;
      this.#tree = undefined;
      if (this.options.afterExit) {
        void tree
          .terminateAndConfirm()
          .then(this.options.afterExit)
          .catch(() => tree.close());
      } else {
        tree.terminate();
        tree.close();
      }
    } else if (this.#child?.pid && this.options.stopChild) {
      this.options.stopChild(this.#child.pid);
    } else if (this.#child?.pid) {
      try {
        if (process.platform !== "win32") process.kill(-this.#child.pid, "SIGKILL");
        else this.#child.kill("SIGKILL");
      } catch {
        this.#child.kill("SIGKILL");
      }
    } else if (!this.#child) this.options.afterExit?.();
  }
}

/** Read only the handshake. Callers verify their native identity and close the probe client. */
export async function initializeAcpProbe(
  client: AntigravityAcp,
  timeout: number,
): Promise<unknown> {
  const deadline = performance.now() + timeout;
  const request = await client.initialize();
  for (let count = 0; count < 64 && performance.now() < deadline; count++) {
    const event = await client.nextEvent(Math.max(0, deadline - performance.now()));
    if (event?.type === "response" && event.id === request) {
      if (event.method === "initialize" && !event.error) return event.result;
      break;
    }
    if (event?.type !== "notification") break;
  }
  throw new Error("ACP attachment capability probe did not initialize");
}

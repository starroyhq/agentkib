import { acpWriteSource } from "../acp/write-authority";
import { bindSharedRestartActions } from "./acp-restart-actions";
import { promptProgress } from "./acp-prompt-progress";
import {
  acpRestartWrite,
  acknowledgeAcpRestartClose,
  acknowledgeAcpRestartResume,
  bindAcpRestart,
  sealAcpRestartFrame,
  type AcpWriteRoute,
  type BoundAcpRestart,
  type DelegatedAcpRestart,
} from "../../managed/effect-handoff";
import { combineEffectSources, type EffectSourceCheck } from "../../managed/effect-permission";
import { AcpControlNotWritten, AcpUndispatchedError } from "../acp/prompt-dispatch";
import {
  AcpFrameNotWritten,
  createAcpFrameWriter,
  type AcpRequestTrace,
  type AcpStopHandoff,
} from "../acp/frame-write";
import { AcpProcessLifecycle, type AcpProcessObservation } from "./acp-process-lifecycle";
import { spawnVerifiedAcp, type AcpLaunchTicket } from "../acp/native-launch";
import type { Readable, Writable } from "node:stream";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { acpObject, stringifyAcpJson } from "../../acp-json";
import type { AcpPromptBlock } from "../../acp-prompt-attachments";
import { readAcpHandshake, type AcpHandshakeCapabilities } from "./acp-compatibility";
export {
  verifyAcpControlIdentity,
  ANTIGRAVITY_CLI_CONTROL_VERSION,
  readAcpHandshake as acpCompatibility,
  type AcpHandshakeCapabilities as AcpCompatibility,
} from "./acp-compatibility";
import {
  absolute,
  id,
  isRecord,
  sessionId,
  type AcpId,
  type AcpMcpServer,
  type AcpEvent,
} from "./antigravity-frame-value";
import { traceAntigravityApprovalEnd } from "./approval-trace";
import { hasText } from "../../session-events";
import {
  ACP_SESSION_QUEUE_LIMIT,
  AcpSessionCommandQueue,
  AcpSharedSessions,
} from "./acp-shared-sessions";

import { bindAcpPermission, type AcpPermission } from "../acp/permission-request";
import { authorizeAntigravityFrame, issueAntigravityWritePermit } from "./write-gate";
import { AcpResumeRefusals } from "./acp-resume-refusals";
import { observeD4Write, type AntigravityD4WriteObserver } from "./d4-write-observer";
export type { AcpProcessObservation } from "./acp-process-lifecycle";
export { initializeAcpProbe } from "../acp/initialize-probe";
export type { AcpPermission } from "../acp/permission-request";

import { AcpFrameInput, closedError, MAX_ACP_FRAME_BYTES, timeoutError } from "./acp-frame-input";
export { MAX_ACP_FRAME_BYTES } from "./acp-frame-input";
export const MAX_ACP_PROMPT_BYTES = 64 * 1024;
const SHARED_PROMPT_TIMEOUT_MS = 5 * 60_000;
export type { AcpEvent, AcpId, AcpMcpServer } from "./antigravity-frame-value";
export { AcpUndispatchedError };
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
  restartClose?: BoundAcpRestart;
  restartResume?: BoundAcpRestart;
  toolProgress?: Map<string, { rank: number; output: number }>;
};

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
  #permissions = new Map<AcpId, AcpPermission>();
  #sessions = new Set<string>();
  #active = new Map<string, AcpId>();
  #cancelled = new Set<string>();
  #tail: Promise<unknown> = Promise.resolve();
  #queued = 0;
  #operationDeadline = Infinity;
  #reading = false;
  #process?: AcpProcessLifecycle;
  readonly #input: AcpFrameInput;
  readonly #writer: Writable;
  readonly #writeFrame: ReturnType<typeof createAcpFrameWriter>;
  readonly #restartPort = {};
  constructor(
    reader: Readable,
    writer: Writable,
    readonly options: AcpTransportOptions = {},
  ) {
    this.#writer = writer;
    this.#writeFrame = createAcpFrameWriter(writer);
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
    this.#input = new AcpFrameInput(reader, {
      shared: !!this.#shared,
      deadline: options.deadline,
      allowLargeReplayImages: options.allowLargeReplayImages,
      check: () => this.#check(),
      replaySession: () => this.#replaySession(),
      isolatedReplaySession: () => this.#isolatedReplaySession(),
    });
    reader.on("error", (error) => this.#poison(error));
    writer.on("error", (error) => this.#poison(error));
  }
  static spawn(
    ticket: AcpLaunchTicket,
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv = process.env,
    options: AcpTransportOptions & {
      onSpawn?(client: AntigravityAcp, process: AcpProcessObservation): void;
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
    client.#process = new AcpProcessLifecycle(child, options);
    client.#process.watch(
      (error) => client.#poison(error),
      () => client.shutdown(),
    );
    options.onSpawn?.(client, client.#process.observe());
    return client;
  }
  get compatibility(): AcpHandshakeCapabilities | null {
    return this.#compatibility;
  }
  get transportOpen(): boolean {
    return (
      !this.#closed && this.#input.open && !this.#writer.destroyed && !this.#writer.writableEnded
    );
  }
  get childPid(): number | undefined {
    return this.#process?.pid;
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
        "ordinary",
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
        "ordinary",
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
        "ordinary",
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
    return this.#closeSession("ordinary", value, beforeDispatch, onLateReceipt);
  }

  bindSharedRestart(
    grant: DelegatedAcpRestart,
    value: string,
    cwd: string,
    mcpServers: AcpMcpServer[] | undefined,
    originalTarget: EffectSourceCheck,
    settings: readonly (readonly [string, string])[],
  ) {
    const shared = this.#shared;
    if (!shared) throw new AcpUndispatchedError("session-unavailable");
    const servers = structuredClone(mcpServers);
    return bindSharedRestartActions({
      grant,
      port: this.#restartPort,
      sessionId: value,
      settings,
      originalTarget,
      generation: () => shared.generation(value),
      close: (route, prepare) => this.#closeSession(route, value, prepare),
      resume: (route, prepare) =>
        this.#attach(route, "session/resume", value, cwd, servers, prepare),
      configure: (route, id, option, prepare) =>
        this.#setConfigOption(route, value, id, option, prepare),
    });
  }

  #closeSession(
    route: AcpWriteRoute,
    value: string,
    beforeDispatch?: (checkDeadline: () => void) => void,
    onLateReceipt?: () => void,
  ): Promise<AcpId> {
    const restart = acpRestartWrite(route);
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
      const prepare = () =>
        beforeDispatch?.(() => {
          if (performance.now() >= this.#operationDeadline)
            throw new AcpUndispatchedError("operation-busy");
        });
      const close = () => {
        if (!shared) return;
        if (onLateReceipt) this.#lateCloseReceipts.set(this.#nextId, onLateReceipt);
        shared.close(value);
        this.#sessions.delete(value);
        this.#active.delete(value);
        for (const [id, pending] of this.#pending)
          if (pending.sessionId === value) this.#retire(id, pending, "closed");
      };
      const closing = await this.#request(
        restart
          ? {
              ...restart,
              entered: () => {
                close();
                restart.entered?.();
              },
            }
          : route,
        "session/close",
        { sessionId: value },
        value,
        restart
          ? prepare
          : () => {
              prepare();
              close();
            },
      );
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
      return this.#request("ordinary", method, params, null, beforeDispatch);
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
      return this.#request(
        "ordinary",
        "session/new",
        { cwd: absolute(cwd), mcpServers },
        null,
        beforeDispatch,
      );
    });
  }
  loadSession(
    value: string,
    cwd: string,
    mcpServers: AcpMcpServer[] = [],
    beforeDispatch?: () => void,
  ): Promise<AcpId> {
    return this.#attach("ordinary", "session/load", value, cwd, mcpServers, beforeDispatch);
  }
  resumeSession(
    value: string,
    cwd: string,
    mcpServers: AcpMcpServer[] = [],
    beforeDispatch?: () => void,
    onRefused?: () => boolean,
  ): Promise<AcpId> {
    return this.#attach(
      "ordinary",
      "session/resume",
      value,
      cwd,
      mcpServers,
      beforeDispatch,
      onRefused,
    );
  }
  #attach(
    route: AcpWriteRoute,
    method: "session/load" | "session/resume",
    value: string,
    cwd: string,
    mcpServers: AcpMcpServer[] = [],
    beforeDispatch?: () => void,
    onRefused?: () => boolean,
  ): Promise<AcpId> {
    const restart = acpRestartWrite(route);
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
        restart
          ? {
              ...restart,
              entered: () => {
                this.#shared?.setPhase(value, "attaching");
              },
            }
          : route,
        method,
        { sessionId: value, cwd: absolute(cwd), mcpServers },
        value,
        () => {
          beforeDispatch?.();
          if (!restart) this.#shared?.setPhase(value, "attaching");
        },
        this.#shared && onRefused && method === "session/resume"
          ? (id, generation) => this.#resumeRefusals.remember(id, value, generation, onRefused)
          : undefined,
      );
    }, value);
  }
  /** Sets one of the session's own options (`configOptions`), such as its mode or model. */
  setConfigOption(value: string, configId: string, option: string, beforeDispatch?: () => void) {
    return this.#setConfigOption("ordinary", value, configId, option, beforeDispatch);
  }
  #setConfigOption(
    route: AcpWriteRoute,
    value: string,
    configId: string,
    option: string,
    beforeDispatch?: () => void,
  ): Promise<AcpId> {
    return this.#serialize(() => {
      this.#ready();
      this.#checkWritableSession(value);
      return this.#request(
        route,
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
    beforeDispatch?: (request: AcpId, generation: number) => void,
    source?: EffectSourceCheck,
  ): Promise<AcpId> {
    const shared = this.#shared;
    if (shared && (!this.transportOpen || shared.phase(value) !== "attached"))
      return Promise.reject(new AcpUndispatchedError("session-unavailable"));
    const generation = shared?.generation(value);
    const handoff =
      source &&
      combineEffectSources(source, () => {
        this.#check();
        if (shared?.generation(value) !== generation)
          throw new AcpUndispatchedError("session-unavailable");
        this.#checkWritableSession(value);
      });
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
            "ordinary",
            "session/prompt",
            { sessionId: value, prompt },
            value,
            () => beforeDispatch?.(this.#nextId, generation ?? 0),
            undefined,
            handoff,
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

  cancel(value: string, beforeDispatch?: () => void, handoff?: AcpStopHandoff): Promise<void> {
    return this.#cancel("ordinary", value, beforeDispatch, handoff);
  }

  cancelForRestart(
    value: string,
    grant: DelegatedAcpRestart,
    beforeDispatch: () => void,
    originalTarget: EffectSourceCheck,
    entered: () => void,
  ): Promise<void> {
    if (this.#shared) throw new AcpUndispatchedError("session-unavailable");
    const prompt = this.#active.get(value);
    const binding = bindAcpRestart(
      grant,
      this.#restartPort,
      "devin",
      value,
      combineEffectSources(originalTarget, () => {
        if (
          prompt === undefined ||
          prompt !== this.#active.get(value) ||
          this.#cancelled.has(value)
        )
          throw new AcpUndispatchedError("session-not-running");
      }),
    );
    return this.#cancel({ binding, step: "devin-cancel", entered }, value, beforeDispatch);
  }

  #cancel(
    route: AcpWriteRoute,
    value: string,
    beforeDispatch?: () => void,
    handoff?: AcpStopHandoff,
  ): Promise<void> {
    const restart = acpRestartWrite(route);
    const original = this.#active.get(value);
    const generation = this.#shared?.generation(value);
    const verify = () => {
      const current = this.#active.get(value);
      const changed = current !== original || this.#shared?.generation(value) !== generation;
      if (current === undefined || (handoff && changed) || this.#cancelled.has(value))
        throw new AcpUndispatchedError("session-not-running");
    };
    return this.#serialize(async () => {
      this.#ready();
      verify();
      const frame = { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: value } };
      if (restart) {
        await this.#write(
          route,
          frame,
          beforeDispatch,
          undefined,
          undefined,
          undefined,
          undefined,
          restart.entered,
        );
      } else if (handoff) {
        const source = combineEffectSources(handoff.source, verify);
        await this.#write(
          "ordinary",
          frame,
          beforeDispatch,
          undefined,
          undefined,
          undefined,
          source,
          handoff.entered,
        );
      } else {
        beforeDispatch?.();
        await this.#write("ordinary", frame);
      }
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
    source?: EffectSourceCheck,
  ): Promise<void> {
    const permission = this.#permissions.get(value);
    const target = permission?.sessionId;
    const generation = target && this.#shared?.generation(target);
    const turn = target && this.#active.get(target);
    const handoff =
      source &&
      combineEffectSources(source, () => {
        if (
          !this.transportOpen ||
          !target ||
          turn === undefined ||
          this.#active.get(target) !== turn ||
          this.#cancelled.has(target) ||
          this.#shared?.generation(target) !== generation ||
          this.#permissions.get(value) !== permission
        )
          throw new AcpUndispatchedError("approval-not-waiting");
      });
    return this.#serialize(() => {
      if (
        (session !== undefined && permission?.sessionId !== session) ||
        this.#permissions.get(value) !== permission
      )
        throw new AcpUndispatchedError("approval-not-waiting");
      return this.#respondPermission(value, option, beforeDispatch, onWrite, handoff);
    }, permission?.sessionId ?? null);
  }
  async #respondPermission(
    value: AcpId,
    option: string | null,
    beforeDispatch?: () => void,
    onWrite?: (inputBoundary: number) => void,
    source?: EffectSourceCheck,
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
      "ordinary",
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
      source,
    );
    traceAntigravityApprovalEnd(permission, option === null ? "cancelled" : "decision-written");
    this.#permissions.delete(value);
    // Only the last answer for this turn starts another native response window.
    const session = permission.sessionId;
    if (this.#shared && ![...this.#permissions.values()].some((p) => p.sessionId === session)) {
      const prompt = this.#activePrompt(session);
      if (prompt) {
        prompt.expiresAt = this.#promptDeadline();
        this.#input.wake();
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
        const frame = await this.#input.read(nextDeadline);
        if (frame === null) {
          if (!this.#shared || (nextDeadline === deadline && performance.now() >= deadline))
            return null;
          continue;
        }
        const event = await this.#serialize(
          () => {
            const value = this.#input.decode(frame.value);
            return value && this.#event(value, frame.inputPosition);
          },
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
        await this.#write("ordinary", {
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
        if (this.#shared && this.#shared.generation(session) !== pending.generation) {
          if (this.#active.get(session) === responseId) this.#active.delete(session);
          return;
        }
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
          if (pending.restartClose)
            acknowledgeAcpRestartClose(pending.restartClose, this.#restartPort);
        }
      } else if (pending.method === "session/load" || pending.method === "session/resume") {
        this.#shared?.setPhase(session, error ? "closed" : "attached");
        if (!error && pending.restartResume)
          acknowledgeAcpRestartResume(pending.restartResume, this.#restartPort);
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
      ...(session !== null &&
        (this.#shared || pending.method === "session/prompt") && {
          sessionId: session,
          generation: pending.generation,
        }),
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
      await this.#write("ordinary", {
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
    route: AcpWriteRoute,
    method: string,
    params: unknown,
    session: string | null,
    beforeDispatch?: () => void,
    onWrite?: (id: AcpId, generation: number) => void,
    source?: EffectSourceCheck,
  ): Promise<AcpId> {
    const restart = acpRestartWrite(route);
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
      restartClose: restart?.step === "agy-close" ? restart.binding : undefined,
      restartResume: restart?.step === "agy-resume" ? restart.binding : undefined,
    });
    const install = () => {
      this.#nextId++;
      this.#pending.set(request, pending());
      this.#input.wake();
    };
    await this.#write(
      route,
      { jsonrpc: "2.0", id: request, method, params },
      () => {
        beforeDispatch?.();
        if (!restart) install();
      },
      onWrite && (() => onWrite(request, this.#pending.get(request)!.generation)),
      trace,
      undefined,
      source,
      restart &&
        (() => {
          restart.entered?.();
          install();
        }),
    ).catch((error: unknown) => {
      if (error instanceof AcpControlNotWritten) this.#pending.delete(request);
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
  /* write-port: antigravity-native-frame */
  async #write(
    route: AcpWriteRoute,
    value: unknown,
    beforeDispatch?: () => void,
    onWrite?: (inputBoundary: number) => void,
    trace?: AcpRequestTrace,
    onTimeout?: () => void,
    source?: EffectSourceCheck,
    entered?: () => void,
  ): Promise<void> {
    const restart = acpRestartWrite(route);
    const authority = acpWriteSource(value, source);
    let frame: Parameters<ReturnType<typeof createAcpFrameWriter>>[0];
    let remaining: number;
    let authorize: EffectSourceCheck;
    try {
      this.#check();
      const subject = stringifyAcpJson(value) + "\n";
      if (Buffer.byteLength(subject) > MAX_ACP_FRAME_BYTES) {
        if (beforeDispatch) throw new AcpUndispatchedError("attachments_too_large");
        throw new Error("Outgoing ACP frame exceeds limit");
      }
      const now = performance.now();
      const deadline = Math.min(
        now + (this.options.timeout ?? 10_000),
        this.options.deadline ?? Infinity,
        this.#operationDeadline,
      );
      if (deadline <= now) {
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
      authorize = (clock) =>
        authorizeAntigravityFrame(subject, deadline, clock?.monotonic ?? Infinity);
      if (restart) {
        const message = acpObject(value);
        const params = acpObject(message.params);
        frame = {
          transport: this.#restartPort,
          ticket: sealAcpRestartFrame(
            restart.binding,
            this.#restartPort,
            restart.step,
            String(params.sessionId),
            String(message.method),
            subject,
          ),
        };
      } else frame = Buffer.from(subject);
      remaining = deadline - performance.now();
    } catch (error) {
      trace?.("not-written");
      throw error;
    }
    try {
      await this.#writeFrame(
        frame,
        remaining,
        () => {
          const error = timeoutError();
          onTimeout?.();
          this.#poison(error);
          return error;
        },
        () => onWrite?.(this.#input.position),
        () => observeD4Write(this.options.observeD4Write, "native-frame", value),
        authorize,
        trace,
        authority,
        entered,
      );
      this.#check();
    } catch (error) {
      if (error instanceof AcpFrameNotWritten) {
        trace?.("not-written");
        throw authority || restart ? new AcpControlNotWritten(error.failure) : error.failure;
      }
      this.#poison(error as Error);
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
    this.#writer.destroy();
    this.#input.destroy();
    if (this.#process) this.#process.stop();
    else this.options.afterExit?.();
  }
}

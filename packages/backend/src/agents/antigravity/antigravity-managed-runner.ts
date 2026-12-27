import {
  antigravityAdoptNativeMode,
  antigravityConfigOptionsOf,
  antigravityModeUpdate,
  antigravityOptionChoices,
  antigravityObserveModelEcho,
  antigravityOptionsChanged,
  type AntigravityOptionWrite,
  antigravitySettingsInOrder,
} from "./antigravity-config-options";
import { prepareAntigravityControlLaunch } from "../acp/native-launch";
import { traceAntigravityFrame } from "./admission-trace";
import { traceAntigravityApprovalRequested } from "./approval-trace";
import { safeWebField, projectPermissionToolCall, visible } from "./runner-permission";
import { AntigravityRunnerUpdates } from "./runner-updates";
import type { AntigravitySharedProcess } from "./shared-process";
import { antigravityAttachFailure, antigravityTurnFailure } from "./antigravity-turn-failure";
import { isRecord, textUpdate } from "./antigravity-frame-value";
import { AntigravityPromptActivity, type AntigravityActivityWriter } from "./managed-activity";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import path from "node:path";
import { REMOTE_ERROR_CODES, type SessionPlanProgress } from "@agentkib/runtime-protocol";
import type {
  AcpEvent,
  AcpId,
  AcpMcpServer,
  AcpPermission,
  AntigravityAcp,
} from "./antigravity-acp";
import { waitForAntigravityAttachmentResponse } from "./acp-attachment-response";
import { AntigravityDispatchRefusal } from "./dispatch-refusal";
import {
  AcpUndispatchedError,
  AntigravityAcp as AcpClient,
  MAX_ACP_PROMPT_BYTES,
  verifyAcpControlIdentity,
} from "./antigravity-acp";
import { unambiguousAcpPermissionOption } from "../acp/permission-request";
import { normalizeCliToolCall } from "./antigravity-cli-tool-call";
import { acpPlanUpdate } from "../../acp-plan-progress";
import {
  antigravityAcpReportProof,
  observeAcpWorkerTaskStart,
  trackAcpWorkerReportPrompt,
} from "../../acp-worker-report-prompt";
import type { AcpPromptBlock } from "../../acp-prompt-attachments";
import { sanitizeHandoffExport } from "../../session-handoff";
import { antigravityAcpArgs, boundAntigravityHistoryRecovery } from "./antigravity-sessions";
import { createContextUsageGeneration, projectContextUsage } from "../../context-usage";
import type { LeadToolRegistration } from "../../orchestration-endpoint";
import {
  fitsCompleteHistory,
  watchAntigravityTurnActivity,
  type AntigravityTurnObserver,
  type ReportableSend,
  type ReportableTurn,
} from "./worker-turn-activity";
import type { AntigravitySessionObserver } from "./d4-session-observer";
import { AntigravityObservedHistory, runnerObservedHistory } from "./observed-history";
const ATTACH_TIMEOUT_MS = 15_000;
const POLL_MS = 100;
const MAX_CONTENT_BYTES = 512 * 1024;
const MAX_UPDATES = 4096;
const DISPATCHING_TURN_ID = "agentkib-prompt-dispatch-in-progress";
const PROMPT_STOP_REASONS = new Set([
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
]);
type JsonRecord = Record<string, unknown>;
type PermissionState = AcpPermission & {
  id: AcpId;
  turnId: string;
  supported: boolean;
  toolCall: JsonRecord;
  agentDescription?: string;
  rejectOnce?: string;
  availableDecisions: string[];
  unsupportedReason: string | null;
};
function acpIdText(value: AcpId): string {
  return typeof value === "bigint" ? value.toString() : value;
}
export type AntigravityAttachOptions = {
  /** Pure D4 observation of the native session response. It cannot affect control. */
  observeSession?(event: Parameters<AntigravitySessionObserver>[0]): void;
  launchRevision?(): number | undefined;
  beforeNativeStart?(): void;
  beforeAttach?(): Promise<void>;
  beforeConfigure?(sessionId: string): Promise<void>;
  stageSharedRepair?(runner: AntigravityManagedRunner): void;
  deferAttachmentEvents?: boolean;
  verifyManagedWrite?(operation: "attach" | "settings"): void;
  lease?: { transfer(): void; release(): void };
  shared?: { owner: AntigravitySharedProcess; slotId?: string };
  beforeSharedStart?(): void;
  /** The Project Agent MCP tools registered for this session, if any. */
  leadTools?: LeadToolRegistration;
  /** Start a new session with `session/new` instead of resuming one. */
  create?: boolean;
  /** ACP option values the session should run with, set before its next turn. */
  config?: Record<string, string>;
  confirmSettings?: boolean;
  onResumeRefused?(): boolean;
  onIdle?(): void;
  onNativeMode?(mode: string): void;
  canRetireForLogin?(runner: AntigravityManagedRunner): boolean;
};
export { antigravityTurnFailure } from "./antigravity-turn-failure";
export class AntigravityManagedRunner {
  #cli = false;
  #shared?: Awaited<ReturnType<AntigravitySharedProcess["connect"]>>;
  #sharedClose?: Promise<unknown>;
  #closingRevision?: number;
  #releaseSharedLease?: () => void;
  #configOptions: JsonRecord[] = [];
  #confirmedConfig: readonly JsonRecord[] = [];
  #expectedSettings?: Record<string, string>;
  #onIdle?: () => void;
  #onNativeMode?: (mode: string) => void;
  #settingOptions = false;
  #settingWrite?: AntigravityOptionWrite;
  /** Requests whose answers a caller awaits while the event pump reads them. */
  #pendingResponses = new Map<
    string,
    { resolve(value: unknown): void; reject(error: Error): void }
  >();
  #status = "idle";
  #revision = 0;
  #settingsRevisionFloor = 0;
  #turnId: string | null = null;
  #completedTurn: string | null = null;
  #planProgress: SessionPlanProgress | null = null;
  #recordActivity?: AntigravityActivityWriter;
  #promptActivity?: AntigravityPromptActivity;
  #reportableTurn?: ReportableTurn;
  #streamText = "";
  #messageText = new Map<string, string>();
  #items = new Map<string, JsonRecord>();
  #observedHistory?: AntigravityObservedHistory;
  #observedInput?: (requestId: string, text: string) => string | undefined;
  #lastWorkerReply?: { kind: "agent-message"; turn_id: string; content: string };
  #toolCalls = new Map<string, JsonRecord>();
  #toolStartedAt = new Map<string, number>();
  #workerProgress = 0;
  #approvals = new Map<string, PermissionState>();
  #seenPermissions = new Set<string>();
  #updateCount = 0;
  #legacyMessageIndex = 0;
  #historySyncPending = false;
  #hasCompleteNativeHistory = false;
  #recoveringHistory = false;
  #reason: string | null = null;
  #cancellingAt: number | null = null;
  #closed = false;
  readonly #updates = new AntigravityRunnerUpdates();
  readonly #usageGeneration = createContextUsageGeneration();
  private constructor(
    readonly client: Pick<AntigravityAcp, "transportOpen" | "compatibility">,
    /** Empty until a session AgentKib starts gets its ID from `session/new`. */
    public sessionId: string,
    readonly workspace: string,
    private readonly publish?: (
      type: "state" | "text-delta" | "item-upsert" | "snapshot",
      payload: JsonRecord,
      live: JsonRecord,
    ) => void,
    private readonly recoverHistory?: () => Promise<JsonRecord[] | undefined>,
    private observeTurn?: AntigravityTurnObserver,
  ) {}
  static async connect(
    executable: string,
    workspace: string,
    sessionId: string,
    env: NodeJS.ProcessEnv,
    publish?: AntigravityManagedRunner["publish"],
    recoverHistory?: AntigravityManagedRunner["recoverHistory"],
    initialRevision = 0,
    observeTurn?: AntigravityTurnObserver,
    options: AntigravityAttachOptions = {},
  ): Promise<AntigravityManagedRunner> {
    if (
      !path.isAbsolute(executable) ||
      !path.isAbsolute(workspace) ||
      (!sessionId && !options.create)
    )
      throw new Error("invalid Antigravity session target");
    if (options.shared)
      return this.#connectShared(
        workspace,
        sessionId,
        publish,
        recoverHistory,
        initialRevision,
        observeTurn,
        options,
        options.shared,
      );
    const deadline = performance.now() + ATTACH_TIMEOUT_MS;
    let retire: (() => (() => void) | undefined) | undefined;
    const ticket = await prepareAntigravityControlLaunch(executable, options.launchRevision, env);
    const authorize =
      (options.beforeNativeStart || options.verifyManagedWrite) &&
      (() => {
        options.beforeNativeStart?.();
        options.verifyManagedWrite?.("attach");
      });
    authorize?.();
    const client = AcpClient.spawn(ticket, antigravityAcpArgs(executable), workspace, env, {
      timeout: ATTACH_TIMEOUT_MS,
      traceRequest: traceAntigravityFrame,
      version: "0.15.1",
      beforeLoginRetirement: () => retire?.(),
      afterExit: options.lease?.release,
    });
    options.lease?.transfer();
    const runner = new AntigravityManagedRunner(
      client,
      sessionId,
      workspace,
      publish,
      recoverHistory,
      observeTurn,
    );
    const waitForResponse = (id: AcpId, method: string, deadline: number) =>
      waitForAntigravityAttachmentResponse(client, id, method, deadline, (event) =>
        runner.#apply(event, true),
      );
    // Replacing a retired transport must not make an old control revision current again.
    runner.#revision = initialRevision;
    try {
      const initialize = await client.initialize(authorize);
      const initialized = await waitForResponse(initialize, "initialize", deadline);
      verifyAcpControlIdentity(initialized);
      runner.#cli =
        isRecord(initialized) && isRecord(initialized.agentInfo)
          ? initialized.agentInfo.name === "Antigravity ACP Server"
          : false;
      const { leadTools } = options;
      const mcpServers: AcpMcpServer[] = leadTools
        ? [{ type: "http", name: leadTools.serverName, url: leadTools.url, headers: [] }]
        : [];
      let attached: unknown;
      await options.beforeAttach?.();
      if (options.create) {
        attached = await waitForResponse(
          await client.newSession(workspace, mcpServers),
          "session/new",
          deadline,
        );
        const created = isRecord(attached) ? attached.sessionId : undefined;
        if (typeof created !== "string" || !created)
          throw new Error("Antigravity ACP session/new returned no session");
        runner.sessionId = created;
        options.observeSession?.({
          source: "acp-session-response",
          kind: "new",
          transport: "private",
          nativeId: created,
          workspace,
        });
      } else {
        const compatibility = client.compatibility;
        if (!compatibility?.loadSession && !compatibility?.resumeSession)
          throw new Error("Antigravity ACP server cannot resume or load native sessions");
        const method = compatibility.resumeSession ? "session/resume" : "session/load";
        const { verifyManagedWrite } = options;
        const write = verifyManagedWrite && (() => verifyManagedWrite("attach"));
        const attach = await (
          method === "session/resume" ? client.resumeSession : client.loadSession
        ).call(client, sessionId, workspace, mcpServers, write);
        attached = await waitForResponse(attach, method, deadline);
        options.observeSession?.({
          source: "acp-session-response",
          kind: method === "session/resume" ? "resume" : "load",
          transport: "private",
          nativeId: sessionId,
          workspace,
        });
      }
      await options.beforeConfigure?.(runner.sessionId);
      await runner.#initializeSession(attached, initialRevision, options, async (id, value) =>
        waitForResponse(
          await client.setConfigOption(runner.sessionId, id, value, () =>
            options.verifyManagedWrite?.("settings"),
          ),
          "session/set_config_option",
          deadline,
        ),
      );
      if (!options.deferAttachmentEvents) void runner.#consume();
      retire = () =>
        options.canRetireForLogin?.(runner) &&
        runner.#idleForWrite() &&
        !runner.#updates.liveCompactions.size &&
        !runner.#historySyncPending
          ? () => runner.close()
          : undefined;
      return runner;
    } catch (error) {
      client.shutdown();
      throw error;
    }
  }
  static async #connectShared(
    workspace: string,
    nativeId: string,
    publish: AntigravityManagedRunner["publish"],
    recoverHistory: AntigravityManagedRunner["recoverHistory"],
    initialRevision: number,
    observeTurn: AntigravityTurnObserver | undefined,
    options: AntigravityAttachOptions,
    shared: NonNullable<AntigravityAttachOptions["shared"]>,
  ) {
    let runner: AntigravityManagedRunner | undefined;
    const target = {
      workspace,
      mcpServers: options.leadTools
        ? [
            {
              type: "http" as const,
              name: options.leadTools.serverName,
              url: options.leadTools.url,
              headers: [],
            },
          ]
        : [],
      beforeDispatch: () => options.verifyManagedWrite?.("attach"),
      onEvent: (event: AcpEvent) => {
        if (!runner || runner.#closed) return;
        try {
          runner.#apply(event, false);
        } catch (error) {
          runner.#fail(error);
        }
      },
    };
    await options.beforeAttach?.();
    const attached = await (
      options.create
        ? shared.owner.create(target)
        : shared.owner.connect({
            ...target,
            nativeId,
            slotId: shared.slotId,
            beforeStart: options.beforeSharedStart,
            onResumeRefused: options.onResumeRefused,
          })
    ).catch((error: unknown) => {
      const code = (error as { code?: unknown })?.code;
      const reason =
        typeof code === "bigint" &&
        antigravityAttachFailure(options.create ? "session/new" : "session/resume", code);
      throw reason ? new AcpUndispatchedError(reason) : error;
    });
    runner = new this(attached, attached.nativeId, workspace, publish, recoverHistory, observeTurn);
    options.observeSession?.({
      source: "acp-session-response",
      kind: options.create ? "new" : "resume",
      transport: "shared",
      nativeId: attached.nativeId,
      workspace,
      slotId: attached.lease.slotId,
    });
    runner.#shared = attached;
    runner.#observedHistory = new AntigravityObservedHistory();
    runner.#cli = true;
    attached.onTurnItems((turnId) => {
      if (!runner?.connected || runner.#turnId !== turnId) return [];
      const items = [...runner.#items.values()].filter((item) => item.turn_id === turnId);
      if (items.length <= 100) return items;
      // Keep the opening input as the turn boundary when the oldest updates roll off.
      const input = items.find((item) => item.kind === "user-message");
      const recent = items.slice(-100);
      return input && !recent.includes(input) ? [input, ...recent.slice(1)] : recent;
    });
    attached.onRestored(async (value, configure) => {
      if (!runner?.connected) throw new AcpUndispatchedError("session-unavailable");
      await runner.#restoreSharedSettings(value, configure);
    });
    attached.onTransportClosed(() => {
      if (!runner || runner.#closed) return;
      if (runner.#idleForWrite() && !runner.#updates.liveCompactions.size)
        runner.#closingRevision = runner.#revision;
      runner.#fail(new Error("control-outcome-unconfirmed"));
    });
    if (options.lease) {
      runner.ownSharedLease(options.lease.release);
      options.lease.transfer();
    }
    try {
      options.stageSharedRepair?.(runner);
      await options.beforeConfigure?.(runner.sessionId);
      await runner.#initializeSession(
        attached.configuration,
        initialRevision,
        options,
        (id, value) =>
          attached.setConfigOption(id, value, () => options.verifyManagedWrite?.("settings")),
      );
      return runner;
    } catch (error) {
      if (!options.stageSharedRepair)
        await runner.closeShared(() => options.verifyManagedWrite?.("settings")).catch(() => {});
      throw error;
    }
  }
  async #initializeSession(
    attached: unknown,
    initialRevision: number,
    options: AntigravityAttachOptions,
    configure: (id: string, value: string) => Promise<unknown>,
  ) {
    this.#readConfig(attached);
    // A new ACP process can report defaults after loading an existing session.
    const settings = options.confirmSettings
      ? this.#attachmentSettings(options.config)
      : (options.config ?? {});
    for (const [id, value] of antigravitySettingsInOrder(settings)) {
      const verify = options.create && id === "mode";
      const restore = options.confirmSettings && !options.create && options.config?.[id];
      if (options.create && options.confirmSettings && id === "thought_level") {
        // A stale creation catalog can contain efforts offered only by the initial model.
        if (this.option("model") !== settings.model)
          throw new AcpUndispatchedError("session-unavailable");
        if (
          !antigravityOptionChoices(this.#confirmedConfig, id).some((option) => option.id === value)
        )
          throw new AcpUndispatchedError(REMOTE_ERROR_CODES.unsupportedEffortDetail);
      }
      if (!restore && this.option(id) === value) continue;
      if (
        verify &&
        !antigravityOptionChoices(this.#configOptions, id).some(({ id }) => id === value)
      )
        throw new Error("create-permission-unconfirmed");
      let changed: unknown;
      try {
        changed = await configure(id, value);
      } catch (error) {
        if (verify) throw new Error("create-permission-unconfirmed", { cause: error });
        throw error;
      }
      this.#readConfig(changed);
      if (verify && this.option("mode") !== value) throw new Error("create-permission-unconfirmed");
    }
    if (options.confirmSettings) {
      this.#verifySettings(settings);
      this.#expectedSettings = settings;
    }
    this.#onIdle = options.onIdle;
    this.#onNativeMode = options.onNativeMode;
    // Attachment replays native history. It establishes the baseline, not a live turn.
    this.#items.clear();
    this.#messageText.clear();
    this.#toolCalls.clear();
    this.#streamText = "";
    this.#updateCount = 0;
    this.#legacyMessageIndex = 0;
    this.#status = "idle";
    this.#settingsRevisionFloor = this.#revision = initialRevision;
    if (!options.deferAttachmentEvents) this.#publishSnapshot();
  }
  publishAttachmentSnapshot() {
    this.#publishSnapshot();
  }
  observeSharedTurn(observer: AntigravityTurnObserver) {
    this.observeTurn = observer;
  }
  /** Start publishing once the standalone provider has verified and registered the attachment. */
  publishDeferredAttachment(): void {
    this.#publishSnapshot();
    void this.#consume();
  }
  observeActivity(record: AntigravityActivityWriter) {
    this.#recordActivity = record;
  }
  get pendingHistory(): Promise<unknown> | undefined {
    return this.#shared?.pendingHistory();
  }
  get sharedLease() {
    return this.#shared?.lease;
  }
  ownSharedLease(release: () => void) {
    if (!this.#shared || this.#releaseSharedLease) throw new Error("session-unavailable");
    const forget = this.#shared.onTransportClosed(release);
    this.#releaseSharedLease = () => {
      forget();
      release();
    };
  }

  async restartShared(verify: () => void) {
    if (!this.#shared || this.#closed) throw new AcpUndispatchedError("session-unavailable");
    this.clearObservedHistory();
    const previousTurn = this.#reportableTurn;
    const partialReply = this.#streamText || null;
    let configuration;
    try {
      configuration = await this.#shared.restart(verify);
    } catch (error) {
      if (!this.#shared.transportOpen) this.#fail(new Error("control-outcome-unconfirmed"));
      throw error;
    }
    if (previousTurn && previousTurn === this.#reportableTurn) {
      this.#reportableTurn = undefined;
      void previousTurn.accepted.then((accepted) => {
        if (accepted)
          this.observeTurn?.ended(
            previousTurn.requestId,
            "cancelled",
            performance.now() - previousTurn.startedAt,
            partialReply,
            Date.now(),
          );
      });
    }
    this.#discardActivity();
    const shared = this.#shared;
    await this.#restoreSharedSettings(configuration, (id, value) =>
      shared.setConfigOption(id, value, verify),
    );
    this.#onIdle?.();
    this.#turnId = null;
    this.#completedTurn = null;
    this.#planProgress = null;
    this.#cancellingAt = null;
    this.#status = "idle";
    this.#approvals.clear();
    this.#reason = null;
    this.invalidateSettingsScope();
  }

  async #restoreSharedSettings(
    configuration: unknown,
    configure: (id: string, value: string) => Promise<unknown>,
  ) {
    const before = this.#confirmedConfig;
    this.#readConfig(configuration);
    const expected = this.#expectedSettings ?? {};
    this.#settingOptions = true;
    try {
      for (const [id, value] of antigravitySettingsInOrder(expected)) {
        if (this.option(id) !== value) this.#readConfig(await configure(id, value));
      }
      this.#verifySettings(expected);
    } catch (error) {
      this.#fail(error);
      throw error;
    } finally {
      this.#settingOptions = false;
    }
    this.#onIdle?.();
    // An idle history replay can restore the same settings on the same runner.
    // Only a changed control state should stale a send observed before the read.
    if (antigravityOptionsChanged(before, this.#confirmedConfig)) this.invalidateSettingsScope();
  }

  assertRepairCapacity() {
    this.#shared?.assertRepairCapacity();
  }

  async closeShared(
    verify?: Parameters<AntigravityAcp["closeSession"]>[1],
    onLateReceipt?: () => void,
  ) {
    if (!this.#shared) return;
    const closed = () => {
      this.#closed = true;
      this.clearObservedHistory();
      this.#releaseSharedLease?.();
    };
    if (!this.#shared.transportOpen) return closed();
    this.#sharedClose ??= this.#shared.close(
      verify,
      onLateReceipt &&
        (() => {
          closed();
          onLateReceipt();
        }),
    );
    try {
      await this.#sharedClose;
      closed();
    } catch (error) {
      this.#sharedClose = undefined;
      throw error;
    }
  }

  get connected(): boolean {
    return (
      !this.#closed &&
      this.client.compatibility !== null &&
      (!this.#shared || this.#shared.transportOpen)
    );
  }

  retirementRefusal(revision: number, revalidate: () => void) {
    if (this.#closingRevision !== revision) return;
    revalidate();
    return this.#shared?.retirementRefusal();
  }

  get policyActiveTurn(): string | null {
    return this.#reportableTurn?.requestId ?? this.#turnId;
  }

  get running(): boolean {
    return (
      this.connected &&
      this.#status === "running" &&
      this.#turnId !== null &&
      this.#turnId !== DISPATCHING_TURN_ID
    );
  }

  recentWorkerReplies(limit: number): JsonRecord[] {
    const replies = [...this.#items.values()].filter((item) => item.kind === "agent-message");
    const last = this.#lastWorkerReply;
    if (last && !replies.some((item) => item.content === last.content)) {
      // A successful native history reload can still omit the just-finished turn.
      const active = replies.findIndex((item) => item.turn_id === this.#turnId);
      replies.splice(active < 0 ? replies.length : active, 0, last);
    }
    return replies.slice(-limit);
  }

  workerHistoryComplete(): boolean {
    return (
      this.#hasCompleteNativeHistory &&
      !this.#historySyncPending &&
      fitsCompleteHistory(this.#items)
    );
  }

  observedHistory(_live: JsonRecord) {
    return runnerObservedHistory(
      this.#observedHistory,
      this.#turnId,
      this.#items.values(),
      this.#observedInput,
    );
  }
  setObservedInput(input: (requestId: string, text: string) => string | undefined) {
    this.#observedInput = input;
  }
  clearObservedHistory() {
    this.#observedHistory?.clear(this.#turnId);
  }

  get configOptions(): readonly JsonRecord[] {
    return this.#configOptions;
  }

  option(id: string): string | undefined {
    const value = this.#confirmedConfig.find((option) => option.id === id)?.currentValue;
    return typeof value === "string" && value ? value : undefined;
  }

  #readConfig(result: unknown): void {
    const config = antigravityConfigOptionsOf(result);
    this.#configOptions = config ?? this.#configOptions;
    // A settings change can reset other choices. A previous catalog cannot confirm any value.
    this.#confirmedConfig = config ?? [];
  }

  #attachmentSettings(config?: Record<string, string>): Record<string, string> {
    const model = config?.model ?? this.option("model");
    const mode = config?.mode ?? this.option("mode");
    if (!model || !mode) throw new AcpUndispatchedError("session-unavailable");
    return { model, mode, ...config };
  }

  #verifySettings(expected: Record<string, string>): void {
    if (Object.entries(expected).every(([id, value]) => this.option(id) === value)) return;
    // Shared close needs the operation's current write authority.
    if (!this.#shared) this.close();
    throw new AcpUndispatchedError("session-unavailable");
  }

  get confirmedSettings(): Readonly<Record<string, string>> {
    return this.#expectedSettings ?? {};
  }

  /** Sets the session's own ACP options while no turn runs; the next turn uses them. */
  async setOptions(
    changes: Record<string, string>,
    expectedRevision: number,
    beforeDispatch?: (id: string, value: string) => void,
    allowDisplayDrift = false,
  ): Promise<void> {
    this.#checkRevision(expectedRevision);
    if (!this.#idleForWrite()) throw new Error("session-busy");
    const expected = { ...this.#expectedSettings, ...changes };
    const floor = this.#settingsRevisionFloor;
    let written = false;
    this.#settingOptions = true;
    try {
      for (const [id, value] of antigravitySettingsInOrder(expected)) {
        if (this.option(id) === value) continue;
        const verify = () => {
          if (
            floor !== this.#settingsRevisionFloor ||
            (!written && !allowDisplayDrift && expectedRevision !== this.#revision)
          )
            throw new AcpUndispatchedError("stale-or-disabled-control");
          beforeDispatch?.(id, value);
          written = true;
          this.#settingWrite = { id, value };
        };
        const result = this.#shared
          ? await this.#shared.setConfigOption(id, value, verify)
          : await new Promise<unknown>((resolve, reject) => {
              void (this.client as AntigravityAcp)
                .setConfigOption(this.sessionId, id, value, verify)
                .then(
                  (request) => this.#pendingResponses.set(acpIdText(request), { resolve, reject }),
                  reject,
                );
            });
        const priorOptions = this.#confirmedConfig;
        this.#readConfig(result);
        this.#verifySettings({ [id]: value });
        if (antigravityOptionsChanged(priorOptions, this.#confirmedConfig, this.#settingWrite))
          throw new AcpUndispatchedError("stale-or-disabled-control");
        this.#settingWrite = undefined;
      }
      this.#verifySettings(expected);
      if (floor !== this.#settingsRevisionFloor)
        throw new AcpUndispatchedError("stale-or-disabled-control");
      if (this.#expectedSettings) this.#expectedSettings = expected;
    } finally {
      this.#settingWrite = undefined;
      this.#settingOptions = false;
      if (written) this.invalidateSettingsScope();
    }
  }

  #idleForWrite(): boolean {
    return (
      this.#status === "idle" &&
      this.#turnId === null &&
      !this.#recoveringHistory &&
      !this.#settingOptions
    );
  }

  invalidateSettingsScope(): void {
    this.#settingsRevisionFloor = ++this.#revision;
    this.#publishSnapshot();
  }

  get settingsRevisionFloor(): number {
    return this.#settingsRevisionFloor;
  }

  acceptsSettingsRevision(revision: number): boolean {
    return this.#settingsRevisionFloor <= revision && revision <= this.#revision;
  }

  snapshot(): JsonRecord {
    const approvals = [...this.#approvals.values()];
    return {
      sessionId: this.sessionId,
      executionMode: "acp-managed",
      status: this.#status,
      revision: this.#revision,
      turnId: this.#turnId,
      completedTurnId: this.#completedTurn,
      planProgress:
        this.#planProgress?.turnId === (this.#turnId ?? this.#completedTurn)
          ? this.#planProgress
          : null,
      activity: this.#updates.liveCompactions.size ? "compacting" : null,
      usage: projectContextUsage(
        { ...this.#updates.usage, reportGeneration: this.#usageGeneration },
        this.#revision,
      ),
      sendEnabled: !this.#closed && this.#idleForWrite() && !this.#updates.liveCompactions.size,
      stopEnabled:
        !this.#closed &&
        this.#turnId !== null &&
        ["running", "waiting-approval"].includes(this.#status),
      cancelling: this.#cancellingAt !== null,
      streamText: this.#streamText,
      approvals: approvals.map(({ id, ...permission }) => ({
        ...permission,
        requestId: acpIdText(id),
        method: "session/request_permission",
        presentation: "tool",
      })),
      reason:
        this.#status === "waiting-approval" &&
        approvals.length > 0 &&
        approvals.every(({ supported }) => !supported)
          ? REMOTE_ERROR_CODES.interactionNotActionable
          : this.#reason,
      historySyncPending: this.#historySyncPending,
    };
  }

  workerObservation() {
    if (!this.connected || !this.#turnId || this.#turnId === DISPATCHING_TURN_ID) return {};
    let incomplete = false;
    const commands = [...this.#toolCalls].flatMap(([id, call]) => {
      if (call.status === "pending" || call.status === "in_progress")
        return [{ id, startedAt: this.#toolStartedAt.get(id) }];
      if (call.status !== "completed" && call.status !== "failed") incomplete = true;
      return [];
    });
    return {
      workerProgress: String(this.#workerProgress),
      commands: !incomplete || commands.length ? commands : undefined,
    };
  }

  async send(
    input: string | AcpPromptBlock[],
    expectedRevision: number,
    beforeDispatch?: () => void,
    reporting?: ReportableSend,
  ): Promise<void> {
    const text =
      typeof input === "string"
        ? input
        : input.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
    const attachmentCount =
      typeof input === "string" ? 0 : input.filter((block) => block.type !== "text").length;
    if ((!text.trim() && !attachmentCount) || Buffer.byteLength(text) > MAX_ACP_PROMPT_BYTES)
      throw new Error("invalid Antigravity prompt");
    this.#checkRevision(expectedRevision);
    if (this.#updates.liveCompactions.size) throw new AcpUndispatchedError();
    if (!this.#idleForWrite()) {
      if (this.#status === "waiting-approval")
        throw new AntigravityDispatchRefusal("approval-blocked");
      throw new Error("session-busy");
    }
    this.#turnId = DISPATCHING_TURN_ID;
    this.#status = "running";
    this.#pendingUsage();
    this.invalidateSettingsScope();
    try {
      const startedAt = performance.now();
      const alreadyObserved = (messageId: string) =>
        this.#items.has(messageId) ||
        [...this.#items.values()].some(
          (item) => item.worker_report_native_message_id === antigravityAcpReportProof(messageId),
        );
      const reportableTurn: ReportableTurn | undefined = reporting && {
        ...reporting,
        startedAt,
        nativeStart: observeAcpWorkerTaskStart(() =>
          this.observeTurn?.started?.(reporting.requestId),
        ),
        ...(reporting.onNativeUserMessage && attachmentCount === 0
          ? { prompt: trackAcpWorkerReportPrompt(text, alreadyObserved) }
          : {}),
      };
      const verify = (id: AcpId) => {
        if (this.#updates.liveCompactions.size) throw new AcpUndispatchedError();
        beforeDispatch?.();
        reportableTurn?.queued?.started(acpIdText(id));
        if (reportableTurn)
          reportableTurn.activity = watchAntigravityTurnActivity(
            reportableTurn.accepted,
            () => this.#reportableTurn === reportableTurn && this.#turnId === acpIdText(id),
            this.observeTurn?.watchActivity?.(reportableTurn.requestId),
          );
        this.#reportableTurn = reportableTurn;
        if (this.#recordActivity && this.#shared)
          this.#promptActivity = new AntigravityPromptActivity(
            reporting?.requestId ?? randomUUID(),
            attachmentCount === 0 ? text : undefined,
            this.#shared.activityHistory,
            this.#recordActivity,
          );
      };
      const id = await (this.#shared
        ? this.#shared.prompt(input, verify)
        : (this.client as AntigravityAcp).prompt(this.sessionId, input, verify));
      this.#updates.awaitingBoundary = false;
      this.#turnId = acpIdText(id);
      this.#completedTurn = null;
      this.#planProgress = null;
      this.#streamText = "";
      this.#messageText.clear();
      this.#toolCalls.clear();
      this.#toolStartedAt.clear();
      this.#workerProgress = 0;
      this.#approvals.clear();
      this.#seenPermissions.clear();
      this.#updateCount = 0;
      this.#legacyMessageIndex = 0;
      const item: JsonRecord = {
        id: `live:${this.#turnId}:user`,
        kind: "user-message",
        turn_id: this.#turnId,
        content: text,
        attachment_count: attachmentCount,
        truncated: false,
        ephemeral: true,
        ...(reporting ? { worker_report_request_id: reporting.requestId } : {}),
      };
      this.#items.set(String(item.id), item);
      this.#reason = null;
      this.invalidateSettingsScope();
    } catch (error) {
      if (error instanceof AcpUndispatchedError) {
        this.#discardActivity();
        this.#turnId = null;
        this.#status = "idle";
        this.invalidateSettingsScope();
        throw error;
      }
      this.#fail(error);
      throw error;
    }
  }

  async stop(
    turnId: string,
    expectedRevision: number,
    beforeDispatch?: (originalControl: true) => void,
  ): Promise<void> {
    this.#checkRevision(expectedRevision);
    if (
      this.#turnId !== turnId ||
      !["running", "waiting-approval"].includes(this.#status) ||
      this.#cancellingAt !== null
    )
      throw new Error("stale Antigravity turn");
    try {
      const verify = () => {
        if (
          this.#turnId !== turnId ||
          this.#cancellingAt !== null ||
          this.#revision !== expectedRevision
        )
          throw new AcpUndispatchedError("session-not-running");
        beforeDispatch?.(true);
        this.#cancellingAt = Date.now();
        this.#promptActivity?.discard();
      };
      await (this.#shared
        ? this.#shared.cancel(verify)
        : (this.client as AntigravityAcp).cancel(this.sessionId, verify));
      if (this.#turnId !== turnId) return;
      this.#approvals.clear();
      this.#status = "running";
      this.invalidateSettingsScope();
    } catch (error) {
      if (!(error instanceof AcpUndispatchedError)) this.#fail(error);
      throw error;
    }
  }

  async approve(
    requestId: string,
    turnId: string,
    optionId: string,
    expectedRevision: number,
    beforeDispatch?: (originalControl: boolean) => void,
  ) {
    this.#checkRevision(expectedRevision);
    if (this.#turnId !== turnId || this.#cancellingAt !== null)
      throw new Error("stale Antigravity turn");
    const permission = this.#approvals.get(requestId);
    if (!permission || !permission.supported || permission.turnId !== turnId)
      throw new Error("Antigravity approval is unavailable");
    if (!permission.availableDecisions.includes(optionId))
      throw new Error("Antigravity approval option is unavailable");
    let settleActivity: ((sent: boolean) => void) | undefined;
    try {
      const verify = () => {
        if (
          this.#turnId !== turnId ||
          this.#cancellingAt !== null ||
          this.#revision !== expectedRevision ||
          this.#approvals.get(requestId) !== permission
        )
          throw new AcpUndispatchedError("approval-not-waiting");
        beforeDispatch?.(permission.rejectOnce === optionId);
      };
      await (this.#shared
        ? this.#shared.respondPermission(permission.id, optionId, verify, (inputBoundary) => {
            settleActivity = this.#promptActivity?.sendDecision(requestId, inputBoundary);
          })
        : (this.client as AntigravityAcp).respondPermission(permission.id, optionId, verify));
      settleActivity?.(true);
      if (this.#turnId !== turnId) return;
      this.#approvals.delete(requestId);
      this.#status = this.#approvals.size ? "waiting-approval" : "running";
      this.invalidateSettingsScope();
    } catch (error) {
      settleActivity?.(false);
      if (!(error instanceof AcpUndispatchedError)) this.#fail(error);
      throw error;
    }
  }

  close(verify?: () => void): void {
    if (this.#closed) return;
    this.#closed = true;
    this.clearObservedHistory();
    this.#discardActivity();
    for (const pending of this.#pendingResponses.values())
      pending.reject(new Error("session-runner-unavailable"));
    this.#pendingResponses.clear();
    this.#updates.usage = {
      ...this.#updates.usage,
      state: this.#updates.usage.available ? "stale" : "unavailable",
      reason: "connection-unavailable",
    };
    if (this.#shared) void this.closeShared(verify).catch(() => undefined);
    else (this.client as AntigravityAcp).shutdown();
  }

  async #consume(): Promise<void> {
    while (!this.#closed) {
      try {
        const event = await (this.client as AntigravityAcp).nextEvent(POLL_MS);
        if (!event) {
          if (this.#cancellingAt !== null && Date.now() - this.#cancellingAt > 15_000)
            throw new Error("Antigravity stop timed out; outcome unknown");
          continue;
        }
        this.#apply(event, false);
      } catch (error) {
        if (!this.#closed) {
          this.#fail(error);
          (this.client as AntigravityAcp).shutdown();
        }
        return;
      }
    }
  }

  #apply(event: AcpEvent, replay: boolean): void {
    let changed = false;
    let outcome: string | undefined;
    const previousStatus = this.#status;
    const previousCompacting = this.#updates.liveCompactions.size > 0;
    let settingsChanged = false;
    if (event.type === "request-unknown") {
      if (event.method === "session/prompt" && this.#turnId !== null && event.reason !== "closed") {
        this.#fail(new Error("control-outcome-unconfirmed"));
        this.#reportableTurn = undefined;
      }
      return;
    }
    if (event.type === "session-update") {
      // Antigravity announces a new session's commands before `session/new` names it.
      if (!this.sessionId && replay) return;
      if (event.sessionId !== this.sessionId) throw new Error("ACP session identity changed");
      const update = event.update;
      const configChanged =
        update.sessionUpdate === "config_option_update" ||
        update.sessionUpdate === "current_mode_update";
      const priorOptions = this.#confirmedConfig;
      const displayOnly =
        ["available_commands_update", "usage_update", "session_info_update"].includes(
          String(update.sessionUpdate),
        ) || antigravityObserveModelEcho(update, this.option("model"), this.#settingWrite);
      const activity =
        !replay && this.#cancellingAt === null ? this.#reportableTurn?.activity : undefined;
      const freshReply = activity?.replyEvidence(
        update,
        this.#items,
        this.#shared?.activityHistory,
      );
      this.#applyUpdate(update, replay);
      if (freshReply) activity?.observe();
      if (!replay && this.#promptActivity && this.#cancellingAt === null)
        this.#promptActivity.observeUpdate(update, event.inputPosition);
      else if (!replay && this.#turnId === null)
        this.#shared?.activityHistory.observeHistoricalUpdate(update);
      settingsChanged = configChanged
        ? antigravityOptionsChanged(priorOptions, this.#confirmedConfig, this.#settingWrite)
        : !displayOnly;
      if (event.update.sessionUpdate === "plan") {
        // Load/replay does not identify the prompt a plan belongs to.
        if (
          replay ||
          !this.#turnId ||
          this.#turnId === DISPATCHING_TURN_ID ||
          this.#cancellingAt !== null
        )
          return;
        const plan = acpPlanUpdate(event.update, this.#turnId, this.#planProgress);
        if (plan) {
          this.#planProgress = plan;
          this.#revision++;
          this.publish?.(
            "state",
            { planProgress: plan, revision: this.#revision },
            this.snapshot(),
          );
        }
        return;
      }
      changed = true;
    } else if (event.type === "permission") {
      if (event.request.sessionId !== this.sessionId)
        throw new Error("ACP permission session mismatch");
      if (!replay) {
        if (this.#cancellingAt === null) {
          this.#permission(event.id, event.request);
          this.#reportableTurn?.activity?.observe();
        }
        changed = this.#cancellingAt === null;
      }
    } else if (event.type === "permission-cancelled") {
      if (event.sessionId !== this.sessionId) throw new Error("ACP cancellation session mismatch");
      const key = acpIdText(event.id);
      changed = this.#approvals.delete(key);
      this.#promptActivity?.cancelDecision(key);
      if (this.#approvals.size === 0 && this.#status === "waiting-approval")
        this.#status = "running";
    } else if (event.type === "response" && this.#pendingResponses.has(acpIdText(event.id))) {
      const pending = this.#pendingResponses.get(acpIdText(event.id))!;
      this.#pendingResponses.delete(acpIdText(event.id));
      if (event.error) pending.reject(new Error(event.error.message));
      else pending.resolve(event.result);
    } else if (event.type === "response" && event.method === "session/prompt") {
      if (this.#turnId !== acpIdText(event.id))
        throw new Error("unexpected Antigravity prompt response");
      // A turn Antigravity could not run ends as failed; the session stays usable.
      const result = isRecord(event.result) ? event.result : {};
      if (
        !event.error &&
        (typeof result.stopReason !== "string" || !PROMPT_STOP_REASONS.has(result.stopReason))
      )
        throw new Error("Antigravity prompt response has no valid stop reason");
      if (!replay && !event.error) this.#reportableTurn?.nativeStart(undefined, result.stopReason);
      if (event.error) {
        this.#reason = antigravityTurnFailure(event.error.message);
        outcome = this.#reason === "antigravity-usage-limited" ? "usage-limit" : "failed";
      } else outcome = result.stopReason === "end_turn" ? "completed" : String(result.stopReason);
      if (!replay) {
        if (!event.error && this.#turnId)
          this.#observedHistory?.settle(this.#turnId, this.#items.values(), this.#observedInput);
        this.#promptActivity?.terminal(
          outcome === "completed" ? "completed" : outcome === "cancelled" ? "stopped" : "failed",
          !event.error &&
            ["end_turn", "max_tokens", "max_turn_requests"].includes(String(result.stopReason)),
        );
        this.#discardActivity();
        this.#reportableTurn?.queued?.ended(acpIdText(event.id));
      }
      this.#completedTurn = this.#turnId;
      this.#turnId = null;
      this.#status = "idle";
      this.#cancellingAt = null;
      this.#approvals.clear();
      this.#historySyncPending = true;
      if (!replay) this.#onIdle?.();
      this.#recoveringHistory = Boolean(
        this.recoverHistory && this.client.compatibility?.loadSession,
      );
      changed = true;
    }
    if (!replay && changed) {
      this.#revision++;
      if (
        settingsChanged ||
        this.#status !== previousStatus ||
        previousCompacting !== this.#updates.liveCompactions.size > 0
      )
        this.#settingsRevisionFloor = this.#revision;
      this.#publishSnapshot();
      const recovery =
        outcome !== undefined && this.#recoveringHistory && this.recoverHistory
          ? this.#recoverNativeHistory(this.recoverHistory)
          : undefined;
      const turn = this.#reportableTurn;
      const observer = this.observeTurn;
      if (turn) {
        // ACP RPC ids repeat across attachments. The accepted send identifies the turn
        // in orchestration, while the live/control projection keeps the native RPC id.
        if (outcome !== undefined) {
          this.#reportableTurn = undefined;
          const durationMs = performance.now() - turn.startedAt;
          const replyText = Array.from(this.#messageText.values()).at(-1) ?? null;
          const terminalOutcome = outcome,
            endedAt = Date.now();
          const terminalId = this.#completedTurn;
          const nativeUserMessage = turn.prompt?.match();
          void turn.accepted.then(async (accepted) => {
            if (!accepted) return;
            if (terminalId)
              turn.onNativeTerminal?.({ rpcId: terminalId, outcome: terminalOutcome, at: endedAt });
            if (nativeUserMessage)
              turn.onNativeUserMessage?.(antigravityAcpReportProof(nativeUserMessage));
            if (replyText !== null && observer)
              this.#lastWorkerReply = {
                kind: "agent-message",
                turn_id: turn.requestId,
                content: replyText,
              };
            // A Lead can dispatch as soon as this report arrives.
            await recovery;
            observer?.ended(turn.requestId, terminalOutcome, durationMs, replyText, endedAt);
          });
        } else if (previousStatus !== "waiting-approval" && this.#status === "waiting-approval") {
          void turn.accepted.then((accepted) => {
            if (accepted) observer?.waiting(turn.requestId);
          });
        }
      }
    }
  }

  #applyUpdate(update: JsonRecord, replay: boolean): void {
    if (!replay && ++this.#updateCount > MAX_UPDATES)
      throw new Error("too many Antigravity ACP updates");
    const turn = this.#reportableTurn;
    if (!replay && turn?.prompt) {
      turn.prompt.observe(update);
      const echo = turn.prompt.match();
      turn.nativeStart(echo);
      if (echo && this.#cancellingAt === null) turn.activity?.observe();
    }
    if (["config_option_update", "current_mode_update"].includes(String(update.sessionUpdate))) {
      if (update.sessionUpdate === "config_option_update") this.#readConfig(update);
      else
        this.#confirmedConfig = antigravityModeUpdate(this.#confirmedConfig, update.currentModeId);
      // Explicit writes must be confirmed by their own response, not a notification.
      if (!replay && !this.#settingOptions)
        antigravityAdoptNativeMode(this.#expectedSettings, this.option("mode"), this.#onNativeMode);
      return;
    }
    if (this.#updates.apply(update, replay, { pendingUsage: () => this.#pendingUsage() })) return;
    if (
      !replay &&
      !this.#updates.liveCompactions.size &&
      ["agent_message_chunk", "user_message_chunk"].includes(String(update.sessionUpdate))
    )
      this.#updates.awaitingBoundary = false;
    if (replay) {
      const replayText = textUpdate(update);
      if (replayText !== null && Buffer.byteLength(replayText) > MAX_CONTENT_BYTES)
        throw new Error("ACP output exceeds 512 KiB");
      if (
        ["tool_call", "tool_call_update"].includes(String(update.sessionUpdate)) &&
        (typeof update.toolCallId !== "string" || !update.toolCallId)
      )
        throw new Error("invalid ACP tool ID");
      return;
    }
    const text = textUpdate(update);
    if (text !== null) {
      if (
        update.messageId !== undefined &&
        (typeof update.messageId !== "string" ||
          !update.messageId ||
          Buffer.byteLength(update.messageId) > 256)
      )
        throw new Error("invalid Antigravity message ID");
      const nativeId =
        typeof update.messageId === "string"
          ? update.messageId
          : `live:${this.#turnId ?? this.#completedTurn ?? "unknown"}:assistant:${this.#legacyMessageIndex}`;
      const previous = this.#messageText.get(nativeId) ?? "";
      if (Buffer.byteLength(previous + text) > MAX_CONTENT_BYTES)
        throw new Error("ACP output exceeds 512 KiB");
      this.#messageText.set(nativeId, previous + text);
      if (Buffer.byteLength(this.#streamText + text) > MAX_CONTENT_BYTES)
        throw new Error("ACP output exceeds 512 KiB");
      this.#streamText += text;
      if (text) this.#workerProgress++;
      const item = {
        id: nativeId,
        kind: "agent-message",
        turn_id: this.#turnId ?? this.#completedTurn,
        content: this.#messageText.get(nativeId),
        attachment_count: 0,
        truncated: false,
        ephemeral: nativeId.startsWith("live:"),
      };
      this.#items.set(nativeId, item);
      if (text)
        this.publish?.(
          "text-delta",
          {
            itemId: nativeId,
            turnId: item.turn_id,
            text,
            offset: previous.length,
            ephemeral: item.ephemeral,
          },
          this.snapshot(),
        );
    }
    if (
      update.sessionUpdate === "agent_thought_chunk" &&
      isRecord(update.content) &&
      update.content.type === "text" &&
      typeof update.content.text === "string" &&
      update.content.text.length > 0
    )
      this.#workerProgress++;
    if (update.sessionUpdate === "user_message_chunk") {
      const content =
        isRecord(update.content) && typeof update.content.text === "string"
          ? update.content.text
          : "";
      const id =
        typeof update.messageId === "string"
          ? update.messageId
          : `live:${this.#turnId ?? this.#completedTurn ?? "unknown"}:user`;
      const previous = this.#items.get(id);
      const item = {
        id,
        kind: "user-message",
        turn_id: this.#turnId ?? this.#completedTurn,
        content: `${typeof previous?.content === "string" ? previous.content : ""}${content}`,
        attachment_count: 0,
        truncated: false,
        ephemeral: id.startsWith("live:"),
        ...(typeof previous?.worker_report_request_id === "string"
          ? { worker_report_request_id: previous.worker_report_request_id }
          : {}),
      };
      this.#items.set(id, item);
      if (typeof update.messageId !== "string") this.#legacyMessageIndex += 1;
    }
    if (["tool_call", "tool_call_update"].includes(String(update.sessionUpdate))) {
      if (typeof update.toolCallId !== "string" || !update.toolCallId)
        throw new Error("invalid ACP tool ID");
      const old = this.#toolCalls.get(update.toolCallId) ?? {};
      const call = { ...old, ...update };
      this.#toolCalls.set(update.toolCallId, call);
      if (call.status !== old.status || update.sessionUpdate === "tool_call")
        this.#workerProgress++;
      if (
        call.status === "in_progress" &&
        call.kind === "execute" &&
        !this.#toolStartedAt.has(update.toolCallId)
      )
        this.#toolStartedAt.set(update.toolCallId, Date.now());
      const rawName = [call.title, call.name, call.kind].find(visible);
      const toolName = rawName ? sanitizeHandoffExport(rawName, "markdown").slice(0, 512) : "tool";
      this.#items.set(update.toolCallId, {
        id: update.toolCallId,
        kind: "tool-summary",
        turn_id: this.#turnId ?? this.#completedTurn,
        content: "",
        tool_name: toolName,
        tool_status: call.status ?? null,
        attachment_count: 0,
        truncated: false,
        ephemeral: true,
      });
      this.#legacyMessageIndex += 1;
    }
  }

  #permission(id: AcpId, request: AcpPermission): void {
    if (!this.#turnId || !["running", "waiting-approval"].includes(this.#status))
      throw new Error("ACP permission outside active turn");
    const key = acpIdText(id);
    if (
      this.#seenPermissions.size >= MAX_UPDATES ||
      this.#seenPermissions.has(key) ||
      this.#approvals.size >= 32
    )
      throw new Error("reused or excessive ACP permission request");
    this.#seenPermissions.add(key);
    // The tool name in ACP permission frames does not establish the originating MCP endpoint.
    if (
      request.options.some(
        (option) =>
          !option.name.trim() ||
          Buffer.byteLength(option.name) > 512 ||
          !option.kind.trim() ||
          Buffer.byteLength(option.kind) > 256,
      )
    )
      throw new Error("invalid Antigravity permission presentation");
    const offered = this.#cli
      ? ["allow_once", "reject_once"].flatMap(
          (kind) => unambiguousAcpPermissionOption(request, kind) ?? [],
        )
      : request.options;
    const projected = projectPermissionToolCall(
      this.#cli ? normalizeCliToolCall(request.toolCall) : request.toolCall,
      this.#cli,
    );
    const toolCall = projected.value ?? { toolCallId: "[unavailable]" };
    const idSupported =
      typeof id === "bigint"
        ? id >= -(1n << 53n) + 1n && id <= (1n << 53n) - 1n
        : safeWebField(key);
    const usable = idSupported
      ? offered.filter(
          ({ kind, optionId }) =>
            safeWebField(optionId) && (projected.supported || kind === "reject_once"),
        )
      : [];
    const supported = usable.length > 0;
    const rejectOnce = unambiguousAcpPermissionOption(request, "reject_once")?.optionId;
    const options = usable.map(({ optionId, name, kind }) => ({
      optionId,
      name: sanitizeHandoffExport(name, "markdown").slice(0, 512),
      kind: sanitizeHandoffExport(kind, "markdown").slice(0, 256),
    }));
    const originalTitle = request.toolCall.title;
    this.#approvals.set(key, {
      sessionId: this.sessionId,
      options,
      toolCall,
      ...(typeof originalTitle === "string" &&
      originalTitle.trim() &&
      !originalTitle.includes("\0") &&
      Buffer.byteLength(originalTitle, "utf8") <= 16 * 1024 &&
      sanitizeHandoffExport(originalTitle, "markdown") === originalTitle
        ? { agentDescription: originalTitle }
        : {}),
      id,
      turnId: this.#turnId,
      supported,
      rejectOnce,
      unsupportedReason: supported
        ? null
        : !projected.supported
          ? "incomplete-operation-details"
          : !idSupported
            ? "unsupported-request-id"
            : "unsupported-option-id",
      availableDecisions: usable.map(({ optionId }) => optionId),
    });
    this.#status = "waiting-approval";
    traceAntigravityApprovalRequested(request);
    this.#promptActivity?.waitingForApproval(key, request.toolCall);
  }

  async #recoverNativeHistory(read: () => Promise<JsonRecord[] | undefined>): Promise<void> {
    try {
      const items = await boundAntigravityHistoryRecovery(read);
      if (items) {
        let bytes = 0;
        for (const item of items) {
          bytes += Buffer.byteLength(JSON.stringify(item), "utf8");
          if (bytes > 1024 * 1024) break;
        }
        if (items.length > 4096 || bytes > 1024 * 1024) {
          this.#historySyncPending = true;
          return;
        }
        this.#items.clear();
        for (const item of items) {
          if (typeof item.id === "string") this.#items.set(item.id, item);
        }
        this.#historySyncPending = false;
        this.#hasCompleteNativeHistory = true;
      }
    } catch (error) {
      this.#fail(error);
      this.close();
    } finally {
      if (this.#closed) return;
      this.#recoveringHistory = false;
      this.invalidateSettingsScope();
    }
  }

  #checkRevision(revision: number): void {
    if (this.#closed || !this.client.compatibility) throw new Error("session-runner-unavailable");
    if (["failed", "outcome-unknown"].includes(this.#status))
      throw new Error("session-recovery-required");
    if (this.#revision !== revision) throw new Error("stale Antigravity revision");
  }

  #pendingUsage(): void {
    this.#updates.usage = {
      ...this.#updates.usage,
      state: this.#updates.usage.available ? "pending" : "unavailable",
      reason: "context-report-pending",
    };
  }

  #fail(error: unknown): void {
    this.#discardActivity();
    for (const pending of this.#pendingResponses.values())
      pending.reject(error instanceof Error ? error : new Error(String(error)));
    this.#pendingResponses.clear();
    this.#status = this.#turnId ? "outcome-unknown" : "failed";
    this.#approvals.clear();
    this.#cancellingAt = null;
    this.#reason = (error instanceof Error ? error.message : String(error)).slice(0, 512);
    this.#updates.usage = {
      ...this.#updates.usage,
      state: this.#updates.usage.available ? "stale" : "unavailable",
      reason: "connection-unavailable",
    };
    this.invalidateSettingsScope();
  }

  #discardActivity(): void {
    this.#promptActivity?.discard();
    this.#promptActivity = undefined;
  }

  #publishSnapshot(): void {
    const completeItems = this.workerHistoryComplete();
    if (this.#hasCompleteNativeHistory && !completeItems) this.#historySyncPending = true;
    const snapshot = this.snapshot();
    const items = [...this.#items.values()];
    this.publish?.(
      "snapshot",
      {
        live: snapshot,
        items: completeItems ? items : items.slice(-100),
        replaceItems: true,
        preserveItemsOutsideCoverage: true,
        completeItems,
      },
      snapshot,
    );
  }
}

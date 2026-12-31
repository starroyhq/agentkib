import { requireReadDeliveryObservation } from "./sessions/read-delivery-observation";
import {
  codexCatalogActivityOwners,
  isSessionSummary,
  projectManagedCatalogActivity,
} from "./sessions/activity-catalog";
import { ActiveTurnHistoryBusy } from "./session-stream-reconciliation";
import { scheduleRejectionReason } from "./schedule-rejection";
import { withSessionLockEvidence } from "./session-lock-evidence";
import {
  prepareCodexWorkspaceResume,
  confirmCodexWorkspaceRoles,
} from "./agents/codex/workspace-role-resume";
import type { OrchestrationService } from "./orchestration-service";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  projectCatalogSourceIssues,
  REMOTE_ERROR_CODES,
  sessionCollection,
  sessionProviderCapabilities,
  type ConversationReadResult,
} from "@agentkib/runtime-protocol";
import { ANTIGRAVITY_ACP_DISABLED } from "./agents/antigravity/acp-enabled";
import {
  antigravityWorkerDispatch,
  AntigravityWorkerAdmission,
} from "./agents/antigravity/admission-trace";
import { AntigravitySessionProvider } from "./agents/antigravity/session-provider";
import { createD4SessionObservationBuffer } from "./d4/session-host-observer";
import { assertAntigravityShallowControl } from "./sessions/antigravity-shallow-support";
import type { ClaudeManagedReadOwner } from "./agents/claude/claude-managed-read";
import { readManagedCatalogRecord, type ManagedRecord } from "./agents/codex/managed-records";
import {
  hasManagedCatalogWorkspace,
  managedRecordSchema,
  managedCatalogProjection,
  readManagedCatalog,
} from "./agents/codex/managed-session-catalog";
import { CodexSessionProvider } from "./agents/codex/session-provider";
import { DevinSessionProvider } from "./agents/devin/session-provider";
import { DshHostQueue } from "./agents/dsh/dsh-host-queue";
import type { ClaudeHostWork } from "./agents/claude/claude-host-state";
import { DshSessionProvider } from "./agents/dsh/session-provider";
import { assignmentReplyScope } from "./assignment-reply-scope";
import { indexedSessionScopeEnabled as indexEnabled } from "./preferences";
import {
  catalogCheckoutFacts,
  catalogWorkspaceRegistrations,
  sameCatalogWorkspaceRegistrations,
} from "./catalog-checkout-work";
import { finishCatalogReadStage, startCatalogReadStage } from "./catalog-read-trace";
import { projectContextUsage, type ContextUsage } from "./context-usage";
import type { ReadStateTarget } from "./conversation-read-state";
import {
  readCatalogCheckoutFacts,
  type CatalogCheckoutRead,
  type CheckoutWorkspace,
} from "./git-checkouts";
import { hasOtherManagedNativeOwner, readManagedRecord } from "./managed-ledger";
import type { LeadToolRegistration } from "./orchestration-endpoint";
import type { WorkerRestartLease } from "./orchestration-worker-restart-recovery";
import { SerialSessionQueue, isSerialQueueControl } from "./sessions/serial-session-queue";
import type { SessionIndex } from "./session-index";
import { managedDeleteWithReceipt } from "./sessions/control-receipts";
import type { SessionProviderRegistry, SessionProviders } from "./session-provider";
import type { QueuedAcpDispatch } from "./acp-prompt-attachments";
import type { SessionReaders } from "./session-readers";
import { projectIncompleteSessionSources } from "./session-source-reasons";
import { nextCatalogActivityVersion } from "./session-catalog-stream";
import { currentTask, trackRuntimeOperation } from "./task-executor";
import { sessionIdentity } from "./session-store";
import { dispatchAcpSend, dispatchAcpDecision } from "./sessions/acp-dispatch-routing";
import { enterWorkerProvider } from "./orchestration/worker-effect";
import {
  admitAcpSend,
  admitManagedControl,
  antigravityManagedControlSchema,
  controlManagedSerialQueue,
  managedControlEffects,
  managedControlSchema,
  type ApplyManagedControl,
  type ManagedControlOptions,
  type ManagedControlRequest,
} from "./sessions/control-admission";
import { createAcpLaneTurnObserver, type LaneObserver } from "./sessions/lane-observer";
import { ProviderPolicy } from "./sessions/provider-policy";
import { ProviderPolicyControl } from "./sessions/provider-policy-control";
import { captureProviderWork, parkProviderWork } from "./sessions/provider-policy-work";
import {
  createSessionProviders,
  getSessionProviderReader,
  unavailableClaudeProvider,
  withProviderCapabilities,
} from "./sessions/providers";
import {
  sessionQuerySchema as managedQuerySchema,
  sessionSettingsStateSchema,
} from "./sessions/routing";
import { scopedCatalogWorkspaces, type CatalogSelection } from "./sessions/scoped-catalog";
import type { BackendStore } from "./store";
export type { LaneObserver } from "./sessions/lane-observer";
const requestSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("catalog") }).strict(),
  z.object({ operation: z.literal("context"), sessionId: z.string().min(1).max(256) }).strict(),
  z
    .object({ operation: z.literal("resume-command"), sessionId: z.string().min(1).max(256) })
    .strict(),
  z.object({ operation: z.literal("usage"), sessionId: z.string().min(1).max(256) }).strict(),
  z.object({ operation: z.literal("goal"), sessionId: z.string().min(1).max(256) }).strict(),
  z.object({ operation: z.literal("resources"), sessionId: z.string().min(1).max(256) }).strict(),
  z
    .object({
      operation: z.literal("session-image"),
      sessionId: z.string().min(1).max(256),
      imageId: z.string().min(1).max(512),
    })
    .strict(),
  z.object({ operation: z.literal("subagents"), sessionId: z.string().min(1).max(256) }).strict(),
  z
    .object({
      operation: z.literal("subagent-events"),
      sessionId: z.string().min(1).max(256),
      subagentId: z.string().regex(/^[a-f0-9]{64}$/),
      cursor: z.string().max(1024).nullable().optional(),
      limit: z.number().int().min(1).max(100).default(50),
    })
    .strict(),
  z
    .object({ operation: z.literal("session-directory"), sessionId: z.string().min(1).max(256) })
    .strict(),
  z
    .object({
      operation: z.literal("live"),
      sessionId: z.string().min(1).max(256),
      experimentalEnabled: z.boolean().optional(),
      terminalDisplay: z.literal(true).optional(),
    })
    .strict(),
  z
    .object({
      operation: z.literal("events"),
      sessionId: z.string().min(1).max(256),
      cursor: z.string().max(1024).nullable().optional(),
      limit: z.number().int().min(1).max(100).default(50),
      /** False for stream snapshots: no cursor is kept for the page (see SessionPaging.read). */
      retainCursor: z.boolean().optional(),
    })
    .strict(),
]);
const sessionProviderOptionsScopeSchema = z
  .object({ workspaceId: z.string().min(1).max(256).optional() })
  .strict();
function normalizeContextUsage(snapshot: { usage?: unknown; reason?: unknown }): ContextUsage {
  return (
    projectContextUsage(snapshot.usage) ?? {
      available: false,
      state: "unavailable",
      reason: typeof snapshot.reason === "string" ? snapshot.reason : "usage-not-reported",
    }
  );
}
export class WebReadRequests {
  readonly #codex: CodexSessionProvider;
  readonly sessionProviders: SessionProviderRegistry;
  readonly providerSettings: ProviderPolicyControl;
  codexSessionProvider(): CodexSessionProvider {
    return this.#codex;
  }
  claudeSessionProvider(): SessionProviders["claude-code"] {
    return this.claudeProvider;
  }
  devinSessionProvider(): DevinSessionProvider {
    return this.#devin;
  }
  async reconcileWorkerRestart(lease: WorkerRestartLease): Promise<boolean> {
    const providers = {
      "claude-managed": this.claudeProvider,
      "codex-managed": this.#codex,
      "devin-print": this.#devin,
      "antigravity-acp-managed": this.#antigravity,
    };
    return (await providers[lease.executionMode].reconcileWorkerRestart?.(lease)) ?? false;
  }
  antigravitySessionProvider() {
    return this.#antigravity;
  }
  #controlSessions = new Map<string, { count: number; observed: boolean }>();
  #laneObserver?: LaneObserver;
  readonly #serialQueue: SerialSessionQueue;
  readonly #dshQueue?: DshHostQueue;
  #closing?: Promise<void>;
  #shuttingDown = false;
  #operations = new Set<Promise<unknown>>();
  readonly runtimeBootId = randomUUID();
  readonly #antigravity: AntigravitySessionProvider;
  readonly antigravityD4SessionObservation = createD4SessionObservationBuffer();
  readonly #antigravityWorkerAdmission = new AntigravityWorkerAdmission();
  readonly #devin: DevinSessionProvider;
  #resultObserver?: (
    target: Omit<ReadStateTarget, "transcript">,
    result: ConversationReadResult,
    options: { turnStartedAt: string },
  ) => void;
  constructor(
    readonly store: BackendStore,
    readonly sessions: SessionReaders,
    readonly dataDir: string,
    readonly indexGeneration: () => bigint,
    readonly environment: NodeJS.ProcessEnv,
    readonly publishConversationEvent?: (
      sessionId: string,
      type: "state" | "text-delta" | "item-upsert" | "snapshot" | "invalidate",
      payload: Record<string, unknown>,
      live?: Record<string, unknown>,
      textItem?: Record<string, unknown>,
    ) => void,
    readonly isSessionObserved?: (sessionId: string) => boolean,
    readonly sessionIndex?: SessionIndex,
    readonly catalogChanged?: (activity?: "activity") => void,
    private readonly claudeProvider = unavailableClaudeProvider(),
    private readonly dshProvider = new DshSessionProvider(),
    personControlled?: (sessionId: string, operation: string, nativeDispatched?: boolean) => void,
    requestCodexSession?: (request: Record<string, unknown>) => Promise<unknown>,
    deferredCodex?: Pick<
      OrchestrationService,
      "checkDeferredCodexSend" | "deferredCodexSendResult"
    > &
      Partial<Pick<OrchestrationService, "userDelegationPaused" | "leadPauseReason">> & {
        serialLeadReports?: () => OrchestrationService["serialLeadReports"] | undefined;
      },
    private readonly readCatalogCheckouts: CatalogCheckoutRead = readCatalogCheckoutFacts,
    private readonly providerPolicy = new ProviderPolicy(dataDir, environment),
    sessionGone?: (sessionId: string) => Promise<void>,
  ) {
    const forgetSession = (id: string) =>
      sessionIndex ? sessionIndex.forget([id]) : store.sessions.forget([id]);
    this.#codex = new CodexSessionProvider({
      store,
      sessions,
      dataDir,
      indexGeneration,
      indexEnabled: () => indexEnabled(dataDir),
      environment,
      sessionIndex,
      controlSessions: this.#controlSessions,
      runtimeBootId: this.runtimeBootId,
      publishConversationEvent,
      isSessionObserved,
      hasRegisteredLead: (id) => deferredCodex?.leadPauseReason?.(id) !== undefined,
      serialLeadReports: deferredCodex?.serialLeadReports,
      catalogChanged,
      hasLaneObserver: () => this.#laneObserver !== undefined,
      observeLane: (notify) => this.#observeLane(notify),
      isShuttingDown: () => this.#shuttingDown,
      isClosing: () => this.#closing !== undefined,
      userDelegationPaused: deferredCodex?.userDelegationPaused,
      assertOpen: () => this.#assertOpen(),
      runOperation: (run) => this.#runOperation(run),
      admitControl: (request, execute) =>
        this.#managedControlAdmission(request, managedControlSchema, execute),
      controlSession: (request, restrictNativePolicy) =>
        this.managedControl(request, restrictNativePolicy),
      querySession: (request) => this.managedQuery(request),
      requestSession: requestCodexSession,
      checkDeferredCodexSend: deferredCodex?.checkDeferredCodexSend,
      deferredCodexSendResult: deferredCodex?.deferredCodexSendResult,
      normalizeContextUsage,
      compactingRejection,
    });
    sessions.setAntigravityRuntimeBootId?.(this.runtimeBootId);
    this.#antigravity = new AntigravitySessionProvider({
      projectAgentPlatform: providerPolicy.projectAgentPlatform,
      forgetSession,
      queueHasWork: (id) => this.#serialQueue.hasWork(id),
      observeWorkerQueuePause: (id) => this.#serialQueue.observeAcpWorkerQueuePause(id),
      store,
      sessions,
      dataDir,
      environment,
      runtimeBootId: this.runtimeBootId,
      publishConversationEvent,
      activityChanged: () => catalogChanged?.("activity"),
      observeD4Session: this.antigravityD4SessionObservation.sink,
      ...{
        observeD4Write: this.antigravityD4SessionObservation.writeSink,
        observeD4Root: this.antigravityD4SessionObservation.rootSink,
      },
      observeTurn: (sessionId) =>
        createAcpLaneTurnObserver(
          sessionId,
          (notify) => this.#observeLane(notify),
          (requestId) => this.#observeAcpTaskStart(sessionId, requestId, requestId),
        ),
      launchRevision: () => providerPolicy.launchRevision("antigravity"),
      admitControl: (request, execute) =>
        this.#managedControlAdmission(request, antigravityManagedControlSchema, execute),
      queue: (request) => this.managedQueueList(request),
      readSession: (request) => this.request(request),
      querySession: (request) => this.managedQuery(request),
      settingsState: (request) => this.sessionProviderSettingsState(request),
      controlSession: (request) => this.managedControl(request),
      personControlled,
      normalizeContextUsage,
      compactingRejection,
    });
    this.#devin = new DevinSessionProvider({
      store,
      sessions,
      dataDir,
      environment,
      runtimeBootId: this.runtimeBootId,
      publishConversationEvent,
      catalogChanged,
      indexGeneration,
      indexEnabled: () => indexEnabled(dataDir),
      recordResult: (target, result, options) => this.#resultObserver?.(target, result, options),
      taskStarted: (sessionId, requestId, turnId, continuation) =>
        this.#observeAcpTaskStart(sessionId, requestId, turnId, continuation),
      turnEnded: (...args) => this.#observeLane((observer) => observer.turnEnded(...args, true)),
      limitEnded: (id) => this.#observeLane((observer) => observer.limitEnded?.(id)),
      laneWaiting: (sessionId, turnId) =>
        this.#observeLane((observer) => observer.waiting(sessionId, turnId, "waiting-approval")),
      isShuttingDown: () => this.#shuttingDown || !providerPolicy.isEnabled("devin"),
      runOperation: (run) => this.#runOperation(run),
      launchRevision: () => providerPolicy.launchRevision("devin"),
      serialQueueTarget: (sessionId) => this.#serialQueueTarget(sessionId),
      queueHasWork: (sessionId) => this.#serialQueue.hasWork(sessionId),
      forgetSession,
      sessionGone,
      userDelegationPaused: deferredCodex?.userDelegationPaused,
      admitControl: (request, execute) =>
        this.#managedControlAdmission(request, managedControlSchema, execute),
      queue: (request) => this.managedQueueList(request),
      readSession: (request) => this.request(request),
      querySession: (request) => this.managedQuery(request),
      readSettingsSessionId: (request) => sessionSettingsStateSchema.parse(request).sessionId,
      settingsState: (request) => this.sessionProviderSettingsState(request),
      controlSession: (request) => this.managedControl(request),
      personControlled,
      normalizeContextUsage,
    });
    const session = (id: string) => store.sessions.get(id);
    this.providerSettings = new ProviderPolicyControl(dataDir, providerPolicy, {
      capture: (database, agent) => {
        const active = new Map<string, string>();
        const provider = agent === this.#devin.agent ? this.#devin : this.#antigravity;
        for (const _ of provider.runningSessionIds((id, turnId) => active.set(id, turnId))) {
        }
        return captureProviderWork(database, agent, session, active);
      },
      park: (database, agent) => parkProviderWork(database, agent, session),
      committed: (agent, enabled) => {
        if (!enabled) this.#serialQueue.withdrawProviderPermits(agent);
        if (!enabled && agent === this.#devin.agent) this.#devin.parkUsageLimits();
        catalogChanged?.();
      },
    });
    this.sessionProviders = createSessionProviders(this, dshProvider, (id) =>
      providerPolicy.isEnabled(id),
    );
    this.#serialQueue = new SerialSessionQueue(
      dataDir,
      this.runtimeBootId,
      (id) => this.#serialQueueTarget(id),
      (id) => this.#serialQueueLive(id),
      (value, beforeDispatch, restrictNativePolicy, item, _, queued) =>
        this.#dispatchSerialQueue(value, beforeDispatch, restrictNativePolicy, item, queued),
      (id) =>
        this.publishConversationEvent?.(id, "invalidate", {
          domains: ["queue", "receipts", "capabilities"],
        }),
      (id) => this.#serialQueueTarget(id, true),
      undefined,
      deferredCodex?.serialLeadReports,
      environment,
    );
    if (dshProvider.bridge)
      this.#dshQueue = new DshHostQueue(this.#serialQueue, dshProvider.bridge);
  }
  close(): void {
    void this.closeAsync().catch(() => undefined);
  }
  /** Resident native overlays also seed subscriptions that have not received any events yet. */
  readFollowerSnapshot(sessionId: string) {
    return this.#codex.readFollowerSnapshot(sessionId);
  }
  closeAsync(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#shuttingDown = true;
    this.#codex.stopTimers();
    this.#devin.beginShutdown();
    this.#dshQueue?.close();
    this.#codex.closeDiscovery();
    return (this.#closing = this.#close());
  }
  async #close(): Promise<void> {
    const readerClosed = this.#codex.closeReader();
    const antigravityClosed = this.#antigravity.close();
    this.#devin.close();
    this.#codex.closeFollowers();
    const initialClose = Promise.allSettled([
      readerClosed,
      antigravityClosed,
      ...this.#codex.closeRunners(),
    ]);
    // Keep the store and ledger alive until cancelled startups and controls have
    // recorded their real dispatch outcomes. Admission is fenced synchronously.
    await Promise.allSettled([...this.#operations]);
    // A startup can finish between returning its runner and its caller registering
    // it. The operation drain covers that microtask boundary before this last sweep.
    const pending = this.#codex.closeRunners();
    const results = [...(await initialClose), ...(await Promise.allSettled(pending))];
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }
  #assertOpen(): void {
    if (this.#shuttingDown) throw new Error("backend-closing");
  }
  #runOperation<T>(run: () => Promise<T>): Promise<T> {
    if (this.#shuttingDown) return Promise.reject(new Error("backend-closing"));
    return trackRuntimeOperation(this.#operations, run);
  }

  /**
   * Tells the orchestration service when a Codex session's turn ends or starts waiting for the
   * person, so a lead hears about its lanes. Never part of running the session.
   */
  observeLanes(observer: LaneObserver | undefined): void {
    this.#laneObserver = observer;
  }

  /**
   * Where the turns AgentKib runs record their results when the agent's history marks no turn's
   * end (Devin): the read state takes unread results and the phone's alerts from them.
   */
  observeResults(
    observer:
      | ((
          target: Omit<ReadStateTarget, "transcript">,
          result: ConversationReadResult,
          options: { turnStartedAt: string },
        ) => void)
      | undefined,
  ): void {
    this.#resultObserver = observer;
  }

  #observeLane<T>(notify: (observer: LaneObserver) => T): T | undefined {
    const observer = this.#laneObserver;
    if (!observer) return;
    try {
      return notify(observer);
    } catch {
      /* A lead's bookkeeping must not disturb its lane. */
    }
  }

  leadEndpoints(source?: (sessionId: string) => Promise<LeadToolRegistration | null>): void {
    this.#codex.leadEndpoints(
      source && (async (sessionId) => (await source(sessionId))?.url ?? null),
    );
    this.#devin.leadEndpoints(source);
    this.#antigravity.leadEndpoints(source);
  }

  devinLeadCapable(sessionId: string): boolean {
    return this.#devin.leadCapable(sessionId);
  }

  antigravityLeadCapable(sessionId: string): boolean {
    return this.#antigravity.leadCapable(sessionId);
  }

  /** Confirms an Antigravity session is controlled over ACP before it may lead. */
  prepareAntigravityLead(sessionId: string): Promise<boolean> {
    return this.#antigravity.prepareLead(sessionId);
  }

  codexLeadCapable(sessionId: string): boolean {
    return this.#codex.codexLeadCapable(sessionId);
  }

  codexLeadReadiness(sessionId: string) {
    return this.#codex.codexLeadReadiness(sessionId);
  }

  adoptCodexLead<T>(sessionId: string, workspaceId: string, remote: boolean, confirm: () => T) {
    return this.#codex.adoptCodexLead(sessionId, workspaceId, remote, confirm);
  }

  codexWorkspaceResumeRefusal(sessionId: string) {
    return this.#codex.workspaceResumeRefusal(sessionId);
  }

  prepareCodexWorkspaceResume(params: Record<string, unknown>) {
    return prepareCodexWorkspaceResume(this.#codex, params);
  }

  confirmCodexWorkspaceRoles(params: Record<string, unknown>, register: () => Promise<unknown>) {
    return confirmCodexWorkspaceRoles(this.#codex, params, register);
  }

  runnerHasLeadTools(sessionId: string): boolean | null {
    return this.#codex.runnerHasLeadTools(sessionId);
  }

  usageLimited(sessionId: string): boolean {
    return this.#codex.usageLimited(sessionId);
  }

  resumeDueUsageLimit(sessionId: string): void {
    this.#codex.resumeDueUsageLimit(sessionId);
    this.#devin.resumeDueUsageLimit(sessionId);
  }

  refreshWorkerUsageLimit(id: string, agent: unknown, scope?: "cold-lead") {
    return this.sessionProviders.get(agent)?.refreshWorkerUsageLimit?.(id, scope);
  }

  managedWorkspace(sessionId: string): string | null {
    return this.#codex.managedWorkspace(sessionId);
  }

  restartManagedRunner(sessionId: string): Promise<void> {
    return this.#codex.restartManagedRunner(sessionId);
  }

  isManagedSession(sessionId: string): boolean {
    return this.#codex.isManagedSession(sessionId);
  }

  endedTurns(sessionId: string) {
    return this.#codex.endedTurns(sessionId);
  }

  codexActiveTurn(target: { home: string; workspace: string; nativeId: string }): string | null {
    return this.#codex.codexActiveTurn(target);
  }

  managedOptions() {
    return this.sessionProviderOptions("codex");
  }

  sessionProviderOptions(agent: unknown, scope: unknown = {}): Promise<Record<string, unknown>> {
    return this.#runOperation(async () => {
      const provider = this.sessionProviders.require(agent);
      const options = await provider.options(sessionProviderOptionsScopeSchema.parse(scope));
      return withProviderCapabilities(provider, options, true);
    });
  }

  sessionProviderWorkspaceResources(agent: unknown, scope: unknown) {
    return this.#runOperation(async () => {
      const provider = this.sessionProviders.require(agent);
      const { workspaceId } = sessionProviderOptionsScopeSchema.required().parse(scope);
      if (!sessionProviderCapabilities(provider.agent)?.create.workspaceResources)
        throw new Error("unsupported-session-provider-operation");
      return provider.workspaceResources?.(workspaceId) ?? {};
    });
  }

  async sessionProviderCreate(agent: unknown, fields: Record<string, unknown>) {
    const provider = this.sessionProviders.require(agent);
    return provider.create({ ...fields, operation: provider.createOperation });
  }

  #sessionAgent(sessionId: string) {
    return this.store.sessions.get(sessionId)?.agent ?? "codex";
  }

  #sessionProviderForSession(sessionId: string) {
    return this.sessionProviders.get(this.#sessionAgent(sessionId));
  }

  async workerSettingsObservation(sessionId: string, agent?: string, source?: "worker") {
    const provider = agent
      ? this.sessionProviders.get(agent)
      : this.#sessionProviderForSession(sessionId);
    return provider?.workerSettingsObservation?.(sessionId, source);
  }

  managedReconcile(value: unknown, restrictNativePolicy = false) {
    return this.#codex.managedReconcile(value, restrictNativePolicy);
  }

  managedLifecycle(value: unknown, fingerprintOverride?: string) {
    return this.#codex.managedLifecycle(value, fingerprintOverride);
  }

  managedResume(value: unknown, restrictNativePolicy = false) {
    return this.#codex.managedResume(value, restrictNativePolicy);
  }

  #serialQueueTarget(sessionId: string, receiptsOnly = false) {
    const summary = this.store.sessions.get(sessionId);
    const dsh = this.dshProvider.bridge?.queueIdentity(sessionId);
    if (
      dsh &&
      (!summary ||
        (!summary.archived && !summary.sidechain && summary.workspace_id === dsh.workspaceId)) &&
      (receiptsOnly || this.providerPolicy.isEnabled("deepseek-harness"))
    )
      return { agent: this.dshProvider.agent, ...dsh } as const;
    if (
      !summary ||
      summary.archived ||
      summary.sidechain ||
      (!receiptsOnly && !this.providerPolicy.isEnabled(summary.agent)) ||
      (summary.agent !== "devin" && summary.agent !== "antigravity")
    )
      return;
    return {
      agent: summary.agent,
      workspaceId: summary.workspace_id,
      nativeId: summary.id,
    } as const;
  }

  async #serialQueueLive(sessionId: string): Promise<Record<string, unknown>> {
    const agent = this.#serialQueueTarget(sessionId)?.agent;
    if (agent === this.dshProvider.agent && this.#dshQueue) return this.#dshQueue.live(sessionId);
    switch (agent) {
      case "devin":
        return this.#devin.live(sessionId);
      case "antigravity":
        return this.#antigravity.live(sessionId);
      default:
        throw new Error("session-unavailable");
    }
  }

  #dispatchSerialQueue(
    value: Record<string, unknown>,
    beforeDispatch: () => void,
    restrictNativePolicy: boolean,
    item: ClaudeHostWork,
    queued?: QueuedAcpDispatch,
  ) {
    return this.#runOperation(() => {
      const target =
        typeof value.sessionId === "string" ? this.#serialQueueTarget(value.sessionId) : null;
      if (!target || value.operation !== "send") throw new Error("invalid-scheduled-operation");
      if (target.agent === "antigravity")
        return this.#antigravity.control(value, beforeDispatch, restrictNativePolicy, queued);
      if (target.agent === this.dshProvider.agent && this.#dshQueue)
        return this.#dshQueue.dispatch(value, beforeDispatch, item);
      return this.#devin.control(value, beforeDispatch, restrictNativePolicy, queued);
    });
  }

  dshQueueRequest(...args: Parameters<DshHostQueue["request"]>) {
    return this.#runOperation(() => {
      if (!this.#dshQueue) throw new Error("session-unavailable");
      return this.#dshQueue.request(...args);
    });
  }

  async dshQueueLive(sessionId: string) {
    if (!this.#dshQueue) throw new Error("session-unavailable");
    const live = await this.#dshQueue.live(sessionId);
    return { ...live, workerRoleContextGeneration: live.connectionGeneration };
  }

  observeDshQueue(sessionId: string) {
    this.#dshQueue?.observe(sessionId);
  }

  #observeAcpTaskStart(
    sessionId: string,
    requestId: string,
    turnId?: string,
    continuation?: boolean,
  ) {
    this.#serialQueue.observeTaskStart(sessionId, requestId, (origin, queueItemId) =>
      this.#observeLane((observer) => {
        if (queueItemId)
          observer.taskStarted?.(sessionId, origin, turnId, undefined, continuation, queueItemId);
        else if (continuation) observer.taskStarted?.(sessionId, origin, turnId, undefined, true);
        else observer.taskStarted?.(sessionId, origin, turnId);
      }),
    );
  }

  serialScheduleList(onSkipped?: () => void) {
    return this.#runOperation(() => this.#serialQueue.scheduleList(onSkipped));
  }

  serialSchedule(request: Record<string, unknown>) {
    return this.#runOperation(() =>
      withSessionLockEvidence(async (read) => {
        const result = await this.#serialQueue.schedule(request).catch((error: unknown) => {
          if (request.operation !== "schedule-prepare" || !read()) throw error;
          return {
            accepted: false,
            controlOutcome: "not-dispatched",
            reason: scheduleRejectionReason(error instanceof Error ? error.message : error),
          };
        });
        const evidence = result.accepted === false ? read() : undefined;
        return evidence ? { ...result, scheduleLock: evidence } : result;
      }),
    );
  }

  invalidateSerialSchedule(deviceId: string, quitting: boolean) {
    return this.#serialQueue.invalidate(deviceId, quitting);
  }

  managedQueueList(value: unknown) {
    return this.#runOperation(async () => {
      if (!isObject(value) || typeof value.sessionId !== "string") return this.#codex.queue(value);
      const target = this.#serialQueueTarget(value.sessionId);
      if (!target) return this.#codex.queue(value);
      if (this.#sessionProviderForSession(value.sessionId)?.supportTier === "shallow")
        throw new Error("shallow-support-operation-disabled");
      const deviceId = typeof value.deviceId === "string" ? value.deviceId : undefined;
      const queue = this.#serialQueue.listForDevice(value.sessionId, 100, deviceId);
      if (target.agent !== "antigravity" || this.#antigravity.acpEnabled) return queue;
      const disabled = { available: false, reason: ANTIGRAVITY_ACP_DISABLED };
      const actions = { update: disabled, delete: disabled };
      return { ...queue, data: queue.data.map((item) => ({ ...item, actions: { ...actions } })) };
    });
  }

  managedUnarchive(value: unknown) {
    return this.#codex.managedUnarchive(value);
  }

  managedDelete(value: unknown) {
    return this.#runOperation(() => {
      if (isObject(value) && typeof value.sessionId === "string") {
        const provider = this.#sessionProviderForSession(value.sessionId);
        if (provider?.supportTier === "shallow")
          throw new Error("shallow-support-operation-disabled");
      }
      return managedDeleteWithReceipt(
        this.dataDir,
        value,
        (id) => this.#sessionProviderForSession(id),
        (id) => !this.store.sessions.get(id),
      );
    });
  }

  managedSettingsState(value: unknown) {
    return this.#runOperation(async () => {
      const provider = this.sessionProviders.require("codex");
      if (!isObject(value)) throw new Error(REMOTE_ERROR_CODES.invalidRequestDetail);
      return withProviderCapabilities(provider, await provider.settingsState(value));
    });
  }

  sessionProviderSettingsState(value: Record<string, unknown>) {
    return this.#runOperation(async () => {
      const provider =
        typeof value.sessionId === "string"
          ? this.sessionProviders.creatable(this.#sessionProviderForSession(value.sessionId)?.agent)
          : undefined;
      if (!provider) throw new Error("unsupported-session-provider-operation");
      return withProviderCapabilities(provider, await provider.settingsState(value));
    });
  }

  serialQueueReceipt(value: unknown) {
    return this.#serialQueue.receipt(value);
  }

  managedQuery(value: unknown) {
    return this.#runOperation(async () => {
      const { queueAttachmentVersion, ...request } = managedQuerySchema.parse(value);
      const provider = this.#sessionProviderForSession(request.sessionId);
      if (!provider) throw new Error("unsupported-session-provider");
      if (request.operation === "capabilities" && provider === this.#codex)
        requireReadDeliveryObservation("capabilities");
      const result = await provider.query(request);
      if (
        request.operation !== "capabilities" ||
        !isObject(result) ||
        result.status === "unsupported" ||
        !this.#serialQueueTarget(request.sessionId) ||
        provider.supportTier === "shallow"
      )
        return result;
      const queue = this.#serialQueue.features(
        request.sessionId,
        result,
        request.experimentalEnabled === true,
        provider !== this.dshProvider,
        queueAttachmentVersion === 1,
      );
      return {
        ...result,
        features: { ...(isObject(result.features) ? result.features : {}), ...queue },
      };
    });
  }

  /** A device lost access: AgentKib no longer continues in its name after a usage limit. */
  invalidateUsageLimitDevice(deviceId: string): void {
    this.#codex.invalidateUsageLimitDevice(deviceId);
    this.#devin.parkUsageLimits(deviceId);
  }

  managedControl(
    value: unknown,
    restrictNativePolicy = false,
    options: ManagedControlOptions = {},
  ) {
    const { delegated = false, beforeWorkerDispatch, beforePersonSend, report } = options;
    return this.#runOperation(() => {
      if (report && (delegated || beforeWorkerDispatch))
        throw new Error("conflicting-report-control-options");
      if (!isObject(value) || typeof value.sessionId !== "string")
        throw new Error(REMOTE_ERROR_CODES.invalidRequestDetail);
      const provider = this.#sessionProviderForSession(value.sessionId);
      if (!provider) throw new Error("unsupported-session-provider");
      assertAntigravityShallowControl(provider.supportTier, value.operation);
      if (provider === this.#antigravity && !this.#antigravity.acpEnabled)
        throw new Error(ANTIGRAVITY_ACP_DISABLED);
      const { operation, sessionId } = value;
      const enter = <T>(invoke: () => T) =>
        enterWorkerProvider(options.beforeProviderEntry, invoke);
      const acp = [this.#devin, this.#antigravity].find((candidate) => candidate === provider);
      const serial = this.#serialQueueTarget(sessionId) && isSerialQueueControl(operation);
      const personAcpSend = acp && (operation === "send" || (operation === "queue-add" && serial));
      if (beforePersonSend && (!personAcpSend || report || delegated || beforeWorkerDispatch))
        throw new Error(REMOTE_ERROR_CODES.runtimeUnavailable);
      const { withQueueStop, observeSettings } = managedControlEffects(
        value,
        sessionId,
        this.#serialQueue,
        (id) =>
          provider === this.#codex
            ? this.#codex.stopUserQueue(id)
            : this.#serialQueue.stopUserQueue(id),
      );
      if (provider === this.dshProvider) return observeSettings(this.dshProvider.control(value));
      if (serial)
        return controlManagedSerialQueue(
          this.#serialQueue,
          value,
          provider.blocksQueueAdd?.bind(provider),
          options,
        );
      const authority = report?.beforeDispatch ?? beforeWorkerDispatch ?? beforePersonSend;
      if (operation === "send" && acp) {
        const purpose = report
          ? "report"
          : delegated || beforeWorkerDispatch
            ? "worker"
            : "personal";
        const schema = acp === this.#devin ? managedControlSchema : antigravityManagedControlSchema;
        return admitAcpSend(
          value,
          sessionId,
          this.#serialQueue,
          !report && !delegated,
          authority,
          provider.blocksQueueAdd?.bind(provider),
          (direct, execute) => this.#managedControlAdmission(direct, schema, execute),
          (direct, guard) =>
            dispatchAcpSend(
              (check) =>
                acp === this.#antigravity
                  ? this.#antigravity.control(
                      direct,
                      check,
                      restrictNativePolicy,
                      undefined,
                      purpose,
                    )
                  : this.#devin.control(direct, check, restrictNativePolicy),
              guard,
              delegated ? beforeWorkerDispatch : undefined,
              acp === this.#antigravity ? antigravityWorkerDispatch : undefined,
              options.beforeProviderEntry,
            ),
        );
      }
      if (provider === this.#antigravity) {
        const guard = dispatchAcpDecision(operation, delegated, authority, beforeWorkerDispatch);
        return observeSettings(
          withQueueStop(() =>
            enter(() => this.#antigravity.control(value, guard, restrictNativePolicy)),
          ),
        );
      }
      if (value.operation === "settings" && "updateSettings" in provider)
        return observeSettings(provider.updateSettings(value));
      if (provider === this.#codex)
        return withQueueStop(() =>
          enter(() =>
            this.#codex.control(value, restrictNativePolicy, report, beforeWorkerDispatch),
          ),
        );
      if (provider === this.#devin && authority)
        return observeSettings(this.#devin.control(value, authority));
      return observeSettings(withQueueStop(() => provider.control(value)));
    });
  }

  #managedControlAdmission<Request extends ManagedControlRequest>(
    value: unknown,
    schema: { parse(value: unknown): Request },
    execute: ApplyManagedControl<Request>,
  ) {
    return admitManagedControl(
      {
        dataDir: this.dataDir,
        controlSessions: this.#controlSessions,
        isSessionObserved: (id) => this.isSessionObserved?.(id),
        runnerForSession: (id) => this.#codex.runnerObservation(id),
        publishPresence: this.#codex.publishControlPresence,
      },
      value,
      schema,
      execute,
    );
  }

  /** A short-lived subscription must be recorded even between retirement timer ticks. */
  observeSession(sessionId: string): void {
    this.#codex.observeSession(sessionId);
  }

  request(value: unknown, checkoutDeadline?: number, selection?: CatalogSelection) {
    return this.#runOperation(() => this.#request(value, checkoutDeadline, selection));
  }

  async annotateCatalogWorktrees<T extends object>(
    rows: readonly T[],
    checkoutDeadline?: number,
    workspaceScope?: ReadonlySet<string>,
  ): Promise<readonly T[]> {
    const generation = this.indexGeneration();
    const enabled = indexEnabled(this.dataDir);
    const registrations = catalogWorkspaceRegistrations(this.store);
    const selected = registrations.filter(({ id }) => !workspaceScope || workspaceScope.has(id));
    const facts = await this.#catalogCheckoutFacts(selected, rows, checkoutDeadline);
    this.#assertCatalogCurrent(generation, enabled, registrations);
    if (!facts) return rows;
    return rows.map((row, index) => {
      const worktree = facts.sessions[index];
      return worktree ? { ...row, worktree } : row;
    });
  }

  #catalogCheckoutFacts(
    registrations: readonly CheckoutWorkspace[],
    rows: readonly unknown[],
    deadlineAt?: number,
  ) {
    const startedAt = startCatalogReadStage();
    const facts = catalogCheckoutFacts(
      this.store,
      this.environment,
      registrations,
      rows,
      this.readCatalogCheckouts,
      deadlineAt,
    );
    return startedAt === undefined
      ? facts
      : facts.finally(() => finishCatalogReadStage("git", startedAt));
  }

  #assertCatalogCurrent(generation: bigint, enabled: boolean, registrations: CheckoutWorkspace[]) {
    this.#assertOpen();
    currentTask()?.checkpoint();
    if (
      this.indexGeneration() !== generation ||
      indexEnabled(this.dataDir) !== enabled ||
      !sameCatalogWorkspaceRegistrations(registrations, catalogWorkspaceRegistrations(this.store))
    )
      throw new Error(REMOTE_ERROR_CODES.catalogStaleDetail);
  }

  indexedCodexHistoryVersion(sessionId: string): Promise<string | null> {
    return this.#codex.indexedCodexHistoryVersion(sessionId);
  }

  indexedCodexEvents(value: unknown) {
    return this.#runOperation(async () => {
      const request = requestSchema.parse(value);
      if (request.operation !== "events") throw new Error(REMOTE_ERROR_CODES.invalidRequestDetail);
      return this.#codex.indexedCodexEvents(request);
    });
  }

  async #request(value: unknown, checkoutDeadline?: number, selection?: CatalogSelection) {
    const request = requestSchema.parse(value);
    if (request.operation === "subagents" || request.operation === "subagent-events") {
      const managed = readManagedCatalogRecord(this.dataDir, this.store, request.sessionId);
      const child = request.operation === "subagent-events" ? request : null;
      if (managed) return this.#codex.managedSubagents(managed, child);
      const source = await this.sessions.resolve(request.sessionId);
      const observation = this.#codex.subagentObservation(
        request.sessionId,
        source.native.native_ref,
      );
      return this.sessions.subagentsForSession(
        request.sessionId,
        child?.subagentId,
        child?.cursor ?? null,
        child?.limit ?? 50,
        observation.running,
        observation.turnId,
        observation,
      );
    }
    if (request.operation === "live") {
      const provider = this.#sessionProviderForSession(request.sessionId);
      if (!provider) throw new Error("unsupported-session-provider");
      return provider.live(request.sessionId, request.experimentalEnabled === true);
    }
    if (request.operation === "context") return this.#codex.context(request.sessionId);
    if (request.operation === "resume-command")
      return this.sessionProviders.resumeCommand(
        this.#sessionAgent(request.sessionId),
        request.sessionId,
      );
    if (request.operation === "usage") {
      const provider = this.#sessionProviderForSession(request.sessionId);
      if (!provider) throw new Error("unsupported-session-provider");
      return provider.contextUsage(request.sessionId);
    }
    if (request.operation === "goal") return this.#codex.goal(request.sessionId);
    if (request.operation === "resources") return this.#resources(request.sessionId);
    if (request.operation === "session-directory") return this.#sessionDirectory(request.sessionId);
    if (request.operation === "session-image") {
      const managed = readManagedCatalogRecord(this.dataDir, this.store, request.sessionId);
      if (managed) return this.#codex.managedImage(managed, request);
      const generation = this.indexGeneration();
      const summary = this.store.sessions.get(request.sessionId);
      if (!indexEnabled(this.dataDir) || !summary)
        throw new Error(REMOTE_ERROR_CODES.sessionImageUnavailable);
      const result = await this.sessions.image(request.sessionId, request.imageId);
      const latest = this.store.sessions.get(request.sessionId);
      if (
        !indexEnabled(this.dataDir) ||
        generation !== this.indexGeneration() ||
        !latest ||
        latest.workspace_id !== summary.workspace_id ||
        latest.agent !== summary.agent
      )
        throw new Error(REMOTE_ERROR_CODES.sessionImageUnavailable);
      return result;
    }
    if (request.operation === "events") {
      const managed = readManagedCatalogRecord(this.dataDir, this.store, request.sessionId);
      if (managed) return this.#codex.managedEvents(managed, request);
    }
    const generation = this.indexGeneration();
    const enabled = indexEnabled(this.dataDir);
    if (request.operation === "catalog") {
      const visibleWorkspace = (id: string) => !selection || selection.workspaces.has(id);
      const visibleAgent = (agent: unknown) =>
        !selection?.agents || (typeof agent === "string" && selection.agents.has(agent));
      const includeCodex =
        visibleAgent(this.#codex.agent) && (!selection || selection.workspaces.size > 0);
      const ledgerStartedAt = startCatalogReadStage();
      const catalog = includeCodex
        ? readManagedCatalog(this.dataDir)
        : { records: [], complete: true };
      const workspaceChecks = new Map<
        string,
        { id: string; workspace: string; matches: boolean }
      >();
      const managed = catalog.records.filter(
        (record) =>
          visibleWorkspace(record.workspace_id) &&
          hasManagedCatalogWorkspace(this.store, record, workspaceChecks),
      );
      finishCatalogReadStage("ledger", ledgerStartedAt);
      const allWorkspaces = selection
        ? scopedCatalogWorkspaces(this.store, selection.workspaces)
        : (this.store.listWorkspaces() as { id: string; name: string; path: string }[]);
      const sourceCoverage = (registered?: ReadonlySet<string>) => {
        const workspaceIds = allWorkspaces
          .filter(({ id }) => !registered || registered.has(id))
          .map(({ id }) => id);
        const sources =
          this.sessionIndex
            ?.catalogSources(workspaceIds)
            .filter(({ agent }) => visibleAgent(agent)) ?? [];
        const sourceStates =
          this.sessionIndex
            ?.catalogSourceStates(workspaceIds)
            .filter(({ agent }) => visibleAgent(agent)) ?? [];
        return {
          indexEnabled: enabled,
          managedComplete: catalog.complete,
          sources,
          ...(sourceStates.length ? { sourceStates } : {}),
        };
      };
      if (!enabled && managed.length === 0)
        return {
          workspaces: [],
          sessions: [],
          indexEnabled: false,
          complete: catalog.complete,
          ...(catalog.complete ? { incompleteSources: [] } : {}),
          taskSummarySourceCoverage: sourceCoverage(),
        };
      const sessionRows: unknown[] = [];
      const indexStartedAt = startCatalogReadStage();
      if (enabled)
        for (const workspace of allWorkspaces) {
          const rows =
            this.sessionIndex && includeCodex
              ? await this.sessionIndex.read(workspace.id)
              : this.store.sessions.list(workspace.id);
          for (const row of rows) if (visibleAgent(row.agent)) sessionRows.push(row);
        }
      finishCatalogReadStage("index-rows", indexStartedAt);
      const registrations = catalogWorkspaceRegistrations(this.store);
      const selected = registrations.filter(({ id }) => visibleWorkspace(id));
      const registered = new Set(selected.map(({ id }) => id));
      const managedWorkspaceIds = new Set(managed.map((record) => record.workspace_id));
      const workspaces = allWorkspaces.filter(
        (workspace) => enabled || managedWorkspaceIds.has(workspace.id),
      );
      const aliasesStartedAt = startCatalogReadStage();
      const hiddenAliases = new Set<string>();
      const { aliases: aliasesByOwner, nativeByOwner } = await managedCatalogProjection(
        this.store,
        this.sessions,
        catalog,
        selection && { workspaces: selection.workspaces, hiddenAliases },
      );
      const aliases = new Set([
        ...hiddenAliases,
        ...[...aliasesByOwner.values()].flatMap((owned) => [...owned]),
      ]);
      finishCatalogReadStage("aliases", aliasesStartedAt);
      const projectRowsStartedAt = startCatalogReadStage();
      const sessions = sessionRows.filter(
        (session): session is { id: string; workspace_id: string } => {
          if (!isSessionSummary(session)) return false;
          return registered.has(session.workspace_id) && !aliases.has(session.id);
        },
      );
      sessions.push(...this.#codex.catalogRows(managed, aliasesByOwner, nativeByOwner));
      const runtime = includeCodex
        ? this.#codex.catalogRuntime(sessions, enabled && !selection)
        : null;
      const taskSummarySourceCoverage = sourceCoverage(registered);
      const incompleteSources = enabled
        ? projectIncompleteSessionSources(taskSummarySourceCoverage.sources)
        : [];
      const sourceIssues = projectCatalogSourceIssues(
        taskSummarySourceCoverage.sources,
        registered,
      );
      finishCatalogReadStage("projection", projectRowsStartedAt);
      if (this.indexGeneration() !== generation || indexEnabled(this.dataDir) !== enabled)
        throw new Error(REMOTE_ERROR_CODES.catalogStaleDetail);
      const turnsStartedAt = includeCodex ? startCatalogReadStage() : undefined;
      const turnsPending = includeCodex
        ? this.#codex.externalTurnsBySession(managed, aliasesByOwner, enabled)
        : undefined;
      if (turnsPending && turnsStartedAt !== undefined) {
        const finish = () => finishCatalogReadStage("external-turns", turnsStartedAt);
        void turnsPending.then(finish, finish);
      }
      const [externalTurns, checkouts] = await Promise.all([
        turnsPending ?? new Map(),
        this.#catalogCheckoutFacts(selected, sessions, checkoutDeadline),
      ]);
      const projectResponseStartedAt = startCatalogReadStage();
      this.#assertCatalogCurrent(generation, enabled, registrations);
      // The registered paths must also still match the rows whose index reads ran above.
      const paths = new Map(registrations.map(({ id, path }) => [id, path]));
      if (
        workspaces.some(({ id, path }) => registered.has(id) && paths.get(id) !== path) ||
        [...workspaceChecks.values()].some(
          ({ id, workspace, matches }) =>
            hasManagedCatalogWorkspace(this.store, { workspace_id: id, workspace }) !== matches,
        )
      )
        throw new Error(REMOTE_ERROR_CODES.catalogStaleDetail);
      const catalogProviders = {
        codex: this.#codex,
        devin: this.#devin,
        antigravity: this.#antigravity,
        codexRuntime: runtime,
        codexExternalTurns: externalTurns,
      };
      const response = {
        codexRuntimeReason:
          runtime?.reason === REMOTE_ERROR_CODES.codexCliVersionTooOld ? runtime.reason : null,
        complete: catalog.complete && incompleteSources.length === 0,
        ...(catalog.complete ? { incompleteSources } : {}),
        ...(sourceIssues.length ? { sourceIssues } : {}),
        taskSummarySourceCoverage,
        workspaces: workspaces
          .filter((workspace) => registered.has(workspace.id))
          .map(({ id, name, path }) => {
            const checkout = checkouts?.workspaces.get(id);
            return { id, name, path, ...(checkout && { checkout }) };
          }),
        sessions: projectManagedCatalogActivity(
          this.dataDir,
          this.store,
          sessions,
          codexCatalogActivityOwners(catalog.records, nativeByOwner),
        ).map((row, index) => {
          const worktree = checkouts?.sessions[index];
          const session = worktree ? { ...row, worktree } : row;
          if (
            !isSessionSummary(session) ||
            !("agent" in session) ||
            typeof session.agent !== "string"
          )
            return session;
          const reader = getSessionProviderReader(session.agent);
          return reader?.catalog
            ? {
                ...reader.catalog(session, catalogProviders),
                activityVersion: nextCatalogActivityVersion(),
              }
            : session;
        }),
        indexEnabled: enabled || managed.length > 0,
      };
      finishCatalogReadStage("projection", projectResponseStartedAt);
      return response;
    }

    if (!enabled) throw new Error("index-disabled");
    const summary = this.store.sessions.get(request.sessionId);
    let managedRecord: ManagedRecord | undefined;
    let result;
    if (summary) {
      result = await this.sessions
        .events({
          sessionId: request.sessionId,
          cursor: request.cursor ?? null,
          limit: request.limit,
          retainCursor: request.retainCursor !== false,
        })
        .catch((error: unknown) => {
          if (error instanceof ActiveTurnHistoryBusy) return error;
          throw error;
        });
    } else {
      managedRecord =
        readManagedCatalogRecord(this.dataDir, this.store, request.sessionId) ?? undefined;
      if (!managedRecord?.native_id) throw new Error("session-unavailable");
      const workspace = this.store.workspacePath(managedRecord.workspace_id);
      result = await this.sessions.eventsForNative(
        "codex",
        managedRecord.native_id,
        workspace,
        request.cursor ?? null,
        request.limit,
        undefined,
        request.retainCursor !== false,
      );
    }
    if (
      this.indexGeneration() !== generation ||
      !indexEnabled(this.dataDir) ||
      (!summary &&
        (!managedRecord || !this.#sameManagedHistorySource(request.sessionId, managedRecord))) ||
      (summary && !this.store.sessions.get(request.sessionId))
    )
      throw new Error("session-unavailable");
    if (result instanceof ActiveTurnHistoryBusy) throw result;
    return result;
  }

  #sameManagedHistorySource(sessionId: string, initial: ManagedRecord) {
    const current = readManagedCatalogRecord(this.dataDir, this.store, sessionId);
    return (
      current?.native_id === initial.native_id && current?.workspace_id === initial.workspace_id
    );
  }

  async projectAgentWorkerSendLive(sessionId: string): Promise<Record<string, unknown>> {
    const provider = this.#sessionProviderForSession(sessionId);
    if (provider !== this.#antigravity) {
      const live = (await this.request({
        operation: "live",
        sessionId,
        experimentalEnabled: true,
      })) as Record<string, unknown>;
      return provider === this.#devin
        ? { ...live, ...this.#serialQueue.acpWorkerAdmission(sessionId) }
        : live;
    }
    return this.#antigravityWorkerAdmission.read(async () => ({
      ...(await this.#runOperation(() => this.#antigravity.live(sessionId))),
      ...this.#serialQueue.acpWorkerAdmission(sessionId),
    }));
  }

  antigravityWorkerRefusal(sessionId: string, live?: Record<string, unknown> | null) {
    return this.#antigravityWorkerAdmission.refusal(
      live,
      () => this.#antigravity.workerRefusal(sessionId),
      async (snapshot) => {
        if (snapshot.sessionId !== sessionId || snapshot.runtimeBootId !== this.runtimeBootId)
          return REMOTE_ERROR_CODES.workerStaleOrDisabledControl;
        const summary = this.store.sessions.get(sessionId);
        if (
          this.#sessionProviderForSession(sessionId) !== this.#antigravity ||
          snapshot.workspaceId !== summary?.workspace_id
        )
          return REMOTE_ERROR_CODES.nativeSessionWorkspaceMismatch;
        return this.#antigravity.workerRefusal(sessionId, snapshot);
      },
    );
  }

  antigravityWorkerEvents(sessionId: string, limit: number) {
    return this.#antigravity.workerEvents(sessionId, limit);
  }

  devinEndedTurns(sessionId: string) {
    return this.#devin.endedTurns(sessionId);
  }

  devinCreate(value: Record<string, unknown>) {
    return this.sessionProviders.require("devin").create(value);
  }

  devinOptions() {
    return this.sessionProviderOptions("devin");
  }

  scopedSessionRead(
    value: Record<string, unknown>,
    claude: Pick<ClaudeManagedReadOwner, "catalog" | "catalogScopes">,
  ) {
    if (value.operation === "assignment-reply-scope") {
      this.#assertOpen();
      return assignmentReplyScope(
        value,
        this.store,
        this.sessions,
        this.dataDir,
        claude,
        indexEnabled(this.dataDir),
      );
    }
    if (value.operation === "desktop-events")
      return this.indexedCodexEvents({ ...value, operation: "events" });
    this.#assertOpen();
    const { sessionId } = z
      .strictObject({
        operation: z.literal("catalog-scope"),
        sessionId: z.string().min(1).max(256),
      })
      .parse(value);
    return this.catalogScope(sessionId, claude);
  }

  catalogScope(
    sessionId: string,
    claude: Pick<ClaudeManagedReadOwner, "catalogScopes">,
    captureNative = false,
    includeRefusal = false,
  ) {
    const denied = (refusal: "alias" | "binding-conflict") => ({
      handled: true,
      session: null,
      ...(includeRefusal && { refusal }),
    });
    const indexed = this.store.sessions.get(sessionId);
    const managed = claude.catalogScopes(sessionId, indexed?.agent === this.claudeProvider.agent);
    const projected = managed.find((session) => session.id === sessionId);
    if (projected) {
      const scope = catalogScopeRow(projected);
      return {
        handled: true,
        session:
          scope &&
          this.store.sessions.sql.one("SELECT 1 FROM workspaces WHERE id=?", scope.workspace_id)
            ? scope
            : null,
      };
    }
    // An alias suppressed by a managed row is not a second independently scoped session.
    if (managed.length) return denied("alias");
    const indexedCodex = indexed?.agent === this.#codex.agent;
    const row =
      !indexed || indexedCodex ? readManagedRecord(this.dataDir, sessionId, "catalog") : null;
    const record = row && managedRecordSchema.parse(row);
    if (record) {
      const { native_id: nativeId, workspace_id: workspaceId } = record;
      const agent = this.#codex.agent;
      const visible = !record.released || !record.adopted;
      // History and live select the exact managed row even after release. An
      // indexed representation must agree on its source identity and workspace.
      if (indexed) {
        const salt = this.store.sessions.sql.one(
          "SELECT value FROM schema_meta WHERE key='conversation_salt'",
        )?.value;
        // Collection membership can change while the native cwd stays the same.
        const differentWorkspace =
          indexed.workspace_id !== workspaceId &&
          !(visible && sessionCollection(indexed.workspace_id));
        if (differentWorkspace) return denied("binding-conflict");
        if (!nativeId || typeof salt !== "string") return { handled: true, session: null };
        if (sessionIdentity(salt, agent, nativeId) !== sessionId) return denied("binding-conflict");
      }
      if (visible) {
        const registered = this.store.sessions.sql.one(
          "SELECT 1 FROM workspaces WHERE id=?",
          workspaceId,
        );
        const available = registered && hasManagedCatalogWorkspace(this.store, record);
        if (available && nativeId && hasOtherManagedNativeOwner(this.dataDir, sessionId, nativeId))
          return denied("binding-conflict");
        return {
          handled: true,
          session: available
            ? { id: sessionId, workspace_id: workspaceId, agent, workspaceRegistered: true }
            : null,
        };
      }
    }
    if (indexed) {
      if (indexedCodex)
        return this.#codex
          .indexedCodexCatalogScope(sessionId, includeRefusal)
          .then(async ({ session, refusal }) => {
            if (refusal) return denied(refusal);
            const row = catalogScopeRow(session);
            if (!row || !captureNative) return { handled: true, session: row };
            const source = await this.sessions.resolve(sessionId).catch(() => undefined);
            return {
              handled: true,
              session: { ...row, ...(source && { nativeId: source.native.native_ref }) },
            };
          });
      const registered = this.store.sessions.sql.one(
        "SELECT 1 FROM workspaces WHERE id=?",
        indexed.workspace_id,
      );
      return {
        handled: true,
        session: indexEnabled(this.dataDir) && registered ? catalogScopeRow(indexed) : null,
      };
    }
    return { handled: true, session: null };
  }

  /**
   * The directory a session's relative file references were written against. Callers resolve
   * those references inside their own file grant. Null means the registered root.
   */
  #sessionDirectory(sessionId: string): { cwd: string | null } {
    return (
      this.#codex.managedSessionDirectory(sessionId) ?? {
        cwd: this.store.sessions.directories([sessionId]).get(sessionId)?.cwd ?? null,
      }
    );
  }

  #resources(sessionId: string) {
    const indexed = this.store.sessions.get(sessionId);
    if (indexed?.agent === "devin") return this.#devin.resources(sessionId, indexed.workspace_id);
    return this.#codex.resources(sessionId);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compactingRejection(
  request: { requestId: string; sessionId?: string },
  runtimeBootId: string,
) {
  return {
    accepted: false,
    completed: false,
    controlOutcome: "not-dispatched",
    reason: REMOTE_ERROR_CODES.sessionCompacting,
    sessionId: request.sessionId,
    requestId: request.requestId,
    runtimeBootId,
  };
}

function catalogScopeRow(value: unknown) {
  if (!isSessionSummary(value) || !("agent" in value) || typeof value.agent !== "string")
    return null;
  return {
    id: value.id,
    workspace_id: value.workspace_id,
    agent: value.agent,
    workspaceRegistered: true,
  };
}

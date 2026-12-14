import type { ProviderRolePurpose } from "../project-agent-role-adapters";
import { withPersonStop } from "../../sessions/person-stop";
import { REMOTE_ERROR_CODES, type ConversationReadResult } from "@agentkib/runtime-protocol";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  acpAttachmentFeature,
  prepareAcpPrompt,
  type QueuedAcpDispatch,
} from "../../acp-prompt-attachments";
import type { ContextUsage } from "../../context-usage";
import type { ReadStateTarget } from "../../conversation-read-state";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
  managedSessionHasUnknownCommands,
  replayManagedCommand,
  saveManagedUsageLimit,
} from "../../managed-ledger";
import type { LeadToolRegistration } from "../../orchestration-endpoint";
import type { WorkerRestartRequest, WorkerRestartResult } from "../../orchestration-service";
import type { WorkerRestartLease } from "../../orchestration-worker-restart-recovery";
import { canonicalize, lexicalPathIdentity } from "../../paths";
import { conversationReadKey, ReadStateLedger } from "../../read-state-ledger";
import type { SerialQueueTarget } from "../../sessions/serial-session-queue";
import {
  sessionResultProjectors,
  type SessionProviderRequest,
  type SessionProviderResponse,
  type SessionProviders,
  type SessionQuery,
  type TypedSessionProvider,
} from "../../session-provider";
import type { SessionReaders } from "../../session-readers";
import {
  stableJson,
  type ApplyManagedControl,
  type managedControlSchema,
} from "../../sessions/control-admission";
import { legacySessionFields } from "../../sessions/routing";
import { validateDevinControl } from "../../sessions/validate/devin";
import type { BackendStore } from "../../store";
import {
  AUTO_CONTINUE_TEXT,
  armUsageLimit,
  holdUsageLimit,
  usageLimitArmable,
  usageLimitAutoContinue,
  UsageLimitResumeSpacing,
  usageLimitTimerDelay,
  usageLimitView,
  type UsageLimit,
  type UsageLimitHit,
} from "../../usage-limit";
import { DevinRoleReadiness } from "./devin-role-readiness";
import { devinWorkspaceResources } from "./devin-workspace-resources";
import { devinExecutable } from "./devin-executable";
import { DevinManagementControls } from "./devin-management-controls";
import { devinModelOptions, type DevinModelControls } from "./devin-model-options";
import { devinCreateSchema } from "./devin-session-create";
import { devinSessionHome } from "./devin-sessions";
import {
  devinLimitReset,
  DevinUsageReads,
  observeDevinWorkerUsage,
  readDevinUsage,
  restoreDevinUsageLimit,
} from "./devin-usage";
import { DEVIN_DEFAULT_PERMISSION_MODE, DevinSessionSettings } from "./devin-session-settings";
import { devinWorkerRestartEvidence, reconcileDevinWorkerRestart } from "./devin-worker-restart";
import {
  DEVIN_EXECUTION_MODE,
  DEVIN_MAX_PROMPT_BYTES,
  DEVIN_MODEL_EFFORTS,
  DEVIN_PERMISSION_MODES,
  DevinManagedRunner,
  devinChildEnvironment,
  devinItemInTurn,
  devinModelCatalog,
  devinModelVariant,
  devinWorkerPromptObserver,
  emptyDevinModelCatalog,
  resolveDevinModel,
  type DevinModelCatalog,
  type DevinRunnerHost,
  type DevinTurnEnd,
  type DevinTurnSettings,
} from "./devin-managed-runner";

type DevinModelSelection = Pick<
  Extract<SessionProviderRequest, { operation: "settings" }>,
  "model" | "effort" | "serviceTier"
>;

function devinSelectedVariant(
  catalog: DevinModelCatalog,
  selectedModel?: string | null,
  nativeModel?: string | null,
) {
  const native = nativeModel ? devinModelVariant(catalog, nativeModel) : undefined;
  if (!selectedModel) return native;
  // A family previously saved by AgentKib still goes to the CLI as a family. Its last actual
  // variant can identify the existing effort, as long as that variant belongs to this family.
  return (
    devinModelVariant(catalog, selectedModel) ??
    (native?.familyId === selectedModel ? native : undefined)
  );
}

function devinSettingsChoice(
  choice: DevinModelSelection,
  catalog: DevinModelCatalog,
  current?: DevinTurnSettings,
  nativeModel?: string | null,
  controls?: DevinModelControls,
): DevinTurnSettings {
  const { model, effort, serviceTier } = choice;
  const target = model ?? current?.model ?? nativeModel ?? controls?.model;
  if (!target) throw new Error("unsupported-model");
  const previousVariant = devinSelectedVariant(catalog, current?.model, nativeModel);
  const proposed = devinModelVariant(catalog, target);
  const familyId = proposed?.familyId ?? (target === controls?.model ? controls.familyId : target);
  const sameFamily = model === undefined || previousVariant?.familyId === familyId;
  const previous = proposed ?? (sameFamily ? previousVariant : undefined);
  const saved = sameFamily ? current : undefined;
  const activeFamily = controls && (catalog.familyOf.get(controls.model) ?? controls.familyId);
  if (activeFamily === familyId && controls?.efforts !== undefined) {
    const nextEffort =
      effort !== undefined
        ? effort
        : saved?.effort !== undefined
          ? saved.effort
          : saved?.model
            ? previous?.effort
            : undefined;
    const nextTier =
      serviceTier !== undefined
        ? serviceTier
        : saved?.serviceTier !== undefined
          ? saved.serviceTier
          : saved?.model
            ? previous?.serviceTierId
            : undefined;
    const allowedEffort = controls.efforts.find((value) => value === nextEffort);
    const allowedTier = controls.serviceTierIds?.find((value) => value === nextTier);
    if (nextEffort && !allowedEffort) throw new Error("unsupported-effort");
    if (nextTier && !allowedTier) throw new Error("unsupported-service-tier");
    return {
      model: model ?? familyId,
      ...(nextEffort === null ? { effort: null } : allowedEffort ? { effort: allowedEffort } : {}),
      ...(nextTier === null && controls.serviceTierIds !== undefined
        ? { serviceTier: null }
        : allowedTier
          ? { serviceTier: allowedTier }
          : {}),
    };
  }
  const selectedEffort =
    effort === undefined ? (saved?.effort ?? previous?.effort) : (effort ?? undefined);
  const selectedTier =
    serviceTier !== undefined
      ? serviceTier
      : saved?.serviceTier !== undefined
        ? saved.serviceTier
        : previous?.serviceTierId;
  const variants = catalog.variantsByFamily.get(familyId);
  if (!variants?.length) throw new Error("unsupported-model");
  if (selectedEffort && !variants.some((variant) => variant.effort === selectedEffort))
    throw new Error("unsupported-effort");
  // Turning off Fast is an explicit choice of a standard variant even without a known effort.
  if (serviceTier === null && !selectedEffort) {
    const standard = variants.filter((variant) => !variant.serviceTierId);
    if (standard.length !== 1) throw new Error("unsupported-service-tier");
  }
  const resolved = resolveDevinModel(catalog, {
    modelId: familyId,
    effort: selectedEffort,
    serviceTierId: selectedTier,
  });
  if (!resolved)
    throw new Error(serviceTier !== undefined ? "unsupported-service-tier" : "unsupported-effort");
  const effortChoice = DEVIN_MODEL_EFFORTS.find((value) => value === selectedEffort);
  const tierChoice =
    selectedTier === null ? null : devinModelVariant(catalog, resolved)?.serviceTierId;
  return {
    model: model ?? familyId,
    ...(effort === null ? { effort: null } : effortChoice ? { effort: effortChoice } : {}),
    ...(tierChoice !== undefined ? { serviceTier: tierChoice } : {}),
  };
}

type DevinExecutor = SessionProviders["devin"];

type DevinSessionHost = {
  store: BackendStore;
  sessions: SessionReaders;
  dataDir: string;
  environment: NodeJS.ProcessEnv;
  runtimeBootId: string;
  publishConversationEvent?: (
    sessionId: string,
    type: "state" | "text-delta" | "item-upsert" | "snapshot",
    payload: Record<string, unknown>,
    live: Record<string, unknown>,
  ) => void;
  catalogChanged?(): void;
  queueHasWork(sessionId: string): boolean;
  forgetSession(sessionId: string): void;
  sessionGone?(sessionId: string): Promise<void>;
  indexGeneration(): bigint;
  indexEnabled(): boolean;
  recordResult(
    target: Omit<ReadStateTarget, "transcript">,
    result: ConversationReadResult,
    options: { turnStartedAt: string },
  ): void;
  turnEnded(
    sessionId: string,
    turnId: string,
    outcome: string,
    durationMs: number,
    historyTurnId: string | undefined,
    replyText: string | null,
    occurredAt: number,
  ): void;
  limitEnded?(sessionId: string): void;
  taskStarted?(sessionId: string, requestId: string, turnId?: string, continuation?: boolean): void;
  laneWaiting?(sessionId: string, turnId: string): void;
  isShuttingDown(): boolean;
  runOperation<T>(run: () => Promise<T>): Promise<T>;
  launchRevision?(): number | undefined;
  userDelegationPaused?(sessionId: string): boolean;
  serialQueueTarget(sessionId: string): SerialQueueTarget | undefined;
  admitControl(value: Record<string, unknown>, execute: ApplyManagedControl): Promise<unknown>;
  queue: NonNullable<DevinExecutor["queue"]>;
  readSession(value: Record<string, unknown>): Promise<unknown>;
  querySession(value: SessionQuery): Promise<unknown>;
  readSettingsSessionId(value: Record<string, unknown>): string;
  settingsState(value: Record<string, unknown>): Promise<unknown>;
  controlSession(value: Record<string, unknown>): Promise<unknown>;
  personControlled?(sessionId: string, operation: string, nativeDispatched?: boolean): void;
  normalizeContextUsage(snapshot: { usage?: unknown; reason?: unknown }): ContextUsage;
};

type DevinRunnerRecord = {
  runner: DevinManagedRunner;
  settings: DevinTurnSettings;
  /** The workspace the session belongs to; its live state names it for access checks. */
  workspaceId: string;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class DevinSessionProvider implements DevinExecutor, TypedSessionProvider {
  readonly agent = "devin" as const;
  readonly validateControl = validateDevinControl;
  readonly createOperation = "devin-create";
  readonly typed = this;
  #runners = new Map<string, DevinRunnerRecord>();
  readonly management: DevinManagementControls;
  /** Where a Project Agent's worker tools are served (`OrchestrationService.leadTools`). */
  #leadEndpoint: ((sessionId: string) => Promise<LeadToolRegistration | null>) | undefined;

  leadEndpoints(
    source: ((sessionId: string) => Promise<LeadToolRegistration | null>) | undefined,
  ): void {
    this.#leadEndpoint = source;
  }

  leadCapable(sessionId: string): boolean {
    return this.host.store.sessions.get(sessionId)?.agent === "devin";
  }
  boundScope(sessionId: string) {
    const record = this.#runners.get(sessionId);
    if (!record) return null;
    const root = canonicalize(this.host.store.workspacePath(record.workspaceId));
    const sameRoot = lexicalPathIdentity(root) === lexicalPathIdentity(record.runner.workspace);
    return { agent: this.agent, workspace_id: sameRoot ? record.workspaceId : null };
  }
  #roleReadiness = new DevinRoleReadiness();

  #providerClosed = () => !!this.host.launchRevision && this.host.launchRevision() === undefined;
  async projectAgentRefusal(sessionId: string, purpose: ProviderRolePurpose = "assign") {
    await this.management.reconcile(sessionId);
    const runner = this.#runners.get(sessionId)?.runner;
    return this.#providerClosed()
      ? REMOTE_ERROR_CODES.sessionUnavailable
      : this.#roleReadiness.refusal(this.host, sessionId, purpose, runner);
  }
  #savedSettings: DevinSessionSettings | undefined;
  /**
   * The usage limit each Devin session AgentKib runs last met, and the continue armed for it, as
   * `#codexLimits` holds Codex's. The notice is also kept in the managed ledger, so that it
   * outlives a restart. `continuing` is the request of the continue AgentKib sent, until that
   * turn ends.
   */
  #limits = new Map<
    string,
    { limit: UsageLimit; timer?: ReturnType<typeof setTimeout>; continuing?: string }
  >();
  #senders = new Map<string, string>();
  #usageReads = new DevinUsageReads();
  #usagePending = new WeakSet<UsageLimit>();
  #usageAbort = new AbortController();
  #resumeSpacing = new UsageLimitResumeSpacing();
  #models: { expiresAt: number; catalog: DevinModelCatalog } | undefined;
  #modelRead?: Promise<DevinModelCatalog>;

  constructor(private readonly host: DevinSessionHost) {
    this.management = new DevinManagementControls(
      host,
      (id) => {
        const runner = this.#runners.get(id)?.runner;
        if (!runner) return;
        const snapshot = runner.snapshot();
        return {
          busy: runner.hasWriter || snapshot.sendEnabled === false,
          revision: snapshot.revision,
        };
      },
      (id) => {
        this.#runners.get(id)?.runner.close();
        this.#runners.delete(id);
        this.#senders.delete(id);
        this.#armUsageLimit(id, null, undefined, false);
      },
      (id) => this.#runners.get(id)?.runner.bump(),
    );
  }

  beginShutdown(): void {
    for (const entry of this.#limits.values()) clearTimeout(entry.timer);
    this.#usageAbort.abort();
  }

  close(): void {
    for (const record of this.#runners.values()) record.runner.close();
    this.#runners.clear();
  }

  *runningSessionIds(inspect?: (id: string, turnId: string) => void): Iterable<string> {
    for (const [id, { runner }] of this.#runners) {
      if (inspect && runner.policyActiveTurn) inspect(id, runner.policyActiveTurn);
      if (runner.running) yield id;
    }
  }

  parkUsageLimits(deviceId?: string): void {
    for (const [sessionId, held] of this.#limits)
      if (
        (!deviceId || held.limit.deviceId === deviceId) &&
        (held.limit.continueAt !== null || held.continuing)
      )
        this.#armUsageLimit(sessionId, { ...held.limit, continueAt: null, manual: "cancelled" });
  }

  queue(request: Parameters<NonNullable<DevinExecutor["queue"]>>[0]) {
    return this.host.queue(request);
  }

  settingsState(value: Record<string, unknown>) {
    return this.#settingsState(this.host.readSettingsSessionId(value));
  }

  updateSettings(value: Record<string, unknown>) {
    return this.control(value);
  }

  control(
    value: Record<string, unknown>,
    beforeNativeDispatch?: () => void,
    _restrictNativePolicy?: boolean,
    queued?: QueuedAcpDispatch,
  ) {
    return this.host.admitControl(value, (request, fingerprint) => {
      if (request.operation === "rename")
        return this.management.execute(
          { ...request, operation: "rename" },
          fingerprint,
          beforeNativeDispatch,
        );
      const execute = () =>
        this.#executeControl(request, fingerprint, beforeNativeDispatch, false, queued);
      return request.operation === "send"
        ? this.management.sending(request, fingerprint, execute)
        : execute();
    });
  }

  resumeCommand(sessionId: string) {
    return this.management.resumeCommand(sessionId);
  }

  managedDelete(request: unknown) {
    return this.management.delete(request);
  }

  blocksQueueAdd(sessionId: string): boolean {
    return this.management.isManaging(sessionId);
  }

  receipt(value: unknown, deviceId: string) {
    return this.management.receipt(value, deviceId);
  }

  /** A print turn owns its process. The next send starts a new process with the same native ID. */
  async restartWorker(
    request: WorkerRestartRequest,
    beforeDispatch: () => void,
  ): Promise<WorkerRestartResult> {
    const { workspaceId, turnId, ...control } = request;
    const { sessionId } = request;
    const reject = (reason: string): WorkerRestartResult => ({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason,
    });
    try {
      const result = await this.host.admitControl(
        { ...control, operation: "stop", ...(turnId === null ? {} : { turnId }) },
        async (stop, fingerprint) => {
          const record = this.#runners.get(sessionId);
          // A record can exist merely because a client read live state. Only a running
          // process owned by this provider can be recycled.
          const nativeId = record?.runner.nativeId;
          if (!record || !nativeId) return reject("worker-restart-user-only");
          const snapshot = record.runner.snapshot();
          if (snapshot.stopEnabled !== true)
            return reject(
              snapshot.cancelling
                ? REMOTE_ERROR_CODES.workerNotRunning
                : "worker-restart-user-only",
            );
          const sameTarget = () => {
            const target = this.host.serialQueueTarget(sessionId);
            if (
              target?.agent !== "devin" ||
              target.workspaceId !== workspaceId ||
              record.workspaceId !== workspaceId ||
              this.#runners.get(sessionId) !== record ||
              this.host.store.sessions.id("devin", nativeId) !== sessionId
            )
              return false;
            try {
              return (
                lexicalPathIdentity(canonicalize(this.host.store.workspacePath(workspaceId))) ===
                lexicalPathIdentity(record.runner.workspace)
              );
            } catch {
              return false;
            }
          };
          if (!sameTarget()) return reject("workspace-not-allowed");
          if (this.host.isShuttingDown()) return reject("control-unavailable");
          const verify = () => {
            if (!sameTarget()) throw new Error("workspace-not-allowed");
            if (this.host.isShuttingDown()) throw new Error("control-unavailable");
            beforeDispatch();
          };
          return this.#executeControl(stop, fingerprint, verify, true);
        },
      );
      if (isObject(result)) {
        if (result.accepted === true) return { accepted: true, controlOutcome: "accepted" };
        const reason = typeof result.reason === "string" ? result.reason : "worker-restart-failed";
        if (result.controlOutcome === "unknown") {
          return { accepted: false, controlOutcome: "unknown", reason };
        }
        return reject(reason);
      }
      return reject("worker-restart-failed");
    } catch (error) {
      const reason = error instanceof Error ? error.message : "worker-restart-failed";
      if (reason === "control-outcome-unconfirmed")
        return { accepted: false, controlOutcome: "unknown", reason };
      return reject(reason);
    }
  }

  reconcileWorkerRestart(lease: WorkerRestartLease) {
    return reconcileDevinWorkerRestart(
      this.host,
      lease,
      () => this.host.isShuttingDown() || this.#runners.get(lease.sessionId)?.runner.hasWriter,
    );
  }

  request<Request extends SessionProviderRequest>(
    request: Request,
  ): Promise<SessionProviderResponse<Request["operation"]>>;
  async request(request: SessionProviderRequest): Promise<SessionProviderResponse> {
    const operation = request.operation;
    const raw = await this.#request(request);
    return {
      operation,
      result: sessionResultProjectors[operation](this.agent, raw),
    } as SessionProviderResponse;
  }

  async #request(request: SessionProviderRequest): Promise<unknown> {
    switch (request.operation) {
      case "create":
        return this.create({ ...request, operation: this.createOperation });
      case "settings-prepare":
        throw new Error("unsupported-session-provider-operation");
      case "live":
      case "usage":
      case "queue-start":
      case "queue-steer":
        return this.host.readSession(legacySessionFields(request));
      case "inspect":
      case "capabilities":
        return this.host.querySession(request);
      case "queue-list": {
        const { operation, sessionId, limit } = request;
        return this.queue({ operation, sessionId, limit });
      }
      case "settings-state":
        return this.host.settingsState(request);
      default: {
        const { controlSession, personControlled } = this.host;
        const result = await withPersonStop(request, controlSession, personControlled);
        if (isObject(result) && result.accepted === true)
          this.host.personControlled?.(request.sessionId, request.operation);
        return result;
      }
    }
  }

  #saved() {
    this.#savedSettings ??= new DevinSessionSettings(this.host.dataDir);
    return this.#savedSettings;
  }

  #runnerHost(
    workspace: string,
    workspaceId: string,
    sessionId: () => string | null,
    refreshCreatedCatalog?: (nativeId: string) => Promise<void>,
  ): DevinRunnerHost {
    const environment = devinChildEnvironment({ ...process.env, ...this.host.environment });
    const page = (nativeId: string, limit: number) =>
      this.host.sessions.eventsForNative("devin", nativeId, workspace, null, limit);
    return {
      launchRevision: this.host.launchRevision,
      readiness: this.#roleReadiness.login,
      trust: this.#roleReadiness.trust,
      executable: () => devinExecutable(environment),
      modelCatalog: () => this.#readCatalog(),
      environment,
      latestItems: async (nativeId) => {
        await refreshCreatedCatalog?.(nativeId).catch(() => undefined);
        return (await page(nativeId, 100)).events.map((event) => ({
          ...event,
          turn_id: event.turn_id ?? event.id,
          ephemeral: false,
        }));
      },
      listSessions: async () =>
        (await this.host.sessions.list("devin", workspace)).sessions.map((session) => ({
          nativeId: session.native_ref,
          createdAt: Date.parse(session.created_at ?? "") || 0,
        })),
      firstUserText: async (nativeId) =>
        (await page(nativeId, 20)).events.find((event) => event.kind === "user-message")?.content ??
        null,
      turnEnded: (end) => {
        const id = sessionId();
        if (id) this.#turnEnded(id, workspace, end);
      },
      waiting: (turnId) => {
        const id = sessionId();
        if (id) this.host.laneWaiting?.(id, turnId);
      },
      // A Project Agent's turns are offered its worker tools, read again for every turn.
      leadTools: async () => {
        const id = sessionId();
        return id ? ((await this.#leadEndpoint?.(id)) ?? null) : null;
      },
      publish: (type, payload, live) => {
        const id = sessionId();
        if (!id) return;
        const current = {
          ...live,
          sessionId: id,
          runtimeBootId: this.host.runtimeBootId,
          workspaceId,
        };
        const eventPayload =
          type === "state"
            ? current
            : isObject(payload.live)
              ? { ...payload, live: current }
              : payload;
        this.host.publishConversationEvent?.(id, type, eventPayload, current);
      },
    };
  }

  /** Record the result and establish any quota hold before reporting the terminal turn. */
  #turnEnded(sessionId: string, workspace: string, end: DevinTurnEnd): void {
    const itemId = end.observedAnswerItemId ?? null;
    try {
      this.host.recordResult(
        {
          provider: "devin",
          home: devinSessionHome(this.host.environment),
          nativeId: end.nativeId,
          workspace,
        },
        {
          id: `turn:${end.turnId}`,
          turnId: itemId ? (end.observedHistoryTurnId ?? null) : null,
          itemId,
          outcome: end.outcome,
          completedAt: end.endedAt,
        },
        { turnStartedAt: end.startedAt },
      );
    } catch {
      // A result that cannot be recorded changes nothing about the turn.
    }
    if (end.usageLimit) void this.#holdUsageLimit(sessionId, workspace, end.usageLimit);
    this.host.turnEnded(
      sessionId,
      end.turnId,
      end.outcome === "failed" && end.usageLimit ? "usage-limit" : end.outcome,
      Math.max(0, Date.parse(end.endedAt) - Date.parse(end.startedAt)),
      end.observedHistoryTurnId,
      end.observedReplyText ?? null,
      Date.parse(end.endedAt),
    );
    if (!end.usageLimit) {
      if (this.#limits.has(sessionId)) this.#armUsageLimit(sessionId, null);
      if (end.outcome !== "cancelled") this.host.limitEnded?.(sessionId);
    }
  }

  /** Devin's native history has no terminal markers. Only AgentKib-observed results can catch up. */
  async endedTurns(sessionId: string) {
    const source = await this.host.sessions.resolve(sessionId);
    if (source.native.agent !== "devin") return [];
    const rows = new ReadStateLedger(this.host.dataDir)
      .recentTerminalResults(
        conversationReadKey(
          "devin",
          devinSessionHome(this.host.environment),
          source.native.native_ref,
        ),
      )
      .filter(
        ({ result, startedAt }) => startedAt && result.completedAt && result.id.startsWith("turn:"),
      );
    if (!rows.length) return [];
    const page = await this.host.sessions
      .eventsForNative("devin", source.native.native_ref, source.workspace, null, 100)
      .catch(() => null);
    const current = this.host.serialQueueTarget(sessionId);
    if (
      current?.agent !== "devin" ||
      current.workspaceId !== source.summary.workspace_id ||
      current.nativeId !== this.host.store.sessions.id("devin", source.native.native_ref)
    )
      return [];
    const events = new Map(page?.events.map((item) => [item.id, item]));
    return rows.map(({ result, startedAt }) => {
      const answer = result.itemId ? events.get(result.itemId) : undefined;
      const hasAnswer =
        answer?.kind === "agent-message" &&
        answer.turn_id === result.turnId &&
        devinItemInTurn(
          answer.timestamp,
          Date.parse(startedAt ?? ""),
          Date.parse(result.completedAt ?? ""),
        );
      return {
        turnId: result.id.slice("turn:".length),
        outcome: result.outcome,
        startedAt,
        endedAt: result.completedAt,
        ...(hasAnswer && result.turnId ? { historyTurnId: result.turnId } : {}),
        replyText: hasAnswer ? answer.content : null,
      };
    });
  }

  observeWorkerUsage(sessionId: string, startedAt: number) {
    const held = this.#limits.get(sessionId);
    const pending = held !== undefined && this.#usagePending.has(held.limit);
    return observeDevinWorkerUsage(this.host.dataDir, sessionId, startedAt, pending);
  }

  /** Hold immediately and add the reset time after `/usage` confirms it. */
  async #holdUsageLimit(sessionId: string, workspace: string, hit: UsageLimitHit): Promise<void> {
    const held = this.#limits.get(sessionId);
    const probe = !this.#providerClosed();
    const context = {
      deviceId: this.#senders.get(sessionId) ?? held?.limit.deviceId ?? "",
      bootId: this.host.runtimeBootId,
      // Only a turn AgentKib's continue started counts toward the three in a row.
      previous: held?.continuing ? held.limit : null,
      autoContinue: probe && usageLimitAutoContinue(this.host.dataDir),
    };
    const first = holdUsageLimit("devin", hit, context);
    if (probe) this.#usagePending.add(first);
    this.#armUsageLimit(sessionId, first);
    if (!probe) return;
    const revision = this.host.launchRevision?.();
    const windows = await this.#usageReads.read(() => {
      const environment = devinChildEnvironment({ ...process.env, ...this.host.environment });
      const executable = devinExecutable(environment);
      return executable
        ? readDevinUsage(executable, workspace, environment, {
            signal: this.#usageAbort.signal,
            cliVersion: this.#roleReadiness.login.observedCliVersion(executable),
          })
        : Promise.resolve(null);
    });
    this.#usagePending.delete(first);
    if (this.host.launchRevision?.() !== revision) return;
    const reset = windows ? devinLimitReset(windows, hit) : null;
    // A turn that started meanwhile decides instead.
    if (!reset || this.host.isShuttingDown() || this.#limits.get(sessionId)?.limit !== first)
      return;
    this.#armUsageLimit(sessionId, holdUsageLimit("devin", { ...hit, ...reset }, context));
  }

  /**
   * Holds `limit` for a Devin session (null ends the hold), arms its continue, keeps its notice
   * for a later run of AgentKib, and with `show` puts it on the session's live state.
   */
  #armUsageLimit(
    sessionId: string,
    limit: UsageLimit | null,
    continuing?: string,
    show = true,
  ): void {
    const held = this.#limits.get(sessionId);
    clearTimeout(held?.timer);
    if (!limit) this.#limits.delete(sessionId);
    else {
      const timer =
        limit.continueAt === null
          ? undefined
          : setTimeout(
              () => void this.#fireContinue(sessionId).catch(() => undefined),
              usageLimitTimerDelay(limit.continueAt),
            );
      timer?.unref?.();
      this.#limits.set(sessionId, { limit, timer, continuing });
    }
    try {
      // What the person is told outlives a restart; a continue on its way is a turn that started.
      saveManagedUsageLimit(this.host.dataDir, sessionId, limit && !continuing ? limit : null);
    } catch {
      // The notice still shows until AgentKib quits.
    }
    if (show)
      this.#runners
        .get(sessionId)
        ?.runner.showUsageLimit(usageLimitView(limit, this.host.runtimeBootId));
  }

  /** A new runner shows the hold for its session, also one an earlier run of AgentKib kept. */
  #showUsageLimit(sessionId: string, runner: DevinManagedRunner): void {
    let limit = this.#limits.get(sessionId)?.limit;
    if (!limit) {
      limit =
        restoreDevinUsageLimit(this.host.dataDir, sessionId, this.host.runtimeBootId) ?? undefined;
      if (limit) this.#limits.set(sessionId, { limit });
    }
    if (limit) runner.showUsageLimit(usageLimitView(limit, this.host.runtimeBootId));
  }

  /**
   * The continue armed after a Devin usage limit is due: AgentKib sends its continue in the name
   * of the device whose turn met the limit, as for Codex.
   */
  resumeDueUsageLimit(sessionId: string): void {
    const held = this.#limits.get(sessionId);
    if (held && !held.continuing && held.limit.continueAt !== null)
      this.#armUsageLimit(sessionId, held.limit, undefined, false);
  }

  async #fireContinue(sessionId: string): Promise<void> {
    const held = this.#limits.get(sessionId);
    if (!held || this.host.isShuttingDown()) return;
    if (this.host.userDelegationPaused?.(sessionId)) return;
    const next = this.#resumeSpacing.plan(held.limit, this.host);
    if (next === "never") return;
    if (next !== "due") return this.#armUsageLimit(sessionId, next);
    const requestId = randomUUID();
    this.#armUsageLimit(
      sessionId,
      { ...held.limit, continueAt: null, autoContinues: held.limit.autoContinues + 1 },
      requestId,
      false,
    );
    const live = await this.live(sessionId).catch(() => null);
    if (this.#limits.get(sessionId)?.continuing !== requestId) return;
    if (this.host.userDelegationPaused?.(sessionId))
      return this.#armUsageLimit(sessionId, held.limit);
    if (!usageLimitAutoContinue(this.host.dataDir))
      return this.#armUsageLimit(sessionId, { ...held.limit, continueAt: null, manual: "off" });
    if (!live || live.status !== "idle" || live.sendEnabled !== true)
      // Something else runs: look again shortly.
      return this.#armUsageLimit(sessionId, { ...held.limit, continueAt: Date.now() + 60_000 });
    const result = (await this.host
      .controlSession({
        operation: "send",
        sessionId,
        requestId,
        ...(held.limit.deviceId ? { deviceId: held.limit.deviceId } : {}),
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        text: AUTO_CONTINUE_TEXT.devin,
      })
      .catch(() => null)) as Record<string, unknown> | null;
    const current = this.#limits.get(sessionId);
    if (result?.accepted !== true && current?.continuing === requestId)
      // Refused: the person continues.
      this.#armUsageLimit(sessionId, { ...current.limit, manual: "stale" });
  }

  /**
   * The person's choice about a Devin session's continue: off this time (`usage-limit-cancel`),
   * or on. Armed again, it goes in the name of the device that asked.
   */
  #limitChoice(
    request: z.infer<typeof managedControlSchema>,
    fingerprint: string,
    choose: (limit: UsageLimit) => UsageLimit | null,
  ): Record<string, unknown> {
    const held = this.#limits.get(request.sessionId);
    const next = held && !held.continuing ? choose(held.limit) : null;
    if (!next) throw new Error("usage-limit-continue-unavailable");
    const claimed = claimManagedCommand(
      this.host.dataDir,
      request.requestId,
      request.sessionId,
      fingerprint,
      request.deviceId ?? null,
      {
        operation: request.operation,
        workspaceId: this.host.store.sessions.get(request.sessionId)?.workspace_id ?? null,
        runtimeBootId: request.runtimeBootId,
        expectedRevision: request.expectedRevision,
        executionMode: DEVIN_EXECUTION_MODE,
        turnId: null,
        nativeRequestId: null,
      },
    );
    if (claimed) return claimed;
    this.#armUsageLimit(request.sessionId, next);
    const result = {
      sessionId: request.sessionId,
      accepted: true,
      completed: true,
      requestId: request.requestId,
      runtimeBootId: this.host.runtimeBootId,
    };
    finishManagedCommand(this.host.dataDir, request.requestId, result);
    return result;
  }

  /**
   * A Devin row of the catalog while AgentKib holds the session's runner. Its turns run in a
   * `devin acp` AgentKib started, which quitting ends, so the home, menu bar, push and the quit
   * confirmation count a running or waiting turn as they do the other agents' turns.
   */
  continuation<T extends { id: string }>(session: T): T {
    const live = this.#runners.get(session.id)?.runner.snapshot();
    if (!live) return session;
    // A turn being stopped runs until its process exits.
    const status =
      live.status === "waiting-approval"
        ? "awaiting-approval"
        : live.status === "running" || live.status === "stopping"
          ? "running"
          : "idle";
    return {
      ...session,
      continuation: {
        status,
        executionLocation: "agentkib",
        ownershipReason: null,
        reason: live.reason ?? null,
      },
    };
  }

  #addRunner(
    sessionId: string,
    runner: DevinManagedRunner,
    settings: DevinTurnSettings,
    workspaceId: string,
  ) {
    const record = { runner, settings, workspaceId };
    this.#runners.set(sessionId, record);
    return record;
  }

  async #runner(sessionId: string) {
    const existing = this.#runners.get(sessionId);
    if (existing) return existing;
    const resolved = await this.host.sessions.resolve(sessionId);
    // A concurrent send may have started a turn while this lookup was pending.
    const registered = this.#runners.get(sessionId);
    if (registered) return registered;
    if (resolved.native.agent !== "devin") throw new Error("session-unavailable");
    const workspaceId = resolved.summary.workspace_id;
    const workspace = canonicalize(this.host.store.workspacePath(workspaceId));
    const runner = new DevinManagedRunner(
      workspace,
      resolved.native.native_ref,
      this.#runnerHost(workspace, workspaceId, () => sessionId),
    );
    // Without a saved choice a resumed turn keeps the session's model and edits the workspace.
    const record = this.#addRunner(
      sessionId,
      runner,
      this.#saved().get(resolved.native.native_ref),
      workspaceId,
    );
    this.#showUsageLimit(sessionId, runner);
    return record;
  }

  async live(sessionId: string): Promise<Record<string, unknown>> {
    try {
      const record = await this.#runner(sessionId);
      return {
        ...record.runner.snapshot(),
        sessionId,
        runtimeBootId: this.host.runtimeBootId,
        // Restricted devices may control sessions in their workspaces only.
        workspaceId: record.workspaceId,
      };
    } catch (error) {
      return {
        sessionId,
        executionMode: DEVIN_EXECUTION_MODE,
        runtimeBootId: this.host.runtimeBootId,
        workspaceId: this.host.store.sessions.get(sessionId)?.workspace_id ?? null,
        status: "unsupported",
        revision: 0,
        turnId: null,
        sendEnabled: false,
        stopEnabled: false,
        approvals: [],
        questions: [],
        reason: error instanceof Error ? error.message : "open-in-original-client",
      };
    }
  }

  async query(request: SessionQuery) {
    if (request.operation === "capabilities") await this.management.reconcile(request.sessionId);
    const live = await this.live(request.sessionId);
    const experimental = request.experimentalEnabled === true;
    const canStageSettings = this.#runners.get(request.sessionId)?.runner.canStageSettings;
    const held = this.#limits.get(request.sessionId);
    const limitChoice = (available: boolean) =>
      experimental && available && !held?.continuing && live.status !== "unsupported"
        ? { available: true }
        : { available: false, reason: "usage-limit-continue-unavailable" };
    const reason =
      live.status === "unsupported"
        ? String(live.reason)
        : experimental
          ? ((live.reason as string | null) ?? null)
          : "control-disabled";
    const unsupported = { available: false, reason: "unsupported-operation" };
    const canControl = experimental && !this.management.isManaging(request.sessionId);
    const canSend = canControl && live.sendEnabled === true;
    const canDraft =
      canControl && (live.status === "running" || live.status === "waiting-approval");
    const features = {
      send: canSend ? { available: true } : { available: false, reason: reason ?? "session-busy" },
      ...(request.operation === "capabilities" &&
        (await this.management.features(request.sessionId, experimental))),
      ...(request.operation === "capabilities" && {
        attachments:
          canSend || canDraft
            ? acpAttachmentFeature(
                await this.#runners
                  .get(request.sessionId)
                  ?.runner.promptAttachmentSupport(live.turnId),
              )
            : { available: false, reason: reason ?? "session-busy" },
      }),
      stop:
        experimental && live.stopEnabled === true
          ? { available: true }
          : { available: false, reason: reason ?? "session-not-running" },
      "settings-state": { available: live.status !== "unsupported" },
      // Host workspace browsing has no native resource-attachment support.
      resources: { available: live.status !== "unsupported" },
      files: { available: live.status !== "unsupported" },
      context: unsupported,
      settings:
        experimental && canStageSettings
          ? { available: true }
          : { available: false, reason: reason ?? "session-unavailable" },
      // Devin asks for a permission over ACP while a turn waits; it asks no free-form questions.
      approve:
        experimental && live.status === "waiting-approval"
          ? { available: true }
          : { available: false, reason: reason ?? "no-pending-approval" },
      answer: unsupported,
      inspect: { available: live.status !== "unsupported" },
      resume: unsupported,
      usage: { available: false, reason: "usage-not-reported" },
      // The continue armed after a usage limit, once Devin's `/usage` said when it resets.
      "usage-limit-cancel": limitChoice(typeof held?.limit.continueAt === "number"),
      "usage-limit-continue": limitChoice(usageLimitArmable(held?.limit, this.host.runtimeBootId)),
    };
    const base = {
      sessionId: request.sessionId,
      executionMode: DEVIN_EXECUTION_MODE,
      runtimeBootId: this.host.runtimeBootId,
      status: live.status,
      reason: live.reason,
    };
    return request.operation === "capabilities"
      ? { ...base, features }
      : { ...base, revision: live.revision, turnId: live.turnId, approvals: [] };
  }

  async #executeControl(
    request: z.infer<typeof managedControlSchema>,
    fingerprint: string,
    beforeNativeDispatch?: () => void,
    workerRestart = false,
    queued?: QueuedAcpDispatch,
  ) {
    const runtimeBootId = this.host.runtimeBootId;
    if (!request.experimentalEnabled || request.runtimeBootId !== runtimeBootId)
      throw new Error("stale-or-disabled-control");
    if (
      ![
        "send",
        "stop",
        "approve",
        "settings",
        "usage-limit-cancel",
        "usage-limit-continue",
      ].includes(request.operation)
    )
      throw new Error("unsupported-operation");
    if (
      request.operation === "usage-limit-cancel" ||
      request.operation === "usage-limit-continue"
    ) {
      // The runner shows the hold, also one kept from before a restart.
      const record = await this.#runner(request.sessionId);
      if (request.expectedRevision !== record.runner.snapshot().revision)
        throw new Error("stale-or-disabled-control");
      return request.operation === "usage-limit-cancel"
        ? this.#limitChoice(request, fingerprint, (limit) =>
            limit.continueAt === null ? null : { ...limit, continueAt: null, manual: "cancelled" },
          )
        : this.#limitChoice(request, fingerprint, (limit) => {
            const armed = armUsageLimit(limit, { bootId: runtimeBootId });
            return armed && request.deviceId ? { ...armed, deviceId: request.deviceId } : armed;
          });
    }
    if (
      request.operation === "settings" &&
      request.model !== undefined &&
      !/^[A-Za-z0-9._:@/+-]{1,128}$/.test(request.model)
    )
      throw new Error("unsupported-model");
    if (
      request.historyReferences?.length ||
      request.resourceRefs?.length ||
      (request.operation !== "send" && request.input?.length)
    )
      throw new Error("attachments-unsupported");
    await this.management.reconcile(request.sessionId);
    if (managedSessionHasUnknownCommands(this.host.dataDir, request.sessionId))
      throw new Error("control-outcome-unconfirmed");
    const record = await this.#runner(request.sessionId);
    if (request.expectedRevision !== record.runner.snapshot().revision)
      throw new Error("stale-or-disabled-control");
    const claimed = claimManagedCommand(
      this.host.dataDir,
      request.requestId,
      request.sessionId,
      fingerprint,
      request.deviceId ?? null,
      {
        operation: workerRestart ? "worker-restart" : request.operation,
        workspaceId: this.host.store.sessions.get(request.sessionId)?.workspace_id ?? null,
        runtimeBootId,
        expectedRevision: request.expectedRevision,
        turnId: request.turnId ?? null,
        executionMode: DEVIN_EXECUTION_MODE,
        ...(workerRestart && devinWorkerRestartEvidence(this.host.environment, record.runner)),
        ...(request.historyInputHash ? { historyInputHash: request.historyInputHash } : {}),
      },
    );
    if (claimed) return claimed;
    let dispatched = false;
    const beforeDispatch = () => {
      if (this.#providerClosed()) throw new Error("session-unavailable");
      if (
        request.input?.length &&
        (this.boundScope(request.sessionId)?.workspace_id !== record.workspaceId ||
          this.host.store.sessions.get(request.sessionId)?.workspace_id !== record.workspaceId)
      )
        throw new Error(REMOTE_ERROR_CODES.workspaceNotAuthorized);
      queued?.verify(request.input ?? []);
      beforeNativeDispatch?.();
      // A command can become unconfirmed while we look up the requested settings.
      if (
        request.operation === "settings" &&
        managedSessionHasUnknownCommands(this.host.dataDir, request.sessionId)
      )
        throw new Error(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
      dispatchManagedCommand(this.host.dataDir, request.requestId);
      dispatched = true;
      if (request.operation !== "send") return;
      const held = this.#limits.get(request.sessionId);
      if (held && held.continuing !== request.requestId)
        this.#armUsageLimit(request.sessionId, null, undefined, false);
      if (request.deviceId) this.#senders.set(request.sessionId, request.deviceId);
    };
    try {
      if (request.operation === "send") {
        const withAttachments = !!request.input?.length;
        const continuing = this.#limits.get(request.sessionId)?.continuing;
        if (!withAttachments && typeof request.text !== "string") throw new Error("missing-text");
        await record.runner.send(
          request.text ?? "",
          request.expectedRevision,
          beforeDispatch,
          record.settings,
          withAttachments ? prepareAcpPrompt(this.host, request, queued) : undefined,
          {
            ...devinWorkerPromptObserver(this.host, request, continuing === request.requestId),
            queued,
          },
        );
      } else if (request.operation === "settings") {
        const { runner, workspaceId } = record;
        const nativeId = runner.nativeId;
        if (!nativeId) throw new Error("session-unavailable");
        let selection: DevinTurnSettings = {};
        if (
          !request.resetDefaults &&
          (request.effort !== undefined || request.serviceTier !== undefined)
        ) {
          const catalog = await this.#readCatalog();
          const nativeModel = await this.host.sessions.devinSessionModel(nativeId);
          selection = devinSettingsChoice(
            request,
            catalog,
            record.settings,
            nativeModel,
            runner.modelControls,
          );
        } else if (!request.resetDefaults) {
          selection = request.model === undefined ? record.settings : { model: request.model };
        }
        if (
          this.#runners.get(request.sessionId) !== record ||
          !runner.canStageSettings ||
          runner.snapshot().revision !== request.expectedRevision ||
          this.boundScope(request.sessionId)?.workspace_id !== workspaceId ||
          this.host.store.sessions.get(request.sessionId)?.workspace_id !== workspaceId
        )
          throw new Error("stale-or-disabled-control");
        beforeDispatch();
        this.#saved().set(
          nativeId,
          request.resetDefaults
            ? {}
            : {
                ...selection,
                permissionMode: request.permissionMode ?? record.settings.permissionMode,
              },
        );
        record.settings = this.#saved().get(nativeId);
        runner.bump();
      } else if (request.operation === "approve") {
        if (
          request.approvalId === undefined ||
          typeof request.turnId !== "string" ||
          typeof request.decision !== "string"
        )
          throw new Error("missing-approval-decision");
        await record.runner.approve(
          String(request.approvalId),
          request.turnId,
          request.decision,
          request.expectedRevision,
          beforeDispatch,
        );
      } else {
        if (typeof request.turnId !== "string") throw new Error("missing-turn");
        await record.runner.stop(request.turnId, request.expectedRevision, beforeDispatch);
      }
      const result = {
        accepted: true,
        // A settings change is applied when it is saved; the next turn runs with it.
        completed: request.operation === "settings",
        ...(request.operation === "settings" ? { appliesTo: "next-turn" } : {}),
        sessionId: request.sessionId,
        requestId: request.requestId,
        runtimeBootId,
      };
      finishManagedCommand(this.host.dataDir, request.requestId, result);
      return result;
    } catch (error) {
      const result = {
        accepted: false,
        completed: false,
        sessionId: request.sessionId,
        controlOutcome: dispatched ? "unknown" : "not-dispatched",
        reason: error instanceof Error ? error.message : "control-preflight-rejected",
        requestId: request.requestId,
        runtimeBootId,
      };
      if (!dispatched) finishManagedCommand(this.host.dataDir, request.requestId, result);
      return result;
    }
  }

  /** Starts a Devin session with its first message and returns its acknowledged native identity. */
  async create(value: Record<string, unknown>): Promise<Record<string, unknown>> {
    const request = devinCreateSchema.parse(value);
    const fingerprint = createHash("sha256").update(stableJson(value)).digest("hex");
    const replay = replayManagedCommand(this.host.dataDir, request.requestId, fingerprint);
    if (replay) return replay;
    const result = (outcome: "accepted" | "not-dispatched" | "unknown", extra = {}) => ({
      accepted: outcome === "accepted",
      completed: outcome === "accepted",
      requestId: request.requestId,
      runtimeBootId: this.host.runtimeBootId,
      executionMode: DEVIN_EXECUTION_MODE,
      controlOutcome: outcome,
      ...extra,
    });
    let workspace: string;
    try {
      workspace = canonicalize(this.host.store.workspacePath(request.workspaceId));
    } catch {
      return result("not-dispatched", { reason: "workspace-unavailable" });
    }
    let created: string | null = null;
    const indexGeneration = this.host.indexGeneration();
    const indexCurrent = () =>
      !this.host.isShuttingDown() &&
      this.host.indexGeneration() === indexGeneration &&
      this.host.indexEnabled();
    // ACP can acknowledge session/new before the first prompt is stored. Retry on the
    // runner's normal history reads, including its final read, to publish the new row.
    let published = false;
    const refreshCreatedCatalog = async (nativeId: string) => {
      if (published || !indexCurrent()) return;
      const id = this.host.store.sessions.id("devin", nativeId);
      if (this.host.store.sessions.get(id)?.availability === "readable") {
        published = true;
        return;
      }
      const { sessions } = await this.host.sessions.list("devin", workspace);
      const native = sessions.find((session) => session.native_ref === nativeId);
      if (!native || published || !indexCurrent()) return;
      if (this.host.store.sessions.get(id)?.availability === native.availability) return;
      this.host.store.sessions.sync(request.workspaceId, "devin", [native], false);
      published = native.availability === "readable";
      this.host.catalogChanged?.();
    };
    const runner = new DevinManagedRunner(
      workspace,
      null,
      this.#runnerHost(workspace, request.workspaceId, () => created, refreshCreatedCatalog),
    );
    const prior = claimManagedCommand(
      this.host.dataDir,
      request.requestId,
      `devin-create:${request.requestId}`,
      fingerprint,
      request.deviceId,
      {
        operation: "create",
        workspaceId: request.workspaceId,
        runtimeBootId: this.host.runtimeBootId,
        executionMode: DEVIN_EXECUTION_MODE,
        claimedAt: Date.now(),
      },
    );
    if (prior) return prior;
    let dispatched = false;
    try {
      const selection =
        request.effort !== undefined || request.serviceTier !== undefined
          ? devinSettingsChoice(request, await this.#readCatalog())
          : request.model
            ? { model: request.model }
            : {};
      const settings: DevinTurnSettings = {
        ...selection,
        permissionMode: request.permissionMode ?? DEVIN_DEFAULT_PERMISSION_MODE,
      };
      await runner.send(
        request.prompt,
        0,
        () => {
          dispatchManagedCommand(this.host.dataDir, request.requestId);
          dispatched = true;
        },
        settings,
        undefined,
        { confirmPermission: request.permissionMode !== undefined },
      );
      let timer: NodeJS.Timeout | undefined;
      const nativeId = await Promise.race([
        runner.session(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("devin-session-unconfirmed")), 120_000);
        }),
      ]).finally(() => clearTimeout(timer));
      created = this.host.store.sessions.id("devin", nativeId);
      // The choices made when it started apply to its later turns too, also after a restart.
      if (selection.model || request.permissionMode)
        this.#saved().set(nativeId, {
          ...selection,
          ...(request.permissionMode ? { permissionMode: request.permissionMode } : {}),
        });
      this.#addRunner(created, runner, settings, request.workspaceId);
      await refreshCreatedCatalog(nativeId).catch(() => undefined);
      const outcome = result("accepted", { sessionId: created });
      finishManagedCommand(this.host.dataDir, request.requestId, outcome);
      return outcome;
    } catch (error) {
      const reason = error instanceof Error ? error.message : "control-preflight-rejected";
      // A turn that ended without storing a session made nothing, so it may be sent again.
      if (!dispatched || reason !== "devin-session-unconfirmed") {
        runner.close();
        const outcome = result("not-dispatched", { reason });
        finishManagedCommand(this.host.dataDir, request.requestId, outcome);
        return outcome;
      }
      return result("unknown", { reason: "control-outcome-unconfirmed" });
    }
  }

  async contextUsage(sessionId: string): Promise<ContextUsage> {
    const settings = await this.#settingsState(sessionId);
    return this.host.normalizeContextUsage({
      usage: settings.historicalUsage ?? (settings.available ? { available: false } : undefined),
      reason: settings.reason,
    });
  }

  /**
   * A Devin session's settings in the shape the composer reads for managed sessions: the model
   * and permission mode its next turn runs with. Without a saved model a resumed turn keeps the
   * one Devin saved for the session.
   */
  async #settingsState(sessionId: string): Promise<Record<string, unknown>> {
    let record: DevinRunnerRecord;
    try {
      record = await this.#runner(sessionId);
    } catch (error) {
      return {
        available: false,
        executionMode: DEVIN_EXECUTION_MODE,
        revision: 0,
        reason: error instanceof Error ? error.message : "session-unavailable",
      };
    }
    const catalog = await this.#readCatalog();
    const options = devinModelOptions(catalog, record.runner.modelControls);
    const { nativeId, workspace } = record.runner;
    const nativeModel = nativeId ? await this.host.sessions.devinSessionModel(nativeId) : null;
    const live = record.runner.snapshot();
    const project = (settings: Readonly<DevinTurnSettings>) => {
      const selectedModel = settings.model ?? nativeModel;
      const previous = devinSelectedVariant(catalog, selectedModel, nativeModel);
      const effort = settings.effort === undefined ? previous?.effort : settings.effort;
      const serviceTier =
        settings.serviceTier === undefined ? previous?.serviceTierId : settings.serviceTier;
      const resolved =
        selectedModel && (effort || serviceTier)
          ? resolveDevinModel(catalog, {
              modelId: selectedModel,
              effort,
              serviceTierId: serviceTier,
            })
          : undefined;
      const variant =
        (resolved && devinModelVariant(catalog, resolved)) ||
        (previous?.effort === (effort ?? undefined) &&
        previous?.serviceTierId === (serviceTier ?? undefined)
          ? previous
          : undefined);
      // An exact variant outside the family controls gets its own catalog row if available.
      const exact = variant && options.models.some((option) => option.id === variant.id);
      const model = variant
        ? exact
          ? variant.id
          : variant.familyId
        : (previous?.familyId ?? selectedModel);
      const capacity =
        variant?.maxContextTokens ??
        options.models.find((option) => option.id === model)?.maxContextTokens;
      return {
        model,
        effort: effort ?? null,
        ...(serviceTier ? { serviceTier } : {}),
        ...(variant ? { variantId: variant.id } : {}),
        ...(capacity !== undefined ? { maxContextTokens: capacity } : {}),
        permissionMode: settings.permissionMode ?? DEVIN_DEFAULT_PERMISSION_MODE,
      };
    };
    const selected = project(record.settings);
    const confirmed = record.runner.runningSettings ?? record.runner.lastSettings;
    const capacity = selected.maxContextTokens;
    const historicalUsage =
      nativeId &&
      nativeModel &&
      selected.variantId === nativeModel &&
      capacity !== undefined &&
      live.status === "idle"
        ? await this.host.sessions.devinLastContextInput(nativeId, workspace, nativeModel)
        : undefined;
    const mutable = record.runner.canStageSettings;
    return {
      available: true,
      executionMode: DEVIN_EXECUTION_MODE,
      revision: live.revision,
      current: confirmed ? project(confirmed) : selected,
      selected,
      settings: selected,
      defaults: { model: null, effort: null, permissionMode: DEVIN_DEFAULT_PERMISSION_MODE },
      applicationStatus: "confirmed",
      ...options,
      ...(historicalUsage && capacity !== undefined && historicalUsage.usedTokens <= capacity
        ? {
            historicalUsage: {
              available: true,
              state: "stale",
              historical: true,
              reason: "devin-last-model-request",
              contextWindow: capacity,
              ...historicalUsage,
            },
          }
        : {}),
      permissionModes: DEVIN_PERMISSION_MODES.map((id) => ({ id, name: id })),
      writable: {
        model: { available: mutable && options.models.length > 0 },
        effort: { available: mutable && options.models.some((model) => model.efforts.length > 0) },
        serviceTier: { available: mutable && options.serviceTiers.length > 0 },
        permissionMode: { available: mutable },
        restoreDefaults: { available: mutable },
      },
    };
  }

  /**
   * What a new Devin session can start with. Without a CLI login the list is empty and Devin's
   * configured default applies; the login is explained only when a session is started.
   */
  async options(): Promise<Record<string, unknown>> {
    const environment = devinChildEnvironment({ ...process.env, ...this.host.environment });
    const executable = devinExecutable(environment);
    if (!executable) return { available: false, reason: "devin-cli-unavailable" };
    return {
      available: true,
      messageTextLimitBytes: DEVIN_MAX_PROMPT_BYTES,
      permissionModes: DEVIN_PERMISSION_MODES.map((id) => ({ id })),
      ...devinModelOptions(await this.#catalog(executable, environment)),
    };
  }
  async #readCatalog() {
    const environment = devinChildEnvironment({ ...process.env, ...this.host.environment });
    const executable = devinExecutable(environment);
    return executable ? this.#catalog(executable, environment) : emptyDevinModelCatalog();
  }

  async #catalog(executable: string, environment: NodeJS.ProcessEnv) {
    if (this.#models && Date.now() < this.#models.expiresAt) return this.#models.catalog;
    this.#modelRead ??= devinModelCatalog(executable, environment)
      .then((catalog) => {
        const ttl = catalog.unavailable ? 5_000 : 10 * 60_000;
        this.#models = { expiresAt: Date.now() + ttl, catalog };
        return catalog;
      })
      .finally(() => {
        this.#modelRead = undefined;
      });
    return this.#modelRead;
  }

  resources(sessionId: string, workspaceId: string) {
    return devinWorkspaceResources(
      this.host,
      sessionId,
      workspaceId,
      () => this.#runners.get(sessionId)?.runner.snapshot().revision ?? 0,
    );
  }
}

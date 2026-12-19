import type { AntigravityControl, AntigravitySessionHost } from "./session-host";
import { readAntigravityWorkerQueue, readAntigravityWorkerSnapshot } from "./worker-read-snapshot";
import {
  antigravityPermissionRequiresFullAccess,
  REMOTE_ERROR_CODES,
} from "@agentkib/runtime-protocol";
import { antigravityControlFailure, assertAntigravityBeforeWrite } from "./dispatch-refusal";
import { antigravityChoices, antigravityOptionChoices } from "./antigravity-config-options";
import {
  AntigravityLocalStore,
  type AntigravityTrajectoryVersion,
} from "./antigravity-local-store";
import { AntigravityDispatchStore } from "./dispatch-store";
import { withPersonStop } from "../../sessions/person-stop";
import { createHash, randomUUID } from "node:crypto";
import { antigravityCreateSchema } from "./create-schema";
import {
  acpPromptInput,
  prepareAcpPrompt,
  type AcpPromptAttachmentSupport,
  type QueuedAcpDispatch,
} from "../../acp-prompt-attachments";
import type { WorkerRestartRequest } from "../../orchestration-service";
import type { WorkerRestartLease } from "../../orchestration-worker-restart-recovery";
import {
  reconcileSharedAntigravityRestart,
  restartSharedAntigravityWorker,
} from "./worker-restart";
import type { LeadToolRegistration } from "../../orchestration-endpoint";
import { observeRoleChanges } from "../../orchestration/role-changes";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
  managedSessionHasUnknownCommands,
  managedSessionHasPendingCommands,
  readUnknownManagedCommands,
  replayManagedCommand,
} from "../../managed-ledger";
import { acceptNativeControlReceipt, isPendingNativeReceipt } from "../../control-receipt";
import { canonicalize } from "../../paths";
import { activityBlocks, assertActivityAllows } from "../../session-activity";
import {
  sessionResultProjectors,
  type SessionProviderRequest,
  type SessionProviderResponse,
  type SessionProviders,
  type SessionQuery,
  type TypedSessionProvider,
} from "../../session-provider";
import { stableJson } from "../../sessions/control-admission";
import { controlReceiptFingerprint } from "../../sessions/control-receipts";
import { legacySessionFields } from "../../sessions/routing";
import {
  validateAntigravityControl,
  validateAntigravitySettings,
} from "../../sessions/validate/antigravity";
import { anchorWorkerReportMessage } from "../../worker-report-ledger";
import { ANTIGRAVITY_ACP_DISABLED, antigravityAcpEnabled } from "./acp-enabled";
import { AcpUndispatchedError } from "./antigravity-acp";
import { AntigravityManagedRunner } from "./antigravity-managed-runner";
import {
  acquireAntigravitySessionLease,
  AntigravitySessionLease,
  closeBoundAntigravityRunners,
  connectAntigravityWithLease,
} from "./session-lease";
import { antigravityLiveState, projectAntigravityQuery } from "./control-capabilities";
import { AntigravityListRecovery } from "./list-recovery";
import { AntigravityBindingDeletion } from "./binding-deletion";
import { AntigravitySessionSettings } from "./session-settings-store";
import { AntigravityOptions, projectAntigravitySettings } from "./session-options";
import {
  traceAntigravityStoreCheck,
  traceAntigravityCommandClaim,
  type AntigravityAdmissionCheck,
} from "./admission-trace";
import { AntigravitySharedBindings } from "./shared-binding";
import {
  ANTIGRAVITY_EXECUTION_MODE,
  antigravityRecoveryProof,
  canSettleAntigravitySend,
  type AntigravityRecoveryIdentity,
} from "./recovery-ledger";
import { antigravityActivityWriter } from "./managed-activity";
import {
  AntigravityTargets,
  currentRunner,
  readableRunner,
  sameTarget,
  type AntigravityRunnerRecord,
  type AntigravityTarget,
  type LookupTarget,
} from "./session-target";

type AntigravityExecutor = SessionProviders["antigravity"];
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireInteractiveMode(runner: AntigravityManagedRunner): void {
  if (antigravityPermissionRequiresFullAccess(runner.option("mode")))
    throw new AcpUndispatchedError(REMOTE_ERROR_CODES.permissionDenied);
}

type ControlAttachment = {
  target: LookupTarget;
  expectedRevision: number;
  scopedSettings: boolean;
  opened?: AntigravityRunnerRecord;
};

function recoveryIdentity(
  record: AntigravityRunnerRecord,
): AntigravityRecoveryIdentity | undefined {
  const binding = record.binding;
  const lease = record.runner.sharedLease;
  if (binding?.storageScope !== "shared-slot" || !lease) return;
  return {
    sessionId: binding.sessionId,
    nativeId: record.nativeId,
    bindingHostId: lease.bindingHostId,
    slotId: lease.slotId,
    leaseEpoch: lease.leaseEpoch,
  };
}

export class AntigravitySessionProvider implements AntigravityExecutor, TypedSessionProvider {
  readonly agent = "antigravity" as const;
  readonly createOperation = "antigravity-create";
  readonly validateControl: typeof validateAntigravityControl = (request, context) =>
    this.acpEnabled ? validateAntigravityControl(request, context) : { available: false };
  readonly typed = this;
  readonly #acpEnabled: boolean;
  readonly #initialRevision: number;
  readonly #dispatchStore: AntigravityDispatchStore;
  readonly #listRecovery: AntigravityListRecovery;
  readonly #targets: AntigravityTargets;
  #closed = false;
  readonly #deletion: AntigravityBindingDeletion;
  readonly #settings: AntigravitySessionSettings;
  readonly #shared: AntigravitySharedBindings;
  get acpEnabled(): boolean {
    return (
      !this.#closed &&
      this.#acpEnabled &&
      (!this.host.launchRevision || this.host.launchRevision() !== undefined)
    );
  }
  #runners = new Map<string, AntigravityRunnerRecord>();
  #unobserveRoles: () => void;
  #retiredRevisions = new Map<string, number>();
  #runnerFlights = new Map<string, Promise<AntigravityRunnerRecord>>();
  #controlFlights = new Map<string, { fingerprint: string; result: Promise<unknown> }>();
  readonly #options: AntigravityOptions;
  #leadEndpoint: ((sessionId: string) => Promise<LeadToolRegistration | null>) | undefined;

  /** Where a Project Agent's worker tools are served (`OrchestrationService.leadTools`). */
  leadEndpoints(
    source: ((sessionId: string) => Promise<LeadToolRegistration | null>) | undefined,
  ): void {
    this.#leadEndpoint = source;
  }

  // The CLI write phase admits Workers. Lead MCP tools need separate permission evidence.
  leadCapable(_sessionId: string): boolean {
    return false;
  }

  async prepareLead(sessionId: string): Promise<boolean> {
    return this.leadCapable(sessionId);
  }

  #saveNativeMode(record: AntigravityRunnerRecord | undefined, mode: string) {
    if (!record?.runner.connected) return;
    try {
      this.#settings.save(record.nativeId, { mode });
    } catch {
      console.warn("Could not save the Antigravity native permission mode");
    }
  }

  constructor(private readonly host: AntigravitySessionHost) {
    this.#shared = new AntigravitySharedBindings(host);
    this.#options = new AntigravityOptions({
      ...host,
      enabled: () => this.acpEnabled,
      executable: () => host.sessions.antigravityControlExecutable(),
      writerRefusal: () => this.#writerRefusal(true, this.#shared.supportsCreate),
      checkWritable: () => this.#checkWritable(true, this.#shared.supportsCreate),
      shared: (executable) => this.#shared.connection(executable),
    });
    this.#settings = new AntigravitySessionSettings(host.dataDir);
    this.#deletion = new AntigravityBindingDeletion(host, {
      enabled: () => this.acpEnabled,
      revision: (id) =>
        Number(this.#runners.get(id)?.runner.snapshot().revision ?? this.#inactiveRevision(id)),
      busy: (id) => this.#runnerFlights.has(id) || this.#runnerBusyForDeletion(id),
      trajectory: (id, binding) => this.#dispatchStore.version(id, false, binding),
      withSlotCustody: (slotId, nativeId, run) =>
        this.#shared
          .connection(host.sessions.antigravityControlExecutable())
          ?.owner.withDeletionCustody(slotId, nativeId, run),
      runner: (id) => this.#runners.get(id),
      forgetRunner: (id, record) => {
        if (this.#runners.get(id) !== record) return;
        this.#retiredRevisions.set(id, Number(record.runner.snapshot().revision));
        this.#runners.delete(id);
      },
    });
    this.#acpEnabled = antigravityAcpEnabled(host.environment);
    this.#initialRevision =
      2 ** 52 + createHash("sha256").update(host.runtimeBootId).digest().readUIntBE(0, 6);
    this.#dispatchStore = new AntigravityDispatchStore(
      new AntigravityLocalStore(host.environment),
      (binding) => this.#shared.source(binding),
      (shared) => this.#checkWritable(true, shared),
    );
    this.#targets = new AntigravityTargets(host, {
      enabled: () => this.acpEnabled,
      runner: (id) => this.#runners.get(id),
      checkWritable: (binding, check) =>
        this.#checkWritable(false, binding?.storageScope === "shared-slot", check),
      checkTrajectory: (nativeId, binding, check) =>
        this.#dispatchStore.version(nativeId, false, binding, check),
    });
    this.#listRecovery = new AntigravityListRecovery(
      host.store,
      host.sessions,
      () => (this.acpEnabled ? (host.launchRevision ? host.launchRevision() : 0) : undefined),
      (id) =>
        host.publishConversationEvent?.(id, "invalidate", {
          domains: ["capabilities", "settings"],
        }),
    );
    this.#unobserveRoles = observeRoleChanges(host.dataDir, (id) =>
      this.#runners.get(id)?.runner.invalidateSettingsScope(),
    );
  }
  close(): Promise<void> {
    this.#closed = true;
    this.#listRecovery.close();
    this.#unobserveRoles();
    this.#options.close();
    const closing = closeBoundAntigravityRunners(this.#runners.values());
    this.#runners.clear();
    this.#retiredRevisions.clear();
    return closing;
  }

  *runningSessionIds(inspect?: (id: string, turnId: string) => void): Iterable<string> {
    for (const [id, { runner }] of this.#runners) {
      if (inspect && runner.policyActiveTurn) inspect(id, runner.policyActiveTurn);
      if (runner.running) yield id;
    }
  }

  async contextUsage(sessionId: string) {
    return this.host.normalizeContextUsage(await this.live(sessionId));
  }

  queue(request: Parameters<NonNullable<AntigravityExecutor["queue"]>>[0]) {
    return this.host.queue(request);
  }

  #runnerBusyForDeletion(id: string): boolean {
    const runner = this.#runners.get(id)?.runner;
    return !!runner?.connected && runner.snapshot().sendEnabled !== true;
  }

  managedDelete(value: unknown) {
    return this.#deletion.delete(value);
  }

  blocksQueueAdd(id: string): boolean {
    return this.#deletion.blocksQueueAdd(id);
  }

  async control(
    value: Record<string, unknown>,
    beforeNativeDispatch?: () => void,
    restrictNativePolicy = false,
    queued?: QueuedAcpDispatch,
  ) {
    const admit = () =>
      this.host.admitControl(value, (request, fingerprint) =>
        this.#executeControl(
          request,
          fingerprint,
          beforeNativeDispatch,
          restrictNativePolicy,
          queued,
        ),
      );
    const { requestId } = value;
    if (typeof requestId !== "string") return admit();
    const fingerprint = controlReceiptFingerprint(stableJson(value));
    const existing = this.#controlFlights.get(requestId);
    if (existing) {
      if (existing.fingerprint !== fingerprint)
        throw new Error("request-id-reused-with-different-input");
      return existing.result;
    }

    // Reserve before reading the durable receipt. The first call can still be attaching or
    // have an issued receipt that cannot yet tell a replay the result of this native write.
    const result = Promise.resolve().then(admit);
    this.#controlFlights.set(requestId, { fingerprint, result });
    try {
      return await result;
    } finally {
      this.#controlFlights.delete(requestId);
    }
  }

  updateSettings(value: Record<string, unknown>) {
    return this.control(value);
  }

  async receipt(value: unknown, deviceId: string): Promise<unknown> {
    if (!isPendingNativeReceipt(value) || value.executionMode !== ANTIGRAVITY_EXECUTION_MODE)
      return value;
    const commands = readUnknownManagedCommands(this.host.dataDir, value.sessionId);
    const command = commands.find(({ requestId }) => requestId === value.requestId);
    const proof = antigravityRecoveryProof(command?.evidence);
    if (
      !command ||
      !proof ||
      command.evidence?.operation !== "send" ||
      typeof command.evidence?.nativeId !== "string"
    )
      return value;
    const identity: AntigravityRecoveryIdentity = {
      sessionId: value.sessionId,
      nativeId: command.evidence.nativeId,
      bindingHostId: proof.bindingHostId,
      slotId: proof.slotId,
      leaseEpoch: proof.leaseEpoch,
    };
    if (!canSettleAntigravitySend(this.host.dataDir, identity, value.requestId)) return value;
    return acceptNativeControlReceipt(this.host.dataDir, deviceId, value);
  }

  /** A session's effective ACP options, including the confirmed choices for the next load. */
  async settingsState(value: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = typeof value.sessionId === "string" ? value.sessionId : "";
    let record: AntigravityRunnerRecord;
    try {
      record = await this.#targets.readSettings(sessionId, (target) =>
        this.#runner(sessionId, "settings", undefined, target),
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : "session-unavailable";
      this.#listRecovery.observe(sessionId, reason);
      return {
        available: false,
        executionMode: "acp-managed",
        revision: 0,
        reason,
      };
    }
    return {
      ...projectAntigravitySettings(record.runner),
      sessionId,
      workspaceId: record.workspaceId,
      runtimeBootId: this.host.runtimeBootId,
      settingsRevisionFloor: record.runner.settingsRevisionFloor,
      settingsScope: record.settingsScope,
    };
  }

  /** Project Agent summaries may observe a connection, but should never open one. */
  workerSettingsObservation(sessionId: string): Promise<Record<string, unknown>> {
    return this.#targets.read(sessionId, false, (target) => {
      const runner = readableRunner(target.residentRead ?? this.#runners.get(sessionId), target);
      if (runner) return projectAntigravitySettings(runner);
      const saved = this.#settings.saved(target.nativeId);
      return { available: false, selected: { model: saved.model, effort: saved.thought_level } };
    });
  }

  /**
   * What a new Antigravity session can start with, read from a session the CLI opens and never
   * stores (it has no message), in a private temporary directory.
   */
  options() {
    return this.#options.options();
  }

  /**
   * Starts an Antigravity session with its first message through the CLI's `agy acp`, with the
   * chosen model, thought level and mode, and answers once Antigravity stores it.
   */
  async create(value: Record<string, unknown>): Promise<Record<string, unknown>> {
    const request = antigravityCreateSchema.parse(value);
    const fingerprint = createHash("sha256").update(stableJson(value)).digest("hex");
    const replay = replayManagedCommand(this.host.dataDir, request.requestId, fingerprint);
    if (replay) return replay;
    const result = (outcome: "accepted" | "not-dispatched" | "unknown", extra = {}) => ({
      accepted: outcome === "accepted",
      completed: outcome === "accepted",
      requestId: request.requestId,
      runtimeBootId: this.host.runtimeBootId,
      executionMode: "acp-managed",
      controlOutcome: outcome,
      ...extra,
    });
    if (!this.acpEnabled) return result("not-dispatched", { reason: ANTIGRAVITY_ACP_DISABLED });
    if (
      request.requireInteractivePermission &&
      antigravityPermissionRequiresFullAccess(request.permissionMode)
    )
      return result("not-dispatched", { reason: REMOTE_ERROR_CODES.permissionDenied });

    const useShared = this.#shared.supportsCreate;
    const refusal = await this.#writerRefusal(true, useShared);
    if (refusal) return result("not-dispatched", { reason: refusal });
    let workspace: string;
    let executable: string;
    try {
      workspace = canonicalize(this.host.store.workspacePath(request.workspaceId));
      executable = this.host.sessions.antigravityControlExecutable();
    } catch (error) {
      const reason = error instanceof Error ? error.message : "workspace-unavailable";
      return result("not-dispatched", {
        reason: reason === "antigravity-cli-unavailable" ? reason : "workspace-unavailable",
      });
    }
    const prior = claimManagedCommand(
      this.host.dataDir,
      request.requestId,
      `antigravity-create:${request.requestId}`,
      fingerprint,
      request.deviceId,
      {
        operation: "create",
        workspaceId: request.workspaceId,
        runtimeBootId: this.host.runtimeBootId,
        executionMode: "antigravity-acp-managed",
        claimedAt: Date.now(),
      },
    );
    if (prior) return prior;
    let created: string | null = null;
    let runner: AntigravityManagedRunner | undefined;
    let record: AntigravityRunnerRecord | undefined;
    let dispatched = false;
    let registered = false;
    const launchRevision = this.host.launchRevision?.();
    let settleFirstSend!: (accepted: boolean) => void;
    const firstSend = new Promise<boolean>((resolve) => {
      settleFirstSend = resolve;
    });
    const config = {
      ...(request.model ? { model: request.model } : {}),
      ...(request.effort ? { thought_level: request.effort } : {}),
      ...(request.permissionMode ? { mode: request.permissionMode } : {}),
    };
    try {
      this.#settings.read();
      const shared = useShared ? this.#shared.connection(executable) : undefined;
      runner = await AntigravityManagedRunner.connect(
        executable,
        workspace,
        "",
        { ...process.env, ...this.host.environment },
        (type, payload, live) => {
          if (!created) return;
          const current = {
            ...live,
            sessionId: created,
            runtimeBootId: this.host.runtimeBootId,
            workspaceId: request.workspaceId,
          };
          const eventPayload = isObject(payload.live) ? { ...payload, live: current } : payload;
          this.host.publishConversationEvent?.(created, type, eventPayload, current);
        },
        undefined,
        this.#initialRevision,
        undefined,
        {
          create: true,
          shared,
          config,
          confirmSettings: true,
          canRetireForLogin: (current) =>
            registered &&
            created !== null &&
            !managedSessionHasPendingCommands(this.host.dataDir, created) &&
            this.#dispatchStore.version(current.sessionId, false, record?.binding)
              .cliDatabaseIdentity === record?.idleCliVersion.cliDatabaseIdentity,
          onNativeMode: (mode) => this.#saveNativeMode(record, mode),
          onIdle: () => {
            if (record) this.#rememberIdleVersion(record);
          },
          launchRevision: this.host.launchRevision,
          beforeAttach: () => this.#checkWritable(true, useShared),
          verifyManagedWrite: useShared
            ? (operation) => {
                if (
                  !this.acpEnabled ||
                  this.host.launchRevision?.() !== launchRevision ||
                  canonicalize(this.host.store.workspacePath(request.workspaceId)) !== workspace
                )
                  throw new AcpUndispatchedError("stale-or-disabled-control");
                // Creation holds the same host admission needed to answer approvals.
                if (operation === "attach" && shared?.owner.allSlotsAwaitingApproval)
                  throw new AcpUndispatchedError(REMOTE_ERROR_CODES.sessionBusy);
              }
            : undefined,
          beforeConfigure: async (id) => {
            await this.#checkWritable(true, useShared);
            if (!useShared) this.#dispatchStore.version(id, true);
          },
        },
      );
      if (request.requireInteractivePermission) requireInteractiveMode(runner);
      const nativeId = runner.sessionId;
      const registeredShared = await this.#shared.register(runner, request.workspaceId, workspace);
      const binding = registeredShared?.binding;
      let lease;
      if (binding) {
        created = binding.sessionId;
        lease = new AntigravitySessionLease(
          acquireAntigravitySessionLease(this.host.dataDir, created),
        );
        runner.ownSharedLease(lease.confirmExit);
        runner.observeSharedTurn(this.host.observeTurn(created));
      }
      const { version, verify } = await this.#dispatchStore.admitPrompt(
        nativeId,
        !binding,
        binding,
      );
      record = {
        runner,
        nativeId,
        workspaceId: request.workspaceId,
        workspace,
        registeredWorkspace: workspace,
        catalogWorkspace: created ? this.#targets.catalogWorkspace(created) : null,
        binding,
        lease,
        leadUrl: null,
        idleCliVersion: version,
        settingsScope: randomUUID(),
        launchRevision,
      };
      if (created) this.#runners.set(created, record);
      this.#observeActivity(record);
      this.#settings.save(nativeId, runner.confirmedSettings);
      await runner.send(
        request.prompt,
        Number(runner.snapshot().revision),
        () => {
          verify();
          this.#settings.saved(nativeId);
          if (request.requireInteractivePermission) requireInteractiveMode(runner!);
          if (!this.acpEnabled || this.host.launchRevision?.() !== launchRevision)
            throw new AcpUndispatchedError("session-unavailable");
          if (binding) this.#targets.verifyBinding(binding.sessionId, record!);
          dispatchManagedCommand(this.host.dataDir, request.requestId);
          dispatched = true;
        },
        binding ? { requestId: request.requestId, accepted: firstSend } : undefined,
      );
      void this.#observeDispatch(record);
      // Antigravity lists a session once it has a message; index it so that its ID resolves.
      for (let attempt = 0; attempt < 60 && !created; attempt++) {
        const listed = await this.host.sessions.list("antigravity", workspace);
        if (listed.sessions.some((session) => session.native_ref === nativeId)) {
          const store = this.host.store.sessions;
          const indexed = this.host.sessions.projectListing(
            "antigravity",
            store,
            request.workspaceId,
            listed,
          );
          store.sync(request.workspaceId, "antigravity", indexed.sessions, true, undefined, {
            sessions: indexed.retainedSessionIds,
          });
          const id = store.id("antigravity", nativeId);
          if (store.get(id)?.workspace_id === request.workspaceId) created = id;
        } else await new Promise((resolve) => setTimeout(resolve, 500));
      }
      if (!created) throw new Error("antigravity-session-unconfirmed");
      record.catalogWorkspace = this.#targets.catalogWorkspace(created);
      this.#runners.set(created, record);
      registered = true;
      settleFirstSend(true);
      const outcome = result("accepted", { sessionId: created });
      finishManagedCommand(this.host.dataDir, request.requestId, outcome);
      return outcome;
    } catch (error) {
      if (!dispatched) {
        const reason =
          created && error instanceof AcpUndispatchedError && error.reason === "operation-busy"
            ? REMOTE_ERROR_CODES.sessionBusy
            : error instanceof Error
              ? error.message
              : "control-preflight-rejected";
        const outcome = result("not-dispatched", { reason });
        finishManagedCommand(this.host.dataDir, request.requestId, outcome);
        return outcome;
      }
      return result("unknown", { reason: "control-outcome-unconfirmed" });
    } finally {
      if (!registered) {
        settleFirstSend(false);
        if (created && this.#runners.get(created) === record) this.#runners.delete(created);
        if (runner?.sharedLease) await runner.closeShared().catch(() => undefined);
        else runner?.close();
      }
    }
  }

  request<Request extends SessionProviderRequest>(
    request: Request,
  ): Promise<SessionProviderResponse<Request["operation"]>>;
  async request(request: SessionProviderRequest): Promise<SessionProviderResponse> {
    const { operation } = request;
    const raw = await this.#request(request);
    return {
      operation,
      result: sessionResultProjectors[operation](this.agent, raw, this.host.projectAgentPlatform),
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
        // Common capability reads include the PA-2 queue affordances and operation fencing.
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

  async query(request: SessionQuery) {
    const experimental = request.experimentalEnabled === true;
    const live = await this.#live(
      request.sessionId,
      false,
      request.operation === "capabilities" && experimental,
    );
    const features =
      request.operation === "capabilities"
        ? this.#deletion.feature(request.sessionId, experimental)
        : undefined;
    return projectAntigravityQuery(
      request,
      live,
      this.acpEnabled,
      this.host.runtimeBootId,
      features,
    );
  }

  snapshotHistoryVersion(id: string, live: Record<string, unknown>, generation: bigint) {
    return this.#targets.snapshotHistoryVersion(id, live, generation, this.#shared);
  }

  live(sessionId: string): Promise<Record<string, unknown>> {
    return this.#live(sessionId, false);
  }

  workerLive(sessionId: string): Promise<Record<string, unknown>> {
    return this.#live(sessionId, true);
  }

  async #live(
    sessionId: string,
    supervision: boolean,
    attachments = false,
    onTarget?: (target: AntigravityTarget) => void,
  ): Promise<Record<string, unknown> & { promptAttachments?: AcpPromptAttachmentSupport }> {
    try {
      return await this.#targets.read(sessionId, true, async (target) => {
        onTarget?.(target);
        const executable = this.host.sessions.antigravityControlExecutable();
        const cached = target.residentRead ?? this.#runners.get(sessionId);
        const unknown =
          cached?.runner.snapshot().status === "outcome-unknown" ||
          managedSessionHasUnknownCommands(this.host.dataDir, sessionId);
        const current = readableRunner(cached, target);
        const { snapshot, canAttach } = antigravityLiveState(current, {
          inactiveRevision: () => this.#inactiveRevision(sessionId, cached),
          supervision,
          unknown,
          currentLaunch: cached?.launchRevision === this.host.launchRevision?.(),
        });
        let promptAttachments: AcpPromptAttachmentSupport | undefined;
        if (attachments && canAttach) {
          if (current) promptAttachments = current.client.compatibility?.promptAttachments;
          else if (!cached?.runner.policyActiveTurn)
            promptAttachments = await this.#options.probeAttachments(
              executable,
              Boolean(target.binding?.slotId),
            );
        }
        return {
          ...snapshot,
          ...(promptAttachments && { promptAttachments }),
          sessionId,
          runtimeBootId: this.host.runtimeBootId,
          // Restricted devices may control sessions in their workspaces only.
          workspaceId: target.workspaceId,
        };
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : "open-in-original-client";
      this.#listRecovery.observe(sessionId, reason);
      return {
        sessionId,
        executionMode: "acp-managed",
        runtimeBootId: this.host.runtimeBootId,
        workspaceId: this.host.store.sessions.get(sessionId)?.workspace_id ?? null,
        status: "unsupported",
        revision: 0,
        turnId: null,
        sendEnabled: false,
        stopEnabled: false,
        approvals: [],
        reason,
      };
    }
  }

  #writerRefusal(fresh: boolean, shared = false, check?: AntigravityAdmissionCheck) {
    const writer = this.host.sessions.antigravityWriter;
    return shared
      ? writer.sharedRefusal(this.#shared.recoverableProcess, check)
      : writer.refusal(fresh, check);
  }

  async #checkWritable(fresh: boolean, shared = false, check?: AntigravityAdmissionCheck) {
    if (!this.acpEnabled) throw new Error(ANTIGRAVITY_ACP_DISABLED);
    const refusal = await this.#writerRefusal(fresh, shared, check ?? "dispatch-check");
    if (!this.acpEnabled) throw new Error(ANTIGRAVITY_ACP_DISABLED);
    if (refusal) throw new Error(refusal);
  }

  #rememberIdleVersion(record: AntigravityRunnerRecord) {
    try {
      const version = this.#dispatchStore.version(record.nativeId, false, record.binding);
      const attachedDatabase = record.idleCliVersion.cliDatabaseIdentity;
      if (attachedDatabase !== null && attachedDatabase !== version.cliDatabaseIdentity)
        record.reloadBeforeNextTurn = true;
      else record.idleCliVersion = version;
    } catch {
      record.reloadBeforeNextTurn = true;
    }
  }

  async #observeDispatch(record: AntigravityRunnerRecord) {
    try {
      await this.#checkWritable(
        true,
        record.binding?.storageScope === "shared-slot",
        "post-dispatch",
      );
      if (this.#dispatchStore.appIdePresent(record.nativeId)) record.reloadBeforeNextTurn = true;
    } catch {
      // Input already went out. Keep its receipt and reload native history before another turn.
      record.reloadBeforeNextTurn = true;
    }
  }

  reconcileWorkerRestart(lease: WorkerRestartLease) {
    const resident = this.#runners.get(lease.sessionId)?.runner;
    return reconcileSharedAntigravityRestart(this.host.dataDir, lease, resident, this.#shared);
  }

  async restartWorker(request: WorkerRestartRequest, beforeDispatch: () => void) {
    const { sessionId, workspaceId } = request;
    const reject = (reason: string) => ({
      accepted: false,
      controlOutcome: "not-dispatched" as const,
      reason,
    });
    if (
      request.runtimeBootId !== this.host.runtimeBootId ||
      !request.experimentalEnabled ||
      !this.acpEnabled
    )
      return reject("stale-or-disabled-control");
    const record = this.#runners.get(sessionId);
    if (record?.binding?.storageScope !== "shared-slot" || !record.runner.connected)
      return reject("worker-restart-user-only");
    if (record.workspaceId !== workspaceId) return reject("workspace-not-allowed");
    if (managedSessionHasUnknownCommands(this.host.dataDir, sessionId))
      return reject("control-outcome-unconfirmed");
    await this.#checkWritable(true, true);
    return restartSharedAntigravityWorker(this.host.dataDir, request, record, () => {
      if (
        !this.acpEnabled ||
        this.#deletion.active(sessionId) ||
        this.#runners.get(sessionId) !== record ||
        this.host.launchRevision?.() !== record.launchRevision
      )
        throw new AcpUndispatchedError("stale-or-disabled-control");
      this.#targets.verifyBinding(sessionId, record);
      if (
        this.#dispatchStore.version(record.nativeId, false, record.binding).cliDatabaseIdentity !==
        record.idleCliVersion.cliDatabaseIdentity
      )
        throw new AcpUndispatchedError("session-open-elsewhere");
      beforeDispatch();
    });
  }

  workerAssignment(id: string) {
    return this.#targets.workerAssignment(id, async (capture) =>
      this.workerRefusal(id, await this.#live(id, false, false, capture)),
    );
  }

  canStopUnboundTurn(id: string, live: Record<string, unknown>) {
    if (live.runtimeBootId !== this.host.runtimeBootId || this.#deletion.active(id)) return false;
    return this.#targets.canStopUnboundTurn(id, live);
  }

  async workerRefusal(id: string, snapshot?: Record<string, unknown>) {
    if (!this.acpEnabled) return ANTIGRAVITY_ACP_DISABLED;
    const live = snapshot ?? (await this.live(id));
    return this.#targets.workerRefusal(id, live, (shared) =>
      this.#writerRefusal(false, shared, "eligibility"),
    );
  }

  workerReadSnapshot(sessionId: string, workspaceId: string, limit: number) {
    if (!this.acpEnabled) return;
    const record = this.#runners.get(sessionId);
    if (!record) {
      const verify = this.#targets.captureWorkerQueueBinding(sessionId, workspaceId);
      return (
        verify &&
        readAntigravityWorkerQueue(this.host, sessionId, workspaceId, () => {
          if (!this.acpEnabled || this.#deletion.active(sessionId))
            throw new AcpUndispatchedError("session-unavailable");
          verify();
        })
      );
    }
    if (record.workspaceId !== workspaceId) return;
    return readAntigravityWorkerSnapshot(this.host, record, sessionId, limit, {
      binding: () => {
        if (this.#deletion.active(sessionId)) throw new AcpUndispatchedError("session-unavailable");
        this.#targets.verifyBinding(sessionId, record);
      },
      source: () => {
        if (record.launchRevision !== this.host.launchRevision?.())
          throw new AcpUndispatchedError("session-unavailable");
        this.#targets.verifyWorkerRead(sessionId, record, this.#shared);
      },
    });
  }

  /** Read visible replies not yet persisted by ACP without starting a second transport. */
  async workerEvents(sessionId: string, limit: number): Promise<Record<string, unknown>[] | null> {
    try {
      return await this.#targets.read(sessionId, true, (target) => {
        const runner = readableRunner(target.residentRead ?? this.#runners.get(sessionId), target);
        const replies = runner?.recentWorkerReplies(limit);
        return replies?.length ? replies : null;
      });
    } catch {
      // An unavailable native projection can still have readable history.
      return null;
    }
  }

  async #runner(
    sessionId: string,
    operation: AntigravityControl["operation"],
    attachment?: ControlAttachment,
    settingsReadTarget?: AntigravityTarget,
  ): Promise<AntigravityRunnerRecord> {
    // A change of Project Agent tools takes effect by reconnecting between turns.
    const leadTools = this.leadCapable(sessionId)
      ? ((await this.#leadEndpoint?.(sessionId).catch(() => null)) ?? null)
      : null;
    const leadUrl = leadTools?.url ?? null;
    if (this.#deletion.active(sessionId)) throw new AcpUndispatchedError("session-busy");
    let target = settingsReadTarget;
    let residentVersion: AntigravityTrajectoryVersion | undefined;
    if (operation === "send") {
      // Reuse the result of preflight. A resident invalidated while awaiting lead tools
      // needs a fresh directory proof before we can reconnect or send.
      target = attachment?.target;
      const resident = attachment?.target.residentSend;
      if (resident) {
        if (resident.leadUrl === leadUrl && this.#targets.canReuseForSend(sessionId, resident)) {
          residentVersion = this.#residentSendVersion(resident);
        }
        if (!residentVersion) target = await this.#targets.lookup(sessionId, false, "send-reload");
      }
    }
    target ??= await this.#targets.lookup(
      sessionId,
      operation === "stop" || operation === "approve",
    );
    const { nativeId } = target;
    const cached = this.#runners.get(sessionId);
    const runner = settingsReadTarget
      ? readableRunner(cached, target)
      : currentRunner(cached, target);
    const current = runner?.snapshot();
    if (
      attachment &&
      (!sameTarget(attachment.target, target) ||
        (attachment.scopedSettings && runner
          ? !runner.acceptsSettingsRevision(attachment.expectedRevision)
          : (current?.revision ?? this.#inactiveRevision(sessionId, cached)) !==
            attachment.expectedRevision))
    )
      throw new Error("stale-or-disabled-control");
    if (cached && current) {
      const baseline = cached.idleCliVersion;
      const reattachCheck = operation === "send" ? "reattach-check" : undefined;
      const latest = current.sendEnabled
        ? (residentVersion ??
          this.#dispatchStore.version(nativeId, false, cached.binding, reattachCheck))
        : baseline;
      const sameDatabase = latest.cliDatabaseIdentity === baseline.cliDatabaseIdentity;
      const sameVersion = latest.cli === baseline.cli;
      if (reattachCheck && (!sameDatabase || !sameVersion))
        traceAntigravityStoreCheck(baseline, latest, reattachCheck);
      if (!sameVersion) cached.reloadBeforeNextTurn = true;
      // Ordinary WAL/DB updates need a history reload before a turn, not before settings.
      const reloadForTurn =
        operation !== "settings" &&
        (cached.leadUrl !== leadUrl ||
          cached.reloadBeforeNextTurn ||
          (operation === "send" && cached.launchRevision !== this.host.launchRevision?.()));
      if (current.status !== "idle" || (sameDatabase && !reloadForTurn)) return cached;
    }
    if (this.#deletion.active(sessionId)) throw new AcpUndispatchedError("session-busy");
    const pending = this.#runnerFlights.get(sessionId);
    if (pending) return pending;
    const initialRevision = this.#inactiveRevision(sessionId, cached);
    if (cached) {
      this.#retiredRevisions.set(sessionId, initialRevision - 1);
      this.#runners.delete(sessionId);
    }
    const flight = (async () => {
      if (cached?.binding?.storageScope === "shared-slot") await cached.runner.closeShared();
      else cached?.runner.close();
      return this.#connectRunner(sessionId, target, initialRevision, leadTools);
    })();
    this.#runnerFlights.set(sessionId, flight);
    try {
      const record = await flight;
      if (attachment) attachment.opened = record;
      return record;
    } finally {
      if (this.#runnerFlights.get(sessionId) === flight) this.#runnerFlights.delete(sessionId);
    }
  }
  #residentSendVersion(resident: AntigravityRunnerRecord) {
    const baseline = resident.idleCliVersion;
    if (!resident.runner.snapshot().sendEnabled) return baseline;
    try {
      const version = this.#dispatchStore.version(
        resident.nativeId,
        false,
        resident.binding,
        "dispatch-check",
      );
      if (
        version.cliDatabaseIdentity === baseline.cliDatabaseIdentity &&
        version.cli === baseline.cli
      )
        return version;
      traceAntigravityStoreCheck(baseline, version, "dispatch-check");
    } catch {
      // Without the resident's file evidence, resolve the target through the native list again.
    }
  }

  #inactiveRevision(sessionId: string, cached?: AntigravityRunnerRecord): number {
    const last = cached?.runner.snapshot().revision ?? this.#retiredRevisions.get(sessionId);
    return Number.isSafeInteger(last) ? Number(last) + 1 : this.#initialRevision;
  }
  async #connectRunner(
    sessionId: string,
    target: LookupTarget,
    initialRevision: number,
    leadTools: LeadToolRegistration | null,
  ): Promise<AntigravityRunnerRecord> {
    const {
      nativeId,
      workspaceId,
      workspace,
      registeredWorkspace,
      catalogWorkspace,
      attachmentVersion,
    } = target;
    const launchRevision = this.host.launchRevision?.();
    const { binding } = target;
    const shared = binding?.storageScope === "shared-slot";
    const executable = this.host.sessions.antigravityControlExecutable();
    const { version, verify } = await this.#dispatchStore.admitPrompt(nativeId, false, binding);
    if (attachmentVersion) traceAntigravityStoreCheck(attachmentVersion, version, "dispatch-check");
    if (
      attachmentVersion &&
      (attachmentVersion.cliDatabaseIdentity !== version.cliDatabaseIdentity ||
        attachmentVersion.cli !== version.cli)
    )
      throw new AcpUndispatchedError("session-open-elsewhere");
    const verifyAttachment = () => {
      this.#targets.verifyBinding(sessionId, target);
      if (this.host.launchRevision?.() !== launchRevision)
        throw new AcpUndispatchedError("stale-or-disabled-control");
      const current = this.#dispatchStore.version(nativeId, false, binding, "dispatch-check");
      // Resume can change the database's contents, but must stay on the same file.
      if (current.cliDatabaseIdentity !== version.cliDatabaseIdentity) {
        traceAntigravityStoreCheck(version, current, "dispatch-check");
        throw new AcpUndispatchedError("session-open-elsewhere");
      }
      return current;
    };
    let record: AntigravityRunnerRecord | undefined;
    const { runner, lease } = await connectAntigravityWithLease(
      this.host.dataDir,
      target.binding?.sessionId,
      verifyAttachment,
      executable,
      workspace,
      nativeId,
      { ...process.env, ...this.host.environment },
      (type, payload, live) => {
        const current = { ...live, sessionId, runtimeBootId: this.host.runtimeBootId, workspaceId };
        const eventPayload = isObject(payload.live) ? { ...payload, live: current } : payload;
        this.host.publishConversationEvent?.(sessionId, type, eventPayload, current);
      },
      shared
        ? undefined
        : async () => {
            const replay = await this.host.sessions
              .antigravityReadHandoff(nativeId)
              .catch((error) => {
                // If the App appeared mid-turn, the resident reply is still usable.
                if (error instanceof Error && error.message === "session-open-elsewhere") return;
                throw error;
              });
            if (!replay) return;
            const events = replay.messages;
            if (events.length > 100_000)
              throw new Error("Antigravity history recovery limit exceeded");
            let bytes = 0;
            const items = events.map((event) => {
              const item = {
                ...event,
                turn_id: event.turn_id ?? event.id,
                ephemeral: false,
              };
              bytes += Buffer.byteLength(JSON.stringify(item));
              return item;
            });
            if (bytes > 16 * 1024 * 1024)
              throw new Error("Antigravity history recovery limit exceeded");
            return items;
          },
      initialRevision,
      this.host.observeTurn(sessionId),
      {
        launchRevision: this.host.launchRevision,
        shared: shared ? this.#shared.connection(executable, binding) : undefined,
        leadTools: leadTools ?? undefined,
        config: this.#settings.saved(nativeId),
        confirmSettings: true,
        verifyManagedWrite: target.binding
          ? (operation) => {
              verifyAttachment();
              if (operation === "attach") verify();
            }
          : undefined,
        canRetireForLogin: () =>
          this.#runners.get(sessionId) === record &&
          record !== undefined &&
          !managedSessionHasPendingCommands(this.host.dataDir, sessionId) &&
          this.#dispatchStore.version(nativeId, false, binding).cliDatabaseIdentity ===
            record.idleCliVersion.cliDatabaseIdentity,
        onNativeMode: (mode) => this.#saveNativeMode(record, mode),
        onIdle: () => {
          if (record) this.#rememberIdleVersion(record);
        },
        beforeAttach: async () => {
          await this.#checkWritable(true, shared);
          verifyAttachment();
          verify();
        },
        beforeConfigure: async () => {
          await this.#checkWritable(true, shared);
          verifyAttachment();
        },
      },
    );
    try {
      await this.#checkWritable(true, shared);
      const idleCliVersion = verifyAttachment();
      record = {
        nativeId,
        workspaceId,
        workspace,
        registeredWorkspace,
        catalogWorkspace,
        binding: target.binding,
        lease,
        runner,
        leadUrl: leadTools?.url ?? null,
        idleCliVersion,
        settingsScope: randomUUID(),
        launchRevision,
      };
      this.#settings.save(nativeId, runner.confirmedSettings);
      this.#runners.set(sessionId, record);
      this.#observeActivity(record);
      return record;
    } catch (error) {
      runner.close();
      throw error;
    }
  }

  #observeActivity(record: AntigravityRunnerRecord) {
    const { binding, runner } = record;
    const lease = runner.sharedLease;
    if (!binding || !lease || binding.slotId !== lease.slotId) return;
    const current = () =>
      this.acpEnabled &&
      runner.connected &&
      this.#runners.get(binding.sessionId) === record &&
      this.host.launchRevision?.() === record.launchRevision;
    runner.observeActivity(antigravityActivityWriter(this.host, binding, lease, current));
  }

  async #prepareControl(request: AntigravityControl) {
    if (!this.acpEnabled) throw new Error(ANTIGRAVITY_ACP_DISABLED);
    if (request.effort === null || request.serviceTier === null)
      throw new Error("unsupported-setting-clear");
    if (!request.experimentalEnabled || request.runtimeBootId !== this.host.runtimeBootId)
      throw new Error("stale-or-disabled-control");
    // Wait only for the replay already borrowing this session. Recheck the target before claim.
    if (request.operation === "send") await this.#targets.waitForIdleReplay(request.sessionId);
    if (managedSessionHasUnknownCommands(this.host.dataDir, request.sessionId))
      throw new Error("control-outcome-unconfirmed");
    const target =
      request.operation === "send"
        ? await this.#targets.lookup(request.sessionId, false, "send")
        : await this.#targets.lookup(request.sessionId, true);
    this.host.sessions.antigravityControlExecutable();
    const cached = this.#runners.get(request.sessionId);
    const runner = currentRunner(cached, target);
    const before = runner?.snapshot();
    const settings = request.operation === "settings";
    const scopedSettings = settings && request.expectedSettingsScope !== undefined;
    if (scopedSettings && (!runner || cached?.settingsScope !== request.expectedSettingsScope))
      throw new Error("stale-or-disabled-control");
    if (
      scopedSettings && runner
        ? !runner.acceptsSettingsRevision(request.expectedRevision)
        : (before?.revision ?? this.#inactiveRevision(request.sessionId, cached)) !==
          request.expectedRevision
    )
      throw new Error("stale-or-disabled-control");
    const writesIdleSession = request.operation === "send" || request.operation === "settings";
    if (!before) {
      if (!writesIdleSession) throw new Error("session-not-running");
      if (
        request.operation === "send" &&
        typeof request.text !== "string" &&
        !request.input?.length
      )
        throw new Error("missing-text");
    }
    const attachment: ControlAttachment = {
      target,
      expectedRevision: request.expectedRevision,
      scopedSettings,
    };
    const record = await this.#runner(request.sessionId, request.operation, attachment);
    const live = record.runner.snapshot();
    // Only the caller that opened this idle transport can adopt its startup revisions.
    const opened =
      writesIdleSession &&
      (!settings || !before) &&
      attachment.opened === record &&
      live.status === "idle";
    if (
      !sameTarget(target, record) ||
      this.#runners.get(request.sessionId) !== record ||
      (scopedSettings && request.expectedSettingsScope !== record.settingsScope) ||
      typeof live.revision !== "number" ||
      (!opened &&
        (scopedSettings
          ? !record.runner.acceptsSettingsRevision(request.expectedRevision)
          : request.expectedRevision !== live.revision))
    )
      throw new Error("stale-or-disabled-control");
    return { record, live, opened, revision: live.revision };
  }

  // Keep user controls on this path so a new attachment can distinguish another control's
  // revision from the revisions produced by startup alone.
  async #executeControl(
    request: AntigravityControl,
    fingerprint: string,
    beforeNativeDispatch: (() => void) | undefined,
    restrictNativePolicy: boolean,
    queued?: QueuedAcpDispatch,
  ) {
    const runtimeBootId = this.host.runtimeBootId;
    const started = performance.now();
    let prepared;
    try {
      prepared = await this.#prepareControl(request);
    } catch (error) {
      return {
        accepted: false,
        completed: false,
        sessionId: request.sessionId,
        controlOutcome: "not-dispatched",
        ...antigravityControlFailure(error, request.operation, true, started),
        requestId: request.requestId,
        runtimeBootId,
      };
    }
    const { record, live, opened, revision } = prepared;
    if (activityBlocks(live, request.operation))
      return this.host.compactingRejection(request, runtimeBootId);
    const leaseIdentity = recoveryIdentity(record);
    const claimed = traceAntigravityCommandClaim(() =>
      claimManagedCommand(
        this.host.dataDir,
        request.requestId,
        request.sessionId,
        fingerprint,
        request.deviceId ?? null,
        {
          operation: request.operation,
          workspaceId: this.host.store.sessions.get(request.sessionId)?.workspace_id ?? null,
          runtimeBootId,
          expectedRevision: request.expectedRevision,
          turnId: request.turnId ?? null,
          nativeRequestId: request.approvalId ?? null,
          executionMode: "antigravity-acp-managed",
          nativeId: record.nativeId,
          ...(leaseIdentity && {
            agyLease: {
              bindingHostId: leaseIdentity.bindingHostId,
              slotId: leaseIdentity.slotId,
              leaseEpoch: leaseIdentity.leaseEpoch,
            },
          }),
          ...(request.historyInputHash ? { historyInputHash: request.historyInputHash } : {}),
        },
      ),
    );
    if (claimed) return claimed;
    let finishReport!: (accepted: boolean) => void;
    const sendAccepted = new Promise<boolean>((resolve) => {
      finishReport = resolve;
    });
    let dispatched = false;
    let settingsReadbackFailed = false;
    const writeRevision = () => {
      const now = record.runner.snapshot();
      const settings = request.operation === "settings";
      if (
        this.#runners.get(request.sessionId) !== record ||
        !record.runner.connected ||
        typeof now.revision !== "number" ||
        (opened &&
          (record.controlStarted ||
            now.status !== "idle" ||
            (settings && !record.runner.acceptsSettingsRevision(revision)))) ||
        (settings &&
          !opened &&
          (request.expectedSettingsScope !== undefined
            ? !record.runner.acceptsSettingsRevision(request.expectedRevision)
            : request.expectedRevision !== now.revision))
      )
        throw new AcpUndispatchedError("stale-or-disabled-control");
      record.controlStarted = true;
      return opened || settings ? now.revision : revision;
    };
    const verifyDispatchTarget = () => {
      if (!this.acpEnabled) throw new Error("session-unavailable");
      if (this.#deletion.active(request.sessionId)) throw new Error("session-busy");
      if (this.#runners.get(request.sessionId) !== record)
        throw new Error("stale-or-disabled-control");
      if (request.operation === "send" || record.binding) {
        this.#targets.verifyBinding(request.sessionId, record);
        if (record.launchRevision !== this.host.launchRevision?.())
          throw new AcpUndispatchedError("stale-or-disabled-control");
        if (record.binding) {
          const current = this.#dispatchStore.version(
            record.nativeId,
            false,
            record.binding,
            "dispatch-check",
          );
          if (current.cliDatabaseIdentity !== record.idleCliVersion.cliDatabaseIdentity) {
            traceAntigravityStoreCheck(record.idleCliVersion, current, "dispatch-check");
            throw new AcpUndispatchedError("session-open-elsewhere");
          }
        }
      }
    };
    const beforeDispatch = () => {
      assertActivityAllows(record.runner.snapshot(), request.operation);
      assertAntigravityBeforeWrite(() => {
        verifyDispatchTarget();
        if (request.operation === "send" || request.operation === "settings")
          this.#settings.saved(record.nativeId);
        queued?.verify(request.input ?? []);
        beforeNativeDispatch?.();
      });
      record.controlStarted = true;
      if (!dispatched) dispatchManagedCommand(this.host.dataDir, request.requestId);
      dispatched = true;
    };
    try {
      if (request.operation === "send") {
        if (restrictNativePolicy) requireInteractiveMode(record.runner);
        const { version, verify } = await this.#dispatchStore.admitPrompt(
          record.nativeId,
          false,
          record.binding,
        );
        traceAntigravityStoreCheck(record.idleCliVersion, version, "dispatch-check");
        if (
          record.idleCliVersion.cli !== version.cli ||
          record.idleCliVersion.cliDatabaseIdentity !== version.cliDatabaseIdentity
        )
          throw new AcpUndispatchedError("session-open-elsewhere");
        const retirement = record.runner.retirementRefusal(revision, () =>
          assertAntigravityBeforeWrite(() => {
            verifyDispatchTarget();
            beforeNativeDispatch?.();
          }),
        );
        if (retirement) throw retirement;
        const prepare = prepareAcpPrompt(this.host, request, queued);
        const prompt = request.input?.length
          ? await prepare(record.runner.client.compatibility?.promptAttachments)
          : request.text;
        if (prompt === undefined) throw new Error("missing-text");
        await record.runner.send(
          prompt,
          writeRevision(),
          () => {
            verify();
            if (restrictNativePolicy) requireInteractiveMode(record.runner);
            beforeDispatch();
          },
          {
            requestId: request.requestId,
            accepted: sendAccepted,
            queued,
            onNativeUserMessage: (id) =>
              anchorWorkerReportMessage(this.host.dataDir, request.sessionId, request.requestId, {
                type: "native-message",
                id,
              }),
          },
        );
        void this.#observeDispatch(record);
      } else if (request.operation === "stop") {
        if (typeof request.turnId !== "string") throw new Error("missing-turn");
        await record.runner.stop(request.turnId, request.expectedRevision, beforeDispatch);
      } else if (request.operation === "approve") {
        if (
          request.approvalId === undefined ||
          typeof request.turnId !== "string" ||
          typeof request.decision !== "string"
        )
          throw new Error("missing-approval-decision");
        await this.#checkWritable(true, record.binding?.storageScope === "shared-slot");
        await record.runner.approve(
          String(request.approvalId),
          request.turnId,
          request.decision,
          request.expectedRevision,
          beforeDispatch,
        );
      } else if (request.operation === "settings") {
        const { version, verify } = await this.#dispatchStore.admitPrompt(
          record.nativeId,
          false,
          record.binding,
        );
        if (record.idleCliVersion.cliDatabaseIdentity !== version.cliDatabaseIdentity)
          throw new AcpUndispatchedError("session-open-elsewhere");
        if (record.idleCliVersion.cli !== version.cli) record.reloadBeforeNextTurn = true;
        const revision = writeRevision();
        if (request.expectedSettingsScope !== undefined) {
          if (!this.acpEnabled) throw new AcpUndispatchedError(ANTIGRAVITY_ACP_DISABLED);
          validateAntigravitySettings(
            { ...request, expectedRevision: revision },
            projectAntigravitySettings(record.runner),
            () => {
              if (restrictNativePolicy)
                throw new AcpUndispatchedError(REMOTE_ERROR_CODES.permissionDenied);
            },
          );
        } else if (
          request.permissionMode &&
          !antigravityChoices(record.runner.configOptions).permissionModes.some(
            ({ id }) => id === request.permissionMode,
          )
        )
          throw new Error(REMOTE_ERROR_CODES.unsupportedPermissionMode);
        const changes = {
          ...(typeof request.model === "string" ? { model: request.model } : {}),
          ...(typeof request.effort === "string" ? { thought_level: request.effort } : {}),
          ...(typeof request.permissionMode === "string" ? { mode: request.permissionMode } : {}),
        };
        try {
          await record.runner.setOptions(
            changes,
            revision,
            (id, value) => {
              verify();
              const summary = this.host.store.sessions.get(request.sessionId);
              const nativeRef = this.host.store.sessions.nativeRefHint(request.sessionId);
              if (
                summary?.workspace_id !== record.workspaceId ||
                (nativeRef && nativeRef !== record.nativeId)
              )
                throw new AcpUndispatchedError("stale-or-disabled-control");
              if (
                id === "mode" &&
                restrictNativePolicy &&
                antigravityPermissionRequiresFullAccess(value)
              )
                throw new AcpUndispatchedError(REMOTE_ERROR_CODES.permissionDenied);
              if (
                request.expectedSettingsScope !== undefined &&
                !antigravityOptionChoices(record.runner.configOptions, id).some(
                  (option) => option.id === value,
                )
              )
                throw new AcpUndispatchedError(
                  id === "mode"
                    ? REMOTE_ERROR_CODES.unsupportedPermissionMode
                    : id === "model"
                      ? REMOTE_ERROR_CODES.unsupportedModel
                      : REMOTE_ERROR_CODES.unsupportedEffort,
                );
              beforeDispatch();
            },
            opened || request.expectedSettingsScope !== undefined,
          );
        } catch (error) {
          if (dispatched && error instanceof AcpUndispatchedError) {
            settingsReadbackFailed = true;
            record.runner.close();
          }
          throw error;
        }
        this.#settings.save(record.nativeId, record.runner.confirmedSettings);
        this.#rememberIdleVersion(record);
      } else {
        throw new Error("control-unavailable");
      }
      const result = {
        accepted: true,
        // Antigravity confirms a setting when it is set; the next turn runs with it.
        completed: request.operation === "settings",
        ...(request.operation === "settings" ? { appliesTo: "next-turn" } : {}),
        sessionId: request.sessionId,
        requestId: request.requestId,
        runtimeBootId,
      };
      finishManagedCommand(this.host.dataDir, request.requestId, result);
      finishReport(true);
      return result;
    } catch (error) {
      finishReport(false);
      const outcomeUnknown =
        dispatched ||
        (!(error instanceof AcpUndispatchedError) &&
          record.runner.snapshot().status === "outcome-unknown");
      const result = {
        accepted: false,
        completed: false,
        sessionId: request.sessionId,
        controlOutcome: outcomeUnknown ? "unknown" : "not-dispatched",
        ...antigravityControlFailure(error, request.operation, !outcomeUnknown, started),
        requestId: request.requestId,
        runtimeBootId,
      };
      // A failed readback can follow native writes. Keep that receipt unknown, but the
      // next operation must reconnect and restore the last verified settings before it writes.
      if (!outcomeUnknown || settingsReadbackFailed)
        finishManagedCommand(this.host.dataDir, request.requestId, result);
      return result;
    }
  }

  /**
   * An Antigravity row of the catalog while AgentKib holds the session's ACP runner, as for
   * Devin: its turns run in the `antigravity` process AgentKib started, which quitting ends. A
   * turn waiting for a permission waits for the person, as a Codex approval does.
   */
  continuation<T extends { id: string }>(session: T): T {
    const live = this.#runners.get(session.id)?.runner.snapshot();
    if (!live) return session;
    const status =
      live.status === "running"
        ? "running"
        : live.status === "waiting-approval"
          ? "awaiting-approval"
          : live.status === "outcome-unknown"
            ? "outcome-unknown"
            : "idle";
    return {
      ...session,
      continuation: {
        status,
        executionLocation: "agentkib",
        ownershipReason: null,
        reason:
          status === "outcome-unknown"
            ? "control-outcome-unconfirmed"
            : typeof live.reason === "string"
              ? live.reason
              : null,
      },
    };
  }
}

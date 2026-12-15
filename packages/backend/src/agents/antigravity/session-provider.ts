import {
  antigravityPermissionRequiresFullAccess,
  REMOTE_ERROR_CODES,
} from "@agentkib/runtime-protocol";
import type { SerialDispatchAuthority } from "../../sessions/serial-session-queue";
import { antigravityChoices, antigravityOptionChoices } from "./antigravity-config-options";
import { AntigravityLocalStore } from "./antigravity-local-store";
import { withPersonStop } from "../../sessions/person-stop";
import { createHash, randomUUID } from "node:crypto";
import { antigravityCreateSchema } from "./create-schema";
import { acpPromptInput, type AcpPromptAttachmentSupport } from "../../acp-prompt-attachments";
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
  managedSessionHasPendingCommands,
  replayManagedCommand,
  type ManagedDispatchCheck,
} from "../../managed-ledger";
import { canonicalize } from "../../paths";
import { activityBlocks, assertActivityAllows } from "../../session-activity";
import {
  sessionResultProjectors,
  type SessionProviderRequest,
  type SessionProviderResponse,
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
import { acquireAntigravitySessionLease, AntigravitySessionLease } from "./session-lease";
import { projectAntigravityQuery } from "./control-capabilities";
import { AntigravityListRecovery } from "./list-recovery";
import { AntigravityBindingDeletion } from "./binding-deletion";
import { AntigravitySessionSettings } from "./session-settings-store";
import {
  AntigravityOptions,
  antigravitySettingsState,
  projectAntigravitySettings,
} from "./session-options";
import type { AntigravityReservedSend } from "./shared-process";
import { AntigravitySharedBindings } from "./shared-binding";
import { antigravityWorkerDispatch } from "./admission-trace";
import { AntigravityAttachmentLifecycle, type ControlAttachment } from "./attachment-lifecycle";
import { isRecord } from "./antigravity-frame-value";
import type {
  AntigravityControl,
  AntigravityExecutor,
  AntigravitySessionHost,
} from "./session-host";
import {
  antigravityUpgradeFrozen,
  antigravityWorkSlot,
  dispatchAntigravityFirstPrompt,
  freezeAntigravityUpgrade,
  recordAntigravityPreflightRefusal,
} from "./upgrade-handoff";
import {
  antigravityWriteGuard,
  hasPendingAntigravityMaintenance,
  hasPendingAntigravityRecovery,
  recoverColdAntigravityHistory,
} from "./recovery-progress";
import { AntigravityReadmissionPending, hasAntigravityWriteConflict } from "./upgrade-work";
import { antigravityPromptAdmission, hasUnconfirmedAntigravityClose } from "./recovery-attachment";
import {
  AntigravityTargets,
  currentRunner,
  readableRunner,
  sameTarget,
  type AntigravityRunnerRecord,
  type AntigravityTarget,
} from "./session-target";

function requireInteractiveMode(runner: AntigravityManagedRunner): void {
  if (antigravityPermissionRequiresFullAccess(runner.option("mode")))
    throw new AcpUndispatchedError(REMOTE_ERROR_CODES.permissionDenied);
}

export class AntigravitySessionProvider implements AntigravityExecutor, TypedSessionProvider {
  readonly agent = "antigravity" as const;
  readonly createOperation = "antigravity-create";
  readonly validateControl: typeof validateAntigravityControl = (request, context) =>
    this.acpEnabled ? validateAntigravityControl(request, context) : { available: false };
  readonly typed = this;
  readonly #acpEnabled: boolean;
  readonly #initialRevision: number;
  readonly #store: AntigravityLocalStore;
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
  readonly #attachments: AntigravityAttachmentLifecycle;
  #unobserveRoles: () => void;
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
        Number(
          this.#attachments.get(id)?.runner.snapshot().revision ??
            this.#attachments.inactiveRevision(id),
        ),
      busy: (id) => this.#attachments.attaching(id) || this.#runnerBusyForDeletion(id),
      trajectory: (id, binding) => this.#trajectoryVersion(id, false, binding),
      withSlotCustody: (slotId, nativeId, run) =>
        this.#shared
          .connection(host.sessions.antigravityControlExecutable())
          ?.owner.withDeletionCustody(slotId, nativeId, run),
      runner: (id) => this.#attachments.get(id),
      forgetRunner: (id, record) => this.#attachments.retire(id, record),
    });
    this.#acpEnabled = antigravityAcpEnabled(host.environment);
    this.#initialRevision =
      2 ** 52 + createHash("sha256").update(host.runtimeBootId).digest().readUIntBE(0, 6);
    this.#store = new AntigravityLocalStore(host.environment);
    this.#targets = new AntigravityTargets(host, {
      enabled: () => this.acpEnabled,
      runner: (id) => this.#attachments.get(id),
      checkWritable: (binding) =>
        this.#checkWritable(false, binding?.storageScope === "shared-slot"),
      checkTrajectory: (nativeId, binding) => this.#trajectoryVersion(nativeId, false, binding),
    });
    this.#attachments = new AntigravityAttachmentLifecycle(host, {
      initialRevision: this.#initialRevision,
      targets: this.#targets,
      settings: this.#settings,
      shared: this.#shared,
      deleting: (id) => this.#deletion.active(id),
      leadCapable: (id) => this.leadCapable(id),
      leadEndpoint: () => this.#leadEndpoint,
      checkWritable: (fresh, shared) => this.#checkWritable(fresh, shared),
      canOpenForWrite: () => this.#canOpenForWrite(),
      trajectoryVersion: (nativeId, creating, binding) =>
        this.#trajectoryVersion(nativeId, creating, binding),
    });
    host.sessions.setAntigravityHistoryRecovery(
      recoverColdAntigravityHistory(host, {
        blocked: (id) =>
          !this.#canOpenForWrite() ||
          this.#deletion.active(id) ||
          this.#attachments.attaching(id) ||
          !!this.#attachments.get(id)?.runner.connected ||
          host.queueHasWork(id),
        writable: () => this.#checkWritable(true, true),
      }),
      (binding) => {
        if (hasPendingAntigravityRecovery(host, { binding }))
          throw new AcpUndispatchedError("control-outcome-unconfirmed");
      },
      host.runtimeBootId,
    );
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
      this.#attachments.get(id)?.runner.invalidateSettingsScope(),
    );
  }
  prepareUpgrade(): void {
    freezeAntigravityUpgrade(this.host, this.#attachments.values(), (record) =>
      this.#targets.verifyBinding(record.binding!.sessionId, record),
    );
  }

  close(): Promise<void> {
    this.#closed = true;
    this.#listRecovery.close();
    this.#unobserveRoles();
    this.#options.close();
    return this.#attachments.close();
  }

  *runningSessionIds(inspect?: (id: string, turnId: string) => void): Iterable<string> {
    for (const [id, { runner }] of this.#attachments.entries()) {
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
    const runner = this.#attachments.get(id)?.runner;
    return !!runner?.connected && runner.snapshot().sendEnabled !== true;
  }

  managedDelete(value: unknown) {
    return this.#deletion.delete(value);
  }

  blocksQueueAdd(id: string): boolean {
    return antigravityUpgradeFrozen(this.host) || this.#deletion.blocksQueueAdd(id);
  }

  async control(
    value: Record<string, unknown>,
    beforeNativeDispatch?: ManagedDispatchCheck,
    restrictNativePolicy = false,
    // Only scheduler calls may translate host capacity into queue backoff.
    authorize?: SerialDispatchAuthority,
    authorizeDirect?: ManagedDispatchCheck,
  ) {
    const admit = () =>
      this.host.admitControl(value, (request, fingerprint) =>
        this.#executeControl(
          request,
          fingerprint,
          beforeNativeDispatch,
          restrictNativePolicy,
          authorize,
          authorizeDirect,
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

  sendDirect(
    value: Record<string, unknown>,
    guard: ManagedDispatchCheck | undefined,
    restrictNativePolicy: boolean,
    traceWorker: boolean,
  ) {
    const dispatch = (check?: ManagedDispatchCheck) =>
      this.control(value, check, restrictNativePolicy, undefined, guard);
    return traceWorker && guard ? antigravityWorkerDispatch(dispatch, guard) : dispatch(guard);
  }

  updateSettings(value: Record<string, unknown>) {
    return this.control(value);
  }

  /** A session's effective ACP options, including the confirmed choices for the next load. */
  async settingsState(value: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = typeof value.sessionId === "string" ? value.sessionId : "";
    let record: AntigravityRunnerRecord;
    try {
      record = await this.#targets.readSettings(sessionId, (target) =>
        this.#attachments.runner(sessionId, "settings", undefined, target),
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
    return antigravitySettingsState(record, sessionId, this.host.runtimeBootId);
  }

  /** Project Agent summaries may observe a connection, but should never open one. */
  workerSettingsObservation(sessionId: string): Promise<Record<string, unknown>> {
    return this.#targets.read(sessionId, false, (target) => {
      const runner = readableRunner(
        target.residentRead ?? this.#attachments.get(sessionId),
        target,
      );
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
    if (!this.#canOpenForWrite())
      return result("not-dispatched", { reason: ANTIGRAVITY_ACP_DISABLED });
    if (
      request.requireInteractivePermission &&
      antigravityPermissionRequiresFullAccess(request.permissionMode)
    )
      return result("not-dispatched", { reason: REMOTE_ERROR_CODES.permissionDenied });

    const useShared = this.#shared.supportsCreate;
    const deadline = performance.now() + 20_000;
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
          const eventPayload = isRecord(payload.live) ? { ...payload, live: current } : payload;
          this.host.publishConversationEvent?.(created, type, eventPayload, current);
        },
        undefined,
        this.#initialRevision,
        undefined,
        {
          create: true,
          creationAdmission: { requestId: request.requestId, deadline },
          shared,
          config,
          confirmSettings: true,
          canRetireForLogin: (current) =>
            registered &&
            created !== null &&
            !managedSessionHasPendingCommands(this.host.dataDir, created) &&
            this.#trajectoryVersion(current.sessionId, false, record?.binding)
              .cliDatabaseIdentity === record?.idleCliVersion.cliDatabaseIdentity,
          onNativeMode: (mode) => this.#attachments.saveNativeMode(record, mode),
          onIdle: () => {
            if (record) this.#targets.rememberIdleVersion(record);
          },
          launchRevision: this.host.launchRevision,
          beforeAttach: () => this.#checkWritable(true, useShared),
          verifyManagedWrite: useShared
            ? () => {
                if (
                  !this.#canOpenForWrite() ||
                  this.host.launchRevision?.() !== launchRevision ||
                  canonicalize(this.host.store.workspacePath(request.workspaceId)) !== workspace
                )
                  throw new AcpUndispatchedError("stale-or-disabled-control");
              }
            : undefined,
          beforeConfigure: async (id) => {
            await this.#checkWritable(true, useShared);
            if (!useShared) this.#trajectoryVersion(id, true);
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
      const { version, verify } = await this.#promptAdmission(nativeId, !binding, binding);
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
      if (created) this.#attachments.register(created, record);
      this.#settings.save(nativeId, runner.confirmedSettings);
      const sharedLease = runner.sharedLease;
      const verifyFirstPrompt = () => {
        verify();
        if (request.requireInteractivePermission) requireInteractiveMode(runner!);
        if (!this.#canOpenForWrite() || this.host.launchRevision?.() !== launchRevision)
          throw new AcpUndispatchedError("session-unavailable");
        if (binding) this.#targets.verifyBinding(binding.sessionId, record!);
      };
      await runner.send(
        request.prompt,
        Number(runner.snapshot().revision),
        () => {
          verifyFirstPrompt();
          this.#settings.saved(nativeId);
          dispatchAntigravityFirstPrompt(this.host, request, record!, fingerprint);
          dispatched = true;
        },
        binding && sharedLease
          ? {
              requestId: request.requestId,
              accepted: firstSend,
              writeGuard: antigravityWriteGuard(
                this.host,
                binding,
                sharedLease,
                verifyFirstPrompt,
                {
                  deadline,
                  ownCommand: {
                    requestId: request.requestId,
                    fingerprint,
                    deviceId: request.deviceId,
                    lease: sharedLease,
                    operation: "create",
                  },
                },
              ),
            }
          : undefined,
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
      this.#attachments.register(created, record);
      registered = true;
      settleFirstSend(true);
      const outcome = result("accepted", { sessionId: created });
      finishManagedCommand(this.host.dataDir, request.requestId, outcome);
      return outcome;
    } catch (error) {
      if (!dispatched || (created !== null && error instanceof AcpUndispatchedError)) {
        const reason =
          created && error instanceof AcpUndispatchedError && error.reason === "operation-busy"
            ? REMOTE_ERROR_CODES.sessionBusy
            : error instanceof Error
              ? error.message
              : "control-preflight-rejected";
        const outcome = result("not-dispatched", {
          reason,
          ...(created && { sessionId: created }),
        });
        finishManagedCommand(this.host.dataDir, request.requestId, outcome);
        return outcome;
      }
      return result("unknown", { reason: "control-outcome-unconfirmed" });
    } finally {
      if (!registered) {
        settleFirstSend(false);
        if (created) this.#attachments.forget(created, record);
        if (runner?.sharedLease) {
          // If the final gate rejected the write, its authority is also needed to close.
          // In particular a refusal due to lost ownership cannot justify a cleanup frame.
          const current = record;
          const binding = current?.binding;
          if (!binding) await runner.closeShared().catch(() => undefined);
          else {
            const lease = runner.sharedLease;
            await runner
              .closeShared(
                undefined,
                undefined,
                antigravityWriteGuard(
                  this.host,
                  binding,
                  lease,
                  () => {
                    if (!this.#canOpenForWrite() || launchRevision !== this.host.launchRevision?.())
                      throw new AcpUndispatchedError("session-unavailable");
                    this.#targets.verifyBinding(binding.sessionId, current);
                  },
                  { deadline },
                ),
              )
              .catch(() => undefined);
          }
        } else runner?.close();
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
        if (isRecord(result) && result.accepted === true)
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
        const cached = target.residentRead ?? this.#attachments.get(sessionId);
        const unknown =
          cached?.runner.snapshot().status === "outcome-unknown" ||
          hasUnconfirmedAntigravityClose(cached) ||
          (target.binding && hasPendingAntigravityMaintenance(this.host, target.binding)) ||
          hasAntigravityWriteConflict(this.host, target, sessionId);
        const current = readableRunner(cached, target);
        const snapshot = current?.snapshot() ?? {
          executionMode: "acp-managed",
          status: "idle",
          revision: this.#attachments.inactiveRevision(sessionId, cached),
          turnId: null,
          sendEnabled: true,
          stopEnabled: false,
          approvals: [],
          reason: null,
        };
        const promptAttachments =
          attachments && !unknown && snapshot.status === "idle" && snapshot.sendEnabled === true
            ? current
              ? current.client.compatibility?.promptAttachments
              : await this.#options.probeAttachments(executable, Boolean(target.binding?.slotId))
            : undefined;
        return {
          ...snapshot,
          ...(promptAttachments && { promptAttachments }),
          ...(supervision && !unknown ? current?.workerObservation() : undefined),
          ...(unknown
            ? {
                status: "outcome-unknown",
                sendEnabled: false,
                stopEnabled: false,
                reason: "control-outcome-unconfirmed",
              }
            : {}),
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

  #canOpenForWrite() {
    return this.acpEnabled && !antigravityUpgradeFrozen(this.host);
  }

  #writerRefusal(fresh: boolean, shared = false) {
    const writer = this.host.sessions.antigravityWriter;
    return shared ? writer.sharedRefusal(this.#shared.recoverableProcess) : writer.refusal(fresh);
  }

  async #checkWritable(fresh: boolean, shared = false) {
    if (!this.acpEnabled) throw new Error(ANTIGRAVITY_ACP_DISABLED);
    const refusal = await this.#writerRefusal(fresh, shared);
    if (!this.acpEnabled) throw new Error(ANTIGRAVITY_ACP_DISABLED);
    if (refusal) throw new Error(refusal);
  }

  #trajectoryVersion(nativeId: string, creating = false, binding?: AntigravityTarget["binding"]) {
    let version;
    try {
      version = (this.#shared.source(binding) ?? this.#store).trajectoryVersion(nativeId);
    } catch {
      throw new AcpUndispatchedError("session-unavailable");
    }
    if (version.appIde !== null) throw new AcpUndispatchedError("session-read-only");
    if (version.cli === null && !creating) throw new AcpUndispatchedError("session-unavailable");
    return version;
  }

  #promptAdmission(nativeId: string, creating = false, binding?: AntigravityTarget["binding"]) {
    return antigravityPromptAdmission(
      () => this.#checkWritable(true, binding?.storageScope === "shared-slot"),
      () => this.#trajectoryVersion(nativeId, creating, binding),
    );
  }

  async #observeDispatch(record: AntigravityRunnerRecord) {
    try {
      await this.#checkWritable(true, record.binding?.storageScope === "shared-slot");
      if (this.#store.trajectoryVersion(record.nativeId, false).appIde !== null)
        record.reloadBeforeNextTurn = true;
    } catch {
      // Input already went out. Keep its receipt and reload native history before another turn.
      record.reloadBeforeNextTurn = true;
    }
  }

  reconcileWorkerRestart(lease: WorkerRestartLease) {
    const resident = this.#attachments.get(lease.sessionId)?.runner;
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
    const record = this.#attachments.get(sessionId);
    if (record?.binding?.storageScope !== "shared-slot" || !record.runner.connected)
      return reject("worker-restart-user-only");
    if (record.workspaceId !== workspaceId) return reject("workspace-not-allowed");
    const restartBlocked = (exceptRequestId?: string) =>
      hasUnconfirmedAntigravityClose(record) ||
      hasAntigravityWriteConflict(this.host, record, sessionId, { exceptRequestId }) ||
      hasPendingAntigravityRecovery(this.host, record);
    if (restartBlocked()) return reject("control-outcome-unconfirmed");
    await this.#checkWritable(true, true);
    return restartSharedAntigravityWorker(this.host.dataDir, request, record, () => {
      if (restartBlocked(request.requestId))
        throw new AcpUndispatchedError("control-outcome-unconfirmed");
      if (
        !this.#canOpenForWrite() ||
        this.#deletion.active(sessionId) ||
        this.#attachments.get(sessionId) !== record ||
        this.host.launchRevision?.() !== record.launchRevision
      )
        throw new AcpUndispatchedError("stale-or-disabled-control");
      this.#targets.verifyBinding(sessionId, record);
      if (
        this.#trajectoryVersion(record.nativeId, false, record.binding).cliDatabaseIdentity !==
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
    return this.#targets.workerRefusal(id, live, (shared) => this.#writerRefusal(false, shared));
  }

  /** Read visible replies not yet persisted by ACP without starting a second transport. */
  async workerEvents(sessionId: string, limit: number): Promise<Record<string, unknown>[] | null> {
    try {
      return await this.#targets.read(sessionId, true, (target) => {
        const runner = readableRunner(
          target.residentRead ?? this.#attachments.get(sessionId),
          target,
        );
        const replies = runner?.recentWorkerReplies(limit);
        return replies?.length ? replies : null;
      });
    } catch {
      // An unavailable native projection can still have readable history.
      return null;
    }
  }

  async #prepareControl(
    request: AntigravityControl,
    hold: { reservation?: AntigravityReservedSend },
    authorize?: SerialDispatchAuthority,
    authorizeAttachment = authorize,
  ) {
    if (!this.acpEnabled) throw new Error(ANTIGRAVITY_ACP_DISABLED);
    if (request.effort === null || request.serviceTier === null)
      throw new Error("unsupported-setting-clear");
    if (!request.experimentalEnabled || request.runtimeBootId !== this.host.runtimeBootId)
      throw new Error("stale-or-disabled-control");
    // Wait only for the replay already borrowing this session. Recheck the target before claim.
    if (request.operation === "send") await this.#targets.waitForIdleReplay(request.sessionId);
    if (hasUnconfirmedAntigravityClose(this.#attachments.get(request.sessionId)))
      throw new Error("control-outcome-unconfirmed");
    const target =
      request.operation === "send"
        ? await this.#targets.lookup(request.sessionId, false, "send")
        : await this.#targets.lookup(request.sessionId, true);
    const writesIdleSession = request.operation === "send" || request.operation === "settings";
    if (hasAntigravityWriteConflict(this.host, target, request.sessionId))
      throw new AntigravityReadmissionPending();
    const executable = this.host.sessions.antigravityControlExecutable();
    if (
      writesIdleSession &&
      (antigravityUpgradeFrozen(this.host) ||
        (target.binding && hasPendingAntigravityMaintenance(this.host, target.binding)) ||
        (request.operation === "settings" && hasPendingAntigravityRecovery(this.host, target)))
    )
      throw new Error("control-outcome-unconfirmed");
    const cached = this.#attachments.get(request.sessionId);
    const runner = currentRunner(cached, target);
    const before = runner?.snapshot();
    const settings = request.operation === "settings";
    const scopedSettings = settings && request.expectedSettingsScope !== undefined;
    if (scopedSettings && (!runner || cached?.settingsScope !== request.expectedSettingsScope))
      throw new Error("stale-or-disabled-control");
    if (
      scopedSettings && runner
        ? !runner.acceptsSettingsRevision(request.expectedRevision)
        : (before?.revision ?? this.#attachments.inactiveRevision(request.sessionId, cached)) !==
          request.expectedRevision
    )
      throw new Error("stale-or-disabled-control");
    if (!before) {
      if (!writesIdleSession) throw new Error("session-not-running");
      if (
        request.operation === "send" &&
        typeof request.text !== "string" &&
        !request.input?.length
      )
        throw new Error("missing-text");
    }
    if (request.operation === "send" && target.binding?.storageScope === "shared-slot") {
      const shared = this.#shared.connection(executable, target.binding);
      if (!shared) throw new AcpUndispatchedError("session-unavailable");
      await this.#checkWritable(true, true);
      const verify = () => {
        authorize?.();
        this.#targets.verifyBinding(request.sessionId, target);
        if (!this.acpEnabled) throw new AcpUndispatchedError("session-unavailable");
        if (this.#deletion.active(request.sessionId))
          throw new AcpUndispatchedError("session-busy");
        if (antigravityUpgradeFrozen(this.host) || hasPendingAntigravityRecovery(this.host, target))
          throw new AntigravityReadmissionPending();
      };
      hold.reservation = await shared.owner.reserveSend(
        target.nativeId,
        shared.slotId,
        request.requestId,
        verify,
      );
    }
    const attachment: ControlAttachment = {
      target,
      reservation: hold.reservation,
      expectedRevision: request.expectedRevision,
      scopedSettings,
      authorize: authorizeAttachment,
    };
    const record = await this.#attachments.runner(request.sessionId, request.operation, attachment);
    const live = record.runner.snapshot();
    // Only the caller that opened this idle transport can adopt its startup revisions.
    const opened =
      writesIdleSession &&
      (!settings || !before) &&
      attachment.opened === record &&
      live.status === "idle";
    if (
      !sameTarget(target, record) ||
      this.#attachments.get(request.sessionId) !== record ||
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
    beforeNativeDispatch: ManagedDispatchCheck | undefined,
    restrictNativePolicy: boolean,
    authorize?: SerialDispatchAuthority,
    authorizeDirect?: ManagedDispatchCheck,
  ) {
    const hold: { reservation?: AntigravityReservedSend } = {};
    try {
      return await this.#executePreparedControl(
        request,
        fingerprint,
        beforeNativeDispatch,
        restrictNativePolicy,
        hold,
        authorize,
        authorizeDirect,
      );
    } finally {
      hold.reservation?.release();
    }
  }

  async #executePreparedControl(
    request: AntigravityControl,
    fingerprint: string,
    beforeNativeDispatch: ManagedDispatchCheck | undefined,
    restrictNativePolicy: boolean,
    hold: { reservation?: AntigravityReservedSend },
    authorize?: SerialDispatchAuthority,
    authorizeDirect?: ManagedDispatchCheck,
  ) {
    const runtimeBootId = this.host.runtimeBootId;
    let prepared;
    try {
      // The final dispatch hook can consume a scheduler permit.
      const revalidate =
        authorize ??
        authorizeDirect ??
        (request.operation === "settings" ? beforeNativeDispatch : undefined);
      prepared = await this.#prepareControl(
        request,
        hold,
        revalidate,
        revalidate ?? beforeNativeDispatch,
      );
    } catch (error) {
      const reason =
        error instanceof AcpUndispatchedError
          ? error.reason
          : error instanceof Error
            ? error.message
            : "control-preflight-rejected";
      const capacity = reason === REMOTE_ERROR_CODES.antigravityCapacityBusy;
      const result = {
        accepted: false,
        completed: false,
        sessionId: request.sessionId,
        controlOutcome: "not-dispatched",
        // The outer queue owns admission and retry. Its existing busy result backs off.
        reason: capacity && authorize ? "operation-busy" : reason,
        requestId: request.requestId,
        runtimeBootId,
      };
      if (
        capacity ||
        (request.operation === "send" && !authorize && reason === "control-outcome-unconfirmed")
      )
        return recordAntigravityPreflightRefusal(
          this.host,
          {
            ...request,
            workspaceId: this.host.store.sessions.get(request.sessionId)?.workspace_id ?? null,
          },
          fingerprint,
          result,
        );
      return result;
    }
    const { record, live, opened, revision } = prepared;
    if (activityBlocks(live, request.operation))
      return this.host.compactingRejection(request, runtimeBootId);
    const claimed = claimManagedCommand(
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
        ...antigravityWorkSlot(record),
        ...(request.historyInputHash ? { historyInputHash: request.historyInputHash } : {}),
      },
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
        this.#attachments.get(request.sessionId) !== record ||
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
    const beforeDispatch = () => {
      assertActivityAllows(record.runner.snapshot(), request.operation);
      try {
        if (!this.acpEnabled) throw new Error("session-unavailable");
        if (this.#deletion.active(request.sessionId)) throw new Error("session-busy");
        if (this.#attachments.get(request.sessionId) !== record)
          throw new Error("stale-or-disabled-control");
        if (request.operation === "send" || record.binding) {
          this.#targets.verifyBinding(request.sessionId, record);
          if (record.launchRevision !== this.host.launchRevision?.())
            throw new AcpUndispatchedError("stale-or-disabled-control");
          if (
            record.binding &&
            this.#trajectoryVersion(record.nativeId, false, record.binding).cliDatabaseIdentity !==
              record.idleCliVersion.cliDatabaseIdentity
          )
            throw new AcpUndispatchedError("session-open-elsewhere");
        }
        if (request.operation === "send" || request.operation === "settings") {
          if (
            antigravityUpgradeFrozen(this.host) ||
            hasPendingAntigravityRecovery(this.host, record)
          )
            throw new Error("control-outcome-unconfirmed");
          this.#settings.saved(record.nativeId);
        }
        beforeNativeDispatch?.();
      } catch (error) {
        throw new AcpUndispatchedError(
          error instanceof Error ? error.message : "control-preflight-rejected",
        );
      }
      record.controlStarted = true;
      if (!dispatched) dispatchManagedCommand(this.host.dataDir, request.requestId);
      dispatched = true;
    };
    const { binding, runner } = record;
    const lease = runner.sharedLease;
    let settingsFrameSubmitted = false;
    const nativeWrite = (
      operation: "send" | "stop" | "approve" | "settings",
      check?: ManagedDispatchCheck,
    ) =>
      binding?.storageScope === "shared-slot" && lease
        ? antigravityWriteGuard(
            this.host,
            binding,
            lease,
            (database) => {
              if (
                !this.#canOpenForWrite() ||
                this.#attachments.get(request.sessionId) !== record ||
                record.launchRevision !== this.host.launchRevision?.() ||
                this.#deletion.active(request.sessionId)
              )
                throw new AcpUndispatchedError("stale-or-disabled-control");
              this.#targets.verifyBinding(request.sessionId, record);
              if (
                this.#trajectoryVersion(record.nativeId, false, binding).cliDatabaseIdentity !==
                record.idleCliVersion.cliDatabaseIdentity
              )
                throw new AcpUndispatchedError("session-open-elsewhere");
              assertActivityAllows(runner.snapshot(), operation);
              check?.(database);
            },
            {
              ownCommand: {
                requestId: request.requestId,
                fingerprint,
                deviceId: request.deviceId ?? null,
                lease,
                operation,
              },
            },
          )
        : undefined;
    try {
      if (request.operation === "send") {
        if (restrictNativePolicy) requireInteractiveMode(record.runner);
        const prompt = request.input?.length
          ? await acpPromptInput(
              this.host.dataDir,
              request.text,
              request.input,
              record.runner.client.compatibility?.promptAttachments,
              this.host.environment,
            )
          : request.text;
        if (prompt === undefined) throw new Error("missing-text");
        const { version, verify } = await this.#promptAdmission(
          record.nativeId,
          false,
          record.binding,
        );
        if (
          record.idleCliVersion.cli !== version.cli ||
          record.idleCliVersion.cliDatabaseIdentity !== version.cliDatabaseIdentity
        )
          throw new AcpUndispatchedError("session-open-elsewhere");
        const writeGuard = nativeWrite("send", (database) => {
          (authorize ?? authorizeDirect)?.(database);
          if (antigravityUpgradeFrozen(this.host)) throw new AntigravityReadmissionPending();
          verify();
        });
        if (writeGuard) authorize?.holdPermitThroughWrite?.();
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
            reservation: hold.reservation,
            writeGuard,
            accepted: sendAccepted,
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
        await record.runner.stop(
          request.turnId,
          request.expectedRevision,
          beforeDispatch,
          nativeWrite("stop", beforeNativeDispatch),
        );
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
          nativeWrite("approve", beforeNativeDispatch),
        );
      } else if (request.operation === "settings") {
        const { version, verify } = await this.#promptAdmission(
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
        const guard = nativeWrite("settings", (database) => {
          if (antigravityUpgradeFrozen(this.host)) throw new AntigravityReadmissionPending();
          beforeNativeDispatch?.(database);
        });
        const settingsWriteGuard = guard && {
          ...guard,
          submit: (frame: () => void) =>
            guard.submit(() => {
              frame();
              settingsFrameSubmitted = true;
            }),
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
            settingsWriteGuard,
          );
        } catch (error) {
          if (
            (guard ? settingsFrameSubmitted : dispatched) &&
            error instanceof AcpUndispatchedError
          ) {
            settingsReadbackFailed = true;
            record.runner.close();
          }
          throw error;
        }
        this.#settings.save(record.nativeId, record.runner.confirmedSettings);
        this.#targets.rememberIdleVersion(record);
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
        (dispatched && !(error instanceof AcpUndispatchedError)) ||
        settingsReadbackFailed ||
        (!(error instanceof AcpUndispatchedError) &&
          record.runner.snapshot().status === "outcome-unknown");
      const result = {
        accepted: false,
        completed: false,
        sessionId: request.sessionId,
        controlOutcome: outcomeUnknown ? "unknown" : "not-dispatched",
        reason: error instanceof Error ? error.message : "control-preflight-rejected",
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
    const live = this.#attachments.get(session.id)?.runner.snapshot();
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

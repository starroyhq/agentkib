import { finishManagedCommandWithAuthority } from "../../managed/transition-commit";
import { scheduledControlAuthority } from "../../sessions/control-claim-observation";
import {
  antigravityNativePublisher,
  type AntigravityControl,
  type AntigravitySessionHost,
} from "./session-host";
import { readAntigravityWorkerState } from "./worker-read-snapshot";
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
import { antigravityCreateOutcome, claimAntigravityCreate } from "./create-first-write";
import {
  assertNoPendingAntigravityRepair,
  assertResidentRepairScope,
  residentAntigravitySendVersion,
  type RepairCheck,
  type ResidentRepair,
} from "./resident-repair";
import {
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
  dispatchManagedCommand,
  managedSessionHasUnknownCommands,
  managedSessionHasPendingCommands,
  replayManagedCommand,
} from "../../managed-ledger";
import { canonicalize } from "../../paths";
import { assertActivityAllows } from "../../session-activity";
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
import * as shallowSupport from "../../sessions/antigravity-shallow-support";
import { AcpUndispatchedError } from "./antigravity-acp";
import { AntigravityManagedRunner } from "./antigravity-managed-runner";
import { AntigravityAttachmentLifecycle } from "./attachment-lifecycle";
import {
  acquireAntigravitySessionLease,
  AntigravitySessionLease,
  connectAntigravityWithLease,
  recoverUnboundAntigravityHistory,
} from "./session-lease";
import { antigravityLiveState, projectAntigravityQuery } from "./control-capabilities";
import { AntigravityListRecovery } from "./list-recovery";
import { AntigravityBindingDeletion } from "./binding-deletion";
import { AntigravitySessionSettings } from "./session-settings-store";
import { AntigravityOptions, projectAntigravitySettings } from "./session-options";
import { traceAntigravityStoreCheck, type AntigravityAdmissionCheck } from "./admission-trace";
import { AntigravitySharedBindings } from "./shared-binding";
import { reconcileAntigravityReceipt } from "./recovery-ledger";
import { projectAntigravityCatalogContinuation } from "./shallow-catalog";
import {
  claimAntigravityControl,
  refuseAntigravityCompactingControl,
  refuseAntigravityControlPreflight,
  settleAntigravityControlRefusal,
} from "./control-command";
import {
  assertAntigravityControlAttachment,
  assertAntigravityIdleControl,
  assertAntigravityOrdinaryAttachment,
  assertAntigravityUpgradeAdmission,
} from "./upgrade-work";
import { settleAntigravityUpgradeRefusal } from "./upgrade-refusal";
import {
  recheckColdAntigravityWorker,
  type AntigravityWorkerRecheckArguments,
} from "./cold-worker-recovery";
import { recordAntigravityPromptTerminal } from "./prompt-terminal";
import {
  AntigravityTargets,
  currentRunner,
  readableRunner,
  sameTarget,
  type AntigravityRunnerRecord,
  type AntigravityTarget,
  type LookupTarget,
} from "./session-target";
import { observedAntigravityInput, providerObservedWindow } from "./observed-history";
const assertShallowInput = shallowSupport.assertAntigravityShallowInput;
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
  authorize?: () => void;
  opened?: AntigravityRunnerRecord;
};
export class AntigravitySessionProvider implements AntigravityExecutor, TypedSessionProvider {
  readonly agent = "antigravity" as const;
  readonly createOperation = "antigravity-create";
  readonly validateControl: typeof validateAntigravityControl = (request, context) =>
    this.acpEnabled ? validateAntigravityControl(request, context) : { available: false };
  readonly typed = this;
  readonly #acpEnabled: boolean;
  readonly #attachments: AntigravityAttachmentLifecycle;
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
  get supportTier() {
    return shallowSupport.shallowTier(this.host.environment);
  }
  #unobserveRoles: () => void;
  #controlFlights = new Map<string, { fingerprint: string; result: Promise<unknown> }>();
  readonly #options: AntigravityOptions;
  #leadEndpoint: ((sessionId: string) => Promise<LeadToolRegistration | null>) | undefined;
  leadEndpoints(
    source: ((sessionId: string) => Promise<LeadToolRegistration | null>) | undefined,
  ): void {
    this.#leadEndpoint = source;
  }
  leadCapable(_sessionId: string): boolean {
    return false;
  }
  async prepareLead(sessionId: string): Promise<boolean> {
    return this.leadCapable(sessionId);
  }
  constructor(private readonly host: AntigravitySessionHost) {
    this.#attachments = new AntigravityAttachmentLifecycle(
      2 ** 52 + createHash("sha256").update(host.runtimeBootId).digest().readUIntBE(0, 6),
      host.dataDir,
    );
    this.#shared = new AntigravitySharedBindings(host);
    this.#options = new AntigravityOptions({
      ...host,
      enabled: () => this.acpEnabled,
      executable: () => host.sessions.antigravityControlExecutable(),
      writerRefusal: () => this.#writerRefusal(true, this.#shared.supportsCreate),
      checkWritable: () => this.#checkWritable(true, this.#shared.supportsCreate),
      shared: (executable) => (this.supportTier ? undefined : this.#shared.connection(executable)),
    });
    this.#settings = new AntigravitySessionSettings(host.dataDir);
    this.#deletion = new AntigravityBindingDeletion(host, {
      enabled: () => this.acpEnabled,
      revision: (id) =>
        Number(
          this.#attachments.get(id)?.runner.snapshot().revision ??
            this.#attachments.inactiveRevision(id),
        ),
      busy: (id) => this.#attachments.pending(id) !== undefined || this.#runnerBusyForDeletion(id),
      trajectory: (id, binding) => this.#dispatchStore.version(id, false, binding),
      withSlotCustody: (slotId, nativeId, run) =>
        this.#shared
          .connection(host.sessions.antigravityControlExecutable())
          ?.owner.withDeletionCustody(slotId, nativeId, run),
      runner: (id) => this.#attachments.get(id),
      forgetRunner: (id, record) => this.#attachments.retire(id, record),
    });
    this.#acpEnabled = antigravityAcpEnabled(host.environment);
    this.#dispatchStore = new AntigravityDispatchStore(
      new AntigravityLocalStore(host.environment),
      (binding) => this.#shared.source(binding),
      (shared, check) => this.#checkWritable(true, shared, check),
    );
    this.#targets = new AntigravityTargets(host, {
      enabled: () => this.acpEnabled,
      runner: (id) => this.#attachments.get(id),
      checkWritable: (binding, check) =>
        this.#checkWritable(false, binding?.storageScope === "shared-slot", check),
      checkTrajectory: (nativeId, binding, check, unique) =>
        this.#dispatchStore.version(nativeId, false, binding, check, unique),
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
      this.#attachments.get(id)?.runner.invalidateSettingsScope(),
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
  receipt(value: unknown, deviceId: string) {
    return reconcileAntigravityReceipt(this.host.dataDir, value, deviceId);
  }
  async settingsState(value: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = typeof value.sessionId === "string" ? value.sessionId : "";
    let record: AntigravityRunnerRecord;
    try {
      record = await this.#targets.readSettings(sessionId, (target) =>
        this.#runner(sessionId, "settings", undefined, target, true),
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
  async workerSettingsObservation(sessionId: string): Promise<Record<string, unknown>> {
    const runner = await this.#targets.observeSettings(sessionId).catch(() => undefined);
    return runner ? projectAntigravitySettings(runner) : { available: false };
  }
  options() {
    return this.#options.options();
  }
  async create(value: Record<string, unknown>): Promise<Record<string, unknown>> {
    const request = antigravityCreateSchema.parse(value);
    const fingerprint = createHash("sha256").update(stableJson(value)).digest("hex");
    const replay = replayManagedCommand(this.host.dataDir, request.requestId, fingerprint);
    if (replay) return replay;
    const result = (outcome: "accepted" | "not-dispatched" | "unknown", extra = {}) =>
      antigravityCreateOutcome(request, fingerprint, this.host.runtimeBootId, outcome, extra);
    const unconfirmed = () => result("unknown", { reason: "control-outcome-unconfirmed" });
    if (!this.acpEnabled) return result("not-dispatched", { reason: ANTIGRAVITY_ACP_DISABLED });
    if (
      request.requireInteractivePermission &&
      antigravityPermissionRequiresFullAccess(request.permissionMode)
    )
      return result("not-dispatched", { reason: REMOTE_ERROR_CODES.permissionDenied });
    const useShared = !this.supportTier && this.#shared.supportsCreate;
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
    if (useShared && this.#shared.hasUnconfirmedWorkspaceWork(request.workspaceId))
      return result("not-dispatched", { reason: "control-outcome-unconfirmed" });
    const claim = claimAntigravityCreate(this.host, request, fingerprint);
    if (claim.previous) return claim.previous;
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
        antigravityNativePublisher(this.host, () => created, request.workspaceId),
        undefined,
        this.#attachments.initialRevision,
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
          onNativeMode: (mode) => this.#settings.observeNativeMode(record, mode),
          onIdle: () => {
            if (record) this.#dispatchStore.rememberIdleVersion(record);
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
      if (
        registeredShared &&
        registeredShared.version.cliDatabaseIdentity !== version.cliDatabaseIdentity
      )
        throw new AcpUndispatchedError("session-open-elsewhere");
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
      this.#attachments.observeActivity(this.host, record, () => this.acpEnabled);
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
          if (binding) {
            this.#targets.verifyBinding(binding.sessionId, record!);
            assertAntigravityUpgradeAdmission(this.host, binding);
          }
          claim.dispatch(record!);
          dispatched = true;
        },
        binding
          ? {
              requestId: request.requestId,
              accepted: firstSend,
              onNativeTerminal: (terminal) => claim.terminal(record!, terminal),
            }
          : undefined,
      );
      void this.#dispatchStore.observeDispatch(record);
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
      const outcome = claim.settle(
        "dispatched",
        result("accepted", {
          sessionId: created,
          cliDatabaseIdentity: record.idleCliVersion.cliDatabaseIdentity,
          nativeId: record.nativeId,
        }),
      );
      settleFirstSend(outcome?.accepted === true);
      return outcome ?? unconfirmed();
    } catch (error) {
      if (!dispatched) {
        const reason =
          created && error instanceof AcpUndispatchedError && error.reason === "operation-busy"
            ? REMOTE_ERROR_CODES.sessionBusy
            : error instanceof Error
              ? error.message
              : "control-preflight-rejected";
        const refused = result("not-dispatched", { reason });
        return (
          (record?.binding
            ? claim.settleBeforeFirstPrompt(refused, record)
            : claim.settle("prepared", refused)) ?? unconfirmed()
        );
      }
      return unconfirmed();
    } finally {
      claim.release();
      settleFirstSend(false);
      if (!registered) {
        if (created) this.#attachments.forget(created, record);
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
    shallowSupport.assertAntigravityShallowOperation(
      this.supportTier,
      request.operation,
      request.operation === "send" && request.allowQueue === true,
    );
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
        const { operation, sessionId, limit, deviceId } = request;
        return this.queue({ operation, sessionId, limit, ...(deviceId && { deviceId }) });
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
      this.supportTier === "shallow",
    );
  }
  snapshotHistoryVersion(id: string, live: Record<string, unknown>, generation: bigint) {
    return this.#targets.snapshotHistoryVersion(id, live, generation, this.#shared);
  }
  observedHistory(id: string, live: Record<string, unknown>) {
    const record = this.#attachments.get(id);
    if (record?.binding?.storageScope !== "shared-slot") return;
    const verify = () => {
      if (this.#deletion.active(id) || live.workspaceId !== record.workspaceId)
        throw new Error("session-unavailable");
      this.#targets.verifyObservedSharedHistory(id, record, this.#shared);
    };
    verify();
    if (live.runtimeBootId !== this.host.runtimeBootId) throw new Error("session-unavailable");
    return providerObservedWindow(record, live, this.host.runtimeBootId, false, verify);
  }
  clearObservedHistory() {
    for (const [, record] of this.#attachments.entries()) record.runner.clearObservedHistory();
  }
  live(sessionId: string): Promise<Record<string, unknown>> {
    return this.#live(sessionId, false);
  }
  workerLive(sessionId: string): Promise<Record<string, unknown>> {
    return this.#targets.observeWorkerLive(sessionId, () => this.#live(sessionId, true));
  }
  readonly observedWorkerRefusal = (id: string, live?: Record<string, unknown> | null) =>
    this.#targets.observedWorkerRefusal(id, live);
  readonly workerTurnCurrent = (id: string, requestId: string) =>
    this.acpEnabled &&
    this.#attachments.ownsActivePrompt(id, requestId, this.host.launchRevision?.());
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
          managedSessionHasUnknownCommands(this.host.dataDir, sessionId);
        const current = readableRunner(cached, target);
        const { snapshot, canAttach } = antigravityLiveState(current, {
          inactiveRevision: () => this.#attachments.inactiveRevision(sessionId, cached),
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
  reconcileWorkerRestart(lease: WorkerRestartLease) {
    if (this.supportTier === "shallow") return Promise.resolve(false);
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
    if (this.supportTier === "shallow") return reject("shallow-support-operation-disabled");
    if (
      request.runtimeBootId !== this.host.runtimeBootId ||
      !request.experimentalEnabled ||
      !this.acpEnabled
    )
      return reject("stale-or-disabled-control");
    const record = this.#attachments.get(sessionId);
    const binding = record?.binding;
    if (!record || binding?.storageScope !== "shared-slot" || !record.runner.connected)
      return reject("worker-restart-user-only");
    if (record.workspaceId !== workspaceId) return reject("workspace-not-allowed");
    if (managedSessionHasUnknownCommands(this.host.dataDir, sessionId))
      return reject("control-outcome-unconfirmed");
    await this.#checkWritable(true, true);
    return restartSharedAntigravityWorker(this.host.dataDir, request, record, () => {
      if (
        !this.acpEnabled ||
        this.#deletion.active(sessionId) ||
        this.#attachments.get(sessionId) !== record ||
        this.host.launchRevision?.() !== record.launchRevision
      )
        throw new AcpUndispatchedError("stale-or-disabled-control");
      this.#targets.verifyBinding(sessionId, record);
      assertNoPendingAntigravityRepair(this.host.dataDir, sessionId);
      if (
        this.#dispatchStore.version(record.nativeId, false, binding).cliDatabaseIdentity !==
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
    return readAntigravityWorkerState(this.host, sessionId, workspaceId, limit, {
      enabled: () => this.acpEnabled,
      deleting: () => this.#deletion.active(sessionId),
      record: this.#attachments.get(sessionId),
      targets: this.#targets,
      shared: this.#shared,
    });
  }
  recheckAssignedWorker(...[id, workspace, assigned, scope]: AntigravityWorkerRecheckArguments) {
    if (this.supportTier === "shallow") return shallowSupport.shallowRecoveryRefusal();
    return recheckColdAntigravityWorker(
      this.host,
      this.#targets,
      this.#shared,
      this.#attachments,
      this.acpEnabled && !this.#deletion.active(id),
      id,
      workspace,
      assigned,
      scope,
    );
  }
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
      return null;
    }
  }
  async #runner(
    sessionId: string,
    operation: AntigravityControl["operation"],
    attachment?: ControlAttachment,
    settingsReadTarget?: LookupTarget,
    passiveRead = false,
  ): Promise<AntigravityRunnerRecord> {
    const leadTools = this.leadCapable(sessionId)
      ? ((await this.#leadEndpoint?.(sessionId).catch(() => null)) ?? null)
      : null;
    const leadUrl = leadTools?.url ?? null;
    if (this.#deletion.active(sessionId)) throw new AcpUndispatchedError("session-busy");
    let target = settingsReadTarget ?? (operation === "settings" ? attachment?.target : undefined);
    let residentVersion: AntigravityTrajectoryVersion | undefined;
    if (operation === "send") {
      target = attachment?.target;
      const resident = attachment?.target.residentSend;
      if (resident) {
        if (resident.leadUrl === leadUrl && this.#targets.canReuseForSend(sessionId, resident)) {
          residentVersion = residentAntigravitySendVersion(resident, this.#dispatchStore);
        }
        if (!residentVersion) target = await this.#targets.lookup(sessionId, false, "send-reload");
      }
    }
    target ??= await this.#targets.lookup(
      sessionId,
      operation === "stop" || operation === "approve",
    );
    const { nativeId, binding } = target;
    shallowSupport.assertAntigravityShallowAttachment(
      this.supportTier,
      binding?.storageScope,
      true,
    );
    if (
      binding?.storageScope === "shared-slot" &&
      !(operation === "send" && this.#attachments.canRetryUnpublishedRepair(sessionId))
    )
      assertNoPendingAntigravityRepair(this.host.dataDir, sessionId);
    const cached = this.#attachments.get(sessionId);
    shallowSupport.assertAntigravityShallowAttachment(
      this.supportTier,
      binding?.storageScope,
      cached?.runner.connected === true,
      operation,
    );
    const database = () => this.#dispatchStore.version(nativeId, false, binding);
    const runner = settingsReadTarget
      ? readableRunner(cached, target)
      : currentRunner(cached, target);
    const current = runner?.snapshot();
    if (
      attachment &&
      (!sameTarget(attachment.target, target) ||
        (attachment.scopedSettings && runner
          ? !runner.acceptsSettingsRevision(attachment.expectedRevision)
          : (current?.revision ?? this.#attachments.inactiveRevision(sessionId, cached)) !==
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
      const reloadForTurn =
        operation !== "settings" &&
        (cached.leadUrl !== leadUrl ||
          cached.reloadBeforeNextTurn ||
          (operation === "send" && cached.launchRevision !== this.host.launchRevision?.()));
      if (current.status !== "idle" || (sameDatabase && !reloadForTurn)) return cached;
    }
    const pending = this.#attachments.pending(sessionId);
    if (pending && !this.#deletion.active(sessionId))
      return this.#targets.joinAttachment(sessionId, target, pending);
    const staged = this.#attachments.reuseRepair(
      sessionId,
      target,
      leadUrl,
      this.host.launchRevision?.(),
      attachment &&
        !passiveRead &&
        (() => {
          attachment.authorize?.();
          if (!this.acpEnabled || this.#deletion.active(sessionId))
            throw new AcpUndispatchedError("stale-or-disabled-control");
          this.#targets.verifyBinding(sessionId, target);
        }),
      (record) => {
        assertAntigravityOrdinaryAttachment(
          this.host,
          binding!,
          record.idleCliVersion.cliDatabaseIdentity,
          operation === "send",
        );
        this.#settings.verifyConfirmed(nativeId, record.runner.confirmedSettings);
        return this.#dispatchStore.verifyAttachmentSource(
          nativeId,
          binding,
          record.idleCliVersion,
          "attached",
        );
      },
    );
    if (staged && attachment) {
      attachment.opened = this.#publishAttachment(sessionId, staged, true);
      return staged;
    }
    if (
      binding?.storageScope === "shared-slot" &&
      passiveRead &&
      cached &&
      database().cliDatabaseIdentity !== cached.idleCliVersion.cliDatabaseIdentity
    )
      throw new AcpUndispatchedError("session-open-elsewhere");
    const launchRevision = this.host.launchRevision?.();
    const source = cached?.idleCliVersion.cliDatabaseIdentity ?? null;
    if (binding?.storageScope === "shared-slot" && source !== null) {
      if (database().cliDatabaseIdentity !== source)
        throw new AcpUndispatchedError("session-open-elsewhere");
      assertAntigravityOrdinaryAttachment(this.host, binding, source, operation === "send");
    }
    const flight = this.#attachments.startReplacement(
      sessionId,
      cached,
      (initialRevision, repair) =>
        this.#connectRunner(
          sessionId,
          target,
          initialRevision,
          leadTools,
          repair,
          attachment?.authorize,
          operation === "send",
          passiveRead,
          source,
        ),
      (original) => {
        assertResidentRepairScope(
          this.acpEnabled &&
            !this.#deletion.active(sessionId) &&
            this.#attachments.get(sessionId) === original &&
            this.host.launchRevision?.() === launchRevision,
          original,
          target,
        );
        this.#targets.verifyBinding(sessionId, target);
        attachment?.authorize?.();
        assertAntigravityUpgradeAdmission(this.host, original.binding!);
        if (database().cliDatabaseIdentity !== source)
          throw new AcpUndispatchedError("session-open-elsewhere");
      },
      target.attachmentVersion?.cliDatabaseIdentity ?? residentVersion?.cliDatabaseIdentity,
    );
    try {
      const record = await flight;
      if (attachment) attachment.opened = record;
      return record;
    } finally {
      this.#attachments.finishReplacement(sessionId, flight);
    }
  }
  async #connectRunner(
    sessionId: string,
    target: LookupTarget,
    initialRevision: number,
    leadTools: LeadToolRegistration | null,
    repair?: ResidentRepair,
    attachmentAuthority?: () => void,
    send = false,
    passiveRead = false,
    originalDatabase: string | null = null,
  ): Promise<AntigravityRunnerRecord> {
    const { nativeId, workspaceId, workspace, attachmentVersion, binding } = target;
    const unbound = !binding;
    const launchRevision = this.host.launchRevision?.();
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
    const authorizeAttachment = () => {
      if (!shared) return;
      const identity = originalDatabase ?? version.cliDatabaseIdentity;
      assertAntigravityOrdinaryAttachment(this.host, binding, identity, send && !passiveRead);
    };
    authorizeAttachment();
    const verifySource = (phase: "attach" | "attached" = "attached") => {
      this.#targets.verifyBinding(sessionId, target);
      if (
        !this.acpEnabled ||
        this.#deletion.active(sessionId) ||
        this.host.launchRevision?.() !== launchRevision
      )
        throw new AcpUndispatchedError("stale-or-disabled-control");
      return this.#dispatchStore.verifyAttachmentSource(nativeId, binding, version, phase);
    };
    const verifyAttachment = (phase?: "attach" | "attached") => {
      if (binding) assertAntigravityUpgradeAdmission(this.host, binding);
      return verifySource(phase);
    };
    const verifyAuthority = () => {
      authorizeAttachment();
      attachmentAuthority?.();
      return verifyAttachment();
    };
    const verifyManagedWrite: RepairCheck = (operation) => {
      verifyAttachment(operation === "attach" && unbound ? "attach" : "attached");
      authorizeAttachment();
      if (operation === "attach" && !unbound) verify();
      attachmentAuthority?.();
      if (repair) repair.verify(operation);
      else if (shared) assertNoPendingAntigravityRepair(this.host.dataDir, sessionId);
    };
    let record: AntigravityRunnerRecord | undefined;
    const { runner, lease } = await connectAntigravityWithLease(
      this.host.dataDir,
      {
        sessionId: binding?.sessionId,
        defaultLibraryId: !shared && attachmentVersion ? version.cliDatabaseIdentity : null,
      },
      verifyAttachment,
      executable,
      workspace,
      nativeId,
      { ...process.env, ...this.host.environment },
      antigravityNativePublisher(
        this.host,
        () =>
          !repair || (record && this.#attachments.get(sessionId) === record) ? sessionId : null,
        workspaceId,
      ),
      shared ? undefined : () => recoverUnboundAntigravityHistory(this.host.sessions, nativeId),
      initialRevision,
      this.host.observeTurn(sessionId),
      {
        launchRevision: this.host.launchRevision,
        shared: shared ? this.#shared.connection(executable, binding) : undefined,
        leadTools: leadTools ?? undefined,
        config: this.#settings.saved(nativeId),
        confirmSettings: true,
        deferAttachmentEvents: unbound || !!repair,
        stageSharedRepair:
          repair && ((runner) => this.#attachments.stageRepair(sessionId, runner, repair)),
        onResumeRefused:
          repair && (() => repair.refuse(() => attachmentAuthority?.(), verifySource)),
        beforeSharedStart: shared
          ? () => {
              authorizeAttachment();
              this.#shared.assertSharedStartup(binding, this.#dispatchStore);
              if (attachmentAuthority) assertAntigravityBeforeWrite(attachmentAuthority);
            }
          : undefined,
        verifyManagedWrite,
        canRetireForLogin: () =>
          this.#attachments.get(sessionId) === record &&
          record !== undefined &&
          !managedSessionHasPendingCommands(this.host.dataDir, sessionId) &&
          this.#dispatchStore.version(nativeId, false, binding).cliDatabaseIdentity ===
            record.idleCliVersion.cliDatabaseIdentity,
        onNativeMode: (mode) => this.#settings.observeNativeMode(record, mode),
        onIdle: () => {
          if (record) this.#dispatchStore.rememberIdleVersion(record);
        },
        beforeAttach: async () => {
          await this.#checkWritable(true, shared);
          verifyAttachment(binding ? "attached" : "attach");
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
      if (unbound && !runner.client.transportOpen)
        throw new AcpUndispatchedError("session-unavailable");
      record = {
        nativeId,
        workspaceId,
        workspace,
        registeredWorkspace: target.registeredWorkspace,
        catalogWorkspace: target.catalogWorkspace,
        binding,
        lease,
        runner,
        leadUrl: leadTools?.url ?? null,
        idleCliVersion,
        settingsScope: randomUUID(),
        launchRevision,
      };
      if (repair) {
        this.#attachments.confirmRepairSettings(sessionId, record);
        record.idleCliVersion = repair.publish(
          verifyAuthority,
          () => runner.connected && this.acpEnabled,
        );
      }
      return this.#publishAttachment(sessionId, record, !!repair);
    } catch (error) {
      if (!repair) runner.close();
      throw error;
    }
  }
  #publishAttachment(sessionId: string, record: AntigravityRunnerRecord, repaired: boolean) {
    this.#settings.save(record.nativeId, record.runner.confirmedSettings);
    this.#attachments.register(sessionId, record);
    this.#attachments.observeActivity(this.host, record, () => this.acpEnabled);
    if (!record.binding) record.runner.publishDeferredAttachment();
    if (repaired) record.runner.publishAttachmentSnapshot();
    return record;
  }
  async #prepareControl(request: AntigravityControl, authorize?: () => void) {
    if (!this.acpEnabled) throw new Error(ANTIGRAVITY_ACP_DISABLED);
    if (request.effort === null || request.serviceTier === null)
      throw new Error("unsupported-setting-clear");
    if (!request.experimentalEnabled || request.runtimeBootId !== this.host.runtimeBootId)
      throw new Error("stale-or-disabled-control");
    assertShallowInput(this.supportTier, request.operation, request.input);
    if (request.operation === "send") await this.#targets.waitForIdleReplay(request.sessionId);
    const writesIdleSession = request.operation === "send" || request.operation === "settings";
    const target =
      request.operation === "send"
        ? await this.#targets.lookup(request.sessionId, false, "send")
        : await this.#targets.lookup(request.sessionId, true);
    this.host.sessions.antigravityControlExecutable();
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
    if (writesIdleSession) assertAntigravityControlAttachment(this.host, request, target, !!runner);
    if (!before && !writesIdleSession) throw new Error("session-not-running");
    if (
      !before &&
      request.operation === "send" &&
      typeof request.text !== "string" &&
      !request.input?.length
    )
      throw new Error("missing-text");
    const attachment: ControlAttachment = {
      target,
      expectedRevision: request.expectedRevision,
      scopedSettings,
      authorize,
    };
    const record = writesIdleSession
      ? await this.#runner(request.sessionId, request.operation, attachment)
      : cached!;
    const live = record.runner.snapshot();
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
  async #executeControl(
    request: AntigravityControl,
    fingerprint: string,
    beforeNativeDispatch: (() => void) | undefined,
    restrictNativePolicy: boolean,
    queued?: QueuedAcpDispatch,
  ) {
    const runtimeBootId = this.host.runtimeBootId;
    const started = performance.now();
    const replay = replayManagedCommand(this.host.dataDir, request.requestId, fingerprint);
    if (replay) return replay;
    let prepared;
    try {
      prepared = await this.#prepareControl(request, () => {
        queued?.verify(request.input ?? []);
        (scheduledControlAuthority(request.requestId) ?? beforeNativeDispatch)?.();
      });
    } catch (error) {
      const settled = settleAntigravityUpgradeRefusal(
        this.host,
        request,
        fingerprint,
        runtimeBootId,
        error,
      );
      if (settled) return settled;
      return refuseAntigravityControlPreflight(this.host, request, error, started);
    }
    const { record, live, opened, revision } = prepared;
    const blocked = refuseAntigravityCompactingControl(this.host, request, live);
    if (blocked) return blocked;
    const { previous, identity } = claimAntigravityControl(this.host, request, fingerprint, record);
    if (previous) return previous;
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
    const verifyDispatchTarget = () => {
      if (!this.acpEnabled) throw new Error("session-unavailable");
      if (this.#deletion.active(request.sessionId)) throw new Error("session-busy");
      if (this.#attachments.get(request.sessionId) !== record)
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
    const beforeDispatch = (verifySource?: () => void, originalControl = false) => {
      assertActivityAllows(record.runner.snapshot(), request.operation);
      assertAntigravityBeforeWrite(() => {
        verifyDispatchTarget();
        if (request.operation === "send" || request.operation === "settings")
          this.#settings.saved(record.nativeId);
        queued?.verify(request.input ?? []);
        beforeNativeDispatch?.();
        if (!originalControl)
          assertAntigravityIdleControl(this.host, request.sessionId, record.binding, identity);
        verifySource?.();
      });
      record.controlStarted = true;
      if (!dispatched) dispatchManagedCommand(this.host.dataDir, request.requestId);
      dispatched = true;
    };
    const controlOriginalTurn = (original: boolean) => beforeDispatch(undefined, original);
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
            if (restrictNativePolicy) requireInteractiveMode(record.runner);
            beforeDispatch(verify);
            this.#dispatchStore.observePromptSource(request.requestId, record);
          },
          {
            requestId: request.requestId,
            accepted: sendAccepted,
            queued,
            observedInput:
              record.binding?.storageScope === "shared-slot"
                ? observedAntigravityInput(
                    this.host.dataDir,
                    request.sessionId,
                    request.requestId,
                    request.text,
                  )
                : undefined,
            onNativeTerminal: (terminal) =>
              recordAntigravityPromptTerminal(
                this.host.dataDir,
                { ...identity, evidence: JSON.stringify(identity.evidence) },
                record,
                terminal,
              ),
            onNativeUserMessage: (id) =>
              anchorWorkerReportMessage(this.host.dataDir, request.sessionId, request.requestId, {
                type: "native-message",
                id,
              }),
          },
        );
        void this.#dispatchStore.observeDispatch(record);
      } else if (request.operation === "stop") {
        if (typeof request.turnId !== "string") throw new Error("missing-turn");
        await record.runner.stop(request.turnId, request.expectedRevision, controlOriginalTurn);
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
          controlOriginalTurn,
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
              beforeDispatch(verify);
            },
            opened || request.expectedSettingsScope !== undefined,
          );
        } catch (error) {
          if (dispatched && error instanceof AcpUndispatchedError) {
            settingsReadbackFailed = true;
            record.runner.close(() => {
              beforeNativeDispatch?.();
              verifyDispatchTarget();
              this.#dispatchStore.verifyAttachmentSource(
                record.nativeId,
                record.binding,
                version,
                "attached",
              );
            });
          }
          throw error;
        }
        if (this.#dispatchStore.canRememberSettings(record.nativeId, record.binding, version)) {
          this.#settings.save(record.nativeId, record.runner.confirmedSettings);
          this.#dispatchStore.rememberIdleVersion(record);
        } else record.reloadBeforeNextTurn = true;
      } else {
        throw new Error("control-unavailable");
      }
      const result = {
        accepted: true,
        completed: request.operation === "settings",
        ...(request.operation === "settings" ? { appliesTo: "next-turn" } : {}),
        sessionId: request.sessionId,
        requestId: request.requestId,
        runtimeBootId,
      };
      finishManagedCommandWithAuthority(this.host.dataDir, result, runtimeBootId);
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
      if (!outcomeUnknown) {
        return (
          settleAntigravityControlRefusal(this.host.dataDir, identity, result) ?? {
            accepted: false,
            completed: false,
            sessionId: request.sessionId,
            requestId: request.requestId,
            runtimeBootId,
            controlOutcome: "unknown",
            reason: "control-outcome-unconfirmed",
          }
        );
      }
      if (settingsReadbackFailed)
        settleAntigravityControlRefusal(this.host.dataDir, identity, result, "dispatched");
      return result;
    }
  }
  continuation<T extends { id: string }>(session: T): T {
    return projectAntigravityCatalogContinuation(session, {
      supportTier: this.supportTier,
      dataDir: this.host.dataDir,
      store: this.host.store,
      record: this.#attachments.get(session.id),
      dispatchStore: this.#dispatchStore,
    });
  }
}

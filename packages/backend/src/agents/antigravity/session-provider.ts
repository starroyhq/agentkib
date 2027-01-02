import { matchesDelegatedAcpRestart, type DelegatedAcpRestart } from "../../managed/effect-handoff";
import type { SharedActionCheck } from "./shared-write-evidence";
import type { EffectSourceCheck } from "../../managed/effect-permission";
import { holdAntigravitySharedWriterConflict } from "./shared-process-host";
import type { AntigravityQuotaSendSource } from "./quota-terminal-ownership";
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
import {
  AntigravityLocalStore,
  type AntigravityTrajectoryVersion,
} from "./antigravity-local-store";
import { AntigravityDispatchStore } from "./dispatch-store";
import { withPersonStop } from "../../sessions/person-stop";
import { createHash, randomUUID } from "node:crypto";
import {
  assertNoPendingAntigravityRepair,
  assertResidentRepairScope,
  residentAntigravitySendVersion,
  type RepairCheck,
  type ResidentRepair,
} from "./resident-repair";
import { type QueuedAcpDispatch } from "../../acp-prompt-attachments";
import type { WorkerRestartRequest } from "../../orchestration-service";
import type { WorkerRestartLease } from "../../orchestration-worker-restart-recovery";
import {
  reconcileSharedAntigravityRestart,
  restartSharedAntigravityWorker,
} from "./worker-restart";
import type { LeadToolRegistration } from "../../orchestration-endpoint";
import { observeRoleChanges } from "../../orchestration/role-changes";
import { canonicalize, pathIdentity } from "../../paths";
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
import { validateAntigravityControl } from "../../sessions/validate/antigravity";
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
import { AntigravityListRecovery } from "./list-recovery";
import { AntigravityBindingDeletion } from "./binding-deletion";
import { AntigravitySessionSettings } from "./session-settings-store";
import { AntigravityOptions, projectAntigravitySettings } from "./session-options";
import { traceAntigravityStoreCheck, type AntigravityAdmissionCheck } from "./admission-trace";
import { AntigravityRegistrationUnconfirmed, AntigravitySharedBindings } from "./shared-binding";
import { projectAntigravityContinuationForProvider } from "./shallow-catalog";
import { assertSharedRunnerResumeAdmission } from "./shared-runner-admission";
import {
  recheckColdAntigravityWorker,
  type AntigravityWorkerRecheckArguments,
} from "./cold-worker-recovery";
import {
  AntigravityTargets,
  currentRunner,
  readableRunner,
  sameTarget,
  type AntigravityRunnerRecord,
  type AntigravityTarget,
  type LookupTarget,
} from "./session-target";
import { antigravityLiveRead } from "./antigravity-live-read";
import * as historyObserver from "./observed-history-observer";
import { isRecord as isObject } from "./antigravity-frame-value";
import { readAntigravityWorkerEvents } from "./worker-events";
import { reconcileAntigravityReceipt } from "./recovery-ledger";
import { antigravityCreateSchema } from "./create-schema";
import { antigravityCreateOutcome, claimAntigravityCreate } from "./create-first-write";
import {
  replayManagedCommand,
  managedSessionHasUnknownCommands,
  managedSessionHasPendingCommands,
} from "../../managed-ledger";
import { assertAntigravityBeforeWrite } from "./dispatch-refusal";
import { observeAttach, observeCreateRoot } from "./d4-root-writer";
import { projectAntigravityQuery } from "./control-capabilities";
import {
  assertAntigravityOrdinaryAttachment,
  assertAntigravityUpgradeAdmission,
} from "./upgrade-work";
import { executeControl, type ControlAttachment } from "./session-control-executor";
import type { AcpDispatchGuard } from "../acp/prompt-dispatch";
import {
  antigravityWorkerAssignmentProbe as workerProbe,
  antigravityWorkerRefusalProbe as refusalProbe,
} from "./worker-qualification";
import {
  preparePrivateCreate,
  privateCreateConfigured,
  privateCreateScope,
  verifyPrivateCreateOrigin,
} from "./private-create";
import { assertNoUnboundPrivateCreate } from "./private-create-ledger";
import { projectAntigravityBinding } from "./binding-catalog";
type AntigravityExecutor = SessionProviders["antigravity"];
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
  #strictPrivateCreate() {
    return !this.supportTier && privateCreateConfigured(this.host.environment);
  }
  #useSharedCreate() {
    return !this.supportTier && !this.#strictPrivateCreate() && this.#shared.supportsCreate;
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
      writerRefusal: () =>
        this.#writerRefusal(true, !this.#strictPrivateCreate() && this.#shared.supportsCreate),
      checkWritable: () =>
        this.#checkWritable(true, !this.#strictPrivateCreate() && this.#shared.supportsCreate),
      shared: (executable) =>
        this.#useSharedCreate() ? this.#shared.connection(executable) : undefined,
      environmentForLaunch: () =>
        this.#strictPrivateCreate() ? privateCreateScope(host) : undefined,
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
    const localStore = new AntigravityLocalStore(host.environment);
    this.#dispatchStore = new AntigravityDispatchStore(
      localStore,
      (binding) => this.#shared.source(binding),
      (shared, check) => this.#checkWritable(true, shared, check, true),
      (binding, version, database) => verifyPrivateCreateOrigin(host, binding, version, database),
    );
    this.#targets = new AntigravityTargets(host, {
      enabled: () => this.acpEnabled,
      runner: (id) => this.#attachments.get(id),
      verifyUnbound: (id, nativeId, database) =>
        assertNoUnboundPrivateCreate(
          host.dataDir,
          { sessionId: id, nativeId, workspaceId: host.store.sessions.get(id)?.workspace_id },
          this.#strictPrivateCreate(),
          (native) =>
            this.#dispatchStore.version(native, true, undefined, undefined, true)
              .cliDatabaseIdentity,
          (native) => host.store.sessions.id("antigravity", native),
          {
            runtimeBootId: host.runtimeBootId,
            workspaceRoot: (workspaceId) => {
              const registered = host.store.workspaces.scopeRegistration(workspaceId);
              if (!registered) return null;
              try {
                return pathIdentity(canonicalize(registered));
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
                throw error;
              }
            },
            trajectory: (native) => localStore.defaultTrajectory(native),
          },
          database,
        ),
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
  readonly prepareQueueWrite = async (
    sessionId: string,
    workspaceId: string,
  ): Promise<SharedActionCheck | undefined> => {
    const target = this.#targets.sharedQueueTarget(sessionId);
    if (!target) return;
    if (!this.acpEnabled || !target.binding.slotId || target.workspaceId !== workspaceId)
      throw new AcpUndispatchedError("session-unavailable");
    const executable = this.host.sessions.antigravityControlExecutable();
    const shared = this.#shared.connection(executable, target.binding)?.owner;
    if (!shared) throw new AcpUndispatchedError("session-unavailable");
    const prove = await shared.prepareQueueWrite(target.binding.slotId, target.nativeId);
    return (database) => {
      if (!this.acpEnabled) throw new AcpUndispatchedError("session-unavailable");
      this.#targets.verifyBinding(sessionId, target, "dispatch-check", database);
      prove(database);
    };
  };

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
    beforeNativeDispatch?: AcpDispatchGuard,
    restrictNativePolicy = false,
    queued?: QueuedAcpDispatch,
    source?: AntigravityQuotaSendSource,
  ) {
    const admit = () =>
      this.host.admitControl(value, (request, fingerprint) =>
        this.#executeControl(
          request,
          fingerprint,
          beforeNativeDispatch,
          restrictNativePolicy,
          queued,
          source,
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
    const useShared = this.#useSharedCreate();
    let privateCreate: Awaited<ReturnType<typeof preparePrivateCreate>> | undefined;
    let pendingPrivate: ReturnType<NonNullable<typeof privateCreate>["bind"]> | undefined;
    const refusal = await this.#writerRefusal(true, useShared);
    if (useShared && refusal === "session-open-elsewhere") holdAntigravitySharedWriterConflict();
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
    const strictPrivateCreate = this.#strictPrivateCreate();
    const claim = claimAntigravityCreate(this.host, request, fingerprint, {
      ...request,
      privateCreate: strictPrivateCreate,
    });
    if (claim.previous) return claim.previous;
    let created: string | null = null;
    let runner: AntigravityManagedRunner | undefined;
    let record: AntigravityRunnerRecord | undefined;
    let dispatched = false;
    let registered = false;
    let preserveUnconfirmedCreate = false;
    const launchRevision = this.host.launchRevision?.();
    const verifyLaunch = () => {
      if (
        !this.acpEnabled ||
        this.host.launchRevision?.() !== launchRevision ||
        canonicalize(this.host.store.workspacePath(request.workspaceId)) !== workspace
      )
        throw new AcpUndispatchedError("stale-or-disabled-control");
      privateCreate?.verify();
    };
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
      if (strictPrivateCreate) {
        if (launchRevision === undefined || !this.host.runtimeBootId)
          throw new AcpUndispatchedError("session-unavailable");
        privateCreate = await preparePrivateCreate(this.host, workspace);
        claim.preparePrivateBinding();
      }
      this.#settings.read();
      const shared = useShared ? this.#shared.connection(executable) : undefined;
      runner = await AntigravityManagedRunner.connect(
        executable,
        workspace,
        "",
        privateCreate?.environment ?? { ...process.env, ...this.host.environment },
        antigravityNativePublisher(this.host, () => created, request.workspaceId),
        undefined,
        this.#attachments.initialRevision,
        undefined,
        {
          create: true,
          shared,
          lease: privateCreate?.lifecycle,
          config,
          observeSession: historyObserver.observeAntigravitySession(
            this.host.observeD4Session,
            () => created ?? undefined,
            request.workspaceId,
          ),
          observeD4Write: this.host.observeD4Write,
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
          verifyManagedWrite:
            useShared || privateCreate
              ? (operation) => {
                  verifyLaunch();
                  if (operation === "settings") pendingPrivate?.verify(true);
                  if (operation === "attach" && shared?.owner.allSlotsAwaitingApproval)
                    throw new AcpUndispatchedError(REMOTE_ERROR_CODES.sessionBusy);
                }
              : undefined,
          beforeConfigure: async (id) => {
            await this.#checkWritable(true, useShared);
            if (privateCreate)
              pendingPrivate = privateCreate.bind(request, id, claim.provePrivatePreflight);
            else if (!useShared) this.#dispatchStore.version(id, true);
          },
        },
      );
      if (request.requireInteractivePermission) requireInteractiveMode(runner);
      const nativeId = runner.sessionId;
      const sessionId = this.host.store.sessions.id("antigravity", nativeId);
      const privateBinding = pendingPrivate;
      if (privateCreate && !privateBinding) throw new AcpUndispatchedError("session-unavailable");
      const activeRunner = runner;
      const registeredShared = privateCreate
        ? undefined
        : await this.#shared.register(runner, request.workspaceId, workspace);
      const binding = registeredShared?.binding;
      let lease;
      if (binding) {
        created = binding.sessionId;
        lease = new AntigravitySessionLease(
          acquireAntigravitySessionLease(this.host.dataDir, created),
        );
        runner.ownSharedLease(lease.confirmExit);
        runner.observeManagedTurn(this.host.observeTurn(created));
      }
      const { version, verify } = privateBinding
        ? { version: privateBinding.version, verify: () => privateBinding.verify(true) }
        : await this.#dispatchStore.admitPrompt(nativeId, !binding, binding);
      if (privateBinding) await this.#checkWritable(true);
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
        lease: lease ?? privateCreate?.lease,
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
          if (privateBinding) verifyLaunch();
          verify();
          this.#settings.saved(nativeId);
          if (request.requireInteractivePermission) requireInteractiveMode(runner!);
          if (!this.acpEnabled || this.host.launchRevision?.() !== launchRevision)
            throw new AcpUndispatchedError("session-unavailable");
          if (binding) {
            this.#targets.verifyBinding(binding.sessionId, record!);
            assertAntigravityUpgradeAdmission(this.host, binding);
          }
          observeCreateRoot(
            this.host,
            this.host.runtimeBootId,
            request,
            record!,
            privateBinding?.identity.sessionId,
          );
          claim.dispatch(record!, sessionId, privateBinding && { ...privateBinding, verify });
          dispatched = true;
        },
        binding
          ? {
              requestId: request.requestId,
              accepted: firstSend,
              onNativeTerminal: (terminal) =>
                claim.terminal(
                  record!,
                  terminal,
                  () =>
                    this.host.launchRevision?.() === launchRevision &&
                    this.#dispatchStore.quotaSourceCurrent(
                      record!,
                      record!.idleCliVersion.cliDatabaseIdentity,
                    ),
                ),
            }
          : undefined,
      );
      if (privateBinding) {
        await this.#checkWritable(true);
        const privateRecord = record;
        const outcome = claim.settle(
          "dispatched",
          result("accepted", {
            sessionId,
            cliDatabaseIdentity: privateBinding.version.cliDatabaseIdentity,
            nativeId,
          }),
          { ...privateRecord, idleCliVersion: privateBinding.version },
          {
            identity: privateBinding.identity,
            verify: () => {
              verifyLaunch();
              if (!activeRunner.connected || !activeRunner.client.transportOpen)
                throw new AcpUndispatchedError("session-unavailable");
              privateBinding.verify(false);
            },
            publish: (binding) => {
              projectAntigravityBinding(this.host.store.sessions, binding);
              privateRecord.binding = binding;
              privateRecord.catalogWorkspace = this.#targets.catalogWorkspace(sessionId);
              activeRunner.observeManagedTurn(this.host.observeTurn(sessionId));
              this.#attachments.register(sessionId, privateRecord);
              created = sessionId;
              registered = true;
              activeRunner.publishAttachmentSnapshot();
            },
          },
        );
        return outcome ?? unconfirmed();
      }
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
          if (store.get(sessionId)?.workspace_id === request.workspaceId) created = sessionId;
        } else await new Promise((resolve) => setTimeout(resolve, 500));
      }
      if (!created) throw new Error("antigravity-session-unconfirmed");
      record.catalogWorkspace = this.#targets.catalogWorkspace(created);
      this.#attachments.register(created, record);
      registered = !binding;
      const outcome = claim.settle(
        "dispatched",
        result("accepted", {
          sessionId: created,
          cliDatabaseIdentity: record.idleCliVersion.cliDatabaseIdentity,
          nativeId: record.nativeId,
        }),
        record,
        undefined,
        binding &&
          ((database, identity) => {
            verifyLaunch();
            this.#targets.verifyBinding(binding.sessionId, record!, "dispatch-check", database);
            const physical = this.#shared
              .source(binding)
              ?.proveSharedWorkspace(nativeId, workspace, 0);
            if (physical?.cliDatabaseIdentity !== identity)
              throw new AcpUndispatchedError("session-open-elsewhere");
          }),
      );
      const accepted = outcome?.accepted === true;
      registered ||= accepted;
      settleFirstSend(accepted);
      return outcome ?? unconfirmed();
    } catch (error) {
      if (error instanceof AntigravityRegistrationUnconfirmed) {
        preserveUnconfirmedCreate = true;
        return claim.settle("prepared", unconfirmed()) ?? unconfirmed();
      }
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
      // If publication failed after COMMIT, recover the committed receipt by its
      // original key. Never create a second native session to repair a lost reply.
      if (privateCreate || useShared) {
        const replay = replayManagedCommand(this.host.dataDir, request.requestId, fingerprint);
        if (useShared && replay?.accepted === true) {
          registered = true;
          settleFirstSend(true);
        }
        return replay ?? unconfirmed();
      }
      return unconfirmed();
    } finally {
      claim.release();
      privateCreate?.finish();
      settleFirstSend(false);
      if (!registered && dispatched && created && record?.binding?.storageScope === "shared-slot") {
        // Keep custody and the original claim. Removing this projection must not send a close.
        this.#attachments.retire(created, record);
        created = null;
      } else if (!registered && !preserveUnconfirmedCreate) {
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
      this.supportTier ?? "",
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
  snapshotHistoryVersion = (id: string, live: Record<string, unknown>, generation: bigint) =>
    this.#targets.snapshotHistoryVersion(id, live, generation, this.#shared);
  observedHistory = (id: string, live: Record<string, unknown>) =>
    historyObserver.observeAntigravityHistory(
      this.#attachments,
      id,
      live,
      this.host.runtimeBootId,
      (sessionId, record) =>
        this.#targets.verifyObservedSharedHistory(sessionId, record, this.#shared),
    );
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
  ) {
    return this.#liveRead(sessionId, supervision, attachments, onTarget);
  }
  #writerRefusal(fresh: boolean, shared = false, check?: AntigravityAdmissionCheck) {
    const writer = this.host.sessions.antigravityWriter;
    return shared
      ? writer.sharedRefusal(this.#shared.recoverableProcess, check)
      : writer.refusal(fresh, check);
  }
  #liveRead(
    sessionId: string,
    supervision: boolean,
    attachments = false,
    onTarget?: (target: AntigravityTarget) => void,
  ) {
    return antigravityLiveRead(
      this.host,
      this.#targets,
      this.#attachments,
      this.#options,
      this.#listRecovery,
      this.acpEnabled,
      sessionId,
      supervision,
      attachments,
      onTarget,
      (target, library) => this.#dispatchStore.quotaSourceCurrent(target, library),
    );
  }
  async #checkWritable(
    fresh: boolean,
    shared = false,
    check?: AntigravityAdmissionCheck,
    write = false,
  ) {
    if (!this.acpEnabled) throw new Error(ANTIGRAVITY_ACP_DISABLED);
    const refusal = await this.#writerRefusal(fresh, shared, check ?? "dispatch-check");
    if (write && shared && refusal === "session-open-elsewhere")
      holdAntigravitySharedWriterConflict();
    if (!this.acpEnabled) throw new Error(ANTIGRAVITY_ACP_DISABLED);
    if (refusal) throw new Error(refusal);
  }
  reconcileWorkerRestart(lease: WorkerRestartLease) {
    if (this.supportTier === "shallow") return Promise.resolve(false);
    const resident = this.#attachments.get(lease.sessionId)?.runner;
    return reconcileSharedAntigravityRestart(this.host.dataDir, lease, resident, this.#shared);
  }
  async restartWorker(
    request: WorkerRestartRequest,
    beforeDispatch: () => void,
    _source?: EffectSourceCheck,
    grant?: DelegatedAcpRestart,
  ) {
    const { sessionId, workspaceId } = request;
    const reject = (reason: string) => ({
      accepted: false,
      controlOutcome: "not-dispatched" as const,
      reason,
    });
    if (this.supportTier === "shallow") return reject("shallow-support-operation-disabled");
    if (!matchesDelegatedAcpRestart(grant, request, "antigravity")) return reject("not-dispatched");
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
    return restartSharedAntigravityWorker(
      this.host.dataDir,
      request,
      record,
      () => {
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
      },
      grant,
    );
  }
  // oxfmt-ignore
  workerAssignment = (id: string) => workerProbe(this.#targets, id, this.acpEnabled, this.#live.bind(this), this.#writerRefusal.bind(this));
  canStopUnboundTurn(id: string, live: Record<string, unknown>) {
    if (live.runtimeBootId !== this.host.runtimeBootId || this.#deletion.active(id)) return false;
    return this.#targets.canStopUnboundTurn(id, live);
  }
  // oxfmt-ignore
  workerRefusal = (id: string, snapshot?: Record<string, unknown>) => refusalProbe(this.#targets, id, snapshot, this.acpEnabled, () => this.live(id), (shared) => this.#writerRefusal(false, shared, "eligibility"));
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
  workerEvents = (sessionId: string, limit: number) =>
    readAntigravityWorkerEvents(this.#targets, sessionId, limit, this.#attachments.get(sessionId));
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
      if (binding?.storageScope === "shared-slot") {
        assertSharedRunnerResumeAdmission(
          this.host,
          binding,
          cached.idleCliVersion.cliDatabaseIdentity ?? "",
          operation === "send" ? "send" : "read",
        );
      }
      if (current.status !== "idle" || (sameDatabase && !reloadForTurn)) {
        return cached;
      }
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
    const privateScope =
      !shared && this.#strictPrivateCreate() ? privateCreateScope(this.host, workspace) : undefined;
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
      privateScope?.verify();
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
      if (operation === "attach") observeAttach(this.host, sessionId, target, version);
    };
    let record: AntigravityRunnerRecord | undefined;
    const { runner, lease } = await connectAntigravityWithLease(
      this.host.dataDir,
      {
        sessionId: binding?.sessionId,
        defaultLibraryId:
          !shared && (attachmentVersion || binding?.storageScope === "provider-default")
            ? version.cliDatabaseIdentity
            : null,
        defaultLibraryLeaseRoot: privateScope?.home,
      },
      verifyAttachment,
      executable,
      workspace,
      nativeId,
      privateScope?.environment ?? { ...process.env, ...this.host.environment },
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
        observeSession: historyObserver.observeAntigravitySession(
          this.host.observeD4Session,
          () => sessionId,
          target.workspaceId,
        ),
        observeD4Write: this.host.observeD4Write,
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
      const prove = await runner.prepareSharedWrite();
      if (shared && !prove) throw new AcpUndispatchedError("session-unavailable");
      const idleCliVersion = verifyAttachment();
      prove?.();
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
  #controlContext() {
    return {
      host: this.host,
      acpEnabled: this.acpEnabled,
      supportTier: this.supportTier,
      attachments: this.#attachments,
      deletion: this.#deletion,
      dispatchStore: this.#dispatchStore,
      settings: this.#settings,
      targets: this.#targets,
      runner: (
        id: string,
        operation: AntigravityControl["operation"],
        attachment?: ControlAttachment,
      ) => this.#runner(id, operation, attachment),
      checkWritable: (fresh: boolean, shared = false) => this.#checkWritable(fresh, shared),
    };
  }
  async #executeControl(
    request: AntigravityControl,
    fingerprint: string,
    beforeNativeDispatch: AcpDispatchGuard | undefined,
    restrictNativePolicy: boolean,
    queued?: QueuedAcpDispatch,
    source?: AntigravityQuotaSendSource,
  ) {
    return executeControl(
      this.#controlContext(),
      request,
      fingerprint,
      beforeNativeDispatch,
      restrictNativePolicy,
      queued,
      source,
    );
  }
  continuation = <T extends { id: string }>(session: T): T =>
    projectAntigravityContinuationForProvider(
      session,
      this.supportTier ?? "",
      this.host.dataDir,
      this.host.store,
      this.#attachments.get(session.id),
      this.#dispatchStore,
    );
}

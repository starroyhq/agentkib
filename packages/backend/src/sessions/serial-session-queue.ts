import {
  projectSerialScheduleCandidate,
  queueWriteOnCommit,
  type QueueWriteCheck,
  type QueueWritePreparation,
} from "./serial-queue-schedule-candidate";
import { stageEffectPermission } from "../managed/managed-write-epoch";
import {
  controlRequest,
  refusal,
  scheduleRequest,
  serialQueueKey,
  serialQueueReorder,
  serialQueueExecutionModes as executionModes,
  type SerialQueueTarget,
  type SerialQueueScope as QueueScope,
} from "./serial-queue-requests";
export { isSerialQueueControl, type SerialQueueTarget } from "./serial-queue-requests";
import { randomUUID } from "node:crypto";
import {
  REMOTE_CAPABILITIES,
  REMOTE_CONTROL_OUTCOMES,
  sessionTurnInProgress,
  REMOTE_ERROR_CODES,
  queueEditIsCrossDevice,
} from "@agentkib/runtime-protocol";
import {
  ClaudeHostStateStore,
  validClaudeDeviceId,
  type ClaudeHostState,
  type ClaudeHostWork,
} from "../agents/claude/claude-host-state";
import {
  active as isPendingWork,
  activeWorkStatuses,
} from "../agents/claude/claude-schedule-recovery";
import { withManagedLedgerReader } from "../managed-ledger";
import type { LeadReportDispatch } from "../message-lead-reports";
import { readWorkerReportRequestMembers } from "../worker-report-ledger";
import {
  mergeQueuedReportRouting,
  retainedLeadGeneration,
  queuedLeadReportOrigin,
  type QueuedLeadReport,
  type QueuedLeadReportAuthority,
} from "../orchestration/queued-lead-report";
import { bindWorkerDispatchQueueItem } from "../orchestration/worker-dispatch-ledger";
import { privateQueueFirstAttempt } from "./queue-private-evidence";
import {
  heldAgyDraftIds,
  mayDiscardHeldAgyDraft,
  agyQueueReadCustody,
  mayWithdrawQueueItem,
  usesHeldAgyDrafts,
} from "./agy-legacy-queue-hold";
import { isHeldQueueWithdrawalRequest } from "./agy-legacy-queue-discard";
import { recordActivationQueueItem } from "./provider-activation-work";
import { registeredClaudeTaskAllowed } from "../agents/claude/claude-worker-delegation";
import { serialQueuePrefix as SERIAL_QUEUE_PREFIX } from "../orchestration/worker-queue-receipt-evidence";
import {
  acpQueueInput,
  codexQueueInput,
  codexQueueParts,
  codexQueuePreview,
  assertQueuedAcpAttachments,
  replaceQueueText,
  serialQueueAddition,
  serialQueueInput,
  serialQueuePreview,
} from "./serial-queue-input";
import type { QueuedAcpDispatch } from "../acp-prompt-attachments";
import {
  projectQueuedUploadReceipt,
  queuedAcpUploadsEnabled,
  queuedUploadBinding,
  queuedUploadDispatch,
  queuedUploadAdmissionVerifier,
  withdrawQueuedUploads,
} from "./queued-acp-uploads";
import { serialQueueMode, serialQueueItemAccess } from "./validate/serial-queue";
import {
  hasEligibleQueueWork,
  authorizeQueueInsertion,
  PersonalQueueRetry,
  personalSendAdmission,
  type PersonalSendAdmission,
} from "./queue-personal-send";
import type { ManagedControlRequest } from "./control-admission";
import {
  combineEffectSources,
  withEffectPreparation,
  type EffectSourceCheck,
} from "../managed/effect-permission";
import { messageText } from "../session-events";
import { readyForSerialSend, requiresAcpQueue } from "./serial-send-replan";
import {
  nativeQueueEmpty,
  serialProviderQuota,
  structuredQueueOptions,
  uploadSupport,
} from "./serial-queue-provider-state";
import { queueEvidenceSnapshot } from "./queue-evidence-snapshot";
import {
  beforeScheduledControlWrite,
  observeControlClaim,
  observeScheduledQueueTerminal,
  type ObservedClaim,
} from "./control-claim-observation";
import {
  activeSerialQueueKeys,
  isActionPause,
  clearResolvedPause,
  workerQueuePause,
  serialSubmission as submission,
  assertSerialPreflight,
  authorizeSerialQueueChange,
  authorizeSerialQueueEdit,
  unconfirmedScheduleDispatch,
  queuedSendRequest,
  scheduledSendFingerprint,
  serialPendingOriginsVerified,
  serialQueueItemMayAdvance,
  settleRefusedQueueWork,
} from "./serial-queue-dispatch";
import {
  SCHEDULE_DISPATCH_REFUSED,
  scheduleRejection,
  scheduleRejectionReason,
} from "../schedule-rejection";
import { copyWorkerReportRequestProofInTransaction } from "../worker-report-ledger";
import {
  serialQueueBinding as serialQueueReceiptScope,
  assertSerialQueueCustody,
  assertSerialQueueReportReady,
  assertSerialQueueWorkerTask,
  scopeChecksQueuedReports,
  scopeRequiresReportCustody,
  serialQueueCustodyRefusal,
  serialQueueReportBlocked,
} from "./serial-queue-reservation";
import { recordProviderQueuePause, type QueuePauseDiagnostic } from "./queue-pause-diagnostics";
import { applySerialQueuePause, applySerialQueueResume } from "./serial-queue-resume";
import { captureDshQueuedEffect } from "./dsh-queued-effect";
type State = Record<string, unknown>;
type Permit = ReturnType<ClaudeHostStateStore["reserveSerial"]> & {
  scope: QueueScope;
  revision: number;
  sending?: boolean;
  revoked?: boolean;
};
type CodexRecovery = {
  outcome: "accepted" | "not-dispatched" | "unknown" | "retired-unconfirmed";
  turnId?: string;
};
type CodexRecoveryRetry = { requestId: string; retryAt: number; delay: number };
type CodexSerialQueue = {
  canDispatch?(live: State): boolean;
  reconcile(sessionId: string, requestId: string): Promise<CodexRecovery>;
  observedStart?(
    sessionId: string,
    attemptId: string,
    originRequestId: string,
    turnId: string,
    itemId: string,
  ): void;
};
const sessionForQueueKey = (key: string) =>
  key.slice(SERIAL_QUEUE_PREFIX.length, key.lastIndexOf(":"));
const heldQueueReason = REMOTE_ERROR_CODES.controlOutcomeUnconfirmed;
const ready = readyForSerialSend;
/** Durable inputs taken one at a time by a provider's guarded send. */
export class SerialSessionQueue {
  #store: ClaudeHostStateStore;
  readonly #verifyQueuedUploads: ReturnType<typeof queuedUploadAdmissionVerifier>;
  #permits = new Map<string, Permit>();
  #quotaRetries = new Map<string, PersonalQueueRetry>();
  #codexDispatches = new Set<string>();
  #codexStarts = new Set<string>();
  #codexRecovering = new Set<string>();
  #codexRecoveryRetries = new Map<string, CodexRecoveryRetry>();

  constructor(
    dataDir: string,
    readonly bootId: string,
    private readonly target: (sessionId: string) => SerialQueueTarget | undefined,
    private readonly live: (sessionId: string) => Promise<State>,
    private readonly send: (
      request: Record<string, unknown>,
      beforeNativeDispatch: () => void,
      restrictNativePolicy: boolean,
      item: ClaudeHostWork,
      assertCurrent: EffectSourceCheck,
      queued?: QueuedAcpDispatch,
    ) => Promise<unknown>,
    private readonly changed?: (sessionId: string) => void,
    private readonly receiptTarget = target,
    private readonly codex?: CodexSerialQueue,
    private readonly queuedReports?: () => QueuedLeadReportAuthority | undefined,
    private readonly environment: NodeJS.ProcessEnv = {},
    private readonly pauseDiagnostic?: (sessionId: string, event: QueuePauseDiagnostic) => void,
    private readonly captureQueueWrite?: (scope: QueueScope) => QueueWritePreparation | undefined,
  ) {
    this.#verifyQueuedUploads = queuedUploadAdmissionVerifier(dataDir, environment);
    this.#store = new ClaudeHostStateStore(dataDir, bootId, {
      requireQueueConfirmation: true,
      scheduleChanged: (key) => this.changed?.(sessionForQueueKey(key)),
      workerSessionId: sessionForQueueKey,
      currentSerialQueueBoot: ({ sessionId, key }) => {
        const scope = this.scope(sessionId);
        return scope?.key === key ? (scope.runtimeBootId ?? this.bootId) : undefined;
      },
      archivedQueueScope: (key) => {
        const scope = this.scope(sessionForQueueKey(key));
        return scope?.key === key ? serialQueueReceiptScope(scope) : undefined;
      },
      queuedReports,
      ...(codex === undefined && { fenceSerialAcp: true }),
    });
  }

  get stateStore() {
    return this.#store;
  }

  scope(sessionId: string, target = this.target(sessionId)): QueueScope | undefined {
    if (!target || !target.workspaceId || !target.nativeId) return;
    return { ...target, sessionId, key: serialQueueKey(sessionId, target) };
  }

  #requireScope(sessionId: string): QueueScope {
    const scope = this.scope(sessionId);
    if (!scope) throw new Error("session-unavailable");
    return scope;
  }

  #state(scope: QueueScope): ClaudeHostState | null {
    const state = this.#store.peek(scope.key);
    return state && state.bootId !== this.bootId ? this.#store.read(scope.key) : state;
  }

  #retryQuota(scope: QueueScope, live: State, itemId: string) {
    if (live.executionMode !== executionModes.devin || !live.usageLimit || !ready(live, true))
      return;
    const state = this.#state(scope);
    if (!state || state.paused || typeof live.revision !== "number") return;
    let retry = this.#quotaRetries.get(scope.key);
    if (retry?.revision !== live.revision) {
      retry = new PersonalQueueRetry(live.revision);
      this.#quotaRetries.set(scope.key, retry);
    }
    retry.add(state, itemId);
  }

  #dispatchReady(scope: QueueScope, live: State, expected?: PersonalQueueRetry): boolean {
    if (this.codex)
      return live.usageLimitPending !== true && (this.codex?.canDispatch?.(live) ?? ready(live));
    if (serialProviderQuota(executionModes[scope.agent], live)) return false;
    const retry = this.#quotaRetries.get(scope.key);
    if (expected && retry !== expected) return false;
    if (!retry) return ready(live);
    if (live.usageLimit && retry.revision === live.revision && retry.active(this.#state(scope)))
      return ready(live, true);
    this.#quotaRetries.delete(scope.key);
    return ready(live);
  }

  async #recoverCodexDispatch(scope: QueueScope): Promise<void> {
    if (!this.codex) return;
    const item = this.#state(scope)?.work.find((work) => work.status === "unknown");
    if (!item) {
      this.#codexRecoveryRetries.delete(scope.key);
      return;
    }
    if (this.#codexDispatches.has(item.requestId) || this.#codexRecovering.has(scope.key)) return;
    const retry = this.#codexRecoveryRetries.get(scope.key);
    const previous = retry?.requestId === item.requestId ? retry : undefined;
    if (previous && previous.retryAt > Date.now()) return;
    const delay = previous ? Math.min(previous.delay * 2, 120_000) : 5_000;
    this.#codexRecovering.add(scope.key);
    let settled = false;
    try {
      const proof = await this.codex.reconcile(scope.sessionId, item.requestId);
      if (
        proof.outcome === "unknown" ||
        (proof.outcome === "accepted" && !proof.turnId) ||
        this.scope(scope.sessionId)?.key !== scope.key ||
        !this.#state(scope)?.work.some(
          (work) => work.requestId === item.requestId && work.status === "unknown",
        )
      )
        return;
      if (proof.outcome === "retired-unconfirmed") {
        settled = this.#store.retireUnconfirmedScheduleAttempt(scope, item.requestId);
        return;
      }
      if (proof.outcome === "accepted" && proof.turnId)
        this.codex.observedStart?.(
          scope.sessionId,
          item.requestId,
          item.originRequestId ?? item.requestId,
          proof.turnId,
          item.id,
        );
      this.#settleCodexDispatch(scope, item, proof.outcome);
      settled = true;
    } finally {
      this.#codexRecovering.delete(scope.key);
      if (settled) this.#codexRecoveryRetries.delete(scope.key);
      else
        this.#codexRecoveryRetries.set(scope.key, {
          requestId: item.requestId,
          retryAt: Date.now() + delay,
          delay,
        });
    }
  }

  #settleCodexDispatch(
    scope: QueueScope,
    item: ClaudeHostWork,
    outcome: "accepted" | "not-dispatched",
    status: "unknown" | "dispatched" = "unknown",
  ) {
    this.#store.settleCodexAttempt(scope, item, { outcome, status });
  }

  observeTaskStart(
    sessionId: string,
    requestId: string,
    notify: (id: string, itemId?: string) => void,
  ) {
    const target = this.receiptTarget(sessionId);
    const scope = target && this.scope(sessionId, target);
    if (!scope) {
      notify(requestId);
      return;
    }
    this.#store.observeTaskStart(scope.key, requestId, (_key, origin, _continuation, itemId) =>
      notify(origin, itemId),
    );
    if (this.codex) {
      if (this.#codexDispatches.has(requestId)) this.#codexStarts.add(requestId);
      const unknown = this.#state(scope)?.work.find(
        (item) => item.requestId === requestId && item.status === "unknown",
      );
      if (unknown) this.#settleCodexDispatch(scope, unknown, "accepted");
    }
  }

  withdrawProviderPermits(agent: SerialQueueTarget["agent"]): void {
    if (executionModes[agent] === executionModes.devin) this.#quotaRetries.clear();
    for (const [id, permit] of this.#permits)
      if (permit.scope.agent === agent) {
        if (permit.sending && !this.codex) this.#releasePermit(id, permit);
        else this.#forgetPermit(id, permit);
      }
  }

  #scopes(keys = this.#store.keysWithPrefix(SERIAL_QUEUE_PREFIX)): QueueScope[] {
    return keys.flatMap((key) => {
      const scope = this.scope(sessionForQueueKey(key));
      return scope?.key === key ? [scope] : [];
    });
  }

  #assertLive(scope: QueueScope, live: State, expectedRevision?: number): void {
    const current = this.scope(scope.sessionId);
    if (
      current?.key !== scope.key ||
      live.sessionId !== scope.sessionId ||
      live.workspaceId !== scope.workspaceId
    )
      throw new Error("session-workspace-mismatch");
    const boot = scope.runtimeBootId ?? this.bootId;
    if (
      boot !== (current.runtimeBootId ?? this.bootId) ||
      live.runtimeBootId !== boot ||
      (expectedRevision !== undefined && expectedRevision !== live.revision)
    )
      throw new Error("stale-or-disabled-control");
  }

  owns(sessionId: string, itemId: string): boolean {
    const scope = this.scope(sessionId);
    return !!scope && this.#store.peek(scope.key)?.work.some(({ id }) => id === itemId) === true;
  }

  receipt(value: unknown) {
    return projectQueuedUploadReceipt(this.#store.dataDir, value);
  }

  features(
    sessionId: string,
    live: State,
    experimentalEnabled: boolean,
    stopPausesQueue = true,
    attachmentQueue = false,
  ) {
    const scope = this.scope(sessionId);
    const readable = !!scope && live.status !== "unsupported";
    const state =
      scope && (this.codex ? this.#store.peek(scope.key, "no-wait", true) : this.#state(scope));
    const mayControl = readable && experimentalEnabled;
    const writable = mayControl && (!this.codex || !state || state.bootId === this.bootId);
    const kinds =
      attachmentQueue &&
      queuedAcpUploadsEnabled(this.environment) &&
      writable &&
      scope &&
      serialQueueMode(executionModes[scope.agent])
        ? uploadSupport.safeParse(live.features).data?.attachments.attachmentKinds
        : undefined;
    const unresolved = state?.work.some(
      ({ status }) => status === "unknown" || status === "dispatched",
    );
    const grant = (available: boolean, reason = "queue-unavailable") =>
      available ? { available: true } : { available: false, reason };
    return {
      queue: grant(writable),
      ...(stopPausesQueue &&
        mayControl && { [REMOTE_CAPABILITIES.session.stopPausesQueue]: { available: true } }),
      "queue-list": grant(readable),
      "queue-add": {
        ...grant(writable),
        ...((kinds?.image || kinds?.files) && { attachmentKinds: kinds }),
      },
      "queue-update": grant(writable),
      "queue-delete": grant(writable),
      "queue-reorder": grant(writable),
      "queue-steer": grant(false, "unsupported-operation"),
      "queue-pause": grant(writable && !state?.paused),
      "queue-resume": grant(
        mayControl &&
          state?.paused === true &&
          !unresolved &&
          !state.work.some(({ status }) => status === "claimed"),
        unresolved ? "control-outcome-unconfirmed" : "queue-unavailable",
      ),
    };
  }

  listForDevice(sessionId: string, limit: number, deviceId?: string) {
    return this.list(sessionId, limit, undefined, deviceId);
  }

  list(sessionId: string, limit = 100, scope = this.#requireScope(sessionId), deviceId?: string) {
    const codex = this.codex !== undefined;
    const target = serialQueueReceiptScope(scope);
    const observed = this.#store.peek(scope.key, codex ? "no-wait" : undefined, codex);
    const state =
      !codex && this.#hasActiveQueue(scope, observed) && observed?.bootId !== this.bootId
        ? this.#state(scope)
        : observed;
    const stale = !!(codex && state && state.bootId !== this.bootId);
    const structured = codex || structuredQueueOptions[scope.agent] !== undefined;
    const pending = state?.work.filter(isPendingWork) ?? [];
    const heldItems =
      usesHeldAgyDrafts(target) && state && pending.length
        ? withManagedLedgerReader(this.#store.dataDir, (database) =>
            agyQueueReadCustody(database, state.work, pending, target, deviceId),
          )
        : undefined;
    // Healthy rows get the ordinary list window even when preserved archives accumulate.
    const rows = [
      ...pending.filter(({ id }) => !heldItems?.get(id)?.archived),
      ...pending.filter(({ id }) => heldItems?.get(id)?.archived),
    ].slice(0, Math.min(100, Math.max(1, limit)));
    const projected = new Set(rows.map(({ id }) => id));
    return {
      sessionId,
      paused: state?.paused ?? false,
      requiresResume: state?.paused ?? false,
      reason: state?.reason ?? null,
      data: pending
        .filter(({ id }) => projected.has(id))
        .map((item) => {
          const access = serialQueueItemAccess(item, structured, codex);
          const held = heldItems?.get(item.id);
          return {
            ...submission(item),
            ...(held && {
              status: "unknown" as const,
              ...(held.archived && { archived: true as const }),
              reason: heldQueueReason,
            }),
            hasAttachments: access.hasAttachments,
            ...(codex ? codexQueuePreview(item.input) : serialQueuePreview(item.input)),
            actions: {
              update: held
                ? { available: false, reason: heldQueueReason }
                : !stale && item.status === "pending" && !access.protectedUpload
                  ? { available: true }
                  : { available: false, reason: REMOTE_ERROR_CODES.queueItemUnavailableDetail },
              delete:
                stale || access.unconfirmed || held?.mayDiscard === false
                  ? { available: false, reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed }
                  : item.status === "pending" || item.status === "unknown"
                    ? { available: true }
                    : { available: false, reason: REMOTE_ERROR_CODES.queueItemUnavailableDetail },
            },
          };
        }),
    };
  }

  hasWork(sessionId: string): boolean {
    const scope = this.scope(sessionId);
    return !!(scope && this.#state(scope)?.work.some(isPendingWork));
  }

  #hasActiveQueue(scope: QueueScope, state: ClaudeHostState | null, deviceId?: string): boolean {
    const pending = state?.work.filter(
      (item) => isPendingWork(item) && (!deviceId || deviceId === item.deviceId),
    );
    if (!state || !pending?.length) return false;
    const target = serialQueueReceiptScope(scope);
    if (!usesHeldAgyDrafts(target)) return true;
    return (
      withManagedLedgerReader(this.#store.dataDir, (db) => {
        const archived = heldAgyDraftIds(db, state.work, pending, target);
        return pending.some(({ id }) => !archived.has(id));
      }) !== false
    );
  }

  acpWorkerAdmission(sessionId: string) {
    const scope = this.scope(sessionId);
    if (!scope) return;
    const state = this.#state(scope);
    const target = serialQueueReceiptScope(scope);
    const backlog =
      !!state?.work.some(isPendingWork) &&
      withManagedLedgerReader(this.#store.dataDir, (database) => {
        const pending = state.work.filter(isPendingWork);
        const held = heldAgyDraftIds(database, state.work, pending, target);
        const work = pending.filter(({ id }) => !held.has(id));
        return hasEligibleQueueWork(database, sessionId, work);
      }) !== false;
    const workerQueue = workerQueuePause(state);
    return { workerQueueBacklog: backlog, ...(workerQueue && { workerQueue }) };
  }

  observeAcpWorkerQueuePause(sessionId: string) {
    const scope = this.scope(sessionId);
    if (!scope) return null;
    const state = this.#store.peek(scope.key, "no-wait");
    if (state && state.bootId !== this.bootId && !state.paused && state.work.some(isPendingWork))
      return null;
    return workerQueuePause(state);
  }

  captureAcpQueueWrite(sessionId: string) {
    return queueWriteOnCommit(() => {
      const scope = this.scope(sessionId);
      if (!scope) return;
      const prepare = this.captureQueueWrite?.(scope);
      return (
        prepare &&
        (async () => {
          if (this.scope(sessionId)?.key !== scope.key)
            throw new Error("session-workspace-mismatch");
          return prepare();
        })
      );
    });
  }

  async tryQueueAcpSend(
    request: ManagedControlRequest,
    fingerprint: string,
    prepare: QueueWritePreparation | undefined,
    blocksQueueAdd?: (id: string) => boolean,
    assertEnqueue?: () => void,
    forceQueue = false,
    refreshRevision = false,
  ) {
    const scope = this.#requireScope(request.sessionId);
    const executionMode = executionModes[scope.agent];
    if (!serialQueueMode(executionMode)) throw new Error("session-unavailable");
    const live = await this.live(scope.sessionId);
    if (refreshRevision) {
      this.#assertLive(scope, live);
      request = { ...request, expectedRevision: Number(live.revision) };
    }
    this.#assertLive(scope, live, request.expectedRevision);
    if (!request.experimentalEnabled || request.runtimeBootId !== this.bootId)
      throw new Error("stale-or-disabled-control");
    const verify = prepare && (await prepare());
    const busy = sessionTurnInProgress(live.status);
    const admission = personalSendAdmission(request, fingerprint, scope.workspaceId, executionMode);
    const queued = this.#store.tryQueuePersonalSend(
      scope.key,
      admission,
      (database) => {
        if (!validClaudeDeviceId(request.deviceId) || live.status === "unsupported")
          throw new Error("queue-unavailable");
        if (blocksQueueAdd?.(scope.sessionId)) throw new Error("queue-add-blocked");
        if (
          request.historyReferences?.length ||
          request.resourceRefs?.length ||
          request.historyInputHash
        )
          throw new Error("invalid-queue-input");
        const input = acpQueueInput(request.input, request.text);
        assertEnqueue?.();
        this.#verifyQueuedUploads(scope.sessionId, request, input);
        verify?.(database);
        return { input, requiresAttachments: Array.isArray(input) };
      },
      {
        preservePause: true,
        ...(usesHeldAgyDrafts(serialQueueReceiptScope(scope)) && {
          archived: (database, state) =>
            heldAgyDraftIds(database, state.work, state.work, serialQueueReceiptScope(scope)),
        }),
        allowsWhilePaused: () => true,
        requiresQueue: requiresAcpQueue(
          forceQueue,
          busy || !!serialProviderQuota(executionMode, live),
        ),
        afterQueue: (state, _paused, database) =>
          recordActivationQueueItem(database, scope, state.work.at(-1)!),
      },
      this.bootId,
      scope,
    );
    if (queued?.appended) this.#retryQuota(scope, live, queued.itemId);
    return queued?.ack;
  }

  stopUserQueue(sessionId: string): void {
    const scope = this.scope(sessionId);
    if (!scope || !this.#hasActiveQueue(scope, this.#state(scope))) return;
    this.#releasePermits(scope);
    this.#store.stopUserSchedule(scope.key);
  }

  async control(
    value: unknown,
    delegated = false,
    report?: LeadReportDispatch,
    blocksQueueAdd?: (sessionId: string) => boolean,
    assertEnqueue?: () => void,
    nativeReorderPrefix?: readonly string[] | null,
    beforeAppend?: EffectSourceCheck,
  ): Promise<Record<string, unknown>> {
    const request = controlRequest.parse(value);
    const beforeQueueWithdrawal =
      request.operation === "queue-delete" ? report?.beforeQueueWithdrawal : undefined;
    if (request.operation !== "queue-add" && request.operation !== "queue-update")
      report = undefined;
    const scope = this.#requireScope(request.sessionId);
    const codex = this.codex !== undefined;
    const currentRuntimeBootId = scope.runtimeBootId ?? this.bootId;
    if (request.runtimeBootId !== currentRuntimeBootId)
      throw new Error("stale-or-disabled-control");
    const antigravity = executionModes[scope.agent] === executionModes.antigravity;
    if (antigravity && (beforeQueueWithdrawal || (report && request.operation === "queue-update")))
      return refusal(REMOTE_ERROR_CODES.queueItemUnavailableDetail);
    const structured = codex || structuredQueueOptions[scope.agent] !== undefined;
    const acpAdd =
      !structured &&
      request.operation === "queue-add" &&
      !delegated &&
      !report &&
      serialQueueMode(executionModes[scope.agent]);
    if (
      !structured &&
      ((request.input && !acpAdd) || request.historyReferences || request.historyInputHash)
    )
      throw new Error("invalid-queue-input");
    const prepare =
      request.operation === "queue-add"
        ? queueWriteOnCommit(() => this.captureQueueWrite?.(scope))
        : undefined;
    const live = await this.live(scope.sessionId);
    if (this.scope(scope.sessionId)?.key !== scope.key)
      throw new Error("session-workspace-mismatch");
    const verify = prepare && (await prepare());
    const diagnostic = recordProviderQueuePause(
      request.operation,
      scope.sessionId,
      () => this.#store.peek(scope.key, "no-wait"),
      this.pauseDiagnostic,
    );
    const leadGeneration = report
      ? withManagedLedgerReader(this.#store.dataDir, (database) =>
          retainedLeadGeneration(database, scope.sessionId),
        )
      : undefined;
    let refused = false;
    try {
      report?.beforeDispatch();
    } catch {
      refused = true;
    }
    const receipt: NonNullable<Parameters<ClaudeHostStateStore["command"]>[5]> = {
      sessionId: scope.sessionId,
      executionMode: executionModes[scope.agent],
      runtimeBootId: request.runtimeBootId,
      expectedRevision: codex ? undefined : request.expectedRevision,
    };
    let mutated = false;
    let addedItemId: string | undefined;
    const result = this.#store.serialCommand(
      scope,
      { ...request, serialQueueTarget: scope.key },
      scope.workspaceId,
      (state, database) => {
        if (
          codex &&
          !delegated &&
          !report &&
          request.operation === "queue-add" &&
          request.expectedRevision !== live.revision
        ) {
          this.#assertLive(scope, live);
          return refusal(REMOTE_ERROR_CODES.staleState);
        }
        this.#assertLive(scope, live, request.expectedRevision);
        if (live.status === "unsupported") throw new Error("queue-unavailable");
        if (request.operation === "queue-add" && blocksQueueAdd?.(scope.sessionId))
          return refusal(REMOTE_ERROR_CODES.sessionBusy);
        if (
          report &&
          (refused ||
            !leadGeneration ||
            retainedLeadGeneration(database, scope.sessionId) !== leadGeneration ||
            report.canQueueReport?.(database) === false)
        )
          return refusal(REMOTE_ERROR_CODES.accessChanged);
        if (
          request.operation === "queue-add" &&
          delegated &&
          !registeredClaudeTaskAllowed(
            database,
            scope.sessionId,
            request.requestId,
            request.deviceId,
          )
        )
          return refusal(REMOTE_ERROR_CODES.delegationPaused);
        if (
          delegated &&
          request.operation === "queue-add" &&
          state.paused &&
          serialQueueMode(executionModes[scope.agent])
        )
          return refusal(REMOTE_ERROR_CODES.workerQueuePaused);
        mutated = true;
        const target = serialQueueReceiptScope(scope);
        let snapshot: Set<string> | undefined;
        const held = ({ id }: ClaudeHostWork) =>
          (snapshot ??= heldAgyDraftIds(database, state.work, state.work, target)).has(id);
        const verified = (item: ClaudeHostWork) =>
          codex || serialQueueItemMayAdvance(database, state.work, item, target);
        if (request.operation === "queue-add") {
          if (state.work.filter((item) => isPendingWork(item) && !held(item)).length >= 100)
            return refusal(REMOTE_ERROR_CODES.queueLimit);
          const { input, requiresAttachments } = serialQueueAddition(
            request,
            codex ? "native-app" : acpAdd ? "acp" : structured ? "structured" : "text",
          );
          assertEnqueue?.();
          if (acpAdd) this.#verifyQueuedUploads(scope.sessionId, request, input);
          verify?.(database);
          const id = randomUUID();
          const item: ClaudeHostWork = {
            id,
            requestId: codex ? randomUUID() : privateQueueFirstAttempt(id, request.requestId),
            originRequestId: request.requestId,
            deviceId: request.deviceId,
            originDeviceId: request.deviceId,
            kind: "queue",
            status: "pending",
            input,
            createdAt: new Date().toISOString(),
            requiresAttachments,
            report: null,
            usage: null,
          };
          if (leadGeneration) {
            receipt.projectAgentLeadCreatedAt = leadGeneration;
            receipt.projectAgentReportRouting = report?.queueRouting;
          }
          if (report && typeof input === "string" && scopeChecksQueuedReports(scope)) {
            const members = readWorkerReportRequestMembers(
              database,
              scope.sessionId,
              request.requestId,
              input,
              true,
            );
            if (members?.length) item.workerReportIds = members;
          }
          this.#assertLive(scope, live, request.expectedRevision);
          const insertion = { ...request, currentRuntimeBootId };
          if (!authorizeQueueInsertion(database, state, insertion, item, false, beforeAppend))
            return refusal(REMOTE_ERROR_CODES.invalidInput);
          state.work.push(item);
          addedItemId = item.id; // Compatibility: Ordinary non-delegated queue admissions do not require dispatch-card mapping.
          if (
            delegated &&
            !bindWorkerDispatchQueueItem(
              database,
              scope.sessionId,
              request.deviceId,
              request.requestId,
              item.id,
            )
          )
            throw new Error(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
          recordActivationQueueItem(database, scope, item);
          return { completed: false, queuedSubmission: submission(item) };
        }
        if (request.operation === "queue-pause") {
          return applySerialQueuePause(state, codex);
        }
        if (request.operation === "queue-resume") {
          return applySerialQueueResume({
            providerQuota: serialProviderQuota(receipt.executionMode, live, database),
            state,
            codex,
            scope: serialQueueReceiptScope(scope),
            database,
            held,
            assertNoSerialPreflight: () => this.#assertNoSerialPreflight(scope),
          });
        }
        if (request.operation === "queue-reorder") {
          const reordered = serialQueueReorder(
            state.work,
            request.queuedSubmissionIds ?? [],
            nativeReorderPrefix,
            held,
          );
          if (!reordered) return refusal(REMOTE_ERROR_CODES.staleQueueOrder);
          const { order, pending, work } = reordered;

          if (!codex) {
            const target = serialQueueReceiptScope(scope);
            const facts = queueEvidenceSnapshot(database, state.work, target);
            if (
              !pending.every((item) =>
                serialQueueItemMayAdvance(database, state.work, item, target, facts),
              )
            )
              return refusal(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
          }
          authorizeSerialQueueChange(database, target, state, "edit", pending, order);
          state.work = work;
          return {};
        }
        const item = state.work.find(({ id }) => id === request.queuedSubmissionId);
        if (
          !item ||
          (item.status !== "pending" &&
            !(item.status === "unknown" && request.operation === "queue-delete"))
        )
          return refusal(REMOTE_ERROR_CODES.queueItemUnavailableDetail);
        const access = serialQueueItemAccess(item, structured, codex);
        if (held(item)) {
          if (
            request.operation !== "queue-delete" ||
            delegated ||
            beforeQueueWithdrawal ||
            !isHeldQueueWithdrawalRequest(scope, request, item.id) ||
            !mayDiscardHeldAgyDraft(database, state.work, item, target, request.deviceId)
          )
            return refusal(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
          item.status = "cancelled";
          item.outcomeUnconfirmed = true;
          return {};
        }
        if (access.unconfirmed || !verified(item))
          return refusal(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
        if (
          request.operation === "queue-delete" &&
          !mayWithdrawQueueItem(database, state.work, item, target)
        )
          return refusal(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
        if (beforeQueueWithdrawal) {
          if (item.status !== "pending" || access.protectedUpload)
            return refusal(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
          beforeQueueWithdrawal(database, item);
          stageEffectPermission(database, () => beforeQueueWithdrawal(database, item));
        }
        if (request.operation === "queue-update" && access.protectedUpload)
          return refusal(REMOTE_ERROR_CODES.queueAttachmentsEditUnsupported);
        const canTrackReport =
          !structuredQueueOptions[scope.agent] && request.operation === "queue-update";
        const origin = canTrackReport
          ? queuedLeadReportOrigin(database, scope.sessionId, item.id, item.originRequestId)
          : undefined;
        if (canTrackReport) {
          if (antigravity && origin !== undefined)
            return refusal(REMOTE_ERROR_CODES.queueItemUnavailableDetail);
          if (
            report &&
            (origin?.generation !== leadGeneration ||
              state.work.filter(isPendingWork).at(-1) !== item ||
              (report.expectedQueuedText !== undefined &&
                messageText(item.input) !== report.expectedQueuedText))
          )
            return refusal(REMOTE_ERROR_CODES.queueItemUnavailableDetail);
          if (
            origin !== undefined &&
            (request.input || request.historyReferences || request.historyInputHash)
          )
            return refusal(REMOTE_ERROR_CODES.queueAttachmentsEditUnsupported);
          // An edit can replace the origin request ID, but cannot change report ownership.
          receipt.projectAgentLeadCreatedAt = origin === null ? null : origin?.generation;
          if (origin)
            receipt.projectAgentReportRouting = report?.queueRouting
              ? mergeQueuedReportRouting(origin.routing, report.queueRouting)
              : origin.routing;
        }
        authorizeSerialQueueEdit(database, target, state, item, request);
        if (report) stageEffectPermission(database, () => report?.beforeDispatch());
        if (request.operation === "queue-delete" && access.protectedUpload) {
          const proof = withdrawQueuedUploads(
            database,
            this.#store.dataDir,
            this.environment,
            queuedUploadBinding(scope, executionModes[scope.agent], item),
            item.input,
            { requestId: request.requestId, work: state.work },
          );
          if (typeof proof === "string") return refusal(proof);
          receipt.queuedWithdrawal = proof.proof;
          receipt.withdrawalAttachment = proof;
        }
        if (
          item.originRequestId &&
          (request.operation === "queue-delete" || !structured || origin !== undefined)
        ) {
          state.settledRequests.push(item.originRequestId);
          state.settledRequests = state.settledRequests.slice(-200);
        }
        if (request.operation === "queue-delete") {
          state.work = state.work.filter((work) => work !== item);
          return {};
        }
        if (item.requiresAttachments && !request.input) {
          item.input = codex
            ? [
                { type: "text", text: serialQueueInput(undefined, request.text, false) },
                ...codexQueueParts.parse(item.input).filter(({ type }) => type !== "text"),
              ]
            : replaceQueueText(item.input, request.text);
        } else {
          item.input = codex
            ? codexQueueInput(request.input, request.text)
            : serialQueueInput(request.input, request.text, structured);
          item.requiresAttachments =
            Array.isArray(item.input) && item.input.some(({ type }) => type !== "text");
        }
        if (report && !structured && item.originRequestId && typeof item.input === "string")
          copyWorkerReportRequestProofInTransaction(
            database,
            scope.sessionId,
            item.originRequestId,
            request.requestId,
            item.input,
          );
        if (!structured || origin !== undefined) item.originRequestId = request.requestId;
        item.editedByDeviceId = request.deviceId;
        if (
          codex &&
          isActionPause(state) &&
          state.work.find(({ status }) => status === "pending") === item &&
          !state.queueResumeRequired
        ) {
          clearResolvedPause(state);
        }
        recordActivationQueueItem(database, scope, item);
        return { completed: false, queuedSubmission: submission(item) };
      },
      false,
      receipt,
      nativeReorderPrefix,
    );
    if (mutated && result.accepted === true) {
      if (request.operation === "queue-pause") this.#releasePermits(scope);
      if (addedItemId && !delegated && !report) this.#retryQuota(scope, live, addedItemId);
    }
    // Replayed receipts bypass the command callback and describe an earlier queue revision.
    if (mutated) diagnostic?.(result);
    return result;
  }
  tryQueuePersonalSend(
    scope: QueueScope,
    admission: PersonalSendAdmission,
    input: { input: unknown; requiresAttachments: boolean },
  ) {
    const current = this.scope(scope.sessionId);
    const boot = current?.runtimeBootId ?? this.bootId;
    if (
      current?.key !== scope.key ||
      admission.workspaceId !== scope.workspaceId ||
      admission.runtimeBootId !== boot
    )
      throw new Error("session-workspace-mismatch");
    return this.#store.tryQueuePersonalSend(scope.key, admission, () => input, {}, boot, scope)
      ?.ack;
  }
  #assertNoSerialPreflight(scope: QueueScope) {
    if (
      !this.codex &&
      [...this.#permits.values()].some((permit) => permit.scope.key === scope.key && permit.sending)
    )
      throw new Error(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
  }
  #releasePermit(id: string, permit: Permit): void {
    permit.revoked = true;
    this.#forgetPermit(id, permit);
    this.#store.releaseSerialAttempt(permit.scope, permit.item, !!permit.sending && !this.codex);
  }

  #forgetPermit(id: string, permit: Permit) {
    this.#store.releaseSerialReservation(permit.reservation);
    this.#permits.delete(id);
  }

  #releasePermits(scope: QueueScope, deviceId?: string): void {
    if (!deviceId) this.#quotaRetries.delete(scope.key);
    for (const [id, permit] of this.#permits)
      if (
        permit.scope.key === scope.key &&
        (!deviceId ||
          permit.item.deviceId === deviceId ||
          permit.item.editedByDeviceId === deviceId)
      )
        this.#releasePermit(id, permit);
  }
  invalidate(deviceId: string, quitting = false): void {
    for (const scope of this.#scopes()) {
      this.#releasePermits(scope, deviceId);
      const state = this.#state(scope);
      if (!this.#hasActiveQueue(scope, state, deviceId)) continue;
      this.#quotaRetries.delete(scope.key);
      this.#store.pause(
        scope.key,
        quitting ? "restart-confirmation-required" : "authorization-changed",
      );
    }
  }
  async scheduleList(onSkipped?: () => void) {
    for (const [id, permit] of this.#permits) {
      if (permit.expiresAt >= Date.now()) continue;
      this.#releasePermit(id, permit);
    }
    const scopes = this.#scopes(
      activeSerialQueueKeys(this.#store.dataDir, SERIAL_QUEUE_PREFIX, activeWorkStatuses),
    );
    if (this.#codexRecoveryRetries.size || this.#quotaRetries.size) {
      const active = new Set(scopes.map(({ key }) => key));
      for (const key of this.#codexRecoveryRetries.keys())
        if (!active.has(key)) this.#codexRecoveryRetries.delete(key);
      for (const key of this.#quotaRetries.keys())
        if (!active.has(key)) this.#quotaRetries.delete(key);
    }
    const sessions = [];
    for (const scope of scopes) {
      try {
        const stateAtStart = scopeRequiresReportCustody(scope)
          ? this.#store.peek(scope.key)
          : this.#state(scope);
        if (!this.#hasActiveQueue(scope, stateAtStart)) continue;
        if (this.codex) await this.#recoverCodexDispatch(scope);
        const live = await this.live(scope.sessionId);
        this.#assertLive(scope, live);
        const next =
          this.#dispatchReady(scope, live) && nativeQueueEmpty(scope, live)
            ? this.#store.next(scope.key, this.codex ? undefined : serialQueueReceiptScope(scope))
            : null;
        const available =
          next &&
          (!scopeChecksQueuedReports(scope) ||
            withManagedLedgerReader(this.#store.dataDir, (database) =>
              serialQueueReportBlocked(database, scope, next, this.queuedReports?.()),
            ) === false)
            ? next
            : null;
        const state = this.#state(scope);
        sessions.push(
          projectSerialScheduleCandidate(
            scope,
            live,
            state,
            available,
            this.bootId,
            !!this.codex,
            state?.work.some(isPendingWork) ?? false,
          ),
        );
      } catch {
        onSkipped?.();
      }
    }
    return sessions;
  }
  async observeSettings(sessionId: string, pending: Promise<unknown>): Promise<unknown> {
    // The serial ACP/DSH pause stores only a reason. A settings acknowledgement
    // cannot prove that the original item, generation and cause still match.
    if (!this.codex) return pending;
    const scope = this.scope(sessionId);
    const reply = await pending;
    if (
      scope &&
      this.scope(sessionId)?.key === scope.key &&
      reply &&
      typeof reply === "object" &&
      "accepted" in reply &&
      reply.accepted === true &&
      isActionPause(this.#state(scope) ?? { paused: false, reason: null })
    )
      this.#store.resumeSerialQueueIf(scope.key, isActionPause);
    return reply;
  }
  async schedule(value: unknown): Promise<Record<string, unknown>> {
    const request = scheduleRequest.parse(value);
    const scope = this.#requireScope(request.sessionId);
    if (request.runtimeBootId !== (scope.runtimeBootId ?? this.bootId))
      throw new Error("invalid-schedule-request");
    if (request.operation === "schedule-pause") {
      if (request.itemId || request.scheduledRequestId) {
        const paused = this.#store.pauseSerialQueueHead(
          scope,
          {
            itemId: request.itemId,
            requestId: request.scheduledRequestId,
            deviceId: request.deviceId,
          },
          request.reason ?? null,
        );
        if (paused) this.#releasePermits(scope);
        return { accepted: true, completed: true, schedulePaused: paused };
      }
      if (this.#hasActiveQueue(scope, this.#state(scope), request.deviceId)) {
        this.#releasePermits(scope);
        this.#store.pause(scope.key, request.reason ?? "authorization-ended");
      }
      return { accepted: true, completed: true };
    }
    const preparedPermit = () => {
      if (request.operation !== "schedule-dispatch") return;
      const permit = this.#permits.get(request.permitId);
      if (
        permit &&
        !permit.sending &&
        permit.scope.key === scope.key &&
        (permit.scope.runtimeBootId ?? this.bootId) === request.runtimeBootId &&
        permit.item.id === request.itemId &&
        permit.item.requestId === request.requestId &&
        permit.item.deviceId === request.deviceId &&
        permit.revision === request.expectedRevision &&
        permit.expiresAt >= Date.now()
      )
        return permit;
    };
    let live: State;
    let verify: QueueWriteCheck | undefined;
    try {
      live = await this.live(scope.sessionId);
      this.#assertLive(scope, live, request.expectedRevision);
      if (!this.#dispatchReady(scope, live)) throw new Error("session-busy");
      const prepare = this.captureQueueWrite?.(scope);
      verify = prepare && (await prepare());
    } catch (error) {
      if (request.operation === "schedule-prepare") throw error;
      const permit = preparedPermit();
      if (permit) this.#releasePermit(request.permitId, permit);
      return {
        accepted: false,
        completed: false,
        controlOutcome: REMOTE_CONTROL_OUTCOMES.notDispatched,
        reason: scheduleRejectionReason(error instanceof Error ? error.message : error),
      };
    }
    if (request.operation === "schedule-prepare") {
      this.#assertNoSerialPreflight(scope);
      if (!nativeQueueEmpty(scope, live)) return refusal(REMOTE_ERROR_CODES.workerBusy);
      const reservation = this.#store.reserveSerial(scope, request, verify);
      const permitId = randomUUID();
      this.#permits.set(permitId, {
        ...reservation,
        scope,
        revision: request.expectedRevision,
      });
      return {
        accepted: true,
        permitId,
        expectedRevision: request.expectedRevision,
        runtimeBootId: request.runtimeBootId,
        expiresAt: reservation.expiresAt,
      };
    }
    const permit = preparedPermit();
    if (!permit) throw new Error("schedule-permit-unavailable");
    if (!nativeQueueEmpty(scope, live)) {
      this.#releasePermit(request.permitId, permit);
      return refusal(REMOTE_ERROR_CODES.workerBusy);
    }
    permit.sending = true;
    const quotaRetry = this.#quotaRetries.get(scope.key);
    const mode = executionModes[scope.agent];
    const codex = this.codex !== undefined;
    if (codex) this.#codexDispatches.add(permit.item.requestId);
    let dispatchedAt: number | undefined;
    let heldByLead = false;
    let workerTaskRefused = false;
    let reportRefused = false;
    let reportHeld = false;
    let reportToReturn: QueuedLeadReport | undefined;
    const observeCustodyRefusal = (error: unknown) => {
      const refusal = serialQueueCustodyRefusal(error);
      if (!refusal) return;
      workerTaskRefused ||= refusal.kind === "worker";
      reportRefused ||= refusal.kind === "report";
      reportHeld ||= refusal.kind === "report-hold";
      heldByLead ||= refusal.kind === "lead-paused";
      reportToReturn ??= refusal.returnedReport;
    };
    const assertPermit: EffectSourceCheck = (clock) => {
      permit.revoked ||= permit.expiresAt < (clock?.wall ?? Date.now());
      if (permit.revoked || this.#permits.get(request.permitId) !== permit)
        throw new Error("schedule-permit-unavailable");
    };
    const assertBoundPermit = () => {
      assertPermit();
      if (this.scope(scope.sessionId)?.key !== scope.key)
        throw new Error("schedule-permit-unavailable");
    };
    const assertCurrent = withEffectPreparation(
      () => {
        if (codex && this.#state(scope)?.paused) throw new Error("schedule-paused");
        assertBoundPermit();
        try {
          if (
            !withManagedLedgerReader(this.#store.dataDir, (database) => {
              if (this.#store.isWorkerItemHeld(database, scope.key, permit.item)) {
                heldByLead = true;
                throw new Error(REMOTE_ERROR_CODES.delegationPaused);
              }
              if (codex)
                assertSerialQueueCustody(
                  database,
                  scope,
                  permit.item,
                  permit.workerTaskRequestId,
                  this.queuedReports?.(),
                  false,
                );
              else {
                assertSerialQueueWorkerTask(database, scope, permit.workerTaskRequestId);
                assertSerialQueueReportReady(database, scope, permit.item, this.queuedReports?.());
                assertSerialPreflight(
                  database,
                  scope.key,
                  permit.item,
                  serialQueueReceiptScope(scope),
                );
              }
              return true;
            })
          )
            throw new Error(REMOTE_ERROR_CODES.receiptUnavailable);
        } catch (error) {
          observeCustodyRefusal(error);
          throw error;
        }
      },
      combineEffectSources(assertPermit, permit.workerEffect),
    );
    let attachment: ReturnType<typeof queuedUploadDispatch> | undefined;
    let localUnwritten = true;
    const claimed: ObservedClaim = { registered: false };
    const recordLocalRefusal = () => (localUnwritten = dispatchedAt === undefined);
    const verifyBeforeMark = beforeScheduledControlWrite(assertCurrent, recordLocalRefusal);
    const beforeNativeDispatch = () => {
      try {
        markDispatch();
      } catch (error) {
        observeCustodyRefusal(error);
        localUnwritten = dispatchedAt === undefined;
        throw error;
      }
    };
    const markDispatch = () => {
      assertCurrent();
      if (quotaRetry && !this.#dispatchReady(scope, live, quotaRetry))
        throw new Error("session-busy");
      try {
        dispatchedAt = this.#store.dispatchSerial(
          scope,
          permit.item.id,
          permit.reservation,
          sendRequest,
          claimed.registered,
          verify,
        );
        observeScheduledQueueTerminal(permit, dispatchedAt);
      } catch (error) {
        heldByLead ||=
          error instanceof Error && error.message === REMOTE_ERROR_CODES.delegationPaused;
        throw error;
      }
      if (!codex) this.#forgetPermit(request.permitId, permit);
    };
    let result: State;
    let adapterReturned = false;
    let sendRequest = queuedSendRequest(request, permit.item.input);
    let nativeEffect: ReturnType<typeof captureDshQueuedEffect> | undefined;
    try {
      if (!codex && permit.item.dispatchedAt !== undefined)
        throw new Error(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
      if (!codex) assertCurrent();
      const prompt = serialQueueMode(mode)
        ? assertQueuedAcpAttachments(permit.item.input, permit.item.requiresAttachments)
        : undefined;
      if (prompt) {
        sendRequest = queuedSendRequest(request, prompt);
        attachment = queuedUploadDispatch(
          this.#store.dataDir,
          this.environment,
          queuedUploadBinding(scope, mode, permit.item),
          sendRequest,
        );
      }
      if (!codex)
        nativeEffect = captureDshQueuedEffect(
          this,
          scope,
          permit,
          () => dispatchedAt,
          verifyBeforeMark,
          { authority: this.queuedReports?.(), refused: observeCustodyRefusal },
        );
      localUnwritten = false;
      const response = await observeControlClaim(
        sendRequest.requestId,
        claimed,
        () =>
          this.send(
            sendRequest,
            beforeNativeDispatch,
            request.restrictNativePolicy !== false ||
              queueEditIsCrossDevice(permit.item.editedByDeviceId, request.deviceId),
            permit.item,
            nativeEffect?.check ?? assertCurrent,
            attachment,
          ),
        codex ? undefined : verifyBeforeMark,
        codex
          ? undefined
          : {
              ...sendRequest,
              key: scope.key,
              itemId: permit.item.id,
              frozenProof: permit.frozenProof,
              fingerprint: scheduledSendFingerprint(sendRequest, mode),
              workspaceId: scope.workspaceId,
              nativeId: scope.nativeId,
              executionMode: mode,
              assertPermit: beforeScheduledControlWrite(assertBoundPermit, recordLocalRefusal),
            },
      );
      adapterReturned = true;
      result = response && typeof response === "object" ? (response as State) : {};
    } catch (error) {
      observeCustodyRefusal(error);
      result =
        dispatchedAt !== undefined
          ? { accepted: false, controlOutcome: "unknown", reason: "control-outcome-unconfirmed" }
          : {
              accepted: false,
              controlOutcome: "not-dispatched",
              reason: scheduleRejectionReason(error instanceof Error ? error.message : error),
            };
    } finally {
      nativeEffect?.release();
      if (codex) {
        this.#codexDispatches.delete(permit.item.requestId);
        if (this.#codexStarts.delete(permit.item.requestId))
          result = { accepted: true, controlOutcome: "accepted" };
      }
    }
    const revoked =
      dispatchedAt === undefined &&
      (permit.revoked ||
        permit.expiresAt < Date.now() ||
        this.#permits.get(request.permitId) !== permit);
    permit.revoked ||= revoked;
    this.#forgetPermit(request.permitId, permit);
    if (revoked && codex) {
      this.#store.releaseSerialAttempt(scope, permit.item, false);
      return { ...refusal("schedule-permit-unavailable"), schedulePaused: false };
    }
    if (this.scope(scope.sessionId)?.key !== scope.key && !codex) {
      this.#store.releaseSerialAttempt(scope, permit.item, true);
      return refusal("schedule-permit-unavailable");
    }
    if (
      dispatchedAt === undefined &&
      this.#store
        .peek(scope.key)
        ?.work.some(
          ({ requestId, withdrawnBy }) =>
            requestId === permit.item.requestId && withdrawnBy === REMOTE_ERROR_CODES.workerRemoved,
        )
    )
      return refusal(REMOTE_ERROR_CODES.workerRemoved);
    // The local flags survive an adapter dropping the refusal reason. After a
    // native add, settle only when the adapter can prove it withdrew the input.
    const refusedDuringWork =
      (workerTaskRefused || reportRefused) &&
      (dispatchedAt === undefined || (codex && result.controlOutcome === "not-dispatched"));
    const observation = {
      dispatchedAt,
      registrationObserved: claimed.registered,
      revoked,
      noRegistrationProof:
        localUnwritten ||
        claimed.refusedBeforeClaim === true ||
        (!permit.frozenProof && adapterReturned),
      source: claimed.source,
      reportHeld,
    };
    if (refusedDuringWork) {
      let reportReturnFailed = false;
      let settled: ReturnType<typeof settleRefusedQueueWork>;
      try {
        settled = this.#store.withdrawRefusedSerialAttempt(scope, permit.item, {
          worker: workerTaskRefused,
          reportRefused,
          canRemove: isPendingWork,
          report: reportToReturn,
          ...(!codex && { serial: { request: sendRequest, result, attempt: observation } }),
          returnReport: (report, db) => {
            try {
              const authority = this.queuedReports?.();
              if (!authority) throw new Error("report-pump-unavailable");
              return authority.return(report, db);
            } catch (error) {
              reportReturnFailed = true;
              throw error;
            }
          },
        });
      } catch (error) {
        if (!reportReturnFailed) throw error;
        if (dispatchedAt !== undefined)
          this.#settleCodexDispatch(scope, permit.item, "not-dispatched", "dispatched");
        else this.#store.releaseClaim(scope.key, permit.item.id);
        return refusal(REMOTE_ERROR_CODES.workerBusy);
      }
      if (settled) {
        settled.wake?.();
        return { ...refusal(REMOTE_ERROR_CODES.accessChanged), completed: true };
      }
    }
    if (quotaRetry && this.#quotaRetries.get(scope.key) === quotaRetry)
      this.#quotaRetries.delete(scope.key);
    let schedulePaused = false;
    const reason = result.reason ?? result.error;
    let rejection: ReturnType<typeof scheduleRejection>;
    rejection = scheduleRejection(reason, result.controlOutcome);
    if (!codex) {
      const settlement = this.#store.settleSerialDispatch({
        original: permit.item,
        request: sendRequest,
        target: serialQueueReceiptScope(scope),
        result,
        attempt: observation,
        rejection,
        reason,
        heldByLead,
      });
      schedulePaused = settlement.schedulePaused;
      rejection = settlement.rejection as ReturnType<typeof scheduleRejection>;
      if (settlement.verdict === "accepted") attachment?.accepted();
      else if (revoked) return { ...refusal("schedule-permit-unavailable"), schedulePaused };
      else if (settlement.verdict !== "rotated") result = unconfirmedScheduleDispatch;
    } else if (
      dispatchedAt !== undefined &&
      result.accepted === true &&
      result.controlOutcome !== "unknown" &&
      result.controlOutcome !== "not-dispatched"
    ) {
      this.#store.completeCodexDispatch(scope, permit.item.requestId);
    } else {
      const codexRefusal =
        dispatchedAt !== undefined &&
        result.controlOutcome === "not-dispatched" &&
        reason === SCHEDULE_DISPATCH_REFUSED;
      if (result.accepted === true) rejection = "unknown";
      schedulePaused = this.#store.settleCodexAttempt(scope, permit.item, {
        rejection,
        reason,
        refused: codexRefusal,
        heldByLead,
      });
      if (rejection === "unknown") result = unconfirmedScheduleDispatch;
    }
    const busy = structuredQueueOptions[scope.agent]?.busy;
    if (
      result.accepted !== true &&
      rejection === "transient" &&
      busy !== undefined &&
      reason === busy
    )
      return refusal(REMOTE_ERROR_CODES.workerBusy);
    const marked = dispatchedAt !== undefined && result.controlOutcome !== "unknown";
    return { ...result, schedulePaused, scheduleNative: result.scheduleNative ?? marked };
  }
}

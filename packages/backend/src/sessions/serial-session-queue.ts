import { controlRequest, refusal, scheduleRequest, serialQueueKey } from "./serial-queue-requests";
export { isSerialQueueControl } from "./serial-queue-requests";
import type { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  REMOTE_CAPABILITIES,
  REMOTE_CONTROL_OUTCOMES,
  sessionTurnInProgress,
  REMOTE_ERROR_CODES,
  queueEditIsCrossDevice,
} from "@agentkib/runtime-protocol";
import { z } from "zod";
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
import {
  queuedWorkerTaskRequestId,
  registeredQueuedWorkerTask,
} from "../orchestration-turn-sources";
import type { LeadReportDispatch } from "../message-lead-reports";
import {
  mergeQueuedReportRouting,
  retainedLeadGeneration,
  queuedLeadReportOrigin,
  type QueuedLeadReport,
  type QueuedLeadReportAuthority,
} from "../orchestration/queued-lead-report";
import {
  bindWorkerDispatchQueueItem,
  notifyWorkerDispatchHistory,
} from "../orchestration/worker-dispatch-ledger";
import { privateQueueFirstAttempt } from "./queue-private-evidence";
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
  serialQueueInput,
  serialQueuePreview,
} from "./serial-queue-input";
import type { QueuedAcpDispatch } from "../acp-prompt-attachments";
import {
  projectQueuedUploadReceipt,
  queuedAcpUploadsEnabled,
  queuedUploadBinding,
  queuedUploadDispatch,
  verifyQueuedUploadAdmission,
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
import { messageText } from "../session-events";
import { queueEvidenceSnapshot } from "./queue-evidence-snapshot";
import {
  beforeScheduledControlWrite,
  observeControlClaim,
  type ObservedClaim,
} from "./control-claim-observation";
import { resetQueuedDispatchAttempt } from "./queue-dispatch-attempt";
import {
  activeSerialQueueKeys,
  isActionPause,
  clearResolvedPause,
  workerQueuePause,
  serialSubmission as submission,
  assertQueuedDispatchAttempt,
  assertSerialQueueWrite,
  assertSerialPreflight,
  authorizeSerialQueueChange,
  authorizeSerialQueueEdit,
  authorizeSerialQueuePreparation,
  unconfirmedScheduleDispatch,
  recordQueueDispatchPause,
  releaseSerialQueueItem,
  queuedSendRequest,
  scheduledSendFingerprint,
  sameQueuedDispatchAttempt,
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

export type SerialQueueTarget = {
  agent: "codex" | "devin" | "antigravity" | "deepseek-harness";
  workspaceId: string;
  nativeId: string;
  runtimeBootId?: string;
};
type QueueScope = SerialQueueTarget & { sessionId: string; key: string };
const serialQueueReceiptScope = (scope: QueueScope) => ({
  ...scope,
  executionMode: executionModes[scope.agent],
});
type State = Record<string, unknown>;
type Permit = {
  scope: QueueScope;
  item: ClaudeHostWork;
  revision: number;
  expiresAt: number;
  frozenProof?: import("./queue-private-evidence").FrozenQueueProof;
  workerTaskRequestId?: string;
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
const executionModes = {
  codex: "codex-managed",
  devin: "devin-print",
  antigravity: "antigravity-acp-managed",
  "deepseek-harness": "dsh-follower",
} as const satisfies Record<SerialQueueTarget["agent"], string>;
const structuredQueueOptions: Partial<
  Record<SerialQueueTarget["agent"], { busy: string; nativeQueueEmpty: (live: State) => boolean }>
> = {
  "deepseek-harness": {
    busy: "dsh-idle-prompt-busy",
    nativeQueueEmpty: (live) => live.queuedCount === 0,
  },
};
const uploadSupport = z.object({
  attachments: z.object({
    available: z.literal(true),
    attachmentKinds: z.object({ image: z.boolean(), files: z.boolean() }),
  }),
});
const sessionForQueueKey = (key: string) =>
  key.slice(SERIAL_QUEUE_PREFIX.length, key.lastIndexOf(":"));
const nativeQueueEmpty = (scope: QueueScope, live: State) =>
  structuredQueueOptions[scope.agent]?.nativeQueueEmpty(live) ?? true;
const ready = (live: State, retryQuota = false) =>
  live.status === "idle" &&
  live.sendEnabled === true &&
  live.activity !== "compacting" &&
  (!live.usageLimit || retryQuota);
/** Durable inputs taken one at a time by a provider's guarded send. */
export class SerialSessionQueue {
  #store: ClaudeHostStateStore;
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
      assertCurrent: () => void,
      queued?: QueuedAcpDispatch,
    ) => Promise<unknown>,
    private readonly changed?: (sessionId: string) => void,
    private readonly receiptTarget = target,
    private readonly codex?: CodexSerialQueue,
    private readonly queuedReports?: () => QueuedLeadReportAuthority | undefined,
    private readonly environment: NodeJS.ProcessEnv = {},
  ) {
    this.#store = new ClaudeHostStateStore(dataDir, bootId, {
      requireQueueConfirmation: true,
      scheduleChanged: (key) => this.changed?.(sessionForQueueKey(key)),
      workerSessionId: sessionForQueueKey,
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

  #workerTaskRequestId(scope: QueueScope, item: ClaudeHostWork): string | undefined {
    const origin = item.originRequestId;
    if (!origin) return;
    return (
      withManagedLedgerReader(this.#store.dataDir, (database) =>
        queuedWorkerTaskRequestId(database, scope.sessionId, item.id, origin),
      ) ?? undefined
    );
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
        settled = this.#store.retireUnconfirmedScheduleAttempt(scope.key, item.requestId);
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
    this.#store.update(scope.key, (state, database) => {
      const current = state.work.find(
        (work) =>
          work.id === item.id &&
          work.requestId === item.requestId &&
          work.deviceId === item.deviceId &&
          work.status === status,
      );
      if (!current) return;
      if (outcome === "not-dispatched")
        resetQueuedDispatchAttempt(database, scope.sessionId, current, true);
      else {
        current.status = "succeeded";
        current.input = "";
        if (current.originRequestId) state.settledRequests.push(current.originRequestId);
        state.settledRequests = state.settledRequests.slice(-200);
      }
      if (
        state.reason === "control-outcome-unconfirmed" &&
        !state.queueResumeRequired &&
        !state.work.some((work) => work.status === "unknown" || work.status === "dispatched")
      ) {
        clearResolvedPause(state);
      }
    });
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
        else this.#permits.delete(id);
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

  list(sessionId: string, limit = 100, scope = this.#requireScope(sessionId)) {
    const state = this.codex ? this.#store.peek(scope.key, "no-wait", true) : this.#state(scope);
    const codex = this.codex !== undefined;
    const stale = !!(codex && state && state.bootId !== this.bootId);
    const structured = codex || structuredQueueOptions[scope.agent] !== undefined;
    return {
      sessionId,
      paused: state?.paused ?? false,
      requiresResume: state?.paused ?? false,
      reason: state?.reason ?? null,
      data: (state?.work ?? [])
        .filter(isPendingWork)
        .slice(0, Math.min(100, Math.max(1, limit)))
        .map((item) => {
          const access = serialQueueItemAccess(item, structured, codex);
          return {
            ...submission(item),
            hasAttachments: access.hasAttachments,
            ...(codex ? codexQueuePreview(item.input) : serialQueuePreview(item.input)),
            actions: {
              update:
                !stale && item.status === "pending" && !access.protectedUpload
                  ? { available: true }
                  : { available: false, reason: REMOTE_ERROR_CODES.queueItemUnavailableDetail },
              delete:
                stale || access.unconfirmed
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

  acpWorkerAdmission(sessionId: string) {
    const scope = this.scope(sessionId);
    if (!scope) return;
    const state = this.#state(scope);
    const work = state?.work.filter(isPendingWork) ?? [];
    const backlog =
      work.length > 0 &&
      withManagedLedgerReader(this.#store.dataDir, (database) =>
        hasEligibleQueueWork(database, sessionId, work),
      ) !== false;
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

  #admitEnqueue(
    sessionId: string,
    request: { requestId: string; deviceId?: string },
    input: unknown,
    verifyAcpUploads: boolean,
    assertEnqueue?: () => void,
  ) {
    assertEnqueue?.();
    if (verifyAcpUploads)
      verifyQueuedUploadAdmission(this.#store.dataDir, this.environment, sessionId, request, input);
  }

  async tryQueueAcpSend(
    request: ManagedControlRequest,
    fingerprint: string,
    blocksQueueAdd?: (id: string) => boolean,
    assertEnqueue?: () => void,
  ) {
    const scope = this.#requireScope(request.sessionId);
    const executionMode = executionModes[scope.agent];
    if (!serialQueueMode(executionMode)) throw new Error("session-unavailable");
    const live = await this.live(scope.sessionId);
    this.#assertLive(scope, live, request.expectedRevision);
    if (!request.experimentalEnabled || request.runtimeBootId !== this.bootId)
      throw new Error("stale-or-disabled-control");
    const busy = sessionTurnInProgress(live.status);
    const admission = personalSendAdmission(request, fingerprint, scope.workspaceId, executionMode);
    const queued = this.#store.tryQueuePersonalSend(
      scope.key,
      admission,
      () => {
        if (!validClaudeDeviceId(request.deviceId) || live.status === "unsupported")
          throw new Error("queue-unavailable");
        if (blocksQueueAdd?.(scope.sessionId)) throw new Error("session-busy");
        if (
          request.historyReferences?.length ||
          request.resourceRefs?.length ||
          request.historyInputHash
        )
          throw new Error("invalid-queue-input");
        const input = acpQueueInput(request.input, request.text);
        this.#admitEnqueue(scope.sessionId, request, input, true, assertEnqueue);
        return { input, requiresAttachments: Array.isArray(input) };
      },
      {
        preservePause: true,
        allowsWhilePaused: () => true,
        requiresQueue: (state, _sessionId, paused) =>
          paused ||
          busy ||
          state.work.some((work) => work.status === "dispatched" || work.status === "unknown"),
        afterQueue: (state, _paused, database) =>
          recordActivationQueueItem(database, scope, state.work.at(-1)!),
      },
    );
    if (queued?.appended) this.#retryQuota(scope, live, queued.itemId);
    return queued?.ack;
  }

  stopUserQueue(sessionId: string): void {
    const scope = this.scope(sessionId);
    if (!scope || !this.#state(scope)?.work.some(isPendingWork)) return;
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
    const live = await this.live(scope.sessionId);
    if (this.scope(scope.sessionId)?.key !== scope.key)
      throw new Error("session-workspace-mismatch");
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
    const result = this.#store.command(
      scope.key,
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
        const verified = (item: ClaudeHostWork) =>
          codex ||
          serialQueueItemMayAdvance(database, state.work, item, serialQueueReceiptScope(scope));
        if (request.operation === "queue-add") {
          if (state.work.filter(isPendingWork).length >= 100)
            return refusal(REMOTE_ERROR_CODES.queueLimit);
          const input = codex
            ? codexQueueInput(request.input, request.text)
            : acpAdd
              ? acpQueueInput(request.input, request.text)
              : serialQueueInput(request.input, request.text, structured);
          this.#admitEnqueue(scope.sessionId, request, input, acpAdd, assertEnqueue);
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
            requiresAttachments:
              Array.isArray(input) && (!codex || input.some(({ type }) => type !== "text")),
            report: null,
            usage: null,
          };
          if (leadGeneration) {
            receipt.projectAgentLeadCreatedAt = leadGeneration;
            receipt.projectAgentReportRouting = report?.queueRouting;
          }
          this.#assertLive(scope, live, request.expectedRevision);
          const insertion = { ...request, currentRuntimeBootId };
          if (!authorizeQueueInsertion(database, state, insertion, item))
            return refusal(REMOTE_ERROR_CODES.invalidInput);
          state.work.push(item);
          addedItemId = item.id;
          if (delegated)
            bindWorkerDispatchQueueItem(
              database,
              scope.sessionId,
              request.deviceId,
              request.requestId,
              item.id,
            );
          recordActivationQueueItem(database, scope, item);
          return { completed: false, queuedSubmission: submission(item) };
        }
        if (request.operation === "queue-pause") {
          state.paused = true;
          state.reason = "user-paused";
          if (codex)
            for (const item of state.work) if (item.status === "claimed") item.status = "pending";
          return {};
        }
        if (request.operation === "queue-resume") {
          if (state.work.some(({ status }) => status === "unknown" || status === "dispatched"))
            throw new Error("control-outcome-unconfirmed");
          this.#assertNoSerialPreflight(scope);
          if (
            !codex &&
            !serialPendingOriginsVerified(database, state, serialQueueReceiptScope(scope))
          )
            return refusal(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
          state.paused = false;
          state.reason = null;
          delete state.queueResumeRequired;
          delete state.userScheduleStopped;
          for (const item of state.work) delete item.requiresUpgradeResume;
          return {};
        }
        if (request.operation === "queue-reorder") {
          const requestedIds = request.queuedSubmissionIds ?? [];
          // A host reorder can leave the native prefix in place, but cannot move native items.
          if (
            nativeReorderPrefix === null ||
            nativeReorderPrefix?.some((id, index) => requestedIds[index] !== id) ||
            new Set(requestedIds).size !== requestedIds.length
          )
            return refusal(REMOTE_ERROR_CODES.staleQueueOrder);
          const orderedIds = requestedIds.slice(nativeReorderPrefix?.length);
          const pending = state.work.filter((work) => work.status === "pending");
          const pendingById = new Map(pending.map((work) => [work.id, work]));
          if (
            orderedIds.length !== pending.length ||
            !orderedIds.every((id) => pendingById.has(id))
          )
            return refusal(REMOTE_ERROR_CODES.staleQueueOrder);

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
          authorizeSerialQueueChange(database, scope.key, state, "edit", pending, orderedIds);
          let index = 0;
          state.work = state.work.map((work) =>
            work.status === "pending" ? pendingById.get(orderedIds[index++]!)! : work,
          );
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
        if (access.unconfirmed || !verified(item))
          return refusal(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
        if (beforeQueueWithdrawal) {
          if (item.status !== "pending" || access.protectedUpload)
            return refusal(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
          beforeQueueWithdrawal(database, item);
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
        authorizeSerialQueueEdit(database, scope.key, state, item, request);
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
          receipt.queuedWithdrawal = proof;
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
    );
    if (mutated && result.accepted === true) {
      if (request.operation === "queue-pause") this.#releasePermits(scope);
      if (addedItemId && !delegated && !report) this.#retryQuota(scope, live, addedItemId);
    }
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
    return this.#store.tryQueuePersonalSend(scope.key, admission, () => input, {}, boot)?.ack;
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
    this.#permits.delete(id);
    this.#store.update(permit.scope.key, (state) =>
      releaseSerialQueueItem(state, permit.item, !!permit.sending && !this.codex),
    );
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
      if (!state?.work.some((item) => item.deviceId === deviceId && isPendingWork(item))) continue;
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
        if (!this.#state(scope)?.work.some(isPendingWork)) continue;
        if (this.codex) await this.#recoverCodexDispatch(scope);
        const live = await this.live(scope.sessionId);
        this.#assertLive(scope, live);
        const next =
          this.#dispatchReady(scope, live) && nativeQueueEmpty(scope, live)
            ? this.#store.next(scope.key, this.codex ? undefined : serialQueueReceiptScope(scope))
            : null;
        const state = this.#state(scope);
        sessions.push({
          sessionId: scope.sessionId,
          agent: scope.agent,
          workspaceId: scope.workspaceId,
          runtimeBootId: scope.runtimeBootId ?? this.bootId,
          revision: live.revision,
          paused: state?.paused ?? false,
          pending: state?.work.some(isPendingWork) ?? false,
          next: next
            ? {
                itemId: next.id,
                requestId: next.requestId,
                originRequestId: next.originRequestId,
                ...(structuredQueueOptions[scope.agent] && {
                  retryVersion: createHash("sha256")
                    .update(JSON.stringify(next.input))
                    .digest("hex"),
                }),
                deviceId: next.deviceId,
                originDeviceId: next.originDeviceId,
                editedByDeviceId: next.editedByDeviceId,
                kind: "queue" as const,
                requiresAttachments: serialQueueItemAccess(
                  next,
                  !!this.codex || !!structuredQueueOptions[scope.agent],
                  !!this.codex,
                ).hasAttachments,
              }
            : null,
        });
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
      this.#store.update(scope.key, (state) => {
        if (isActionPause(state) && !state.queueResumeRequired) clearResolvedPause(state);
      });
    return reply;
  }

  async schedule(value: unknown): Promise<Record<string, unknown>> {
    const request = scheduleRequest.parse(value);
    const scope = this.#requireScope(request.sessionId);
    if (request.runtimeBootId !== (scope.runtimeBootId ?? this.bootId))
      throw new Error("invalid-schedule-request");
    if (request.operation === "schedule-pause") {
      if (request.itemId || request.scheduledRequestId) {
        const paused = this.#store.update(scope.key, (state) => {
          const next = state.work.find(
            ({ status }) => status === "pending" || status === "claimed",
          );
          if (
            state.paused ||
            !next ||
            next.id !== request.itemId ||
            next.requestId !== request.scheduledRequestId ||
            next.deviceId !== request.deviceId
          )
            return false;
          state.paused = true;
          state.reason = request.reason ?? null;
          return true;
        });
        if (paused) this.#releasePermits(scope);
        return { accepted: true, completed: true, schedulePaused: paused };
      }
      if (
        this.#state(scope)?.work.some(
          (item) => item.deviceId === request.deviceId && isPendingWork(item),
        )
      ) {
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
    try {
      live = await this.live(scope.sessionId);
      this.#assertLive(scope, live, request.expectedRevision);
      if (!this.#dispatchReady(scope, live)) throw new Error("session-busy");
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
      let frozenProof: Permit["frozenProof"];
      this.#assertNoSerialPreflight(scope);
      if (!nativeQueueEmpty(scope, live)) return refusal(REMOTE_ERROR_CODES.workerBusy);
      const item = this.#store.claim(
        scope.key,
        request.itemId,
        request.deviceId,
        this.codex ? undefined : serialQueueReceiptScope(scope),
        (proof) => (frozenProof = proof),
        (item, state) => authorizeSerialQueuePreparation(request, scope, this.bootId, item, state),
      );
      const permitId = randomUUID();
      const expiresAt = Date.now() + 15_000;
      this.#permits.set(permitId, {
        scope,
        item,
        revision: request.expectedRevision,
        expiresAt,
        frozenProof,
        workerTaskRequestId: this.#workerTaskRequestId(scope, item),
      });
      return {
        accepted: true,
        permitId,
        expectedRevision: request.expectedRevision,
        runtimeBootId: request.runtimeBootId,
        expiresAt,
      };
    }
    const permit = preparedPermit();
    if (!permit) throw new Error("schedule-permit-unavailable");
    permit.sending = true;
    const quotaRetry = this.#quotaRetries.get(scope.key);
    const mode = executionModes[scope.agent];
    const codex = this.codex !== undefined;
    if (codex) this.#codexDispatches.add(permit.item.requestId);
    let dispatchedAt: number | undefined;
    let heldByLead = false;
    let workerTaskRefused = false;
    let reportRefused = false;
    let reportToReturn: QueuedLeadReport | undefined;
    const checkWorkerTask = (database: DatabaseSync) => {
      if (
        permit.workerTaskRequestId &&
        !registeredQueuedWorkerTask(database, scope.sessionId, permit.workerTaskRequestId)
      ) {
        workerTaskRefused = true;
        throw new Error(REMOTE_ERROR_CODES.accessChanged);
      }
    };
    const checkReport = (database: DatabaseSync, item: ClaudeHostWork) => {
      if (structuredQueueOptions[scope.agent] || !item.originRequestId) return;
      const origin = queuedLeadReportOrigin(
        database,
        scope.sessionId,
        item.id,
        item.originRequestId,
      );
      if (origin === undefined) return;
      if (
        origin &&
        retainedLeadGeneration(database, scope.sessionId) === origin.generation &&
        typeof item.input === "string"
      ) {
        const candidate = {
          sessionId: scope.sessionId,
          deviceId: item.deviceId,
          itemId: item.id,
          attemptRequestId: item.requestId,
          originRequestId: item.originRequestId,
          text: item.input,
          ...origin,
        };
        const decision = this.queuedReports?.()?.check(database, candidate) ?? "return";
        if (decision === "send") return item.originRequestId;
        if (decision === "return") reportToReturn = candidate;
      }
      reportRefused = true;
      throw new Error(REMOTE_ERROR_CODES.accessChanged);
    };
    const assertPermit = () => {
      permit.revoked ||= permit.expiresAt < Date.now();
      if (
        permit.revoked ||
        this.#permits.get(request.permitId) !== permit ||
        this.scope(scope.sessionId)?.key !== scope.key
      )
        throw new Error("schedule-permit-unavailable");
    };
    const assertCurrent = () => {
      if (codex && this.#state(scope)?.paused) throw new Error("schedule-paused");
      assertPermit();
      if (
        !withManagedLedgerReader(this.#store.dataDir, (database) => {
          if (this.#store.isWorkerItemHeld(database, scope.key, permit.item)) {
            heldByLead = true;
            throw new Error(REMOTE_ERROR_CODES.delegationPaused);
          }
          checkWorkerTask(database);
          if (codex) checkReport(database, permit.item);
          else
            assertSerialPreflight(database, scope.key, permit.item, serialQueueReceiptScope(scope));
          return true;
        })
      )
        throw new Error(REMOTE_ERROR_CODES.receiptUnavailable);
    };
    let attachment: ReturnType<typeof queuedUploadDispatch> | undefined;
    let localUnwritten = true;
    const claimed: ObservedClaim = { registered: false };
    const recordLocalRefusal = () => (localUnwritten = dispatchedAt === undefined);
    const beforeNativeDispatch = () => {
      try {
        markDispatch();
      } catch (error) {
        localUnwritten = dispatchedAt === undefined;
        throw error;
      }
    };
    const markDispatch = () => {
      assertCurrent();
      if (quotaRetry && !this.#dispatchReady(scope, live, quotaRetry))
        throw new Error("session-busy");
      try {
        dispatchedAt = this.#store.dispatched(
          scope.key,
          permit.item.id,
          (database, item, state) => {
            assertQueuedDispatchAttempt(item, permit.item);
            checkWorkerTask(database);
            const originRequestId = checkReport(database, item);
            if (!codex)
              assertSerialQueueWrite(
                database,
                sendRequest,
                serialQueueReceiptScope(scope),
                claimed.registered,
                state,
                item,
              );
            // ACP anchors the native echo to this attempt's request ID.
            if (!codex && originRequestId && typeof item.input === "string")
              copyWorkerReportRequestProofInTransaction(
                database,
                scope.sessionId,
                originRequestId,
                item.requestId,
                item.input,
              );
          },
        );
      } catch (error) {
        heldByLead ||=
          error instanceof Error && error.message === REMOTE_ERROR_CODES.delegationPaused;
        throw error;
      }
      if (!codex) this.#permits.delete(request.permitId);
    };
    let result: State;
    let adapterReturned = false;
    let sendRequest = queuedSendRequest(request, permit.item.input);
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
          prompt,
        );
      }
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
            assertCurrent,
            attachment,
          ),
        codex ? undefined : beforeScheduledControlWrite(assertCurrent, recordLocalRefusal),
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
              assertPermit: beforeScheduledControlWrite(assertPermit, recordLocalRefusal),
            },
      );
      adapterReturned = true;
      result = response && typeof response === "object" ? (response as State) : {};
    } catch (error) {
      result =
        dispatchedAt !== undefined
          ? { accepted: false, controlOutcome: "unknown", reason: "control-outcome-unconfirmed" }
          : {
              accepted: false,
              controlOutcome: "not-dispatched",
              reason: scheduleRejectionReason(error instanceof Error ? error.message : error),
            };
    } finally {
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
    this.#permits.delete(request.permitId);
    if (revoked && codex) {
      this.#store.update(scope.key, (state) => releaseSerialQueueItem(state, permit.item, false));
      return { ...refusal("schedule-permit-unavailable"), schedulePaused: false };
    }
    if (this.scope(scope.sessionId)?.key !== scope.key && !codex) {
      this.#store.update(scope.key, (state) => releaseSerialQueueItem(state, permit.item, !codex));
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
    };
    if (refusedDuringWork) {
      let reportReturnFailed = false;
      let settled: ReturnType<typeof settleRefusedQueueWork>;
      try {
        settled = this.#store.update(scope.key, (state, database) =>
          settleRefusedQueueWork(state, database, permit.item, serialQueueReceiptScope(scope), {
            worker: workerTaskRefused,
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
          }),
        );
      } catch (error) {
        if (!reportReturnFailed) throw error;
        if (dispatchedAt !== undefined)
          this.#settleCodexDispatch(scope, permit.item, "not-dispatched", "dispatched");
        else this.#store.releaseClaim(scope.key, permit.item.id);
        return refusal(REMOTE_ERROR_CODES.workerBusy);
      }
      if (settled) {
        if (settled.lead) notifyWorkerDispatchHistory(this.#store.dataDir, settled.lead);
        settled.wake?.();
        return { ...refusal(REMOTE_ERROR_CODES.accessChanged), completed: true };
      }
    }
    if (quotaRetry && this.#quotaRetries.get(scope.key) === quotaRetry)
      this.#quotaRetries.delete(scope.key);
    let schedulePaused = false;
    const reason = result.reason ?? result.error;
    let rejection: ReturnType<typeof scheduleRejection> = scheduleRejection(
      reason,
      result.controlOutcome,
    );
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
      this.#store.complete(
        scope.key,
        permit.item.requestId,
        { success: true, usage: null },
        scope.sessionId,
      );
    } else {
      const codexRefusal =
        dispatchedAt !== undefined &&
        result.controlOutcome === "not-dispatched" &&
        reason === SCHEDULE_DISPATCH_REFUSED;
      if (result.accepted === true) rejection = "unknown";
      this.#store.update(scope.key, (state, database) => {
        const item = state.work.find((work) => sameQueuedDispatchAttempt(work, permit.item));
        if (!item || (item.status !== "claimed" && item.status !== "dispatched")) return;
        if (rejection === "unknown") item.status = "unknown";
        else resetQueuedDispatchAttempt(database, scope.sessionId, item, true);
        schedulePaused = recordQueueDispatchPause(
          state,
          rejection,
          reason,
          codexRefusal,
          heldByLead,
        );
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
    return {
      ...result,
      schedulePaused,
      scheduleNative: dispatchedAt !== undefined && result.controlOutcome !== "unknown",
    };
  }
}

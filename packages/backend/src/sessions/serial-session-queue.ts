import type { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  REMOTE_CAPABILITIES,
  REMOTE_CONTROL_OUTCOMES,
  sessionTurnInProgress,
  REMOTE_ERROR_CODES,
  queueEditIsCrossDevice,
  type RemoteErrorCode,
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
  settleWorkerDispatchQueueItem,
} from "../orchestration/worker-dispatch-ledger";
import { recordActivationQueueItem } from "./provider-activation-work";
import { registeredClaudeTaskAllowed } from "../agents/claude/claude-worker-delegation";
import { serialQueuePrefix as SERIAL_QUEUE_PREFIX } from "./worker-queue-withdrawal";
import { replaceQueueText, serialQueueInput, serialQueuePreview } from "./serial-queue-input";
import { serialQueueMode } from "./validate/serial-queue";
import {
  fixesQueuedSetting,
  hasEligibleQueueWork,
  PersonalQueueRetry,
  personalSendAdmission,
  type PersonalQuotaProof,
  type PersonalSendAdmission,
  type QueuedSettingsSave,
} from "./queue-personal-send";
import type { ManagedControlRequest } from "./control-admission";
import { messageText } from "../session-events";
import { resetQueuedDispatchAttempt } from "./queue-dispatch-attempt";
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
type State = Record<string, unknown>;
type Permit = {
  scope: QueueScope;
  item: ClaudeHostWork;
  revision: number;
  expiresAt: number;
  workerTaskRequestId?: string;
  sending?: boolean;
  quotaRetry?: PersonalQueueRetry;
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
const operations = [
  "queue-add",
  "queue-update",
  "queue-delete",
  "queue-reorder",
  "queue-pause",
  "queue-resume",
] as const;

export function isSerialQueueControl(operation: unknown): boolean {
  return operations.some((candidate) => candidate === operation);
}

function refusal(reason: RemoteErrorCode) {
  return {
    accepted: false,
    completed: false,
    controlOutcome: REMOTE_CONTROL_OUTCOMES.notDispatched,
    reason,
  };
}

const identifiers = {
  sessionId: z.string().min(1).max(256),
  requestId: z.uuid(),
  deviceId: z.string().refine(validClaudeDeviceId),
  runtimeBootId: z.string(),
};
const controlRequest = z
  .strictObject({
    ...identifiers,
    operation: z.enum(operations),
    expectedRevision: z.number().int().nonnegative(),
    experimentalEnabled: z.literal(true),
    text: z
      .string()
      .max(64 * 1024)
      .optional(),
    input: z.array(z.unknown()).min(1).max(32).optional(),
    historyInputHash: z.string().max(256).optional(),
    historyReferences: z.array(z.unknown()).max(32).optional(),
    queuedSubmissionId: z.uuid().optional(),
    // A mixed reorder includes already-visible native IDs, which are opaque strings.
    queuedSubmissionIds: z.array(z.string().min(1).max(256)).max(100).optional(),
    publicInputHash: z.string().max(256).optional(),
  })
  .refine(
    ({ operation, queuedSubmissionIds }) =>
      (operation === "queue-reorder") === (queuedSubmissionIds !== undefined),
  );
const scheduleTarget = {
  ...identifiers,
  expectedRevision: z.number().int().nonnegative(),
  itemId: z.uuid(),
};
const scheduleRequest = z.discriminatedUnion("operation", [
  z.strictObject({ ...scheduleTarget, operation: z.literal("schedule-prepare") }),
  z.strictObject({
    ...scheduleTarget,
    operation: z.literal("schedule-dispatch"),
    permitId: z.uuid(),
    restrictNativePolicy: z.boolean().optional(),
  }),
  z.strictObject({
    ...identifiers,
    operation: z.literal("schedule-pause"),
    reason: z.string().max(256).optional(),
    itemId: z.uuid().optional(),
    scheduledRequestId: z.uuid().optional(),
  }),
]);
function activeSerialQueueKeys(dataDir: string): string[] {
  return (
    withManagedLedgerReader(dataDir, (db) => {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='claude_host_states'").get())
        return [];
      return db
        .prepare(`
      SELECT session_id FROM claude_host_states
      WHERE session_id >= ? AND session_id < ?
        AND CASE WHEN json_valid(record) THEN EXISTS (
          SELECT 1 FROM json_each(record, '$.work') AS item
          WHERE CASE WHEN item.type = 'object'
            THEN json_extract(item.value, '$.status') IN (${activeWorkStatuses.map(() => "?").join(",")})
          END
        ) END`)
        .all(SERIAL_QUEUE_PREFIX, `${SERIAL_QUEUE_PREFIX}\uffff`, ...activeWorkStatuses)
        .map(({ session_id }) => String(session_id));
    }) ?? []
  );
}
const sessionForQueueKey = (key: string) =>
  key.slice(SERIAL_QUEUE_PREFIX.length, key.lastIndexOf(":"));

const nativeQueueEmpty = (scope: QueueScope, live: State) =>
  structuredQueueOptions[scope.agent]?.nativeQueueEmpty(live) ?? true;

const ready = (live: State, retryQuota = false) =>
  live.status === "idle" &&
  live.sendEnabled === true &&
  live.activity !== "compacting" &&
  (!live.usageLimit || retryQuota);

const codexQueueParts = z
  .array(z.looseObject({ type: z.string().min(1).max(64) }))
  .min(1)
  .max(32);

function codexQueueInput(input: unknown, text: string | undefined) {
  if (input === undefined) return serialQueueInput(undefined, text, false);
  if (text !== undefined) throw new Error("invalid-queue-input");
  const parts = codexQueueParts.parse(input);
  if (Buffer.byteLength(JSON.stringify(parts), "utf8") > 256 * 1024)
    throw new Error("invalid-queue-input");
  return parts;
}

function codexQueuePreview(input: unknown) {
  if (typeof input === "string") return serialQueuePreview(input);
  const parts = codexQueueParts.safeParse(input).data ?? [];
  const content = parts.map(({ type, text }) =>
    type === "text" && typeof text === "string"
      ? { type, text }
      : { type: ["localImage", "computerPath", "skill"].includes(type) ? type : "file" },
  );
  return {
    text: content.flatMap((part) => ("text" in part ? [part.text] : [])).join("\n"),
    input: content,
  };
}

function isActionPause(state: Pick<ClaudeHostState, "paused" | "reason">): boolean {
  return (
    state.paused &&
    state.reason !== "authorization-changed" &&
    scheduleRejection(state.reason, REMOTE_CONTROL_OUTCOMES.notDispatched) === "user-action"
  );
}

function clearResolvedPause(state: ClaudeHostState): void {
  // Resolving a setting or an uncertain native attempt still leaves the person's stop in force.
  state.paused = state.userScheduleStopped === true;
  state.reason = state.paused ? "cancelled" : null;
}

function submission(item: ClaudeHostWork) {
  return {
    id: item.id,
    requestId: item.requestId,
    clientUserMessageId: item.originRequestId,
    status: item.status,
  };
}

/** Durable inputs taken one at a time by a provider's guarded send. */
export class SerialSessionQueue {
  #store: ClaudeHostStateStore;
  #permits = new Map<string, Permit>();
  #quotaRetries = new Map<string, PersonalQueueRetry>();
  #quotaSettings = new WeakMap<object, { previousRevision: number; revision: number }>();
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
      personalRetry?: true,
    ) => Promise<unknown>,
    private readonly changed?: (sessionId: string) => void,
    private readonly receiptTarget = target,
    private readonly codex?: CodexSerialQueue,
    private readonly queuedReports?: () => QueuedLeadReportAuthority | undefined,
    private readonly personalQuotaProof?: (id: string) => PersonalQuotaProof | undefined,
  ) {
    this.#store = new ClaudeHostStateStore(dataDir, bootId, {
      requireQueueConfirmation: true,
      scheduleChanged: (key) => this.changed?.(sessionForQueueKey(key)),
      workerSessionId: sessionForQueueKey,
    });
  }

  get stateStore() {
    return this.#store;
  }

  scope(sessionId: string, target = this.target(sessionId)): QueueScope | undefined {
    if (!target || !target.workspaceId || !target.nativeId) return;
    const identity = createHash("sha256")
      .update(JSON.stringify([target.agent, target.workspaceId, target.nativeId]))
      .digest("hex");
    return { ...target, sessionId, key: `${SERIAL_QUEUE_PREFIX}${sessionId}:${identity}` };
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

  #retryQuota(scope: QueueScope, live: State, itemId: string, prior?: PersonalQuotaProof) {
    if (live.executionMode !== executionModes.devin || !live.usageLimit || !ready(live, true))
      return;
    const state = this.#state(scope);
    if (!state || state.paused || typeof live.revision !== "number") return;
    const proof = this.personalQuotaProof?.(scope.sessionId);
    if (this.personalQuotaProof && !proof) return;
    if (prior && (!prior.current() || prior.generation !== proof?.generation)) return;
    // Only a verified chain of saves in the same quota window can advance this admission.
    const settings = prior && this.#quotaSettings.get(prior.generation);
    const revision =
      settings && live.revision >= settings.previousRevision && live.revision < settings.revision
        ? settings.revision
        : live.revision;
    let retry = this.#quotaRetries.get(scope.key);
    if (!retry || retry.revision !== revision || !retry.current()) {
      retry = new PersonalQueueRetry(revision, proof);
      this.#quotaRetries.set(scope.key, retry);
    }
    retry.add(state, itemId);
  }

  #dispatchReady(
    scope: QueueScope,
    live: State,
    observed: PersonalQueueRetry | undefined,
  ): boolean {
    if (this.codex)
      return live.usageLimitPending !== true && (this.codex?.canDispatch?.(live) ?? ready(live));
    const retry = this.#quotaRetries.get(scope.key);
    // The live read cannot invalidate a retry admitted or transferred while it was pending.
    if (retry !== observed) return false;
    if (!retry) return ready(live);
    const state = this.#state(scope);
    if (live.usageLimit && retry.revision === live.revision) {
      const current = retry.current();
      // A settings refusal can park the intent. Explicit pauses revoke it separately.
      if (current || state?.paused)
        return retry.retained(state)
          ? current && retry.active(state) && ready(live, true)
          : ready(live);
    }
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
    // The policy transaction already parked the items. Retry eligibility must end
    // here too, even when there was no checked-out permit or intervening schedule read.
    if (executionModes[agent] === executionModes.devin) this.#quotaRetries.clear();
    for (const [id, permit] of this.#permits)
      if (permit.scope.agent === agent) this.#permits.delete(id);
  }

  #scopes(keys = this.#store.keysWithPrefix(SERIAL_QUEUE_PREFIX)): QueueScope[] {
    return keys.flatMap((key) => {
      const scope = this.scope(sessionForQueueKey(key));
      return scope?.key === key ? [scope] : [];
    });
  }

  #assertLive(scope: QueueScope, live: State, expectedRevision?: number): void {
    if (
      this.scope(scope.sessionId)?.key !== scope.key ||
      live.sessionId !== scope.sessionId ||
      live.workspaceId !== scope.workspaceId
    )
      throw new Error("session-workspace-mismatch");
    if (
      live.runtimeBootId !== (scope.runtimeBootId ?? this.bootId) ||
      (expectedRevision !== undefined && expectedRevision !== live.revision)
    )
      throw new Error("stale-or-disabled-control");
  }

  owns(sessionId: string, itemId: string): boolean {
    const scope = this.scope(sessionId);
    return !!scope && this.#store.peek(scope.key)?.work.some(({ id }) => id === itemId) === true;
  }

  features(sessionId: string, live: State, experimentalEnabled: boolean, stopPausesQueue = true) {
    const scope = this.scope(sessionId);
    const readable = !!scope && live.status !== "unsupported";
    const writable = readable && experimentalEnabled;
    const state = scope && this.#state(scope);
    const unresolved = state?.work.some(
      ({ status }) => status === "unknown" || status === "dispatched",
    );
    const grant = (available: boolean, reason = "queue-unavailable") =>
      available ? { available: true } : { available: false, reason };
    return {
      queue: grant(writable),
      ...(stopPausesQueue &&
        writable && { [REMOTE_CAPABILITIES.session.stopPausesQueue]: { available: true } }),
      "queue-list": grant(readable),
      "queue-add": grant(writable),
      "queue-update": grant(writable),
      "queue-delete": grant(writable),
      "queue-reorder": grant(writable),
      "queue-steer": grant(false, "unsupported-operation"),
      "queue-pause": grant(writable && !state?.paused),
      "queue-resume": grant(
        writable && state?.paused === true && !unresolved,
        unresolved ? "control-outcome-unconfirmed" : "queue-unavailable",
      ),
    };
  }

  list(sessionId: string, limit = 100) {
    const scope = this.#requireScope(sessionId);
    const state = this.#state(scope);
    return {
      sessionId,
      paused: state?.paused ?? false,
      requiresResume: state?.paused ?? false,
      reason: state?.reason ?? null,
      data: (state?.work ?? [])
        .filter(isPendingWork)
        .slice(0, Math.min(100, Math.max(1, limit)))
        .map((item) => ({
          ...submission(item),
          hasAttachments: item.requiresAttachments,
          ...(this.codex ? codexQueuePreview(item.input) : serialQueuePreview(item.input)),
          actions: {
            update:
              item.status === "pending" &&
              (!item.requiresAttachments || this.codex || structuredQueueOptions[scope.agent])
                ? { available: true }
                : { available: false, reason: REMOTE_ERROR_CODES.queueItemUnavailableDetail },
            delete:
              this.codex && item.status === "unknown"
                ? { available: false, reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed }
                : item.status === "pending" || item.status === "unknown"
                  ? { available: true }
                  : { available: false, reason: REMOTE_ERROR_CODES.queueItemUnavailableDetail },
          },
        })),
    };
  }

  hasPersonalQuotaRetry(id: string): boolean {
    const scope = this.scope(id);
    if (!scope) return false;
    const retry = this.#quotaRetries.get(scope.key);
    return !!retry && retry.current() && retry.active(this.#state(scope));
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
    return {
      workerQueueBacklog: backlog,
      ...(state?.paused && {
        workerQueue: {
          paused: true,
          reason:
            state.reason === "user-paused" || state.reason === "cancelled" ? "user" : "system",
          requiresResume: true,
          canQueue: false,
        },
      }),
    };
  }

  async tryQueueAcpSend(
    request: ManagedControlRequest,
    fingerprint: string,
    blocksQueueAdd?: (id: string) => boolean,
  ) {
    const scope = this.#requireScope(request.sessionId);
    const executionMode = executionModes[scope.agent];
    if (!serialQueueMode(executionMode)) throw new Error("session-unavailable");
    const quotaProof = this.personalQuotaProof?.(scope.sessionId);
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
        return {
          input: serialQueueInput(request.input, request.text, false),
          requiresAttachments: false,
        };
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
    if (queued?.appended) this.#retryQuota(scope, live, queued.itemId, quotaProof);
    return queued?.ack;
  }

  stopUserQueue(sessionId: string): void {
    const scope = this.scope(sessionId);
    if (!scope || !this.#state(scope)?.work.some(isPendingWork)) return;
    this.#store.stopUserSchedule(scope.key);
    this.#releasePermits(scope);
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
    if (request.operation !== "queue-add" && request.operation !== "queue-update")
      report = undefined;
    const scope = this.#requireScope(request.sessionId);
    if (request.runtimeBootId !== (scope.runtimeBootId ?? this.bootId))
      throw new Error("stale-or-disabled-control");
    const codex = this.codex !== undefined;
    const structured = codex || structuredQueueOptions[scope.agent] !== undefined;
    if (!structured && (request.input || request.historyReferences || request.historyInputHash))
      throw new Error("invalid-queue-input");
    const quotaProof =
      request.operation === "queue-add" && !delegated && !report
        ? this.personalQuotaProof?.(scope.sessionId)
        : undefined;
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
            retainedLeadGeneration(database, scope.sessionId) !== leadGeneration)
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
        if (request.operation === "queue-add") {
          if (state.work.filter(isPendingWork).length >= 100)
            return refusal(REMOTE_ERROR_CODES.queueLimit);
          const input = codex
            ? codexQueueInput(request.input, request.text)
            : serialQueueInput(request.input, request.text, structured);
          assertEnqueue?.();
          const item: ClaudeHostWork = {
            id: randomUUID(),
            requestId: randomUUID(),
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
          for (const item of state.work) if (item.status === "claimed") item.status = "pending";
          return {};
        }
        if (request.operation === "queue-resume") {
          if (state.work.some(({ status }) => status === "unknown" || status === "dispatched"))
            throw new Error("control-outcome-unconfirmed");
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

          // Only pending rows can move. A permit's claimed row stays fenced in place.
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
        // The original native add may still own a pending submission. Removing only
        // the host row here would discard the proof needed to settle that attempt.
        if (codex && item.status === "unknown")
          return refusal(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
        const canTrackReport =
          !structuredQueueOptions[scope.agent] && request.operation === "queue-update";
        const origin = canTrackReport
          ? queuedLeadReportOrigin(database, scope.sessionId, item.id, item.originRequestId)
          : undefined;
        if (canTrackReport) {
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
        if (!structured && (item.requiresAttachments || request.input))
          return refusal(REMOTE_ERROR_CODES.queueAttachmentsEditUnsupported);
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
        // The accepted merge promotes the update receipt to the queue item's origin.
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
      if (
        request.operation === "queue-pause" ||
        (request.operation === "queue-reorder" && this.#quotaRetries.has(scope.key))
      )
        this.#releasePermits(scope);
      if (addedItemId && !delegated && !report)
        this.#retryQuota(scope, live, addedItemId, quotaProof);
    }
    return result;
  }

  tryQueuePersonalSend(
    scope: QueueScope,
    admission: PersonalSendAdmission,
    input: { input: unknown; requiresAttachments: boolean },
  ) {
    if (
      this.scope(scope.sessionId)?.key !== scope.key ||
      admission.workspaceId !== scope.workspaceId ||
      admission.runtimeBootId !== (scope.runtimeBootId ?? this.bootId)
    )
      throw new Error("session-workspace-mismatch");
    return this.#store.tryQueuePersonalSend(scope.key, admission, () => input, {})?.ack;
  }

  #releasePermit(id: string, permit: Permit): void {
    this.#store.update(permit.scope.key, (state) => {
      const item = state.work.find(({ id }) => id === permit.item.id);
      if (item?.requestId !== permit.item.requestId || item.deviceId !== permit.item.deviceId)
        return;
      if (item.status !== "claimed" && !(permit.sending && item.status === "pending")) return;
      item.status = "pending";
      // The old send may have opened a receipt while waiting at native preflight.
      if (permit.sending) item.requestId = randomUUID();
    });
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
    const scopes = this.#scopes(activeSerialQueueKeys(this.#store.dataDir));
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
        const quotaRetry = this.#quotaRetries.get(scope.key);
        const live = await this.live(scope.sessionId);
        this.#assertLive(scope, live);
        const next =
          this.#dispatchReady(scope, live, quotaRetry) && nativeQueueEmpty(scope, live)
            ? this.#store.next(scope.key)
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
                requiresAttachments: next.requiresAttachments,
              }
            : null,
        });
      } catch {
        // A stale or unavailable provider cannot authorize dispatch.
        onSkipped?.();
      }
    }
    return sessions;
  }

  settingsSaved(sessionId: string, saved: QueuedSettingsSave): void {
    const scope = this.scope(sessionId);
    const state = scope && this.#state(scope);
    if (
      !scope ||
      state?.queueResumeRequired ||
      state?.work.some(({ status }) => status === "dispatched" || status === "unknown")
    )
      return;
    if (saved.quotaGeneration) {
      const previous = this.#quotaSettings.get(saved.quotaGeneration);
      if (!previous || saved.revision > previous.revision)
        this.#quotaSettings.set(saved.quotaGeneration, {
          previousRevision:
            previous?.revision === saved.previousRevision
              ? previous.previousRevision
              : saved.previousRevision,
          revision: saved.revision,
        });
    }
    if (!state) return;
    if (isActionPause(state) && fixesQueuedSetting(state.reason, saved))
      this.#store.update(scope.key, (current) => {
        if (current.revision === state.revision && current.reason === state.reason)
          clearResolvedPause(current);
      });
    const current = this.#state(scope);
    const retry =
      current && !current.userScheduleStopped
        ? this.#quotaRetries.get(scope.key)?.afterSettings(current, saved)
        : undefined;
    if (!retry) return;

    // A saved setting can replace a revision, but it cannot reuse a preflight permit.
    this.#quotaRetries.set(scope.key, retry);
    for (const [id, permit] of this.#permits)
      if (permit.scope.key === scope.key) this.#releasePermit(id, permit);
    this.changed?.(sessionId);
  }

  async observeSettings(sessionId: string, pending: Promise<unknown>): Promise<unknown> {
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
        if (!isActionPause(state) || state.queueResumeRequired) return;
        clearResolvedPause(state);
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
    const observed = this.#quotaRetries.get(scope.key);
    try {
      live = await this.live(scope.sessionId);
      this.#assertLive(scope, live, request.expectedRevision);
      const prepared = preparedPermit();
      if (
        (prepared && prepared.quotaRetry !== observed) ||
        !this.#dispatchReady(scope, live, observed)
      )
        throw new Error("session-busy");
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
      if (!nativeQueueEmpty(scope, live)) return refusal(REMOTE_ERROR_CODES.workerBusy);
      const item = this.#store.claim(scope.key, request.itemId, request.deviceId);
      if (item.requestId !== request.requestId) {
        this.#store.releaseClaim(scope.key, item.id);
        throw new Error("stale-schedule-item");
      }
      const permitId = randomUUID();
      const expiresAt = Date.now() + 15_000;
      this.#permits.set(permitId, {
        scope,
        item,
        revision: request.expectedRevision,
        expiresAt,
        workerTaskRequestId: this.#workerTaskRequestId(scope, item),
        quotaRetry: this.#quotaRetries.get(scope.key),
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
    const { quotaRetry } = permit;
    const codex = this.codex !== undefined;
    if (codex) this.#codexDispatches.add(permit.item.requestId);
    let dispatched = false;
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
      if (structuredQueueOptions[scope.agent]) return;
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
          text: item.input,
          ...origin,
        };
        const decision =
          this.queuedReports?.()?.check(database, candidate, quotaRetry ? true : undefined) ??
          "return";
        if (decision === "hold") throw new Error(REMOTE_ERROR_CODES.reportLeadUsageLimited);
        if (decision === "send") return item.originRequestId;
        if (decision === "return") reportToReturn = candidate;
      }
      reportRefused = true;
      throw new Error(REMOTE_ERROR_CODES.accessChanged);
    };
    const assertCurrent = () => {
      if (codex && this.#state(scope)?.paused) throw new Error("schedule-paused");
      if (
        this.#permits.get(request.permitId) !== permit ||
        permit.expiresAt < Date.now() ||
        this.scope(scope.sessionId)?.key !== scope.key
      )
        throw new Error("schedule-permit-unavailable");
      if (
        !withManagedLedgerReader(this.#store.dataDir, (database) => {
          if (this.#store.isWorkerItemHeld(database, scope.key, permit.item)) {
            heldByLead = true;
            throw new Error(REMOTE_ERROR_CODES.delegationPaused);
          }
          checkWorkerTask(database);
          if (codex) checkReport(database, permit.item);
          return true;
        })
      )
        throw new Error(REMOTE_ERROR_CODES.receiptUnavailable);
    };
    const beforeNativeDispatch = () => {
      assertCurrent();
      if (quotaRetry && !this.#dispatchReady(scope, live, quotaRetry))
        throw new Error("session-busy");
      try {
        this.#store.dispatched(scope.key, permit.item.id, (database, item) => {
          checkWorkerTask(database);
          const originRequestId = checkReport(database, item);
          // ACP anchors the native echo to this attempt's request ID.
          if (!codex && originRequestId && typeof item.input === "string")
            copyWorkerReportRequestProofInTransaction(
              database,
              scope.sessionId,
              originRequestId,
              item.requestId,
              item.input,
            );
        });
      } catch (error) {
        heldByLead ||=
          error instanceof Error && error.message === REMOTE_ERROR_CODES.delegationPaused;
        throw error;
      }
      if (!codex) this.#permits.delete(request.permitId);
      dispatched = true;
    };
    let result: State;
    try {
      const response = await this.send(
        {
          operation: "send",
          sessionId: scope.sessionId,
          requestId: request.requestId,
          deviceId: request.deviceId,
          runtimeBootId: request.runtimeBootId,
          expectedRevision: request.expectedRevision,
          experimentalEnabled: true,
          ...(typeof permit.item.input === "string"
            ? { text: permit.item.input }
            : { input: permit.item.input }),
        },
        beforeNativeDispatch,
        // An edit by a different device cannot inherit the queue owner's full access.
        request.restrictNativePolicy !== false ||
          queueEditIsCrossDevice(permit.item.editedByDeviceId, request.deviceId),
        permit.item,
        assertCurrent,
        quotaRetry ? true : undefined,
      );
      result = response && typeof response === "object" ? (response as State) : {};
    } catch (error) {
      result = dispatched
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
    if (!dispatched && this.#permits.get(request.permitId) !== permit)
      return {
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "schedule-permit-unavailable",
      };
    this.#permits.delete(request.permitId);
    if (
      !dispatched &&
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
    if (
      (workerTaskRefused || reportRefused) &&
      (!dispatched || result.controlOutcome === "not-dispatched")
    ) {
      let wake: (() => void) | void = undefined;
      if (reportToReturn) {
        try {
          const authority = this.queuedReports?.();
          if (!authority) throw new Error("report-pump-unavailable");
          wake = authority.return(reportToReturn);
        } catch {
          if (dispatched)
            this.#settleCodexDispatch(scope, permit.item, "not-dispatched", "dispatched");
          else this.#store.releaseClaim(scope.key, permit.item.id);
          return refusal(REMOTE_ERROR_CODES.workerBusy);
        }
      }
      const settledLead = this.#store.update(scope.key, (state, database) => {
        const item = state.work.find(({ id }) => id === permit.item.id);
        if (
          workerTaskRefused &&
          (item?.requestId !== permit.item.requestId || !isPendingWork(item))
        )
          return;
        state.work = state.work.filter(({ id }) => id !== permit.item.id);
        if (permit.item.originRequestId)
          state.settledRequests = [...state.settledRequests, permit.item.originRequestId].slice(
            -200,
          );
        if (workerTaskRefused)
          return settleWorkerDispatchQueueItem(database, scope.sessionId, permit.item.id, {
            status: "not-dispatched",
            reason: REMOTE_ERROR_CODES.accessChanged,
          })?.lead_id;
      });
      if (settledLead) notifyWorkerDispatchHistory(this.#store.dataDir, settledLead);
      wake?.();
      return { ...refusal(REMOTE_ERROR_CODES.accessChanged), completed: true };
    }
    // Removing an ineligible report or task above did not attempt the model.
    // A confirmed refusal leaves the personal intent parked until an explicit new send.
    // A native write or an uncertain result consumes it.
    if (quotaRetry && this.#quotaRetries.get(scope.key) === quotaRetry) {
      if (
        (!dispatched || result.controlOutcome === "not-dispatched") &&
        result.controlOutcome !== "unknown"
      )
        quotaRetry.suspend(result.reason ?? result.error);
      else this.#quotaRetries.delete(scope.key);
    }
    let schedulePaused = false;
    if (
      !dispatched ||
      result.accepted !== true ||
      result.controlOutcome === "unknown" ||
      result.controlOutcome === "not-dispatched"
    ) {
      const busy = structuredQueueOptions[scope.agent]?.busy;
      const reason = result.reason ?? result.error;
      // A confirmed Codex refusal follows a native write. An expired permit can
      // carry the same reason without reaching that write.
      const codexRefusal =
        codex &&
        dispatched &&
        result.controlOutcome === "not-dispatched" &&
        reason === SCHEDULE_DISPATCH_REFUSED;
      const rejection =
        result.accepted === true ? "unknown" : scheduleRejection(reason, result.controlOutcome);
      const held =
        heldByLead && rejection !== "unknown" && reason === REMOTE_ERROR_CODES.delegationPaused;
      this.#store.update(scope.key, (state, database) => {
        const item = state.work.find(({ requestId }) => requestId === permit.item.requestId);
        if (item && ["claimed", "dispatched"].includes(item.status)) {
          if (rejection === "unknown") item.status = "unknown";
          else if (codex) resetQueuedDispatchAttempt(database, scope.sessionId, item, true);
          else {
            item.status = "pending";
            item.requestId = randomUUID();
          }
        }
        if (
          !held &&
          ((rejection === "unknown" && !codex) ||
            ((codexRefusal || rejection !== "transient") && !state.paused))
        ) {
          schedulePaused = true;
          state.paused = true;
          state.reason =
            rejection === "unknown"
              ? "control-outcome-unconfirmed"
              : scheduleRejectionReason(reason);
        }
      });
      if (rejection === "transient" && busy !== undefined && reason === busy)
        return refusal(REMOTE_ERROR_CODES.workerBusy);
      if (rejection === "unknown")
        result = {
          accepted: false,
          controlOutcome: "unknown",
          reason: "control-outcome-unconfirmed",
        };
    } else {
      this.#store.complete(
        scope.key,
        permit.item.requestId,
        { success: true, usage: null },
        scope.sessionId,
      );
    }
    return {
      ...result,
      schedulePaused,
      scheduleNative: dispatched && result.controlOutcome !== "unknown",
    };
  }
}

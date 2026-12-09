import { createHash, randomUUID } from "node:crypto";
import {
  REMOTE_CONTROL_OUTCOMES,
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
import type { LeadReportDispatch } from "../message-lead-reports";
import {
  mergeQueuedReportRouting,
  retainedLeadGeneration,
  queuedLeadReportOrigin,
  type QueuedLeadReport,
  type QueuedLeadReportAuthority,
} from "../orchestration/queued-lead-report";
import { bindWorkerDispatchQueueItem } from "../orchestration/worker-dispatch-ledger";
import { recordActivationQueueItem } from "./provider-activation-work";
import { registeredClaudeTaskAllowed } from "../agents/claude/claude-worker-delegation";
import { serialQueuePrefix as SERIAL_QUEUE_PREFIX } from "./worker-queue-withdrawal";
import { replaceQueueText, serialQueueInput, serialQueuePreview } from "./serial-queue-input";
import type { PersonalSendAdmission } from "./queue-personal-send";
import { scheduleRejection, scheduleRejectionReason } from "../schedule-rejection";

export type SerialQueueTarget = {
  agent: "devin" | "antigravity" | "deepseek-harness";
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
  sending?: boolean;
};

const executionModes: Record<SerialQueueTarget["agent"], string> = {
  devin: "devin-print",
  antigravity: "antigravity-acp-managed",
  "deepseek-harness": "dsh-follower",
};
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
    queuedSubmissionIds: z.array(z.uuid()).max(100).optional(),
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
const nativeQueueEmpty = (scope: QueueScope, live: State) =>
  structuredQueueOptions[scope.agent]?.nativeQueueEmpty(live) ?? true;

const ready = (live: State) =>
  live.status === "idle" &&
  live.sendEnabled === true &&
  live.activity !== "compacting" &&
  !live.usageLimit;

function isActionPause(state: Pick<ClaudeHostState, "paused" | "reason">): boolean {
  return (
    state.paused &&
    state.reason !== "authorization-changed" &&
    scheduleRejection(state.reason, REMOTE_CONTROL_OUTCOMES.notDispatched) === "user-action"
  );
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
    ) => Promise<unknown>,
    private readonly changed?: (sessionId: string) => void,
    private readonly receiptTarget = target,
    private readonly queuedReports?: () => QueuedLeadReportAuthority | undefined,
  ) {
    this.#store = new ClaudeHostStateStore(dataDir, bootId, {
      requireQueueConfirmation: true,
      scheduleChanged: (key) =>
        this.changed?.(key.slice(SERIAL_QUEUE_PREFIX.length, key.lastIndexOf(":"))),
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
  }

  withdrawProviderPermits(agent: SerialQueueTarget["agent"]): void {
    // The policy transaction has already returned each unissued claim to pending.
    for (const [id, permit] of this.#permits)
      if (permit.scope.agent === agent) this.#permits.delete(id);
  }

  #scopes(keys = this.#store.keysWithPrefix(SERIAL_QUEUE_PREFIX)): QueueScope[] {
    return keys.flatMap((key) => {
      const scope = this.scope(key.slice(SERIAL_QUEUE_PREFIX.length, key.lastIndexOf(":")));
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

  features(sessionId: string, live: State, experimentalEnabled: boolean) {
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
          ...serialQueuePreview(item.input),
          actions: {
            update:
              item.status === "pending" &&
              (!item.requiresAttachments || structuredQueueOptions[scope.agent])
                ? { available: true }
                : { available: false, reason: REMOTE_ERROR_CODES.queueItemUnavailableDetail },
            delete:
              item.status === "pending" || item.status === "unknown"
                ? { available: true }
                : { available: false, reason: REMOTE_ERROR_CODES.queueItemUnavailableDetail },
          },
        })),
    };
  }

  hasWork(sessionId: string): boolean {
    const scope = this.scope(sessionId);
    return !!(scope && this.#state(scope)?.work.some(isPendingWork));
  }

  async control(
    value: unknown,
    delegated = false,
    report?: LeadReportDispatch,
    blocksQueueAdd?: (sessionId: string) => boolean,
  ): Promise<Record<string, unknown>> {
    const request = controlRequest.parse(value);
    if (request.operation !== "queue-add" && request.operation !== "queue-update")
      report = undefined;
    const scope = this.#requireScope(request.sessionId);
    if (request.runtimeBootId !== (scope.runtimeBootId ?? this.bootId))
      throw new Error("stale-or-disabled-control");
    const structured = structuredQueueOptions[scope.agent] !== undefined;
    if (!structured && (request.input || request.historyReferences || request.historyInputHash))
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
    };
    let mutated = false;
    const result = this.#store.command(
      scope.key,
      { ...request, serialQueueTarget: scope.key },
      scope.workspaceId,
      (state, database) => {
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
        mutated = true;
        if (request.operation === "queue-add") {
          if (state.work.filter(isPendingWork).length >= 100)
            return refusal(REMOTE_ERROR_CODES.queueLimit);
          const input = serialQueueInput(request.input, request.text, structured);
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
            requiresAttachments: Array.isArray(input),
            report: null,
            usage: null,
          };
          if (leadGeneration) {
            receipt.projectAgentLeadCreatedAt = leadGeneration;
            receipt.projectAgentReportRouting = report?.queueRouting;
          }
          state.work.push(item);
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
          for (const item of state.work) delete item.requiresUpgradeResume;
          return {};
        }
        if (request.operation === "queue-reorder") {
          const orderedIds = request.queuedSubmissionIds ?? [];
          const pending = state.work.filter((work) => work.status === "pending");
          const pendingById = new Map(pending.map((work) => [work.id, work]));
          if (
            orderedIds.length !== pending.length ||
            new Set(orderedIds).size !== pending.length ||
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
        if (!structured && request.operation === "queue-update") {
          const origin = queuedLeadReportOrigin(
            database,
            scope.sessionId,
            item.id,
            item.originRequestId,
          );
          if (report && origin?.generation !== leadGeneration)
            return refusal(REMOTE_ERROR_CODES.queueItemUnavailableDetail);
          // An edit can replace the origin request ID, but cannot change report ownership.
          receipt.projectAgentLeadCreatedAt = origin === null ? null : origin?.generation;
          if (origin)
            receipt.projectAgentReportRouting = report?.queueRouting
              ? mergeQueuedReportRouting(origin.routing, report.queueRouting)
              : origin.routing;
        }
        if (item.originRequestId && (request.operation === "queue-delete" || !structured)) {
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
          item.input = replaceQueueText(item.input, request.text);
        } else {
          item.input = serialQueueInput(request.input, request.text, structured);
          item.requiresAttachments =
            Array.isArray(item.input) && item.input.some(({ type }) => type !== "text");
        }
        if (!structured) item.originRequestId = request.requestId;
        item.editedByDeviceId = request.deviceId;
        if (
          isActionPause(state) &&
          state.work.find(({ status }) => status === "pending") === item &&
          !state.queueResumeRequired
        ) {
          state.paused = false;
          state.reason = null;
        }
        recordActivationQueueItem(database, scope, item);
        return { completed: false, queuedSubmission: submission(item) };
      },
      false,
      receipt,
    );
    if (mutated && request.operation === "queue-pause" && result.accepted === true)
      this.#releasePermits(scope);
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
    this.#permits.delete(id);
    this.#store.update(permit.scope.key, (state) => {
      const item = state.work.find(({ requestId }) => requestId === permit.item.requestId);
      if (!item || (item.status !== "claimed" && item.status !== "pending")) return;
      item.status = "pending";
      // The old send may have opened a receipt while waiting at native preflight.
      if (permit.sending) item.requestId = randomUUID();
    });
  }

  #releasePermits(scope: QueueScope, deviceId?: string): void {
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
    const sessions = [];
    for (const scope of this.#scopes(activeSerialQueueKeys(this.#store.dataDir))) {
      try {
        if (!this.#state(scope)?.work.some(isPendingWork)) continue;
        const live = await this.live(scope.sessionId);
        this.#assertLive(scope, live);
        const next =
          ready(live) && nativeQueueEmpty(scope, live) ? this.#store.next(scope.key) : null;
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
        state.paused = false;
        state.reason = null;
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
    let live: State;
    try {
      live = await this.live(scope.sessionId);
      this.#assertLive(scope, live, request.expectedRevision);
      if (!ready(live)) throw new Error("session-busy");
    } catch (error) {
      if (request.operation === "schedule-prepare") throw error;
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
      this.#permits.set(permitId, { scope, item, revision: request.expectedRevision, expiresAt });
      return {
        accepted: true,
        permitId,
        expectedRevision: request.expectedRevision,
        runtimeBootId: request.runtimeBootId,
        expiresAt,
      };
    }
    const permit = this.#permits.get(request.permitId);
    if (
      !permit ||
      permit.sending ||
      permit.scope.key !== scope.key ||
      permit.item.id !== request.itemId ||
      permit.item.requestId !== request.requestId ||
      permit.item.deviceId !== request.deviceId ||
      permit.revision !== request.expectedRevision ||
      permit.expiresAt < Date.now()
    )
      throw new Error("schedule-permit-unavailable");

    permit.sending = true;
    let dispatched = false;
    let reportRefused = false;
    let reportToReturn: QueuedLeadReport | undefined;
    const beforeNativeDispatch = () => {
      if (
        this.#permits.get(request.permitId) !== permit ||
        permit.expiresAt < Date.now() ||
        this.scope(scope.sessionId)?.key !== scope.key
      )
        throw new Error("schedule-permit-unavailable");
      this.#store.dispatched(scope.key, permit.item.id, (database, item) => {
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
          const decision = this.queuedReports?.()?.check(database, candidate) ?? "return";
          if (decision === "send") return;
          if (decision === "return") reportToReturn = candidate;
        }
        reportRefused = true;
        throw new Error(REMOTE_ERROR_CODES.accessChanged);
      });
      this.#permits.delete(request.permitId);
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
    }
    if (!dispatched && this.#permits.get(request.permitId) !== permit)
      return {
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "schedule-permit-unavailable",
      };
    this.#permits.delete(request.permitId);
    if (!dispatched && reportRefused) {
      let wake: (() => void) | void = undefined;
      if (reportToReturn) {
        try {
          const authority = this.queuedReports?.();
          if (!authority) throw new Error("report-pump-unavailable");
          wake = authority.return(reportToReturn);
        } catch {
          this.#store.releaseClaim(scope.key, permit.item.id);
          return refusal(REMOTE_ERROR_CODES.workerBusy);
        }
      }
      this.#store.update(scope.key, (state) => {
        state.work = state.work.filter(({ id }) => id !== permit.item.id);
        if (permit.item.originRequestId)
          state.settledRequests = [...state.settledRequests, permit.item.originRequestId].slice(
            -200,
          );
      });
      wake?.();
      return { ...refusal(REMOTE_ERROR_CODES.accessChanged), completed: true };
    }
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
    let schedulePaused = false;
    if (
      !dispatched ||
      result.accepted !== true ||
      result.controlOutcome === "unknown" ||
      result.controlOutcome === "not-dispatched"
    ) {
      const busy = structuredQueueOptions[scope.agent]?.busy;
      const reason = result.reason ?? result.error;
      const rejection =
        result.accepted === true ? "unknown" : scheduleRejection(reason, result.controlOutcome);
      this.#store.update(scope.key, (state) => {
        const item = state.work.find(({ requestId }) => requestId === permit.item.requestId);
        if (item && ["claimed", "dispatched"].includes(item.status)) {
          item.status = rejection === "unknown" ? "unknown" : "pending";
          if (item.status === "pending") item.requestId = randomUUID();
        }
        if (rejection === "unknown" || (rejection === "user-action" && !state.paused)) {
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

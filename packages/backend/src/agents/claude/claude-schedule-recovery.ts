import type { EffectSourceCheck } from "../../managed/effect-permission";
import {
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES,
  type SessionSchedule,
} from "@agentkib/runtime-protocol";
import type { DatabaseSync } from "node:sqlite";
import { resetQueuedDispatchAttempt } from "../../sessions/queue-dispatch-attempt";
import { preserveWorkerOutcome } from "../../orchestration-tool-results";
import type { WorkerObserver } from "../../orchestration-service";
import {
  AUTO_CONTINUE_TEXT,
  armUsageLimit,
  usageLimitAutoContinue,
  usageLimitContinue,
  type UsageLimit,
} from "../../usage-limit";
import { usageLimitAccountChanged } from "../../sessions/usage-limit-account";
import type { ClaudeHostState, ClaudeHostStateStore, ClaudeHostWork } from "./claude-host-state";
import { claudeAuthPause } from "./claude-dispatch-auth";
import { transitionAuthority } from "../../sessions/transition-authority";
import { authorizeQueueEvidenceWrite } from "../../sessions/queue-evidence-commit";
import { heldAgyDraftIds, type HeldAgyQueueScope } from "../../sessions/agy-legacy-queue-hold";

export type TaskStartObserver = (
  sessionId: string,
  requestId: string,
  continuation?: boolean,
  queueItemId?: string,
) => void;

export function scheduledWorkerStart(
  store: Pick<ClaudeHostStateStore, "peek">,
  sessionId: string,
  getObserver: () => WorkerObserver | undefined,
) {
  return (requestId: string, turnId?: string) =>
    observeScheduledStart(store, sessionId, requestId, (id, origin, continuation, queueItemId) => {
      const observer = getObserver();
      if (queueItemId)
        observer?.taskStarted?.(id, origin, turnId, undefined, continuation, queueItemId);
      else if (continuation) observer?.taskStarted?.(id, origin, turnId, undefined, true);
      else observer?.taskStarted?.(id, origin, turnId);
    });
}

export function observeScheduledStart(
  store: Pick<ClaudeHostStateStore, "peek">,
  sessionId: string,
  requestId: string,
  notify?: TaskStartObserver,
): void {
  if (!notify) return;
  preserveWorkerOutcome(() => {
    // A queued task is dispatched under a fresh ID. Edits replace its original request.
    const scheduled = store.peek(sessionId)?.work.find((item) => item.requestId === requestId);
    const origin = scheduled?.workerReview?.requestId ?? scheduled?.originRequestId ?? requestId;
    if (scheduled?.kind === "queue") notify(sessionId, origin, undefined, scheduled.id);
    else if (scheduled?.kind === "continue") notify(sessionId, origin, true);
    else notify(sessionId, origin);
  });
}

export type ClaudeSchedulePermit = {
  source: EffectSourceCheck;
  loginGeneration?: string | null;
  sessionId: string;
  generation: string;
  item: ClaudeHostWork;
  expiresAt: number;
  revision: number;
  turnId: unknown;
};

export function expireClaudeSchedulePermits(
  permits: Map<string, ClaudeSchedulePermit>,
  host: Pick<ClaudeHostStateStore, "releaseClaim">,
): void {
  for (const [id, permit] of permits) {
    if (permit.expiresAt >= Date.now()) continue;
    permits.delete(id);
    host.releaseClaim(permit.sessionId, permit.item.id);
  }
}

export const unconfirmedQueuePause = "scheduled-input-unconfirmed";

const automaticWorkDelays = [5_000, 10_000] as const;
const bootPauseReasons = new Set(["restart-confirmation-required", "host-stopped"]);
const observedPauseReasons = new Set([
  "owner-opened-elsewhere",
  "released",
  "goal-report-close-failed",
  "control-outcome-unconfirmed",
  "turn-failed",
]);

const scheduleSettingsRefusals = new Set([
  "unsupported-model",
  "unsupported-effort",
  "unsupported-service-tier",
  "unsupported-permission-mode",
]);

function isClaudeScheduleActionRefusal(reason: unknown): reason is string {
  return (
    typeof reason === "string" &&
    (scheduleSettingsRefusals.has(reason) ||
      reason === REMOTE_ERROR_CODES.workspaceNotAllowed ||
      reason === REMOTE_ERROR_CODES.workspaceNotAuthorized)
  );
}

/** The scheduler sees a durable hold even if it loses the refusal response. */
export async function withClaudeScheduleActionPause(
  host: Pick<ClaudeHostStateStore, "pauseAfterScheduleRefusal">,
  sessionId: string,
  value: Record<string, unknown>,
  run: () => Promise<Record<string, unknown>>,
) {
  const { operation, itemId, requestId, deviceId } = value;
  if (
    (operation !== "schedule-prepare" && operation !== "schedule-dispatch") ||
    typeof itemId !== "string" ||
    typeof requestId !== "string" ||
    typeof deviceId !== "string"
  )
    return run();
  const pause = (reason: unknown) => {
    if (isClaudeScheduleActionRefusal(reason))
      host.pauseAfterScheduleRefusal(sessionId, { itemId, requestId, deviceId }, reason);
  };
  const result = await run().catch((error: unknown) => {
    if (operation === "schedule-prepare" && error instanceof Error) pause(error.message);
    throw error;
  });
  if (result.accepted === false && result.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched)
    pause(result.error ?? result.reason);
  return result;
}

export function resumeClaudeScheduleAfterSettingsChange(state: ClaudeHostState): void {
  if (state.reason !== null && scheduleSettingsRefusals.has(state.reason))
    restoreClaudeScheduleGuards(state);
}

export function claudeUpgradeQueuePaused(state: ClaudeHostState): boolean {
  return state.work.some((work) => work.requiresUpgradeResume && work.status === "pending");
}

export function claudeUserScheduleStopped(state: ClaudeHostState): boolean {
  return (
    state.userScheduleStopped === true ||
    (state.paused &&
      state.reason === "cancelled" &&
      !state.work.some((work) => work.requiresUpgradeResume))
  );
}

function hasPendingUserQueue(state: ClaudeHostState): boolean {
  return state.work.some((item) => item.kind === "queue" && active(item));
}

function claudeScheduleNeedsPersonResume(state: ClaudeHostState): boolean {
  return (
    state.paused &&
    (state.reason === "user-paused" ||
      state.reason?.startsWith("authorization-") === true ||
      isClaudeScheduleActionRefusal(state.reason))
  );
}

function hasUsageLimitContinuation(state: ClaudeHostState): boolean {
  const limit = state.usageLimit;
  // A consumed continue retains the limit record only for its retry counter.
  return !!limit && (typeof limit.continueAt === "number" || limit.manual != null);
}

export function normalizeClaudeScheduleStop(
  state: ClaudeHostState,
  requireQueueConfirmation = false,
  preservePersonPause = false,
  archived?: ReadonlySet<string>,
): void {
  if (
    !requireQueueConfirmation &&
    (state.userScheduleStopped !== undefined || state.reason === "cancelled") &&
    !hasPendingUserQueue(state)
  ) {
    delete state.userScheduleStopped;
    if (state.reason === "cancelled") {
      state.reason = state.queueResumeRequired ? unconfirmedQueuePause : null;
      state.paused = state.reason !== null;
    }
  }
  if (
    !requireQueueConfirmation &&
    !preservePersonPause &&
    claudeScheduleNeedsPersonResume(state) &&
    !hasUsageLimitContinuation(state) &&
    !state.work.some(active)
  ) {
    // Clearing the empty queue's pause must not start an objective that was held by it.
    if (state.goal?.status === "active") {
      state.goal.status = "paused";
      state.goal.reason = state.reason;
    }
    restoreClaudeScheduleGuards(state);
  }
  if (!state.paused) {
    // Compatibility: An older host cleared the pause without knowing the new stop flags.
    delete state.userScheduleStopped;
    for (const work of state.work) if (!archived?.has(work.id)) delete work.requiresUpgradeResume;
  } else if (
    state.reason === "cancelled" &&
    !state.userScheduleStopped &&
    state.work.some((work) => work.requiresUpgradeResume) &&
    !claudeUpgradeQueuePaused(state)
  ) {
    for (const work of state.work) if (!archived?.has(work.id)) delete work.requiresUpgradeResume;
    state.paused = state.queueResumeRequired === true;
    state.reason = state.paused ? unconfirmedQueuePause : null;
  }
}

export function checkClaudeQueueUpgrade(state: ClaudeHostState, now = Date.now()): void {
  if (state.queueUpgradeChecked) return;
  state.queueUpgradeChecked = true;
  const reason = state.reason;
  if (
    !state.paused ||
    reason === null ||
    !(
      bootPauseReasons.has(reason) ||
      observedPauseReasons.has(reason) ||
      schedulePauseReasons.has(reason)
    )
  )
    return;
  const cutoff = now - 24 * 60 * 60 * 1_000;
  for (const work of state.work) {
    if (work.kind !== "queue" || (work.status !== "pending" && work.status !== "claimed")) continue;
    const queuedAt = typeof work.createdAt === "string" ? Date.parse(work.createdAt) : Number.NaN;
    if (
      !Number.isFinite(queuedAt) ||
      queuedAt > now ||
      queuedAt <= cutoff ||
      new Date(queuedAt).toISOString() !== work.createdAt
    ) {
      work.requiresUpgradeResume = true;
    }
  }
  if (state.work.some((work) => work.requiresUpgradeResume)) state.revision++;
}

function globallyPaused(state: ClaudeHostState): boolean {
  return state.paused && state.reason !== "cancelled";
}

function automaticWork(kind: ClaudeHostWork["kind"]): boolean {
  return kind === "report" || kind === "continue";
}

export function claudeScheduleNeedsUser(state: ClaudeHostState): boolean {
  return (state.automaticWorkFailures?.count ?? 0) > automaticWorkDelays.length;
}

function claudeScheduleHasUnsettledDispatch(state: ClaudeHostState): boolean {
  return state.work.some(({ status }) => status === "dispatched" || status === "unknown");
}

export function canResumeClaudeScheduleQueue(state: ClaudeHostState): boolean {
  return (
    (state.paused || state.queueResumeRequired === true || claudeScheduleNeedsUser(state)) &&
    !claudeScheduleHasUnsettledDispatch(state)
  );
}

export function claudeWorkerQueueNeedsResume(state: ClaudeHostState): boolean {
  const reason = state.reason;
  return (
    claudeUserScheduleStopped(state) ||
    claudeScheduleNeedsPersonResume(state) ||
    state.queueResumeRequired === true ||
    reason === unconfirmedQueuePause ||
    state.work.some(({ status }) => status === "unknown") ||
    claudeScheduleNeedsUser(state) ||
    (state.paused &&
      reason === "usage-limit" &&
      ["never", "stale"].includes(usageLimitContinue(state.usageLimit, state.bootId)))
  );
}

/** Worker admission comes from the host queue even when there is no pause to display. */
export function claudeWorkerLiveControls(
  state: ClaudeHostState | null,
  runner?: { hasWorker: boolean; isRetiring: boolean; subagentEpoch: string },
) {
  const generation = runner?.hasWorker && !runner.isRetiring ? runner.subagentEpoch : undefined;
  return {
    workerQueue: claudeWorkerQueueAdmission(state),
    connectionGeneration: generation,
    workerRoleContextGeneration: generation,
  };
}

export function claudeWorkerQueueAdmission(state: ClaudeHostState | null) {
  if (!state || state.reason === "released") return;
  const requiresResume = claudeWorkerQueueNeedsResume(state);
  if (!state.paused && !requiresResume) return;
  const awaitingReceipt = isSchedulePaused(state) && state.work.some(unsettledWork);
  const reason =
    claudeUserScheduleStopped(state) || state.reason === "user-paused"
      ? "user"
      : state.reason === "usage-limit"
        ? "usage-limit"
        : "system";
  return {
    paused: true,
    reason,
    requiresResume,
    canQueue: !requiresResume && !awaitingReceipt,
  } as const;
}

export function claudeScheduleView(state: ClaudeHostState, released = false): SessionSchedule {
  const { reason } = state;
  const requiresResume = claudeWorkerQueueNeedsResume(state);
  // A retired unknown attempt leaves a resume guard even after its item stops being active.
  const receiptNeedsAttention =
    state.queueResumeRequired === true ||
    reason === unconfirmedQueuePause ||
    state.work.some(({ status }) => status === "unknown");
  // A stored pause without a reason has no automatic recovery path.
  const rechecksAutomatically =
    reason !== null &&
    (scheduleRecheckReasons.includes(reason) ||
      claudeScheduleQuitPaused(state) ||
      reason === "usage-limit");
  const paused =
    !released &&
    reason !== "released" &&
    (receiptNeedsAttention ||
      (state.paused &&
        (state.work.some(active) ||
          (claudeScheduleNeedsPersonResume(state) && hasUsageLimitContinuation(state))) &&
        (requiresResume || !rechecksAutomatically)));
  return {
    paused,
    reason: paused ? reason : null,
    revision: state.revision,
    workerQueueRequiresResume: requiresResume,
  };
}

export function claudeScheduleBlocksWork(
  state: ClaudeHostState,
  kind: ClaudeHostWork["kind"],
  now = Date.now(),
): boolean {
  if (
    globallyPaused(state) ||
    state.queueResumeRequired ||
    state.work.some(({ status }) => status === "unknown")
  )
    return true;
  if (!automaticWork(kind)) return kind === "queue" && claudeUserScheduleStopped(state);
  return claudeScheduleNeedsUser(state) || (state.automaticWorkFailures?.retryAt ?? 0) > now;
}

/** Automatic failures end this item; a later item is eligible after the recorded delay. */
export function noteClaudeAutomaticWorkCompletion(
  state: ClaudeHostState,
  kind: ClaudeHostWork["kind"],
  success: boolean,
): void {
  if (!automaticWork(kind)) return;
  if (success) {
    delete state.automaticWorkFailures;
    return;
  }
  const count = Math.min(
    (state.automaticWorkFailures?.count ?? 0) + 1,
    automaticWorkDelays.length + 1,
  );
  const delay = automaticWorkDelays[count - 1];
  state.automaticWorkFailures = { count, retryAt: delay === undefined ? null : Date.now() + delay };
}

export function clearClaudeSchedulePause(state: ClaudeHostState): void {
  if (claudeUserScheduleStopped(state)) state.userScheduleStopped = true;
  state.reason = state.queueResumeRequired
    ? unconfirmedQueuePause
    : state.userScheduleStopped || claudeUpgradeQueuePaused(state)
      ? "cancelled"
      : null;
  state.paused = state.reason !== null;
}

export function stopClaudeUserSchedule(state: ClaudeHostState): void {
  if (hasPendingUserQueue(state)) {
    state.userScheduleStopped = true;
    if (!state.paused || state.reason === "cancelled") clearClaudeSchedulePause(state);
  }
  for (const work of state.work)
    if (work.status === "claimed" && (work.kind === "queue" || work.kind === "goal"))
      work.status = "pending";
  if (state.goal?.status === "active") {
    state.goal.status = "paused";
    state.goal.reason = "cancelled";
  }
}

export function resumeClaudeScheduleQueue(state: ClaudeHostState, resumeUnconfirmed = true) {
  if (!resumeUnconfirmed && globallyPaused(state)) return;
  if (resumeUnconfirmed) delete state.automaticWorkFailures;
  if (state.queueResumeRequired || state.reason === unconfirmedQueuePause) {
    if (!resumeUnconfirmed) return;
    delete state.queueResumeRequired;
    if (state.reason !== unconfirmedQueuePause) return;
  }
  if (resumeUnconfirmed) {
    delete state.userScheduleStopped;
    for (const work of state.work) delete work.requiresUpgradeResume;
    if (state.reason === "cancelled") state.reason = null;
  }
  const limit = state.usageLimit;
  // A consumed automatic continue retains its limit only for the repeat counter.
  if (
    limit &&
    (state.reason === "usage-limit" ||
      limit.manual != null ||
      typeof limit.continueAt === "number") &&
    (limit.resetsAt == null || limit.resetsAt > Date.now())
  ) {
    state.paused = true;
    state.reason = "usage-limit";
    return;
  }
  clearClaudeSchedulePause(state);
}

export function resumeClaudeScheduleControl(
  state: ClaudeHostState,
  operation: "queue-resume" | "goal-resume",
) {
  if (claudeScheduleHasUnsettledDispatch(state)) throw new Error("control-outcome-unconfirmed");
  resumeClaudeScheduleQueue(state, operation === "queue-resume");
  if (operation === "goal-resume") {
    const goal = state.goal;
    if (!goal || goal.status === "completed") throw new Error("goal-unavailable");
    if (goal.tokenBudget !== null && goal.usageIncomplete) throw new Error("usage-unavailable");
    if (goal.tokenBudget !== null && goal.tokensUsed >= goal.tokenBudget)
      throw new Error("token-budget-exhausted");
    goal.status = "active";
    goal.reason = null;
  }
  return {};
}

/** System observations leave an explicit pause in place. */
export function setClaudeSchedulePause(state: ClaudeHostState, reason: string): boolean {
  if (reason === claudeAuthPause && globallyPaused(state)) return false;
  const isSystem = (value: string | null) =>
    value !== null &&
    (value === "usage-limit" ||
      bootPauseReasons.has(value) ||
      observedPauseReasons.has(value) ||
      schedulePauseReasons.has(value));
  // The quota may take priority in the displayed reason while the U122 marker still fences work.
  const quotaOverUnconfirmed = reason === "usage-limit" && state.reason === unconfirmedQueuePause;
  if (globallyPaused(state) && isSystem(reason) && !isSystem(state.reason) && !quotaOverUnconfirmed)
    return false;
  if (claudeUserScheduleStopped(state)) state.userScheduleStopped = true;
  state.paused = true;
  state.reason = reason;
  return true;
}

export type ScheduleNormalization = {
  requireQueueConfirmation?: true;
  fenceSerialAcp?: true;
  quitContinuationPending?: (sessionId: string) => boolean;
  archivedQueueScope?: (queueKey: string) => HeldAgyQueueScope | undefined;
};

export function normalizeStoredSchedule(
  state: ClaudeHostState,
  database: DatabaseSync,
  sessionId: string,
  bootId: string,
  scheduling: ScheduleNormalization,
  preservePersonPause: boolean,
) {
  const archiveScope = scheduling.archivedQueueScope?.(sessionId);
  const archived = archiveScope && heldAgyDraftIds(database, state.work, state.work, archiveScope);
  if (retireLegacyArchive(state)) state.revision++;
  if (state.reason === unconfirmedQueuePause) state.queueResumeRequired = true;
  normalizeClaudeScheduleStop(
    state,
    scheduling.requireQueueConfirmation,
    preservePersonPause,
    archived,
  );
  if (!scheduling.requireQueueConfirmation) checkClaudeQueueUpgrade(state);
  recoverClaudeScheduleBoot(
    state,
    bootId,
    () => scheduling.quitContinuationPending?.(sessionId) === true,
    scheduling.requireQueueConfirmation,
    scheduling.requireQueueConfirmation && scheduling.fenceSerialAcp === true,
    false,
    archived,
  );
  return archived;
}

export function recoverClaudeScheduleBoot(
  state: ClaudeHostState,
  bootId: string,
  quitContinuationPending: () => boolean,
  requireQueueConfirmation = false,
  preserveUnprovenClaims = false,
  protectedSerial = false,
  archived?: ReadonlySet<string>,
): void {
  if (state.bootId === bootId) return;
  const unfinished =
    state.work.some((item) => active(item) && !archived?.has(item.id)) ||
    state.goal?.status === "active";
  for (const item of state.work) {
    const lifecycle = archived?.has(item.id) ? "archived" : "active";
    const activation = transitionAuthority({
      kind: "activation",
      lifecycle,
      status: item.status === "dispatched" ? "dispatched" : "claimed",
      durable: preserveUnprovenClaims ? "unknown" : protectedSerial ? "none" : "settled",
      requireConfirmation: requireQueueConfirmation && preserveUnprovenClaims,
    });
    if (activation.effect === "preserve") continue;
    if (item.status === "claimed") {
      // A serial ACP queue has no durable distinction between a permit and in-flight preflight.
      item.status = activation.effect === "activation-hold" ? "unknown" : "pending";
      if (activation.effect === "activation-hold") {
        if (!state.paused) state.reason = unconfirmedQueuePause;
        state.paused = true;
        state.queueResumeRequired = true;
      }
    }
    if (item.status === "dispatched") item.status = "unknown";
  }
  if (requireQueueConfirmation) {
    if (unfinished && !state.work.some(({ status }) => status === "unknown")) {
      if (!state.paused) {
        state.paused = true;
        state.reason = "restart-confirmation-required";
      }
      if (state.goal?.status === "active") {
        state.goal.status = "paused";
        state.goal.reason = "restart-confirmation-required";
      }
    }
  } else {
    if (state.goal?.status === "active") {
      state.goal.status = "paused";
      state.goal.reason = "host-stopped";
    }
    if (claudeScheduleQuitPaused(state) && !quitContinuationPending())
      clearClaudeSchedulePause(state);
  }
  state.bootId = bootId;
  state.revision++;
}

/** Project the restart hold on a detached queue state without claiming its generation. */
export function projectClaudeScheduleRestart(state: ClaudeHostState, bootId: string): void {
  const { bootId: storedBoot, revision } = state;
  recoverClaudeScheduleBoot(state, bootId, () => false, true);
  state.bootId = storedBoot;
  state.revision = revision;
}

export function claudeScheduleQuitPaused(state: ClaudeHostState): boolean {
  return state.paused && state.reason !== null && bootPauseReasons.has(state.reason);
}

export function claudeSchedulePauseNeedsOwnership(
  state: ClaudeHostState | null,
  quitContinuationFinished: boolean,
): boolean {
  return (
    !!state?.paused &&
    state.reason !== null &&
    (observedPauseReasons.has(state.reason) ||
      (quitContinuationFinished && claudeScheduleQuitPaused(state)))
  );
}

export function canRecoverClaudeSchedulePause(
  database: DatabaseSync,
  sessionId: string,
  state: ClaudeHostState,
  quitContinuationFinished: boolean,
): boolean {
  return (
    claudeSchedulePauseNeedsOwnership(state, quitContinuationFinished) &&
    !state.work.some(unsettledWork) &&
    !unresolvedScheduleReceipt(database, sessionId)
  );
}

export function clearObservedClaudeSchedulePause(state: ClaudeHostState): void {
  const previous = state.reason;
  const goal = state.goal?.reason === previous ? state.goal : null;
  const keepGoalPaused =
    previous === "goal-report-close-failed" ||
    previous === "turn-failed" ||
    (previous !== null && bootPauseReasons.has(previous));
  if (keepGoalPaused && state.goal?.status === "active") {
    state.goal.status = "paused";
    state.goal.reason = previous;
  }
  restoreClaudeScheduleGuards(state);
  if (goal?.status === "paused" && !keepGoalPaused && !claudeScheduleBlocksWork(state, "goal")) {
    goal.status = "active";
    goal.reason = null;
  }
  state.revision++;
}

function restoreClaudeScheduleGuards(state: ClaudeHostState): void {
  clearClaudeSchedulePause(state);
  const limit = state.usageLimit;
  if (
    !state.queueResumeRequired &&
    limit &&
    (typeof limit.continueAt === "number" ||
      (limit.manual != null && (limit.resetsAt == null || limit.resetsAt > Date.now())))
  )
    setClaudeSchedulePause(state, "usage-limit");
}

export function armClaudeScheduleUsageLimit(state: ClaudeHostState, bootId: string) {
  const armed = armUsageLimit(state.usageLimit, { bootId });
  if (!armed) throw new Error("usage-limit-continue-unavailable");
  state.usageLimit = armed;
  if (!globallyPaused(state) || state.reason === unconfirmedQueuePause)
    setClaudeSchedulePause(state, "usage-limit");
  return {};
}

export function fenceClaudeSchedulePermit(
  permits: Map<string, ClaudeSchedulePermit>,
  sessionId: string,
  bootId: string,
  target: Record<string, unknown>,
): boolean {
  const { permitId, runtimeBootId, itemId, requestId, deviceId } = target;
  if (typeof itemId !== "string" || !itemId || typeof permitId !== "string" || !permitId)
    return false;

  const matches = (permit: ClaudeSchedulePermit) =>
    permit.sessionId === sessionId &&
    permit.item.id === itemId &&
    permit.item.requestId === requestId &&
    permit.item.deviceId === deviceId;
  const current = permits.get(permitId);
  if (current && (runtimeBootId !== bootId || !matches(current))) return false;
  // A newer permit may own the claim after the original expired. Leave it intact.
  for (const [id, permit] of permits)
    if (id !== permitId && permit.sessionId === sessionId && permit.item.id === itemId)
      return false;
  if (current) permits.delete(permitId);
  return true;
}

export function mayResumeClaudeOnAccountChange(
  limit: UsageLimit | null | undefined,
  accountKey: (() => string | null | undefined) | undefined,
  autoContinue: (() => boolean) | undefined,
): boolean {
  return (
    !!limit?.accountKey &&
    limit.manual !== "cancelled" &&
    usageLimitAccountChanged(limit.accountKey, accountKey?.()) &&
    autoContinue?.() === true
  );
}

export function claudeScheduleReady(live: Record<string, unknown>): boolean {
  return live.status === "idle" && live.activity !== "compacting" && !live.ownershipReason;
}

export function claudeScheduleQuotaReaders(
  dataDir: string,
  readAccount: () => string | null,
  continuation: { userDelegationPaused?: (sessionId: string) => boolean },
) {
  let accountKey: string | null | undefined;
  let autoContinue: boolean | undefined;
  return {
    accountKey: () => (accountKey === undefined ? (accountKey = readAccount()) : accountKey),
    autoContinue: () => (autoContinue ??= usageLimitAutoContinue(dataDir)),
    delegationPaused: continuation.userDelegationPaused,
  };
}

export function continueScheduledClaudeLimit(
  host: Pick<ClaudeHostStateStore, "continueAfterLimit">,
  id: string,
  accountKey: string | null,
) {
  return host.continueAfterLimit(id, AUTO_CONTINUE_TEXT["claude-code"], Date.now(), accountKey);
}

export function claudeScheduleListEntry(
  record: { id: string; workspaceId: string },
  live: { revision?: unknown; ownershipReason?: unknown },
  host: ClaudeHostState,
  next: ClaudeHostWork | null,
  options: {
    accountKey?: () => string | null;
    autoContinue?: () => boolean;
    delegationPaused?: (sessionId: string) => boolean | undefined;
  } = {},
) {
  const limit = host.usageLimit;
  const held = host.paused && host.reason === "usage-limit";
  const changed =
    held && mayResumeClaudeOnAccountChange(limit, options.accountKey, options.autoContinue);
  const continueAt = changed
    ? 0
    : held && usageLimitContinue(limit, host.bootId) !== "never"
      ? limit!.continueAt
      : null;
  const paused =
    (continueAt !== null || host.work.some((item) => item.kind !== "queue" && active(item))) &&
    options.delegationPaused?.(record.id) === true;
  return {
    sessionId: record.id,
    workspaceId: record.workspaceId,
    runtimeBootId: host.bootId,
    revision: live.revision,
    ownershipBlocked: Boolean(live.ownershipReason),
    scheduleRevision: host.revision,
    paused: host.paused && !next,
    reason: host.reason,
    // The scheduler asks the backend to continue when the usage limit clears.
    continueAt: paused ? null : continueAt,
    pending: host.work.some((item) => active(item) && (!paused || item.kind === "queue")),
    next: next
      ? {
          itemId: next.id,
          requestId: next.requestId,
          originRequestId: next.originRequestId,
          deviceId: next.deviceId,
          originDeviceId: next.originDeviceId,
          kind: next.kind,
          requiresAttachments: next.requiresAttachments,
          goalGeneration: next.goalGeneration,
        }
      : null,
  };
}

type ScheduleReceipt = {
  phase: string;
  session_id: string;
  device_id: string;
  evidence: string | null;
  result: string | null;
};

export function scheduleReceipt(
  database: DatabaseSync,
  requestId: string,
): ScheduleReceipt | undefined {
  return database
    .prepare(
      "SELECT phase,session_id,device_id,evidence,result FROM managed_commands WHERE request_id=?",
    )
    .get(requestId) as ScheduleReceipt | undefined;
}

export function receiptObject(json: string | null): Record<string, unknown> | null {
  if (!json) return null;
  try {
    const value: unknown = JSON.parse(json);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function matchesScheduleReceipt(row: ScheduleReceipt, sessionId: string, deviceId: string) {
  if (row.session_id !== sessionId || row.device_id !== deviceId) return false;
  const evidence = receiptObject(row.evidence);
  return evidence?.operation === "send" && evidence.executionMode === "claude-managed";
}

export function receiptProvesScheduleDelivery(result: Record<string, unknown> | null): boolean {
  return (
    result?.completed === true ||
    result?.completionObserved === true ||
    (result?.accepted === true && result.reconciled === true)
  );
}

export const activeWorkStatuses: readonly ClaudeHostWork["status"][] = [
  "pending",
  "claimed",
  "dispatched",
  "unknown",
];
export const active = (item: ClaudeHostWork) => activeWorkStatuses.includes(item.status);

/** Capture candidate selection without copying message text, receipts or historical work. */
export function claudeScheduleSignature(state: ClaudeHostState) {
  const signature = [
    state.paused,
    state.reason,
    state.queueResumeRequired,
    state.userScheduleStopped,
    state.goal?.id,
    state.goal?.generation,
    state.goal?.status,
    state.goal?.reason,
    state.usageLimit?.continueAt,
    state.usageLimit?.manual,
    state.usageLimit?.bootId,
    state.automaticWorkFailures?.retryAt,
  ];
  for (const item of state.work)
    if (active(item))
      signature.push(
        item.id,
        item.status,
        item.requestId,
        item.originRequestId,
        item.requiresUpgradeResume,
      );
  return signature;
}

export function changedClaudeSchedule(
  before: ReturnType<typeof claudeScheduleSignature>,
  state: ClaudeHostState,
): boolean {
  const after = claudeScheduleSignature(state);
  return before.length !== after.length || before.some((value, index) => value !== after[index]);
}

/** Migrate the pause left by a release that could archive Claude sessions. */
export function retireLegacyArchive(state: ClaudeHostState & { archived?: unknown }): boolean {
  const archived = state.archived === true || state.reason === "resume-confirmation-required";
  delete state.archived;
  if (!archived) return false;
  state.paused = true;
  state.reason = "user-paused";
  if (state.goal?.reason === "archived" || state.goal?.reason === "resume-confirmation-required")
    state.goal.reason = "user-paused";
  return true;
}

// Compatibility: Migrate pauses written by older schedulers.
const schedulePauseReasons = new Set([
  "authorization-or-prepare-failed",
  "scheduled-dispatch-unconfirmed",
  "scheduled-outcome-unknown",
]);
export const scheduleRecheckReasons = [...schedulePauseReasons, ...observedPauseReasons];
export const unsettledWork = (item: ClaudeHostWork) =>
  item.status === "claimed" || item.status === "dispatched" || item.status === "unknown";

function isSchedulePaused(state: ClaudeHostState): boolean {
  return state.paused && state.reason !== null && schedulePauseReasons.has(state.reason);
}

export function settlePreparedScheduleReceipt(
  database: DatabaseSync,
  sessionId: string,
  { requestId, deviceId }: { requestId: string; deviceId: string },
  bootId: string,
): void {
  const row = scheduleReceipt(database, requestId);
  if (
    !row ||
    !matchesScheduleReceipt(row, sessionId, deviceId) ||
    row.phase !== "prepared" ||
    row.result !== null
  )
    return;
  const outcome = JSON.stringify({
    accepted: false,
    completed: false,
    controlOutcome: REMOTE_CONTROL_OUTCOMES.notDispatched,
    reason: "request-interrupted",
    requestId,
    sessionId,
    runtimeBootId: bootId,
  });
  authorizeQueueEvidenceWrite("settle", sessionId, row.session_id, [requestId, row, outcome]);
  database
    .prepare(
      "UPDATE managed_commands SET phase='resolved',result=? WHERE request_id=? AND session_id=? AND phase='prepared' AND result IS NULL",
    )
    .run(outcome, requestId, sessionId);
}

export function retireScheduleWork(
  state: ClaudeHostState,
  work: ClaudeHostWork,
  completed: boolean,
  { retainUnconfirmedInput = false } = {},
) {
  work.status = completed ? "succeeded" : "cancelled";
  if (!completed) {
    work.outcomeUnconfirmed = true;
    state.queueResumeRequired = true;
    if (!globallyPaused(state) || isSchedulePaused(state)) {
      const previous = state.reason;
      if (claudeUserScheduleStopped(state)) state.userScheduleStopped = true;
      state.paused = true;
      state.reason = unconfirmedQueuePause;
      if (
        state.goal?.status === "active" ||
        (state.goal?.status === "paused" && state.goal.reason === previous)
      ) {
        state.goal.status = "paused";
        state.goal.reason = unconfirmedQueuePause;
      }
    }
    // An activation fence stops scheduling without settling or discarding the original input.
    if (retainUnconfirmedInput) return;
  }
  work.input = "";
  if (work.originRequestId && !state.settledRequests.includes(work.originRequestId))
    state.settledRequests.push(work.originRequestId);
}

export function normalizeSchedulePause(
  database: DatabaseSync,
  sessionId: string,
  state: ClaudeHostState,
  onQueueDelivery: (id: string) => void,
): void {
  for (const work of state.work) {
    if (work.status !== "unknown" && !isSchedulePaused(state)) continue;
    if (work.status === "claimed" || !active(work)) continue;
    const row = scheduleReceipt(database, work.requestId);
    if (row?.phase !== "resolved") continue;
    const result = matchesScheduleReceipt(row, sessionId, work.deviceId)
      ? receiptObject(row.result)
      : null;
    if (result?.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched) {
      resetQueuedDispatchAttempt(database, sessionId, work, true);
    } else if (
      result?.controlOutcome === REMOTE_CONTROL_OUTCOMES.unknown &&
      result.recovery === "orphaned-claude-command"
    ) {
      retireScheduleWork(state, work, false);
    } else if (
      (work.status === "pending" || work.status === "unknown") &&
      receiptProvesScheduleDelivery(result)
    ) {
      retireScheduleWork(state, work, true);
      if (work.kind === "queue") onQueueDelivery(work.id);
    } else if (work.status === "pending") {
      // Without matching delivery or refusal evidence, a pending item is unsafe to retry.
      work.status = "unknown";
    } else {
      continue;
    }
    state.revision++;
  }
  if (!isSchedulePaused(state) || state.work.some(unsettledWork)) return;
  if (unresolvedScheduleReceipt(database, sessionId)) return;

  const goal = state.goal?.status === "paused" && state.goal.reason === state.reason && state.goal;
  restoreClaudeScheduleGuards(state);
  if (goal) {
    goal.status = state.paused ? "paused" : "active";
    goal.reason = state.reason;
  }
  state.revision++;
}

function unresolvedScheduleReceipt(database: DatabaseSync, sessionId: string): boolean {
  return !!database
    .prepare(
      "SELECT 1 FROM managed_commands WHERE session_id=? AND phase IN ('prepared','dispatched') LIMIT 1",
    )
    .get(sessionId);
}

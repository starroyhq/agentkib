import type { DatabaseSync } from "node:sqlite";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { claudeQueuedReviewAllowed } from "./claude-worker-delegation";
import { ClaudeUndispatchedError } from "./claude-runner-errors";
import {
  claudeScheduleBlocksWork,
  claudeUserScheduleStopped,
  unsettledWork,
} from "./claude-schedule-recovery";
import { isClaudeLoginContinuation } from "./claude-login-work";
import type { ClaudeHostState, ClaudeHostWork } from "./claude-host-state-record";
import { traceClaudeAdmissionRefusal } from "./claude-control-trace";

export function pendingLoginContinuation(state: ClaudeHostState) {
  return state.work.find(
    (work) =>
      work.kind === "continue" && work.status === "pending" && isClaudeLoginContinuation(work.id),
  );
}

type Conditions = {
  held(item: ClaudeHostWork): boolean;
  automaticWorkPaused(kind: ClaudeHostWork["kind"]): boolean;
};

export function scheduledWorkToClaim(
  state: ClaudeHostState,
  itemId: string,
  deviceId: string,
  nextQueueItem: () => ClaudeHostWork | undefined,
  conditions: Conditions,
): ClaudeHostWork {
  if (state.work.some(unsettledWork)) throw new Error("schedule-paused");
  const item = state.work.find((work) => work.id === itemId);
  if (!item || item.status !== "pending" || item.deviceId !== deviceId)
    throw new Error("stale-schedule-item");
  if (
    item.requiresUpgradeResume ||
    (!item.independentReport && conditions.automaticWorkPaused(item.kind)) ||
    claudeScheduleBlocksWork(state, item.kind) ||
    conditions.held(item)
  )
    throw new Error("schedule-paused");
  if (
    item.kind === "goal" &&
    (state.goal?.status !== "active" || state.goal.generation !== item.goalGeneration)
  )
    throw new Error("stale-goal-generation");
  assertGoalUsage(state, item);
  const recovery = pendingLoginContinuation(state);
  const first = recovery ?? nextQueueItem();
  if (
    (recovery && claudeUserScheduleStopped(state)) ||
    (first && first.id !== item.id && (recovery || !claudeScheduleBlocksWork(state, "queue")))
  )
    throw new Error("stale-queue-order");
  return item;
}

export function scheduledWorkToDispatch(
  database: DatabaseSync,
  state: ClaudeHostState,
  itemId: string,
  workerId: string,
  serialWorker: boolean,
  conditions: Conditions,
): ClaudeHostWork {
  const item = state.work.find((work) => work.id === itemId);
  if (item?.withdrawnBy) throw new ClaudeUndispatchedError(item.withdrawnBy);
  if (item && !claudeQueuedReviewAllowed(database, workerId, item))
    throw new ClaudeUndispatchedError(REMOTE_ERROR_CODES.delegationPaused);
  const held = item?.status === "claimed" && conditions.held(item);
  if (held && serialWorker) throw new ClaudeUndispatchedError(REMOTE_ERROR_CODES.delegationPaused);
  if (
    !item ||
    item.status !== "claimed" ||
    item.requiresUpgradeResume ||
    (item.kind === "continue" &&
      isClaudeLoginContinuation(item.id) &&
      claudeUserScheduleStopped(state)) ||
    (!item.independentReport && conditions.automaticWorkPaused(item.kind)) ||
    claudeScheduleBlocksWork(state, item.kind) ||
    held
  )
    throw new Error("schedule-paused");
  assertGoalUsage(state, item);
  return item;
}

function assertGoalUsage(state: ClaudeHostState, item: ClaudeHostWork): void {
  if (item.kind === "goal" && state.goal?.tokenBudget !== null && state.goal?.usageIncomplete)
    throw new Error("usage-unavailable");
}

export function canSteerClaudeQueueItem(
  item: ClaudeHostWork,
): item is ClaudeHostWork & { input: string } {
  return (
    item.kind === "queue" &&
    item.status === "pending" &&
    !item.workerReview &&
    !item.requiresAttachments &&
    !item.requiresUpgradeResume &&
    typeof item.input === "string" &&
    !item.input.split("\n").some((line) => line.startsWith("User attached file "))
  );
}

export const scheduleRequiresReconcile = (state: ClaudeHostState) =>
  state.work.some((item) => item.status === "unknown");

export function assertClaudeHostRevision(
  request: Record<string, unknown>,
  workspaceId: string,
  live: Record<string, unknown>,
): void {
  const scope = request.expectedQueueAppendScope;
  const scopedAppend =
    request.operation === "queue-add" &&
    typeof scope === "string" &&
    /^[0-9a-f]{64}$/.test(scope) &&
    scope === live.queueAppendScope &&
    live.workspaceId === workspaceId &&
    live.executionMode === "claude-managed" &&
    (live.executionLocation === "agentkib" || live.executionLocation === null) &&
    live.ownershipReason === null;
  if (scope !== undefined && !scopedAppend) {
    traceClaudeAdmissionRefusal(request, "queue-scope-mismatch");
    throw new Error(REMOTE_ERROR_CODES.staleClaudeRevision);
  }
  const expected = request.expectedRevision;
  const current = live.revision;
  if (expected === current) return;
  // A scoped append targets the current session's queue independently of its live turn.
  if (
    scopedAppend &&
    typeof expected === "number" &&
    typeof current === "number" &&
    expected >= 0 &&
    expected < current
  )
    return;
  traceClaudeAdmissionRefusal(request, "exact-revision-mismatch");
  throw new Error(REMOTE_ERROR_CODES.staleClaudeRevision);
}

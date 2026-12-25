import { resetQueuedDispatchAttempt } from "../../sessions/queue-dispatch-attempt";
import { isQueuedAcpAttachmentReference } from "../../acp-prompt-attachments";
import type { DatabaseSync } from "node:sqlite";
import { holdUsageLimit, type UsageLimitHit } from "../../usage-limit";
import { claudeTurnTokens } from "./claude-context-usage";
import { claudeAuthPause } from "./claude-dispatch-auth";
import type { ClaudeHostState } from "./claude-host-state";
import type { ClaudeTurnAuthFailure } from "./claude-runner-auth-evidence";
import {
  active,
  claudeScheduleBlocksWork,
  noteClaudeAutomaticWorkCompletion,
  setClaudeSchedulePause,
} from "./claude-schedule-recovery";

export type ClaudeHostWorkCompletion = {
  success: boolean;
  usage: Record<string, unknown> | null;
  cancelled?: boolean;
  unknown?: boolean;
  authFailure?: ClaudeTurnAuthFailure;
  /** The turn met the account's usage limit; `deviceId` sent it. */
  usageLimit?: UsageLimitHit | null;
  deviceId?: string | null;
  accountKey?: string | null;
  /** Whether to continue after the reset, as chosen for this computer. */
  autoContinue?: boolean;
};

export function dispatchedQueueItem(
  state: ClaudeHostState,
  requestId: string,
  owner: string | undefined,
  result: ClaudeHostWorkCompletion,
) {
  if (!owner || !result.success || result.unknown) return;
  return state.work.find(
    (item) => item.requestId === requestId && item.kind === "queue" && item.status === "dispatched",
  );
}

export function completeClaudeHostWork(
  state: ClaudeHostState,
  database: DatabaseSync,
  sessionId: string,
  requestId: string,
  result: ClaudeHostWorkCompletion,
  requireQueueConfirmation: boolean,
): void {
  const item = state.work.find((work) => work.requestId === requestId);
  const closing = item?.status === "dispatched" || (item?.status === "unknown" && !result.unknown);
  if (result.authFailure && closing) {
    if (setClaudeSchedulePause(state, claudeAuthPause)) state.revision++;
    if (
      !result.unknown &&
      result.authFailure === "before-execution" &&
      item?.status === "dispatched"
    ) {
      resetQueuedDispatchAttempt(database, sessionId, item, true);
      state.work.splice(state.work.indexOf(item), 1);
      state.work.unshift(item);
      if (state.goal?.status === "active" && state.reason === claudeAuthPause) {
        state.goal.status = "paused";
        state.goal.reason = claudeAuthPause;
      }
      state.revision++;
      return;
    }
  }
  // A duplicate scheduled completion must not replay its hold or automatic failure.
  const limited = (!item || closing) && !result.unknown && !result.success && !!result.usageLimit;
  if (limited) {
    state.usageLimit = holdUsageLimit("claude-code", result.usageLimit!, {
      deviceId: item?.deviceId ?? result.deviceId ?? state.usageLimit?.deviceId ?? "",
      bootId: state.bootId,
      accountKey: result.accountKey,
      // Work AgentKib sent by itself (a continue, a report, a goal step) counts toward the
      // three in a row; the person's own message starts again from zero.
      previous: item && item.kind !== "queue" ? state.usageLimit : null,
      autoContinue: result.autoContinue,
    });
    // Nothing queued goes out into the limit; the scheduler resumes at the continue time.
    setClaudeSchedulePause(state, "usage-limit");
    if (state.goal?.status === "active") {
      state.goal.status = "paused";
      state.goal.reason = "usage-limit";
    }
    state.revision++;
  } else if ((!item || closing) && result.success && state.usageLimit) {
    state.usageLimit = null;
    state.revision++;
  }
  if (!item) return;
  const goal = state.goal;
  const belongsToGoal =
    item.kind === "goal" &&
    goal &&
    (item.goalId === goal.id ||
      item.goalGeneration === goal.generation ||
      goal.missingUsageStepIds?.includes(item.id));
  const used = result.unknown ? null : claudeTurnTokens(result.usage);
  const accountUsage = () => {
    if (!belongsToGoal || !goal || item.usageAccounted) return;
    goal.missingUsageStepIds ??= [];
    if (used === null) {
      if (!goal.missingUsageStepIds.includes(item.id)) goal.missingUsageStepIds.push(item.id);
      goal.usageIncomplete = true;
    } else {
      const trackedGap = goal.missingUsageStepIds.includes(item.id);
      goal.tokensUsed += used;
      item.usageAccounted = true;
      goal.missingUsageStepIds = goal.missingUsageStepIds.filter((stepId) => stepId !== item.id);
      if (trackedGap) goal.usageIncomplete = goal.missingUsageStepIds.length > 0;
    }
  };
  if (!closing) {
    // A later native usage record may repair accounting; never replay the turn or its outcome.
    if (
      !belongsToGoal ||
      used === null ||
      item.usageAccounted ||
      !goal?.missingUsageStepIds?.includes(item.id)
    )
      return;
    item.usage = result.usage;
    accountUsage();
    if (!goal.usageIncomplete && goal.reason === "usage-unavailable")
      goal.reason = "usage-reconciled-requires-resume";
    state.revision++;
    return;
  }
  item.status = result.unknown
    ? "unknown"
    : result.cancelled
      ? "cancelled"
      : result.success
        ? "succeeded"
        : "failed";
  item.usage = result.usage;
  if (!result.unknown)
    item.input =
      requireQueueConfirmation &&
      item.kind === "queue" &&
      item.status === "succeeded" &&
      item.requiresAttachments &&
      Array.isArray(item.input)
        ? item.input.filter(isQueuedAcpAttachmentReference)
        : "";
  if (
    !result.unknown &&
    item.originRequestId &&
    !state.settledRequests.includes(item.originRequestId)
  )
    state.settledRequests.push(item.originRequestId);
  state.revision++;
  if (
    requireQueueConfirmation &&
    !limited &&
    !result.authFailure &&
    (result.unknown || !result.success)
  ) {
    state.paused = true;
    state.reason = result.unknown
      ? "control-outcome-unconfirmed"
      : result.cancelled
        ? "cancelled"
        : "turn-failed";
  } else if (!result.unknown && !limited && !result.cancelled && !result.authFailure) {
    noteClaudeAutomaticWorkCompletion(state, item.kind, result.success);
  }
  if (!belongsToGoal || !goal) return;
  accountUsage();
  if (!result.unknown && item.dispatchedAt !== undefined)
    goal.elapsedMs = (goal.elapsedMs ?? 0) + Math.max(0, Date.now() - item.dispatchedAt);
  if (goal.status !== "active" && !result.unknown && result.success) {
    if (item.report) goal.lastReport = item.report;
    return;
  }
  if (result.unknown || !result.success) {
    goal.status = "paused";
    goal.reason = result.authFailure
      ? claudeAuthPause
      : limited
        ? "usage-limit"
        : result.unknown
          ? "control-outcome-unconfirmed"
          : result.cancelled
            ? "cancelled"
            : "turn-failed";
  } else if (goal.tokenBudget !== null && goal.usageIncomplete) {
    goal.status = "paused";
    goal.reason = "usage-unavailable";
  } else if (!item.report) {
    goal.noProgressCount = (goal.noProgressCount ?? 0) + 1;
    goal.status = goal.noProgressCount >= 3 ? "blocked" : "paused";
    goal.reason = goal.noProgressCount >= 3 ? "no-progress" : "report-required";
  } else {
    const progressed =
      item.report.outcome === "complete" ||
      item.report.evidence.some((evidence) => !goal.lastReport?.evidence.includes(evidence));
    goal.noProgressCount = progressed ? 0 : (goal.noProgressCount ?? 0) + 1;
    goal.lastReport = item.report;
    goal.status =
      item.report.outcome === "complete"
        ? "completed"
        : item.report.outcome === "blocked" || goal.noProgressCount >= 3
          ? "blocked"
          : claudeScheduleBlocksWork(state, "goal")
            ? "paused"
            : "active";
    goal.reason =
      item.report.outcome === "blocked"
        ? item.report.summary
        : goal.noProgressCount >= 3
          ? "no-progress"
          : null;
  }
  if (
    goal.status === "active" &&
    goal.tokenBudget !== null &&
    goal.tokensUsed >= goal.tokenBudget
  ) {
    goal.status = "budget-exhausted";
    goal.reason = "token-budget-exhausted";
  }
  // Bound retained terminal work without dropping unresolved execution evidence.
  if (state.work.length > 200)
    state.work = state.work
      .filter((work) => active(work) || goal.missingUsageStepIds?.includes(work.id))
      .concat(
        state.work
          .filter((work) => !active(work) && !goal.missingUsageStepIds?.includes(work.id))
          .slice(-100),
      );
}

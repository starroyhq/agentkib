import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import {
  pendingQueueReport,
  type PersonalSendQueuePolicy,
} from "../../sessions/queue-personal-send";
import { claudeAuthPause } from "./claude-dispatch-auth";
import {
  claudeScheduleBlocksWork,
  claudeUserScheduleStopped,
  clearClaudeSchedulePause,
} from "./claude-schedule-recovery";
import type { ClaudeHostGoal } from "./claude-host-state";

export function pauseClaudeGoalForUserMessage(goal: ClaudeHostGoal) {
  goal.status = "paused";
  goal.reason = "user-message";
}

export function claudePersonalSendQueuePolicy(
  reportsPaused?: (sessionId: string) => boolean,
): PersonalSendQueuePolicy {
  return {
    allowsWhilePaused: (state) => state.reason === "usage-limit",
    blocks: claudeUserScheduleStopped,
    requiresQueue: (state, sessionId) =>
      !claudeScheduleBlocksWork(state, "report") &&
      !!pendingQueueReport(state) &&
      !reportsPaused?.(sessionId),
    storageLimitReason: REMOTE_ERROR_CODES.queueLimit,
    afterQueue(state, wasPaused) {
      state.usageLimit = null;
      if (wasPaused) clearClaudeSchedulePause(state);
      if (state.goal?.status === "active") pauseClaudeGoalForUserMessage(state.goal);
    },
  };
}

// Accept future work without resuming either the login hold or a pending quota recovery.
export const claudeLoginHoldSendQueuePolicy: PersonalSendQueuePolicy = {
  allowsWhilePaused: (state) => state.reason === claudeAuthPause || state.reason === "usage-limit",
  blocks: claudeUserScheduleStopped,
  requiresQueue: () => true,
  storageLimitReason: REMOTE_ERROR_CODES.queueLimit,
};

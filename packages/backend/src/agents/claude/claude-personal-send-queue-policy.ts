import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import {
  pendingQueueReport,
  type PersonalSendQueuePolicy,
} from "../../sessions/queue-personal-send";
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
    resumes: (state) => state.reason === "usage-limit",
    blocks: claudeUserScheduleStopped,
    hasEarlierWork: (state, sessionId) =>
      !claudeScheduleBlocksWork(state, "report") &&
      !!pendingQueueReport(state) &&
      !reportsPaused?.(sessionId),
    storageLimitReason: REMOTE_ERROR_CODES.queueLimit,
    afterQueue(state, resumed) {
      state.usageLimit = null;
      if (resumed) clearClaudeSchedulePause(state);
      if (state.goal?.status === "active") pauseClaudeGoalForUserMessage(state.goal);
    },
  };
}

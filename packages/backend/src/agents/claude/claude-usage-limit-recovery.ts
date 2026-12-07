import { randomUUID } from "node:crypto";
import {
  usageLimitAutoContinue,
  usageLimitContinue,
  type UsageLimitResumeSpacing,
} from "../../usage-limit";
import type { ClaudeHostState } from "./claude-host-state";
import {
  claudeScheduleBlocksWork,
  clearClaudeSchedulePause,
  mayResumeClaudeOnAccountChange,
} from "./claude-schedule-recovery";

/** The next scheduler tick dispatches queued work with the sending device's current authority. */
export function continueClaudeAfterLimit(
  state: ClaudeHostState,
  dataDir: string,
  spacing: UsageLimitResumeSpacing,
  text: string,
  now: number,
  accountKey: string | null | undefined,
  hasPendingPersonalSend: () => boolean,
): "continued" | "off" | "wait" | "never" {
  const limit = state.usageLimit;
  if (!limit || !state.paused || state.reason !== "usage-limit") return "never";
  const changed = mayResumeClaudeOnAccountChange(
    limit,
    () => accountKey,
    () => usageLimitAutoContinue(dataDir),
  );
  const due = usageLimitContinue(limit, state.bootId, now);
  if (!changed && due !== "due") return due;
  if (!changed && !usageLimitAutoContinue(dataDir)) {
    state.usageLimit = { ...limit, continueAt: null, manual: "off" };
    state.revision++;
    return "off";
  }
  const queueCanResume = !claudeScheduleBlocksWork({ ...state, paused: false }, "queue", now);
  const waiting = state.work.some(
    (work) =>
      work.status === "pending" &&
      !work.requiresUpgradeResume &&
      (work.kind === "report" || (work.kind === "queue" && queueCanResume)),
  );
  const goal = state.goal;
  const goalResumes = goal?.status === "paused" && goal.reason === "usage-limit";
  if (
    !changed &&
    limit.bootId !== state.bootId &&
    limit.continueAt !== null &&
    now - limit.continueAt > 30 * 60_000 &&
    !waiting &&
    !goalResumes
  ) {
    state.usageLimit = { ...limit, continueAt: null, manual: "stale" };
    state.revision++;
    return "off";
  }
  const deferred = spacing.deferUntil(now);
  if (deferred !== null && !changed) {
    state.usageLimit = { ...limit, continueAt: deferred };
    state.revision++;
    return "wait";
  }
  if (deferred !== null) return "wait";
  clearClaudeSchedulePause(state);
  if (goalResumes) {
    const blocked = claudeScheduleBlocksWork(state, "goal", now);
    goal.status = blocked ? "paused" : "active";
    goal.reason = blocked ? state.reason : null;
  }
  // A replacement account releases queued work without injecting a synthetic continue.
  const continues = !state.queueResumeRequired;
  // A direct send accepted during login hold can still be waiting behind a user stop.
  if (!changed && continues && !waiting && !goalResumes && !hasPendingPersonalSend())
    state.work.push({
      id: randomUUID(),
      requestId: randomUUID(),
      deviceId: limit.deviceId,
      originDeviceId: limit.deviceId,
      kind: "continue",
      status: "pending",
      input: text,
      requiresAttachments: false,
      createdAt: new Date(now).toISOString(),
      report: null,
      usage: null,
    });
  state.usageLimit = changed
    ? null
    : {
        ...limit,
        continueAt: null,
        autoContinues: limit.autoContinues + (continues ? 1 : 0),
      };
  state.revision++;
  return "continued";
}

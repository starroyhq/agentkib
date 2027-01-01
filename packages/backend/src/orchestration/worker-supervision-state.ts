import { createHash } from "node:crypto";
import type { Lane } from "../orchestration-registry";
import {
  awakeMs,
  dateField,
  elapsed,
  observeWorkerOutage,
  offlineState,
  observedTurn,
  progressSignal,
  recordedWorkerOutage,
  visibleWorkerLimit,
  workerCommands,
  workerHostQueue,
  workerLimit,
  type WorkerProgress,
  type WorkerWatch,
} from "../orchestration-worker-state";
import { observeWorkerQuota } from "./worker-quota-reports";
import { workerReport, type LaneReport } from "../orchestration-report-content";
import { workerReportPart, type WorkerReportDetails } from "../worker-report-parts";
import { LEAD_DEFAULTS } from "../orchestration-registry";

/** Pure supervision state transition for one worker observation. */
export function superviseWorker(
  lane: Lane,
  live: Record<string, unknown> | null,
  before: WorkerWatch | undefined,
  stallMinutes: number = LEAD_DEFAULTS.stallMinutes,
  now: number,
  current: boolean,
  longCommandFactor: number,
): { watch: WorkerWatch; reports: LaneReport[] } {
  const watch: WorkerWatch = {
    terminal:
      typeof live?.executionMode === "string"
        ? live.executionMode === "claude-follower"
        : before?.terminal === true,
  };
  const reports: LaneReport[] = [];
  const add = (key: string, event: string | null, details?: WorkerReportDetails) => {
    if (!lane.reportedTurns.includes(key))
      reports.push({
        laneId: lane.id,
        occurredAt: now,
        key,
        text: event === null ? null : workerReport(lane, event),
        reply: null,
        ...(details && { meta: workerReportPart(lane, now, details) }),
      });
  };

  const lastOffline = before ? before.offline : recordedWorkerOutage(lane.reportedTurns);
  const offline = observeWorkerOutage(live, lastOffline, now, watch.terminal);
  if (offline) {
    const { since } = offline;
    const offlineFor = awakeMs(now, since);
    watch.offline = offline;
    if (offline.reported && !lastOffline?.reported)
      add(
        `offline:${since}`,
        `offline for ${elapsed(offlineFor)} (${offline.reason}).${
          watch.offline.userOnly ? " Requires user action to reconnect or restore access." : ""
        }`,
        {
          kind: "offline",
          durationMs: offlineFor,
          requiresUser: watch.offline.userOnly,
          reasonCode: offline.reason,
        },
      );
  } else if (lastOffline?.reported) {
    add(`online:${lastOffline.since}`, "connection recovered.", { kind: "recovered" });
  }

  const limit = workerLimit(live);
  observeWorkerQuota(lane, live, now, before, watch, add);

  if (before?.longCommands)
    watch.longCommands = before.longCommands.filter(
      (notice) => !lane.reportedTurns.includes(notice.key),
    );
  const turnId = observedTurn(live);
  const commands = workerCommands(live);
  if (!current || offline || limit || !live || !turnId || !commands) return { watch, reports };

  const threshold = stallMinutes * 60_000;
  if (commands.length > 0) {
    const started = new Map<string, number>();
    const prior = before?.commands?.turnId === turnId ? before.commands.started : undefined;
    const longCommands = watch.longCommands ?? [];
    for (const { id, startedAt } of commands) {
      // An outstanding tool can block the model before its execution is confirmed.
      const observedStart = dateField(startedAt);
      if (observedStart === null) continue;
      const since = prior?.get(id) ?? Math.min(now, observedStart);
      started.set(id, since);
      const ran = awakeMs(now, since);
      if (ran <= longCommandFactor * threshold) continue;
      const signature = createHash("sha256")
        .update(JSON.stringify([id, since]))
        .digest("hex")
        .slice(0, 16);
      const key = `long-command:${signature}`;
      if (lane.reportedTurns.includes(key) || longCommands.some((notice) => notice.key === key))
        continue;
      longCommands.push({
        laneId: lane.id,
        occurredAt: now,
        key,
        text: workerReport(lane, `a command ran for at least ${elapsed(ran)}.`),
        reply: null,
        meta: workerReportPart(lane, now, { kind: "long-command", durationMs: ran }),
      });
    }
    watch.commands = { turnId, started };
    watch.longCommands = longCommands.slice(-10);
    return { watch, reports };
  }

  const signal = progressSignal(live, turnId);
  if (signal === null) return { watch, reports };
  const previousProgress = before?.progress;
  const since =
    previousProgress?.turnId === turnId && previousProgress.signal === signal
      ? previousProgress.since
      : now;
  const progress: WorkerProgress = { turnId, signal, since };
  watch.progress = progress;
  // Time the computer slept is not time without progress.
  const duration = awakeMs(now, since);
  if (duration <= threshold) return { watch, reports };
  const signature = createHash("sha256").update(signal).digest("hex").slice(0, 16);
  const key = `stall:${turnId}:${signature}`;
  const event = `may be stalled (no command or model progress observed for ${elapsed(duration)}). Use worker_read to check.`;
  if (duration > 2 * threshold) add(key, event, { kind: "stalled", durationMs: duration });
  else if (!lane.reportedTurns.includes(key))
    progress.notice = {
      laneId: lane.id,
      occurredAt: now,
      key,
      text: workerReport(lane, event),
      reply: null,
      meta: workerReportPart(lane, now, { kind: "stalled", durationMs: duration }),
    };
  return { watch, reports };
}

export async function workerHealthView(
  live: Record<string, unknown> | null,
  {
    readWatch,
    observe,
    inAssignedWorkspace,
  }: {
    readWatch(): WorkerWatch | undefined;
    observe(): Promise<Record<string, unknown> | null>;
    inAssignedWorkspace(state: Record<string, unknown> | null): boolean;
  },
) {
  if (!inAssignedWorkspace(live)) return {};
  const watch = readWatch();
  const limit = visibleWorkerLimit(live, Date.now());
  const offline =
    offlineState(live) ?? (live?.executionMode === "claude-managed" ? watch?.offline : undefined);
  const turnId = offline || limit ? null : observedTurn(live);
  const observed =
    turnId && watch?.progress?.turnId === turnId && !workerCommands(live) ? await observe() : live;
  const now = Date.now();
  const progress = readWatch()?.progress;
  const queue = workerHostQueue(live);
  return {
    ...(limit ? { usageLimit: limit } : {}),
    ...(queue && { queue }),
    ...(offline
      ? {
          offline: {
            durationMs: awakeMs(now, watch?.offline?.since ?? now),
            reason: offline.reason,
          },
        }
      : {}),
    ...(turnId &&
    progress?.turnId === turnId &&
    observed &&
    observedTurn(observed) === turnId &&
    !visibleWorkerLimit(observed, now) &&
    !offlineState(observed) &&
    inAssignedWorkspace(observed) &&
    workerCommands(observed)?.length === 0 &&
    progress.signal === progressSignal(observed, turnId)
      ? {
          noProgressForMs: awakeMs(now, progress.since),
        }
      : {}),
  };
}

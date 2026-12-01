import type { DatabaseSync } from "node:sqlite";
import type { Lane } from "./orchestration-registry";
import { workerReport, type LaneReport } from "./orchestration-report-content";
import type { LaneEndedTurn } from "./orchestration-service";
import { workerStatus } from "./orchestration-worker-state";
import { workerReportPart } from "./worker-report-parts";

type StartedTask = { requestId: string; turnId: string };

const TASK_TERMINAL_PREFIX = "task-terminal:";
const TASK_UNKNOWN_PREFIX = "task-unknown:";
export const workerTaskTerminalKey = (requestId: string) => `${TASK_TERMINAL_PREFIX}${requestId}`;
export const workerTaskUnknownKey = (requestId: string) => `${TASK_UNKNOWN_PREFIX}${requestId}`;

export function readUnreportedStartedTasks(
  database: DatabaseSync,
  leadId: string,
  laneId: string,
): StartedTask[] {
  return database
    .prepare(
      `SELECT task.request_id AS requestId, task.turn_id AS turnId
       FROM orchestration_worker_tasks task
       WHERE task.lead_id=? AND task.lane_id=? AND task.turn_id IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM orchestration_report_keys report
           WHERE report.lead_id=task.lead_id AND report.lane_id=task.lane_id
             AND report.event_key IN (task.turn_id, ? || task.request_id, ? || task.request_id)
         )
       ORDER BY task.rowid LIMIT 64`,
    )
    .all(leadId, laneId, TASK_TERMINAL_PREFIX, TASK_UNKNOWN_PREFIX) as StartedTask[];
}

/** A missing sample or a catalog-only idle summary cannot establish that the writer settled. */
export function canRecoverWorkerTaskTerminal(live: Record<string, unknown> | null): boolean {
  return (
    !!live &&
    workerStatus(live) === "idle" &&
    typeof live.runtimeBootId === "string" &&
    typeof live.executionMode === "string" &&
    Object.hasOwn(live, "turnId") &&
    !live.activity &&
    !live.stopEnabled &&
    !live.workerTerminalDisconnected &&
    (!live.reason || live.reason === "owner-opened-elsewhere") &&
    (!live.ownershipReason || live.ownershipReason === "owner-opened-elsewhere") &&
    !(Array.isArray(live.approvals) && live.approvals.length) &&
    !(Array.isArray(live.questions) && live.questions.length)
  );
}

export function interruptedTaskReports(
  lane: Lane,
  tasks: readonly StartedTask[],
  turns: readonly LaneEndedTurn[],
  now: number,
): LaneReport[] {
  if (!tasks.length) return [];
  const seen = new Set(turns.flatMap(({ turnId, taskTurnId }) => [turnId, taskTurnId]));
  const reports: LaneReport[] = [];
  for (const { requestId, turnId } of tasks) {
    if (seen.has(turnId)) continue;
    seen.add(turnId);
    reports.push({
      laneId: lane.id,
      occurredAt: now,
      key: workerTaskUnknownKey(requestId),
      missingTerminalTask: requestId,
      turnKeys: [turnId],
      text: workerReport(lane, "turn ended: unknown"),
      reply: null,
      meta: workerReportPart(lane, now, { kind: "turn-ended", outcome: "unknown" }),
    });
  }
  return reports;
}

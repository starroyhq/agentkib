import type { DatabaseSync } from "node:sqlite";
import { REMOTE_ERROR_CODES, type RemoteErrorCode } from "@agentkib/runtime-protocol";
import { beginManagedLedgerWrite, openManagedLedger } from "../../managed-ledger";
import { registerManagedRecordGuard } from "../../managed/transition-write-sink";
import { commitReadDeliveryFacts } from "../../sessions/read-delivery-write";
import { observeDshQueuePauseWrite } from "../../sessions/dsh-queue-pause-epoch";
import {
  readQueueCommitPreimage,
  type QueueCommitPreimage,
} from "../../sessions/queue-commit-preimage";
import { beginQueueStoreCommit, type QueueStoreIntent } from "../../sessions/queue-store-commit";
import { freshClaudeHostState } from "../../sessions/queue-store-initial";
import type { PersonalQueueScope } from "../../sessions/personal-queue-attempt-facts";
import {
  notifyWorkerDispatchHistory,
  planWorkerDispatchQueueSettlement,
  commitWorkerDispatchQueueSettlement,
  type WorkerDispatchQueueProjection,
} from "../../orchestration/worker-dispatch-ledger";
import {
  active,
  changedClaudeSchedule,
  claudeScheduleBlocksWork,
  claudeScheduleSignature,
  normalizeClaudeScheduleStop,
  normalizeStoredSchedule,
  type ScheduleNormalization,
} from "./claude-schedule-recovery";
import { recoverGoalUsage } from "./claude-goal-usage";
import type { ClaudeHostState } from "./claude-host-state-record";

export type QueueDispatchSettlement = (
  workId: string,
  status: "sent" | "not-dispatched" | "unknown",
  workerId?: string,
  scope?: PersonalQueueScope,
  reason?: RemoteErrorCode,
) => void;

export function commitClaudeHostTransaction<T>(
  dataDir: string,
  bootId: string,
  scheduling: ScheduleNormalization & {
    turnMayHitLimit?: (sessionId: string) => boolean;
    scheduleChanged?: (sessionId: string) => void;
  },
  queueReadChanged: (sessionId: string) => void,
  publishQueueChange: (sessionId: string) => void,
  sessionId: string,
  fn: (
    state: ClaudeHostState,
    database: DatabaseSync,
    settle: QueueDispatchSettlement,
    preimage: QueueCommitPreimage,
  ) => T,
  writeState?: (result: T) => boolean,
  completingTurn = false,
  intent?: QueueStoreIntent | ((result: T) => QueueStoreIntent | undefined),
  currentBoot?: () => string | undefined,
): T {
  const database = openManagedLedger(dataDir, true)!;
  const changedLeads = new Set<string>();
  let scheduleChanged = false;
  let result: T;
  try {
    database.exec(
      "CREATE TABLE IF NOT EXISTS claude_host_states(session_id TEXT PRIMARY KEY, record TEXT NOT NULL)",
    );
    registerManagedRecordGuard(database);
    beginManagedLedgerWrite(database);
    const row = database
      .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
      .get(sessionId) as { record: string } | undefined;
    const state: ClaudeHostState = row ? JSON.parse(row.record) : freshClaudeHostState(bootId);
    if (state.version !== 1 || !Array.isArray(state.work) || !Number.isSafeInteger(state.revision))
      throw new Error("invalid-Claude-host-state");
    const stageDshPause = observeDshQueuePauseWrite(dataDir, sessionId, () =>
      claudeScheduleBlocksWork(state, "queue"),
    );
    const commit = beginQueueStoreCommit(database, sessionId, row?.record, state, currentBoot);
    const before = scheduling.scheduleChanged && claudeScheduleSignature(state);
    const turnMayHitLimit = scheduling.turnMayHitLimit?.(sessionId) === true;
    const archived = normalizeStoredSchedule(
      state,
      database,
      sessionId,
      bootId,
      scheduling,
      completingTurn || turnMayHitLimit,
    );
    state.settledRequests ??= [];
    recoverGoalUsage(state);
    const normalization = { action: "normalize", bootId: bootId } as const;
    commit.stage(state, normalization);
    const previousPause = state.paused ? state.reason : null;
    const hadWork = turnMayHitLimit && state.paused && state.work.some(active);
    const preimage = commit.preimage();
    const projections: WorkerDispatchQueueProjection[] = [];
    let observed: ClaudeHostState | undefined;
    result = fn(
      state,
      database,
      (workId, status, workerId = sessionId, scope, reason) => {
        observed ??= readQueueCommitPreimage(database, sessionId, preimage);
        const plan = planWorkerDispatchQueueSettlement(
          database,
          workerId,
          workId,
          {
            status,
            reason:
              reason ??
              (status === "unknown" ? REMOTE_ERROR_CODES.controlOutcomeUnconfirmed : undefined),
          },
          { item: observed.work.find(({ id }) => id === workId), scope },
        );
        if (plan) projections.push(plan);
      },
      preimage,
    );
    const write = !writeState || writeState(result);
    if (write) commit.stage(state, typeof intent === "function" ? intent(result) : intent);
    normalizeClaudeScheduleStop(
      state,
      scheduling.requireQueueConfirmation,
      (state.paused && state.reason !== previousPause) || (turnMayHitLimit && !hadWork),
      archived,
    );
    if (write) {
      commit.stage(state, normalization);
      if (commit.commit()) {
        stageDshPause?.(database);
        scheduleChanged = !!before && changedClaudeSchedule(before, state);
      }
    }
    if (write)
      for (const plan of projections) {
        const change = commitWorkerDispatchQueueSettlement(database, plan);
        if (change) changedLeads.add(change.lead_id);
      }
    commitReadDeliveryFacts(database, dataDir, () => queueReadChanged(sessionId), {
      committed: () => commit.afterCommit(),
    });
  } catch (error) {
    try {
      if (database.isTransaction) database.exec("ROLLBACK");
    } catch {}
    throw error;
  } finally {
    database.close();
  }
  if (scheduleChanged) publishQueueChange(sessionId);
  for (const leadId of changedLeads) notifyWorkerDispatchHistory(dataDir, leadId);
  return result;
}

import type { UsageRecovery } from "./lead-usage-cycles";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { withManagedLedgerReader } from "../managed-ledger";
import {
  hasLaterTurn,
  isReviewTurnLimited,
  turnReport,
  type LaneReport,
} from "../orchestration-report-content";
import { workerQuotaTurnKey } from "../orchestration-report-keys";
import type { Lane, Lead, LeadRegistry } from "../orchestration-registry";
import type { LaneEndedTurn, LaneHost } from "../orchestration-service";
import { traceWorkerFailure, workerToolReason } from "../orchestration-tool-results";
import { recoverWorkerRestartLeases } from "../orchestration-worker-restart-recovery";
import {
  awakeMs,
  observedTurn,
  workerStatus,
  type WorkerWatch,
} from "../orchestration-worker-state";
import {
  canRecoverWorkerTaskTerminal,
  interruptedTaskReports,
} from "../orchestration-worker-task-recovery";
import { resolvedLeadDeletions } from "./deleted-leads";
import type { WorkerQuotaReports } from "./worker-quota-reports";
import type { WorkerWorkspaceIdentity } from "./worker-workspace-identity";

/** How often to check workers and catch up on unreported turns. */
export const CATCH_UP_MS = 20_000;
/** A turn this recent is left to the live observers, which report it with Codex's own measure. */
export const CATCH_UP_GRACE_MS = 15_000;
/** A fresh end keeps its normal report through the first scheduled catch-up that can see it. */
const FRESH_END_MS = CATCH_UP_GRACE_MS + CATCH_UP_MS;

type WorkerLive = Record<string, unknown> | null;
export type WorkerSample = { current: boolean; quotaEnded?: boolean };
export type WorkerObservation = {
  lane: Lane;
  live: WorkerLive;
  observedAt: number;
  sample: WorkerSample;
};
type WorkerScan = {
  registry: LeadRegistry;
  lanes: LaneHost;
  watch: Map<string, WorkerWatch>;
  quota: WorkerQuotaReports;
  samples: Map<string, WorkerSample>;
  missingTerminalSamples: Map<string, number>;
  closed(): boolean;
  restarting(id: string): boolean;
  releaseDeletedLead(id: string, createdAt: string): Promise<boolean>;
  delegationChanged(): void;
  enabledLead(id: string): boolean;
  requireHistoryStart(lane: Lane): boolean;
  inAssignedWorkspace(lane: Lane, live?: WorkerLive): boolean;
  state(lead: Lead, lane: Lane, intent?: "supervision"): Promise<WorkerLive>;
  isUpgradeInterruption(id: string, turnId: string): boolean;
  supervise(
    lane: Lane,
    live: WorkerLive,
    stallMinutes: number | undefined,
    now: number,
    current: boolean,
  ): {
    watch: WorkerWatch;
    reports: LaneReport[];
  };
  report(id: string, reports: LaneReport[], now: number): void;
  usageRecovery(id: string): UsageRecovery | undefined;
  checkReportRecovery(id: string, recovery: UsageRecovery | undefined): Promise<void>;
  maybeAutoAdoptTerminalLead(lead: Lead, observations: readonly WorkerObservation[]): Promise<void>;
  kickReports(id: string, now: number): void;
  workspaceFacts?(lane: Lane, live?: WorkerLive): WorkerWorkspaceIdentity | undefined;
  workspaceRefusal?: {
    shouldRead(lane: Lane): boolean;
    refused(lane: Lane): void;
    resolved(lane: Lane): void;
  };
};

type WorkspaceRefusalGate = NonNullable<WorkerScan["workspaceRefusal"]>;

export async function readWorkerEndedTurns(
  lanes: LaneHost,
  lane: Lane,
  gate?: WorkspaceRefusalGate,
  purpose?: "supervision",
): Promise<LaneEndedTurn[]> {
  if (gate && !gate.shouldRead(lane)) return [];
  try {
    const turns = (await lanes.endedTurns?.(lane.sessionId, purpose)) ?? [];
    gate?.resolved(lane);
    return turns;
  } catch (error) {
    if (workerToolReason(error) === "session-workspace-mismatch") gate?.refused(lane);
    throw error;
  }
}

export async function lateWorkerTurn(
  lanes: LaneHost,
  registry: LeadRegistry,
  leadId: string,
  lane: Lane,
  turnId: string,
  gate?: WorkspaceRefusalGate,
): Promise<LaneEndedTurn | undefined> {
  const started = performance.now();
  try {
    const turns = await readWorkerEndedTurns(lanes, lane, gate);
    return registry
      .workerReportHistory(leadId, lane, turns)
      .find((turn) => turn.turnId === turnId || turn.reportTurnIds?.includes(turnId));
  } catch (error) {
    traceWorkerFailure(
      "worker-turn-scan",
      started,
      workerToolReason(error) ?? REMOTE_ERROR_CODES.workerHistoryReadFailed,
    );
    return undefined;
  }
}

export async function scanWorkers(
  scan: WorkerScan,
  previousSamples: ReadonlyMap<string, number>,
  now: number,
): Promise<void> {
  try {
    await recoverWorkerRestartLeases(
      scan.registry.dataDir,
      scan.registry.bootId,
      scan.lanes.reconcileWorkerRestart,
      (id) => scan.closed() || scan.restarting(id),
      () => scan.delegationChanged(),
    );
    if (scan.closed()) return;
    const leads = scan.registry.list();
    const missing = leads.filter(({ sessionId }) => scan.lanes.session(sessionId) === null);
    const deleted = missing.length
      ? withManagedLedgerReader(scan.registry.dataDir, (db) => resolvedLeadDeletions(db, missing))
      : null;
    const assigned = new Set(leads.flatMap((lead) => lead.lanes.map((lane) => lane.id)));
    scan.quota.prune(assigned);
    for (const id of scan.watch.keys()) if (!assigned.has(id)) scan.watch.delete(id);
    for (const lead of leads) {
      if (deleted?.has(lead.sessionId)) {
        const started = performance.now();
        try {
          const released = await scan.releaseDeletedLead(lead.sessionId, lead.createdAt);
          if (released && !scan.closed()) scan.delegationChanged();
        } catch {
          traceWorkerFailure("worker-bookkeeping", started, REMOTE_ERROR_CODES.projectAgentFailed);
        }
        if (scan.closed()) return;
        continue;
      }
      if (!scan.enabledLead(lead.sessionId)) continue;
      const recovery = scan.usageRecovery(lead.sessionId);
      const reports: LaneReport[] = [];
      const observations: WorkerObservation[] = [];
      const quotaEnds = new Map<string, LaneReport[]>();
      const recoveries: Array<{
        lane: Lane;
        reports: LaneReport[];
      }> = [];
      for (const lane of lead.lanes) {
        if (!scan.inAssignedWorkspace(lane)) {
          scan.watch.delete(lane.id);
          continue;
        }
        const sample = { current: true };
        scan.samples.set(lane.id, sample);
        const live = await scan.state(lead, lane, "supervision");
        if (scan.closed()) return;
        if (!scan.inAssignedWorkspace(lane, live)) {
          scan.watch.delete(lane.id);
          continue;
        }
        observations.push({ lane, live, observedAt: Date.now(), sample });
        let turns: LaneEndedTurn[];
        let reported: Set<string>;
        const started = performance.now();
        const skipHistory = scan.workspaceRefusal?.shouldRead(lane) === false;
        try {
          const tasks =
            !skipHistory && workerStatus(live) === "idle" && scan.lanes.endedTurns
              ? scan.registry.unreportedStartedTasks(lead.sessionId, lane.id)
              : [];
          turns = skipHistory
            ? []
            : scan.registry.workerReportHistory(
                lead.sessionId,
                lane,
                await readWorkerEndedTurns(scan.lanes, lane, scan.workspaceRefusal, "supervision"),
              );
          if (skipHistory) {
            reported = new Set();
          } else {
            reported = scan.registry.reportedKeys(
              lead,
              lane,
              turns.flatMap(({ turnId, reportTurnIds }) =>
                [turnId, ...(reportTurnIds ?? [])].flatMap((id) => [id, workerQuotaTurnKey(id)]),
              ),
            );
          }
          if (tasks.length) {
            const seen = scan.registry.workerHistoryTurnIds(lead.sessionId, lane, turns);
            const missing = interruptedTaskReports(lane, tasks, seen, now);
            if (missing.length) recoveries.push({ lane, reports: missing });
          }
          if (!skipHistory) scan.workspaceRefusal?.resolved(lane);
        } catch (error) {
          const reason = workerToolReason(error) ?? REMOTE_ERROR_CODES.workerHistoryReadFailed;
          if (reason === "session-workspace-mismatch" && scan.workspaceRefusal) continue;
          const facts = scan.workspaceFacts?.(lane, live);
          traceWorkerFailure("worker-turn-scan", started, reason, facts);
          continue;
        }
        const joined = Date.parse(lane.createdAt);
        const activeTurn = observedTurn(live);
        for (const turn of turns) {
          const started = turn.startedAt === null ? Number.NaN : Date.parse(turn.startedAt);
          const ended = turn.endedAt === null ? Number.NaN : Date.parse(turn.endedAt);
          if (
            activeTurn &&
            now >= ended &&
            (turn.turnId === activeTurn || turn.historyTurnId === activeTurn)
          )
            sample.current = false;
          // A long DeepSeek Harness turn can begin before the history it is read from.
          const since = turn.startedAt === null ? ended : started;
          const turnKeys = [...new Set([turn.turnId, ...(turn.reportTurnIds ?? [])])];
          const quotaEnd =
            turn.outcome === "usage-limit" ||
            turnKeys.some((id) => reported.has(workerQuotaTurnKey(id)));
          if (
            turnKeys.every((id) => reported.has(id)) ||
            turnKeys.some((id) => scan.isUpgradeInterruption(lane.sessionId, id)) ||
            (turn.startedAt === null && scan.requireHistoryStart(lane)) ||
            !(since >= joined) ||
            !(now - ended >= (quotaEnd ? 0 : CATCH_UP_GRACE_MS))
          )
            continue;
          const identity = {
            turnKeys,
            historyTurnId: turn.historyTurnId,
            taskTurnId: turn.taskTurnId,
            pairedNativeTurnId: turn.pairedNativeTurn?.turnId,
            provisionalNativeTurn: turn.provisionalNativeTurn,
          };
          if (turnKeys.some((id) => reported.has(id))) {
            reports.push({
              laneId: lane.id,
              key: turn.turnId,
              occurredAt: ended,
              text: null,
              reply: null,
              ...identity,
            });
            continue;
          }
          if (quotaEnd && (live?.usageLimitPending === true || !live)) continue;
          const skipEmpty =
            (turn.outcome === "completed" || turn.outcome === "ended") &&
            now - ended > FRESH_END_MS &&
            hasLaterTurn(turn, ended, turns, now);
          const report = await turnReport(
            scan.lanes,
            lane,
            turn.turnId,
            quotaEnd ? "failed" : turn.outcome,
            ended >= started ? ended - started : null,
            turn.historyTurnId,
            turn.replyText,
            ended,
            skipEmpty,
          );
          if (report && !scan.isUpgradeInterruption(lane.sessionId, turn.turnId)) {
            const terminal = {
              ...report,
              ...identity,
              ...(turn.outcome === "failed" &&
                isReviewTurnLimited(live, turnKeys) && { reviewLimit: true as const }),
            };
            if (quotaEnd) {
              const ends = quotaEnds.get(lane.id) ?? [];
              ends.push(terminal);
              quotaEnds.set(lane.id, ends);
            } else reports.push(terminal);
          }
        }
      }
      if (scan.closed()) return;
      const allowed = new Set(
        lead.lanes.filter((lane) => scan.inAssignedWorkspace(lane)).map((lane) => lane.id),
      );
      for (const { lane, live, observedAt, sample } of observations) {
        if (!allowed.has(lane.id)) continue;
        const observe = (state: WorkerLive, at: number) =>
          scan.quota.reconcile(
            scan.lanes,
            lane,
            state,
            quotaEnds.get(lane.id) ?? [],
            () =>
              scan.registry
                .unresolvedWorkerQuotaTurns(lead.sessionId, lane.id)
                .filter((turnId) => !scan.isUpgradeInterruption(lane.sessionId, turnId)),
            at,
            async () => {
              const latest = await scan.state(lead, lane, "supervision");
              return scan.inAssignedWorkspace(lane, latest) ? latest : null;
            },
            (current) => scan.supervise(lane, current, lead.scope.stallMinutes, at, sample.current),
          );
        let check = await observe(live, observedAt);
        if (
          check.watch.progress?.notice ||
          check.reports.some(({ key }) => key?.startsWith("stall:"))
        ) {
          // Catch-up can spend time reading history after taking the live sample.
          const latest = await scan.state(lead, lane, "supervision");
          if (scan.closed()) return;
          if (!scan.inAssignedWorkspace(lane, latest)) {
            scan.watch.delete(lane.id);
            continue;
          }
          check = await observe(latest, Date.now());
        }
        scan.watch.set(lane.id, check.watch);
        reports.push(...check.reports);
      }
      // Recovery invalidates quota observations already in flight. Leave their terminal
      // keys unsettled until the next scan can use a sample from after the recovery.
      const eligible = reports.filter(
        ({ laneId, quotaEnd, key }) =>
          allowed.has(laneId) &&
          !(scan.samples.get(laneId)?.quotaEnded && (quotaEnd || key?.startsWith("limit:"))),
      );
      scan.report(lead.sessionId, eligible, now);
      scan.quota.settled(eligible);
      for (const { lane, reports } of recoveries) {
        const latest = await scan.state(lead, lane);
        if (scan.closed()) return;
        if (canRecoverWorkerTaskTerminal(latest) && scan.inAssignedWorkspace(lane, latest)) {
          const checkedAt = Date.now();
          scan.report(
            lead.sessionId,
            reports.filter(({ missingTerminalTask, turnKeys }) => {
              if (scan.isUpgradeInterruption(lane.sessionId, turnKeys![0]!)) return false;
              const key = `${lane.id}:${missingTerminalTask}`;
              const since = previousSamples.get(key) ?? checkedAt;
              scan.missingTerminalSamples.set(key, since);
              return awakeMs(checkedAt, since) >= CATCH_UP_GRACE_MS;
            }),
            now,
          );
        }
      }
      await scan.checkReportRecovery(lead.sessionId, recovery);
      await scan.maybeAutoAdoptTerminalLead(lead, observations);
      scan.kickReports(lead.sessionId, now);
    }
  } finally {
    scan.samples.clear();
  }
}

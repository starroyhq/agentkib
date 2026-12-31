import { workerQuotaAuthority, type WorkerQuotaAuthority } from "../sessions/lane-observer";
import { turnReport, workerReport, type LaneReport } from "../orchestration-report-content";
import { latestWorkerQuotaHoldKey, workerQuotaTurnKey } from "../orchestration-report-keys";
import type { Lane, Lead, LeadRegistry } from "../orchestration-registry";
import {
  limitReport,
  workerLimit,
  workerStatus,
  type WorkerWatch,
} from "../orchestration-worker-state";
import type { LaneHost } from "../orchestration-service";
import type { WorkerReportDetails } from "../worker-report-parts";

const MAX_RESIDENT_TERMINALS = 64;

// Providers without an account read can still identify a terminal quota rejection.
const unknownLimit = { kind: null, resetsAt: null, continueAt: null, manual: null };

type StateCheck = { watch: WorkerWatch; reports: LaneReport[] };
type HistoryReader = Pick<LaneHost, "events">;
type ReadTerminal = (read: HistoryReader) => Promise<LaneReport | null>;

function withQuotaAuthority(state: Record<string, unknown> | null, check: StateCheck): StateCheck {
  const quotaAuthority = workerQuotaAuthority(state);
  if (!quotaAuthority) return check;
  return {
    ...check,
    reports: check.reports.map((report) =>
      report.quotaEnd || report.meta?.kind === "usage-limit" || report.key?.startsWith("limit:")
        ? { ...report, quotaAuthority }
        : report,
    ),
  };
}

/** Hold the live reply until supervision can pair it with the account quota notice. */
export class WorkerQuotaReports {
  #live = new Map<string, Map<string, ReadTerminal>>();

  observe(
    registry: LeadRegistry,
    owner: { lead: Lead; lane: Lane },
    turnId: string,
    durationMs: number | null,
    historyTurnId: string | undefined,
    replyText: string | null | undefined,
    endedAt: number,
    quotaAuthority?: WorkerQuotaAuthority,
  ): void {
    const { lead, lane } = owner;
    const stored = registry.updateReports(lead.sessionId, (current, keys, database) => {
      if (quotaAuthority && !quotaAuthority(database)) return false;
      if (!current.lanes.some(({ id }) => id === lane.id) || keys.has(lane, turnId)) return false;
      return keys.rememberDurable(lane, workerQuotaTurnKey(turnId));
    });
    if (!stored) return;
    const ends = this.#live.get(lane.id) ?? new Map();
    if (ends.size >= MAX_RESIDENT_TERMINALS) return;
    this.#live.set(lane.id, ends);
    // The bounded native reply is already available for the live completion. Supplement
    // scans can recover a reply from history when the terminal arrived without one.
    ends.set(turnId, (read: HistoryReader) =>
      turnReport(read, lane, turnId, "failed", durationMs, historyTurnId, replyText, endedAt),
    );
  }

  end(registry: LeadRegistry, owner: { lead: Lead; lane: Lane }): void {
    const now = Date.now();
    if (!clearedQuotaHoldKey(owner.lane, now)) return;
    registry.updateReports(owner.lead.sessionId, (lead, keys) => {
      const lane = lead.lanes.find(({ id }) => id === owner.lane.id);
      if (!lane) return;
      const key = clearedQuotaHoldKey(lane, now);
      if (key) keys.remember(lane, key);
    });
  }

  prune(assigned: ReadonlySet<string>): void {
    for (const id of this.#live.keys()) if (!assigned.has(id)) this.#live.delete(id);
  }

  async reconcile(
    lanes: HistoryReader,
    lane: Lane,
    live: Record<string, unknown> | null,
    history: readonly LaneReport[],
    unsettled: () => readonly string[],
    observedAt: number,
    recheck: () => Promise<Record<string, unknown> | null>,
    supervise: (sample: Record<string, unknown> | null) => StateCheck,
  ): Promise<StateCheck> {
    if (live?.usageLimitPending === true || !live) return supervise(live);
    let events: ReturnType<LaneHost["events"]> | undefined;
    const read: HistoryReader = {
      events: async (sessionId, limit) => (events ??= lanes.events(sessionId, limit)),
    };
    const pending = this.#live.get(lane.id);
    const candidates = new Map(history.map((report) => [report.key, report]));
    for (const [id, completion] of [...(pending ?? [])]) {
      const report = await completion(read);
      const history = candidates.get(id);
      if (!report) continue;
      if (!history) candidates.set(id, report);
      else if (history.reply === null && report.reply !== null)
        candidates.set(id, { ...history, reply: report.reply, meta: report.meta });
    }
    const knownTurns = new Set([...candidates.values()].flatMap(({ turnKeys }) => turnKeys ?? []));
    const unverifiedTimes = new Set<string>();
    for (const id of unsettled()) {
      if (knownTurns.has(id)) continue;
      const completion = this.#live.get(lane.id)?.get(id);
      const report = await (completion
        ? completion(read)
        : turnReport(read, lane, id, "failed", null, undefined, undefined, observedAt));
      if (report) {
        candidates.set(id, report);
        if (!completion) unverifiedTimes.add(id);
      }
    }
    if (!candidates.size) return withQuotaAuthority(live, supervise(live));
    // The terminal observer may have recorded a quota while the scan was reading history.
    const latest = await recheck();
    if (!latest || latest.usageLimitPending === true) return supervise(latest);
    const liveLimit = workerLimit(latest);
    if (!liveLimit && latest.status !== "idle") return supervise(latest);
    const recovery = [...lane.reportedTurns]
      .reverse()
      .find((id) => /^limit:unknown:\d+:cleared$/.test(id));
    const recoveredAt = recovery === undefined ? undefined : Number(recovery.split(":")[2]);
    const ordered = [...candidates.values()].sort((a, b) => a.occurredAt - b.occurredAt);
    // After a confirmed recovery, only a native terminal after the boundary can stand
    // in for a live quota sample. A recovered turn key alone proves no terminal time.
    const verified = (report: LaneReport) =>
      report.key !== null && !unverifiedTimes.has(report.key);
    const primary =
      recoveredAt === undefined
        ? ordered[0]
        : ordered.find((report) => verified(report) && report.occurredAt > recoveredAt);
    const limit = liveLimit ?? (primary ? unknownLimit : undefined);
    const result = supervise(limit ? { ...latest, usageLimit: limit } : latest);
    const notice = primary
      ? result.reports.find((part) => part.meta?.kind === "usage-limit")
      : undefined;
    const reports = result.reports.filter((part) => part !== notice);
    for (const report of ordered) {
      if (recoveredAt !== undefined && !liveLimit && !verified(report)) continue;
      const summary = report === primary ? notice : undefined;
      const meta = summary?.meta;
      reports.push({
        ...report,
        quotaEnd: true,
        reviewLimit: true,
        quotaKey: summary?.key ?? undefined,
        text:
          summary && limit
            ? workerReport(lane, limitReport(limit), report.reply ?? undefined, false)
            : null,
        meta: meta && {
          ...meta,
          ...(report.meta?.reply !== undefined && { reply: report.meta.reply }),
          ...(report.meta?.replyTruncated === true && { replyTruncated: true }),
          ...(report.meta?.durationMs !== undefined && { durationMs: report.meta.durationMs }),
        },
      });
    }
    return withQuotaAuthority(latest, { ...result, reports });
  }

  settled(reports: readonly LaneReport[]): void {
    for (const { laneId, quotaEnd, turnKeys } of reports) {
      if (!quotaEnd) continue;
      const pending = this.#live.get(laneId);
      if (!pending) continue;
      for (const id of turnKeys ?? []) pending.delete(id);
      if (!pending.size) this.#live.delete(laneId);
    }
  }
}

function quotaHoldKey(now: number, previous?: string): string {
  const since = /^limit:unknown:(\d+)/.exec(previous ?? "")?.[1];
  return `limit:unknown:${since === undefined ? now : Math.max(now, Number(since) + 1)}`;
}

function clearedQuotaHoldKey(lane: Lane, now: number): string | undefined {
  const key = latestWorkerQuotaHoldKey(lane.reportedTurns);
  if (key) return key.endsWith(":cleared") ? undefined : `${quotaHoldKey(now, key)}:cleared`;
  if (lane.reportedTurns.some((id) => /^limit:\d+$/.test(id)))
    return `${quotaHoldKey(now)}:cleared`;
}

export function observeWorkerQuota(
  lane: Lane,
  live: Record<string, unknown> | null,
  now: number,
  before: WorkerWatch | undefined,
  watch: WorkerWatch,
  add: (key: string, event: string | null, details?: WorkerReportDetails) => void,
): void {
  const previous = before?.limit;
  // Compatibility: Reuse older quota hold and reset keys.
  const holdKey = latestWorkerQuotaHoldKey(lane.reportedTurns);
  const active = holdKey && !holdKey.endsWith(":cleared") ? holdKey : undefined;
  const limit = workerLimit(live);
  // A running turn can omit or echo the last quota sample, including during continuation.
  if (
    !live ||
    live.usageLimitPending === true ||
    (watch.offline && !limit) ||
    (workerStatus(live) !== "idle" && (!limit || limit.manual === "stale"))
  ) {
    watch.limit = previous;
  } else if (limit) {
    const key = active ?? quotaHoldKey(now, holdKey);
    watch.limit = { value: limit, key };
    if (active) return;
    // Keep the previously reported reset quiet when adopting it as the current hold.
    if (!holdKey && lane.reportedTurns.includes(`limit:${limit.resetsAt}`)) add(key, null);
    else
      add(key, limitReport(limit), {
        kind: "usage-limit",
        ...(limit.kind && { meta: { limitKind: limit.kind } }),
        ...(limit.resetsAt !== null && { resetAt: new Date(limit.resetsAt).toISOString() }),
        ...(limit.continueAt !== null && {
          autoContinueAt: new Date(limit.continueAt).toISOString(),
        }),
        ...(limit.continueAt === null &&
          limit.manual && {
            requiresUser: true,
            reasonCode: limit.manual,
          }),
      });
  } else {
    const key = clearedQuotaHoldKey(lane, now);
    if (key) add(key, null);
  }
}

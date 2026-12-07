import { turnReport, workerReport, type LaneReport } from "../orchestration-report-content";
import { workerQuotaTurnKey } from "../orchestration-report-keys";
import type { Lane, Lead, LeadRegistry } from "../orchestration-registry";
import { limitReport, workerLimit, type WorkerWatch } from "../orchestration-worker-state";
import type { LaneHost } from "../orchestration-service";
import type { WorkerReportDetails } from "../worker-report-parts";

const MAX_RESIDENT_TERMINALS = 64;

// Providers without an account read can still identify a terminal quota rejection.
const unknownLimit = { kind: null, resetsAt: null, continueAt: null, manual: null };

type StateCheck = { watch: WorkerWatch; reports: LaneReport[] };

/** Hold the live reply until supervision can pair it with the account quota notice. */
export class WorkerQuotaReports {
  #live = new Map<string, Map<string, Promise<LaneReport | null>>>();

  observe(
    lanes: Pick<LaneHost, "events">,
    registry: LeadRegistry,
    owner: { lead: Lead; lane: Lane },
    turnId: string,
    durationMs: number | null,
    historyTurnId: string | undefined,
    replyText: string | null | undefined,
    endedAt: number,
  ): void {
    const { lead, lane } = owner;
    const stored = registry.updateReports(lead.sessionId, (current, keys) => {
      if (!current.lanes.some(({ id }) => id === lane.id) || keys.has(lane, turnId)) return false;
      return keys.rememberDurable(lane, workerQuotaTurnKey(turnId));
    });
    if (!stored) return;
    const ends = this.#live.get(lane.id) ?? new Map();
    if (ends.size >= MAX_RESIDENT_TERMINALS) return;
    this.#live.set(lane.id, ends);
    // The bounded native reply is already available for the live completion. Supplement
    // scans can recover a reply from history when the terminal arrived without one.
    ends.set(
      turnId,
      turnReport(
        lanes,
        lane,
        turnId,
        "failed",
        durationMs,
        historyTurnId,
        replyText ?? null,
        endedAt,
      ),
    );
  }

  prune(assigned: ReadonlySet<string>): void {
    for (const id of this.#live.keys()) if (!assigned.has(id)) this.#live.delete(id);
  }

  async reconcile(
    lane: Lane,
    live: Record<string, unknown> | null,
    history: readonly LaneReport[],
    unsettled: () => readonly string[],
    observedAt: number,
    recheck: () => Promise<Record<string, unknown> | null>,
    supervise: (sample: Record<string, unknown> | null) => StateCheck,
  ): Promise<StateCheck> {
    if (live?.usageLimitPending === true || !live) return supervise(live);
    const pending = this.#live.get(lane.id);
    const candidates = new Map(history.map((report) => [report.key, report]));
    for (const [id, completion] of [...(pending ?? [])]) {
      const report = await completion;
      const history = candidates.get(id);
      if (!report) continue;
      if (!history) candidates.set(id, report);
      else if (history.reply === null && report.reply !== null)
        candidates.set(id, { ...history, reply: report.reply, meta: report.meta });
    }
    const knownTurns = new Set([...candidates.values()].flatMap(({ turnKeys }) => turnKeys ?? []));
    for (const id of unsettled()) {
      if (knownTurns.has(id)) continue;
      candidates.set(id, {
        laneId: lane.id,
        key: id,
        turnKeys: [id],
        occurredAt: observedAt,
        reply: null,
        text: null,
      });
    }
    if (!candidates.size) return supervise(live);
    // The terminal observer may have recorded a quota while the scan was reading history.
    const latest = await recheck();
    if (!latest || latest.usageLimitPending === true) return supervise(latest);
    const liveLimit = workerLimit(latest);
    if (!liveLimit && latest.status !== "idle") return supervise(latest);
    const limit = liveLimit ?? unknownLimit;
    const result = supervise({ ...latest, usageLimit: limit });
    const notice = result.reports.find((part) => part.meta?.kind === "usage-limit");
    const reports = result.reports.filter((part) => part !== notice);
    const ordered = [...candidates.values()].sort((a, b) => a.occurredAt - b.occurredAt);
    for (const [index, report] of ordered.entries()) {
      const summary = index === 0 ? notice : undefined;
      const meta = summary?.meta;
      reports.push({
        ...report,
        quotaEnd: true,
        reviewLimit: true,
        quotaKey: summary?.key ?? undefined,
        text: summary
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
    return { ...result, reports };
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

function recordedUnknownLimit(lane: Lane): string | undefined {
  const key = [...lane.reportedTurns].reverse().find((item) => item.startsWith("limit:"));
  return key && /^limit:(?:unknown:\d+|turn:.+)$/.test(key) && !key.endsWith(":cleared")
    ? key
    : undefined;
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
  const priorUnknown = previous ? undefined : recordedUnknownLimit(lane);
  const previousKey = previous?.key ?? priorUnknown;
  const limit = workerLimit(live);
  if (limit && live?.usageLimitPending !== true) {
    const key =
      limit.resetsAt !== null ? `limit:${limit.resetsAt}` : (previousKey ?? `limit:unknown:${now}`);
    watch.limit = { value: limit, key };
    // A provider can learn the reset time after first publishing the limit. Save the new key
    // without waking the lead again.
    const same =
      previousKey !== undefined &&
      lane.reportedTurns.includes(previousKey) &&
      (previousKey === key ||
        ((previous?.value.resetsAt === null || priorUnknown) && limit.resetsAt !== null));
    if (same) add(key, null);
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
  } else if (watch.offline || live?.usageLimitPending === true) {
    watch.limit = previous;
  } else {
    if (previousKey && /^(limit:unknown:|limit:turn:)/.test(previousKey))
      add(`${previousKey}:cleared`, null);
  }
}

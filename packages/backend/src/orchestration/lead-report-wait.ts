import type { LeadReportCanSend, LeadReportOptions, ReportDelivery } from "../report-delivery";
import { reportDeliverySources, reportPartsSources } from "./report-sources";
import type { Lead, LeadRegistry } from "../orchestration-registry";
import type { DatabaseSync } from "node:sqlite";

export function settleLeadReportDelivery(
  registry: LeadRegistry,
  owner: Lead,
  report: ReportDelivery,
  countTurn: (lead: Lead) => boolean,
  verify?: (database: DatabaseSync) => void,
): "changed" | "delivered" | undefined {
  return registry.updateMatchingReport(
    owner,
    report,
    (current, index, database) => {
      verify?.(database);
      current.reportDeliveries!.splice(index, 1);
      const counted = countTurn(current);
      return counted || report.failure?.code === "session-open-elsewhere" ? "changed" : "delivered";
    },
    true,
  );
}

export type LeadReportWait = { count: number; since: number; openElsewhere?: true };

export type ReportDeliveryTiming = Pick<LeadReportWait, "count" | "since"> & {
  sourceLaneIds?: string[];
};
export type QueuedReportTiming = (
  sessionId: string,
  pending: ReadonlySet<string>,
) => readonly ReportDeliveryTiming[];
export type SendLeadReport = (
  leadSessionId: string,
  deviceId: string,
  text: string,
  canSend?: LeadReportCanSend,
  reportId?: string,
  timing?: ReportDeliveryTiming,
  options?: LeadReportOptions,
) => boolean | Promise<boolean>;

export const reportDeliveryTiming = (report: ReportDelivery): ReportDeliveryTiming | undefined => {
  const start = report.notBefore ?? report.batchDeadline ?? report.occurredAt;
  if (typeof start !== "number" || !Number.isFinite(start)) return;
  return {
    since: start,
    count: report.parts?.length || 1,
    sourceLaneIds: reportDeliverySources(report),
  };
};

export function leadReportDeliveryArgs(
  sessionId: string,
  deviceId: string,
  report: ReportDelivery,
  canSend: LeadReportCanSend,
  options?: LeadReportOptions,
  leadCreatedAt?: string,
): Parameters<SendLeadReport> {
  const timing = reportDeliveryTiming(report);
  const guard = Object.assign(canSend, {
    leadCreatedAt,
    queueRouting: {
      kind: report.kind,
      quitLaneId: report.quitLaneId,
      sourceLaneIds: report.sourceLaneIds,
      occurredAt: report.occurredAt,
      batchDeadline: report.batchDeadline,
    },
  });
  const args = [sessionId, deviceId, report.text, guard, report.reportId] as const;
  return options ? [...args, timing, options] : timing ? [...args, timing] : [...args];
}

export function reportDeliveryBoundary(registry: LeadRegistry, lead: Lead, report: ReportDelivery) {
  let verify: ((database: DatabaseSync) => void) | undefined;
  return {
    canCommit: (database: DatabaseSync) => registry.ownsReportVersion(lead, report, database, true),
    onSettlement: (guard: NonNullable<typeof verify>) => {
      verify = guard;
    },
    settle: (countTurn: (current: Lead) => boolean) =>
      settleLeadReportDelivery(registry, lead, report, countTurn, verify),
  };
}

export type LeadReportWaitTiming = ReportDeliveryTiming & { openElsewhere?: true };

export function summarizeLeadReportWait(
  timings: readonly LeadReportWaitTiming[],
  visibleSources?: ReadonlySet<string>,
): LeadReportWait | undefined {
  const wait = { count: 0, since: Infinity };
  const occupied = { ...wait, openElsewhere: true } satisfies LeadReportWait;
  for (const { sourceLaneIds, count, since, openElsewhere } of timings) {
    if (
      visibleSources &&
      (!sourceLaneIds?.length || !sourceLaneIds.every((id) => visibleSources.has(id)))
    )
      continue;
    const target = openElsewhere ? occupied : wait;
    target.count += count;
    target.since = Math.min(target.since, since);
  }
  if (occupied.count) return occupied;
  return wait.count ? wait : undefined;
}

export function leadReportWait(
  lead: Lead,
  availability: Parameters<typeof leadReportWaitTimings>[1],
  visibleLaneIds?: ReadonlySet<string>,
): LeadReportWait | undefined {
  return summarizeLeadReportWait(leadReportWaitTimings(lead, availability), visibleLaneIds);
}

export function leadReportWaitTimings(
  lead: Lead,
  availability: {
    unavailableSince: number | undefined;
    manualQuota(): boolean;
    terminalWait(): readonly ReportDeliveryTiming[];
  },
): LeadReportWaitTiming[] {
  if (lead.paused && lead.reason !== "usage-limit") return [];
  const manualQuota = lead.reason === "usage-limit" && availability.manualQuota();
  if (lead.reason === "usage-limit" && !manualQuota) return [];
  const { unavailableSince } = availability;
  const showOccupation = unavailableSince === undefined && !manualQuota;
  const timings: LeadReportWaitTiming[] = [];
  const add = (
    timing: ReportDeliveryTiming | undefined,
    blockedSince?: number,
    occupied?: boolean,
  ) => {
    if (timing)
      timings.push({
        ...timing,
        since: Math.max(timing.since, blockedSince ?? -Infinity),
        ...(occupied && { openElsewhere: true }),
      });
  };
  for (const report of lead.reportDeliveries ?? []) {
    if (report.failure?.code === "legacy-outcome-unknown") continue;
    const occupied = report.failure?.code === "session-open-elsewhere";
    const blocked =
      manualQuota ||
      occupied ||
      report.failure?.code === "session-unavailable" ||
      (report.failure?.code === "usage-limit" && report.failure.resumeWhen === "user");
    if (blocked || unavailableSince !== undefined) {
      add(
        reportDeliveryTiming(report),
        blocked ? undefined : unavailableSince,
        occupied && showOccupation,
      );
    }
  }
  if (manualQuota)
    for (const parts of lead.pendingReportParts ?? []) {
      if (!parts?.length) continue;
      const sourceLaneIds = reportPartsSources(parts);
      for (const { occurredAt } of parts)
        if (typeof occurredAt === "number" && Number.isFinite(occurredAt))
          add({ count: 1, since: occurredAt, sourceLaneIds });
    }
  if (unavailableSince !== undefined || manualQuota)
    for (const timing of availability.terminalWait())
      add(timing, manualQuota ? undefined : unavailableSince);
  return timings;
}

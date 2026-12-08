import type { LeadReportCanSend, LeadReportOptions, ReportDelivery } from "../report-delivery";
import type { Lead } from "../orchestration-registry";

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
  return { since: start, count: report.parts?.length || 1, sourceLaneIds: report.sourceLaneIds };
};

export function leadReportDeliveryArgs(
  sessionId: string,
  deviceId: string,
  report: ReportDelivery,
  canSend: () => boolean,
  options?: LeadReportOptions,
): Parameters<SendLeadReport> {
  const timing = reportDeliveryTiming(report);
  const guard = Object.assign(canSend, {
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

export function leadReportWait(
  lead: Lead,
  availability: {
    unavailableSince: number | undefined;
    manualQuota(): boolean;
    terminalWait(): readonly ReportDeliveryTiming[];
  },
  visibleLaneIds?: ReadonlySet<string>,
): LeadReportWait | undefined {
  if (lead.paused && lead.reason !== "usage-limit") return;
  const visible = (ids?: readonly string[]) =>
    !visibleLaneIds || (ids?.length && ids.every((id) => visibleLaneIds.has(id)));
  const reports =
    lead.reportDeliveries?.filter(
      (entry) => entry.failure?.code !== "legacy-outcome-unknown" && visible(entry.sourceLaneIds),
    ) ?? [];
  const manualQuota = lead.reason === "usage-limit" && availability.manualQuota();
  if (lead.reason === "usage-limit" && !manualQuota) return;
  const { unavailableSince } = availability;
  const wait = { count: 0, since: Infinity };
  const occupiedWait = { ...wait, openElsewhere: true } satisfies LeadReportWait;
  const showOccupation = unavailableSince === undefined && !manualQuota;
  const add = (timing: ReportDeliveryTiming | undefined, blockedSince?: number, bucket = wait) => {
    if (!timing || !visible(timing.sourceLaneIds)) return;
    bucket.since = Math.min(bucket.since, Math.max(timing.since, blockedSince ?? -Infinity));
    bucket.count += timing.count;
  };
  for (const report of reports) {
    const occupied = report.failure?.code === "session-open-elsewhere";
    const blocked =
      manualQuota ||
      occupied ||
      report.failure?.code === "session-unavailable" ||
      (report.failure?.code === "usage-limit" && report.failure.resumeWhen === "user");
    if (blocked || unavailableSince !== undefined)
      add(
        reportDeliveryTiming(report),
        blocked ? undefined : unavailableSince,
        occupied && showOccupation ? occupiedWait : wait,
      );
  }
  if (manualQuota)
    for (const parts of lead.pendingReportParts ?? [])
      for (const part of parts ?? [])
        if (typeof part.occurredAt === "number" && Number.isFinite(part.occurredAt))
          add({ count: 1, since: part.occurredAt, sourceLaneIds: part.sourceLaneIds });
  if (unavailableSince !== undefined || manualQuota)
    for (const timing of availability.terminalWait())
      add(timing, manualQuota ? undefined : unavailableSince);
  if (occupiedWait.count) return occupiedWait;
  return wait.count ? wait : undefined;
}

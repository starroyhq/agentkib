import type { LeadReportOptions, ReportDelivery } from "../report-delivery";
import type { Lead } from "../orchestration-registry";

export type LeadReportWait = { count: number; since: number };

export type ReportDeliveryTiming = LeadReportWait & { sourceLaneIds?: string[] };
export type ManagedQueuedReport = { since: number; reportIds?: readonly string[] };
export type ManagedLeadNeedsUser = { stoppedReports?: readonly ManagedQueuedReport[] };
export type QueuedReportTiming = (
  sessionId: string,
  pending: ReadonlySet<string>,
) => readonly ReportDeliveryTiming[];
export type SendLeadReport = (
  leadSessionId: string,
  deviceId: string,
  text: string,
  canSend?: () => boolean,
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
  const args = [sessionId, deviceId, report.text, canSend, report.reportId] as const;
  return options ? [...args, timing, options] : timing ? [...args, timing] : [...args];
}

export function leadReportWait(
  lead: Lead,
  availability: {
    unavailableSince: number | undefined;
    manualQuota(): boolean;
    terminalWait(): readonly ReportDeliveryTiming[];
    managedWait?: { since: number; reports: readonly ManagedQueuedReport[] };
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
  let count = 0;
  let since = Infinity;
  const add = (timing: ReportDeliveryTiming | undefined, blockedSince?: number) => {
    if (!timing || !visible(timing.sourceLaneIds)) return;
    since = Math.min(since, Math.max(timing.since, blockedSince ?? -Infinity));
    count += timing.count;
  };
  for (const report of reports) {
    const blocked =
      manualQuota ||
      report.failure?.code === "session-unavailable" ||
      (report.failure?.code === "usage-limit" && report.failure.resumeWhen === "user");
    if (blocked || unavailableSince !== undefined)
      add(reportDeliveryTiming(report), blocked ? undefined : unavailableSince);
  }
  if (manualQuota)
    for (const parts of lead.pendingReportParts ?? [])
      for (const part of parts ?? [])
        if (typeof part.occurredAt === "number" && Number.isFinite(part.occurredAt))
          add({ count: 1, since: part.occurredAt, sourceLaneIds: part.sourceLaneIds });
  if (unavailableSince !== undefined || manualQuota)
    for (const timing of availability.terminalWait())
      add(timing, manualQuota ? undefined : unavailableSince);
  const managed = availability.managedWait;
  if (managed)
    for (const timing of pendingManagedReportTiming(lead, managed.reports))
      add(timing, managed.since);
  return count ? { count, since } : undefined;
}

function pendingManagedReportTiming(
  lead: Lead,
  queued: readonly ManagedQueuedReport[],
): ReportDeliveryTiming[] {
  const byId = new Map<string, ReportDeliveryTiming[]>();
  for (const { kind, requestId, at, laneId } of lead.records) {
    const since = Date.parse(at);
    if (kind !== "report" || !requestId || !Number.isFinite(since)) continue;
    const timings = byId.get(requestId) ?? [];
    timings.push({ count: 1, since, ...(laneId && { sourceLaneIds: [laneId] }) });
    byId.set(requestId, timings);
  }
  const seen = new Set(lead.reportDeliveries?.map(({ reportId }) => reportId));
  return queued.flatMap(({ since, reportIds }) =>
    !reportIds?.length
      ? [{ count: 1, since }]
      : reportIds.flatMap((id) => {
          if (seen.has(id)) return [];
          seen.add(id);
          const timings = byId.get(id);
          // Older reports without assignment evidence are counted locally only.
          return (
            timings?.map((timing) => ({ ...timing, since: Math.max(since, timing.since) })) ?? [
              { count: 1, since },
            ]
          );
        }),
  );
}

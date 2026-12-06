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
    managedWait?: {
      since: number;
      reports: readonly ManagedQueuedReport[];
      timings(ids: ReadonlySet<string>): ReadonlyMap<string, readonly ReportDeliveryTiming[]>;
    };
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
    if (!timing || !visible(timing.sourceLaneIds)) return false;
    since = Math.min(since, Math.max(timing.since, blockedSince ?? -Infinity));
    count += timing.count;
    return true;
  };
  const counted = new Set<string>();
  for (const report of reports) {
    const blocked =
      manualQuota ||
      report.failure?.code === "session-unavailable" ||
      (report.failure?.code === "usage-limit" && report.failure.resumeWhen === "user");
    if (
      (blocked || unavailableSince !== undefined) &&
      add(reportDeliveryTiming(report), blocked ? undefined : unavailableSince)
    )
      counted.add(report.reportId);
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
  if (managed) {
    const ids = new Set(managed.reports.flatMap(({ reportIds }) => reportIds ?? []));
    const timings = managed.timings(ids);
    for (const { since: queuedAt, reportIds } of managed.reports) {
      if (!reportIds?.length) add({ count: 1, since: queuedAt }, managed.since);
      for (const id of reportIds ?? []) {
        if (counted.has(id)) continue;
        counted.add(id);
        const entries = timings.get(id);
        // Compatibility: Reports without recorded delivery timing count locally only.
        const evidence: readonly ReportDeliveryTiming[] = entries?.length
          ? entries
          : [{ count: 1, since: queuedAt }];
        if (evidence.every((timing) => visible(timing.sourceLaneIds)))
          for (const timing of evidence) add(timing, Math.max(queuedAt, managed.since));
      }
    }
  }
  return count ? { count, since } : undefined;
}

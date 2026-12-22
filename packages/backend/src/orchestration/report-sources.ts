import type { Lead } from "../orchestration-registry";
import type { ReportDelivery, ReportPart } from "../report-delivery";
import { isDeepStrictEqual } from "node:util";

/** The report ID alone cannot authorize writes to a replacement body or routing. */
export function leadReportVersionIndex(
  owner: Pick<Lead, "createdAt" | "deviceId">,
  current: Lead | null,
  original: ReportDelivery,
): number {
  if (current?.createdAt !== owner.createdAt || current.deviceId !== owner.deviceId) return -1;
  const deliveries = current.reportDeliveries ?? [];
  const index = deliveries.findIndex(({ reportId }) => reportId === original.reportId);
  const report = deliveries[index];
  if (
    !report ||
    deliveries.findIndex(
      ({ reportId }, position) => position > index && reportId === original.reportId,
    ) >= 0
  )
    return -1;
  return report.text === original.text &&
    report.kind === original.kind &&
    report.quitLaneId === original.quitLaneId &&
    isDeepStrictEqual(report.sourceLaneIds, original.sourceLaneIds) &&
    isDeepStrictEqual(report.verifyTarget, original.verifyTarget) &&
    isDeepStrictEqual(report.parts, original.parts)
    ? index
    : -1;
}

export function reportPartsSources(parts: readonly ReportPart[]): string[] | undefined {
  if (parts.some(({ sourceLaneIds }) => !sourceLaneIds?.length)) return;
  return parts.flatMap(({ sourceLaneIds }) => sourceLaneIds ?? []);
}

export function reportDeliverySources({
  quitLaneId,
  sourceLaneIds,
  parts,
}: ReportDelivery): string[] | undefined {
  const sources = [...(sourceLaneIds ?? []), ...(quitLaneId ? [quitLaneId] : [])];
  if (!parts?.length) return sources.length ? sources : undefined;
  const attributed = reportPartsSources(parts);
  return attributed && [...new Set([...sources, ...attributed])];
}

/** Batches with incomplete attribution cannot contribute to a scoped total. */
export function pendingReportSources(lead: Lead): string[][] {
  const batches = lead.pendingReports.map((_, index) => {
    const parts = lead.pendingReportParts?.[index];
    return parts?.length ? reportPartsSources(parts) : undefined;
  });
  return [
    ...batches,
    ...(lead.reportDeliveries ?? []).map(reportDeliverySources),
    ...(lead.providerParkedReports ?? []).map(reportDeliverySources),
  ].filter((sources): sources is string[] => sources !== undefined);
}

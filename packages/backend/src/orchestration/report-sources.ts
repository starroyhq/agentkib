import type { Lead } from "../orchestration-registry";
import type { ReportDelivery, ReportPart } from "../report-delivery";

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

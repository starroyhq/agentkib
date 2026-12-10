import {
  summarizeLeadReportWait,
  type LeadReportWaitTiming,
} from "../orchestration/lead-report-wait";

export type CatalogLeadSummary = {
  workers: string[];
  reportSources: string[][];
  waitTimings: LeadReportWaitTiming[];
};

export type CatalogLeadSummaries = [sessionId: string, CatalogLeadSummary][];

// Retain attribution with the shared read in memory. Only the private catalog proof can
// carry it across the backend socket, alongside the registry and attribution revisions.
export const CATALOG_LEAD_SUMMARIES = Symbol("catalogLeadSummaries");

export function catalogSummaryIdentity(row: Record<string, unknown>): string | undefined {
  if (
    typeof row.id === "string" &&
    typeof row.workspace_id === "string" &&
    typeof row.agent === "string" &&
    row.origin !== "auxiliary"
  )
    return JSON.stringify([row.id, row.workspace_id, row.agent]);
}

export function projectCatalogLeadSummary(
  summary: CatalogLeadSummary,
  visibleIds: ReadonlySet<string>,
) {
  const reportWait = summarizeLeadReportWait(summary.waitTimings, visibleIds);
  return {
    workers: summary.workers.filter((id) => visibleIds.has(id)).length,
    reports: summary.reportSources.filter(
      (sources) => sources.length > 0 && sources.every((id) => visibleIds.has(id)),
    ).length,
    ...(reportWait && { reportWait }),
  };
}

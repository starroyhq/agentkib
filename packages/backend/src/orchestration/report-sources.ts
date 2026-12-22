import type { Lead } from "../orchestration-registry";
import type { ReportDelivery, ReportPart } from "../report-delivery";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { leadReportIdentityKeys } from "./report-request-id";

export function reportAttemptScopeMatches(
  evidence: Record<string, unknown> | undefined,
  result: Record<string, unknown> | undefined,
  expected: { runtimeBootId?: unknown; workspaceId?: unknown; createdAt?: string },
): boolean {
  const boot = Object.hasOwn(expected, "runtimeBootId")
    ? expected.runtimeBootId
    : evidence?.runtimeBootId;
  return [evidence, result].every(
    (record) =>
      (record?.runtimeBootId === undefined ||
        (typeof boot === "string" && !!boot && record.runtimeBootId === boot)) &&
      (record?.workspaceId === undefined ||
        (typeof expected.workspaceId === "string" &&
          record.workspaceId === expected.workspaceId)) &&
      (record?.projectAgentLeadCreatedAt === undefined ||
        record.projectAgentLeadCreatedAt === expected.createdAt),
  );
}

/** The report ID alone cannot authorize writes to a replacement body or routing. */
function leadReportVersionIndex(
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
    isDeepStrictEqual(report.parts, original.parts) &&
    report.occurredAt === original.occurredAt &&
    report.batchDeadline === original.batchDeadline &&
    report.notBefore === original.notBefore
    ? index
    : -1;
}

export function uniqueReportVersionIndex(
  database: DatabaseSync,
  owner: Pick<Lead, "createdAt" | "deviceId" | "sessionId">,
  current: Lead | null,
  original: ReportDelivery,
): number {
  const index = leadReportVersionIndex(owner, current, original);
  if (!current || index < 0) return -1;
  const members = original.verifyTarget?.reportIds;
  if (
    members !== undefined &&
    (!Array.isArray(members) ||
      members[0] !== original.reportId ||
      members.some((id) => typeof id !== "string" || !id) ||
      new Set(members).size !== members.length)
  )
    return -1;
  const keys = leadReportIdentityKeys(current, original);
  const overlaps = (lead: Lead, report: ReportDelivery) =>
    [...leadReportIdentityKeys(lead, report)].some((id) => keys.has(id));
  if (
    current.reportDeliveries!.some(
      (report, offset) => offset !== index && overlaps(current, report),
    ) ||
    current.providerParkedReports?.some((report) => overlaps(current, report))
  )
    return -1;
  for (const row of database
    .prepare("SELECT record FROM orchestration_leads WHERE session_id<>?")
    .iterate(owner.sessionId)) {
    if (typeof row.record !== "string") return -1;
    const other = JSON.parse(row.record) as Lead;
    if (
      [...(other.reportDeliveries ?? []), ...(other.providerParkedReports ?? [])].some((report) =>
        overlaps(other, report),
      )
    )
      return -1;
  }
  return index;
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

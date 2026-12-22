import type { Lead } from "../orchestration-registry";
import type { ReportDelivery, ReportPart } from "../report-delivery";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { leadReportIdentityKeys } from "./report-request-id";
import {
  claudeCommandFingerprintInput,
  controlReceiptFingerprint,
  stableJson,
} from "../sessions/control-fingerprint";
import { controlRequest, serialQueueKey } from "../sessions/serial-queue-requests";

export function reportAttemptScopeMatches(
  evidence: Record<string, unknown> | undefined,
  result: Record<string, unknown> | undefined,
  expected: {
    runtimeBootId?: unknown;
    workspaceId?: unknown;
    createdAt?: string;
    expectedRevision?: unknown;
  },
): boolean {
  const boot = Object.hasOwn(expected, "runtimeBootId")
    ? expected.runtimeBootId
    : evidence?.runtimeBootId;
  const revision = Object.hasOwn(expected, "expectedRevision")
    ? expected.expectedRevision
    : evidence?.expectedRevision;
  return [evidence, result].every(
    (record) =>
      (record?.runtimeBootId === undefined ||
        (typeof boot === "string" && !!boot && record.runtimeBootId === boot)) &&
      (record?.workspaceId === undefined ||
        (typeof expected.workspaceId === "string" &&
          record.workspaceId === expected.workspaceId)) &&
      (record?.projectAgentLeadCreatedAt === undefined ||
        record.projectAgentLeadCreatedAt === expected.createdAt) &&
      (record?.expectedRevision === undefined ||
        (typeof revision === "number" &&
          Number.isSafeInteger(revision) &&
          revision >= 0 &&
          record.expectedRevision === revision)),
  );
}

/** AGY reports use the managed control encoder for a send and the serial command encoder for edits and local admission. */
export function agyReportControlFingerprint(
  request: Record<string, unknown>,
  workspaceId: unknown,
): string {
  if (request.operation === "send") return controlReceiptFingerprint(stableJson(request));
  if (typeof workspaceId !== "string" || !workspaceId)
    throw new Error("report-receipt-unavailable");
  const parsed = controlRequest.parse(request);
  const key = serialQueueKey(parsed.sessionId, {
    agent: "antigravity",
    workspaceId,
    nativeId: parsed.sessionId,
  });
  return controlReceiptFingerprint(
    claudeCommandFingerprintInput({ ...parsed, serialQueueTarget: key }),
  );
}

export function matchesHistoricalAgyReportSend(
  evidence: Record<string, unknown>,
  scope: { requestId: string; sessionId: string; deviceId: string; fingerprint: string },
  text: string,
): boolean {
  // Compatibility: Older report claims lack the original revision.
  if (evidence.operation !== "send" || evidence.expectedRevision === undefined) return true;
  const { requestId, sessionId, deviceId, fingerprint } = scope;
  return (
    fingerprint ===
    agyReportControlFingerprint(
      {
        operation: "send",
        requestId,
        sessionId,
        deviceId,
        text,
        experimentalEnabled: true,
        expectedRevision: evidence.expectedRevision,
        runtimeBootId: evidence.runtimeBootId,
      },
      undefined,
    )
  );
}

export function matchesHistoricalAgyQueueReport(
  evidence: Record<string, unknown>,
  result: Record<string, unknown> | undefined,
  scope: { requestId: string; sessionId: string; deviceId: string; fingerprint: string },
  text: string,
  completeBody: boolean,
  queueItemId?: string,
) {
  if (evidence.operation === "send") return matchesHistoricalAgyReportSend(evidence, scope, text);
  // Older queue evidence never persisted the revision; the request projection still
  // needs to match independently. A nested verification with the full body follows a merge.
  if (evidence.expectedRevision === undefined || !completeBody) return true;
  const { fingerprint, ...identity } = scope;
  const submission = result?.queuedSubmission;
  const item =
    queueItemId ??
    (submission && typeof submission === "object" && "id" in submission
      ? submission.id
      : undefined);
  if (evidence.operation === "queue-update" && typeof item !== "string") return false;
  try {
    return (
      fingerprint ===
      agyReportControlFingerprint(
        {
          ...identity,
          operation: evidence.operation,
          experimentalEnabled: true,
          expectedRevision: evidence.expectedRevision,
          runtimeBootId: evidence.runtimeBootId,
          text,
          ...(evidence.operation === "queue-update" && { queuedSubmissionId: item }),
        },
        evidence.workspaceId,
      )
    );
  } catch {
    return false;
  }
}

export function hasHeldReportAttempt(
  database: DatabaseSync,
  target: { sessionId: string; requestId: string },
  batch: { id: string; mergedIds?: readonly string[] },
) {
  if (!database.prepare("SELECT 1 FROM sqlite_schema WHERE name='orchestration_leads'").get())
    return false;
  const ids = JSON.stringify([batch.id, ...(batch.mergedIds ?? [])]);
  return (
    database
      .prepare(`WITH retained AS (
    SELECT lead.session_id, report.value FROM orchestration_leads AS lead,
      json_each(lead.record,'$.reportDeliveries') AS report
    UNION ALL SELECT lead.session_id, report.value FROM orchestration_leads AS lead,
      json_each(lead.record,'$.providerParkedReports') AS report)
    SELECT 1 FROM retained WHERE json_extract(value,'$.failure.code')='legacy-outcome-unknown'
      AND (json_extract(value,'$.verifyTarget.sessionId')=? AND
           json_extract(value,'$.verifyTarget.requestId')=? OR
        (session_id=? OR json_extract(value,'$.verifyTarget.sessionId')=?) AND (
          json_extract(value,'$.reportId') IN (SELECT value FROM json_each(?)) OR EXISTS (
            SELECT 1 FROM json_each(retained.value,'$.verifyTarget.reportIds') AS member
            WHERE member.value IN (SELECT value FROM json_each(?))))) LIMIT 1`)
      .get(target.sessionId, target.requestId, target.sessionId, target.sessionId, ids, ids) !==
    undefined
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

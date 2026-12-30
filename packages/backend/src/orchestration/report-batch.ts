import { randomUUID } from "node:crypto";
import type { Lead } from "../orchestration-registry";
import type { ReportDelivery, ReportPart } from "../report-delivery";
import { workerTurnCompleted } from "../worker-turn-reply";

export type SealReport = (report: ReportDelivery) => void;

export function reportIsUrgent(part: ReportPart): boolean {
  return (
    part.urgent ??
    !(part.meta?.kind === "turn-ended" && workerTurnCompleted(part.meta.outcome ?? ""))
  );
}

export function sealReportBatch(report: ReportDelivery, seal?: SealReport): void {
  if (report.notBefore !== undefined) report.batchDeadline = report.notBefore;
  delete report.notBefore;
  seal?.(report);
}

export function canAppendReportPart(report: ReportDelivery, text: string): boolean {
  const current = report.parts?.map((part) => part.text).join("\n\n") ?? report.text;
  return fitsReportBatch(current, text);
}

export function appendReportPart(report: ReportDelivery, part: ReportPart) {
  const parts = [...(report.parts ?? [reportPart(report)]), part];
  parts.sort((left, right) => (left.occurredAt ?? 0) - (right.occurredAt ?? 0));
  setReportParts(report, parts, parts.map(({ text }) => text).join("\n\n"));
}

/**
 * Establish the order once, immediately before the first external delivery.
 * Only completed turn cards with complete timing facts are eligible. Unknown,
 * withheld, urgent, or already-attempted reports retain their existing order.
 */
export function orderReportForFirstAttempt(report: ReportDelivery): ReportDelivery | undefined {
  const parts = report.parts;
  if (
    !parts ||
    parts.length < 2 ||
    report.attempted ||
    report.kind ||
    report.quitLaneId ||
    report.verifyTarget ||
    report.failure ||
    report.notBefore !== undefined ||
    report.attempts !== undefined ||
    report.retryAt !== undefined ||
    parts.some(
      (part) =>
        part.urgent ||
        part.meta?.requiresUser ||
        part.meta?.kind !== "turn-ended" ||
        !workerTurnCompleted(part.meta.outcome ?? "") ||
        part.meta.meta?.terminalTimeSource !== "native" ||
        part.sourceLaneIds?.length !== 1 ||
        typeof part.occurredAt !== "number" ||
        !Number.isFinite(part.occurredAt),
    ) ||
    parts.map(({ text }) => text).join("\n\n") !== report.text
  )
    return;
  const sourceLaneIds = parts.map((part) => part.sourceLaneIds![0]!);
  if (new Set(sourceLaneIds).size !== sourceLaneIds.length) return;
  const ordered = parts
    .map((part, index) => ({ part, index }))
    .sort(
      (left, right) => left.part.occurredAt! - right.part.occurredAt! || left.index - right.index,
    )
    .map(({ part }) => part);
  if (ordered.every((part, index) => part === parts[index])) return;
  return {
    ...report,
    parts: ordered,
    text: ordered.map(({ text }) => text).join("\n\n"),
    occurredAt: ordered[0]!.occurredAt,
    sourceLaneIds: [...new Set(ordered.flatMap(({ sourceLaneIds }) => sourceLaneIds ?? []))],
  };
}

export function mayExtendHeldReport(report: ReportDelivery): boolean {
  return (
    !report.quitLaneId &&
    !report.attempted &&
    !report.verifyTarget &&
    report.kind !== "lead-briefing" &&
    report.failure?.code === "usage-limit"
  );
}

export function appendHeldReport(report: ReportDelivery, delivery: ReportDelivery): void {
  report.parts = [
    ...(report.parts ?? [reportPart(report)]),
    ...(delivery.parts ?? [reportPart(delivery)]),
  ];
  report.text += "\n\n" + delivery.text;
  report.sourceLaneIds = [
    ...new Set([...(report.sourceLaneIds ?? []), ...(delivery.sourceLaneIds ?? [])]),
  ];
}

// Immediate Worker reports can rejoin the unsent quota backlog. Keep source-less
// Lead notices separate so that Worker routing and provider checks cannot block them.
export function mergeableQuotaRefusal(report: ReportDelivery): boolean {
  const parts = report.parts;
  return (
    !report.attempted &&
    !report.quitLaneId &&
    Boolean(report.sourceLaneIds?.length) &&
    report.failure?.code === "usage-limit" &&
    parts?.length === 1 &&
    reportIsUrgent(parts[0]!)
  );
}

export const usageReportTime = ({ attempted, occurredAt }: ReportDelivery) =>
  attempted ? Number.MIN_SAFE_INTEGER : (occurredAt ?? Number.MIN_SAFE_INTEGER);

export const standaloneUsageReport = ({ kind, verifyTarget }: ReportDelivery) =>
  kind === "lead-briefing" || verifyTarget !== undefined;

function setReportParts(report: ReportDelivery, parts: ReportPart[], text: string): void {
  report.parts = parts;
  report.text = text;
  report.occurredAt = parts[0]?.occurredAt;
  report.sourceLaneIds = [...new Set(parts.flatMap(({ sourceLaneIds }) => sourceLaneIds ?? []))];
}

export function removeUnattemptedReportParts(
  lead: Lead,
  removedLaneIds: ReadonlySet<string>,
  settle: (report: ReportDelivery) => ReportDelivery[],
): void {
  if (!lead.reportDeliveries?.length) return;
  lead.reportDeliveries = lead.reportDeliveries.flatMap((report) => {
    // Attempts keep their original receipt payload.
    if (report.attempted || report.quitLaneId) return [report];
    const removedSource = report.sourceLaneIds?.some((id) => removedLaneIds.has(id));
    // Without separate parts, the body cannot be split by source.
    if (!report.parts?.length) return removedSource ? settle(report) : [report];
    const originalParts = report.parts;
    const parts = originalParts.flatMap((part) => {
      const remainingLanes = part.sourceLaneIds?.filter((id) => !removedLaneIds.has(id));
      if (remainingLanes?.length === part.sourceLaneIds?.length) return [part];
      // A completed exchange is the Lead's result, even after its participants leave.
      return part.meta?.meta?.reviewExchange ? [{ ...part, sourceLaneIds: remainingLanes }] : [];
    });
    if (
      !removedSource &&
      parts.length === originalParts.length &&
      parts.every((part, i) => part === originalParts[i])
    )
      return [report];
    if (!parts.length) return settle(report);
    setReportParts(
      report,
      parts,
      joinReports(
        parts.map(({ text }) => text),
        (index) => reportIsUrgent(parts[index]!),
      ),
    );
    return [report];
  });
}

export function withheldReportNotice(lead: Lead, report: ReportDelivery): ReportDelivery {
  const reminders = lead.lanes
    .filter((lane) => report.sourceLaneIds?.includes(lane.id))
    .map((lane) => `Ask ${lane.name} to report again if needed.`);
  return deliveryOf({
    text: [
      "[AgentKib report] 1 legacy report was withheld because it included content from a removed Worker.",
      ...reminders,
    ].join("\n\n"),
    occurredAt: report.occurredAt,
    urgent: true,
  });
}

const MAX_REPORT_BYTES = 16_000;

export function fitsReportBatch(first: string, second: string): boolean {
  return Buffer.byteLength(first) + Buffer.byteLength(second) + 2 <= MAX_REPORT_BYTES;
}

/** Keep a combined report within the message limit, even with several long Worker replies. */
export function joinReports(
  reports: string[],
  urgent: (index: number) => boolean = () => false,
): string {
  const full = reports.join("\n\n");
  if (Buffer.byteLength(full) <= MAX_REPORT_BYTES) return full;
  const note = "Some report details were omitted. Use worker_list and worker_read for more.";
  const lines: string[] = [];
  let bytes = Buffer.byteLength(note);
  for (const report of reports) {
    const header = report.split("\n", 1)[0]!;
    const size = Buffer.byteLength(header) + 2;
    if (bytes + size > MAX_REPORT_BYTES) break;
    bytes += size;
    lines.push(header);
  }
  // Keep the headers in chronological order, reserving room for urgent details first.
  const detailsOrder = [...lines.keys()].sort((a, b) => Number(urgent(b)) - Number(urgent(a)));
  for (const index of detailsOrder) {
    const report = reports[index]!;
    const details = Buffer.byteLength(report) - Buffer.byteLength(lines[index]!);
    if (bytes + details <= MAX_REPORT_BYTES) {
      lines[index] = report;
      bytes += details;
    }
  }
  return [...lines, note].join("\n\n");
}

export function reportPart({ text, occurredAt, sourceLaneIds }: ReportDelivery): ReportPart {
  return { text, occurredAt, sourceLaneIds };
}

export function deliveryOf(part: ReportPart, reportId: string = randomUUID()): ReportDelivery {
  return {
    reportId,
    text: joinReports([part.text]),
    occurredAt: part.occurredAt,
    sourceLaneIds: part.sourceLaneIds,
    parts: [part],
  };
}

export function heldReportDelivery(
  text: string,
  batch?: ReportPart[] | null,
  reportId: string = randomUUID(),
): ReportDelivery {
  return batch?.length
    ? {
        reportId,
        text,
        parts: batch,
        occurredAt: batch[0]?.occurredAt,
        sourceLaneIds: [...new Set(batch.flatMap((part) => part.sourceLaneIds ?? []))],
      }
    : { reportId, text };
}

export function awaitsProviderResume(report: ReportDelivery): boolean {
  return report.failure?.code !== "legacy-outcome-unknown";
}

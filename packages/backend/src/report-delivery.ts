import type { LeadReportBatch, LeadReportTarget } from "./orchestration/lead-report-transfer-types";
import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import {
  REMOTE_ERROR_CODES,
  type RemoteErrorCode,
  type WorkerReportPart,
} from "@agentkib/runtime-protocol";
import { recordLocalRuntimeTrace } from "./local-runtime-activity";
import {
  LOCAL_RUNTIME_TRACE_REPORT_METHOD,
  type LocalRuntimeTraceStage,
} from "./local-runtime-trace";
import type { Lead } from "./orchestration-registry";
import { pendingReportSources } from "./orchestration/report-sources";
import { workerTurnCompleted } from "./worker-turn-reply";
import {
  LeadReportNotDispatched,
  LeadReportOutcomeUnconfirmed,
  LeadReportUsageLimit,
} from "./message-lead-reports";

const failureCodes = [
  "session-unavailable",
  "session-open-elsewhere",
  "report-queue-full",
  "report-too-long",
  "report-storage-unavailable",
  "report-authorization-changed",
  "report-id-conflict",
  "report-receipt-unavailable",
  "report-receipt-mismatch",
  "report-queue-update-refused",
  "control-outcome-unconfirmed",
  "outcome-unknown",
  "not-dispatched",
  "usage-limit",
  "legacy-outcome-unknown",
] as const;
type ReportFailureCode = (typeof failureCodes)[number];
type ReportFailurePhase = "availability" | "route" | "enqueue" | "confirmation";

export type ReportFailure = {
  phase: ReportFailurePhase;
  code: ReportFailureCode;
  resumeWhen?: "user";
};

const traceStages = {
  availability: "report-availability",
  route: "report-route",
  enqueue: "report-enqueue",
  confirmation: "report-confirmation",
} satisfies Record<ReportFailurePhase, LocalRuntimeTraceStage>;
const traceReasons = {
  "session-unavailable": REMOTE_ERROR_CODES.reportTargetUnavailable,
  "session-open-elsewhere": REMOTE_ERROR_CODES.sessionOpenElsewhere,
  "report-queue-full": REMOTE_ERROR_CODES.reportQueueFull,
  "report-too-long": REMOTE_ERROR_CODES.reportTooLong,
  "report-storage-unavailable": REMOTE_ERROR_CODES.reportStorageUnavailable,
  "report-authorization-changed": REMOTE_ERROR_CODES.accessChanged,
  "report-id-conflict": REMOTE_ERROR_CODES.requestIdConflict,
  "report-receipt-unavailable": REMOTE_ERROR_CODES.receiptUnavailable,
  "report-receipt-mismatch": REMOTE_ERROR_CODES.reportReceiptMismatch,
  "report-queue-update-refused": REMOTE_ERROR_CODES.reportQueueUpdateRefused,
  "control-outcome-unconfirmed": REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
  "outcome-unknown": REMOTE_ERROR_CODES.outcomeUnknown,
  "not-dispatched": REMOTE_ERROR_CODES.controlPreflightRejected,
  "usage-limit": REMOTE_ERROR_CODES.reportLeadUsageLimited,
  "legacy-outcome-unknown": REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
} satisfies Record<ReportFailureCode, RemoteErrorCode>;

export function traceReportDelivery(started: number, failure?: ReportFailure) {
  const request = {
    kind: "request",
    method: LOCAL_RUNTIME_TRACE_REPORT_METHOD,
    durationMs: performance.now() - started,
  } as const;
  const manualUsageHold = failure?.code === "usage-limit" && failure.resumeWhen === "user";
  recordLocalRuntimeTrace(
    failure
      ? {
          ...request,
          stage: traceStages[failure.phase],
          outcome: failure.phase === "confirmation" ? "unknown" : "refused",
          reason: manualUsageHold
            ? REMOTE_ERROR_CODES.delegationPaused
            : Object.hasOwn(traceReasons, failure.code)
              ? traceReasons[failure.code]
              : REMOTE_ERROR_CODES.requestFailed,
        }
      : { ...request, stage: "report-delivery", outcome: "accepted" },
  );
}

export type ReportPart = {
  text: string;
  occurredAt?: number;
  sourceLaneIds?: string[];
  urgent?: boolean;
  meta?: WorkerReportPart;
};

export type QueuedReportRouting = Pick<
  ReportDelivery,
  "kind" | "quitLaneId" | "sourceLaneIds" | "occurredAt" | "batchDeadline"
>;

export type LeadReportCanSend = (() => boolean) & {
  queueRouting?: QueuedReportRouting;
  leadCreatedAt?: string;
  canCommit?(database: DatabaseSync): boolean;
  onSettlement?(verify: (database: DatabaseSync) => void): void;
  transferredReport?: {
    retryUnclaimed: boolean;
    owns(
      database: DatabaseSync,
      target: LeadReportTarget,
      deviceId: string,
      batch: LeadReportBatch,
    ): boolean;
  };
};

export type LeadReportOptions = {
  independent?: true;
  requestId?: string;
  reportIds?: readonly string[];
};

export type ReportDelivery = {
  reportId: string;
  text: string;
  /** Compatibility: Older hosts ignore the briefing marker and send it in queue order. */
  kind?: "lead-briefing";
  occurredAt?: number;
  /** Unattempted parts can be interleaved with native completions discovered during a hold. */
  parts?: ReportPart[];
  quitLaneId?: string;
  sourceLaneIds?: string[];
  /** Compatibility: Older hosts ignore the optional delivery deadline and send the batch immediately. */
  notBefore?: number;
  /** Original batching deadline, retained after sealing for overdue report notifications. */
  batchDeadline?: number;
  attempted?: true;
  // Compatibility: Older hosts cannot check a transferred report against its original target.
  verifyTarget?: LeadReportTarget & { reportIds?: readonly string[] };
  attempts?: number;
  retryAt?: number;
  failure?: ReportFailure;
};

const REPORT_WINDOW_MS = 60_000;
type SealReport = (report: ReportDelivery) => void;

export class ReportWakeTimers {
  #timers = new Map<string, { at: number; timer: ReturnType<typeof setTimeout> }>();

  constructor(private readonly wake: (leadId: string) => void) {}

  schedule(leadId: string, at?: number): void {
    const previous = this.#timers.get(leadId);
    if (previous?.at === at) return;
    clearTimeout(previous?.timer);
    this.#timers.delete(leadId);
    if (at === undefined) return;
    const timer = setTimeout(
      () => {
        this.#timers.delete(leadId);
        this.wake(leadId);
      },
      Math.min(2_147_483_647, Math.max(0, at - Date.now())),
    );
    timer.unref();
    this.#timers.set(leadId, { at, timer });
  }

  clear(): void {
    for (const { timer } of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
  }
}

function reportIsUrgent(part: ReportPart): boolean {
  return (
    part.urgent ??
    !(part.meta?.kind === "turn-ended" && workerTurnCompleted(part.meta.outcome ?? ""))
  );
}

export function openReportBatch(lead: Lead): ReportDelivery | undefined {
  return lead.reportDeliveries?.find(
    ({ notBefore, attempted }) => Number.isFinite(notBefore) && !attempted,
  );
}

export function sealReportBatch(report: ReportDelivery, seal?: SealReport): void {
  if (report.notBefore !== undefined) report.batchDeadline = report.notBefore;
  delete report.notBefore;
  seal?.(report);
}

export function recordReports(
  lead: Lead,
  reportId: string,
  parts: ReportPart[],
  held: boolean,
  now = Date.now(),
  seal?: SealReport,
): (string | null)[] {
  if (!parts.length) return [];
  if (held || lead.reason === "usage-limit") {
    (lead.pendingReportParts ??= lead.pendingReports.map(() => null)).push(parts);
    lead.pendingReports.push(
      joinReports(
        parts.map(({ text }) => text),
        (index) => reportIsUrgent(parts[index]!),
      ),
    );
    return parts.map(() => null);
  }

  const deliveries = (lead.reportDeliveries ??= []);
  const singleWorker = lead.lanes.length <= 1;
  const delay = !singleWorker && !parts.some(reportIsUrgent);
  let batch = openReportBatch(lead);
  if (batch?.notBefore !== undefined && (batch !== deliveries.at(-1) || batch.notBefore <= now)) {
    sealReportBatch(batch, seal);
    batch = undefined;
  }
  let nextId = reportId;
  const ids = parts.map((part) => {
    if (batch && !canAppendReportPart(batch, part.text)) {
      sealReportBatch(batch, seal);
      batch = undefined;
    }
    if (batch) {
      appendReportPart(batch, part);
    } else {
      // These reports are already due for a single Worker. Record that choice
      // so a later assignment change cannot reopen a batch from a timing window.
      batch = deliveryOf(singleWorker ? { ...part, urgent: true } : part, nextId);
      nextId = randomUUID();
      if (delay) batch.notBefore = now + REPORT_WINDOW_MS;
      deliveries.push(batch);
    }
    return batch.reportId;
  });
  if (!delay && batch) sealReportBatch(batch, seal);
  return ids;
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

/** Never include an exception's text in the orchestration journal. */
export function reportFailure(error: unknown, phase?: ReportFailurePhase): ReportFailure {
  if (error instanceof LeadReportOutcomeUnconfirmed)
    return { phase: "confirmation", code: "legacy-outcome-unknown" };
  if (error instanceof LeadReportUsageLimit)
    return {
      phase: "availability",
      code: "usage-limit",
      ...(error.resumeWhen === "user" ? { resumeWhen: error.resumeWhen } : {}),
    };
  const fixed =
    error instanceof Error
      ? failureCodes.find((candidate) => candidate === error.message)
      : undefined;
  if (error instanceof LeadReportNotDispatched)
    return {
      phase: phase ?? (fixed === "session-unavailable" ? "route" : "enqueue"),
      code: fixed ?? "not-dispatched",
    };
  return {
    phase: phase ?? "confirmation",
    // Occupancy only follows a refusal that is known to have made no native write.
    code: fixed && fixed !== "session-open-elsewhere" ? fixed : "outcome-unknown",
  };
}

export function reportRetryDelay(attempts: number): number {
  return Math.min(5 * 60_000, 20_000 * 2 ** Math.min(4, attempts - 1));
}

/** Block the report offers during queue recovery without blocking unrelated commands. */
export function trackReportRecovery(
  connection: { leadReportsRecovery?: Promise<void>; wake?: () => void },
  recovery: Promise<void> | void,
): void {
  if (!recovery) return;
  connection.leadReportsRecovery = recovery;
  void recovery
    .finally(() => {
      if (connection.leadReportsRecovery !== recovery) return;
      connection.leadReportsRecovery = undefined;
      connection.wake?.();
    })
    .catch(() => undefined);
}

export function nextReportOfferAt(
  reports: Array<{ id: string }>,
  offered: ReadonlyMap<string, number> | undefined,
  now: number,
): number {
  return reports.reduce(
    (earliest, { id }) => Math.min(earliest, offered?.get(id) ?? now),
    Infinity,
  );
}

const MAX_REPORT_BYTES = 16_000;

function fitsReportBatch(first: string, second: string): boolean {
  return Buffer.byteLength(first) + Buffer.byteLength(second) + 2 <= MAX_REPORT_BYTES;
}

/** Reduce oldest eligible batches first. Batches without parts and oversized pairs stay separate. */
export function compactHeldReports(lead: Lead, targetBatches: number): void {
  const source = lead.pendingReportParts;
  let excess = lead.pendingReports.length - targetBatches;
  if (!source || excess <= 0) return;
  const texts: string[] = [];
  const parts: Array<ReportPart[] | null> = [];
  for (const [index, text] of lead.pendingReports.entries()) {
    const current = source[index] ?? null;
    const last = parts.at(-1);
    const previous = texts.at(-1);
    if (
      excess > 0 &&
      previous !== undefined &&
      last?.length &&
      current?.length &&
      fitsReportBatch(previous, text)
    ) {
      texts[texts.length - 1] = previous + "\n\n" + text;
      parts[parts.length - 1] = [...last, ...current];
      excess--;
    } else {
      texts.push(text);
      parts.push(current);
    }
  }
  lead.pendingReports = texts;
  lead.pendingReportParts = parts;
}

/** Keep a combined report within the message limit, even with several long Worker replies. */
function joinReports(reports: string[], urgent: (index: number) => boolean = () => false): string {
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

export function queueHeldReports(lead: Lead, enabled: (delivery: ReportPart) => boolean): void {
  if (!lead.pendingReports.length) return;
  const deliveries = (lead.reportDeliveries ??= []);
  if (lead.reason === "usage-limit") {
    // Existing records only contain the original message text; they cannot be split by time.
    deliveries.push(...takeHeldReports(lead));
    return;
  }
  let waiting = deliveries.at(-1);
  if (
    !waiting ||
    waiting.quitLaneId ||
    waiting.attempted ||
    waiting.verifyTarget ||
    waiting.kind === "lead-briefing" ||
    waiting.failure?.code !== "usage-limit" ||
    !enabled(waiting)
  )
    waiting = undefined;
  for (const delivery of takeHeldReports(lead)) {
    const { text } = delivery;
    const eligible = enabled(delivery);
    if (eligible && waiting && fitsReportBatch(waiting.text, text)) {
      waiting.parts = [
        ...(waiting.parts ?? [reportPart(waiting)]),
        ...(delivery.parts ?? [reportPart(delivery)]),
      ];
      waiting.text += "\n\n" + text;
      waiting.sourceLaneIds = [
        ...new Set([...(waiting.sourceLaneIds ?? []), ...(delivery.sourceLaneIds ?? [])]),
      ];
    } else {
      deliveries.push(delivery);
      waiting = eligible ? delivery : undefined;
    }
  }
}

export function takeHeldReports(lead: Lead): ReportDelivery[] {
  const parts = lead.pendingReportParts;
  delete lead.pendingReportParts;
  return lead.pendingReports.splice(0).map((text, index) => {
    const batch = parts?.[index];
    return batch?.length
      ? {
          reportId: randomUUID(),
          text,
          parts: batch,
          occurredAt: batch[0]?.occurredAt,
          sourceLaneIds: [...new Set(batch.flatMap((part) => part.sourceLaneIds ?? []))],
        }
      : { reportId: randomUUID(), text };
  });
}

export function orderUsageBacklog(lead: Lead, canMerge: (entry: ReportDelivery) => boolean): void {
  if (!lead.pendingReports.length) return;
  const deliveries = lead.reportDeliveries ?? [];
  const settled = new Set(deliveries.filter((report) => !mergeableQuotaRefusal(report)));
  const held = takeHeldReports(lead).flatMap((delivery) =>
    delivery.parts?.length ? delivery.parts.map((part) => deliveryOf(part)) : [delivery],
  );
  // Previously sealed batches keep their identity, including batches already offered to a bridge.
  // Sort newly released parts around those batches without reopening any existing payload.
  const time = (report: ReportDelivery) =>
    report.attempted ? Number.MIN_SAFE_INTEGER : (report.occurredAt ?? Number.MIN_SAFE_INTEGER);
  const standalone = ({ kind, verifyTarget }: ReportDelivery) =>
    kind === "lead-briefing" || verifyTarget !== undefined;
  const ordered = [...deliveries.filter((entry) => !standalone(entry)), ...held].sort(
    (a, b) => time(a) - time(b),
  );
  const batches: ReportDelivery[] = [];
  for (const entry of ordered) {
    const last = batches.at(-1);
    if (
      last &&
      !settled.has(last) &&
      !settled.has(entry) &&
      canMerge(last) &&
      canMerge(entry) &&
      canAppendReportPart(last, entry.text)
    ) {
      appendReportPart(last, entry.parts?.[0] ?? reportPart(entry));
      for (const record of lead.records) {
        if (record.kind === "report" && record.requestId === entry.reportId)
          record.requestId = last.reportId;
      }
    } else {
      batches.push(entry);
    }
  }
  lead.reportDeliveries = [...deliveries.filter(standalone), ...batches];
}

export function nextLeadReport(
  deliveries: readonly ReportDelivery[] | undefined,
  due: (report: ReportDelivery) => boolean,
  allowRegular: boolean,
): ReportDelivery | undefined {
  const briefing = deliveries?.find(
    ({ kind, verifyTarget }) => kind === "lead-briefing" && !verifyTarget,
  );
  if (briefing) return due(briefing) ? briefing : undefined;
  const ready = (report: ReportDelivery) => !report.verifyTarget && due(report);
  return (
    deliveries?.find((report) => report.quitLaneId && ready(report)) ??
    (allowRegular ? deliveries?.find(ready) : undefined)
  );
}

export function leadReportPauseAllows(
  lead: Lead,
  report: QueuedReportRouting,
  usageReady: boolean,
): boolean {
  if (report.kind === "lead-briefing") return true;
  if (lead.reason === "user-paused") return false;
  return !!report.quitLaneId || !lead.paused || (lead.reason === "usage-limit" && usageReady);
}

export function selectLeadReportForDispatch(
  lead: Lead,
  options: {
    now: number;
    usageReady: boolean;
    regular: boolean;
    enabled: (report: ReportDelivery) => boolean;
    upgrading: (lane: Lead["lanes"][number]) => boolean;
  },
) {
  const due = (entry: ReportDelivery) =>
    awaitsProviderResume(entry) &&
    leadReportPauseAllows(lead, entry, options.regular) &&
    options.enabled(entry) &&
    // Let a Worker report its upgrade exit before any later ordinary completion.
    (entry.quitLaneId ||
      !lead.lanes.some(
        (lane) => entry.sourceLaneIds?.includes(lane.id) && options.upgrading(lane),
      )) &&
    ((entry.retryAt ?? 0) <= options.now ||
      (options.usageReady && entry.failure?.code === "usage-limit"));
  const deliveries = lead.reportDeliveries;
  const open = openReportBatch(lead);
  const ready = open ? deliveries?.slice(0, deliveries.indexOf(open)) : deliveries;
  return nextLeadReport(ready, (entry) => !!due(entry), options.regular);
}

// Immediate Worker reports can rejoin the unsent quota backlog. Keep source-less
// Lead notices separate so that Worker routing and provider checks cannot block them.
function mergeableQuotaRefusal(report: ReportDelivery): boolean {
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

function reportPart({ text, occurredAt, sourceLaneIds }: ReportDelivery): ReportPart {
  return { text, occurredAt, sourceLaneIds };
}

function deliveryOf(part: ReportPart, reportId: string = randomUUID()): ReportDelivery {
  return {
    reportId,
    text: joinReports([part.text]),
    occurredAt: part.occurredAt,
    sourceLaneIds: part.sourceLaneIds,
    parts: [part],
  };
}

export function awaitsProviderResume(report: ReportDelivery): boolean {
  return report.failure?.code !== "legacy-outcome-unknown";
}

export function leadStatusReportTexts(lead: Lead): string[] {
  if (!lead.paused) return lead.pendingReports;
  return [
    ...(lead.reportDeliveries ?? []).filter((report) => !report.quitLaneId).map(({ text }) => text),
    ...lead.pendingReports,
  ];
}

const MAX_RETAINED_REPORTS = 32;
const MAX_RETAINED_REPORT_BYTES = 512_000;

/** Keep whole report bodies. The independent journal carries their disposition. */
export function retainReportTexts(lead: Lead, texts: string[]): void {
  const archive = (lead.legacyUnconfirmedReports ??= []);
  const recent = archive.concat(texts).slice(-MAX_RETAINED_REPORTS);
  let bytes = 0;
  let first = recent.length;
  while (first > 0) {
    bytes += Buffer.byteLength(recent[first - 1]!);
    if (bytes > MAX_RETAINED_REPORT_BYTES) break;
    first--;
  }
  archive.splice(0, archive.length, ...recent.slice(first));
}

export function pendingReportCount(lead: Lead, laneIds?: ReadonlySet<string>): number {
  const parked = lead.providerParkedReports;
  if (!laneIds)
    return (
      lead.pendingReports.length + (lead.reportDeliveries?.length ?? 0) + (parked?.length ?? 0)
    );
  return pendingReportSources(lead).filter((sources) => sources.every((id) => laneIds.has(id)))
    .length;
}

export function migrateReportDelivery(
  lead: Lead,
  record: (kind: "report-delivery" | "resume", outcome: string, failure?: ReportFailure) => void,
): void {
  lead.pendingReports ??= [];
  const uncertain = lead.deliveringReports ?? [];
  delete lead.deliveringReports;
  if (lead.reason === "report-undelivered" && !lead.reportRetryable)
    uncertain.push(...takeHeldReports(lead).map(({ text }) => text));
  for (const report of lead.pendingQuitReports ?? []) {
    if (report.attempted) uncertain.push(report.text);
    else
      (lead.reportDeliveries ??= []).push({
        reportId: randomUUID(),
        text: report.text,
        quitLaneId: report.laneId,
      });
  }
  delete lead.pendingQuitReports;
  if (uncertain.length) {
    retainReportTexts(lead, uncertain);
    record("report-delivery", "retained", {
      phase: "confirmation",
      code: "legacy-outcome-unknown",
    });
  }
  if (lead.reason === "report-undelivered") {
    lead.paused = false;
    lead.reason = null;
    record("resume", "report-retry-enabled");
  }
  if (!lead.paused && lead.pendingReports.length)
    (lead.reportDeliveries ??= []).push(...takeHeldReports(lead));
  delete lead.reportRetryable;
}

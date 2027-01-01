import type { LeadReportBatch, LeadReportTarget } from "./orchestration/lead-report-transfer-types";
import type { EffectSourceCheck } from "./managed/effect-permission";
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
import {
  isQuitReportWindow,
  quitReportBatchText,
  quitReportGroup,
  QUIT_REPORT_WINDOW_MS,
} from "./orchestration/quit-report-batch";
import { retainReportTexts } from "./orchestration/retained-report-text";
export { retainReportTexts } from "./orchestration/retained-report-text";
import {
  LeadReportNotDispatched,
  LeadReportOutcomeUnconfirmed,
  LeadReportUsageLimit,
} from "./message-lead-reports";

import {
  appendHeldReport,
  appendReportPart,
  awaitsProviderResume,
  canAppendReportPart,
  deliveryOf,
  fitsReportBatch,
  heldReportDelivery,
  joinReports,
  mayExtendHeldReport,
  mergeableQuotaRefusal,
  reportIsUrgent,
  reportPart,
  sealReportBatch,
  orderReportForFirstAttempt,
  standaloneUsageReport,
  usageReportTime,
  type SealReport,
} from "./orchestration/report-batch";
export {
  appendReportPart,
  awaitsProviderResume,
  canAppendReportPart,
  removeUnattemptedReportParts,
  orderReportForFirstAttempt,
  sealReportBatch,
  withheldReportNotice,
} from "./orchestration/report-batch";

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
  assertDeliverySource?: EffectSourceCheck;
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
  /** A handover briefing keeps its own entry and can be delivered while delegation is paused. */
  independent?: true;
  /** Keep a single report entry while applying the normal pause rules. */
  standalone?: true;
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
const MAX_REPORT_BYTES = 16_000;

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

export function openReportBatch(lead: Lead): ReportDelivery | undefined {
  return lead.reportDeliveries?.find(
    (report) =>
      Number.isFinite(report.notBefore) && !report.attempted && !isQuitReportWindow(report),
  );
}

export function nextReportWindow(lead: Lead): number | undefined {
  let next = openReportBatch(lead)?.notBefore ?? Infinity;
  for (const report of lead.reportDeliveries ?? [])
    if (isQuitReportWindow(report)) next = Math.min(next, report.notBefore!);
  return Number.isFinite(next) ? next : undefined;
}

type DueReportSealer = (report: ReportDelivery, quitLaneId?: string) => void;

export function sealDueReportWindows(lead: Lead, now: number, seal?: DueReportSealer): void {
  const sealOne =
    seal ??
    ((report: ReportDelivery, quitLaneId?: string) => {
      if (quitLaneId) report.quitLaneId = quitLaneId;
      sealReportBatch(report);
    });
  for (const report of lead.reportDeliveries ?? []) {
    if (!isQuitReportWindow(report) || report.notBefore! > now) continue;
    const quitLaneId =
      report.parts?.length === 1 && report.sourceLaneIds?.length === 1
        ? report.sourceLaneIds[0]
        : undefined;
    sealOne(report, quitLaneId);
  }
  const ordinary = openReportBatch(lead);
  if (ordinary?.notBefore !== undefined && ordinary.notBefore <= now) sealOne(ordinary);
}

export function recordQuitReport(
  lead: Lead,
  laneId: string,
  content: Omit<ReportPart, "sourceLaneIds"> & { occurredAt: number },
): string {
  const part = { ...content, sourceLaneIds: [laneId] };
  const deliveries = (lead.reportDeliveries ??= []);
  const group = quitReportGroup(part);
  const canWait = !!group && !lead.paused && lead.lanes.length > 1;
  if (canWait)
    for (const report of deliveries) {
      if (
        !isQuitReportWindow(report) ||
        report.notBefore! <= part.occurredAt ||
        report.verifyTarget ||
        quitReportGroup(report.parts?.[0]) !== group ||
        report.parts?.some(
          (previous) => previous.meta?.workerSessionId === part.meta?.workerSessionId,
        )
      )
        continue;
      const parts = [...(report.parts ?? []), part];
      const text = quitReportBatchText(parts);
      if (!text || Buffer.byteLength(text) > MAX_REPORT_BYTES) continue;
      report.parts = parts;
      report.text = text;
      report.occurredAt = parts[0]?.occurredAt;
      report.sourceLaneIds = [
        ...new Set(parts.flatMap(({ sourceLaneIds }) => sourceLaneIds ?? [])),
      ];
      return report.reportId;
    }
  const reportId = randomUUID();
  deliveries.push({
    reportId,
    text: part.text,
    ...(canWait
      ? { notBefore: part.occurredAt + QUIT_REPORT_WINDOW_MS, sourceLaneIds: [laneId] }
      : { quitLaneId: laneId }),
    parts: [part],
  });
  return reportId;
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

export function queueHeldReports(lead: Lead, enabled: (delivery: ReportPart) => boolean): void {
  if (!lead.pendingReports.length) return;
  const deliveries = (lead.reportDeliveries ??= []);
  if (lead.reason === "usage-limit") {
    // Existing records only contain the original message text; they cannot be split by time.
    deliveries.push(...takeHeldReports(lead));
    return;
  }
  let waiting = deliveries.at(-1);
  if (waiting && (!mayExtendHeldReport(waiting) || !enabled(waiting))) waiting = undefined;
  for (const delivery of takeHeldReports(lead)) {
    const { text } = delivery;
    const eligible = enabled(delivery);
    if (eligible && waiting && fitsReportBatch(waiting.text, text)) {
      appendHeldReport(waiting, delivery);
    } else {
      deliveries.push(delivery);
      waiting = eligible ? delivery : undefined;
    }
  }
}

export function takeHeldReports(lead: Lead): ReportDelivery[] {
  const parts = lead.pendingReportParts;
  delete lead.pendingReportParts;
  const texts = lead.pendingReports.splice(0);
  return texts.map((text, index) => heldReportDelivery(text, parts?.[index]));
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
  const ordered = [...deliveries.filter((entry) => !standaloneUsageReport(entry)), ...held].sort(
    (a, b) => usageReportTime(a) - usageReportTime(b),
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
  lead.reportDeliveries = [...deliveries.filter(standaloneUsageReport), ...batches];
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
    !isQuitReportWindow(entry) &&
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

export function leadStatusReportTexts(lead: Lead): string[] {
  if (!lead.paused) return lead.pendingReports;
  return [
    ...(lead.reportDeliveries ?? []).filter((report) => !report.quitLaneId).map(({ text }) => text),
    ...lead.pendingReports,
  ];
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

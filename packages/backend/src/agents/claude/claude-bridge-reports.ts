import type { LeadReportOptions } from "../../report-delivery";
import { assertEffectSources, type EffectSourceCheck } from "../../managed/effect-permission";
import {
  leadReportBatchMatches,
  type LeadReportBatch,
  type LeadReportTransferState,
} from "../../orchestration/lead-report-transfer-types";
import {
  CLAUDE_BRIDGE_REPORT_FIRST_FRAME_FEATURE,
  REMOTE_ERROR_CODES,
} from "@agentkib/runtime-protocol";
import type { Connection } from "./claude-bridge-connection";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { TextDecoder } from "node:util";
import { messageText } from "../../session-events";
import { sameClaudeTranscript } from "./claude-transcript-proof";
import {
  completeClaudeTail,
  MAX_CLAUDE_TAIL_BYTES,
  readVerifiedClaudeTail,
} from "./claude-terminal-turn-evidence";
import path from "node:path";
import { z } from "zod";
import { bindWorkerReportMessage, workerReportAllowsMerge } from "../../worker-report-ledger";
import { recordLocalRuntimeTrace } from "../../local-runtime-activity";
import {
  LOCAL_RUNTIME_TRACE_REPORT_METHOD,
  type LocalRuntimeTraceStage,
} from "../../local-runtime-trace";
import type { ReportDeliveryTiming } from "../../orchestration/lead-report-wait";
import { LeadReportNotDispatched } from "../../message-lead-reports";
import {
  privateJson,
  privatePath,
  readPrivateBridgeJson,
  type ClaudeBridgeTarget,
} from "./claude-bridge-files";

const uuid = z.string().uuid();

/** Reports a terminal holds at most before it takes them, as its outbox holds 20 messages. */
export const MAX_QUEUED_REPORTS = 16;
export const MAX_MERGED_REPORT_IDS = 128;
// Keep more receipts than can be acknowledged by removing the entire queue at once.
export const MAX_REPORT_RECEIPTS = 4096;
export const NATIVE_REPORT_RETRY_MS = 4_000;
/** Persisted reports can exceed the current plugin’s submission budget. */
const MAX_REPORT_TEXT = 32_000;
// JSON uses up to six bytes for each escaped UTF-16 code unit.
export const MAX_REPORT_FILE_BYTES =
  MAX_QUEUED_REPORTS * (MAX_REPORT_TEXT * 6 + MAX_MERGED_REPORT_IDS * 39 + 128);
const MAX_REPORT_CODE_POINTS = 16_000;
const MAX_REPORT_BYTES = 16_384;
export function fitsTerminalReport(text: string): boolean {
  return Buffer.byteLength(text) <= MAX_REPORT_BYTES && [...text].length <= MAX_REPORT_CODE_POINTS;
}

export function canOfferTerminalReport(text: string, nativeReceipts: boolean): boolean {
  const content = text.trimStart();
  return (
    content.length > 0 &&
    !content.startsWith("/") &&
    (nativeReceipts ? text.length <= MAX_REPORT_TEXT : fitsTerminalReport(text))
  );
}
export function bridgeReportCandidates(
  connection: Connection,
  nativeReceipts: boolean,
  reason: string | null,
  queue: () => QueuedReport[],
) {
  return terminalReportCandidates(
    connection.leadReportsRecovery ? [] : queue(),
    nativeReceipts,
    reason,
    !!connection.leadOnly,
  );
}

export function terminalReportCandidates(
  queue: QueuedReport[],
  nativeReceipts: boolean,
  reason: string | null,
  toolsOnly: boolean,
) {
  const paused =
    reason === "user-paused" ||
    reason === "authorization-changed" ||
    reason === "usage-limit" ||
    (toolsOnly && reason !== null);
  const briefingAllowed = reason !== "authorization-changed" && reason !== "usage-limit";
  return queue.filter(
    (report) =>
      (report.independent ? briefingAllowed : !paused) &&
      (report.offered
        ? (report.nativeReceipt === true) === nativeReceipts
        : canOfferTerminalReport(report.text, nativeReceipts)),
  );
}

export const reportQueueSchema = z
  .array(
    z.object({
      id: uuid,
      text: z.string().max(MAX_REPORT_TEXT),
      offered: z.literal(true).optional(),
      protectedOffer: z.literal(true).optional(),
      nativeReceipt: z.literal(true).optional(),
      // Compatibility: Older bridge queues strip the independent marker.
      independent: z.literal(true).optional(),
      mergedIds: z.array(uuid).max(MAX_MERGED_REPORT_IDS).optional(),
      timing: z
        .object({
          count: z.number().int().positive(),
          since: z.number().int().nonnegative(),
          sourceLaneIds: z.array(uuid).optional(),
        })
        .optional(),
    }),
  )
  .max(MAX_QUEUED_REPORTS);
export const reportReceiptsSchema = z
  .array(z.object({ id: uuid, merged: z.boolean() }))
  .max(MAX_REPORT_RECEIPTS);

/** A report on its way into a terminal Project Agent’s outbox. */
export type QueuedReport = z.infer<typeof reportQueueSchema>[number];

export type NativeTerminalReport = { messageId: string; text?: string };

export type ReturnedTerminalReport = {
  id: string;
  text: string;
  mergedIds?: readonly string[];
  independent?: true;
};
export type StoreReturnedTerminalReports = (reports: readonly ReturnedTerminalReport[]) => {
  moved: ReadonlySet<ReturnedTerminalReport>;
  remaining: boolean;
};

function withoutTimingSources({ count, since }: ReportDeliveryTiming): ReportDeliveryTiming {
  return { count, since };
}

function mergeReportTiming(previous?: ReportDeliveryTiming, next?: ReportDeliveryTiming) {
  if (!previous || !next) {
    const known = previous ?? next;
    return known && withoutTimingSources(known);
  }
  return {
    count: previous.count + next.count,
    since: Math.min(previous.since, next.since),
    sourceLaneIds:
      previous.sourceLaneIds?.length && next.sourceLaneIds?.length
        ? [...new Set([...previous.sourceLaneIds, ...next.sourceLaneIds])]
        : undefined,
  };
}

export function pendingTerminalReportTiming(
  queue: readonly QueuedReport[],
  pending: ReadonlySet<string>,
) {
  return queue.flatMap(({ id, mergedIds, timing }) =>
    timing && !pending.has(id) && !mergedIds?.some((member) => pending.has(member)) ? [timing] : [],
  );
}

export class ClaudeBridgeReportStore {
  #queues = new Map<string, QueuedReport[]>();
  #receipts = new Map<string, Map<string, boolean>>();

  constructor(
    readonly root: string,
    private readonly dataDir?: string,
  ) {}

  #queueFile(bindingId: string): string {
    return path.join(this.root, "lead-reports", `${bindingId}.json`);
  }

  #receiptFile(bindingId: string): string {
    return path.join(this.root, "lead-report-receipts", `${bindingId}.json`);
  }

  receipts(bindingId: string): ReadonlyMap<string, boolean> {
    const cached = this.#receipts.get(bindingId);
    if (cached) return cached;
    const file = this.#receiptFile(bindingId);
    const rows = existsSync(file)
      ? reportReceiptsSchema.parse(readPrivateBridgeJson(file, MAX_REPORT_RECEIPTS * 64 + 2))
      : [];
    const receipts = new Map(rows.map(({ id, merged }) => [id, merged]));
    this.#receipts.set(bindingId, receipts);
    return receipts;
  }

  queue(bindingId: string, owned?: () => ReadonlySet<string>): QueuedReport[] {
    let queued = this.#queues.get(bindingId);
    if (!queued) {
      const file = this.#queueFile(bindingId);
      // Compatibility: Persisted terminal timing has no proof of full batch attribution.
      queued = existsSync(file)
        ? reportQueueSchema
            .parse(readPrivateBridgeJson(file, MAX_REPORT_FILE_BYTES))
            .map((report) =>
              report.timing?.sourceLaneIds
                ? { ...report, timing: withoutTimingSources(report.timing) }
                : report,
            )
        : [];
      this.#queues.set(bindingId, queued);
    }
    if (queued.length && owned) {
      const managed = owned();
      const retained = queued.filter(
        ({ id, mergedIds, protectedOffer }) =>
          protectedOffer || !managed.has(id) || mergedIds?.some((id) => !managed.has(id)),
      );
      if (retained.length !== queued.length) {
        // Managed work owns these batches even if removing the stale file copy fails.
        try {
          this.saveQueue(bindingId, retained);
        } catch {
          /* Cleanup is best effort; never offer the stale copy. */
        }
        queued = retained;
      }
    }
    const receipts = this.receipts(bindingId);
    return queued.filter(({ id, protectedOffer }) => protectedOffer || !receipts.has(id));
  }

  saveQueue(bindingId: string, reports: QueuedReport[], source?: EffectSourceCheck): void {
    const protectedReports = this.queue(bindingId).filter(({ protectedOffer }) => protectedOffer);
    for (const original of protectedReports) {
      const index = reports.findIndex(({ id }) => id === original.id);
      if (index === -1) reports = [...reports, original];
      else if (reports[index] !== original)
        reports = reports.map((report, position) => (position === index ? original : report));
    }
    this.#writeQueue(bindingId, reports, source);
  }

  #writeQueue(bindingId: string, reports: QueuedReport[], source?: EffectSourceCheck): void {
    privateJson(
      this.#queueFile(bindingId),
      reports,
      source && (() => assertEffectSources([source])),
    );
    this.#queues.set(bindingId, reports);
  }

  freezeProtected(bindingId: string, report: QueuedReport, nativeReceipt: boolean) {
    if (report.offered && !report.protectedOffer) return;
    const queue = this.queue(bindingId);
    if (!queue.includes(report)) return;
    if (report.protectedOffer) return !!report.nativeReceipt === nativeReceipt ? report : undefined;
    const original: QueuedReport = {
      ...report,
      offered: true,
      protectedOffer: true,
      ...(nativeReceipt ? { nativeReceipt: true } : {}),
    };
    this.#writeQueue(
      bindingId,
      queue.map((item) => (item === report ? original : item)),
    );
    return original;
  }

  persistedProtected(bindingId: string, reportId: string): QueuedReport | undefined {
    const file = this.#queueFile(bindingId);
    if (!existsSync(file)) return;
    return reportQueueSchema
      .parse(readPrivateBridgeJson(file, MAX_REPORT_FILE_BYTES))
      .find(({ id, protectedOffer }) => id === reportId && protectedOffer);
  }

  bindProtectedReport(
    row: { target: ClaudeBridgeTarget },
    report: QueuedReport,
    message: NativeTerminalReport,
  ): boolean {
    return (
      !!this.dataDir &&
      recordTerminalReportMessages(
        this.dataDir,
        row.target.sessionId,
        [{ ...report, nativeReceipt: true }],
        new Map([[report.id, message]]),
      )
    );
  }

  retireReports(
    row: { bindingId: string; target: ClaudeBridgeTarget },
    queue: QueuedReport[],
    reports: QueuedReport[],
    messages: ReadonlyMap<string, NativeTerminalReport>,
  ): boolean {
    if (!reports.length) return false;
    const changed =
      !!this.dataDir &&
      recordTerminalReportMessages(this.dataDir, row.target.sessionId, reports, messages);
    this.acknowledge(row.bindingId, reports);
    this.remove(row.bindingId, queue, reports);
    return changed;
  }

  retireProtected(bindingId: string, original: QueuedReport) {
    // Existing durable receipts inherit duplicate suppression before the body disappears.
    this.acknowledge(bindingId, [original]);
    this.#writeQueue(
      bindingId,
      this.queue(bindingId).filter(({ id }) => id !== original.id),
    );
  }

  saveReceipts(bindingId: string, receipts: ReadonlyMap<string, boolean>): void {
    const bounded = [...receipts].slice(-MAX_REPORT_RECEIPTS);
    privateJson(
      this.#receiptFile(bindingId),
      bounded.map(([id, merged]) => ({ id, merged })),
    );
    this.#receipts.set(bindingId, new Map(bounded));
  }

  acknowledge(bindingId: string, reports: readonly QueuedReport[]): void {
    const receipts = new Map(this.receipts(bindingId));
    for (const report of reports) {
      for (const id of report.mergedIds ?? []) receipts.set(id, true);
      receipts.set(report.id, false);
    }
    // A crash between writing receipts and removing payloads leaves receipts authoritative.
    this.saveReceipts(bindingId, receipts);
  }

  importReturned(
    bindingId: string,
    incoming: readonly ReturnedTerminalReport[],
    nativeReceipts: boolean,
    owned?: () => ReadonlySet<string>,
  ): ReturnType<StoreReturnedTerminalReports> {
    const existing = this.queue(bindingId, owned);
    const { queue, moved, remaining } = appendReturnedTerminalReports(
      existing,
      incoming,
      nativeReceipts,
    );
    if (queue !== existing) this.saveQueue(bindingId, queue);
    if (moved.size) {
      // Compatibility: Older hosts acknowledged a report when taking it over.
      // Pending managed work owns that report. Publish the returned payload before clearing its receipt.
      const prior = this.receipts(bindingId);
      const receipts = new Map(prior);
      for (const { id, mergedIds } of moved)
        for (const member of [id, ...(mergedIds ?? [])]) receipts.delete(member);
      if (receipts.size !== prior.size) this.saveReceipts(bindingId, receipts);
    }
    return { moved, remaining };
  }

  push(
    bindingId: string,
    text: string,
    reportId?: string,
    owned?: () => ReadonlySet<string>,
    timing?: ReportDeliveryTiming,
    options?: LeadReportOptions & { sessionId?: string; source?: EffectSourceCheck },
  ): boolean {
    if (!fitsTerminalReport(text)) throw new LeadReportNotDispatched("report-too-long");
    if (reportId !== undefined && !uuid.safeParse(reportId).success)
      throw new Error("invalid-report-id");
    let merged = false;
    try {
      if (reportId) {
        const prior = this.receipts(bindingId).get(reportId);
        if (prior !== undefined) return prior;
      }
      const queued = this.queue(bindingId, owned);
      if (reportId) {
        const prior = queued.find(
          ({ id, mergedIds }) => id === reportId || mergedIds?.includes(reportId),
        );
        if (prior) return prior.id !== reportId;
      }
      const last = queued.at(-1);
      const combined = last ? `${last.text}\n\n${text}` : "";
      const sessionId = options?.sessionId;
      const allowsMerge = (body: string, ids: readonly string[]) =>
        !this.dataDir || !sessionId || workerReportAllowsMerge(this.dataDir, sessionId, ids, body);
      merged =
        !!last &&
        !last.offered &&
        !last.independent &&
        !options?.independent &&
        !options?.standalone &&
        (!reportId || (last.mergedIds?.length ?? 0) < MAX_MERGED_REPORT_IDS) &&
        fitsTerminalReport(combined) &&
        allowsMerge(text, options?.reportIds ?? (reportId ? [reportId] : [])) &&
        allowsMerge(last.text, [last.id, ...(last.mergedIds ?? [])]);
      const aliases = [...new Set(options?.reportIds ?? [])].filter((id) => id !== reportId);
      if (
        aliases.length > MAX_MERGED_REPORT_IDS ||
        aliases.some((id) => !uuid.safeParse(id).success)
      )
        throw new LeadReportNotDispatched("report-id-conflict");
      if (
        merged &&
        last &&
        aliases.length + (last.mergedIds?.length ?? 0) + (reportId ? 1 : 0) <= MAX_MERGED_REPORT_IDS
      ) {
        const combinedTiming = mergeReportTiming(last.timing, timing);
        queued[queued.length - 1] = {
          ...last,
          text: combined,
          ...(combinedTiming && { timing: combinedTiming }),
          ...(reportId ? { mergedIds: [...(last.mergedIds ?? []), reportId, ...aliases] } : {}),
        };
      } else {
        if (queued.length >= MAX_QUEUED_REPORTS)
          throw new LeadReportNotDispatched("report-queue-full");
        merged = false;
        queued.push({
          id: reportId ?? randomUUID(),
          text,
          ...(timing && { timing }),
          ...(options?.independent && { independent: true as const }),
          ...(aliases.length && { mergedIds: aliases }),
        });
      }
      const source = options?.source;
      if (source) assertEffectSources([source]);
      this.saveQueue(bindingId, queued, source);
    } catch (error) {
      if (error instanceof LeadReportNotDispatched) throw error;
      throw new LeadReportNotDispatched("report-storage-unavailable", { cause: error });
    }
    return merged;
  }

  restoreUnoffered(
    bindingId: string,
    restore: (reports: readonly ReturnedTerminalReport[]) => boolean,
    owned: () => ReadonlySet<string>,
  ): void {
    const started = performance.now();
    let stage: LocalRuntimeTraceStage = "report-restore-read";
    try {
      const queue = this.queue(bindingId, owned);
      const pending = queue.filter(({ offered }) => !offered);
      if (!pending.length) return;
      stage = "report-restore-write";
      if (!restore(pending)) return;
      stage = "report-restore-cleanup";
      this.remove(bindingId, queue, pending);
    } catch {
      recordLocalRuntimeTrace({
        kind: "request",
        method: LOCAL_RUNTIME_TRACE_REPORT_METHOD,
        durationMs: performance.now() - started,
        stage,
        outcome: stage === "report-restore-cleanup" ? "partial" : "failed",
        reason: REMOTE_ERROR_CODES.reportStorageUnavailable,
      });
    }
  }

  restore(
    bindingId: string,
    queue: QueuedReport[],
    pending: readonly QueuedReport[],
    restore: (reports: readonly ReturnedTerminalReport[]) => boolean,
  ): void {
    if (pending.length && restore(pending)) this.remove(bindingId, queue, pending);
  }

  makeAdoptable(bindingId: string, queue: QueuedReport[], pending: readonly QueuedReport[]): void {
    if (!pending.length) return;
    this.saveQueue(
      bindingId,
      queue.map((report) => {
        if (!pending.includes(report)) return report;
        const { offered: _offered, nativeReceipt: _nativeReceipt, ...waiting } = report;
        return waiting;
      }),
    );
  }

  remove(bindingId: string, queue: QueuedReport[], reports: readonly QueuedReport[]): void {
    const removed = new Set(reports.map(({ id }) => id));
    this.saveQueue(
      bindingId,
      queue.filter(({ id }) => !removed.has(id)),
    );
  }

  transferQueued(bindingId: string): readonly LeadReportBatch[] {
    return this.queue(bindingId);
  }

  transferBinding(bindingId: string) {
    return {
      queued: () => this.transferQueued(bindingId),
      check: (id: string, withdraw: boolean, batch: LeadReportBatch) =>
        this.checkTransfer(bindingId, id, withdraw, batch),
    };
  }

  checkTransfer(
    bindingId: string,
    reportId: string,
    withdraw: boolean,
    expected: LeadReportBatch,
  ): LeadReportTransferState {
    const receipts = this.receipts(bindingId);
    const ids = [reportId, ...(expected.mergedIds ?? [])];
    if (
      this.queue(bindingId).some(
        ({ id, mergedIds, protectedOffer }) =>
          protectedOffer && [id, ...(mergedIds ?? [])].some((member) => ids.includes(member)),
      )
    )
      return "unknown";
    if (ids.every((id) => receipts.has(id))) return "delivered";
    if (ids.some((id) => receipts.has(id))) return "unknown";
    const queue = this.queue(bindingId);
    const report = queue.find(
      ({ id, mergedIds }) => id === reportId || mergedIds?.includes(reportId),
    );
    if (!report) return "clear";
    if (report.offered || !leadReportBatchMatches(expected, report)) return "unknown";
    if (!withdraw) return "withdrawable";
    this.remove(bindingId, queue, [report]);
    return "clear";
  }

  offer(
    bindingId: string,
    queue: QueuedReport[],
    candidates: QueuedReport[],
    nativeOffers?: Map<string, number>,
    onProvisional?: (undo: () => void) => void,
  ): Array<Pick<QueuedReport, "id" | "text" | "independent">> {
    const now = Date.now();
    const offered = candidates
      .filter(({ id, protectedOffer }) => !protectedOffer && (nativeOffers?.get(id) ?? 0) <= now)
      .slice(0, 4);
    if (!offered.length) return [];
    const ids = new Set(offered.map(({ id }) => id));
    const originals = new Map<QueuedReport, QueuedReport>();
    if (offered.some((report) => !report.offered)) {
      this.saveQueue(
        bindingId,
        queue.map((report) => {
          if (!ids.has(report.id)) return report;
          const marked: QueuedReport = {
            ...report,
            offered: true,
            ...(nativeOffers && { nativeReceipt: true }),
          };
          originals.set(marked, report);
          return marked;
        }),
      );
    }
    const retryAt = now + NATIVE_REPORT_RETRY_MS;
    const previous = offered.map(({ id }) => [id, nativeOffers?.get(id)] as const);
    for (const { id } of offered) nativeOffers?.set(id, retryAt);
    onProvisional?.(() => {
      // The body never entered the response primitive. Keep all earlier delivery evidence.
      for (const [id, retry] of previous) {
        if (nativeOffers?.get(id) !== retryAt) continue;
        if (retry === undefined) nativeOffers.delete(id);
        else nativeOffers.set(id, retry);
      }
      if (!originals.size) return;
      const latest = this.queue(bindingId);
      if (latest.some((report) => originals.has(report)))
        this.saveQueue(
          bindingId,
          latest.map((report) => originals.get(report) ?? report),
        );
    });
    return offered.map(({ id, text, independent }) => ({
      id,
      text,
      ...(independent && { independent }),
    }));
  }

  forget(bindingId: string): void {
    if (this.queue(bindingId).some(({ protectedOffer }) => protectedOffer)) return;
    this.#queues.delete(bindingId);
    this.#receipts.delete(bindingId);
    for (const file of [this.#queueFile(bindingId), this.#receiptFile(bindingId)]) {
      privatePath(file);
      rmSync(file, { force: true });
    }
  }
}

/** Preserve each host batch as a unit through a lease change and any replay of the transfer. */
export function appendReturnedTerminalReports(
  existing: QueuedReport[],
  incoming: readonly ReturnedTerminalReport[],
  nativeReceipts: boolean,
): { queue: QueuedReport[]; moved: ReadonlySet<ReturnedTerminalReport>; remaining: boolean } {
  const next = existing.slice();
  const moved = new Set<ReturnedTerminalReport>();
  let remaining = false;
  const queuedIds = new Map<string, QueuedReport | null>();
  for (const report of existing)
    for (const id of [report.id, ...(report.mergedIds ?? [])])
      queuedIds.set(id, queuedIds.has(id) ? null : report);
  for (const report of incoming) {
    const aliases = report.mergedIds ?? [];
    if (
      typeof report.text !== "string" ||
      !Array.isArray(aliases) ||
      aliases.length > MAX_MERGED_REPORT_IDS
    )
      continue;
    const ids = [report.id, ...aliases];
    if (ids.some((id) => !uuid.safeParse(id).success) || new Set(ids).size !== ids.length) continue;
    const previous = queuedIds.get(report.id);
    if (previous && aliases.every((id) => queuedIds.get(id) === previous)) {
      moved.add(report);
      continue;
    }
    if (ids.some((id) => queuedIds.has(id))) continue;
    if (!canOfferTerminalReport(report.text, nativeReceipts)) continue;
    if (next.length >= MAX_QUEUED_REPORTS) {
      remaining = true;
      continue;
    }
    const batch: QueuedReport = {
      id: report.id,
      text: report.text,
      ...(report.independent && { independent: report.independent }),
      ...(aliases.length ? { mergedIds: [...aliases] } : {}),
    };
    next.push(batch);
    for (const id of ids) queuedIds.set(id, batch);
    moved.add(report);
  }
  return { queue: next.length === existing.length ? existing : next, moved, remaining };
}

const reportMessageSchema = z.object({ reportId: uuid, messageId: uuid });

/** An offer and its UUID belong to the current lease. This never acknowledges delivery. */
export function bindOfferedTerminalReportMessage(
  dataDir: string,
  sessionId: string,
  connection: Connection,
  value: unknown,
  queued: () => readonly QueuedReport[],
): boolean {
  const { reportId, messageId } = reportMessageSchema.parse(value);
  if (
    !connection.leadTools ||
    !connection.identity.clientFeatures?.includes(CLAUDE_BRIDGE_REPORT_FIRST_FRAME_FEATURE) ||
    !connection.nativeReportOffers?.has(reportId)
  )
    return false;
  const report = queued().find(
    ({ id, offered, nativeReceipt }) => id === reportId && offered && nativeReceipt,
  );
  if (!report) return false;
  return bindWorkerReportMessage(
    dataDir,
    sessionId,
    { type: "native-message", id: messageId },
    [report.id, ...(report.mergedIds ?? [])],
    terminalReportText(report.text, report.id),
  );
}

export function retireUnprotectedPolledReports(
  queue: QueuedReport[],
  input: {
    takenReports?: readonly string[];
    reportAckIds?: readonly string[];
    reportAckMessages?: readonly { reportId: string; messageId: string }[];
  },
  nativeOffers: Map<string, number> | undefined,
  retire: (reports: QueuedReport[], messages: ReadonlyMap<string, NativeTerminalReport>) => void,
) {
  const durable = new Set(nativeOffers ? input.reportAckIds : undefined);
  const intake = new Set(input.takenReports);
  if (!durable.size && !intake.size) return;
  const messages = new Map(
    input.reportAckMessages?.map(({ reportId, messageId }) => [reportId, { messageId }]),
  );
  retire(
    queue.filter(
      (report) =>
        report.offered &&
        !report.protectedOffer &&
        (report.nativeReceipt ? durable : intake).has(report.id),
    ),
    messages,
  );
  for (const id of durable) nativeOffers?.delete(id);
}

export function recordTerminalReportMessages(
  dataDir: string,
  sessionId: string,
  acknowledged: readonly QueuedReport[],
  nativeMessages?: ReadonlyMap<string, NativeTerminalReport>,
): boolean {
  let historyChanged = false;
  for (const report of acknowledged) {
    const native = report.nativeReceipt && nativeMessages?.get(report.id);
    if (!native) continue;
    bindWorkerReportMessage(
      dataDir,
      sessionId,
      { type: "native-message", id: native.messageId },
      [report.id, ...(report.mergedIds ?? [])],
      native.text ?? terminalReportText(report.text, report.id),
    );
    historyChanged = true;
  }
  return historyChanged;
}

/** Match the marker used by the plugin's durable native outbox. A bounded tail proves presence only. */
export async function readTerminalReportEvidence(
  transcript: string,
  nativeId: string,
  reports: readonly QueuedReport[],
) {
  const markers = new Map(
    reports
      .filter(({ nativeReceipt }) => nativeReceipt)
      .map(({ id, text }) => [id, terminalReportText(text, id)]),
  );
  if (!markers.size) return;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const deadline = performance.now() + 500;
  const checkBudget = () => {
    if (performance.now() > deadline) throw new Error("claude-terminal-report-read-deadline");
  };
  return readVerifiedClaudeTail(
    transcript,
    async (log, version) => {
      const delivered = new Map<string, NativeTerminalReport>();
      const size = Number(version.size);
      let complete = size > 0 && size <= MAX_CLAUDE_TAIL_BYTES;
      let sawNativeInput = false;
      for await (const line of completeClaudeTail(log, size, {
        maxLineBytes: 512 * 1024,
        checkBudget,
      })) {
        if (!line.length) continue;
        const row = JSON.parse(decoder.decode(line));
        if (!row || typeof row !== "object" || Array.isArray(row)) return;
        if (row.isCompactSummary || row.subtype === "compact_boundary") complete = false;
        if (
          row.sessionId !== nativeId ||
          row.type !== "user" ||
          row.entrypoint === "sdk-cli" ||
          row.isSidechain ||
          row.isCompactSummary ||
          row.isSynthetic ||
          row.isMeta ||
          row.message?.role !== "user" ||
          !uuid.safeParse(row.uuid).success
        )
          continue;
        const text = messageText(row.message.content);
        if (text == null) continue;
        sawNativeInput = true;
        for (const match of text.matchAll(/\[AgentKib report ID: ([\da-f-]+)\]/gu)) {
          const id = match[1]!;
          const expected = markers.get(id);
          if (expected === undefined) continue;
          // A quoted or reformatted marker is neither a receipt nor evidence of absence.
          if (expected !== text || delivered.has(id)) complete = false;
          if (expected === text && !delivered.has(id))
            delivered.set(id, { messageId: row.uuid, text });
        }
      }
      return {
        delivered,
        absent: complete && sawNativeInput,
        stillCurrent: async () =>
          sameClaudeTranscript(version, await lstat(transcript, { bigint: true })),
      };
    },
    checkBudget,
  );
}

function terminalReportText(text: string, id: string) {
  return `${text}\n\n[AgentKib report ID: ${id}]`;
}

function verifiedReportTranscript(read: () => string | void): string | undefined {
  try {
    return read() ?? undefined;
  } catch {
    return undefined;
  }
}

export async function reconcileTerminalReports(
  store: ClaudeBridgeReportStore,
  { bindingId, target }: { bindingId: string; target: ClaudeBridgeTarget },
  options: {
    owned: () => ReadonlySet<string>;
    transcript: () => string | void;
    verifyNoOwner: () => Promise<void>;
    verifiedExit?: () => void;
    isCurrent: () => boolean;
    restore?: (reports: readonly ReturnedTerminalReport[]) => boolean;
    unconfirmed?: (ids: string[]) => void;
    retire: (
      queue: QueuedReport[],
      reports: QueuedReport[],
      messages: ReadonlyMap<string, NativeTerminalReport>,
    ) => void;
  },
): Promise<void> {
  if (options.verifiedExit) {
    try {
      await options.verifyNoOwner();
      if (!options.isCurrent()) return;
      options.verifiedExit();
    } catch {
      return;
    }
  }
  const readQueue = () => store.queue(bindingId, options.owned);
  let offered: QueuedReport[];
  try {
    offered = readQueue().filter((report) => report.offered && !report.protectedOffer);
  } catch {
    return;
  }
  if (!offered.length) return;
  let ownershipChanged = false;
  try {
    const transcript = verifiedReportTranscript(options.transcript);
    const proof = transcript
      ? await readTerminalReportEvidence(transcript, target.nativeId, offered)
      : undefined;
    if (!proof || !options.isCurrent()) return;
    ownershipChanged = true;
    await options.verifyNoOwner();
    ownershipChanged = false;
    if (
      verifiedReportTranscript(options.transcript) !== transcript ||
      !(await proof.stillCurrent().catch(() => false)) ||
      !options.isCurrent()
    )
      return;
    try {
      const current = readQueue();
      const delivered = offered.filter(
        (report) => current.includes(report) && proof.delivered.has(report.id),
      );
      options.retire(current, delivered, proof.delivered);
      if (proof.absent) {
        const queue = readQueue();
        const pending = queue.filter(
          (report) =>
            report.nativeReceipt && offered.includes(report) && !proof.delivered.has(report.id),
        );
        if (options.restore) store.restore(bindingId, queue, pending, options.restore);
        else store.makeAdoptable(bindingId, queue, pending);
      }
    } catch {
      // Unsettled reports retain their bridge payload and original receipt.
    }
  } finally {
    if (!ownershipChanged && options.isCurrent() && options.unconfirmed)
      try {
        const remaining = readQueue().filter(
          (report) => report.offered && offered.includes(report),
        );
        if (remaining.length) options.unconfirmed(remaining.map(({ id }) => id));
      } catch {
        // Report history and reporting failures cannot grant permission to replay.
      }
  }
}

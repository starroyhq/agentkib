import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { bindWorkerReportMessage } from "../../worker-report-ledger";
import { LeadReportNotDispatched } from "../../message-lead-reports";
import { privateJson, privatePath, readPrivateBridgeJson } from "./claude-bridge-files";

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
export const reportQueueSchema = z
  .array(
    z.object({
      id: uuid,
      text: z.string().max(MAX_REPORT_TEXT),
      offered: z.literal(true).optional(),
      nativeReceipt: z.literal(true).optional(),
      mergedIds: z.array(uuid).max(MAX_MERGED_REPORT_IDS).optional(),
    }),
  )
  .max(MAX_QUEUED_REPORTS);
export const reportReceiptsSchema = z
  .array(z.object({ id: uuid, merged: z.boolean() }))
  .max(MAX_REPORT_RECEIPTS);

/** A report on its way into a terminal Project Agent’s outbox. */
export type QueuedReport = z.infer<typeof reportQueueSchema>[number];

export type ReturnedTerminalReport = { id: string; text: string; mergedIds?: readonly string[] };
export type StoreReturnedTerminalReports = (reports: readonly ReturnedTerminalReport[]) => {
  moved: ReadonlySet<ReturnedTerminalReport>;
  remaining: boolean;
};

export class ClaudeBridgeReportStore {
  #queues = new Map<string, QueuedReport[]>();
  #receipts = new Map<string, Map<string, boolean>>();

  constructor(readonly root: string) {}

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
      queued = existsSync(file)
        ? reportQueueSchema.parse(readPrivateBridgeJson(file, MAX_REPORT_FILE_BYTES))
        : [];
      this.#queues.set(bindingId, queued);
    }
    if (queued.length && owned) {
      const managed = owned();
      const retained = queued.filter(
        ({ id, mergedIds }) => !managed.has(id) || mergedIds?.some((id) => !managed.has(id)),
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
    return queued.filter(({ id }) => !receipts.has(id));
  }

  saveQueue(bindingId: string, reports: QueuedReport[]): void {
    privateJson(this.#queueFile(bindingId), reports);
    this.#queues.set(bindingId, reports);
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
      // Pending managed
      // work owns that report; publish the returned payload before clearing its receipt.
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
      merged =
        !!last &&
        !last.offered &&
        (!reportId || (last.mergedIds?.length ?? 0) < MAX_MERGED_REPORT_IDS) &&
        fitsTerminalReport(combined);
      if (merged && last) {
        queued[queued.length - 1] = {
          ...last,
          text: combined,
          ...(reportId ? { mergedIds: [...(last.mergedIds ?? []), reportId] } : {}),
        };
      } else {
        if (queued.length >= MAX_QUEUED_REPORTS)
          throw new LeadReportNotDispatched("report-queue-full");
        queued.push({ id: reportId ?? randomUUID(), text });
      }
      this.saveQueue(bindingId, queued);
    } catch (error) {
      if (error instanceof LeadReportNotDispatched) throw error;
      throw new LeadReportNotDispatched("report-storage-unavailable", { cause: error });
    }
    return merged;
  }

  forget(bindingId: string): void {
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
    if (
      previous?.id === report.id &&
      previous.text === report.text &&
      (previous.mergedIds ?? []).length === aliases.length &&
      aliases.every((id) => queuedIds.get(id) === previous)
    ) {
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
      ...(aliases.length ? { mergedIds: [...aliases] } : {}),
    };
    next.push(batch);
    for (const id of ids) queuedIds.set(id, batch);
    moved.add(report);
  }
  return { queue: next.length === existing.length ? existing : next, moved, remaining };
}

export function recordTerminalReportMessages(
  dataDir: string,
  sessionId: string,
  acknowledged: readonly QueuedReport[],
  nativeMessages?: ReadonlyMap<string, string>,
): boolean {
  let historyChanged = false;
  for (const report of acknowledged) {
    const messageId = report.nativeReceipt && nativeMessages?.get(report.id);
    if (!messageId) continue;
    bindWorkerReportMessage(
      dataDir,
      sessionId,
      { type: "native-message", id: messageId },
      [report.id, ...(report.mergedIds ?? [])],
      `${report.text}\n\n[AgentKib report ID: ${report.id}]`,
    );
    historyChanged = true;
  }
  return historyChanged;
}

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

  queue(bindingId: string): QueuedReport[] {
    let queued = this.#queues.get(bindingId);
    if (!queued) {
      const file = this.#queueFile(bindingId);
      queued = existsSync(file)
        ? reportQueueSchema.parse(readPrivateBridgeJson(file, MAX_REPORT_FILE_BYTES))
        : [];
      this.#queues.set(bindingId, queued);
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

  push(bindingId: string, text: string, reportId?: string): boolean {
    if (!fitsTerminalReport(text)) throw new LeadReportNotDispatched("report-too-long");
    if (reportId !== undefined && !uuid.safeParse(reportId).success)
      throw new Error("invalid-report-id");
    let merged = false;
    try {
      if (reportId) {
        const prior = this.receipts(bindingId).get(reportId);
        if (prior !== undefined) return prior;
      }
      const queued = this.queue(bindingId);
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
  receipts: ReadonlyMap<string, boolean>,
  incoming: readonly ReturnedTerminalReport[],
): QueuedReport[] {
  const next = existing.slice();
  const queuedIds = new Map<string, QueuedReport>();
  for (const report of existing)
    for (const id of [report.id, ...(report.mergedIds ?? [])]) queuedIds.set(id, report);
  for (const report of incoming) {
    const aliases = report.mergedIds ?? [];
    const ids = [report.id, ...aliases];
    if (!fitsTerminalReport(report.text)) throw new LeadReportNotDispatched("report-too-long");
    if (
      ids.some((id) => !uuid.safeParse(id).success) ||
      new Set(ids).size !== ids.length ||
      aliases.length > MAX_MERGED_REPORT_IDS
    )
      throw new LeadReportNotDispatched("invalid-report-id");
    const previous = queuedIds.get(report.id);
    if (
      previous?.id === report.id &&
      previous.text === report.text &&
      (previous.mergedIds ?? []).length === aliases.length &&
      aliases.every((id) => queuedIds.get(id) === previous)
    )
      continue;
    if (receipts.get(report.id) === false && aliases.every((id) => receipts.get(id) === true))
      continue;
    if (ids.some((id) => queuedIds.has(id) || receipts.has(id)))
      throw new LeadReportNotDispatched("control-outcome-unconfirmed");
    if (next.length >= MAX_QUEUED_REPORTS) throw new LeadReportNotDispatched("report-queue-full");
    const batch = {
      id: report.id,
      text: report.text,
      ...(aliases.length ? { mergedIds: [...aliases] } : {}),
    };
    next.push(batch);
    for (const id of ids) queuedIds.set(id, batch);
  }
  return next.length === existing.length ? existing : next;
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

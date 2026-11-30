import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { LeadReportNotDispatched } from "../../../../packages/backend/src/message-lead-reports";
import {
  privateJson,
  readPrivateBridgeJson,
} from "../../../../packages/backend/src/agents/claude/claude-bridge-files";

// The queue, receipt and enqueue methods are frozen from v0.37.2 (e026ccc48).
// Bridge file I/O is unchanged at the tag. No current report schema or ledger is used.
const uuid = z.string().uuid();
const MAX_QUEUED_REPORTS = 16;
const MAX_MERGED_REPORT_IDS = 128;
const MAX_REPORT_RECEIPTS = 4096;
const MAX_REPORT_TEXT = 32_000;
const MAX_REPORT_FILE_BYTES =
  MAX_QUEUED_REPORTS * (MAX_REPORT_TEXT * 6 + MAX_MERGED_REPORT_IDS * 39 + 128);
const MAX_REPORT_CODE_POINTS = 16_000;
const MAX_REPORT_BYTES = 16_384;
function fitsTerminalReport(text: string): boolean {
  return Buffer.byteLength(text) <= MAX_REPORT_BYTES && [...text].length <= MAX_REPORT_CODE_POINTS;
}

const reportQueueSchema = z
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
const reportReceiptsSchema = z
  .array(z.object({ id: uuid, merged: z.boolean() }))
  .max(MAX_REPORT_RECEIPTS);
type QueuedReport = z.infer<typeof reportQueueSchema>[number];

export class ClaudeV0372ReportStore {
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
}

import { randomUUID } from "node:crypto";
import { lstatSync, rmSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { bindWorkerReportMessage } from "../../worker-report-ledger";
import { LeadReportNotDispatched } from "../../message-lead-reports";
import { controlReceiptFingerprint } from "../../sessions/control-receipts";
import { privatePath, readPrivateBridgeJson } from "./claude-bridge-files";
import {
  claudeReportAdmission,
  ClaudeReportIdConflict,
  claudeTerminalReportReplayFence,
  hasClaudeReportHandback,
  readClaudeTerminalReportImports,
  recordClaudeTerminalReportReceipt,
  rememberClaudeReportAdmission,
  rememberClaudeReportHandback,
  writeClaudeReportLedger,
} from "./claude-report-delivery-ledger";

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
const reportEntrySchema = z.object({
  id: uuid,
  text: z.string().max(MAX_REPORT_TEXT),
  offered: z.literal(true).optional(),
  nativeReceipt: z.literal(true).optional(),
  returnWorkId: uuid.optional(),
  mergedIds: z.array(uuid).max(MAX_MERGED_REPORT_IDS).optional(),
});
const ledgerQueueSchema = z.array(reportEntrySchema);
export const reportQueueSchema = ledgerQueueSchema.max(MAX_QUEUED_REPORTS);
export const reportReceiptsSchema = z
  .array(z.object({ id: uuid, merged: z.boolean() }))
  .max(MAX_REPORT_RECEIPTS);

/** A report on its way into a terminal Project Agent’s outbox. */
export type QueuedReport = z.infer<typeof reportQueueSchema>[number];

export type ReturnedTerminalReport = {
  id: string;
  text: string;
  mergedIds?: readonly string[];
  returnWorkId?: string;
};
export type StoreReturnedTerminalReports = (reports: readonly ReturnedTerminalReport[]) => {
  moved: ReadonlySet<ReturnedTerminalReport>;
  remaining: boolean;
};

export class ClaudeBridgeReportStore {
  #queues = new Map<string, QueuedReport[]>();

  constructor(
    readonly root: string,
    readonly dataDir = path.dirname(root),
  ) {}

  #queueFile(bindingId: string): string {
    return path.join(this.root, "lead-reports", `${bindingId}.json`);
  }

  #receiptFile(bindingId: string): string {
    return path.join(this.root, "lead-report-receipts", `${bindingId}.json`);
  }

  #writeQueue(database: DatabaseSync, bindingId: string, reports: QueuedReport[]): void {
    database
      .prepare(`INSERT INTO claude_terminal_report_queues VALUES(?,?)
        ON CONFLICT(binding_id) DO UPDATE SET record=excluded.record`)
      .run(bindingId, JSON.stringify(reports));
  }

  queue(bindingId: string, sessionId: string): QueuedReport[] {
    const cached = this.#queues.get(bindingId);
    if (cached) return cached;
    // Compatibility: Import the old per-binding queue and acknowledgements together.
    const queueFile = this.#queueFile(bindingId);
    const receiptFile = this.#receiptFile(bindingId);
    for (const file of [queueFile, receiptFile]) privatePath(file);
    const hasQueueFile = !!lstatSync(queueFile, { throwIfNoEntry: false });
    const hasReceiptFile = !!lstatSync(receiptFile, { throwIfNoEntry: false });
    const reports = writeClaudeReportLedger(this.dataDir, (database) => {
      const row = database
        .prepare("SELECT record FROM claude_terminal_report_queues WHERE binding_id=?")
        .get(bindingId);
      const retained =
        typeof row?.record === "string" ? ledgerQueueSchema.parse(JSON.parse(row.record)) : [];
      if (row && !hasQueueFile && !hasReceiptFile) return retained;
      const waiting = hasQueueFile
        ? reportQueueSchema.parse(readPrivateBridgeJson(queueFile, MAX_REPORT_FILE_BYTES))
        : [];
      const acknowledged = hasReceiptFile
        ? reportReceiptsSchema.parse(
            readPrivateBridgeJson(receiptFile, MAX_REPORT_RECEIPTS * 64 + 2),
          )
        : [];
      const recovered = recoverTerminalReportQueue(
        database,
        sessionId,
        retained,
        waiting,
        acknowledged,
      );
      // Admit the bounded older file in full even if the ledger already has a full queue.
      // New queue writes keep the ordinary limit, and terminal offers remain paged.
      this.#writeQueue(database, bindingId, recovered);
      return recovered;
    });
    // The older host checks receipts before dispatch. Remove the queue before the receipts,
    // and do not offer or cache these reports until both old copies are gone.
    if (hasQueueFile) rmSync(queueFile, { force: true });
    if (hasReceiptFile) rmSync(receiptFile, { force: true });
    this.#queues.set(bindingId, reports);
    return reports;
  }

  saveQueue(bindingId: string, reports: QueuedReport[]): void {
    writeClaudeReportLedger(this.dataDir, (database) =>
      this.#writeQueue(database, bindingId, reports),
    );
    this.#queues.set(bindingId, reports);
  }

  offer(
    bindingId: string,
    sessionId: string,
    offered: readonly QueuedReport[],
    nativeReceipts: boolean,
  ): void {
    if (!offered.some((report) => !report.offered)) return;
    const ids = new Set(offered.map(({ id }) => id));
    this.saveQueue(
      bindingId,
      this.queue(bindingId, sessionId).map((report) =>
        ids.has(report.id)
          ? { ...report, offered: true, ...(nativeReceipts ? { nativeReceipt: true } : {}) }
          : report,
      ),
    );
  }

  remove(
    bindingId: string,
    sessionId: string,
    reports: readonly QueuedReport[],
    receivedByTerminal = false,
  ): void {
    if (!reports.length) return;
    const ids = new Set(reports.map(({ id }) => id));
    const queue = this.queue(bindingId, sessionId).filter(({ id }) => !ids.has(id));
    writeClaudeReportLedger(this.dataDir, (database) => {
      this.#writeQueue(database, bindingId, queue);
      if (receivedByTerminal)
        for (const report of reports) {
          const native = report.nativeReceipt === true;
          recordClaudeTerminalReportReceipt(database, sessionId, report.id, false, native);
          for (const id of report.mergedIds ?? [])
            recordClaudeTerminalReportReceipt(database, sessionId, id, true, native);
        }
    });
    this.#queues.set(bindingId, queue);
  }

  importReturned(
    bindingId: string,
    sessionId: string,
    incoming: readonly ReturnedTerminalReport[],
    nativeReceipts: boolean,
  ): ReturnType<StoreReturnedTerminalReports> {
    const existing = this.queue(bindingId, sessionId);
    const { queue, moved, remaining } = writeClaudeReportLedger(this.dataDir, (database) => {
      // The managed import and its work were committed together. After release, discard
      // that exact source copy even when there is nothing left to hand back.
      const imports = existing.length
        ? readClaudeTerminalReportImports(database, sessionId)
        : undefined;
      const pending = imports
        ? existing.filter((report) => !matchesManagedReportImport(report, imports))
        : existing;
      const recorded = incoming.filter(
        ({ returnWorkId }) =>
          returnWorkId && hasClaudeReportHandback(database, sessionId, returnWorkId),
      );
      const incorporated = new Set(recorded);
      const receipts = new Map<string, boolean>();
      for (const report of incoming)
        for (const id of [report.id, ...(report.mergedIds ?? [])]) {
          const receipt = claudeTerminalReportReplayFence(database, sessionId, id);
          if (receipt !== undefined) receipts.set(id, receipt);
        }
      const result = appendReturnedTerminalReports(
        pending,
        receipts,
        incoming.filter((report) => !incorporated.has(report)),
        nativeReceipts,
      );
      const workIds = new Map(
        [...result.moved]
          .filter(({ returnWorkId }) => returnWorkId)
          .map((report) => [report.id, report.returnWorkId]),
      );
      const queue = result.queue.map((report) => {
        const returnWorkId = workIds.get(report.id);
        return returnWorkId && !report.offered ? { ...report, returnWorkId } : report;
      });
      if (result.queue !== existing || result.moved.size)
        this.#writeQueue(database, bindingId, queue);
      for (const report of result.moved) {
        rememberBatch(database, sessionId, report);
        if (report.returnWorkId)
          rememberClaudeReportHandback(database, sessionId, report.returnWorkId);
      }
      return { ...result, queue, moved: new Set([...recorded, ...result.moved]) };
    });
    this.#queues.set(bindingId, queue);
    return { moved, remaining };
  }

  push(bindingId: string, sessionId: string, text: string, reportId?: string): boolean {
    if (reportId !== undefined && !uuid.safeParse(reportId).success)
      throw new Error("invalid-report-id");
    try {
      const existing = this.queue(bindingId, sessionId);
      const result = writeClaudeReportLedger(this.dataDir, (database) => {
        const prior = reportId && claudeReportAdmission(database, sessionId, reportId, text);
        if (typeof prior === "boolean") return { queue: existing, merged: prior };
        if (!fitsTerminalReport(text)) throw new LeadReportNotDispatched("report-too-long");
        const queue = existing.slice();
        const last = queue.at(-1);
        const combined = last ? `${last.text}\n\n${text}` : "";
        const id = reportId ?? randomUUID();
        // Delivery may resume before the first handback poll. Do not append a new report
        // to a stale managed copy that the poll must remove as a unit.
        const merged =
          !!last &&
          !last.offered &&
          (last.mergedIds?.length ?? 0) < MAX_MERGED_REPORT_IDS &&
          fitsTerminalReport(combined) &&
          !matchesManagedReportImport(last, readClaudeTerminalReportImports(database, sessionId));
        if (merged && last)
          queue[queue.length - 1] = {
            ...last,
            text: combined,
            mergedIds: [...(last.mergedIds ?? []), id],
          };
        else {
          if (queue.length >= MAX_QUEUED_REPORTS)
            throw new LeadReportNotDispatched("report-queue-full");
          queue.push({ id, text });
        }
        rememberClaudeReportAdmission(database, sessionId, id, merged, text);
        this.#writeQueue(database, bindingId, queue);
        return { queue, merged };
      });
      this.#queues.set(bindingId, result.queue);
      return result.merged;
    } catch (error) {
      if (error instanceof LeadReportNotDispatched || error instanceof ClaudeReportIdConflict)
        throw error;
      throw new LeadReportNotDispatched("report-storage-unavailable", { cause: error });
    }
  }

  forget(bindingId: string): void {
    writeClaudeReportLedger(this.dataDir, (database) =>
      database
        .prepare("DELETE FROM claude_terminal_report_queues WHERE binding_id=?")
        .run(bindingId),
    );
    this.#queues.delete(bindingId);
    for (const file of [this.#queueFile(bindingId), this.#receiptFile(bindingId)]) {
      privatePath(file);
      rmSync(file, { force: true });
    }
  }
}

function reportIds(report: QueuedReport): string[] {
  return [report.id, ...(report.mergedIds ?? [])];
}

function recoveredReportExtends(prefix: QueuedReport, current: QueuedReport): boolean {
  const prefixIds = prefix.mergedIds ?? [];
  const currentIds = current.mergedIds ?? [];
  if (!prefixIds.every((id, index) => id === currentIds[index])) return false;
  if (prefixIds.length === currentIds.length) return prefix.text === current.text;
  return (
    !prefix.offered &&
    !prefix.returnWorkId &&
    !current.returnWorkId &&
    current.text.startsWith(`${prefix.text}\n\n`)
  );
}

function reconcileRecoveredReport(retained: QueuedReport, incoming: QueuedReport): QueuedReport {
  if (
    (retained.returnWorkId &&
      incoming.returnWorkId &&
      retained.returnWorkId !== incoming.returnWorkId) ||
    (retained.offered && incoming.offered && retained.nativeReceipt !== incoming.nativeReceipt)
  )
    throw new Error("report-queue-evidence-conflict");
  const report = recoveredReportExtends(retained, incoming)
    ? incoming
    : recoveredReportExtends(incoming, retained)
      ? retained
      : undefined;
  if (!report) throw new Error("report-queue-evidence-conflict");
  const returnWorkId = retained.returnWorkId ?? incoming.returnWorkId;
  return {
    ...report,
    ...(retained.offered || incoming.offered ? { offered: true } : {}),
    ...(retained.nativeReceipt || incoming.nativeReceipt ? { nativeReceipt: true } : {}),
    ...(returnWorkId && { returnWorkId }),
  };
}

function recoverTerminalReportQueue(
  database: DatabaseSync,
  sessionId: string,
  retained: QueuedReport[],
  waiting: QueuedReport[],
  acknowledged: z.infer<typeof reportReceiptsSchema>,
): QueuedReport[] {
  const acknowledgedIds = new Set(acknowledged.map(({ id }) => id));
  // Older receipts were also written when a batch was handed to the managed queue.
  // They mask that previous copy and preserve admission, with no native delivery proof.
  for (const { id, merged } of acknowledged)
    rememberClaudeReportAdmission(database, sessionId, id, merged);
  for (const report of waiting) {
    if (acknowledgedIds.has(report.id)) for (const id of reportIds(report)) acknowledgedIds.add(id);
  }
  const alreadySettled = (report: QueuedReport, settled: (id: string) => boolean) => {
    const ids = reportIds(report);
    const known = ids.filter(settled);
    if (known.length === 0) return false;
    // A v1 batch has no per-message lengths. A partial acknowledgement cannot strip
    // part of its text without possibly delivering an already taken member again.
    if (known.length !== ids.length) throw new Error("report-queue-evidence-conflict");
    return true;
  };
  const queue = retained.filter(
    (report) => !alreadySettled(report, (id) => acknowledgedIds.has(id)),
  );
  const positions = new Map<string, number>();
  const register = (report: QueuedReport, index: number) => {
    const ids = reportIds(report);
    if (new Set(ids).size !== ids.length) throw new Error("report-queue-evidence-conflict");
    for (const id of ids) {
      const prior = positions.get(id);
      if (prior !== undefined && prior !== index) throw new Error("report-queue-evidence-conflict");
      positions.set(id, index);
    }
  };
  queue.forEach(register);
  const imports = waiting.length ? readClaudeTerminalReportImports(database, sessionId) : undefined;
  for (const report of waiting) {
    rememberBatch(database, sessionId, report);
    if (
      alreadySettled(
        report,
        (id) =>
          acknowledgedIds.has(id) ||
          claudeTerminalReportReplayFence(database, sessionId, id) !== undefined,
      ) ||
      matchesManagedReportImport(report, imports)
    )
      continue;
    const index = positions.get(report.id) ?? queue.length;
    const existing = queue[index];
    if (existing && existing.id !== report.id) throw new Error("report-queue-evidence-conflict");
    const merged = existing ? reconcileRecoveredReport(existing, report) : report;
    register(merged, index);
    queue[index] = merged;
  }
  return queue;
}

function matchesManagedReportImport(
  report: QueuedReport,
  imports: ReturnType<typeof readClaudeTerminalReportImports>,
): boolean {
  const imported = imports && Object.hasOwn(imports, report.id) ? imports[report.id] : undefined;
  const members = report.mergedIds ?? [];
  return (
    imported !== undefined &&
    imported.returnWorkId === report.returnWorkId &&
    imported.length === report.text.length &&
    imported.mergedIds.length === members.length &&
    imported.mergedIds.every((id, index) => id === members[index]) &&
    imported.fingerprint === controlReceiptFingerprint(report.text)
  );
}

function rememberBatch(
  database: DatabaseSync,
  sessionId: string,
  report: ReturnedTerminalReport,
): void {
  rememberClaudeReportAdmission(database, sessionId, report.id, false);
  for (const id of report.mergedIds ?? [])
    rememberClaudeReportAdmission(database, sessionId, id, true);
}

/** Preserve each host batch as a unit through a lease change and any replay of the transfer. */
export function appendReturnedTerminalReports(
  existing: QueuedReport[],
  receipts: ReadonlyMap<string, boolean>,
  incoming: readonly ReturnedTerminalReport[],
  nativeReceipts: boolean,
): { queue: QueuedReport[]; moved: ReadonlySet<ReturnedTerminalReport>; remaining: boolean } {
  const next = existing.slice();
  let changed = false;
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
      aliases.length > MAX_MERGED_REPORT_IDS ||
      (report.returnWorkId !== undefined && !uuid.safeParse(report.returnWorkId).success)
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
    const overlaps = new Set(
      ids.map((id) => queuedIds.get(id)).filter((queued) => queued !== undefined),
    );
    if (
      overlaps.size &&
      (!report.returnWorkId ||
        [...overlaps].some((queued) => !queued || !coversUnfinishedBatch(report, ids, queued)))
    )
      continue;
    if (receipts.get(report.id) === false && aliases.every((id) => receipts.get(id) === true)) {
      moved.add(report);
      continue;
    }
    if (ids.some((id) => receipts.has(id))) continue;
    const canOffer = canOfferTerminalReport(report.text, nativeReceipts);
    if (canOffer && next.length - overlaps.size >= MAX_QUEUED_REPORTS) {
      remaining = true;
      continue;
    }
    // A committed takeover may have stopped before removing an old copy from the terminal.
    // A verified pending handback subsumes that copy only if it includes the whole batch.
    for (const queued of overlaps) {
      if (!queued) continue;
      next.splice(next.indexOf(queued), 1);
      for (const id of [queued.id, ...(queued.mergedIds ?? [])]) queuedIds.delete(id);
      changed = true;
    }
    // A larger batch remains owned by the host if this plugin can't offer it as a unit.
    if (!canOffer) continue;
    const batch: QueuedReport = {
      id: report.id,
      text: report.text,
      ...(aliases.length ? { mergedIds: [...aliases] } : {}),
      ...(report.returnWorkId ? { returnWorkId: report.returnWorkId } : {}),
    };
    next.push(batch);
    changed = true;
    for (const id of ids) queuedIds.set(id, batch);
    moved.add(report);
  }
  return { queue: changed ? next : existing, moved, remaining };
}

function coversUnfinishedBatch(
  report: ReturnedTerminalReport,
  ids: readonly string[],
  queued: QueuedReport,
): boolean {
  if (queued.offered) return false;
  const at = ids.indexOf(queued.id);
  const members = [queued.id, ...(queued.mergedIds ?? [])];
  if (at < 0 || !members.every((id, index) => id === ids[at + index])) return false;
  // The full text must still be contiguous at report boundaries.
  return `\n\n${report.text}\n\n`.includes(`\n\n${queued.text}\n\n`);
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

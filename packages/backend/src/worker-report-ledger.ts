import { readWorkerReportTurnSources, workerTurnReportId } from "./orchestration-turn-sources";
import { isDeepStrictEqual } from "node:util";
import type { Lead } from "./orchestration-registry";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { WorkerReportPart, WorkerReportView } from "@agentkib/runtime-protocol";
import { openManagedLedger, withManagedLedgerReader } from "./managed-ledger";
import type { ReportDelivery, ReportPart } from "./report-delivery";
import { joinReports, reportIsUrgent } from "./orchestration/report-batch-text";

type WorkerReportProof = {
  type: "native-message" | "request";
  id: string;
};
type Item = Record<string, unknown>;

const TABLES = `
  CREATE TABLE IF NOT EXISTS worker_report_deliveries (
    session_id TEXT NOT NULL, report_id TEXT NOT NULL, view TEXT NOT NULL,
    PRIMARY KEY(session_id, report_id)
  );
  CREATE TABLE IF NOT EXISTS worker_report_messages (
    session_id TEXT NOT NULL, proof_type TEXT NOT NULL, proof_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL, report_ids TEXT NOT NULL,
    PRIMARY KEY(session_id, proof_type, proof_id, fingerprint)
  );`;

const fingerprint = (text: string) =>
  createHash("sha256").update(text.replaceAll("\r\n", "\n").trim()).digest("hex");

const item = (value: unknown): value is Item =>
  !!value && typeof value === "object" && !Array.isArray(value);

function write<T>(dataDir: string, operation: (database: DatabaseSync) => T): T | undefined {
  // Cards are a projection. Failing to save a card must never lose or repeat delivery.
  try {
    const database = openManagedLedger(dataDir, true)!;
    try {
      return operation(database);
    } finally {
      database.close();
    }
  } catch {
    /* Raw native history remains readable. */
  }
}

export function rememberWorkerReport(
  dataDir: string,
  sessionId: string,
  delivery: ReportDelivery,
): void {
  write(dataDir, (database) => {
    database.exec(TABLES);
    insertReportView(database, sessionId, delivery);
  });
}

function reportView(
  reportId: string,
  text: string,
  ordered: readonly ReportPart[] = [],
): WorkerReportView {
  if (!ordered.length || ordered.some(({ meta }) => !meta)) return { reportId, parts: [] };
  const texts = ordered.map((part) => part.text);
  const omitted = texts.join("\n\n") !== text;
  // Reuse the original truncation policy. A different permutation of the
  // complete parts must never be described as omitted details.
  if (omitted && joinReports(texts, (i) => reportIsUrgent(ordered[i]!)) !== text)
    return { reportId, parts: [] };
  return {
    reportId,
    parts: ordered.map(({ meta }) => meta!),
    ...(omitted && { omittedDetails: true }),
  };
}

function insertReportView(database: DatabaseSync, sessionId: string, delivery: ReportDelivery) {
  const view = reportView(delivery.reportId, delivery.text, delivery.parts);
  return (
    database
      .prepare("INSERT OR IGNORE INTO worker_report_deliveries VALUES(?,?,?)")
      .run(sessionId, delivery.reportId, JSON.stringify(view)).changes === 1
  );
}

function matchesReportView(report: ReportDelivery, raw: string): boolean {
  const view: unknown = JSON.parse(raw);
  const parts = report.parts;
  if (
    !parts?.length ||
    !item(view) ||
    view.reportId !== report.reportId ||
    !Array.isArray(view.parts) ||
    view.parts.length !== parts.length
  )
    return false;

  let ordered: readonly ReportPart[] = parts;
  if (
    !isDeepStrictEqual(
      view.parts,
      parts.map(({ meta }) => meta),
    )
  ) {
    // A verified first attempt may permute the body without moving scheduler
    // segments. An exact event identity and matching metadata prove each part.
    const pending = new Map(parts.map((part) => [part.meta?.eventId, part]));
    if (pending.size !== parts.length) return false;
    const reordered: ReportPart[] = [];
    for (const meta of view.parts as WorkerReportPart[]) {
      const part = meta?.eventId && pending.get(meta.eventId);
      if (!part || !isDeepStrictEqual(part.meta, meta)) return false;
      pending.delete(meta.eventId);
      reordered.push(part);
    }
    ordered = reordered;
  }

  const expected = reportView(report.reportId, report.text, ordered);
  return (
    expected.parts.length === parts.length &&
    (expected.omittedDetails === true) === (view.omittedDetails === true)
  );
}

/** An optional first view and the mandatory attempt share one writer. A prior
 * binding, even for different text, disqualifies this delivery from reordering. */
export function reserveFirstReportView(
  database: DatabaseSync,
  sessionId: string,
  delivery: ReportDelivery,
  requestId: string,
): boolean {
  database.exec("SAVEPOINT first_report_view");
  try {
    database.exec(TABLES);
    const bound = database
      .prepare(`SELECT 1 FROM worker_report_messages WHERE session_id=?
     AND proof_type='request' AND proof_id IN (?,?) LIMIT 1`)
      .get(sessionId, delivery.reportId, requestId);
    const stored = !bound && insertReportView(database, sessionId, delivery);
    database.exec("RELEASE first_report_view");
    return stored;
  } catch (error) {
    if (!database.isTransaction) throw error;
    database.exec("ROLLBACK TO first_report_view; RELEASE first_report_view");
    return false;
  }
}

export function bindWorkerReportMessageInTransaction(
  database: DatabaseSync,
  sessionId: string,
  proof: WorkerReportProof,
  reportIds: readonly string[],
  text: string,
): boolean {
  // Empty means a report with no reliable card. Its request still needs
  // queue authorization, but must never resolve to another delivery's view.
  if (!reportIds.length && proof.type !== "request") return false;
  try {
    const count = database.prepare(
      "SELECT 1 FROM worker_report_deliveries WHERE session_id=? AND report_id=?",
    );
    if (!reportIds.every((id) => count.get(sessionId, id))) return false;
    database
      .prepare(
        `INSERT INTO worker_report_messages VALUES(?,?,?,?,?)
         ON CONFLICT(session_id,proof_type,proof_id,fingerprint) DO UPDATE SET report_ids='[]'
           WHERE excluded.proof_type='request' AND excluded.report_ids='[]'`,
      )
      .run(sessionId, proof.type, proof.id, fingerprint(text), JSON.stringify(reportIds));
    return true;
  } catch {
    // Old or unrecorded deliveries have no structured fields to bind.
    return false;
  }
}

export function bindWorkerReportMessage(
  dataDir: string,
  sessionId: string,
  proof: WorkerReportProof,
  reportIds: readonly string[],
  text: string,
): boolean {
  return (
    write(dataDir, (database) =>
      bindWorkerReportMessageInTransaction(database, sessionId, proof, reportIds, text),
    ) ?? false
  );
}

/** Carry a verified body across host request IDs without adopting other body variants. */
export function copyWorkerReportRequestProofInTransaction(
  database: DatabaseSync,
  sessionId: string,
  sourceRequestId: string,
  targetRequestId: string,
  text: string,
): void {
  try {
    database
      .prepare(
        `INSERT OR IGNORE INTO worker_report_messages
         SELECT session_id,proof_type,?,fingerprint,report_ids FROM worker_report_messages
         WHERE session_id=? AND proof_type='request' AND proof_id=? AND fingerprint=?`,
      )
      .run(targetRequestId, sessionId, sourceRequestId, fingerprint(text));
  } catch {
    // Missing projection data must not prevent a queued message from being sent.
  }
}

/** Attach a second delivery to the native queued request it joined. The old body stays valid
 * until the native update takes effect, and only the exact body can select either variant. */
export function appendWorkerReportMessage(
  dataDir: string,
  sessionId: string,
  requestId: string,
  previous: string,
  reportIds: readonly string[],
  text: string,
): void {
  write(dataDir, (database) => {
    const row = database
      .prepare(
        "SELECT report_ids FROM worker_report_messages WHERE session_id=? AND proof_type='request' AND proof_id=? AND fingerprint=?",
      )
      .get(sessionId, requestId, fingerprint(previous)) as { report_ids: string } | undefined;
    if (!row) return;
    const ids = JSON.parse(row.report_ids) as string[];
    bindWorkerReportMessageInTransaction(
      database,
      sessionId,
      { type: "request", id: requestId },
      // A partial card would hide the unverified portion of the message.
      ids.length && reportIds.length ? [...ids, ...reportIds] : [],
      text,
    );
  });
}

/** A provider can persist a native message identity when its history has no request ID. */
export function anchorWorkerReportMessage(
  dataDir: string,
  sessionId: string,
  requestId: string,
  proof: WorkerReportProof,
): boolean {
  try {
    const present = withManagedLedgerReader(dataDir, (database) =>
      database
        .prepare(
          "SELECT 1 FROM worker_report_messages WHERE session_id=? AND proof_type='request' AND proof_id=? LIMIT 1",
        )
        .get(sessionId, requestId),
    );
    if (!present) return false;
  } catch {
    return false;
  }
  return Boolean(
    write(
      dataDir,
      (database) =>
        database
          .prepare(
            "INSERT OR IGNORE INTO worker_report_messages SELECT session_id,?,?,fingerprint,report_ids FROM worker_report_messages WHERE session_id=? AND proof_type='request' AND proof_id=?",
          )
          .run(proof.type, proof.id, sessionId, requestId).changes,
    ),
  );
}

/** Authorization follows the hosted queue item even when an edit replaces the request or text. */
export function hasWorkerReportRequest(
  database: DatabaseSync,
  sessionId: string,
  requestId: string,
  editedQueueItemId?: string,
) {
  if (!database.prepare("SELECT 1 FROM sqlite_schema WHERE name='worker_report_messages'").get())
    return false;
  const request = database
    .prepare(
      "SELECT 1 FROM worker_report_messages WHERE session_id=? AND proof_type='request' AND proof_id=? LIMIT 1",
    )
    .get(sessionId, requestId);
  if (request || !editedQueueItemId) return !!request;
  return !!database
    .prepare(
      `SELECT 1 FROM worker_report_messages AS proof
       JOIN managed_commands AS command ON command.request_id=proof.proof_id
         AND command.session_id=proof.session_id
       WHERE proof.session_id=? AND proof.proof_type='request'
         AND json_extract(command.result,'$.queuedSubmission.id')=?
       LIMIT 1`,
    )
    .get(sessionId, editedQueueItemId);
}

export function readWorkerReportMessageIds(
  dataDir: string,
  sessionId: string,
  requestId: string,
  text: string,
): string[] | undefined {
  try {
    return (
      withManagedLedgerReader(dataDir, (database) => {
        const row = database
          .prepare(
            "SELECT report_ids FROM worker_report_messages WHERE session_id=? AND proof_type='request' AND proof_id=? AND fingerprint=?",
          )
          .get(sessionId, requestId, fingerprint(text));
        return typeof row?.report_ids === "string"
          ? (JSON.parse(row.report_ids) as string[])
          : undefined;
      }) ?? undefined
    );
  } catch {
    return undefined;
  }
}

export function transferWorkerReportViews(
  database: DatabaseSync,
  source: string,
  target: string,
  report: ReportDelivery,
  ids: readonly string[],
  requestId: string,
): void {
  database.exec(TABLES);
  const copy = database.prepare(
    "INSERT OR IGNORE INTO worker_report_deliveries SELECT ?,report_id,view FROM worker_report_deliveries WHERE session_id=? AND report_id=?",
  );
  for (const id of ids) {
    copy.run(target, source, id);
    insertReportView(
      database,
      target,
      id === report.reportId
        ? report
        : {
            reportId: id,
            text: report.text,
          },
    );
  }
  let verifiedIds = ids;
  if (report.parts?.length) {
    const row = database
      .prepare("SELECT view FROM worker_report_deliveries WHERE session_id=? AND report_id=?")
      .get(target, report.reportId);
    if (
      ids.length !== 1 ||
      ids[0] !== report.reportId ||
      typeof row?.view !== "string" ||
      !verifiedReportView(report, row.view)
    )
      verifiedIds = [];
  }
  bindWorkerReportMessageInTransaction(
    database,
    target,
    { type: "request", id: requestId },
    verifiedIds,
    report.text,
  );
}

function verifiedReportView(report: ReportDelivery, raw: string) {
  try {
    return matchesReportView(report, raw);
  } catch {
    return false;
  }
}

/** A transfer may already own this (session, batch) key. When the body changes,
 * only reuse the view if the current parts match it exactly. An explicit empty
 * list suppresses projection, without changing the attempt or batch identity. */
export function reportViewIds(
  dataDir: string,
  sessionId: string,
  requestId: string,
  report: ReportDelivery,
) {
  const ids = readWorkerReportMessageIds(dataDir, sessionId, requestId, report.text);
  const parts = report.parts;
  if (!parts?.length) return ids;
  if (ids && (ids.length !== 1 || ids[0] !== report.reportId)) return [];
  try {
    return (
      withManagedLedgerReader(dataDir, (database) => {
        const row = database
          .prepare("SELECT view FROM worker_report_deliveries WHERE session_id=? AND report_id=?")
          .get(sessionId, report.reportId);
        return typeof row?.view === "string" && verifiedReportView(report, row.view)
          ? (ids ?? [report.reportId])
          : [];
      }) ?? []
    );
  } catch {
    return [];
  }
}

/** Transfer can stage a view before the target has attempted delivery. A source
 * removed in that interval must not survive in the target's first projection. */
export function reconcileTransferredView(
  database: DatabaseSync,
  lead: Lead,
  report: ReportDelivery,
  requestId: string,
): void {
  if (report.attempted || report.verifyTarget) return;
  database.exec("SAVEPOINT transferred_view");
  try {
    reconcileStagedView(database, lead, report, requestId);
    database.exec("RELEASE transferred_view");
  } catch (error) {
    // Optional projection failure cannot abort the attempt. A transaction-wide
    // rollback, however, also lost the mandatory registration.
    if (!database.isTransaction) throw error;
    database.exec("ROLLBACK TO transferred_view; RELEASE transferred_view");
  }
}

function reconcileStagedView(
  database: DatabaseSync,
  lead: Lead,
  report: ReportDelivery,
  requestId: string,
) {
  if (!report.parts?.length) return;
  const key = [lead.sessionId, report.reportId] as const;
  const staged = database
    .prepare(
      `SELECT view FROM worker_report_deliveries WHERE session_id=? AND report_id=?
       AND EXISTS (SELECT 1 FROM worker_report_messages
         WHERE session_id=? AND proof_type='request' AND proof_id=? AND report_ids=?)`,
    )
    .get(...key, lead.sessionId, requestId, JSON.stringify([report.reportId]));
  if (typeof staged?.view !== "string" || verifiedReportView(report, staged.view)) return;
  let original: WorkerReportPart[] = [];
  try {
    const view: unknown = JSON.parse(staged.view);
    if (item(view) && view.reportId === report.reportId && Array.isArray(view.parts))
      original = view.parts;
  } catch {
    // A damaged projection can only fall back to native text.
  }
  // The same lead can regain the same batch in another generation. Any
  // other request or native binding makes this view historical and immutable.
  const referenced = database
    .prepare(
      `SELECT 1 FROM worker_report_messages AS m, json_each(m.report_ids) AS id
     WHERE m.session_id=? AND id.value=? AND (m.proof_type!='request' OR m.proof_id!=?) LIMIT 1`,
    )
    .get(...key, requestId);
  if (
    referenced ||
    database
      .prepare("SELECT 1 FROM managed_commands WHERE session_id=? AND request_id=?")
      .get(...key)
  )
    return;
  const events = new Map<string, WorkerReportPart | null>();
  for (const part of original) {
    if (part?.eventId) events.set(part.eventId, events.has(part.eventId) ? null : part);
  }
  const verified = report.parts.every(({ meta, sourceLaneIds }) => {
    if (!meta?.eventId || !meta.workerTurnId || sourceLaneIds?.length !== 1) return false;
    const [id] = sourceLaneIds;
    if (!id || !report.sourceLaneIds?.includes(id)) return false;
    const match = events.get(meta.eventId);
    events.delete(meta.eventId);
    return (
      lead.lanes.some((lane) => lane.id === id && lane.sessionId === meta.workerSessionId) &&
      workerTurnReportId(id, meta.workerTurnId, meta.kind) === meta.eventId &&
      isDeepStrictEqual(match, meta)
    );
  });
  // Keep the batch identity, historical views and all receipts. A staged
  // projection can be rebuilt only from verified remaining segments.
  const view = verified
    ? reportView(report.reportId, report.text, report.parts)
    : { reportId: report.reportId, parts: [] };
  database
    .prepare("UPDATE worker_report_deliveries SET view=? WHERE session_id=? AND report_id=?")
    .run(JSON.stringify(view), ...key);
}

function collectView(
  database: DatabaseSync,
  sessionId: string,
  ids: string[],
): WorkerReportView | undefined {
  const select = database.prepare(
    "SELECT view FROM worker_report_deliveries WHERE session_id=? AND report_id=?",
  );
  const parts: WorkerReportPart[] = [];
  let omitted = false;
  for (const id of ids) {
    const row = select.get(sessionId, id) as { view: string } | undefined;
    if (!row) return;
    const view = JSON.parse(row.view) as WorkerReportView;
    // A partial card would hide the unverified remainder of a merged message.
    if (!view.parts.length) return;
    for (const part of view.parts) {
      const sources = readWorkerReportTurnSources(database, sessionId, part);
      parts.push(
        sources.length
          ? {
              ...part,
              taskRequestIds: [
                ...new Set([
                  ...(part.taskRequestIds ?? []),
                  ...sources.map(({ requestId }) => requestId),
                ]),
              ],
            }
          : part,
      );
    }
    omitted ||= view.omittedDetails === true;
  }
  return parts.length
    ? { reportId: ids[0]!, parts, ...(omitted ? { omittedDetails: true } : {}) }
    : undefined;
}

function projectItems(
  dataDir: string | undefined,
  sessionId: string,
  events: readonly unknown[],
): unknown[] {
  const cleaned = events.map((event) => {
    if (
      !item(event) ||
      !("worker_report_request_id" in event || "worker_report_native_message_id" in event)
    )
      return event;
    const {
      worker_report_request_id: _request,
      worker_report_native_message_id: _message,
      ...rest
    } = event;
    return rest;
  });
  if (!dataDir || !events.some((event) => item(event) && event.kind === "user-message"))
    return cleaned;
  try {
    return (
      withManagedLedgerReader(dataDir, (database) => {
        if (
          !database
            .prepare("SELECT 1 FROM worker_report_deliveries WHERE session_id=? LIMIT 1")
            .get(sessionId)
        )
          return cleaned;
        const lookup = database.prepare(
          "SELECT fingerprint,report_ids FROM worker_report_messages WHERE session_id=? AND proof_type=? AND proof_id=?",
        );
        return events.map((event, index) => {
          const clean = cleaned[index];
          if (
            !item(event) ||
            !item(clean) ||
            event.kind !== "user-message" ||
            typeof event.content !== "string"
          )
            return clean;
          const candidates: WorkerReportProof[] = [];
          if (typeof event.worker_report_request_id === "string")
            candidates.push({ type: "request", id: event.worker_report_request_id });
          if (typeof event.worker_report_native_message_id === "string")
            candidates.push({ type: "native-message", id: event.worker_report_native_message_id });
          if (typeof event.id === "string")
            candidates.push({ type: "native-message", id: event.id });
          for (const proof of candidates) {
            const rows = lookup.all(sessionId, proof.type, proof.id) as Array<{
              fingerprint: string;
              report_ids: string;
            }>;
            if (!rows.length) continue;
            const hash = fingerprint(event.content);
            const matched = rows.find((row) => row.fingerprint === hash);
            if (!matched) continue;
            const ids = JSON.parse(matched.report_ids) as string[];
            if (!ids.length) return clean;
            const view = collectView(database, sessionId, ids);
            if (view) return { ...clean, worker_reports: view };
          }
          return clean;
        });
      }) ?? cleaned
    );
  } catch {
    return cleaned;
  }
}

export function projectWorkerReports<T>(
  dataDir: string | undefined,
  sessionId: unknown,
  value: T,
): T {
  if (typeof sessionId !== "string" || !item(value)) return value;
  if (Array.isArray(value.events))
    return { ...value, events: projectItems(dataDir, sessionId, value.events) };
  if (Array.isArray(value.items))
    return { ...value, items: projectItems(dataDir, sessionId, value.items) };
  if (value.kind === "user-message") return projectItems(dataDir, sessionId, [value])[0] as T;
  return value;
}

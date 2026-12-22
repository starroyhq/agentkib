import { readWorkerReportTurnSources, workerTurnReportId } from "./orchestration-turn-sources";
import { isDeepStrictEqual } from "node:util";
import type { Lead } from "./orchestration-registry";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { WorkerReportPart, WorkerReportView } from "@agentkib/runtime-protocol";
import { openManagedLedger, withManagedLedgerReader } from "./managed-ledger";
import type { ReportDelivery } from "./report-delivery";
import { queueFact, readQueueFact } from "./sessions/queue-evidence-row";
import { serialQueueKey } from "./sessions/serial-queue-requests";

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
  const parts = delivery.parts?.every(({ meta }) => meta) ? delivery.parts : undefined;
  // The request proof is needed for transfer even when there is no structured report card.
  const view: WorkerReportView = {
    reportId: delivery.reportId,
    parts: parts?.map(({ meta }) => meta!) ?? [],
    ...(parts?.map(({ text }) => text).join("\n\n") !== delivery.text
      ? { omittedDetails: true }
      : {}),
  };
  write(dataDir, (database) => {
    database.exec(TABLES);
    database
      .prepare("INSERT OR IGNORE INTO worker_report_deliveries VALUES(?,?,?)")
      .run(sessionId, delivery.reportId, JSON.stringify(view));
  });
}

/**
 * Version of the report projection for one lead session.
 *
 * Native history versions do not change when a delivery receipt is written. A history snapshot
 * read before that receipt is therefore stale until the native transcript changes as well. Keep
 * the small ledger row counters in the cache key so the next desktop/Web read observes the
 * structured report projection.
 */
export function workerReportProjectionVersion(dataDir: string, sessionId: string): string | null {
  try {
    return withManagedLedgerReader(dataDir, (database) => {
      const tables = new Set(
        (
          database
            .prepare(
              "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('worker_report_deliveries','worker_report_messages')",
            )
            .all() as Array<{ name: string }>
        ).map(({ name }) => name),
      );
      if (!tables.size) return null;
      const parts: string[] = [];
      for (const table of ["worker_report_deliveries", "worker_report_messages"]) {
        if (!tables.has(table)) continue;
        const row = database
          .prepare(
            `SELECT count(*) AS count, coalesce(max(rowid), 0) AS last_rowid FROM ${table} WHERE session_id=?`,
          )
          .get(sessionId) as { count: number; last_rowid: number };
        parts.push(`${table}:${row.count}:${row.last_rowid}`);
      }
      return parts.join("|");
    });
  } catch {
    // A missing or unreadable projection must not make the transcript unavailable.
    return null;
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
      .prepare("INSERT OR IGNORE INTO worker_report_messages VALUES(?,?,?,?,?)")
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

/** Recover an admission prefix from its first projection, preserving the original wire bytes. */
function originalQueueAdmissionText(
  database: DatabaseSync,
  key: readonly [string, string],
  report: ReportDelivery,
): string | undefined {
  const first = database
    .prepare(
      "SELECT fingerprint,report_ids FROM worker_report_messages WHERE session_id=? AND proof_type='request' AND proof_id=? ORDER BY rowid LIMIT 1",
    )
    .get(...key);
  if (typeof first?.fingerprint !== "string" || typeof first.report_ids !== "string") return;
  const members: unknown = JSON.parse(first.report_ids);
  const expected = report.verifyTarget?.reportIds ?? [report.reportId];
  if (!Array.isArray(members) || new Set(expected).size !== expected.length) return;
  if (
    first.fingerprint === fingerprint(report.text) &&
    ((!members.length && expected.length === 1 && report.reportId === key[1]) ||
      isDeepStrictEqual(members, expected))
  )
    return report.text;
  if (
    !members.length ||
    members.length >= expected.length ||
    !isDeepStrictEqual(members, expected.slice(0, members.length))
  )
    return;
  return uniqueReportPrefix(report.text, first.fingerprint);
}

function uniqueReportPrefix(text: string, expectedDigest: string): string | undefined {
  // Coalescing joins raw inputs with two LF bytes. The projection hashes normalized, trimmed
  // text. Advance that digest once through the batch and reject ambiguous original boundaries.
  // The serial control decoder bounds the full input before it can become a report batch.
  if (text.length > 64 * 1024) return;
  const hash = createHash("sha256");
  const start = text.length - text.trimStart().length;
  let written = start;
  let boundary: number | undefined;
  for (const whitespace of text.matchAll(/\s+/g)) {
    const separator = whitespace[0].indexOf("\n\n");
    if (separator < 0 || whitespace.index < written) continue;
    hash.update(text.slice(written, whitespace.index).replaceAll("\r\n", "\n"));
    written = whitespace.index;
    if (hash.copy().digest("hex") !== expectedDigest) continue;
    if (boundary !== undefined || whitespace[0].indexOf("\n\n", separator + 1) !== -1) return;
    boundary = whitespace.index + separator;
  }
  return boundary === undefined ? undefined : text.slice(0, boundary);
}

export function originalWorkerReportQueueText(
  database: DatabaseSync,
  sessionId: string,
  requestId: string,
  report: ReportDelivery,
  role: "exact" | "edit-tail" | "queue-ancestor",
  submission: Record<string, unknown> | undefined,
  workspaceId: unknown,
): string | undefined {
  if (role === "exact") return report.text;
  try {
    if (role === "queue-ancestor")
      return originalQueueAdmissionText(database, [sessionId, requestId], report);
    if (
      typeof workspaceId !== "string" ||
      !workspaceId ||
      typeof submission?.id !== "string" ||
      typeof submission.requestId !== "string" ||
      submission.clientUserMessageId !== requestId
    )
      return;
    const key = serialQueueKey(sessionId, {
      workspaceId,
      agent: "antigravity",
      nativeId: sessionId,
    });
    const stored = database
      .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
      .get(key);
    const state = readQueueFact(typeof stored?.record === "string" ? stored.record : null);
    if (state?.version !== 1 || !Array.isArray(state.work)) return;
    const owners = state.work.map(queueFact).filter((entry) => entry?.id === submission.id);
    const owner = owners.length === 1 && owners[0];
    if (
      !owner ||
      owner.kind !== "queue" ||
      typeof owner.originRequestId !== "string" ||
      owner.requestId !== submission.requestId ||
      typeof owner.input !== "string"
    )
      return;

    const exactMembers = database.prepare(
      "SELECT report_ids FROM worker_report_messages WHERE session_id=? AND proof_type='request' AND proof_id=? AND fingerprint=?",
    );
    const currentBody = owner.input;
    const current = exactMembers.get(sessionId, owner.originRequestId, fingerprint(currentBody));
    const currentIds: unknown =
      typeof current?.report_ids === "string" && JSON.parse(current.report_ids);
    const merged = database
      .prepare(
        "SELECT fingerprint,report_ids FROM worker_report_messages WHERE session_id=? AND proof_type='request' AND proof_id=? AND fingerprint<>? ORDER BY rowid LIMIT 1",
      )
      .get(sessionId, requestId, fingerprint(report.text));
    const originalIds: unknown =
      typeof merged?.report_ids === "string" && JSON.parse(merged.report_ids);
    const expected = report.verifyTarget?.reportIds ?? [report.reportId];
    if (
      !Array.isArray(currentIds) ||
      !Array.isArray(originalIds) ||
      new Set(currentIds).size !== currentIds.length ||
      currentIds.some((id) => typeof id !== "string" || !id) ||
      originalIds.length <= expected.length ||
      !isDeepStrictEqual(originalIds.slice(-expected.length), expected) ||
      !isDeepStrictEqual(currentIds.slice(0, originalIds.length), originalIds) ||
      typeof merged?.fingerprint !== "string"
    )
      return;
    // A later merge can extend the same item. The original request's first full projection
    // fixes its prefix even when its report is no longer the tail of the current item.
    const originalBody =
      owner.originRequestId === requestId && currentIds.length === originalIds.length
        ? currentBody
        : uniqueReportPrefix(currentBody, merged.fingerprint);
    if (
      originalBody?.endsWith(`\n\n${report.text}`) &&
      fingerprint(originalBody) === merged.fingerprint
    )
      return originalBody;
  } catch {
    // Partial or corrupt source evidence cannot establish the original queue command.
  }
}

/** Compare an activation attempt to its original report body inside the same ledger snapshot. */
export function workerReportAttemptProof(
  database: DatabaseSync,
  sessionId: string,
  requestId: string,
  report: ReportDelivery,
  role: "exact" | "edit-tail" | "queue-ancestor" = "exact",
): "missing" | "matches" | "conflict" {
  if (!hasWorkerReportRequest(database, sessionId, requestId)) return "missing";
  const exact = database.prepare(
    "SELECT report_ids FROM worker_report_messages WHERE session_id=? AND proof_type='request' AND proof_id=? AND fingerprint=?",
  );
  const key = [sessionId, requestId] as const;
  try {
    const row = exact.get(...key, fingerprint(report.text));
    const ids: unknown = typeof row?.report_ids === "string" && JSON.parse(row.report_ids);
    if (Array.isArray(ids)) {
      const expected = report.verifyTarget?.reportIds ?? [report.reportId];
      // An empty view can prove an unaliased body, but cannot identify a transferred alias.
      const plain = !report.verifyTarget || report.verifyTarget.requestId === report.reportId;
      if (
        role !== "edit-tail" &&
        ((!ids.length && expected.length === 1 && plain) || isDeepStrictEqual(ids, expected))
      )
        return "matches";
      // A queue edit keeps an own-body proof and atomically copies the exact merged
      // body under the edit's request. Require the own IDs to be a strict tail.
      if (role === "edit-tail" && isDeepStrictEqual(ids, expected)) {
        const merged = database
          .prepare(
            "SELECT report_ids FROM worker_report_messages WHERE session_id=? AND proof_type='request' AND proof_id=? AND fingerprint<>? ORDER BY rowid LIMIT 1",
          )
          .get(...key, fingerprint(report.text));
        if (typeof merged?.report_ids === "string") {
          const all: unknown = JSON.parse(merged.report_ids);
          if (
            Array.isArray(all) &&
            all.length > ids.length &&
            new Set(all).size === all.length &&
            all.every((id) => typeof id === "string") &&
            isDeepStrictEqual(all.slice(-ids.length), ids)
          )
            return "matches";
        }
      }
    }
    if (
      role === "queue-ancestor" &&
      originalQueueAdmissionText(database, key, report) !== undefined
    )
      return "matches";
  } catch {
    // Damaged existing proof cannot be substituted with the older missing-proof format.
  }
  return "conflict";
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

/** Return native message anchors associated with one exact managed request. */
export function readWorkerReportNativeMessageIds(
  dataDir: string,
  sessionId: string,
  requestId: string,
): string[] {
  try {
    return (
      withManagedLedgerReader(dataDir, (database) => {
        const row = database
          .prepare(
            "SELECT report_ids FROM worker_report_messages WHERE session_id=? AND proof_type='request' AND proof_id=?",
          )
          .get(sessionId, requestId) as { report_ids?: string } | undefined;
        if (typeof row?.report_ids !== "string") return [];
        const native = database
          .prepare(
            "SELECT proof_id FROM worker_report_messages WHERE session_id=? AND proof_type='native-message' AND report_ids=?",
          )
          .all(sessionId, row.report_ids) as Array<{ proof_id: string }>;
        return native.map(({ proof_id }) => proof_id);
      }) ?? []
    );
  } catch {
    return [];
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
  const emptyView = database.prepare(
    "INSERT OR IGNORE INTO worker_report_deliveries VALUES(?,?,?)",
  );
  for (const id of ids) {
    copy.run(target, source, id);
    emptyView.run(
      target,
      id,
      JSON.stringify({
        reportId: id,
        parts: id === report.reportId ? (report.parts ?? []).flatMap(({ meta }) => meta ?? []) : [],
      }),
    );
  }
  bindWorkerReportMessageInTransaction(
    database,
    target,
    { type: "request", id: requestId },
    ids,
    report.text,
  );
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
        if (typeof row?.view !== "string") return [];
        const view: unknown = JSON.parse(row.view);
        if (!item(view) || view.reportId !== report.reportId || !Array.isArray(view.parts))
          return [];
        const bound = ids ?? [report.reportId];
        if (
          !view.parts.length ||
          isDeepStrictEqual(
            view.parts,
            parts.map(({ meta }) => meta),
          )
        )
          return bound;
        // A verified first attempt may have ordered the body without moving
        // scheduler segments. Require both exact metadata and that same body.
        const pending = new Map(parts.map((part) => [part.meta?.eventId, part]));
        const texts: string[] = [];
        if (pending.size !== parts.length) return [];
        for (const meta of view.parts as WorkerReportPart[]) {
          const part = meta?.eventId && pending.get(meta.eventId);
          if (!part || !isDeepStrictEqual(part.meta, meta)) return [];
          pending.delete(meta.eventId);
          texts.push(part.text);
        }
        return !pending.size && texts.join("\n\n") === report.text ? bound : [];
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
  if (typeof staged?.view !== "string") return;
  let original: WorkerReportPart[] = [];
  try {
    const view: unknown = JSON.parse(staged.view);
    if (item(view) && view.reportId === report.reportId && Array.isArray(view.parts))
      original = view.parts;
  } catch {
    // A damaged projection can only fall back to native text.
  }
  const remaining = report.parts.flatMap(({ meta }) => meta ?? []);
  if (remaining.length === report.parts.length && isDeepStrictEqual(remaining, original)) return;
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
  const verified =
    report.parts.map(({ text }) => text).join("\n\n") === report.text &&
    report.parts.every(({ meta, sourceLaneIds }) => {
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
  // Keep the batch identity and all receipts and fingerprints. An empty view
  // still identifies a report for queue authorization, but carries no card.
  database
    .prepare("UPDATE worker_report_deliveries SET view=? WHERE session_id=? AND report_id=?")
    .run(JSON.stringify({ reportId: report.reportId, parts: verified ? remaining : [] }), ...key);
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
            const view = collectView(database, sessionId, JSON.parse(matched.report_ids));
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

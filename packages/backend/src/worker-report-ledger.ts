import { authorizeQueueEvidenceWrite } from "./sessions/queue-evidence-commit";
import { readWorkerReportTurnSources, workerTurnReportId } from "./orchestration-turn-sources";
import { isDeepStrictEqual } from "node:util";
import type { Lead } from "./orchestration-registry";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { WorkerReportPart, WorkerReportView } from "@agentkib/runtime-protocol";
import { openManagedLedger, withManagedLedgerReader } from "./managed-ledger";
import type { ReportDelivery } from "./report-delivery";
import { quitReportBatchText } from "./orchestration/quit-report-batch";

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
  );
  CREATE TABLE IF NOT EXISTS worker_report_lane_bindings (
    session_id TEXT NOT NULL, report_id TEXT NOT NULL, lane_id TEXT NOT NULL,
    PRIMARY KEY(session_id, report_id, lane_id)
  );
  CREATE TABLE IF NOT EXISTS worker_report_message_lanes (
    session_id TEXT NOT NULL, proof_type TEXT NOT NULL, proof_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL, lane_id TEXT NOT NULL,
    PRIMARY KEY(session_id, proof_type, proof_id, fingerprint, lane_id)
  );`;

function laneIdsFromDelivery(delivery: Pick<ReportDelivery, "sourceLaneIds">): string[] {
  const ids = [...new Set(delivery.sourceLaneIds ?? [])];
  return ids.filter((id): id is string => typeof id === "string" && id.length > 0);
}

function reportLaneIds(
  database: DatabaseSync,
  sessionId: string,
  reportIds: readonly string[],
): string[] | null | undefined {
  if (!reportIds.length) return [];
  const rows = database
    .prepare(
      `SELECT lane_id FROM worker_report_lane_bindings
       WHERE session_id=? AND report_id IN (${reportIds.map(() => "?").join(",")})`,
    )
    .all(sessionId, ...reportIds) as Array<{ lane_id?: unknown }>;
  if (!rows.length) return null;
  if (rows.some(({ lane_id }) => typeof lane_id !== "string" || !lane_id)) return;
  return [...new Set(rows.map(({ lane_id }) => String(lane_id)))];
}

function bindReportLanes(
  database: DatabaseSync,
  sessionId: string,
  reportId: string,
  laneIds: readonly string[],
): boolean {
  if (!laneIds.length || laneIds.some((id) => !id)) return false;
  try {
    const insert = database.prepare(
      "INSERT OR IGNORE INTO worker_report_lane_bindings(session_id,report_id,lane_id) VALUES(?,?,?)",
    );
    for (const laneId of laneIds) insert.run(sessionId, reportId, laneId);
    return true;
  } catch {
    return false;
  }
}

const fingerprint = (text: string) =>
  createHash("sha256").update(text.replaceAll("\r\n", "\n").trim()).digest("hex");

const item = (value: unknown): value is Item =>
  !!value && typeof value === "object" && !Array.isArray(value);

function viewHasWorkerPart(value: unknown): boolean {
  return (
    item(value) &&
    Array.isArray(value.parts) &&
    value.parts.some((part: unknown) => item(part) && typeof part.workerSessionId === "string")
  );
}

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
  laneIds = laneIdsFromDelivery(delivery),
): boolean {
  const parts = delivery.parts?.every(({ meta }) => meta) ? delivery.parts : undefined;
  // The request proof is needed for transfer even when there is no structured report card.
  const view: WorkerReportView = {
    reportId: delivery.reportId,
    parts: parts?.map(({ meta }) => meta!) ?? [],
    ...((quitReportBatchText(parts) ?? parts?.map(({ text }) => text).join("\n\n")) !==
    delivery.text
      ? { omittedDetails: true }
      : {}),
  };
  const saved = write(dataDir, (database) => {
    database.exec(TABLES);
    if (delivery.sourceLaneIds?.length && !laneIds.length) return false;
    authorizeQueueEvidenceWrite("retain", sessionId, sessionId, [delivery.reportId, view]);
    database
      .prepare("INSERT OR IGNORE INTO worker_report_deliveries VALUES(?,?,?)")
      .run(sessionId, delivery.reportId, JSON.stringify(view));
    if (laneIds.length && !bindReportLanes(database, sessionId, delivery.reportId, laneIds))
      return false;
    return true;
  });
  return saved === true;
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
              "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('worker_report_deliveries','worker_report_messages','worker_report_lane_bindings','worker_report_message_lanes')",
            )
            .all() as Array<{ name: string }>
        ).map(({ name }) => name),
      );
      if (!tables.size) return null;
      const parts: string[] = [];
      for (const table of [
        "worker_report_deliveries",
        "worker_report_messages",
        "worker_report_lane_bindings",
        "worker_report_message_lanes",
      ]) {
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

/** Reuse the recorded report kinds when the transport considers appending to a pending row. */
export function workerReportAllowsMergeInTransaction(
  database: DatabaseSync,
  sessionId: string,
  ids: readonly string[],
  text: string,
): boolean {
  if (!text.startsWith("[AgentKib report] ")) return true;
  if (!ids.length) return false;
  try {
    const read = database.prepare(
      "SELECT view FROM worker_report_deliveries WHERE session_id=? AND report_id=?",
    );
    return ids.every((id) => {
      const row = read.get(sessionId, id);
      if (typeof row?.view !== "string") return false;
      const view: unknown = JSON.parse(row.view);
      return (
        item(view) &&
        view.reportId === id &&
        Array.isArray(view.parts) &&
        view.parts.length > 0 &&
        view.parts.every(
          (part: unknown) =>
            item(part) &&
            typeof part.kind === "string" &&
            part.kind !== "interrupted-by-quit" &&
            part.kind !== "usage-limit",
        )
      );
    });
  } catch {
    return false;
  }
}

export function workerReportAllowsMerge(
  dataDir: string,
  sessionId: string,
  ids: readonly string[],
  text: string,
): boolean {
  if (!text.startsWith("[AgentKib report] ")) return true;
  try {
    return (
      withManagedLedgerReader(
        dataDir,
        (database) => workerReportAllowsMergeInTransaction(database, sessionId, ids, text),
        "no-wait",
      ) === true
    );
  } catch {
    return false;
  }
}

/* write-port: worker-report-retain */
export function bindWorkerReportMessageInTransaction(
  database: DatabaseSync,
  sessionId: string,
  proof: WorkerReportProof,
  reportIds: readonly string[],
  text: string,
  laneIds?: readonly string[] | null,
): boolean {
  // Empty means a report with no reliable card. Its request still needs
  // queue authorization, but must never resolve to another delivery's view.
  if (!reportIds.length && proof.type !== "request") return false;
  if (!proof.id || reportIds.some((id) => !id) || new Set(reportIds).size !== reportIds.length)
    return false;
  try {
    database.exec(TABLES);
    const boundLanes = reportIds.length
      ? reportLaneIds(database, sessionId, reportIds)
      : laneIds?.length
        ? [...laneIds]
        : [];
    if (
      laneIds !== undefined &&
      (!laneIds?.length ||
        boundLanes === null ||
        boundLanes === undefined ||
        [...new Set(laneIds)].some((id) => !boundLanes.includes(id)))
    ) {
      return false;
    }
    if (boundLanes === undefined) return false;
    const count = database.prepare(
      "SELECT 1 FROM worker_report_deliveries WHERE session_id=? AND report_id=?",
    );
    if (!reportIds.every((id) => count.get(sessionId, id))) return false;
    authorizeQueueEvidenceWrite("retain", sessionId, sessionId, [
      proof,
      reportIds,
      fingerprint(text),
    ]);
    database
      .prepare("INSERT OR IGNORE INTO worker_report_messages VALUES(?,?,?,?,?)")
      .run(sessionId, proof.type, proof.id, fingerprint(text), JSON.stringify(reportIds));
    const messageLanes = laneIds?.length ? [...new Set(laneIds)] : boundLanes;
    if (messageLanes?.length) {
      const insertLane = database.prepare(
        "INSERT OR IGNORE INTO worker_report_message_lanes VALUES(?,?,?,?,?)",
      );
      for (const boundLane of messageLanes)
        insertLane.run(sessionId, proof.type, proof.id, fingerprint(text), boundLane);
    }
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
  laneIds?: readonly string[] | null,
): boolean {
  return (
    write(dataDir, (database) =>
      bindWorkerReportMessageInTransaction(database, sessionId, proof, reportIds, text, laneIds),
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
    authorizeQueueEvidenceWrite("retain", sessionId, sessionId, [
      sourceRequestId,
      targetRequestId,
      fingerprint(text),
    ]);
    database
      .prepare(
        `INSERT OR IGNORE INTO worker_report_messages
         SELECT session_id,proof_type,?,fingerprint,report_ids FROM worker_report_messages
         WHERE session_id=? AND proof_type='request' AND proof_id=? AND fingerprint=?`,
      )
      .run(targetRequestId, sessionId, sourceRequestId, fingerprint(text));
    database
      .prepare(
        `INSERT OR IGNORE INTO worker_report_message_lanes
         SELECT session_id,proof_type,?,fingerprint,lane_id FROM worker_report_message_lanes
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
  laneIds?: readonly string[] | null,
): void {
  write(dataDir, (database) => {
    const row = database
      .prepare(
        "SELECT report_ids FROM worker_report_messages WHERE session_id=? AND proof_type='request' AND proof_id=? AND fingerprint=?",
      )
      .get(sessionId, requestId, fingerprint(previous)) as { report_ids: string } | undefined;
    if (!row) return;
    const ids = JSON.parse(row.report_ids) as string[];
    const lanes = database
      .prepare(
        "SELECT lane_id FROM worker_report_message_lanes WHERE session_id=? AND proof_type='request' AND proof_id=? AND fingerprint=?",
      )
      .all(sessionId, requestId, fingerprint(previous)) as Array<{ lane_id?: unknown }>;
    bindWorkerReportMessageInTransaction(
      database,
      sessionId,
      { type: "request", id: requestId },
      // A partial card would hide the unverified portion of the message.
      ids.length && reportIds.length ? [...ids, ...reportIds] : [],
      text,
      laneIds !== undefined
        ? laneIds
        : lanes.length
          ? lanes.flatMap(({ lane_id }) => (typeof lane_id === "string" ? [lane_id] : []))
          : undefined,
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
    write(dataDir, (database) => {
      authorizeQueueEvidenceWrite("retain", sessionId, sessionId, [proof, requestId]);
      const inserted = database
        .prepare(
          "INSERT OR IGNORE INTO worker_report_messages SELECT session_id,?,?,fingerprint,report_ids FROM worker_report_messages WHERE session_id=? AND proof_type='request' AND proof_id=?",
        )
        .run(proof.type, proof.id, sessionId, requestId).changes;
      database
        .prepare(
          "INSERT OR IGNORE INTO worker_report_message_lanes SELECT session_id,?,?,fingerprint,lane_id FROM worker_report_message_lanes WHERE session_id=? AND proof_type='request' AND proof_id=?",
        )
        .run(proof.type, proof.id, sessionId, requestId);
      return inserted;
    }),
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

/** Compare an activation attempt to its original report body inside the same ledger snapshot. */
export function hasStagedReportView(database: DatabaseSync, sessionId: string, reportId: string) {
  if (!database.prepare("SELECT 1 FROM sqlite_schema WHERE name='worker_report_deliveries'").get())
    return false;
  const row = database
    .prepare("SELECT view FROM worker_report_deliveries WHERE session_id=? AND report_id=?")
    .get(sessionId, reportId) as { view?: unknown } | undefined;
  if (typeof row?.view !== "string") return false;
  try {
    const view = JSON.parse(row.view);
    return !viewHasWorkerPart(view) || reportLaneIds(database, sessionId, [reportId]) !== undefined;
  } catch {
    return false;
  }
}

export function workerReportAttemptProof(
  database: DatabaseSync,
  sessionId: string,
  requestId: string,
  report: ReportDelivery,
  requireExactMembers = false,
): "missing" | "matches" | "conflict" {
  if (!hasWorkerReportRequest(database, sessionId, requestId)) return "missing";
  const exact = database.prepare(
    "SELECT report_ids FROM worker_report_messages WHERE session_id=? AND proof_type='request' AND proof_id=? AND fingerprint=?",
  );
  const expectedLanes = laneIdsFromDelivery(report);
  const key = [sessionId, requestId] as const;
  try {
    if (
      requireExactMembers &&
      database
        .prepare(
          "SELECT 1 FROM worker_report_messages WHERE session_id=? AND proof_type='request' AND proof_id=? LIMIT 1 OFFSET 1",
        )
        .get(...key)
    )
      return "conflict";
    const row = exact.get(...key, fingerprint(report.text));
    const lanes = database
      .prepare(
        "SELECT lane_id FROM worker_report_message_lanes WHERE session_id=? AND proof_type='request' AND proof_id=? AND fingerprint=?",
      )
      .all(...key, fingerprint(report.text)) as Array<{ lane_id?: unknown }>;
    const storedLanes = lanes.map(({ lane_id }) => lane_id);
    if (
      expectedLanes.length &&
      (storedLanes.length !== expectedLanes.length ||
        expectedLanes.some((id) => !storedLanes.includes(id)))
    )
      return "conflict";
    if (storedLanes.some((laneId) => typeof laneId !== "string")) return "conflict";
    const ids: unknown = typeof row?.report_ids === "string" && JSON.parse(row.report_ids);
    if (Array.isArray(ids)) {
      const expected = report.verifyTarget?.reportIds ?? [report.reportId];
      // An empty view can prove an unaliased body, but cannot identify a transferred alias.
      const plain = !report.verifyTarget || report.verifyTarget.requestId === report.reportId;
      if (
        (!requireExactMembers && !ids.length && expected.length === 1 && plain) ||
        isDeepStrictEqual(ids, expected)
      )
        return "matches";
    }
  } catch {
    // Damaged existing proof cannot be substituted with the older missing-proof format.
  }
  return "conflict";
}

export function readWorkerReportRequestMembers(
  database: DatabaseSync,
  sessionId: string,
  requestId: string,
  text: string,
  exact = false,
): readonly string[] | undefined {
  if (!database.prepare("SELECT 1 FROM sqlite_schema WHERE name='worker_report_messages'").get())
    return;
  const rows = database
    .prepare(
      `SELECT fingerprint,report_ids FROM worker_report_messages
       WHERE session_id=? AND proof_type='request' AND proof_id=?${exact ? " LIMIT 2" : " AND fingerprint=?"}`,
    )
    .all(...(exact ? [sessionId, requestId] : [sessionId, requestId, fingerprint(text)]));
  const row = rows.length === 1 ? rows[0] : undefined;
  if (row?.fingerprint !== fingerprint(text) || typeof row.report_ids !== "string") return;
  try {
    const ids: unknown = JSON.parse(row.report_ids);
    if (
      Array.isArray(ids) &&
      ids.every((id): id is string => typeof id === "string" && id.length > 0) &&
      new Set(ids).size === ids.length &&
      ids.every((id) => hasStagedReportView(database, sessionId, id))
    )
      return ids;
  } catch {
    // Damaged members cannot prove custody of the report.
  }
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
    authorizeQueueEvidenceWrite("retain", target, target, [source, id, requestId]);
    copy.run(target, source, id);
    const empty = JSON.stringify({
      reportId: id,
      parts: id === report.reportId ? (report.parts ?? []).flatMap(({ meta }) => meta ?? []) : [],
    });
    authorizeQueueEvidenceWrite("retain", target, target, [id, requestId, empty]);
    emptyView.run(target, id, empty);
    const laneIds = reportLaneIds(database, source, [id]);
    if (laneIds?.length) bindReportLanes(database, target, id, laneIds);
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
  if (!database.isTransaction) throw new Error("control-outcome-unconfirmed");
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
  const nextView = JSON.stringify({ reportId: report.reportId, parts: verified ? remaining : [] });
  authorizeQueueEvidenceWrite("retain", lead.sessionId, lead.sessionId, [
    lead.createdAt,
    lead.revision,
    requestId,
    report.reportId,
    staged.view,
    nextView,
  ]);
  database
    .prepare(
      "UPDATE worker_report_deliveries SET view=? WHERE session_id=? AND report_id=? AND view=?",
    )
    .run(nextView, ...key, staged.view);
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
    if (viewHasWorkerPart(view) && reportLaneIds(database, sessionId, [id]) === undefined) return;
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

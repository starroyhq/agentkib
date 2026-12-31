import type { DatabaseSync } from "node:sqlite";
import { beginManagedLedgerWrite, withManagedLedgerReader } from "../managed-ledger";
import type { EffectSourceCheck } from "../managed/effect-permission";
import { stageEffectPermission } from "../managed/managed-write-epoch";
import { withdrawWorkerQueue } from "../sessions/worker-queue-withdrawal";
import type { Lane, Lead } from "../orchestration-registry";
import type { WorkerReview } from "./model";
import { hasCurrentReviewAttempt } from "./state";

const MAX_ACTIVE_REVIEWS = 16;
const MAX_ARCHIVED_REVIEWS = 50;
const ARCHIVE_AGE_MS = 7 * 24 * 60 * 60_000;

const UNREPORTED = `finished_at IS NOT NULL
  AND json_type(record, '$.terminalReport') IS 'object'
  AND json_type(record, '$.terminalReport.delivered') IS NOT 'true'`;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS orchestration_worker_reviews (
    lead_id TEXT NOT NULL REFERENCES orchestration_leads(session_id) ON DELETE CASCADE,
    exchange TEXT NOT NULL,
    revision INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    finished_at INTEGER,
    record TEXT NOT NULL,
    PRIMARY KEY (lead_id, exchange)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS orchestration_worker_reviews_active
    ON orchestration_worker_reviews (lead_id, updated_at, exchange) WHERE finished_at IS NULL;
  CREATE INDEX IF NOT EXISTS orchestration_worker_reviews_archive
    ON orchestration_worker_reviews (lead_id, finished_at DESC, exchange DESC)
    WHERE finished_at IS NOT NULL;
  CREATE INDEX IF NOT EXISTS orchestration_worker_reviews_unreported
    ON orchestration_worker_reviews (finished_at, lead_id, exchange) WHERE ${UNREPORTED};
`;

type Row = { record: string };

function readReview(row: Row): WorkerReview {
  return JSON.parse(row.record) as WorkerReview;
}

/** A review may reuse its UUID after a refusal that never reached the Provider ledger. */
export function reviewDispatchUnsettled(
  dataDir: string,
  lead: Lead,
  lane: Lane,
  requestId: string,
): boolean {
  try {
    return (
      withManagedLedgerReader(
        dataDir,
        (db) => {
          if (!WorkerReviewLedger.exists(db)) return false;
          return (
            db
              .prepare(`SELECT 1 FROM orchestration_worker_reviews
        WHERE lead_id=? AND json_extract(record, '$.delivery.requestId')=?
          AND json_extract(record, '$.delivery.deviceId')=?
          AND json_extract(record, '$.delivery.status') IN ('dispatching','unknown')
          AND json_extract(record, '$.participants.' || json_extract(record, '$.waitingFor') || '.laneId')=?
        LIMIT 1`)
              .get(lead.sessionId, requestId, lead.deviceId, lane.id) !== undefined
          );
        },
        "no-wait",
      ) ?? true
    );
  } catch {
    return true;
  }
}

/** The caller owns the managed ledger connection and initializes the lead registry. */
export class WorkerReviewLedger {
  constructor(private readonly database: DatabaseSync) {
    if (!WorkerReviewLedger.exists(database)) this.#write(() => database.exec(SCHEMA));
  }

  static exists(database: DatabaseSync): boolean {
    return !!database
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='orchestration_worker_reviews'",
      )
      .get();
  }

  create(review: WorkerReview, assertSource?: EffectSourceCheck): boolean {
    if (review.finishedAt !== undefined) return false;
    return this.#write(() => {
      const insert = this.database
        .prepare(`INSERT INTO orchestration_worker_reviews (lead_id, exchange, revision, updated_at, record)
          SELECT ?, ?, ?, ?, ?
          WHERE EXISTS (SELECT 1 FROM orchestration_leads WHERE session_id = ?)
          AND (SELECT count(*) FROM orchestration_worker_reviews WHERE lead_id = ? AND finished_at IS NULL) < ?
          ON CONFLICT (lead_id, exchange) DO NOTHING`);
      const record = JSON.stringify(review);
      if (assertSource) stageEffectPermission(this.database, assertSource);
      const written = insert.run(
        review.leadId,
        review.exchange,
        review.revision,
        review.updatedAt,
        record,
        review.leadId,
        review.leadId,
        MAX_ACTIVE_REVIEWS,
      );
      return Number(written.changes) === 1;
    });
  }

  get(leadId: string, exchange: string): WorkerReview | undefined {
    const row = this.database
      .prepare("SELECT record FROM orchestration_worker_reviews WHERE lead_id = ? AND exchange = ?")
      .get(leadId, exchange) as Row | undefined;
    return row && readReview(row);
  }

  active(leadId?: string): WorkerReview[] {
    const rows = this.database
      .prepare(`SELECT record FROM orchestration_worker_reviews
        WHERE finished_at IS NULL${leadId === undefined ? "" : " AND lead_id = ?"}
        ORDER BY updated_at, lead_id, exchange`)
      .all(...(leadId === undefined ? [] : [leadId])) as Row[];
    return rows.map(readReview);
  }

  unreported(): WorkerReview[] {
    const rows = this.database
      .prepare(`SELECT record FROM orchestration_worker_reviews WHERE ${UNREPORTED}
        ORDER BY finished_at, lead_id, exchange`)
      .all() as Row[];
    return rows.map(readReview);
  }

  /** Persist the conclusion, state and next delivery together, before sending anything. */
  replace(
    previous: WorkerReview,
    next: WorkerReview,
    confirmReceipt?: (db: DatabaseSync) => boolean,
  ): boolean {
    if (
      previous.leadId !== next.leadId ||
      previous.exchange !== next.exchange ||
      next.revision !== previous.revision + 1 ||
      (previous.finishedAt !== undefined && previous.finishedAt !== next.finishedAt)
    )
      return false;
    return this.#write(() => {
      if (confirmReceipt) {
        const current = this.get(previous.leadId, previous.exchange);
        if (
          !current ||
          !hasCurrentReviewAttempt(current) ||
          current.delivery.requestId !== previous.delivery.requestId ||
          current.delivery.deviceId !== previous.delivery.deviceId ||
          !confirmReceipt(this.database)
        )
          return false;
      }
      if (
        previous.delivery.status === "pending" &&
        next.delivery.status === "dispatching" &&
        !this.#mayClaim(previous)
      )
        return false;
      const result = this.database
        .prepare(`UPDATE orchestration_worker_reviews
          SET revision = ?, updated_at = ?, finished_at = ?, record = ?
          WHERE lead_id = ? AND exchange = ? AND revision = ? AND finished_at IS ?`)
        .run(
          next.revision,
          next.updatedAt,
          next.finishedAt ?? null,
          JSON.stringify(next),
          previous.leadId,
          previous.exchange,
          previous.revision,
          previous.finishedAt ?? null,
        );
      if (result.changes && previous.finishedAt === undefined && next.finishedAt !== undefined) {
        const recipient = previous.participants[previous.waitingFor];
        withdrawWorkerQueue(
          this.database,
          previous.leadId,
          { id: recipient.laneId, sessionId: recipient.sessionId },
          { requestId: previous.delivery.requestId },
        );
        if (
          this.database
            .prepare(
              "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='orchestration_worker_tasks'",
            )
            .get()
        )
          this.database
            .prepare(
              `DELETE FROM orchestration_worker_tasks
               WHERE lead_id=? AND lane_id=? AND request_id=?
                 AND source='host-forwarded' AND turn_id IS NULL`,
            )
            .run(previous.leadId, recipient.laneId, previous.delivery.requestId);
      }
      return Number(result.changes) === 1;
    });
  }

  /** Serialize each recipient's review messages in the same write that claims a dispatch. */
  #mayClaim(review: WorkerReview): boolean {
    return (
      this.database
        .prepare(
          `SELECT 1 FROM orchestration_worker_reviews
        WHERE finished_at IS NULL AND (lead_id, exchange) <> (?, ?)
          AND json_extract(record, '$.participants.' || json_extract(record, '$.waitingFor') || '.sessionId') = ?
          AND (json_extract(record, '$.delivery.status') IN ('dispatching', 'unknown', 'queued', 'running')
            OR (json_extract(record, '$.createdAt'), lead_id, exchange) < (?, ?, ?))
        LIMIT 1`,
        )
        .get(
          review.leadId,
          review.exchange,
          review.participants[review.waitingFor].sessionId,
          review.createdAt,
          review.leadId,
          review.exchange,
        ) === undefined
    );
  }

  prune(now: number): void {
    this.#write(() => {
      this.database
        .prepare(`DELETE FROM orchestration_worker_reviews
          WHERE NOT (${UNREPORTED}) AND (finished_at < ? OR (lead_id, exchange) IN (
            SELECT lead_id, exchange FROM (
              SELECT lead_id, exchange,
                row_number() OVER (PARTITION BY lead_id ORDER BY finished_at DESC, exchange DESC) AS position
              FROM orchestration_worker_reviews WHERE finished_at IS NOT NULL AND NOT (${UNREPORTED})
            ) WHERE position > ?
          ))`)
        .run(now - ARCHIVE_AGE_MS, MAX_ARCHIVED_REVIEWS);
    });
  }

  #write<T>(write: () => T): T {
    // A completion and the ordinary report's durable turn keys share one transaction.
    if (this.database.isTransaction) return write();
    beginManagedLedgerWrite(this.database);
    try {
      const result = write();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.database.isTransaction) this.database.exec("ROLLBACK");
      throw error;
    }
  }
}

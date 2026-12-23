import type { DatabaseSync } from "node:sqlite";
import { beginSqliteWrite } from "../sqlite-lock-timing";
import { authorizeQueueEvidenceWrite } from "./queue-evidence-commit";

const retentionMs = 7 * 24 * 60 * 60 * 1_000;
const batchSize = 32;
const batchBytes = 2 * 1_024 * 1_024;
const largeFieldBytes = 4 * 1_024;
// Legacy acknowledgements can omit the outcome field and carry only the accepted boolean.
// Leave malformed, pending and inconclusive evidence available to reconciliation.
const settled = (row: string) => `CASE WHEN ${row}phase='resolved' AND json_valid(${row}result)
  THEN json_extract(${row}result,'$.reason') IS NOT 'control-outcome-unconfirmed' AND
    (COALESCE(json_extract(${row}result,'$.controlOutcome'), '') IN ('accepted','not-dispatched') OR
     (json_extract(${row}result,'$.controlOutcome') IS NULL AND (
       json_type(${row}result,'$.accepted') IN ('true','false') OR
       json_type(${row}result,'$.reconciled')='true'
     )))
  ELSE 0 END`;

// Compatibility: triggers assign receipt deadlines for older writers.
export function addManagedReceiptRetention(database: DatabaseSync): void {
  const deadline = `CAST(unixepoch('subsec') * 1000 AS INTEGER) + ${retentionMs}`;
  database.exec(`
    ALTER TABLE managed_commands ADD COLUMN prune_after INTEGER;
    CREATE INDEX managed_commands_prune_pending ON managed_commands(prune_after)
      WHERE prune_after IS NULL AND (${settled("")});
    CREATE INDEX managed_commands_prune_due ON managed_commands(prune_after) WHERE prune_after>0;
    CREATE TRIGGER managed_commands_prune_insert AFTER INSERT ON managed_commands
      WHEN ${settled("NEW.")}
      BEGIN UPDATE managed_commands SET prune_after=${deadline} WHERE request_id=NEW.request_id; END;
    CREATE TRIGGER managed_commands_prune_update AFTER UPDATE OF phase,result ON managed_commands
      WHEN NEW.prune_after IS OLD.prune_after AND (NEW.phase IS NOT OLD.phase OR NEW.result IS NOT OLD.result)
      BEGIN UPDATE managed_commands SET prune_after=CASE WHEN ${settled("NEW.")} THEN ${deadline} END
        WHERE request_id=NEW.request_id; END;
  `);
}

// These are payloads or convenience snapshots. Keep receipt binding, completion and
// writer proofs (including startupCleanup), hashes, queue IDs and original reason fields.
const payloadFields = ["input", "text", "content", "attachments", "payload"];
const resultPayloadFields = [...payloadFields, "live", "snapshot"];
function stripLargeFields(value: string | null, fields: readonly string[]): string | null {
  if (value === null || Buffer.byteLength(value) <= largeFieldBytes) return value;
  let receipt: unknown;
  try {
    receipt = JSON.parse(value);
  } catch {
    return value;
  }
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return value;
  const record = receipt as Record<string, unknown>;
  let changed = false;
  for (const field of fields) {
    if (!Object.hasOwn(record, field)) continue;
    if (Buffer.byteLength(JSON.stringify(record[field])) <= largeFieldBytes) continue;
    delete record[field];
    changed = true;
  }
  return changed ? JSON.stringify(record) : value;
}

const unaged = `prune_after IS NULL AND (${settled("")})`;
const overdue = `prune_after>0 AND prune_after<? AND (${settled("")})`;

export function ageManagedReceipts(database: DatabaseSync, now: number): number {
  if (
    !database.prepare(`SELECT 1 FROM managed_commands WHERE ${unaged} LIMIT 1`).get() &&
    !database.prepare(`SELECT 1 FROM managed_commands WHERE ${overdue} LIMIT 1`).get(now)
  )
    return 0;

  beginSqliteWrite(database, "managed-ledger");
  try {
    // Rows that predate the migration have no trustworthy age. Start a full retention
    // period when the cleanup first observes each of them.
    database
      .prepare(`UPDATE managed_commands SET prune_after=? WHERE rowid IN (
      SELECT rowid FROM managed_commands WHERE ${unaged} LIMIT ?
    )`)
      .run(now + retentionMs, batchSize);

    const rows = database
      .prepare(`SELECT request_id FROM managed_commands
      WHERE ${overdue} ORDER BY prune_after LIMIT ?`)
      .all(now, batchSize) as { request_id: string }[];
    const read = database.prepare(
      `SELECT request_id,evidence,result,prune_after FROM managed_commands
       WHERE request_id=? AND ${overdue}`,
    );
    const update = database.prepare(
      `UPDATE managed_commands SET evidence=?,result=?,prune_after=0
       WHERE request_id=? AND evidence IS ? AND result IS ? AND prune_after=?`,
    );
    let bytes = 0;
    let processed = 0;
    for (const { request_id } of rows) {
      const row = read.get(request_id, now) as
        | {
            request_id: string;
            evidence: string | null;
            result: string;
            prune_after: number;
          }
        | undefined;
      if (!row) continue;
      const evidence = stripLargeFields(row.evidence, payloadFields);
      const result = stripLargeFields(row.result, resultPayloadFields);
      authorizeQueueEvidenceWrite("retain", request_id, row.request_id, [
        row,
        evidence,
        result,
        now,
      ]);
      if (
        update.run(evidence, result, request_id, row.evidence, row.result, row.prune_after)
          .changes !== 1
      )
        throw new Error("control-outcome-unconfirmed");
      processed++;
      bytes += Buffer.byteLength(row.evidence ?? "") + Buffer.byteLength(row.result);
      if (bytes >= batchBytes) break;
    }
    database.exec("COMMIT");
    return processed;
  } catch (error) {
    if (database.isTransaction) database.exec("ROLLBACK");
    throw error;
  }
}

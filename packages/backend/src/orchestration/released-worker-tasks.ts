import type { DatabaseSync } from "node:sqlite";
import {
  beginManagedLedgerWrite,
  openManagedLedger,
  withManagedLedgerReader,
} from "../managed-ledger";
import { isAgyManagedProfileEvidence } from "../managed/submitted-intent-replay";
import { TASK_TERMINAL_PREFIX } from "../orchestration-worker-task-recovery";

const MAX_RELEASED_TASKS_PER_SESSION = 200;

export function hasReleasedWorkerTasks(db: DatabaseSync): boolean {
  return !!db
    .prepare("SELECT 1 FROM sqlite_schema WHERE name='orchestration_released_worker_tasks'")
    .get();
}

/** Preserve request and turn identity before the lead's task and alias rows are cascaded. */
export function retainReleasedWorkerTasks(
  db: DatabaseSync,
  leadId: string,
  laneId: string,
  sessionId: string,
) {
  db.exec(`CREATE TABLE IF NOT EXISTS orchestration_released_worker_tasks (
    session_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    turn_id TEXT,
    aliases TEXT NOT NULL,
    released_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, request_id)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS orchestration_released_worker_tasks_turn
    ON orchestration_released_worker_tasks(session_id, turn_id);
  CREATE TRIGGER IF NOT EXISTS orchestration_remove_unsent_released_task
    AFTER UPDATE OF result ON managed_commands
    WHEN NEW.phase='resolved' AND CASE WHEN json_valid(NEW.result)
      THEN json_extract(NEW.result,'$.controlOutcome')='not-dispatched' END
    BEGIN
      DELETE FROM orchestration_released_worker_tasks
        WHERE session_id=NEW.session_id AND request_id=NEW.request_id AND turn_id IS NULL;
    END;`);
  db.prepare(`INSERT OR IGNORE INTO orchestration_released_worker_tasks
    SELECT ?, task.request_id, task.turn_id, (
      SELECT json_group_array(alias) FROM orchestration_worker_turn_aliases
      WHERE lead_id=task.lead_id AND lane_id=task.lane_id AND turn_id=task.turn_id
    ), ? FROM orchestration_worker_tasks task
    LEFT JOIN managed_commands command ON command.request_id=task.request_id AND command.session_id=?
    WHERE task.lead_id=? AND task.lane_id=? AND (
      (task.turn_id IS NULL AND CASE WHEN json_valid(command.result)
        THEN json_extract(command.result,'$.controlOutcome') IS NOT 'not-dispatched'
        ELSE 1 END)
      OR (task.turn_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM orchestration_report_keys report
        WHERE report.lead_id=task.lead_id AND report.lane_id=task.lane_id AND (
          report.event_key IN (task.turn_id, ? || task.request_id) OR
          report.event_key IN (SELECT alias FROM orchestration_worker_turn_aliases
            WHERE lead_id=task.lead_id AND lane_id=task.lane_id AND turn_id=task.turn_id)
        )
      ))
    )`).run(sessionId, Date.now(), sessionId, leadId, laneId, TASK_TERMINAL_PREFIX);
  const trimmed = db
    .prepare(`DELETE FROM orchestration_released_worker_tasks
    WHERE session_id=? AND request_id IN (
      SELECT request_id FROM orchestration_released_worker_tasks WHERE session_id=?
      ORDER BY released_at DESC, request_id DESC LIMIT -1 OFFSET ?
    )`)
    .run(sessionId, sessionId, MAX_RELEASED_TASKS_PER_SESSION);
  return Number(trimmed.changes);
}

export function forgetReleasedWorkerSession(db: DatabaseSync, sessionId: string): void {
  if (hasReleasedWorkerTasks(db))
    db.prepare("DELETE FROM orchestration_released_worker_tasks WHERE session_id=?").run(sessionId);
}

/** A start can reach the host after release. Match the original request on the same session. */
export function bindReleasedWorkerTurn(
  dataDir: string,
  sessionId: string,
  requestId: string,
  turnId: string,
) {
  const previous = withManagedLedgerReader(dataDir, (db) =>
    hasReleasedWorkerTasks(db)
      ? db
          .prepare(
            "SELECT turn_id FROM orchestration_released_worker_tasks WHERE session_id=? AND request_id=?",
          )
          .get(sessionId, requestId)
      : undefined,
  );
  if (!previous) return false;
  if (previous.turn_id === null) {
    const db = openManagedLedger(dataDir, true)!;
    try {
      beginManagedLedgerWrite(db);
      db.prepare(`UPDATE orchestration_released_worker_tasks SET turn_id=?
        WHERE session_id=? AND request_id=? AND turn_id IS NULL`).run(turnId, sessionId, requestId);
      db.exec("COMMIT");
    } finally {
      db.close();
    }
  }
  return true;
}

/** A confirmed cut can finish while the originating lead is being released. */
export function withdrawReleasedQueueSubmission(
  db: DatabaseSync,
  sessionId: string,
  requestId: string,
  deviceId: string,
) {
  if (
    !hasReleasedWorkerTasks(db) ||
    !db
      .prepare(
        "SELECT 1 FROM orchestration_released_worker_tasks WHERE session_id=? AND request_id=? AND turn_id IS NULL",
      )
      .get(sessionId, requestId)
  )
    return false;
  const command = db
    .prepare("SELECT evidence FROM managed_commands WHERE session_id=? AND request_id=?")
    .get(sessionId, requestId) as { evidence: string | null } | undefined;
  try {
    if (command?.evidence && isAgyManagedProfileEvidence(JSON.parse(command.evidence)))
      return false;
  } catch {
    return false;
  }
  return (
    db
      .prepare(`UPDATE managed_commands SET phase='resolved',result=json_patch(COALESCE(result,'{}'),?)
    WHERE session_id=? AND request_id=? AND device_id=?`)
      .run(
        JSON.stringify({
          requestId,
          accepted: false,
          completed: false,
          controlOutcome: "not-dispatched",
          reason: "worker-removed",
          queuedSubmission: null,
        }),
        sessionId,
        requestId,
        deviceId,
      ).changes !== 0
  );
}

/** Match verified keys only. A provisional timestamp match can refer to another turn. */
export function isReleasedWorkerTurn(db: DatabaseSync, sessionId: string, keys: readonly string[]) {
  if (!keys.length || !hasReleasedWorkerTasks(db)) return false;
  const ids = JSON.stringify(keys);
  return !!db
    .prepare(`WITH observed(id) AS (SELECT value FROM json_each(?))
    SELECT 1 FROM orchestration_released_worker_tasks released
    LEFT JOIN managed_commands command ON command.request_id=released.request_id AND command.session_id=released.session_id
    WHERE released.session_id=? AND (
      released.turn_id IN observed OR released.request_id IN observed OR
      EXISTS(SELECT 1 FROM json_each(released.aliases) WHERE value IN observed) OR
      CASE WHEN json_valid(command.evidence)
        THEN command.phase IN ('dispatched','resolved') AND
          json_extract(command.evidence,'$.operation') IN ('send','steer','queue-add') AND
          json_extract(command.evidence,'$.nativeMessageId') IN observed END OR
      CASE WHEN command.phase='resolved' AND json_valid(command.result) AND json_valid(command.evidence)
        THEN json_extract(command.evidence,'$.operation') IN ('send','steer') AND
          json_type(command.result,'$.accepted')='true' AND
          json_extract(command.result,'$.turnId') IN observed END
    ) LIMIT 1`)
    .get(ids, sessionId);
}

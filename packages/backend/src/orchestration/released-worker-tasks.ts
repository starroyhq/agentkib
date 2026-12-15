import type { DatabaseSync } from "node:sqlite";
import {
  beginManagedLedgerWrite,
  openManagedLedger,
  withManagedLedgerReader,
} from "../managed-ledger";
import { TASK_TERMINAL_PREFIX } from "../orchestration-worker-task-recovery";

const MAX_RELEASED_TASKS_PER_SESSION = 200;

function hasReleasedTasks(db: DatabaseSync): boolean {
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
  assignment?: { workspaceId: string; leadCreatedAt: string },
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
  if (assignment) {
    // Reported tasks and the bounded released-task cache have a different lifetime
    // from upgrade evidence. Keep the original assignment and turn on its receipt.
    db.prepare(`UPDATE managed_commands SET evidence=json_set(evidence,'$.releasedWorkerAssignment',
      json_object('leadId', $lead, 'leadCreatedAt', $created,
        'laneId', $lane, 'turnId', (
          SELECT task.turn_id FROM orchestration_worker_tasks task
          WHERE lead_id=$lead AND lane_id=$lane AND request_id=managed_commands.request_id
        )))
      WHERE session_id=$session AND phase IN ('dispatched','resolved') AND json_valid(evidence)
        AND EXISTS (SELECT 1 FROM orchestration_worker_tasks task
          WHERE lead_id=$lead AND lane_id=$lane AND request_id=managed_commands.request_id)
        AND json_extract(evidence,'$.workspaceId')=$workspace
        AND json_extract(evidence,'$.executionMode')='antigravity-acp-managed'
        AND json_extract(evidence,'$.operation') IN ('send','queue-add')
        AND json_type(evidence,'$.releasedWorkerAssignment') IS NULL`).run({
      lead: leadId,
      created: assignment.leadCreatedAt,
      lane: laneId,
      session: sessionId,
      workspace: assignment.workspaceId,
    });
  }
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
  if (hasReleasedTasks(db))
    db.prepare("DELETE FROM orchestration_released_worker_tasks WHERE session_id=?").run(sessionId);
}

function releasedTurnEvidence(db: DatabaseSync, sessionId: string, requestId: string) {
  if (!hasReleasedTasks(db)) return;
  const cached = db
    .prepare(
      "SELECT turn_id FROM orchestration_released_worker_tasks WHERE session_id=? AND request_id=?",
    )
    .get(sessionId, requestId);
  const durable = db
    .prepare(`SELECT
      json_extract(evidence,'$.releasedWorkerAssignment.turnId') AS turn_id,
      json_type(evidence,'$.releasedWorkerAssignment.turnId') AS turn_type
    FROM managed_commands WHERE session_id=? AND request_id=? AND phase IN ('dispatched','resolved')
      AND CASE WHEN json_valid(evidence) THEN
        json_extract(evidence,'$.executionMode')='antigravity-acp-managed'
        AND json_extract(evidence,'$.operation') IN ('send','queue-add')
        AND json_type(evidence,'$.releasedWorkerAssignment')='object'
      END`)
    .get(sessionId, requestId);
  if (cached || durable) return { cached, durable };
}

function nextReleasedTurn(
  evidence: NonNullable<ReturnType<typeof releasedTurnEvidence>>,
  turnId: string,
) {
  const { cached, durable } = evidence;
  if (!durable) return cached?.turn_id === null ? turnId : undefined;
  // Keep an empty string as a durable conflict, distinct from an unobserved (null) turn.
  const previous = durable.turn_id;
  if (previous === "" || (durable.turn_type !== "text" && durable.turn_type !== "null")) return;
  if (
    (previous !== null && previous !== turnId) ||
    (cached && cached.turn_id !== null && cached.turn_id !== turnId)
  )
    return "";
  if (previous === null || cached?.turn_id === null) return turnId;
}

/** A start can reach the host after release. Match the original request on the same session. */
export function bindReleasedWorkerTurn(
  dataDir: string,
  sessionId: string,
  requestId: string,
  turnId: string,
) {
  const read = (db: DatabaseSync) => releasedTurnEvidence(db, sessionId, requestId);
  const previous = withManagedLedgerReader(dataDir, read);
  if (!previous) return false;
  if (nextReleasedTurn(previous, turnId) === undefined) return true;

  const db = openManagedLedger(dataDir, true)!;
  try {
    beginManagedLedgerWrite(db);
    const current = read(db);
    const next = current && nextReleasedTurn(current, turnId);
    if (next !== undefined && current?.durable) {
      db.prepare(`UPDATE managed_commands SET evidence=json_set(evidence,'$.releasedWorkerAssignment.turnId',?)
        WHERE session_id=? AND request_id=?`).run(next, sessionId, requestId);
    }
    if (next && current?.cached?.turn_id === null) {
      db.prepare(`UPDATE orchestration_released_worker_tasks SET turn_id=?
        WHERE session_id=? AND request_id=?`).run(next, sessionId, requestId);
    }
    db.exec("COMMIT");
    // The first read recognized a released request even if a concurrent trim removed it.
    return true;
  } finally {
    db.close();
  }
}

/** A confirmed cut can finish while the originating lead is being released. */
export function withdrawReleasedQueueSubmission(
  db: DatabaseSync,
  sessionId: string,
  requestId: string,
  deviceId: string,
) {
  if (
    !hasReleasedTasks(db) ||
    !db
      .prepare(
        "SELECT 1 FROM orchestration_released_worker_tasks WHERE session_id=? AND request_id=? AND turn_id IS NULL",
      )
      .get(sessionId, requestId)
  )
    return false;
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
  if (!keys.length || !hasReleasedTasks(db)) return false;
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

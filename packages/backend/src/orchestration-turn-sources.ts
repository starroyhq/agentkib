import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export const WORKER_TURN_SOURCES_TABLES = `
  CREATE TABLE IF NOT EXISTS orchestration_worker_tasks (
    lead_id TEXT NOT NULL REFERENCES orchestration_leads(session_id) ON DELETE CASCADE,
    lane_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    source TEXT NOT NULL,
    turn_id TEXT,
    UNIQUE (lead_id, lane_id, request_id)
  );
  CREATE INDEX IF NOT EXISTS orchestration_worker_tasks_turn
    ON orchestration_worker_tasks(lead_id, lane_id, turn_id);
  CREATE TABLE IF NOT EXISTS orchestration_worker_turn_aliases (
    lead_id TEXT NOT NULL REFERENCES orchestration_leads(session_id) ON DELETE CASCADE,
    lane_id TEXT NOT NULL,
    alias TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    PRIMARY KEY (lead_id, lane_id, alias)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS orchestration_worker_turn_aliases_turn
    ON orchestration_worker_turn_aliases(lead_id, lane_id, turn_id);
`;

export type WorkerTaskSource = {
  requestId: string;
  source: "worker-send" | "host-forwarded";
};

export function rememberWorkerTask(
  database: DatabaseSync,
  leadId: string,
  laneId: string,
  requestId: string,
  source: WorkerTaskSource["source"],
): void {
  database
    .prepare(
      "INSERT OR IGNORE INTO orchestration_worker_tasks(lead_id,lane_id,request_id,source) VALUES(?,?,?,?)",
    )
    .run(leadId, laneId, requestId, source);
}

export function bindWorkerTaskStart(
  database: DatabaseSync,
  leadId: string,
  laneId: string,
  requestId: string,
  turnId: string,
): boolean {
  return Boolean(
    database
      .prepare(
        "UPDATE orchestration_worker_tasks SET turn_id=? WHERE lead_id=? AND lane_id=? AND request_id=? AND turn_id IS NULL",
      )
      .run(turnId, leadId, laneId, requestId).changes,
  );
}

export function pendingWorkerTaskRequestIds(
  database: DatabaseSync,
  leadId: string,
  laneId: string,
): string[] {
  if (!hasWorkerTasksTable(database)) return [];
  return database
    .prepare(
      "SELECT request_id FROM orchestration_worker_tasks WHERE lead_id=? AND lane_id=? AND turn_id IS NULL",
    )
    .all(leadId, laneId)
    .map((row) => row.request_id as string);
}

// Compatibility: Older ledgers may lack the worker task table until the first write.
export function hasWorkerTasksTable(database: DatabaseSync): boolean {
  return (
    database
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='orchestration_worker_tasks'",
      )
      .get() !== undefined
  );
}

export function discardUnstartedWorkerTask(
  database: DatabaseSync,
  leadId: string,
  laneId: string,
  requestId: string,
): void {
  database
    .prepare(
      "DELETE FROM orchestration_worker_tasks WHERE lead_id=? AND lane_id=? AND request_id=? AND turn_id IS NULL",
    )
    .run(leadId, laneId, requestId);
}

export function removeWorkerTurnSources(
  database: DatabaseSync,
  leadId: string,
  removedLanes: string,
): void {
  database
    .prepare(
      "DELETE FROM orchestration_worker_tasks WHERE lead_id=? AND lane_id IN (SELECT value FROM json_each(?))",
    )
    .run(leadId, removedLanes);
  database
    .prepare(
      "DELETE FROM orchestration_worker_turn_aliases WHERE lead_id=? AND lane_id IN (SELECT value FROM json_each(?))",
    )
    .run(leadId, removedLanes);
}

function canonicalTurn(
  database: DatabaseSync,
  leadId: string,
  laneId: string,
  turnId: string,
): string {
  return (
    (database
      .prepare(
        "SELECT turn_id FROM orchestration_worker_turn_aliases WHERE lead_id=? AND lane_id=? AND alias=?",
      )
      .get(leadId, laneId, turnId)?.turn_id as string | undefined) ?? turnId
  );
}

/** Link identities only when the provider proves they refer to the same native turn. */
export function linkWorkerTurn(
  database: DatabaseSync,
  leadId: string,
  laneId: string,
  turnId: string,
  aliases: readonly string[],
  wasReported: (key: string) => boolean,
): string[] {
  const observed = [...new Set([turnId, ...aliases])];
  const existing = [...new Set(observed.map((id) => canonicalTurn(database, leadId, laneId, id)))];
  const canonical = existing.find(wasReported) ?? existing[0]!;
  if (observed.length > 1) {
    const insert = database.prepare(
      "INSERT INTO orchestration_worker_turn_aliases(lead_id,lane_id,alias,turn_id) VALUES(?,?,?,?) " +
        "ON CONFLICT(lead_id,lane_id,alias) DO UPDATE SET turn_id=excluded.turn_id",
    );
    const merge = database.prepare(
      "UPDATE orchestration_worker_turn_aliases SET turn_id=? WHERE lead_id=? AND lane_id=? AND turn_id=?",
    );
    for (const other of existing)
      if (other !== canonical) merge.run(canonical, leadId, laneId, other);
    for (const id of observed) insert.run(leadId, laneId, id, canonical);
  }
  return [...new Set([canonical, ...existing, ...observed])];
}

export function readWorkerTurnSources(
  database: DatabaseSync,
  leadId: string,
  laneId: string,
  turnId: string,
): WorkerTaskSource[] {
  if (!hasWorkerTasksTable(database)) return [];
  const canonical = canonicalTurn(database, leadId, laneId, turnId);
  return database
    .prepare(
      `SELECT request_id AS requestId, source FROM orchestration_worker_tasks
       WHERE lead_id=? AND lane_id=? AND
         (turn_id=? OR turn_id IN (
           SELECT alias FROM orchestration_worker_turn_aliases WHERE lead_id=? AND lane_id=? AND turn_id=?
         ))
       ORDER BY rowid`,
    )
    .all(leadId, laneId, canonical, leadId, laneId, canonical) as WorkerTaskSource[];
}

export function workerTurnReportId(laneId: string, turnId: string, kind: string): string {
  return createHash("sha256")
    .update(JSON.stringify([laneId, turnId, kind]))
    .digest("hex");
}

export function readWorkerReportTurnSources(
  database: DatabaseSync,
  leadId: string,
  worker: { workerSessionId: string; workerTurnId?: string; eventId?: string; kind: string },
): WorkerTaskSource[] {
  const { workerSessionId, workerTurnId, eventId, kind } = worker;
  if (!workerTurnId || !eventId || !hasWorkerTasksTable(database)) return [];
  const rows = database
    .prepare(
      `SELECT json_extract(lane.value,'$.id') AS id
     FROM orchestration_leads lead, json_each(lead.record,'$.lanes') lane
     WHERE lead.session_id=? AND json_extract(lane.value,'$.sessionId')=?`,
    )
    .all(leadId, workerSessionId);
  // Reassignment changes the lane ID. An old report cannot acquire the new lane's tasks.
  const lane = rows.find(
    ({ id }) => typeof id === "string" && workerTurnReportId(id, workerTurnId, kind) === eventId,
  );
  return typeof lane?.id === "string"
    ? readWorkerTurnSources(database, leadId, lane.id, workerTurnId)
    : [];
}

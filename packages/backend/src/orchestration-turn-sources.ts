import type { DatabaseSync } from "node:sqlite";

export const WORKER_TURN_SOURCES_TABLES = `
  CREATE TABLE IF NOT EXISTS orchestration_worker_tasks (
    lead_id TEXT NOT NULL REFERENCES orchestration_leads(session_id) ON DELETE CASCADE,
    lane_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    source TEXT NOT NULL CHECK(source IN ('worker-send','host-forwarded')),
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

function hasWorkerTasksTable(database: DatabaseSync): boolean {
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

/** The bridge receipt and the Worker start identify the same dispatched native input. */
export function terminalWorkerTurnReceiptIds(
  database: DatabaseSync,
  leadId: string,
  lane: { id: string; sessionId: string; workspaceId: string },
  ids: readonly string[],
): string[] {
  const matches = database
    .prepare(
      `WITH receipts AS (
         SELECT task.turn_id AS hook, command.evidence AS evidence, command.result AS result
         FROM orchestration_worker_tasks task
         JOIN managed_commands command ON command.request_id=task.request_id
         WHERE task.lead_id=? AND task.lane_id=? AND task.turn_id IS NOT NULL
           AND command.session_id=? AND command.phase='resolved'
       ), terminal AS (
         SELECT hook, json_extract(evidence, '$.nativeMessageId') AS prompt
         FROM receipts
         WHERE CASE WHEN json_valid(evidence) AND json_valid(result) THEN
           json_extract(evidence, '$.executionMode')='claude-follower'
           AND json_extract(evidence, '$.operation')='send'
           AND json_extract(evidence, '$.workspaceId')=?
           AND json_type(result, '$.accepted')='true'
           AND coalesce(json_extract(result, '$.controlOutcome'), 'accepted')='accepted'
         ELSE 0 END
       ), requested AS (SELECT value AS id FROM json_each(?)),
       known AS (
         SELECT DISTINCT hook, prompt FROM terminal
         WHERE typeof(prompt)='text' AND length(prompt)=36
       ), matches AS (
         SELECT hook, prompt FROM known
         WHERE EXISTS (SELECT 1 FROM requested WHERE id=known.hook OR id=known.prompt)
       )
       SELECT hook, prompt FROM known
       WHERE EXISTS (
         SELECT 1 FROM matches WHERE matches.hook=known.hook OR matches.prompt=known.prompt
       )
       LIMIT 2`,
    )
    .all(leadId, lane.id, lane.sessionId, lane.workspaceId, JSON.stringify(ids)) as Array<{
    hook: string;
    prompt: string;
  }>;
  const match = matches[0];
  return matches.length === 1 &&
    match &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(match.prompt)
    ? [match.hook, match.prompt]
    : [];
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

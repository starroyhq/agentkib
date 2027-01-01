import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { EffectSourceCheck } from "./managed/effect-permission";
import { applyManagedEffect } from "./managed/managed-write-epoch";
import type { Lane } from "./orchestration-registry";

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
  source: "worker-send" | "host-forwarded" | "user-continue";
};

type UnsentWorkerTask = {
  requestId: string;
  leadId: string;
  laneId: string;
  sessionId: string;
  workspaceId: string;
  source: WorkerTaskSource["source"];
};

const unsentWorkerTask = new AsyncLocalStorage<UnsentWorkerTask & { active: boolean }>();

// Only a freshly inserted task can be identified as the current unsent operation.
export async function withUnsentWorkerTask<T>(task: UnsentWorkerTask, dispatch: () => Promise<T>) {
  const current = { ...task, active: true };
  try {
    return await unsentWorkerTask.run(current, dispatch);
  } finally {
    current.active = false;
  }
}

export function isCurrentUnsentWorkerTask(task: UnsentWorkerTask) {
  const current = unsentWorkerTask.getStore();
  return (
    current?.active === true &&
    current.requestId === task.requestId &&
    current.leadId === task.leadId &&
    current.laneId === task.laneId &&
    current.sessionId === task.sessionId &&
    current.workspaceId === task.workspaceId &&
    current.source === task.source
  );
}

export function isCurrentUnsentWorkerTaskTarget(
  target: Pick<UnsentWorkerTask, "requestId" | "sessionId" | "workspaceId">,
) {
  const current = unsentWorkerTask.getStore();
  return (
    current?.active === true &&
    current.requestId === target.requestId &&
    current.sessionId === target.sessionId &&
    current.workspaceId === target.workspaceId
  );
}

export function rememberWorkerTask(
  database: DatabaseSync,
  leadId: string,
  laneId: string,
  requestId: string,
  source: WorkerTaskSource["source"],
  assertSource?: EffectSourceCheck,
): boolean {
  const insert = database.prepare(
    "INSERT OR IGNORE INTO orchestration_worker_tasks(lead_id,lane_id,request_id,source) VALUES(?,?,?,?)",
  );
  return applyManagedEffect(
    database,
    assertSource,
    () => insert.run(leadId, laneId, requestId, source).changes === 1,
  );
}

export function hasWorkerContinuationTask(
  database: DatabaseSync,
  leadId: string,
  laneId: string,
  requestId: string,
): boolean {
  return (
    database
      .prepare(
        "SELECT 1 FROM orchestration_worker_tasks WHERE lead_id=? AND lane_id=? AND request_id=? AND source='user-continue'",
      )
      .get(leadId, laneId, requestId) !== undefined
  );
}

export function hasUnsettledWorkerContinuationClaim(
  database: DatabaseSync,
  leadId: string,
  lane: Pick<Lane, "id" | "sessionId" | "continuationClaim">,
  previousRequestId: string,
): boolean {
  const claim = lane.continuationClaim;
  if (claim?.previousRequestId !== previousRequestId) return false;
  const task = database
    .prepare(
      `SELECT CASE WHEN task.turn_id IS NULL AND command.phase='resolved'
         AND command.device_id<>'' AND json_valid(command.evidence) AND json_valid(command.result)
       THEN json_extract(command.evidence,'$.operation')='send'
         AND json_extract(command.result,'$.controlOutcome')='not-dispatched'
         AND json_type(command.result,'$.accepted')='false'
         AND json_type(command.result,'$.completed') IS NOT 'true'
       ELSE 0 END AS refused
     FROM orchestration_worker_tasks task
     LEFT JOIN managed_commands command ON command.request_id=task.request_id AND command.session_id=?
     WHERE task.lead_id=? AND task.lane_id=? AND task.request_id=? AND task.source='user-continue'`,
    )
    .get(lane.sessionId, leadId, lane.id, claim.requestId);
  return task !== undefined && task.refused !== 1;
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

// An edit replaces the displayed origin. The original add receipt still binds
// the worker registration to this queue item, within the same worker session.
const editedQueueCandidates = `
  SELECT candidate.id, candidate.origin FROM candidates candidate
  JOIN managed_commands edited ON edited.request_id=candidate.origin AND edited.session_id=$sessionId
  WHERE CASE WHEN json_valid(edited.evidence)
    THEN json_extract(edited.evidence,'$.operation')='queue-update' END
`;
const originalQueueTaskReceipt = (holdUnreadable: boolean) => `
  EXISTS (
    SELECT 1 FROM managed_commands original
    WHERE original.request_id=task.request_id AND original.session_id=$sessionId
      AND original.phase='resolved'
      AND CASE WHEN json_valid(original.evidence) AND json_valid(original.result)
        THEN json_extract(original.evidence,'$.operation')='queue-add'
         AND json_extract(original.result,'$.queuedSubmission.id')=candidate.id
        ELSE ${holdUnreadable ? 1 : 0}
      END
  )
`;

export function queuedWorkerTaskRequestId(
  database: DatabaseSync,
  sessionId: string,
  itemId: string,
  origin: string,
): string | undefined {
  if (!hasWorkerTasksTable(database)) return;
  const isRegistered = database
    .prepare("SELECT 1 FROM orchestration_worker_tasks WHERE request_id=? AND source='worker-send'")
    .get(origin);
  if (isRegistered) return origin;

  const original = database
    .prepare(`
      WITH candidates(id, origin) AS (VALUES (?,?)), edited_candidates AS (${editedQueueCandidates})
      SELECT task.request_id
      FROM edited_candidates candidate CROSS JOIN orchestration_worker_tasks task
      WHERE task.source='worker-send' AND ${originalQueueTaskReceipt(false)}
    `)
    .get({ sessionId }, itemId, origin);
  if (typeof original?.request_id === "string") return original.request_id;
}

export function pausedWorkerTaskQueueItemIds(
  database: DatabaseSync,
  sessionId: string,
  items: readonly { id: string; originRequestId?: string }[],
): string[] {
  if (!items.length || !hasWorkerTasksTable(database)) return [];
  // A paused lane's unreadable receipt cannot identify the original item after an edit.
  // Hold edited items in that session until the pause clears or the evidence is restored.
  return database
    .prepare(`
      WITH candidates AS (
        SELECT json_extract(value, '$[0]') AS id, json_extract(value, '$[1]') AS origin
        FROM json_each(?)
      ), edited_candidates AS (${editedQueueCandidates}), paused_lanes AS (
        SELECT lead.session_id AS leadId, json_extract(lane.value, '$.id') AS laneId
        FROM orchestration_leads lead, json_each(lead.record, '$.lanes') lane
        WHERE json_extract(lead.record, '$.paused') = 1
          AND CASE WHEN lane.type = 'object' THEN json_extract(lane.value, '$.sessionId') END = $sessionId
      )
      SELECT candidate.id FROM candidates candidate
      WHERE EXISTS (
        SELECT 1 FROM paused_lanes lane JOIN orchestration_worker_tasks task
          ON task.lead_id=lane.leadId AND task.lane_id=lane.laneId
        WHERE task.source='worker-send' AND (
          task.request_id=candidate.origin OR (
            EXISTS (
              SELECT 1 FROM edited_candidates edited
              WHERE edited.id=candidate.id AND edited.origin=candidate.origin
            ) AND ${originalQueueTaskReceipt(true)}
          )
        )
      )
    `)
    .all(
      { sessionId },
      JSON.stringify(items.map(({ id, originRequestId }) => [id, originRequestId])),
    )
    .map(({ id }) => id as string);
}

/** A queued send keeps its registration when another device takes over the Lead. */
const queuedWorkerTaskOwnerQuery = `
  SELECT task.lead_id, task.lane_id, json_extract(lead.record, '$.paused') AS paused
  FROM orchestration_worker_tasks task
  JOIN orchestration_leads lead ON lead.session_id=task.lead_id
  JOIN json_each(lead.record, '$.lanes') lane ON lane.type='object'
  WHERE task.request_id=? AND task.source='worker-send'
    AND json_extract(lane.value, '$.id')=task.lane_id
    AND json_extract(lane.value, '$.sessionId')=?
`;

export function readQueuedWorkerTaskOwner(
  database: DatabaseSync,
  sessionId: string,
  requestId: string,
): { leadId: string; laneId: string; paused: boolean } | undefined {
  if (!hasWorkerTasksTable(database)) return;
  const rows = database.prepare(queuedWorkerTaskOwnerQuery).all(requestId, sessionId);
  const row = rows[0];
  if (
    rows.length !== 1 ||
    typeof row?.lead_id !== "string" ||
    typeof row.lane_id !== "string" ||
    (row.paused !== 0 && row.paused !== 1)
  )
    return;
  return { leadId: row.lead_id, laneId: row.lane_id, paused: row.paused === 1 };
}

export function registeredQueuedWorkerTask(
  database: DatabaseSync,
  sessionId: string,
  requestId: string,
): boolean {
  if (!hasWorkerTasksTable(database)) return false;
  return database.prepare(queuedWorkerTaskOwnerQuery).get(requestId, sessionId) !== undefined;
}

export function discardUnstartedWorkerTask(
  database: DatabaseSync,
  leadId: string,
  laneId: string,
  requestId: string,
): void {
  const reviewTable = database
    .prepare(
      "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='orchestration_worker_reviews'",
    )
    .get();
  if (!reviewTable) {
    database
      .prepare(
        "DELETE FROM orchestration_worker_tasks WHERE lead_id=? AND lane_id=? AND request_id=? AND turn_id IS NULL",
      )
      .run(leadId, laneId, requestId);
    return;
  }
  database
    .prepare(
      `DELETE FROM orchestration_worker_tasks
       WHERE lead_id=? AND lane_id=? AND request_id=? AND turn_id IS NULL
         AND NOT (
           source='host-forwarded' AND EXISTS (
             SELECT 1 FROM orchestration_worker_reviews review
             WHERE review.lead_id=orchestration_worker_tasks.lead_id
               AND review.finished_at IS NULL
               AND json_extract(review.record,'$.delivery.requestId')=orchestration_worker_tasks.request_id
           )
         )`,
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

/** A native prompt identifies a bridge turn only through the same session's dispatch receipt. */
export function workerTurnsByNativeReceipt(
  database: DatabaseSync,
  leadId: string,
  lane: Pick<Lane, "id" | "sessionId">,
  promptIds: readonly string[],
): Map<string, string> {
  if (promptIds.length === 0) return new Map();
  const matches = database
    .prepare(
      `WITH receipts AS (
       SELECT task.turn_id,
              CASE WHEN json_valid(command.evidence) THEN command.evidence END AS evidence
       FROM orchestration_worker_tasks task
       JOIN managed_commands command ON command.request_id=task.request_id AND command.session_id=?
       WHERE task.lead_id=? AND task.lane_id=? AND task.turn_id IS NOT NULL
         AND (command.phase='dispatched' OR (command.phase='resolved' AND
           CASE WHEN json_valid(command.result) THEN json_extract(command.result,'$.controlOutcome') END='accepted'))
     )
     SELECT json_extract(evidence,'$.nativeMessageId') AS promptId, min(turn_id) AS turnId
     FROM receipts
     WHERE json_extract(evidence,'$.executionMode')='claude-follower'
       AND json_extract(evidence,'$.operation') IN ('send','steer')
       AND json_extract(evidence,'$.nativeMessageId') IN (SELECT value FROM json_each(?))
     GROUP BY promptId HAVING count(DISTINCT turn_id)=1`,
    )
    .all(lane.sessionId, leadId, lane.id, JSON.stringify(promptIds)) as Array<{
    promptId: string;
    turnId: string;
  }>;
  return new Map(matches.map(({ promptId, turnId }) => [promptId, turnId]));
}

/** Expand durable aliases and newly observed receipt matches before recovering a missing end. */
export function expandWorkerHistoryTurns(
  database: DatabaseSync,
  leadId: string,
  lane: Pick<Lane, "id" | "sessionId">,
  turnIds: Set<string>,
  promptIds: readonly string[],
): void {
  for (const turnId of workerTurnsByNativeReceipt(database, leadId, lane, promptIds).values())
    turnIds.add(turnId);
  if (turnIds.size === 0) return;
  const keys = JSON.stringify([...turnIds]);
  const aliases = database
    .prepare(
      `WITH observed(id) AS (SELECT value FROM json_each(?)),
     canonical(id) AS (
       SELECT id FROM observed
       UNION SELECT turn_id FROM orchestration_worker_turn_aliases
       WHERE lead_id=? AND lane_id=? AND alias IN (SELECT id FROM observed)
     )
     SELECT alias, turn_id FROM orchestration_worker_turn_aliases
     WHERE lead_id=? AND lane_id=? AND turn_id IN (SELECT id FROM canonical)`,
    )
    .all(keys, leadId, lane.id, leadId, lane.id) as Array<{ alias: string; turn_id: string }>;
  for (const row of aliases) {
    turnIds.add(row.alias);
    turnIds.add(row.turn_id);
  }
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

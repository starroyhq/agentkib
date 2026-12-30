import type { DatabaseSync } from "node:sqlite";
import { workerTurnReportId } from "../../orchestration-turn-sources";
import { antigravityQueueEvidenceKey } from "./upgrade-derived-work";
import type { ManagedBinding } from "../../sessions/managed-binding-record";

type Binding = Pick<ManagedBinding, "sessionId" | "workspaceId">;
type Assignment = { leadId: string; laneId: string };
type Attempt = { requestId: string; deviceId: string | null };
type Observation = {
  source: "direct" | "queued-execution" | "unattributed";
  terminal: "task-terminal" | "turn-terminal" | "report-key-only" | "missing" | "conflicting";
};

const REPORT_SCAN_LIMIT = 2_000;
const validJson = (column: string) =>
  `CASE WHEN json_valid(${column}) THEN ${column} ELSE '{}' END`;

export function assignedAntigravityBlockerTarget(
  db: DatabaseSync,
  binding: Binding,
  assignment: Assignment,
) {
  const matches = db
    .prepare(`
    SELECT json_extract(lane.value,'$.id') AS id,
           json_extract(lane.value,'$.sessionId') AS sessionId,
           json_extract(lane.value,'$.workspaceId') AS workspaceId
    FROM orchestration_leads lead, json_each(${validJson("lead.record")},'$.lanes') lane
    WHERE lead.session_id=? AND lane.type='object'
      AND json_type(${validJson("lead.record")},'$.lanes')='array'
      AND (json_extract(lane.value,'$.id')=? OR json_extract(lane.value,'$.sessionId')=?)
    LIMIT 2
  `)
    .all(assignment.leadId, assignment.laneId, binding.sessionId);
  return (
    matches.length === 1 &&
    matches[0]?.id === assignment.laneId &&
    matches[0].sessionId === binding.sessionId &&
    matches[0].workspaceId === binding.workspaceId
  );
}

function readQueueOrigins(
  db: DatabaseSync,
  binding: Binding,
  leadId: string,
  laneId: string,
  attempts: readonly Attempt[],
) {
  const query = db.prepare(`
    WITH queue AS MATERIALIZED (
      SELECT json_extract(item.value,'$.id') AS workId,
             json_extract(item.value,'$.requestId') AS execution,
             json_extract(item.value,'$.originRequestId') AS origin,
             json_extract(item.value,'$.originDeviceId') AS originDevice,
             json_extract(item.value,'$.deviceId') AS device
      FROM claude_host_states state, json_each(${validJson("state.record")},'$.work') item
      WHERE state.session_id=? AND item.type='object'
        AND json_extract(${validJson("state.record")},'$.version')=1
        AND json_type(${validJson("state.record")},'$.work')='array'
        AND json_extract(item.value,'$.kind')='queue'
    )
    SELECT queue.execution, min(queue.origin) AS origin
    FROM queue
    JOIN worker_dispatch_queue_items link
      ON link.worker_id=? AND link.work_id=queue.workId AND link.dispatch_id=queue.origin
      AND link.steer_request_id IS NULL
    JOIN worker_dispatches dispatch ON dispatch.request_id=queue.origin AND dispatch.lead_id=?
      AND dispatch.worker_id=link.worker_id AND dispatch.workspace_id=?
      AND dispatch.lane_id=?
      AND dispatch.device_id=queue.originDevice AND dispatch.operation='queue-add'
    JOIN managed_commands command ON command.request_id=queue.origin
      AND command.session_id=link.worker_id AND command.device_id=queue.originDevice
      AND command.phase='resolved'
      AND json_extract(${validJson("command.evidence")},'$.operation')='queue-add'
      AND json_extract(${validJson("command.evidence")},'$.workspaceId')=dispatch.workspace_id
      AND json_type(${validJson("command.result")},'$.accepted')='true'
      AND json_extract(${validJson("command.result")},'$.queuedSubmission.id')=queue.workId
      AND json_extract(${validJson("command.result")},'$.queuedSubmission.clientUserMessageId')=queue.origin
    WHERE queue.origin<>queue.execution AND queue.origin<>'' AND queue.workId<>''
      AND queue.originDevice<>''
      AND EXISTS(SELECT 1 FROM json_each(?) attempt
        WHERE json_extract(attempt.value,'$.requestId')=queue.execution
          AND json_extract(attempt.value,'$.deviceId')=queue.device)
      AND (SELECT count(*) FROM queue related
           WHERE related.execution=queue.execution OR related.workId=queue.workId
              OR related.origin=queue.origin)=1
    GROUP BY queue.execution HAVING count(*)=1
  `);
  const queueKey = antigravityQueueEvidenceKey(binding);
  return new Map(
    query
      .all(
        queueKey,
        binding.sessionId,
        leadId,
        binding.workspaceId,
        laneId,
        JSON.stringify(attempts),
      )
      .flatMap(({ execution, origin }) =>
        typeof execution === "string" && typeof origin === "string" ? [[execution, origin]] : [],
      ),
  );
}

function readParts(
  db: DatabaseSync,
  binding: Binding,
  leadId: string,
  laneId: string,
  attempts: readonly Attempt[],
) {
  // An incomplete scan could hide a conflicting report. Keep its conclusion unknown.
  return db
    .prepare(`
    WITH scoped AS MATERIALIZED (
      SELECT delivery.report_id, delivery.view FROM worker_report_deliveries delivery
      WHERE delivery.session_id=?
        AND EXISTS (
          SELECT 1 FROM worker_report_lane_bindings binding
          WHERE binding.session_id=delivery.session_id
            AND binding.report_id=delivery.report_id
            AND binding.lane_id=?
        )
      LIMIT ?
    )
    SELECT json_extract(part.value,'$.eventId') AS eventId,
           json_extract(part.value,'$.workerTurnId') AS execution,
           CASE WHEN json_type(part.value,'$.taskRequestIds')='array'
             THEN json_extract(part.value,'$.taskRequestIds')
           END AS requests,
           CASE json_extract(part.value,'$.outcome')
             WHEN 'ended' THEN 'completed'
             WHEN 'completed' THEN 'completed'
             WHEN 'cancelled' THEN 'cancelled'
             WHEN 'failed' THEN 'failed'
           END AS outcome
    FROM scoped delivery, json_each(${validJson("delivery.view")},'$.parts') part
    WHERE (SELECT count(*) FROM scoped)<=? AND part.type='object'
      AND json_type(${validJson("delivery.view")},'$.parts')='array'
      AND json_extract(part.value,'$.kind')='turn-ended'
      AND json_extract(part.value,'$.workerSessionId')=?
      AND json_extract(part.value,'$.workerTurnId') IN (SELECT value FROM json_each(?))
  `)
    .all(
      leadId,
      laneId,
      REPORT_SCAN_LIMIT + 1,
      REPORT_SCAN_LIMIT,
      binding.sessionId,
      JSON.stringify(attempts.map(({ requestId }) => requestId)),
    );
}

function reportNamesRequest(value: unknown, requestId: string): boolean {
  if (typeof value !== "string" || !value.startsWith("[")) return false;
  const requests: unknown = JSON.parse(value);
  return Array.isArray(requests) && requests.includes(requestId);
}

/** Host observations explain earlier reporting. They do not certify any native writer's state. */
export function readAntigravityBlockerHostObservations(
  db: DatabaseSync,
  binding: Binding,
  assignment: Assignment,
  attempts: readonly Attempt[],
): Map<string, Observation> | undefined {
  const { leadId, laneId } = assignment;
  const tables = new Set(
    db
      .prepare("SELECT name FROM sqlite_schema WHERE type='table'")
      .all()
      .map(({ name }) => name),
  );
  if (
    !tables.has("orchestration_leads") ||
    !assignedAntigravityBlockerTarget(db, binding, assignment)
  )
    return;
  const dispatchLaneReady =
    tables.has("worker_dispatches") &&
    (db.prepare("PRAGMA table_info(worker_dispatches)").all() as Array<{ name?: unknown }>).some(
      (column) => column.name === "lane_id",
    );
  const direct = dispatchLaneReady
    ? db.prepare(`
    SELECT 1 FROM worker_dispatches
    WHERE request_id=? AND lead_id=? AND lane_id=? AND worker_id=? AND workspace_id=?
      AND device_id=? AND operation='send'
  `)
    : undefined;
  const queueOrigins =
    direct &&
    ["claude_host_states", "worker_dispatch_queue_items", "managed_commands"].every((table) =>
      tables.has(table),
    )
      ? readQueueOrigins(db, binding, leadId, laneId, attempts)
      : undefined;
  const reportKey =
    tables.has("orchestration_worker_tasks") && tables.has("orchestration_report_keys")
      ? db.prepare(`
      SELECT 1 FROM orchestration_worker_tasks task
      JOIN orchestration_report_keys report ON report.lead_id=task.lead_id
        AND report.lane_id=task.lane_id AND report.event_key='task-terminal:' || task.request_id
      WHERE task.lead_id=? AND task.lane_id=? AND task.request_id=? AND task.turn_id=?
        AND task.source IN ('worker-send','host-forwarded')
    `)
      : undefined;
  const parts =
    tables.has("worker_report_deliveries") && tables.has("worker_report_lane_bindings")
      ? readParts(db, binding, leadId, laneId, attempts)
      : [];
  const observations = new Map<string, Observation>();
  for (const attempt of attempts) {
    const { requestId, deviceId } = attempt;
    const isDirect = Boolean(
      deviceId &&
      direct?.get(requestId, leadId, laneId, binding.sessionId, binding.workspaceId, deviceId),
    );
    const origin = deviceId ? queueOrigins?.get(requestId) : undefined;
    const attributed = isDirect !== Boolean(origin);
    const taskId = attributed ? (origin ?? requestId) : undefined;
    const eventId = workerTurnReportId(laneId, requestId, "turn-ended");
    const matched = parts.filter(
      (part) => part.execution === requestId && part.outcome !== null && part.eventId === eventId,
    );
    let terminal: Observation["terminal"] = "missing";
    if (new Set(matched.map((part) => part.outcome)).size > 1) terminal = "conflicting";
    else if (matched.length)
      terminal =
        taskId &&
        matched.some(
          ({ requests }) =>
            reportNamesRequest(requests, requestId) || reportNamesRequest(requests, taskId),
        )
          ? "task-terminal"
          : "turn-terminal";
    else if (taskId && reportKey?.get(leadId, laneId, taskId, requestId))
      terminal = "report-key-only";
    observations.set(requestId, {
      source: attributed ? (isDirect ? "direct" : "queued-execution") : "unattributed",
      terminal,
    });
  }
  return observations;
}

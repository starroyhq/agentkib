import { queueEvidenceSnapshot } from "./queue-evidence-snapshot";
import type { DatabaseSync } from "node:sqlite";
import { REMOTE_CONTROL_OUTCOMES, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { ClaudeHostState, ClaudeHostWork } from "../agents/claude/claude-host-state";
import { readNativeQueueOrigin } from "../agents/dsh/queue-migration-origin";
import { hasWorkerTasksTable } from "../orchestration-turn-sources";

import { serialQueuePrefix } from "../orchestration/worker-queue-receipt-evidence";
export { serialQueuePrefix };

type WithdrawnTask = { origin: string; attempt: string | undefined };

function readWithdrawalState(record: string): ClaudeHostState {
  let state: ClaudeHostState;
  try {
    state = JSON.parse(record) as ClaudeHostState;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new Error(REMOTE_ERROR_CODES.workerStateUnavailable);
  }
  if (
    state?.version !== 1 ||
    !Number.isSafeInteger(state.revision) ||
    state.revision < 0 ||
    !Array.isArray(state.work) ||
    state.work.some((item) => !item || typeof item !== "object" || Array.isArray(item)) ||
    (state.settledRequests !== undefined && !Array.isArray(state.settledRequests))
  )
    throw new Error(REMOTE_ERROR_CODES.workerStateUnavailable);
  return state;
}

/** Change only queue entries whose original, device-bound admission belongs to this lane. */
export function withdrawWorkerQueue(
  database: DatabaseSync,
  leadId: string,
  lane: { id: string; sessionId: string },
  review?: { requestId?: string },
): WithdrawnTask[] {
  if (
    !hasWorkerTasksTable(database) ||
    !database.prepare("SELECT 1 FROM sqlite_schema WHERE name='claude_host_states'").get()
  )
    return [];
  const session = lane.sessionId;
  const reason = review ? REMOTE_ERROR_CODES.delegationPaused : REMOTE_ERROR_CODES.workerRemoved;
  const origins = database
    .prepare(`SELECT task.request_id AS requestId, command.device_id AS deviceId,
      json_extract(command.result,'$.queuedSubmission.id') AS itemId,
      json_extract(command.evidence,'$.executionMode')='claude-managed' AS managed,
      json_extract(command.evidence,'$.workspaceId') AS workspaceId
    FROM orchestration_worker_tasks task JOIN managed_commands command ON command.request_id=task.request_id
    WHERE task.lead_id=? AND task.lane_id=? AND task.turn_id IS NULL
      AND (? IS NULL OR task.request_id=?)
      AND command.session_id=? AND command.phase IN ('dispatched','resolved')
      AND CASE WHEN json_valid(command.evidence)
        THEN json_extract(command.evidence,'$.operation')='queue-add'
          AND json_extract(command.evidence,'$.executionMode') IN ('claude-managed','codex-managed','devin-print','antigravity-acp-managed')
          AND ((?=0 AND task.source='worker-send') OR
            (task.source='host-forwarded' AND json_extract(command.evidence,'$.executionMode')='claude-managed'))
      END
      AND CASE WHEN json_valid(command.result) THEN json_type(command.result,'$.accepted')='true'
        AND COALESCE(json_extract(command.result,'$.controlOutcome'),'accepted')='accepted' END`)
    .all(
      leadId,
      lane.id,
      review?.requestId ?? null,
      review?.requestId ?? null,
      session,
      Number(!!review),
    ) as {
    requestId: string;
    deviceId: string;
    itemId: string | null;
    managed: 0 | 1;
    workspaceId?: string;
  }[];
  const byItem = new Map(origins.map((origin) => [origin.itemId, origin]));
  const nativeOrigin = review
    ? undefined
    : database.prepare(`SELECT task.request_id AS requestId, command.device_id AS deviceId, 0 AS managed
      FROM orchestration_worker_tasks task JOIN managed_commands command ON command.request_id=task.request_id
      WHERE task.lead_id=? AND task.lane_id=? AND task.request_id=? AND task.turn_id IS NULL
        AND task.source='worker-send' AND command.session_id=? AND command.phase IN ('dispatched','resolved')
        AND CASE WHEN json_valid(command.evidence) THEN json_extract(command.evidence,'$.operation')='queue-add' END`);
  const prefix = `${serialQueuePrefix}${session}:`;
  const states = database
    .prepare(`SELECT session_id,record FROM claude_host_states
    WHERE session_id=? OR (session_id>=? AND session_id<? AND length(session_id)=length(?)+64)
    ORDER BY session_id`)
    .all(session, prefix, `${prefix}\uffff`, prefix) as { session_id: string; record: string }[];
  const attemptEvidence = database.prepare(`SELECT session_id,device_id,phase,result,
    CASE WHEN json_valid(evidence) THEN json_extract(evidence,'$.operation') END AS operation,
    CASE WHEN json_valid(result) THEN json_extract(result,'$.controlOutcome') END AS outcome
    FROM managed_commands WHERE request_id=?`);
  const settle =
    database.prepare(`UPDATE managed_commands SET phase='resolved',result=json_patch(COALESCE(result,'{}'),?)
    WHERE request_id=?`);
  const save = database.prepare("UPDATE claude_host_states SET record=? WHERE session_id=?");
  const withdrawn: WithdrawnTask[] = [];
  for (const row of states) {
    const state = readWithdrawalState(row.record);
    const before = withdrawn.length;
    const snapshots = new Map<string, ReturnType<typeof queueEvidenceSnapshot>>();
    for (const item of state.work) {
      const migrated = readNativeQueueOrigin(item);
      if (migrated && !migrated.confirmed) continue;
      const origin = migrated
        ? (nativeOrigin?.get(leadId, lane.id, migrated.requestId, session) as
            | Pick<(typeof origins)[number], "requestId" | "deviceId" | "managed" | "workspaceId">
            | undefined)
        : byItem.get(item.id);
      if (
        !origin ||
        Boolean(origin.managed) !== (row.session_id === session) ||
        origin.deviceId !== item.originDeviceId ||
        !canWithdraw(item)
      )
        continue;
      if (row.session_id !== session && !migrated && typeof origin.workspaceId === "string") {
        let facts = snapshots.get(origin.workspaceId);
        if (!facts) {
          facts = queueEvidenceSnapshot(database, state.work, {
            key: row.session_id,
            sessionId: session,
            workspaceId: origin.workspaceId,
          });
          snapshots.set(origin.workspaceId, facts);
        }
        if (facts.ownership([origin.requestId, item.id, item.requestId]) !== "P") continue;
      }
      const attempt = attemptEvidence.get(item.requestId);
      const prepared = attempt?.phase === "prepared" && attempt.result === null;
      const refused =
        attempt?.phase === "resolved" && attempt.outcome === REMOTE_CONTROL_OUTCOMES.notDispatched;
      if (
        attempt &&
        (attempt.session_id !== session ||
          attempt.device_id !== item.deviceId ||
          attempt.operation !== "send" ||
          (!prepared && !refused))
      )
        continue;
      item.status = "cancelled";
      item.input = "";
      item.withdrawnBy = reason;
      state.settledRequests ??= [];
      for (const id of new Set([origin.requestId, item.originRequestId]))
        if (id && !state.settledRequests.includes(id)) state.settledRequests.push(id);
      const refusal = {
        accepted: false,
        completed: false,
        controlOutcome: REMOTE_CONTROL_OUTCOMES.notDispatched,
        reason,
      };
      settle.run(
        JSON.stringify({ ...refusal, requestId: origin.requestId, queuedSubmission: null }),
        origin.requestId,
      );
      if (prepared)
        settle.run(
          JSON.stringify({
            ...refusal,
            requestId: item.requestId,
            sessionId: session,
            runtimeBootId: state.bootId,
          }),
          item.requestId,
        );
      withdrawn.push({ origin: origin.requestId, attempt: prepared ? item.requestId : undefined });
    }
    if (withdrawn.length !== before) {
      state.settledRequests = state.settledRequests.slice(-200);
      state.revision++;
      save.run(JSON.stringify(state), row.session_id);
    }
  }
  return withdrawn;
}

function canWithdraw(item: ClaudeHostWork): boolean {
  return (
    item.kind === "queue" &&
    (item.status === "pending" || item.status === "claimed") &&
    item.dispatchedAt === undefined
  );
}

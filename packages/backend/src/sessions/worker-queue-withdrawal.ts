import { authorizeQueueEvidenceWrite } from "./queue-evidence-commit";
import { commitQueueStoreChange } from "./queue-store-commit";
import type { ControlReceiptWrite } from "./control-receipts";
import { withQueueWriteAction } from "./queue-write-action";
import { queueEvidenceSnapshot, readQueueFact } from "./queue-evidence-snapshot";
import type { DatabaseSync } from "node:sqlite";
import { REMOTE_CONTROL_OUTCOMES, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { ClaudeHostState, ClaudeHostWork } from "../agents/claude/claude-host-state";
import { readNativeQueueOrigin } from "../agents/dsh/queue-migration-origin";
import { serialPersonalQueueIsVerified } from "./personal-queue-attempt-facts";
import { personalQueueClaim, unwrittenQueueClaim } from "./queue-dispatch-lineage";
import { hasControlRefusalCounterevidence } from "./control-attempt-facts";
import { belongsToScheduledSend, queuedClaimRequest } from "./scheduled-send-proof";
import { hasWorkerTasksTable } from "../orchestration-turn-sources";

import { serialQueuePrefix } from "../orchestration/worker-queue-receipt-evidence";
export { serialQueuePrefix };

type WithdrawnTask = { origin: string; attempt: string | undefined };
type WithdrawalReceipt = ControlReceiptWrite;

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
  return withQueueWriteAction(database, () => withdrawLaneQueue(database, leadId, lane, review));
}

function withdrawLaneQueue(
  database: DatabaseSync,
  leadId: string,
  lane: { id: string; sessionId: string },
  review: { requestId?: string } | undefined,
): WithdrawnTask[] {
  const session = lane.sessionId;
  const reason = review ? REMOTE_ERROR_CODES.delegationPaused : REMOTE_ERROR_CODES.workerRemoved;
  const origins = database
    .prepare(`SELECT task.request_id AS requestId, command.device_id AS deviceId,
      json_extract(command.result,'$.queuedSubmission.id') AS itemId,
      json_extract(command.evidence,'$.executionMode')='claude-managed' AS managed,
      json_extract(command.evidence,'$.workspaceId') AS workspaceId,
      json_extract(command.evidence,'$.executionMode') AS executionMode
    FROM orchestration_worker_tasks task JOIN managed_commands command ON command.request_id=task.request_id
    WHERE task.lead_id=? AND task.lane_id=? AND task.turn_id IS NULL
      AND (? IS NULL OR task.request_id=?)
      AND command.session_id=? AND command.phase IN ('prepared','dispatched','resolved')
      AND CASE WHEN json_valid(command.evidence)
        THEN json_extract(command.evidence,'$.operation')='queue-add'
          AND json_extract(command.evidence,'$.executionMode') IN ('claude-managed','codex-managed','devin-print','antigravity-acp-managed')
          AND ((?=0 AND task.source='worker-send') OR
            (task.source='host-forwarded' AND json_extract(command.evidence,'$.executionMode')='claude-managed'))
      END
      AND CASE WHEN command.phase='prepared' THEN 1 ELSE json_valid(command.result) AND json_type(command.result,'$.accepted')='true'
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
    executionMode?: string;
    nativeId?: string;
  }[];
  const byItem = new Map(origins.map((origin) => [origin.itemId, origin]));
  const nativeOrigin = review
    ? undefined
    : database.prepare(`SELECT task.request_id AS requestId, command.device_id AS deviceId, 0 AS managed,
      json_extract(command.evidence,'$.workspaceId') AS workspaceId,
      json_extract(command.evidence,'$.executionMode') AS executionMode,
      json_extract(command.evidence,'$.nativeId') AS nativeId
      FROM orchestration_worker_tasks task JOIN managed_commands command ON command.request_id=task.request_id
      WHERE task.lead_id=? AND task.lane_id=? AND task.request_id=? AND task.turn_id IS NULL
        AND task.source='worker-send' AND command.session_id=? AND command.phase IN ('prepared','dispatched','resolved')
        AND CASE WHEN json_valid(command.evidence) THEN json_extract(command.evidence,'$.operation')='queue-add' END`);
  const prefix = `${serialQueuePrefix}${session}:`;
  const states = database
    .prepare(`SELECT session_id,record FROM claude_host_states
    WHERE session_id=? OR (session_id>=? AND session_id<? AND length(session_id)=length(?)+64)
    ORDER BY session_id`)
    .all(session, prefix, `${prefix}\uffff`, prefix) as { session_id: string; record: string }[];
  const settle = new Map<string, WithdrawalReceipt>();
  const withdrawn: WithdrawnTask[] = [];
  for (const row of states) {
    const state = readWithdrawalState(row.record);
    const settledOrigins = new Map<string, string>();
    const snapshots = new Map<string, ReturnType<typeof queueEvidenceSnapshot>>();
    for (const item of state.work) {
      const migrated = readNativeQueueOrigin(item);
      if (migrated && !migrated.confirmed) continue;
      const origin = migrated
        ? (nativeOrigin?.get(leadId, lane.id, migrated.requestId, session) as
            | Pick<
                (typeof origins)[number],
                "requestId" | "deviceId" | "managed" | "workspaceId" | "executionMode" | "nativeId"
              >
            | undefined)
        : byItem.get(item.id);
      if (
        !origin ||
        Boolean(origin.managed) !== (row.session_id === session) ||
        origin.deviceId !== item.originDeviceId ||
        !canWithdraw(item)
      )
        continue;
      if (row.session_id !== session) {
        if (!origin.workspaceId || !origin.executionMode) continue;
        const scope = {
          key: row.session_id,
          sessionId: session,
          workspaceId: origin.workspaceId,
          executionMode: origin.executionMode,
          ...(migrated && { nativeId: origin.nativeId }),
        };
        let facts = snapshots.get(origin.workspaceId);
        if (!facts) {
          facts = queueEvidenceSnapshot(database, state.work, scope);
          snapshots.set(origin.workspaceId, facts);
        }
        if (!serialPersonalQueueIsVerified(database, state.work, item, scope, facts)) continue;
      }
      const attempt = personalQueueClaim(database, item.requestId);
      const privateEvidence = attempt && readQueueFact(attempt.evidence);
      const typedScope =
        origin.workspaceId && origin.executionMode
          ? {
              sessionId: session,
              workspaceId: origin.workspaceId,
              executionMode: origin.executionMode,
            }
          : undefined;
      const scope = {
        ...typedScope,
        operation: "send",
        requestId: item.requestId,
        sessionId: session,
        deviceId: item.deviceId,
        runtimeBootId: state.bootId,
      };
      const exactAttempt = (boot: unknown) => {
        const scheduled =
          typedScope &&
          queuedClaimRequest(
            item,
            session,
            boot,
            privateEvidence?.expectedRevision,
            typedScope.executionMode,
          );
        return (
          attempt &&
          scheduled &&
          belongsToScheduledSend(attempt, privateEvidence, scheduled, {
            ...scope,
            expectedRevision: scheduled.expectedRevision,
          })
        );
      };
      const prepared =
        attempt?.phase === "prepared" &&
        attempt.result === null &&
        privateEvidence?.operation === "send" &&
        (row.session_id === session || (item.status === "claimed" && exactAttempt(state.bootId))) &&
        !hasControlRefusalCounterevidence(privateEvidence, scope);
      const refused =
        typedScope &&
        (row.session_id === session || exactAttempt(privateEvidence?.runtimeBootId)) &&
        unwrittenQueueClaim(database, item.requestId, typedScope, item.deviceId);
      if (
        attempt &&
        (attempt.session_id !== session ||
          attempt.device_id !== item.deviceId ||
          attempt.claim_version !== 1 ||
          (!prepared && !refused))
      )
        continue;
      authorizeQueueEvidenceWrite("withdrawal", session, lane.sessionId, [
        leadId,
        lane,
        row.session_id,
        state.revision,
        item,
        reason,
        origin,
      ]);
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
      const originClaim = personalQueueClaim(database, origin.requestId);
      if (
        !originClaim ||
        typeof originClaim.fingerprint !== "string" ||
        typeof originClaim.device_id !== "string" ||
        !readQueueFact(originClaim.evidence)
      )
        throw new Error("control-outcome-unconfirmed");
      settle.set(origin.requestId, {
        requestId: origin.requestId,
        sessionId: originClaim.session_id,
        deviceId: originClaim.device_id,
        fingerprint: originClaim.fingerprint,
        evidence: readQueueFact(originClaim.evidence)!,
        result: { ...refusal, requestId: origin.requestId },
      });
      if (prepared) {
        authorizeQueueEvidenceWrite("withdrawal", item.requestId, attempt!.request_id, [
          session,
          item,
          attempt,
          refusal,
        ]);
        const attemptClaim = personalQueueClaim(database, item.requestId);
        if (
          !attemptClaim ||
          typeof attemptClaim.fingerprint !== "string" ||
          typeof attemptClaim.device_id !== "string" ||
          !readQueueFact(attemptClaim.evidence)
        )
          throw new Error("control-outcome-unconfirmed");
        settle.set(item.requestId, {
          requestId: item.requestId,
          sessionId: attemptClaim.session_id,
          deviceId: attemptClaim.device_id,
          fingerprint: attemptClaim.fingerprint,
          evidence: readQueueFact(attemptClaim.evidence)!,
          result: {
            ...refusal,
            requestId: item.requestId,
            sessionId: session,
            runtimeBootId: state.bootId,
          },
        });
      }
      settledOrigins.set(item.id, origin.requestId);
      withdrawn.push({ origin: origin.requestId, attempt: prepared ? item.requestId : undefined });
    }
    if (settledOrigins.size) {
      state.settledRequests = state.settledRequests.slice(-200);
      state.revision++;
      commitQueueStoreChange(database, row.session_id, row.record, state, {
        action: "withdraw-worker",
        origins: settledOrigins,
        receipts: settle,
      });
    }
  }
  return withdrawn;
}

function canWithdraw(item: ClaudeHostWork): boolean {
  return (
    item.kind === "queue" &&
    (item.status === "pending" || item.status === "claimed") &&
    item.dispatchedAt === undefined &&
    item.outcomeUnconfirmed !== true
  );
}

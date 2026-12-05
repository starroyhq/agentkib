import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ClaudeHostState, ClaudeHostWork } from "../agents/claude/claude-host-state";
import {
  active,
  claudeScheduleBlocksWork,
  claudeUserScheduleStopped,
  clearClaudeSchedulePause,
} from "../agents/claude/claude-schedule-recovery";
import {
  firstClaudeQueueWork,
  pausedClaudeWorkerItems,
} from "../agents/claude/claude-worker-delegation";
import {
  finishControlReceiptInTransaction,
  replayControlReceiptInTransaction,
} from "./control-receipts";

export type PersonalSendAdmission = {
  sessionId: string;
  deviceId: string;
  requestId: string;
  fingerprint: string;
  runtimeBootId: string;
  workspaceId: string;
  expectedRevision: number;
  executionMode: "claude-managed" | "dsh-follower";
  historyInputHash?: string;
  publicInputHash?: string;
};

export function enqueuePersonalSend(
  database: DatabaseSync,
  state: ClaudeHostState,
  admission: PersonalSendAdmission,
  readInput: () => { input: unknown; requiresAttachments: boolean },
  reportsPaused: () => boolean,
): { ack: Record<string, unknown>; appended: boolean } | undefined {
  const { sessionId, requestId, deviceId, runtimeBootId, fingerprint, ...evidence } = admission;
  const previous = replayControlReceiptInTransaction(database, requestId, fingerprint, false);
  if (previous) return { ack: previous, appended: false };

  const claude = evidence.executionMode === "claude-managed";
  const resumeQuota = claude && state.paused && state.reason === "usage-limit";
  const resumed = { ...state, paused: false };
  if (
    (state.paused && !resumeQuota) ||
    (claude && claudeUserScheduleStopped(state)) ||
    claudeScheduleBlocksWork(resumed, "queue")
  )
    return;

  const waiting = state.work.filter(
    (item) =>
      item.kind === "queue" &&
      (item.status === "pending" || item.status === "claimed") &&
      !item.requiresUpgradeResume,
  );
  const held = pausedClaudeWorkerItems(database, sessionId, waiting);
  const earlierReport =
    claude &&
    !claudeScheduleBlocksWork(resumed, "report") &&
    pendingReport(state) &&
    !reportsPaused();
  if (!earlierReport && !waiting.some(({ id }) => !held.has(id))) return;
  if (state.work.filter(active).length >= 100) throw new Error("queue-limit");

  const item: ClaudeHostWork = {
    ...readInput(),
    // Queue edits can replace originRequestId. The item ID keeps its admission binding.
    id: requestId,
    requestId: randomUUID(),
    originRequestId: requestId,
    deviceId,
    originDeviceId: deviceId,
    kind: "queue",
    status: "pending",
    createdAt: new Date().toISOString(),
    report: null,
    usage: null,
  };
  if (
    claude &&
    Buffer.byteLength(JSON.stringify(state.work)) + Buffer.byteLength(JSON.stringify(item)) >
      64 * 1024 * 1024
  )
    throw new Error("queue-storage-limit");
  state.work.push(item);
  if (claude) {
    state.usageLimit = null;
    if (resumeQuota) clearClaudeSchedulePause(state);
    if (state.goal?.status === "active") {
      state.goal.status = "paused";
      state.goal.reason = "user-message";
    }
  }
  state.revision++;

  const ack = {
    accepted: true,
    completed: false,
    controlOutcome: "accepted",
    status: "queued",
    sessionId,
    requestId,
    runtimeBootId,
    queuedSubmission: {
      id: item.id,
      requestId: item.requestId,
      clientUserMessageId: requestId,
      status: item.status,
    },
  };
  finishControlReceiptInTransaction(database, {
    sessionId,
    requestId,
    deviceId,
    fingerprint,
    evidence: { ...evidence, runtimeBootId, operation: "send" },
    result: ack,
  });
  return { ack, appended: true };
}

const pendingReport = (state: ClaudeHostState) =>
  state.work.find(
    (work) => work.kind === "report" && work.status === "pending" && !work.requiresUpgradeResume,
  );

/** A queued send is a FIFO boundary for reports already in this session's schedule. */
export function firstQueueBeforeAutomaticWork(
  database: DatabaseSync,
  sessionId: string,
  state: ClaudeHostState,
  reportsPaused: () => boolean,
): ClaudeHostWork | undefined {
  const queued = firstClaudeQueueWork(database, sessionId, state.work);
  if (!queued?.originRequestId || claudeScheduleBlocksWork(state, "report")) return queued;
  const report = pendingReport(state);
  if (!report || state.work.indexOf(report) > state.work.indexOf(queued)) return queued;
  return hasPersonalQueuedSend(database, sessionId, [queued]) && !reportsPaused() ? report : queued;
}

export function hasPersonalQueuedSend(
  database: DatabaseSync,
  sessionId: string,
  work: readonly ClaudeHostWork[],
): boolean {
  const candidates = work.filter((item) => item.kind === "queue" && active(item));
  if (candidates.length === 0) return false;
  return !!database
    .prepare(`
      SELECT 1 FROM managed_commands
      WHERE request_id IN (SELECT value FROM json_each(?)) AND session_id=? AND phase='resolved'
        AND json_extract(evidence, '$.operation')='send'
        AND json_extract(result, '$.queuedSubmission.id')=request_id
      LIMIT 1
    `)
    .get(JSON.stringify(candidates.map(({ id }) => id)), sessionId);
}

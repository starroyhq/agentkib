import type { DatabaseSync } from "node:sqlite";
import { preserveWorkerOutcome } from "../../orchestration-tool-results";
import { armUsageLimit, usageLimitContinue } from "../../usage-limit";
import type { ClaudeHostState, ClaudeHostStateStore, ClaudeHostWork } from "./claude-host-state";

export type TaskStartObserver = (sessionId: string, requestId: string) => void;

export function observeScheduledStart(
  store: Pick<ClaudeHostStateStore, "peek">,
  sessionId: string,
  requestId: string,
  notify?: TaskStartObserver,
): void {
  if (!notify) return;
  preserveWorkerOutcome(() => {
    // A queued task is dispatched under a fresh ID. Edits replace its original request.
    const scheduled = store.peek(sessionId)?.work.find((item) => item.requestId === requestId);
    notify(sessionId, scheduled?.originRequestId ?? requestId);
  });
}

type SchedulePermit = { sessionId: string; item: ClaudeHostWork };

export const unconfirmedQueuePause = "scheduled-input-unconfirmed";

export function clearClaudeSchedulePause(state: ClaudeHostState) {
  state.paused = state.queueResumeRequired === true;
  state.reason = state.paused ? unconfirmedQueuePause : null;
}

export function resumeClaudeScheduleQueue(state: ClaudeHostState, resumeUnconfirmed = true) {
  if (state.queueResumeRequired || state.reason === unconfirmedQueuePause) {
    if (!resumeUnconfirmed) return;
    delete state.queueResumeRequired;
    if (state.reason !== unconfirmedQueuePause) return;
  }
  const resetsAt = state.usageLimit?.resetsAt;
  if (
    state.reason === "usage-limit" &&
    state.usageLimit &&
    (resetsAt == null || resetsAt > Date.now())
  )
    return;
  clearClaudeSchedulePause(state);
}

export function armClaudeScheduleUsageLimit(state: ClaudeHostState, bootId: string) {
  const armed = armUsageLimit(state.usageLimit, { bootId });
  if (!armed) throw new Error("usage-limit-continue-unavailable");
  state.usageLimit = armed;
  if (!state.paused || state.reason === unconfirmedQueuePause) {
    state.paused = true;
    state.reason = "usage-limit";
  }
  return {};
}

export function fenceClaudeSchedulePermit(
  permits: Map<string, SchedulePermit>,
  sessionId: string,
  bootId: string,
  target: Record<string, unknown>,
): boolean {
  const { permitId, runtimeBootId, itemId, requestId, deviceId } = target;
  if (typeof itemId !== "string" || !itemId || typeof permitId !== "string" || !permitId)
    return false;

  const matches = (permit: SchedulePermit) =>
    permit.sessionId === sessionId &&
    permit.item.id === itemId &&
    permit.item.requestId === requestId &&
    permit.item.deviceId === deviceId;
  const current = permits.get(permitId);
  if (current && (runtimeBootId !== bootId || !matches(current))) return false;
  // A newer permit may own the claim after the original expired. Leave it intact.
  for (const [id, permit] of permits)
    if (id !== permitId && permit.sessionId === sessionId && permit.item.id === itemId)
      return false;
  if (current) permits.delete(permitId);
  return true;
}

export function claudeScheduleListEntry(
  record: { id: string; workspaceId: string },
  live: { revision?: unknown; ownershipReason?: unknown },
  host: ClaudeHostState,
  next: ClaudeHostWork | null,
) {
  return {
    sessionId: record.id,
    workspaceId: record.workspaceId,
    runtimeBootId: host.bootId,
    revision: live.revision,
    ownershipBlocked: Boolean(live.ownershipReason),
    scheduleRevision: host.revision,
    paused: host.paused,
    reason: host.reason,
    // The scheduler asks the backend to continue when the usage limit clears.
    continueAt:
      host.paused &&
      host.reason === "usage-limit" &&
      usageLimitContinue(host.usageLimit, host.bootId) !== "never"
        ? host.usageLimit!.continueAt
        : null,
    next: next
      ? {
          itemId: next.id,
          requestId: next.requestId,
          originRequestId: next.originRequestId,
          deviceId: next.deviceId,
          originDeviceId: next.originDeviceId,
          kind: next.kind,
          requiresAttachments: next.requiresAttachments,
          goalGeneration: next.goalGeneration,
        }
      : null,
  };
}

type ScheduleReceipt = {
  phase: string;
  session_id: string;
  device_id: string;
  evidence: string | null;
  result: string | null;
};

export function scheduleReceipt(
  database: DatabaseSync,
  requestId: string,
): ScheduleReceipt | undefined {
  return database
    .prepare(
      "SELECT phase,session_id,device_id,evidence,result FROM managed_commands WHERE request_id=?",
    )
    .get(requestId) as ScheduleReceipt | undefined;
}

export function receiptObject(json: string | null): Record<string, unknown> | null {
  if (!json) return null;
  try {
    const value: unknown = JSON.parse(json);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function matchesScheduleReceipt(row: ScheduleReceipt, sessionId: string, deviceId: string) {
  if (row.session_id !== sessionId || row.device_id !== deviceId) return false;
  const evidence = receiptObject(row.evidence);
  return evidence?.operation === "send" && evidence.executionMode === "claude-managed";
}

export function receiptProvesScheduleDelivery(result: Record<string, unknown> | null): boolean {
  return (
    result?.completed === true ||
    result?.completionObserved === true ||
    (result?.accepted === true && result.reconciled === true)
  );
}

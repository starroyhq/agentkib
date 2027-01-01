import { isDeepStrictEqual } from "node:util";
import type { DatabaseSync } from "node:sqlite";
import { REMOTE_ERROR_CODES as reasons } from "@agentkib/runtime-protocol";
import { withManagedLedgerReader } from "../../managed-ledger";
import {
  combineEffectSources,
  withEffectPreparation,
  type EffectSourceCheck,
} from "../../managed/effect-permission";
import {
  readQueuedWorkerTaskOwner,
  queuedWorkerTaskRequestId,
} from "../../orchestration-turn-sources";
import {
  captureQueuedReviewEffect,
  captureQueuedWorkerEffect,
} from "../../orchestration/worker-effect";
import { hasQueueItems } from "../../orchestration/worker-dispatch-types";
import { retainedLeadGeneration } from "../../orchestration/queued-lead-report";
import { claudeWorkerDispatchInput } from "./claude-host-control-input";
import type { ClaudeHostStateStore } from "./claude-host-state";
import type { ClaudeHostState, ClaudeHostWork } from "./claude-host-state-record";
import { registeredClaudeReviewTask } from "./claude-review-delegation";
import { ClaudeWorkerSourceRefused } from "./claude-runner-errors";
import { claudeScheduleBlocksWork, type ClaudeSchedulePermit } from "./claude-schedule-recovery";

function withheld(
  code: ConstructorParameters<typeof ClaudeWorkerSourceRefused>[0] = reasons.delegationPaused,
): never {
  throw new ClaudeWorkerSourceRefused(code);
}

function workerQueueOwner(
  database: DatabaseSync,
  sessionId: string,
  workspaceId: string,
  item: ClaudeHostWork,
) {
  const review = item.workerReview;
  if (review) {
    if (
      item.deviceId !== item.originDeviceId ||
      !registeredClaudeReviewTask(
        database,
        sessionId,
        review.requestId,
        item.originDeviceId,
        review,
      )
    )
      withheld();
    const assignment = database
      .prepare(
        "SELECT lane_id FROM orchestration_worker_tasks WHERE lead_id=? AND request_id=? AND source='host-forwarded'",
      )
      .all(review.leadId, review.requestId);
    if (assignment.length !== 1 || typeof assignment[0]?.lane_id !== "string") withheld();
    return { leadId: review.leadId, laneId: assignment[0].lane_id };
  }
  const original = item.originRequestId
    ? queuedWorkerTaskRequestId(database, sessionId, item.id, item.originRequestId)
    : undefined;
  const binding =
    hasQueueItems(database) &&
    database
      .prepare(`
    SELECT binding.dispatch_id, dispatch.lead_id, dispatch.lane_id, dispatch.workspace_id
    FROM worker_dispatch_queue_items binding
    LEFT JOIN worker_dispatches dispatch ON dispatch.request_id=binding.dispatch_id
    WHERE binding.worker_id=? AND binding.work_id=?
  `)
      .get(sessionId, item.id);
  if (binding && typeof binding.dispatch_id !== "string") withheld();
  const taskId = binding ? String(binding.dispatch_id) : original;
  if (!taskId) return null;
  const owner = readQueuedWorkerTaskOwner(database, sessionId, taskId);
  if (
    !owner ||
    owner.paused ||
    (binding &&
      (binding.workspace_id !== workspaceId ||
        binding.lead_id !== owner.leadId ||
        binding.lane_id !== owner.laneId ||
        (original && original !== taskId)))
  )
    withheld();
  return { leadId: owner.leadId, laneId: owner.laneId, taskId };
}

function reportQueueOwner(database: DatabaseSync, sessionId: string, item: ClaudeHostWork) {
  const generation = retainedLeadGeneration(database, sessionId);
  if (!generation) withheld(reasons.authorizationChanged);
  const owner = database
    .prepare(`
    SELECT json_extract(record,'$.deviceId') AS deviceId, json_extract(record,'$.reason') AS reason
    FROM orchestration_leads WHERE session_id=?
  `)
    .get(sessionId);
  if (owner?.deviceId !== item.deviceId) withheld(reasons.authorizationChanged);
  if (!item.independentReport && owner.reason === "user-paused") withheld();
  return { leadId: sessionId, laneId: "", generation };
}

/** The accepted row starts its own delivery attempt without the old caller's wait lifetime. */
function captureClaudeScheduledWork(
  dataDir: string,
  sessionId: string,
  workspaceId: string,
  item: ClaudeHostWork,
  current: () => ClaudeHostState | null,
  database: DatabaseSync,
) {
  const ownerOf = (db: DatabaseSync) => ({
    owner:
      item.kind === "report"
        ? reportQueueOwner(db, sessionId, item)
        : item.kind === "queue"
          ? workerQueueOwner(db, sessionId, workspaceId, item)
          : null,
  });
  const readOwner = () => {
    try {
      return (
        withManagedLedgerReader(dataDir, ownerOf, "no-wait") ?? withheld(reasons.receiptUnavailable)
      );
    } catch (error) {
      if (error instanceof ClaudeWorkerSourceRefused) throw error;
      withheld(reasons.receiptUnavailable);
    }
  };
  const { owner } = ownerOf(database);
  const continuity =
    owner && !item.independentReport
      ? item.workerReview
        ? captureQueuedReviewEffect(dataDir, owner.leadId, owner.laneId)
        : captureQueuedWorkerEffect(dataDir, owner.leadId, owner.laneId)
      : undefined;
  const guard = withEffectPreparation(() => {
    const state = current();
    const next = state?.work.find(({ id }) => id === item.id);
    if (
      !state ||
      !next ||
      next.requestId !== item.requestId ||
      next.deviceId !== item.deviceId ||
      next.kind !== item.kind ||
      next.withdrawnBy ||
      (next.status !== "claimed" && next.status !== "dispatched") ||
      (item.kind !== "goal" && !isDeepStrictEqual(next.input, item.input)) ||
      !isDeepStrictEqual(next.workerReportIds, item.workerReportIds) ||
      claudeScheduleBlocksWork(state, item.kind)
    )
      withheld();
    if (!isDeepStrictEqual(readOwner().owner, owner)) withheld(reasons.authorizationChanged);
  });
  return combineEffectSources(guard, continuity);
}

export function claimClaudeScheduledWork(
  host: Pick<ClaudeHostStateStore, "dataDir" | "claimWith" | "peek">,
  { id, workspaceId }: { id: string; workspaceId: string },
  value: Record<string, unknown>,
) {
  const { itemId, deviceId, requestId } = value;
  if (typeof itemId !== "string" || typeof deviceId !== "string")
    throw new Error("stale-schedule-item");
  return host.claimWith(id, itemId, deviceId, (item, database) => {
    if (item.requestId !== requestId) throw new Error("stale-schedule-item");
    const source = captureClaudeScheduledWork(
      host.dataDir,
      id,
      workspaceId,
      item,
      () => host.peek(id),
      database,
    );
    return { item, source };
  });
}

type ClaudeScheduleTarget = { nativeId: string; workspaceId: string; released: boolean };
export function sameClaudeScheduleTarget(
  captured: ClaudeScheduleTarget,
  current: ClaudeScheduleTarget | null,
) {
  return (
    current &&
    !current.released &&
    current.nativeId === captured.nativeId &&
    current.workspaceId === captured.workspaceId
  );
}

export function claudeScheduledSend(
  value: Record<string, unknown>,
  bootId: string,
  permit: ClaudeSchedulePermit,
  source: EffectSourceCheck,
) {
  return claudeWorkerDispatchInput(
    {
      operation: "send",
      sessionId: permit.sessionId,
      requestId: permit.item.requestId,
      deviceId: permit.item.deviceId,
      runtimeBootId: bootId,
      expectedRevision: permit.revision,
      experimentalEnabled: true,
      input: permit.item.input,
      schedulePermitId: value.permitId,
    },
    source,
  );
}

export function schedulePermitSource(
  retained: ClaudeSchedulePermit,
  current: () => boolean,
  ownsTarget: () => boolean,
) {
  const target = withEffectPreparation(
    () => {
      if (!ownsTarget()) withheld(reasons.authorizationChanged);
    },
    (clock) => {
      if (!current() || (clock?.wall ?? Date.now()) > retained.expiresAt)
        withheld(reasons.authorizationChanged);
    },
  );
  return combineEffectSources(retained.source, target);
}

export function claudeSchedulePrepared(
  permitId: string,
  permit: ClaudeSchedulePermit,
  runtimeBootId: string,
) {
  return {
    accepted: true,
    permitId,
    itemId: permit.item.id,
    requestId: permit.item.requestId,
    deviceId: permit.item.deviceId,
    sessionId: permit.sessionId,
    runtimeBootId,
    expectedRevision: permit.revision,
    expiresAt: permit.expiresAt,
  };
}

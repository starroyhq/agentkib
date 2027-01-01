import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { ClaudeHostWork } from "../agents/claude/claude-host-state-record";
import { withManagedLedgerReader } from "../managed-ledger";
import {
  combineEffectSources,
  mapEffectRejection,
  withEffectPreparation,
  type EffectSourceCheck,
} from "../managed/effect-permission";
import { readQueuedWorkerTaskOwner } from "../orchestration-turn-sources";
import { captureQueuedWorkerEffect } from "../orchestration/worker-effect";
import { watchDshQueuePause } from "./dsh-queue-pause-epoch";
import { sameQueuedDispatchAttempt } from "./serial-queue-dispatch";
import {
  captureSerialQueueReportEffect,
  scopeUsesDshReportEffect,
  type SerialQueueReportHandoff,
} from "./serial-queue-reservation";
import type { SerialQueueScope } from "./serial-queue-requests";
import type { SerialSessionQueue } from "./serial-session-queue";

export function captureDshQueuedEffect(
  host: Pick<SerialSessionQueue, "scope" | "stateStore">,
  scope: SerialQueueScope,
  {
    item,
    workerTaskRequestId,
    reportEffect,
    expiresAt,
  }: {
    item: ClaudeHostWork;
    workerTaskRequestId?: string;
    reportEffect?: EffectSourceCheck;
    expiresAt: number;
  },
  dispatchAt: () => number | undefined,
  verifyBeforeMark: () => void,
  reports: SerialQueueReportHandoff,
) {
  if (scopeUsesDshReportEffect(scope) && !reportEffect)
    throw new Error("schedule-permit-unavailable");
  const { dataDir } = host.stateStore;
  const readOwner = (requestId: string) =>
    withManagedLedgerReader(
      dataDir,
      (database) => readQueuedWorkerTaskOwner(database, scope.sessionId, requestId),
      "no-wait",
    );
  const owner = workerTaskRequestId ? readOwner(workerTaskRequestId) : undefined;
  if (workerTaskRequestId && (!owner || owner.paused))
    throw new Error(REMOTE_ERROR_CODES.delegationPaused);
  const worker = owner && captureQueuedWorkerEffect(dataDir, owner.leadId, owner.laneId);
  const report = captureSerialQueueReportEffect(dataDir, scope, item, reports, dispatchAt);
  const pause = watchDshQueuePause(dataDir, scope.key);
  const check = withEffectPreparation(
    () => {
      const dispatchedAt = dispatchAt();
      if (dispatchedAt === undefined) verifyBeforeMark();
      if (owner && workerTaskRequestId) {
        const liveOwner = readOwner(workerTaskRequestId);
        if (
          !liveOwner ||
          liveOwner.paused ||
          liveOwner.leadId !== owner.leadId ||
          liveOwner.laneId !== owner.laneId
        )
          throw new Error(REMOTE_ERROR_CODES.delegationPaused);
      }
      const authority = host.scope(scope.sessionId);
      const state = host.stateStore.readableQueueForDrain(scope.key);
      const attempt = state?.work.find(({ id }) => id === item.id);
      if (
        authority?.key !== scope.key ||
        authority.runtimeBootId !== scope.runtimeBootId ||
        !state ||
        !attempt ||
        attempt.withdrawnBy ||
        attempt.requiresUpgradeResume ||
        !sameQueuedDispatchAttempt(attempt, item) ||
        attempt.dispatchedAt !== dispatchedAt ||
        attempt.status !== (dispatchedAt === undefined ? "claimed" : "dispatched")
      )
        throw new Error("schedule-permit-unavailable");
    },
    (clock) => {
      if (!pause.current() || !clock || clock.wall >= expiresAt)
        throw new Error("schedule-permit-unavailable");
      worker?.(clock);
    },
  );
  const dshReport =
    reportEffect &&
    mapEffectRejection(reportEffect, (error) => {
      if (error instanceof Error) reports.refused(error);
      return error;
    });
  return { check: combineEffectSources(check, report, dshReport), release: pause.release };
}

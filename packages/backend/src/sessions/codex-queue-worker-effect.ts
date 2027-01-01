import type { DatabaseSync } from "node:sqlite";
import { mapEffectRejection } from "../managed/effect-permission";
import { readQueuedWorkerTaskOwner } from "../orchestration-turn-sources";
import { captureQueuedWorkerEffect } from "../orchestration/worker-effect";
import type { SerialQueueScope } from "./serial-queue-requests";

function staleAttempt(): Error {
  return new Error("schedule-permit-unavailable");
}

/** Capture the assignment of this claimed attempt before any native queue round trip. */
export function captureCodexQueueWorkerEffect(
  dataDir: string,
  database: DatabaseSync,
  scope: SerialQueueScope,
  workerTaskRequestId?: string,
) {
  if (!workerTaskRequestId) return;
  const owner = readQueuedWorkerTaskOwner(database, scope.sessionId, workerTaskRequestId);
  if (!owner)
    return () => {
      throw staleAttempt();
    };
  return mapEffectRejection(
    captureQueuedWorkerEffect(dataDir, owner.leadId, owner.laneId),
    staleAttempt,
  );
}

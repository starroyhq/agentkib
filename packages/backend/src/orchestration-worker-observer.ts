import { terminalOwnerKey } from "./sessions/event-clock";
import type { OrchestrationService, WorkerObserver } from "./orchestration-service";
import { preserveWorkerOutcome } from "./orchestration-tool-results";

/** Observations never block the native session protocol. */
export function workerObserver(
  orchestration: () => OrchestrationService | undefined,
): WorkerObserver {
  return {
    taskStarted: (sessionId, requestId, turnId, updateTitle, continuation, queueItemId) => {
      preserveWorkerOutcome(() => {
        const current = orchestration();
        current?.workerTaskStarted(
          sessionId,
          requestId,
          turnId,
          updateTitle,
          continuation,
          queueItemId,
        );
      });
    },
    terminalOwner: (id) => terminalOwnerKey(orchestration()?.registry.leadOfLane(id)),
    turnEnded: (sessionId, turnId, outcome, durationMs, historyTurnId, replyText, ...evidence) => {
      void orchestration()
        ?.laneTurnEnded(
          sessionId,
          turnId,
          outcome,
          durationMs,
          historyTurnId,
          replyText,
          ...evidence,
        )
        .catch(() => undefined);
    },
    waiting: (sessionId, turnId, status) => {
      void orchestration()
        ?.laneWaiting(sessionId, turnId, status)
        .catch(() => undefined);
    },
    controlled: (sessionId, operation, nativeDispatched) => {
      try {
        const service = orchestration();
        if (nativeDispatched) service?.laneControlled(sessionId, operation, true);
        else service?.laneControlled(sessionId, operation);
      } catch {
        // The person's control has its own result, independent of delegation.
      }
    },
    isWorker: (sessionId) => !!orchestration()?.registry.leadOfLane(sessionId),
  };
}

import type { OrchestrationService, WorkerObserver } from "./orchestration-service";
import { preserveWorkerOutcome } from "./orchestration-tool-results";

/** Observations never block the native session protocol. */
export function workerObserver(
  orchestration: () => OrchestrationService | undefined,
): WorkerObserver {
  return {
    taskStarted: (sessionId, requestId) => {
      preserveWorkerOutcome(() => {
        const current = orchestration();
        if (current?.registry.taskStarted(sessionId, requestId)) current.delegationChanged();
      });
    },
    turnEnded: (sessionId, turnId, outcome, durationMs, historyTurnId, replyText) => {
      void orchestration()
        ?.laneTurnEnded(sessionId, turnId, outcome, durationMs, historyTurnId, replyText)
        .catch(() => undefined);
    },
    waiting: (sessionId, turnId, status) => {
      void orchestration()
        ?.laneWaiting(sessionId, turnId, status)
        .catch(() => undefined);
    },
    controlled: (sessionId, operation) => {
      try {
        orchestration()?.laneControlled(sessionId, operation);
      } catch {
        // The person's control has its own result, independent of delegation.
      }
    },
    isWorker: (sessionId) => !!orchestration()?.registry.leadOfLane(sessionId),
  };
}

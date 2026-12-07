import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { OrchestrationService } from "../orchestration-service";
import { traceWorkerFailure } from "../orchestration-tool-results";

export async function completeSessionDeletion(
  service: Pick<
    OrchestrationService,
    "registry" | "release" | "removeWorker" | "userTodos" | "delegationChanged"
  >,
  sessionId: string,
): Promise<void> {
  const started = performance.now();
  let todoSourcesChanged = false;
  try {
    const owner = service.registry.leadOfLane(sessionId);
    if (owner)
      try {
        service.removeWorker(owner.lead.sessionId, sessionId, "session-deleted");
        return;
      } catch {
        /* Let go meanwhile. */
      }
    if (service.registry.get(sessionId))
      await service.release(sessionId, {
        sessionDeleted: true,
        onTodoSourcesChanged: () => {
          todoSourcesChanged = true;
        },
      });
    else service.registry.forgetReleasedSession(sessionId);
  } catch (error) {
    traceWorkerFailure("worker-bookkeeping", started, REMOTE_ERROR_CODES.projectAgentFailed);
    throw error;
  } finally {
    try {
      if (todoSourcesChanged) service.delegationChanged();
      else service.userTodos.sourceDeleted(sessionId);
    } catch {
      traceWorkerFailure("worker-bookkeeping", started, REMOTE_ERROR_CODES.projectAgentFailed);
    }
  }
}

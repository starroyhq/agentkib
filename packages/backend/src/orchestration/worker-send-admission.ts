import { REMOTE_ERROR_CODES, sessionProviderDeclaration } from "@agentkib/runtime-protocol";
import type { Lane, Lead } from "../orchestration-registry";

export function assertWorkerDispatchProvider(
  lane: Lane,
  current: Lead,
  session: { agent?: string; workspaceId: string } | null | undefined,
): void {
  const assigned = current.lanes.find(({ id }) => id === lane.id);
  // Compatibility: Older Worker lanes omit the Codex provider.
  if (
    !assigned ||
    assigned.sessionId !== lane.sessionId ||
    assigned.workspaceId !== lane.workspaceId ||
    (assigned.agent ?? "codex") !== (lane.agent ?? "codex") ||
    session?.agent !== (lane.agent ?? "codex") ||
    session.workspaceId !== lane.workspaceId
  )
    throw new Error(REMOTE_ERROR_CODES.workerAssignmentChanged);
}

/** This error is issued before recording a Worker task or calling its provider. */
export class WorkerDispatchAdmissionRefusal extends Error {
  constructor(
    reason:
      | typeof REMOTE_ERROR_CODES.workerAssignmentChanged
      | typeof REMOTE_ERROR_CODES.workerStaleOrDisabledControl,
  ) {
    super(reason);
  }
}

/** Admission identity carried by a production worker_send before dispatch is registered. */
export function assertWorkerDispatchRequest(
  request: Readonly<Record<string, unknown>>,
  lead: Pick<Lead, "sessionId" | "deviceId">,
  lane: Pick<Lane, "id" | "sessionId" | "workspaceId" | "agent">,
  providerRuntimeBootId?: () => string | undefined,
): void {
  const required = [
    request.sessionId,
    request.deviceId,
    request.laneId,
    request.workspaceId,
    request.runtimeBootId,
  ];
  if (required.some((value) => typeof value !== "string" || value.length === 0))
    throw new WorkerDispatchAdmissionRefusal(REMOTE_ERROR_CODES.workerAssignmentChanged);
  if (
    request.sessionId !== lane.sessionId ||
    request.deviceId !== lead.deviceId ||
    request.laneId !== lane.id ||
    request.workspaceId !== lane.workspaceId
  )
    throw new WorkerDispatchAdmissionRefusal(REMOTE_ERROR_CODES.workerAssignmentChanged);
  // ACP uses its provider's boot. Other providers validate their connection at control.
  if (
    sessionProviderDeclaration(lane.agent)?.connection?.kind === "acp" &&
    request.runtimeBootId !== providerRuntimeBootId?.()
  )
    throw new WorkerDispatchAdmissionRefusal(REMOTE_ERROR_CODES.workerStaleOrDisabledControl);
}

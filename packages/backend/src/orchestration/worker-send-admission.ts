import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { Lane, Lead } from "../orchestration-registry";

/** Admission identity carried by a production worker_send before dispatch is registered. */
export function assertWorkerDispatchRequest(
  request: Readonly<Record<string, unknown>>,
  lead: Pick<Lead, "sessionId" | "deviceId">,
  lane: Pick<Lane, "id" | "sessionId" | "workspaceId">,
  currentRuntimeBootId: string,
): void {
  const required = [
    request.sessionId,
    request.deviceId,
    request.laneId,
    request.workspaceId,
    request.runtimeBootId,
    currentRuntimeBootId,
  ];
  if (required.some((value) => typeof value !== "string" || value.length === 0))
    throw new Error(REMOTE_ERROR_CODES.workerAssignmentChanged);
  if (
    request.sessionId !== lane.sessionId ||
    request.deviceId !== lead.deviceId ||
    request.laneId !== lane.id ||
    request.workspaceId !== lane.workspaceId
  )
    throw new Error(REMOTE_ERROR_CODES.workerAssignmentChanged);
  if (request.runtimeBootId !== currentRuntimeBootId) throw new Error("stale-or-disabled-control");
}

import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { Lane, Lead } from "../orchestration-registry";

/** Admission identity carried by a production worker_send before dispatch is registered. */
export function assertWorkerDispatchRequest(
  request: Readonly<Record<string, unknown>>,
  lead: Pick<Lead, "sessionId" | "deviceId">,
  lane: Pick<Lane, "sessionId">,
): void {
  if (
    request.sessionId !== undefined &&
    (request.sessionId !== lane.sessionId || request.deviceId !== lead.deviceId)
  )
    throw new Error(REMOTE_ERROR_CODES.workerAssignmentChanged);
  if (request.sessionId !== undefined && typeof request.runtimeBootId !== "string")
    throw new Error("stale-or-disabled-control");
}

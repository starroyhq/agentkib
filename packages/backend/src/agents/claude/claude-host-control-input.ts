import { validHistoryControl } from "../../history-control-schema";
import { validClaudeDeviceId, type ClaudeHostState } from "./claude-host-state";
import { uuidPattern } from "./claude-quit-evidence";
import { claudeWorkerQueueAdmission, type ClaudeSchedulePermit } from "./claude-schedule-recovery";

export function assertClaudeHostControlInput(value: Record<string, unknown>, bootId: string) {
  const operation = value.operation as string;
  const allowed = new Set([
    "operation",
    "sessionId",
    "requestId",
    "deviceId",
    "runtimeBootId",
    "expectedRevision",
    "experimentalEnabled",
    "name",
    "model",
    "effort",
    "permissionMode",
    "resetDefaults",
    "goal",
    "text",
    "input",
    "resourceRefs",
    "historyReferences",
    "historyInputHash",
    "queuedSubmissionId",
    "queuedSubmissionIds",
    "expectedQueueAppendScope",
    "turnId",
    "publicInputHash",
  ]);
  if (
    !validClaudeDeviceId(value.deviceId) ||
    typeof value.requestId !== "string" ||
    !uuidPattern.test(value.requestId) ||
    value.runtimeBootId !== bootId ||
    value.experimentalEnabled !== true ||
    !Number.isSafeInteger(value.expectedRevision) ||
    Object.keys(value).some((key) => !allowed.has(key))
  )
    throw new Error("invalid-managed-control");
  if (!validHistoryControl({ ...value, operation })) throw new Error("invalid-history-reference");
  if (
    value.publicInputHash !== undefined &&
    (typeof value.publicInputHash !== "string" || !/^[a-f0-9]{64}$/.test(value.publicInputHash))
  )
    throw new Error("invalid-public-input-hash");
}

// Only the in-process Project Agent route can opt into task queue admission.
const workerQueue = Symbol("claude-worker-queue");

export function claudeWorkerControlInput(value: Record<string, unknown>) {
  return value.operation === "queue-add" ? { ...value, [workerQueue]: true } : value;
}

export function claudeWorkerQueueBlocked(value: Record<string, unknown>, host: ClaudeHostState) {
  return (
    Reflect.get(value, workerQueue) === true && claudeWorkerQueueAdmission(host)?.canQueue === false
  );
}

export function assertClaudeScheduleInput(value: Record<string, unknown>, bootId: string) {
  if (
    !validClaudeDeviceId(value.deviceId) ||
    typeof value.requestId !== "string" ||
    !uuidPattern.test(value.requestId) ||
    (value.operation === "schedule-recover"
      ? typeof value.runtimeBootId !== "string" ||
        !value.runtimeBootId ||
        value.runtimeBootId.length > 128
      : value.runtimeBootId !== bootId)
  )
    throw new Error("invalid-schedule-request");
}

export function assertClaudeScheduleDispatchPermit(
  permit: ClaudeSchedulePermit | undefined,
  id: string,
  value: Record<string, unknown>,
): asserts permit is ClaudeSchedulePermit {
  if (
    !permit ||
    permit.sessionId !== id ||
    permit.item.id !== value.itemId ||
    permit.item.requestId !== value.requestId ||
    permit.item.deviceId !== value.deviceId ||
    permit.expiresAt < Date.now() ||
    permit.revision !== value.expectedRevision
  )
    throw new Error("schedule-permit-unavailable");
}

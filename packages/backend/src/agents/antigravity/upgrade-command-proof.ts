import { observeAttempt, permits } from "../../sessions/evidence-adjudication";
import { transitionAuthority } from "../../sessions/transition-authority";
import {
  hasControlRefusalCounterevidence,
  type ControlAttemptScope,
} from "../../sessions/control-attempt-facts";
import type { ManagedBinding } from "../../sessions/managed-binding-record";
import { isRecord } from "./antigravity-frame-value";

export { hasNativeWriteAnchor } from "../../sessions/control-attempt-facts";

type JsonRecord = Record<string, unknown>;

export function antigravityAttemptScope(
  evidence: JsonRecord | undefined,
  deviceId: string | null,
): ControlAttemptScope {
  return {
    operation: evidence?.operation,
    deviceId,
    workspaceId: evidence?.workspaceId,
    expectedRevision: evidence?.expectedRevision,
    executionMode: evidence?.executionMode,
  };
}

export function hasAntigravityRefusalCounterevidence(
  result: JsonRecord,
  evidence: JsonRecord,
  deviceId: string | null,
  target: { requestId: string; sessionId?: string },
) {
  const scope = { ...antigravityAttemptScope(evidence, deviceId), ...target };
  const resultScope = scope.operation === "create" ? { ...scope, sessionId: null } : scope;
  return (
    hasControlRefusalCounterevidence(result, resultScope) ||
    hasControlRefusalCounterevidence(evidence, scope)
  );
}

export function hasAntigravityAcceptanceCounterevidence(
  result: JsonRecord,
  evidence: JsonRecord | undefined,
  deviceId: string | null,
  queueControl = false,
  target?: { requestId: string; sessionId: string },
) {
  const scope = { ...antigravityAttemptScope(evidence, deviceId), ...target };
  // The queue envelope is only relevant while checking the admission's custody.
  // Its detached marker is not a second claimed outcome of the local queue command.
  const observation =
    queueControl && evidence ? { ...evidence, queuedSubmission: undefined } : evidence;
  return (
    transitionAuthority({
      kind: "attempt",
      observations: [observeAttempt(result, observation, scope, "P", { localQueue: queueControl })],
      facts: permits,
      action: "handoff",
    }).verdict !== "accepted"
  );
}

export function matchesBindingOrigin(evidence: JsonRecord | undefined, binding: ManagedBinding) {
  const lease = evidence?.agyLease;
  return (
    isRecord(lease) &&
    evidence?.nativeId === binding.nativeId &&
    lease.bindingHostId === binding.hostId &&
    lease.slotId === binding.slotId &&
    lease.bindingCreatedAt === binding.createdAt
  );
}

export function exactBindingLease(evidence: JsonRecord | undefined, binding: ManagedBinding) {
  const lease = evidence?.agyLease;
  return (
    matchesBindingOrigin(evidence, binding) &&
    isRecord(lease) &&
    typeof lease.hostInstanceId === "string" &&
    lease.hostInstanceId.length > 0 &&
    Number.isSafeInteger(lease.leaseEpoch) &&
    Number(lease.leaseEpoch) > 0
  );
}

/** Partial lease metadata cannot conceal a contradictory binding identity. */
export function conflictsWithBindingOrigin(
  evidence: JsonRecord | undefined,
  binding: ManagedBinding,
) {
  const lease = evidence?.agyLease;
  return (
    (evidence?.nativeId != null && evidence.nativeId !== binding.nativeId) ||
    (lease !== undefined &&
      (!isRecord(lease) ||
        lease.bindingHostId !== binding.hostId ||
        lease.slotId !== binding.slotId ||
        (lease.bindingCreatedAt !== undefined && lease.bindingCreatedAt !== binding.createdAt)))
  );
}

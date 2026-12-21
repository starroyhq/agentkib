import type { ManagedBinding } from "../../sessions/managed-binding-record";
import { isRecord } from "./antigravity-frame-value";

type JsonRecord = Record<string, unknown>;

export function hasNativeWriteAnchor(evidence: JsonRecord | undefined) {
  return (
    evidence?.nativeMessageId != null ||
    evidence?.nativeRequestId != null ||
    evidence?.turnId != null ||
    evidence?.agyPromptTerminal != null ||
    evidence?.agyFirstPromptWritten === true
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

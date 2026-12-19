import { readUnknownManagedCommands } from "../../managed-ledger";
import { readWorkerReportNativeMessageIds } from "../../worker-report-ledger";

export const ANTIGRAVITY_EXECUTION_MODE = "antigravity-acp-managed" as const;

export type AntigravityRecoveryIdentity = {
  sessionId: string;
  nativeId: string;
  bindingHostId: string;
  slotId: string;
  leaseEpoch: number;
};

export type AntigravityRecoveryProof = Omit<AntigravityRecoveryIdentity, "sessionId">;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function antigravityRecoveryProof(value: unknown): AntigravityRecoveryProof | undefined {
  if (!object(value) || value.executionMode !== ANTIGRAVITY_EXECUTION_MODE) return;
  const lease = value.agyLease;
  if (!object(lease)) return;
  if (
    typeof value.nativeId !== "string" ||
    typeof lease.bindingHostId !== "string" ||
    typeof lease.slotId !== "string" ||
    typeof lease.leaseEpoch !== "number" ||
    !Number.isInteger(lease.leaseEpoch) ||
    lease.leaseEpoch < 1
  )
    return;
  return {
    nativeId: value.nativeId,
    bindingHostId: lease.bindingHostId,
    slotId: lease.slotId,
    leaseEpoch: lease.leaseEpoch,
  };
}

export function sameAntigravityRecoveryIdentity(
  left: AntigravityRecoveryProof | undefined,
  right: AntigravityRecoveryProof,
): boolean {
  return (
    !!left &&
    left.nativeId === right.nativeId &&
    left.bindingHostId === right.bindingHostId &&
    left.slotId === right.slotId &&
    left.leaseEpoch === right.leaseEpoch
  );
}

/** Unknown AGY writes remain fenced when their lease identity is absent or changed. */
export function hasAntigravityRecoveryFence(
  dataDir: string,
  identity: AntigravityRecoveryIdentity,
) {
  try {
    return readUnknownManagedCommands(dataDir, identity.sessionId).some(({ evidence }) => {
      if (!object(evidence) || evidence.executionMode !== ANTIGRAVITY_EXECUTION_MODE) return false;
      return !sameAntigravityRecoveryIdentity(antigravityRecoveryProof(evidence), identity);
    });
  } catch {
    return true;
  }
}

/** A native user-message anchor is the only receipt accepted for an unknown send. */
export function canSettleAntigravitySend(
  dataDir: string,
  identity: AntigravityRecoveryIdentity,
  requestId: string,
): boolean {
  let commands;
  try {
    commands = readUnknownManagedCommands(dataDir, identity.sessionId);
  } catch {
    return false;
  }
  const command = commands.find(({ requestId: id }) => id === requestId);
  if (
    !command ||
    !sameAntigravityRecoveryIdentity(antigravityRecoveryProof(command.evidence), identity)
  )
    return false;
  if (hasAntigravityRecoveryFence(dataDir, identity)) return false;
  return readWorkerReportNativeMessageIds(dataDir, identity.sessionId, requestId).length === 1;
}

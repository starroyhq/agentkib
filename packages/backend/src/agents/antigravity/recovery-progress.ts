import { createHash } from "node:crypto";
import path from "node:path";
import { userHome } from "../../mcp-config-read";
import { canonicalize } from "../../paths";
import { sharedSlotLeaseMatches } from "../../sessions/shared-slot-leases";
import { AcpUndispatchedError } from "./antigravity-acp";
import type { ReattachmentTarget } from "./recovery-attachment";
import { AntigravityRecoveryLedger } from "./recovery-ledger";
import type { AntigravityTarget } from "./session-target";
import { hasUnaccountedAntigravityWork } from "./upgrade-handoff";

type RecoveryHost = {
  dataDir: string;
  runtimeBootId: string;
  environment: NodeJS.ProcessEnv;
};

function scopeFor(binding: NonNullable<AntigravityTarget["binding"]>, authBase: string) {
  return {
    rootId: createHash("sha256").update(authBase).digest("hex"),
    bindingHostId: binding.hostId,
    slotId: binding.slotId!,
    target: {
      sessionId: binding.sessionId,
      nativeId: binding.nativeId,
      workspaceId: binding.workspaceId,
      bindingCreatedAt: binding.createdAt,
    },
  };
}

export function hasPendingAntigravityRecovery(host: RecoveryHost, target: AntigravityTarget) {
  const { binding } = target;
  if (binding?.storageScope !== "shared-slot" || !binding.slotId) return false;
  try {
    const authBase = canonicalize(path.join(userHome(host.environment), ".gemini"));
    return (
      new AntigravityRecoveryLedger(host.dataDir).pendingForBinding(scopeFor(binding, authBase)) ||
      hasUnaccountedAntigravityWork(host, target)
    );
  } catch {
    // A read failure is an unavailable proof, not an empty recovery record.
    return true;
  }
}

export function antigravitySettingsAttachGuard(
  host: RecoveryHost,
  target: AntigravityTarget,
  authorize?: () => void,
) {
  return () => {
    if (hasPendingAntigravityRecovery(host, target))
      throw new AcpUndispatchedError("control-outcome-unconfirmed");
    authorize?.();
  };
}

export async function withRecordedAntigravityRecovery<T>(
  host: RecoveryHost,
  target: ReattachmentTarget,
  attach: (markResume: () => void) => Promise<T>,
): Promise<T> {
  const { binding, closedLease, faultId } = target;
  if (!binding?.slotId || !closedLease || !faultId) return attach(() => {});
  const ledger = new AntigravityRecoveryLedger(host.dataDir);
  const fault = {
    ...scopeFor(binding, closedLease.authBase),
    faultId,
    leaseEpoch: closedLease.leaseEpoch,
  };
  const unknown = () => new AcpUndispatchedError("control-outcome-unconfirmed");
  const reserve = () => {
    try {
      return ledger.reserve(
        fault,
        "same-attachment",
        {
          runtimeBootId: host.runtimeBootId,
          hostInstanceId: closedLease.hostInstanceId,
          slotId: closedLease.slotId,
          leaseEpoch: closedLease.leaseEpoch,
        },
        Date.now(),
        (db) => sharedSlotLeaseMatches(db, closedLease),
      );
    } catch {
      throw unknown();
    }
  };
  const held = reserve();
  if (held.status !== "reserved") {
    if (held.status === "budget") throw new AcpUndispatchedError("worker-restart-rate-limit");
    throw unknown();
  }

  let marked = false;
  let attached: T;
  try {
    attached = await attach(() => (marked = true));
  } catch (error) {
    try {
      ledger.settle(held.attempt, marked ? "unknown" : "not-started");
    } catch {
      throw unknown();
    }
    throw error;
  }

  // A lost commit leaves the old reservation in place. Even a reachable
  // transport then cannot take a new prompt until the original repair is proven.
  try {
    if (ledger.settle(held.attempt, "confirmed")) return attached;
  } catch {
    throw unknown();
  }
  throw unknown();
}

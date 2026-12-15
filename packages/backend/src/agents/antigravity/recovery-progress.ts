import type { ManagedDispatchCheck } from "../../managed-ledger";
import { createHash } from "node:crypto";
import path from "node:path";
import { userHome } from "../../mcp-config-read";
import { canonicalize } from "../../paths";
import {
  sharedSlotLeaseMatches,
  type SharedSlotLeaseHandle,
} from "../../sessions/shared-slot-leases";
import type { RecoveryAttempt } from "../../sessions/worker-restart-budget";
import type { ManagedBinding } from "../../sessions/managed-bindings";
import { AcpUndispatchedError, type AcpId, type AcpWriteGuard } from "./antigravity-acp";
import { AntigravityRecoveryLedger } from "./recovery-ledger";
import type { AntigravityRunnerRecord, AntigravityTarget } from "./session-target";
import {
  AntigravityReadmissionPending,
  hasUnaccountedAntigravityWork,
  antigravityWriteConflictInLedger,
  hasAntigravityWriteConflict,
  type AntigravityWriteClaim,
} from "./upgrade-work";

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

export function hasPendingAntigravityMaintenance(
  host: Pick<RecoveryHost, "dataDir" | "environment">,
  binding: ManagedBinding,
): boolean {
  if (binding.storageScope !== "shared-slot" || !binding.slotId) return false;
  try {
    const authBase = canonicalize(path.join(userHome(host.environment), ".gemini"));
    return new AntigravityRecoveryLedger(host.dataDir).pendingForBinding(
      scopeFor(binding, authBase),
    );
  } catch {
    // A read failure is an unavailable proof, not an empty recovery record.
    return true;
  }
}

export function hasPendingAntigravityRecovery(
  host: RecoveryHost,
  target: Pick<AntigravityTarget, "binding">,
): boolean {
  const { binding } = target;
  if (binding?.storageScope !== "shared-slot" || !binding.slotId) return false;
  return (
    hasPendingAntigravityMaintenance(host, binding) || hasUnaccountedAntigravityWork(host, target)
  );
}

export function antigravitySettingsAttachGuard(
  host: RecoveryHost,
  target: AntigravityTarget,
  authorize?: ManagedDispatchCheck,
): ManagedDispatchCheck {
  return (database) => {
    if (hasPendingAntigravityRecovery(host, target))
      throw new AcpUndispatchedError("control-outcome-unconfirmed");
    authorize?.(database);
  };
}

/** Each native frame gets a fresh lock. Neither the ticket nor the lock crosses an ACP wait. */
export function antigravityWriteGuard(
  host: RecoveryHost,
  binding: ManagedBinding,
  lease: SharedSlotLeaseHandle,
  verify: ManagedDispatchCheck,
  options: {
    deadline?: number;
    attempt?: RecoveryAttempt;
    ownCommand?: AntigravityWriteClaim;
  } = {},
): AcpWriteGuard {
  return {
    deadline: options.deadline,
    submit(write) {
      const ledger = new AntigravityRecoveryLedger(host.dataDir);
      let submitted = false;
      try {
        ledger.submitWrite(
          (db) => {
            if (binding.slotId !== lease.slotId || !sharedSlotLeaseMatches(db, lease))
              throw new AcpUndispatchedError("session-unavailable");
            if (
              antigravityWriteConflictInLedger(db, host, binding, {
                pending: true,
                own: options.ownCommand,
              })
            )
              throw new AntigravityReadmissionPending();
            if (ledger.pendingForBinding(scopeFor(binding, lease.authBase), options.attempt, db))
              throw new AcpUndispatchedError("control-outcome-unconfirmed");
            try {
              verify(db);
            } catch (error) {
              if (error instanceof AcpUndispatchedError) throw error;
              throw new AcpUndispatchedError(
                error instanceof Error ? error.message : "session-unavailable",
              );
            }
          },
          () => {
            write();
            submitted = true;
          },
        );
      } catch (error) {
        if (submitted || error instanceof AcpUndispatchedError) throw error;
        throw new AcpUndispatchedError("control-outcome-unconfirmed");
      }
    },
  };
}

export type AntigravityRecoveryContinuation = (
  lease: SharedSlotLeaseHandle,
  verify: ManagedDispatchCheck,
  deadline?: number,
) => AcpWriteGuard;

export async function withRecordedAntigravityRecovery<T>(
  host: RecoveryHost,
  cached: Pick<AntigravityRunnerRecord, "binding" | "settingsScope"> | undefined,
  attach: (writes: {
    reserveClose(lease: SharedSlotLeaseHandle): ReservedAntigravityClose;
    confirmClose(): void;
    continuation: AntigravityRecoveryContinuation;
    confirmLateClose(lease: SharedSlotLeaseHandle): void;
    markResume(): void;
  }) => Promise<T>,
): Promise<T> {
  let attempt: RecoveryAttempt | undefined;
  let closeSubmitted = false;
  let closed = false;
  let resuming = false;
  let settledLate = false;
  const unknown = () => new AcpUndispatchedError("control-outcome-unconfirmed");
  const ledger = new AntigravityRecoveryLedger(host.dataDir);
  const writes = {
    reserveClose(lease: SharedSlotLeaseHandle): ReservedAntigravityClose {
      const binding = cached?.binding;
      if (!cached || !binding?.slotId || binding.slotId !== lease.slotId || attempt)
        throw unknown();
      const reserve = () => {
        try {
          return ledger.reserve(
            {
              ...scopeFor(binding, lease.authBase),
              // This scope was minted with the original attachment. DB/WAL changes
              // only affect revalidation and cannot create another repair attempt.
              faultId: cached.settingsScope,
              leaseEpoch: lease.leaseEpoch,
            },
            "same-attachment",
            {
              runtimeBootId: host.runtimeBootId,
              hostInstanceId: lease.hostInstanceId,
              slotId: lease.slotId,
              leaseEpoch: lease.leaseEpoch,
            },
            Date.now(),
            (db) => sharedSlotLeaseMatches(db, lease),
          );
        } catch {
          throw unknown();
        }
      };
      const held = reserve();
      if (held.status === "budget") throw new AcpUndispatchedError("worker-restart-rate-limit");
      if (held.status !== "reserved") throw unknown();
      attempt = held.attempt;
      const ticket = attempt;
      return (verify, submit) => {
        antigravityWriteGuard(host, binding, lease, verify, { attempt: ticket }).submit(() => {
          submit();
          closeSubmitted = true;
        });
      };
    },
    continuation(lease: SharedSlotLeaseHandle, verify: ManagedDispatchCheck, deadline?: number) {
      const binding = cached?.binding;
      if (!binding || !closed || !attempt) throw unknown();
      return antigravityWriteGuard(host, binding, lease, verify, { attempt, deadline });
    },
    confirmClose() {
      closed = true;
    },
    confirmLateClose(lease: SharedSlotLeaseHandle) {
      if (
        !attempt ||
        resuming ||
        !ledger.settle(attempt, "closed", null, (db) => sharedSlotLeaseMatches(db, lease))
      )
        throw unknown();
      closed = true;
      settledLate = true;
    },
    markResume() {
      resuming = true;
    },
  };
  let attached: T;
  try {
    attached = await attach(writes);
  } catch (error) {
    if (!attempt || settledLate) throw error;
    try {
      // An acknowledged close consumes budget even when resume is refused
      // before writing. Leave that session available for a new cold request.
      const outcome =
        closed && !resuming
          ? "closed"
          : !closeSubmitted && !closed && error instanceof AcpUndispatchedError
            ? "not-started"
            : "unknown";
      if (!ledger.settle(attempt, outcome)) throw unknown();
    } catch {
      throw unknown();
    }
    throw error;
  }

  if (!attempt) return attached;
  // A lost commit leaves the old reservation in place. Even a reachable
  // transport then cannot take a new prompt until the original repair is proven.
  try {
    if (ledger.settle(attempt, closed && !resuming ? "closed" : "confirmed")) return attached;
  } catch {
    throw unknown();
  }
  throw unknown();
}

function verifyAntigravityRecoveryWrite(host: RecoveryHost, binding: ManagedBinding) {
  if (hasAntigravityWriteConflict(host, { binding }, binding.sessionId, { pending: true }))
    throw new AntigravityReadmissionPending();
  if (hasPendingAntigravityMaintenance(host, binding))
    throw new AcpUndispatchedError("control-outcome-unconfirmed");
}

export type ReservedAntigravityClose = (verify: ManagedDispatchCheck, submit: () => void) => void;

export type ColdHistoryRecovery = {
  check(binding: ManagedBinding): void;
  writable(): Promise<void>;
  writeGuard(
    binding: ManagedBinding,
    lease: SharedSlotLeaseHandle,
    verify: () => void,
  ): AcpWriteGuard;
  close(
    binding: ManagedBinding,
    lease: SharedSlotLeaseHandle,
    expiredLoad: AcpId,
    close: (reserve: () => ReservedAntigravityClose, confirmedLate: () => void) => Promise<void>,
  ): Promise<void>;
};

export function recoverColdAntigravityHistory(
  host: RecoveryHost,
  guard: {
    blocked(sessionId: string): boolean;
    writable(): Promise<void>;
  },
): ColdHistoryRecovery {
  const check = (binding: ManagedBinding) => {
    if (guard.blocked(binding.sessionId)) throw new AcpUndispatchedError("session-busy");
    verifyAntigravityRecoveryWrite(host, binding);
  };
  return {
    check,
    writable: guard.writable,
    writeGuard: (binding, lease, verify) =>
      antigravityWriteGuard(host, binding, lease, () => {
        if (guard.blocked(binding.sessionId)) throw new AcpUndispatchedError("session-busy");
        verify();
      }),
    async close(binding, lease, expiredLoad, close) {
      const settingsScope = `history-load:${lease.hostInstanceId}:${expiredLoad}`;
      await withRecordedAntigravityRecovery(host, { binding, settingsScope }, async (writes) => {
        await close(
          () => writes.reserveClose(lease),
          () => writes.confirmLateClose(lease),
        );
        writes.confirmClose();
      });
    },
  };
}

import type { DatabaseSync } from "node:sqlite";
import type { ManagedDispatchCheck } from "../../managed-ledger";
import {
  sharedSlotLeaseMatches,
  withSharedSlotReader,
  type SharedSlotLeaseHandle,
} from "../../sessions/shared-slot-leases";
import { AcpUndispatchedError } from "./antigravity-acp";
import type { ReservedAntigravityClose } from "./recovery-progress";
import { AcpSharedOutcomeUnknown } from "./shared-process";
import type { AntigravityTrajectoryVersion } from "./antigravity-local-store";
import { sameTarget, type AntigravityRunnerRecord, type LookupTarget } from "./session-target";

export type ReattachmentTarget = LookupTarget & {
  closedLease?: SharedSlotLeaseHandle;
};

const uncertainClosures = new WeakSet<AntigravityRunnerRecord>();

export function hasUnconfirmedAntigravityClose(record: AntigravityRunnerRecord | undefined) {
  return !!record?.runner.client.transportOpen && uncertainClosures.has(record);
}

function requireSameDatabase(
  current: AntigravityTrajectoryVersion,
  original: AntigravityTrajectoryVersion,
) {
  if (!current.cliDatabaseIdentity || current.cliDatabaseIdentity !== original.cliDatabaseIdentity)
    throw new AcpUndispatchedError("session-open-elsewhere");
}

export function assertReattachmentLease(dataDir: string, lease?: SharedSlotLeaseHandle) {
  if (lease && !withSharedSlotReader(dataDir, (db) => sharedSlotLeaseMatches(db, lease)))
    throw new AcpUndispatchedError("session-open-elsewhere");
}

/**
 * After a confirmed close, AGY can flush its last changes into the same SQLite
 * file. Sample once under the original identity. The caller must still compare
 * this exact version after taking the session lease and at the resume write.
 */
export async function prepareAntigravityReattachment(
  cached: AntigravityRunnerRecord | undefined,
  target: LookupTarget,
  checks: {
    writable(): Promise<void>;
    verify(
      lease?: SharedSlotLeaseHandle,
      observeOnly?: boolean,
      database?: DatabaseSync,
    ): AntigravityTrajectoryVersion;
    prove(): AntigravityTrajectoryVersion;
    reserveClose(lease: SharedSlotLeaseHandle): ReservedAntigravityClose;
    deadline?: number;
    confirmClose(): void;
    confirmLateClose(lease: SharedSlotLeaseHandle): void;
  },
): Promise<ReattachmentTarget> {
  if (cached?.binding?.storageScope !== "shared-slot") {
    cached?.runner.close();
    if (target.binding?.storageScope === "shared-slot") {
      const proof = checks.prove();
      assertAttachmentVersion(target, proof);
    }
    return target;
  }
  if (!sameTarget(cached, target)) throw new AcpUndispatchedError("session-unavailable");
  if (hasUnconfirmedAntigravityClose(cached))
    throw new AcpUndispatchedError("control-outcome-unconfirmed");
  const original = cached.idleCliVersion;
  requireSameDatabase(checks.verify(), original);
  if (!cached.runner.client.transportOpen) {
    // There is no confirmed close in this operation. Do not adopt a new version.
    assertAttachmentVersion(target, checks.prove());
    return target;
  }

  const lease = cached.runner.sharedLease;
  if (!lease) throw new AcpUndispatchedError("session-unavailable");
  const snapshot = cached.runner.snapshot();
  const verifyClose: ManagedDispatchCheck = (database) => {
    if (!cached.runner.client.transportOpen)
      throw new AcpUndispatchedError("control-outcome-unconfirmed");
    const current = cached.runner.snapshot();
    if (!current.sendEnabled || current.status !== "idle" || current.revision !== snapshot.revision)
      throw new AcpUndispatchedError("session-busy");
    requireSameDatabase(checks.verify(lease, false, database), original);
  };
  await checks.writable();
  verifyClose();
  let reserved = false;
  try {
    await cached.runner.closeShared(
      undefined,
      () => {
        requireSameDatabase(checks.verify(lease, true), original);
        checks.confirmLateClose(lease);
      },
      {
        deadline: checks.deadline,
        submit: (write) => {
          verifyClose();
          const submit = checks.reserveClose(lease);
          reserved = true;
          submit(verifyClose, write);
        },
      },
    );
    // A disconnected runner can drop a reference without writing to ACP.
    if (!reserved) throw new AcpUndispatchedError("control-outcome-unconfirmed");
    checks.confirmClose();
  } catch (error) {
    if (error instanceof AcpSharedOutcomeUnknown || !(error instanceof AcpUndispatchedError))
      uncertainClosures.add(cached);
    throw error;
  }
  await checks.writable();
  const sampled = checks.verify(lease);
  requireSameDatabase(sampled, original);
  const proof = checks.prove();
  requireSameDatabase(proof, original);
  if (proof.cli !== sampled.cli) throw new AcpUndispatchedError("session-open-elsewhere");
  return { ...target, attachmentVersion: proof, closedLease: lease };
}

export function assertAttachmentVersion(
  target: LookupTarget,
  current: AntigravityTrajectoryVersion,
) {
  const expected = target.attachmentVersion;
  if (
    expected &&
    (current.cliDatabaseIdentity !== expected.cliDatabaseIdentity || current.cli !== expected.cli)
  )
    throw new AcpUndispatchedError("session-open-elsewhere");
}

export function residentAntigravitySendVersion(
  resident: AntigravityRunnerRecord,
  readVersion: () => AntigravityTrajectoryVersion,
) {
  const baseline = resident.idleCliVersion;
  if (!resident.runner.snapshot().sendEnabled) return baseline;
  try {
    const version = readVersion();
    if (
      version.cliDatabaseIdentity === baseline.cliDatabaseIdentity &&
      version.cli === baseline.cli
    )
      return version;
  } catch {
    // Without the resident's file evidence, resolve the target through the native list again.
  }
}

export async function antigravityPromptAdmission(
  checkWritable: () => Promise<void>,
  current: () => AntigravityTrajectoryVersion,
) {
  await checkWritable();
  const version = current();
  return {
    version,
    verify: () => {
      if (current().cli !== version.cli) throw new AcpUndispatchedError("session-open-elsewhere");
    },
  };
}

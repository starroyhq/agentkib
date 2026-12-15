import {
  sharedSlotLeaseMatches,
  withSharedSlotReader,
  type SharedSlotLeaseHandle,
} from "../../sessions/shared-slot-leases";
import { AcpUndispatchedError } from "./antigravity-acp";
import { AcpSharedOutcomeUnknown } from "./shared-process";
import type { AntigravityTrajectoryVersion } from "./antigravity-local-store";
import { sameTarget, type AntigravityRunnerRecord, type LookupTarget } from "./session-target";

export type ReattachmentTarget = LookupTarget & { closedLease?: SharedSlotLeaseHandle };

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
    verify(lease?: SharedSlotLeaseHandle): AntigravityTrajectoryVersion;
    prove(): AntigravityTrajectoryVersion;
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
  const verifyClose = () => {
    if (!cached.runner.client.transportOpen)
      throw new AcpUndispatchedError("control-outcome-unconfirmed");
    const current = cached.runner.snapshot();
    if (!current.sendEnabled || current.status !== "idle" || current.revision !== snapshot.revision)
      throw new AcpUndispatchedError("session-busy");
    requireSameDatabase(checks.verify(lease), original);
  };
  await checks.writable();
  verifyClose();
  try {
    await cached.runner.closeShared(verifyClose);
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

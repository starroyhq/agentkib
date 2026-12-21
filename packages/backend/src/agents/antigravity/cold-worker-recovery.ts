import { AcpUndispatchedError } from "./antigravity-acp";
import { traceAntigravityAdmission } from "./admission-trace";
import type { AntigravityAttachmentLifecycle } from "./attachment-lifecycle";
import { assertNoPendingAntigravityRepair } from "./resident-repair";
import type { AntigravitySessionHost } from "./session-host";
import type { AntigravityTargets, AntigravityRunnerRecord, LookupTarget } from "./session-target";
import type { AntigravitySharedBindings } from "./shared-binding";
import { hasSafeAntigravityResume } from "./upgrade-work";

type Recovery = {
  host: AntigravitySessionHost;
  targets: AntigravityTargets;
  shared: AntigravitySharedBindings;
  attachments: AntigravityAttachmentLifecycle;
  enabled(): boolean;
  connect(
    target: LookupTarget,
    revision: number,
    verify: () => void,
  ): Promise<AntigravityRunnerRecord>;
};

/** Explicit host maintenance, called after assignment checks and outside conversation reads. */
export async function recoverColdAntigravityWorker(
  { host, targets, shared, attachments, enabled, connect }: Recovery,
  sessionId: string,
  workspaceId: string,
  assigned: () => boolean,
): Promise<boolean> {
  if (!enabled() || !assigned()) return false;
  const existing = attachments.get(sessionId);
  if (existing) return existing.runner.connected;
  if (attachments.pending(sessionId)) return false;
  const started = performance.now();
  let outcome: "resumed" | "unverified" | "startup-unverified" = "unverified";
  try {
    const target = targets.boundRecoveryTarget(sessionId, workspaceId);
    const binding = target.binding;
    const owner = shared.connection(host.sessions.antigravityControlExecutable(), binding)?.owner;
    if (!owner?.recoveryTransportAvailable) {
      outcome = "startup-unverified";
      return false;
    }
    const proof = shared.source(binding);
    const initial = proof?.proveSharedWorkspace(target.nativeId, target.workspace);
    if (!initial?.cliDatabaseIdentity) return false;
    const database = initial.cliDatabaseIdentity;
    const verify = () => {
      if (!enabled() || !assigned() || attachments.get(sessionId))
        throw new AcpUndispatchedError("session-unavailable");
      targets.verifyBinding(sessionId, target);
      assertNoPendingAntigravityRepair(host.dataDir, sessionId);
      if (
        proof?.proveSharedWorkspace(target.nativeId, target.workspace).cliDatabaseIdentity !==
          database ||
        !hasSafeAntigravityResume(host, binding, database)
      )
        throw new AcpUndispatchedError("control-outcome-unconfirmed");
    };
    verify();
    // Startup can activate other sessions in the same process. Until there is a
    // complete vendor startup proof, background recovery only reuses a live transport.
    outcome = "startup-unverified";
    const flight = attachments.startReplacement(
      sessionId,
      undefined,
      (revision) => connect({ ...target, attachmentVersion: initial }, revision, verify),
      () => {},
    );
    try {
      await flight;
      outcome = "resumed";
      return true;
    } finally {
      attachments.finishReplacement(sessionId, flight);
    }
  } catch (error) {
    if (!(error instanceof AcpUndispatchedError) || error.reason !== "session-not-running")
      outcome = "unverified";
    return false;
  } finally {
    traceAntigravityAdmission({ stage: "cold-recovery", result: outcome }, started);
  }
}

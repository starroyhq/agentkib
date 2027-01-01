import { finishDelegatedAcpRestart, type DelegatedAcpRestart } from "../../managed/effect-handoff";
import { finishManagedCommandWithAuthority } from "../../managed/transition-commit";
import type { AntigravityManagedRunner } from "./antigravity-managed-runner";
import type { AntigravitySharedBindings } from "./shared-binding";
import {
  retireWorkerRestartLease,
  type WorkerRestartLease,
} from "../../orchestration-worker-restart-recovery";
import { claimManagedCommand, dispatchManagedCommand } from "../../managed-ledger";
import type { WorkerRestartRequest, WorkerRestartResult } from "../../orchestration-service";
import { controlReceiptFingerprint, stableJson } from "../../sessions/control-receipts";
import { AcpUndispatchedError } from "./antigravity-acp";
import type { AntigravityRunnerRecord } from "./session-target";
import { assertAntigravityUpgradeAdmission } from "./upgrade-work";
import { antigravityRecoveryEvidence } from "./recovery-ledger";

export async function reconcileSharedAntigravityRestart(
  dataDir: string,
  lease: WorkerRestartLease,
  resident: AntigravityManagedRunner | undefined,
  shared: AntigravitySharedBindings,
) {
  if (resident?.connected) return false;
  try {
    return (
      shared.withBindingCustody(lease.sessionId, () => retireWorkerRestartLease(dataDir, lease)) ??
      false
    );
  } catch {
    return false;
  }
}

export async function restartSharedAntigravityWorker(
  dataDir: string,
  request: WorkerRestartRequest,
  record: AntigravityRunnerRecord,
  verify: () => void,
  grant: DelegatedAcpRestart,
): Promise<WorkerRestartResult> {
  const { requestId, sessionId, deviceId, workspaceId, runtimeBootId, expectedRevision } = request;
  const result = (controlOutcome: WorkerRestartResult["controlOutcome"], reason?: string) => ({
    accepted: controlOutcome === "accepted",
    completed: controlOutcome === "accepted",
    completionObserved: controlOutcome === "accepted",
    controlOutcome,
    requestId,
    deviceId,
    workspaceId,
    operation: "worker-restart",
    runtimeBootId,
    ...(reason && { reason }),
  });
  const fingerprint = controlReceiptFingerprint(stableJson(request));
  const evidence = {
    operation: "worker-restart",
    fingerprint,
    workspaceId,
    runtimeBootId,
    expectedRevision,
    executionMode: "antigravity-acp-managed",
    ...antigravityRecoveryEvidence(record),
    cliDatabaseIdentity: record.idleCliVersion.cliDatabaseIdentity,
  };
  const submittedIntentSnapshot = {
    version: 1,
    operation: "worker-restart",
    intentId: requestId,
    requestId,
    attemptId: requestId,
    fingerprint,
    sessionId,
    workspaceId,
    deviceId,
    runtimeBootId,
    targetIdentity: {
      sessionId,
      workspaceId,
      deviceId,
      runtimeBootId,
      nativeId: record.nativeId,
      physicalLibraryIdentity: record.idleCliVersion.cliDatabaseIdentity,
      leaseGeneration: record.runner.sharedLease
        ? {
            bindingHostId: record.runner.sharedLease.bindingHostId,
            slotId: record.runner.sharedLease.slotId,
            leaseEpoch: record.runner.sharedLease.leaseEpoch,
          }
        : null,
    },
    source: "antigravity-managed-restart",
    productionEntry: "session-provider.restartWorker",
    observedAt: Date.now(),
  };
  const previous = claimManagedCommand(
    dataDir,
    requestId,
    sessionId,
    fingerprint,
    deviceId,
    evidence,
    submittedIntentSnapshot,
  );
  if (previous) {
    const outcome = previous.controlOutcome;
    if (outcome === "accepted" || outcome === "not-dispatched")
      return result(outcome, typeof previous.reason === "string" ? previous.reason : undefined);
    return result("unknown", "control-outcome-unconfirmed");
  }
  let dispatched = false;
  let outcome: WorkerRestartResult;
  try {
    await record.runner.restartShared(() => {
      verify();
      if (record.binding)
        assertAntigravityUpgradeAdmission({ dataDir, runtimeBootId }, record.binding, {
          requestId,
          sessionId,
          deviceId,
          fingerprint,
          evidence,
        });
      if (dispatched) return;
      const snapshot = record.runner.snapshot();
      if (snapshot.revision !== expectedRevision || snapshot.turnId !== request.turnId)
        throw new AcpUndispatchedError("stale-or-disabled-control");
      dispatchManagedCommand(dataDir, requestId);
      dispatched = true;
    }, grant);
    finishDelegatedAcpRestart(grant);
    outcome = result("accepted");
  } catch (error) {
    outcome = finishDelegatedAcpRestart(grant)
      ? result("unknown", "control-outcome-unconfirmed")
      : result("not-dispatched", error instanceof Error ? error.message : "worker-restart-failed");
  }
  finishManagedCommandWithAuthority(dataDir, {
    ...outcome,
    sessionId,
    runtimeBootId,
    completed: outcome.accepted,
  });
  return outcome;
}

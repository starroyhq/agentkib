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
): Promise<WorkerRestartResult> {
  const { requestId, sessionId, deviceId, workspaceId, runtimeBootId, expectedRevision } = request;
  const result = (controlOutcome: WorkerRestartResult["controlOutcome"], reason?: string) => ({
    accepted: controlOutcome === "accepted",
    controlOutcome,
    requestId,
    ...(reason && { reason }),
  });
  const fingerprint = controlReceiptFingerprint(stableJson(request));
  const evidence = {
    operation: "worker-restart",
    workspaceId,
    runtimeBootId,
    expectedRevision,
    executionMode: "antigravity-acp-managed",
  };
  const previous = claimManagedCommand(
    dataDir,
    requestId,
    sessionId,
    fingerprint,
    deviceId,
    evidence,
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
    });
    outcome = result("accepted");
  } catch (error) {
    outcome = dispatched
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

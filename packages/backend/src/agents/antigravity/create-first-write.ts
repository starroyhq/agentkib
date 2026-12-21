import {
  beginManagedLedgerWrite,
  dispatchManagedCommand,
  openManagedLedger,
} from "../../managed-ledger";
import { readManagedBindingFrom } from "../../sessions/managed-bindings";
import { sharedSlotLeaseMatches } from "../../sessions/shared-slot-leases";
import { AcpUndispatchedError } from "./antigravity-acp";
import { ANTIGRAVITY_EXECUTION_MODE } from "./recovery-ledger";
import { sameManagedBinding, type AntigravityRunnerRecord } from "./session-target";

/** Keep the original create replay key, even if the first prompt's result is lost. */
export function dispatchAntigravityFirstWrite(
  host: { dataDir: string; runtimeBootId: string },
  request: { requestId: string; deviceId: string; workspaceId: string },
  fingerprint: string,
  record: AntigravityRunnerRecord,
): void {
  const { requestId, deviceId, workspaceId } = request;
  const { binding, nativeId, runner } = record;
  if (binding?.storageScope !== "shared-slot") {
    dispatchManagedCommand(host.dataDir, requestId);
    return;
  }
  const lease = runner.sharedLease;
  const refuse = () => new AcpUndispatchedError("control-outcome-unconfirmed");
  if (
    !lease ||
    lease.slotId !== binding.slotId ||
    lease.bindingHostId !== binding.hostId ||
    binding.nativeId !== nativeId ||
    binding.workspaceId !== workspaceId
  )
    throw refuse();

  let database: ReturnType<typeof openManagedLedger> = null;
  try {
    database = openManagedLedger(host.dataDir, false, 0);
    if (!database) throw refuse();
    beginManagedLedgerWrite(database);
    const current = readManagedBindingFrom(database, binding);
    if (
      current.status !== "active" ||
      !sameManagedBinding(current.binding, binding) ||
      !sharedSlotLeaseMatches(database, lease)
    )
      throw refuse();

    const evidence = JSON.stringify({
      agyCreateSessionId: binding.sessionId,
      nativeId,
      agyLease: {
        bindingHostId: lease.bindingHostId,
        bindingCreatedAt: binding.createdAt,
        slotId: lease.slotId,
        leaseEpoch: lease.leaseEpoch,
        hostInstanceId: lease.hostInstanceId,
      },
    });
    const update = database
      .prepare(`UPDATE managed_commands SET phase='dispatched', evidence=json_patch(evidence,$evidence)
        WHERE request_id=$requestId AND session_id=$claimId AND device_id=$deviceId
          AND fingerprint=$fingerprint AND phase='prepared' AND result IS NULL
          AND json_extract(evidence,'$.operation')='create'
          AND json_extract(evidence,'$.executionMode')=$mode
          AND json_extract(evidence,'$.runtimeBootId')=$bootId
          AND json_extract(evidence,'$.workspaceId')=$workspaceId
          AND json_type(evidence,'$.agyCreateSessionId') IS NULL
          AND json_type(evidence,'$.nativeId') IS NULL
          AND json_type(evidence,'$.agyLease') IS NULL`)
      .run({
        evidence,
        requestId,
        claimId: `antigravity-create:${requestId}`,
        deviceId,
        fingerprint,
        mode: ANTIGRAVITY_EXECUTION_MODE,
        bootId: host.runtimeBootId,
        workspaceId,
      });
    if (update.changes !== 1) throw refuse();
    database.exec("COMMIT");
  } catch {
    if (database?.isTransaction) database.exec("ROLLBACK");
    throw refuse();
  } finally {
    database?.close();
  }
}

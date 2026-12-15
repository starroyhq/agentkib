import {
  beginManagedLedgerWrite,
  dispatchManagedCommand,
  openManagedLedger,
  withManagedLedgerReader,
  notifyManagedCommandResolution,
  prepareManagedCommandInTransaction,
  replayManagedCommandInTransaction,
  resolvePreparedManagedCommand,
} from "../../managed-ledger";
import { sharedSlotLeaseMatches } from "../../sessions/shared-slot-leases";
import type { AntigravityRunnerRecord } from "./session-target";
import { recordAntigravityUpgradeHandoff } from "./recovery-ledger";
import { AcpUndispatchedError } from "./antigravity-acp";
import { originalAntigravityWorkIdentity } from "./upgrade-work";
export { hasUnaccountedAntigravityWork } from "./upgrade-work";

type Host = { dataDir: string; runtimeBootId: string };
const frozen = new WeakSet<Host>();

export function antigravityUpgradeFrozen(host: Host) {
  return frozen.has(host);
}

export function antigravityWorkSlot(record: AntigravityRunnerRecord) {
  const lease = record.runner.sharedLease;
  return lease && record.binding
    ? {
        agySlot: {
          hostInstanceId: lease.hostInstanceId,
          leaseEpoch: lease.leaseEpoch,
          bindingCreatedAt: record.binding.createdAt,
          bindingHostId: lease.bindingHostId,
          slotId: lease.slotId,
          nativeId: record.binding.nativeId,
        },
      }
    : {};
}

/** Preserve the create replay key and bind its first possible write to the real session. */
export function dispatchAntigravityFirstPrompt(
  host: Host,
  request: { requestId: string; deviceId: string },
  record: AntigravityRunnerRecord,
  fingerprint: string,
) {
  const { binding, runner } = record;
  const { requestId, deviceId } = request;
  if (binding?.storageScope !== "shared-slot") {
    dispatchManagedCommand(host.dataDir, requestId);
    return;
  }
  const lease = runner.sharedLease;
  const { agySlot } = antigravityWorkSlot(record);
  const refusal = () => new AcpUndispatchedError("control-outcome-unconfirmed");
  if (
    !agySlot ||
    !lease ||
    lease.slotId !== binding.slotId ||
    lease.bindingHostId !== binding.hostId
  )
    throw refusal();
  const database = openManagedLedger(host.dataDir, false, 0);
  if (!database) throw refusal();
  try {
    beginManagedLedgerWrite(database);
    if (!sharedSlotLeaseMatches(database, lease)) throw refusal();
    const { changes } = database
      .prepare(`UPDATE managed_commands
        SET phase='dispatched', evidence=json_set(evidence,
          '$.agyCreateSessionId',$sessionId,'$.agySlot',json($slot))
        WHERE request_id=$requestId AND session_id=$claimId AND device_id=$deviceId
          AND fingerprint=$fingerprint
          AND phase='prepared' AND json_extract(evidence,'$.operation')='create'
          AND json_extract(evidence,'$.runtimeBootId')=$boot
          AND json_extract(evidence,'$.workspaceId')=$workspaceId
          AND EXISTS (SELECT 1 FROM managed_bindings
            WHERE session_id=$sessionId AND provider='antigravity' AND native_id=$nativeId
              AND storage_scope='shared-slot' AND slot_id=$slotId AND host_id=$hostId
              AND workspace_id=$workspaceId AND created_at=$createdAt AND retired_at IS NULL)`)
      .run({
        sessionId: binding.sessionId,
        slot: JSON.stringify({ ...agySlot, nativeId: binding.nativeId }),
        requestId,
        claimId: "antigravity-create:" + requestId,
        deviceId,
        fingerprint,
        boot: host.runtimeBootId,
        workspaceId: binding.workspaceId,
        nativeId: binding.nativeId,
        slotId: lease.slotId,
        hostId: binding.hostId,
        createdAt: binding.createdAt,
      });
    if (changes !== 1) throw refusal();
    database.exec("COMMIT");
  } catch {
    if (database.isTransaction) database.exec("ROLLBACK");
    throw refusal();
  } finally {
    database.close();
  }
}

/** A refusal before claim must be durable before reporting a definite zero-write result. */
export function recordAntigravityPreflightRefusal(
  host: Host,
  request: {
    requestId: string;
    sessionId: string;
    deviceId?: string;
    operation: string;
    workspaceId: string | null;
  },
  fingerprint: string,
  result: Record<string, unknown>,
) {
  const { requestId, sessionId, deviceId, operation, workspaceId } = request;
  const db = openManagedLedger(host.dataDir, true)!;
  try {
    beginManagedLedgerWrite(db);
    const prior = replayManagedCommandInTransaction(db, requestId, fingerprint);
    if (prior) return prior;
    prepareManagedCommandInTransaction(db, requestId, sessionId, fingerprint, deviceId ?? null, {
      operation,
      workspaceId,
      runtimeBootId: host.runtimeBootId,
      executionMode: "antigravity-acp-managed",
    });
    resolvePreparedManagedCommand(db, sessionId, { requestId, result });
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  notifyManagedCommandResolution(host.dataDir, requestId);
  return result;
}

/** Called before the old provider and orchestration service are dismantled. */
export function freezeAntigravityUpgrade(
  host: Host,
  runners: Iterable<AntigravityRunnerRecord>,
  verifyBinding: (record: AntigravityRunnerRecord) => void,
) {
  if (frozen.has(host)) return;
  frozen.add(host);
  for (const record of runners) {
    const { binding, runner } = record;
    const lease = runner.sharedLease;
    if (!lease || binding?.storageScope !== "shared-slot" || lease.slotId !== binding.slotId)
      continue;
    try {
      verifyBinding(record);
      const drained =
        withManagedLedgerReader(
          host.dataDir,
          (db) => {
            if (!sharedSlotLeaseMatches(db, lease)) return [];
            // A write refusal proves no work escaped this request. ACP's terminal
            // frame alone cannot certify the state of independent child work.
            return db
              .prepare(`
          SELECT request_id,device_id FROM managed_commands
          WHERE session_id=? AND phase='resolved'
            AND json_extract(evidence,'$.runtimeBootId')=?
            AND json_extract(evidence,'$.workspaceId')=?
            AND json_extract(evidence,'$.operation')='send'
            AND json_extract(evidence,'$.executionMode')='antigravity-acp-managed'
            AND json_extract(result,'$.requestId')=request_id
            AND json_extract(result,'$.sessionId')=session_id
            AND json_extract(result,'$.runtimeBootId')=?
            AND json_type(result,'$.accepted')='false'
            AND json_type(result,'$.completed')='false'
            AND json_extract(result,'$.controlOutcome')='not-dispatched'
        `)
              .all(binding.sessionId, host.runtimeBootId, binding.workspaceId, host.runtimeBootId);
          },
          "no-wait",
        ) ?? [];
      const slot = antigravityWorkSlot(record).agySlot;
      for (const { request_id, device_id } of drained) {
        const identity = originalAntigravityWorkIdentity(
          binding,
          {
            oldBoot: host.runtimeBootId,
            requestId: request_id,
            deviceId: device_id,
            turnId: null,
            leadId: null,
            laneId: null,
            leadCreatedAt: null,
          },
          slot,
        );
        if (identity)
          recordAntigravityUpgradeHandoff(host.dataDir, identity, {
            kind: "drained",
            admissionFrozen: true,
            originalWorkVerified: true,
            terminalConfirmed: true,
            descendantsVerified: true,
          });
      }
    } catch {
      // Missing evidence stays unknown. Observing it must not postpone quit.
      console.warn("Antigravity upgrade: could not record a verified handoff");
    }
  }
}

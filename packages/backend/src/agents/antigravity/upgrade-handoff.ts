import { withManagedLedgerReader } from "../../managed-ledger";
import { sharedSlotLeaseMatches } from "../../sessions/shared-slot-leases";
import type { AntigravityRunnerRecord } from "./session-target";
import { recordAntigravityUpgradeHandoff } from "./recovery-ledger";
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
        },
      }
    : {};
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

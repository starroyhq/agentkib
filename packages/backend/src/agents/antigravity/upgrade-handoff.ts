import { withManagedLedgerReader } from "../../managed-ledger";
import { hasWorkerTasksTable } from "../../orchestration-turn-sources";
import { sharedSlotLeaseMatches } from "../../sessions/shared-slot-leases";
import type { AntigravityRunnerRecord, AntigravityTarget } from "./session-target";
import { readAntigravityUpgradeHandoff, recordAntigravityUpgradeHandoff } from "./recovery-ledger";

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

/** Guard the original accepted task even when the old runtime published an unknown report. */
export function hasUnaccountedAntigravityWork(
  host: Host,
  target: Pick<AntigravityTarget, "binding">,
) {
  const { binding } = target;
  if (binding?.storageScope !== "shared-slot") return false;
  try {
    return (
      withManagedLedgerReader(
        host.dataDir,
        (db) => {
          if (!hasWorkerTasksTable(db)) return false;
          const work = db
            .prepare(`
        SELECT task.request_id AS requestId, task.turn_id AS turnId,
          task.lead_id AS leadId, task.lane_id AS laneId,
          json_extract(lead.record,'$.createdAt') AS leadCreatedAt,
          cmd.device_id AS deviceId,
          json_extract(cmd.evidence,'$.runtimeBootId') AS oldBoot,
          json_extract(cmd.evidence,'$.agySlot.slotId') AS slotId,
          json_extract(cmd.evidence,'$.agySlot.bindingHostId') AS bindingHostId,
          json_extract(cmd.evidence,'$.agySlot.bindingCreatedAt') AS bindingCreatedAt,
          json_extract(cmd.evidence,'$.agySlot.hostInstanceId') AS hostInstanceId,
          json_extract(cmd.evidence,'$.agySlot.leaseEpoch') AS leaseEpoch
        FROM orchestration_worker_tasks task
        JOIN orchestration_leads lead ON lead.session_id=task.lead_id
        JOIN json_each(lead.record,'$.lanes') lane
          ON json_extract(lane.value,'$.id')=task.lane_id
        LEFT JOIN managed_commands cmd ON cmd.request_id=task.request_id AND cmd.session_id=?
        WHERE json_extract(lane.value,'$.sessionId')=?
          AND json_extract(lane.value,'$.workspaceId')=?
          AND json_extract(cmd.evidence,'$.runtimeBootId') IS NOT ?
          AND (
            task.turn_id IS NOT NULL
            OR EXISTS (
              SELECT 1 FROM orchestration_report_keys report
              WHERE report.lead_id=task.lead_id AND report.lane_id=task.lane_id
                AND report.event_key='task-unknown:' || task.request_id
            )
            OR (
              json_extract(cmd.evidence,'$.workspaceId')=?
              AND json_extract(cmd.evidence,'$.executionMode')='antigravity-acp-managed'
              AND json_extract(cmd.evidence,'$.operation')='send'
              AND (cmd.phase='dispatched' OR
                   (cmd.phase='resolved' AND json_extract(cmd.result,'$.accepted')=1
                     AND json_extract(cmd.result,'$.queuedSubmission.id') IS NULL
                     AND coalesce(json_extract(cmd.result,'$.controlOutcome'),'accepted')='accepted'))
            )
          )
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_report_keys report
            WHERE report.lead_id=task.lead_id AND report.lane_id=task.lane_id
              AND report.event_key='task-terminal:' || task.request_id
          )
        LIMIT 65
      `)
            .all(
              binding.sessionId,
              binding.sessionId,
              binding.workspaceId,
              host.runtimeBootId,
              binding.workspaceId,
            );
          if (work.length > 64) return true;
          return work.some((row) => {
            const {
              oldBoot,
              slotId,
              bindingHostId,
              bindingCreatedAt,
              hostInstanceId,
              leaseEpoch,
              requestId,
              turnId,
              leadId,
              laneId,
              leadCreatedAt,
              deviceId,
            } = row;
            if (
              typeof slotId !== "string" ||
              slotId !== binding.slotId ||
              bindingHostId !== binding.hostId ||
              bindingCreatedAt !== binding.createdAt ||
              typeof hostInstanceId !== "string" ||
              typeof oldBoot !== "string" ||
              typeof leaseEpoch !== "number" ||
              typeof requestId !== "string" ||
              (typeof turnId !== "string" && turnId !== null) ||
              typeof leadId !== "string" ||
              typeof leadCreatedAt !== "string" ||
              typeof laneId !== "string" ||
              typeof deviceId !== "string"
            )
              return true;
            return !readAntigravityUpgradeHandoff(host.dataDir, {
              upgradeId: oldBoot,
              runtimeBootId: oldBoot,
              slotId,
              bindingHostId,
              bindingCreatedAt,
              hostInstanceId,
              leaseEpoch,
              requestId,
              turnId,
              leadId,
              laneId,
              leadCreatedAt,
              deviceId,
              sessionId: binding.sessionId,
              nativeId: binding.nativeId,
              workspaceId: binding.workspaceId,
            });
          });
        },
        "no-wait",
      ) === true
    );
  } catch {
    return true;
  }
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
          ORDER BY rowid DESC LIMIT 64
        `)
              .all(binding.sessionId, host.runtimeBootId, binding.workspaceId, host.runtimeBootId);
          },
          "no-wait",
        ) ?? [];
      for (const { request_id, device_id } of drained) {
        if (typeof request_id !== "string" || typeof device_id !== "string" || !device_id) continue;
        recordAntigravityUpgradeHandoff(
          host.dataDir,
          {
            upgradeId: host.runtimeBootId,
            runtimeBootId: host.runtimeBootId,
            slotId: lease.slotId,
            leaseEpoch: lease.leaseEpoch,
            hostInstanceId: lease.hostInstanceId,
            bindingHostId: binding.hostId,
            bindingCreatedAt: binding.createdAt,
            nativeId: binding.nativeId,
            sessionId: binding.sessionId,
            workspaceId: binding.workspaceId,
            requestId: request_id,
            deviceId: device_id,
            turnId: null,
          },
          {
            kind: "drained",
            admissionFrozen: true,
            originalWorkVerified: true,
            terminalConfirmed: true,
            descendantsVerified: true,
          },
        );
      }
    } catch {
      // Missing evidence stays unknown. Observing it must not postpone quit.
      console.warn("Antigravity upgrade: could not record a verified handoff");
    }
  }
}

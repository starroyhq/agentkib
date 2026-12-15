import {
  beginManagedLedgerWrite,
  claimManagedCommand,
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
import { isRecord } from "./antigravity-frame-value";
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

const commandKeySql = `request_id=$requestId AND session_id=$claimId
  AND device_id=$deviceId AND fingerprint=$fingerprint AND claim_version=1`;
const commandIdentitySql = `${commandKeySql} AND evidence=$evidence`;

// Withdrawal can append the released assignment between a send's write and its receipt.
// All original claim evidence stays fixed, and malformed release evidence stays unresolved.
const settlementIdentitySql = `${commandKeySql} AND (
  evidence=$evidence OR CASE WHEN json_valid(evidence) THEN
    json_extract(evidence,'$.operation')='send'
    AND json_type(evidence,'$.releasedWorkerAssignment')='object'
    AND json_type(evidence,'$.releasedWorkerAssignment.leadId')='text'
    AND json_type(evidence,'$.releasedWorkerAssignment.leadCreatedAt')='text'
    AND json_type(evidence,'$.releasedWorkerAssignment.laneId')='text'
    AND json_type(evidence,'$.releasedWorkerAssignment.turnId') IN ('text','null')
    AND json_remove(evidence,'$.releasedWorkerAssignment')=$evidence
  END)`;

export class AntigravityCommandClaim {
  #dispatched = false;

  constructor(
    private readonly host: Host,
    private readonly request: { requestId: string; deviceId?: string },
    private readonly claimId: string,
    private readonly fingerprint: string,
    private evidence: Record<string, unknown>,
  ) {}

  get #identity() {
    return {
      requestId: this.request.requestId,
      deviceId: this.request.deviceId ?? "",
      claimId: this.claimId,
      fingerprint: this.fingerprint,
      evidence: JSON.stringify(this.evidence),
    };
  }

  claim() {
    return claimManagedCommand(
      this.host.dataDir,
      this.request.requestId,
      this.claimId,
      this.fingerprint,
      this.request.deviceId ?? null,
      this.evidence,
    );
  }

  /** The create replay key stays synthetic; the first prompt names its physical binding. */
  dispatch(record?: AntigravityRunnerRecord) {
    if (this.#dispatched) return;
    const refusal = () => new AcpUndispatchedError("control-outcome-unconfirmed");
    const binding = record?.binding;
    const database = openManagedLedger(this.host.dataDir, false, 0);
    if (!database) throw refusal();
    try {
      beginManagedLedgerWrite(database);
      let evidence = this.evidence;
      let changes;
      if (record && binding?.storageScope === "shared-slot") {
        const lease = record.runner.sharedLease;
        const { agySlot } = antigravityWorkSlot(record);
        if (
          !agySlot ||
          !lease ||
          lease.slotId !== binding.slotId ||
          lease.bindingHostId !== binding.hostId ||
          !sharedSlotLeaseMatches(database, lease)
        )
          throw refusal();
        evidence = { ...evidence, agyCreateSessionId: binding.sessionId, agySlot };
        ({ changes } = database
          .prepare(`UPDATE managed_commands
            SET phase='dispatched', evidence=$nextEvidence
            WHERE ${commandIdentitySql} AND phase='prepared' AND result IS NULL
              AND EXISTS (SELECT 1 FROM managed_bindings
                WHERE session_id=$sessionId AND provider='antigravity' AND native_id=$nativeId
                  AND storage_scope='shared-slot' AND slot_id=$slotId AND host_id=$hostId
                  AND workspace_id=$workspaceId AND created_at=$createdAt AND retired_at IS NULL)`)
          .run({
            ...this.#identity,
            nextEvidence: JSON.stringify(evidence),
            sessionId: binding.sessionId,
            nativeId: binding.nativeId,
            slotId: binding.slotId,
            hostId: binding.hostId,
            workspaceId: binding.workspaceId,
            createdAt: binding.createdAt,
          }));
      } else {
        ({ changes } = database
          .prepare(`UPDATE managed_commands SET phase='dispatched'
            WHERE ${commandIdentitySql} AND phase='prepared' AND result IS NULL`)
          .run(this.#identity));
      }
      if (changes !== 1) throw refusal();
      database.exec("COMMIT");
      this.evidence = evidence;
      this.#dispatched = true;
    } catch {
      if (database.isTransaction) database.exec("ROLLBACK");
      throw refusal();
    } finally {
      database.close();
    }
  }

  settle(result: Record<string, unknown>) {
    const database = openManagedLedger(this.host.dataDir);
    if (!database) throw new Error("session-unavailable");
    try {
      beginManagedLedgerWrite(database);
      // Settle the original phase exactly once, or return the already decided receipt.
      const { changes } = database
        .prepare(`UPDATE managed_commands SET phase='resolved',result=$result
          WHERE ${settlementIdentitySql} AND phase=$phase AND result IS NULL`)
        .run({
          ...this.#identity,
          result: JSON.stringify(result),
          phase: this.#dispatched ? "dispatched" : "prepared",
        });
      if (changes === 1) {
        database.exec("COMMIT");
        if (result.controlOutcome !== "unknown")
          notifyManagedCommandResolution(this.host.dataDir, this.request.requestId);
        return result;
      }
      const prior = database
        .prepare(`SELECT result FROM managed_commands
          WHERE ${settlementIdentitySql} AND phase='resolved' AND json_valid(result)`)
        .get(this.#identity) as { result: string } | undefined;
      if (prior) {
        const durable: unknown = JSON.parse(prior.result);
        if (isRecord(durable)) return durable;
      }
      // The original receipt cannot be trusted after the identity or phase changes.
      return {
        accepted: false,
        completed: false,
        requestId: this.request.requestId,
        runtimeBootId: this.host.runtimeBootId,
        controlOutcome: "unknown",
        reason: "control-outcome-unconfirmed",
      };
    } finally {
      database.close();
    }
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

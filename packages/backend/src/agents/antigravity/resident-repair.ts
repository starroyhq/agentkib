import type { AntigravityDispatchStore } from "./dispatch-store";
import { traceAntigravityStoreCheck } from "./admission-trace";
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  beginManagedLedgerWrite,
  openManagedLedger,
  withManagedLedgerReader,
} from "../../managed-ledger";
import { readManagedBindingFrom } from "../../sessions/managed-bindings";
import {
  sharedSlotLeaseMatches,
  type SharedSlotLeaseHandle,
} from "../../sessions/shared-slot-leases";
import {
  AGY_REPAIR_TABLE,
  hasPendingAntigravityRepair,
  readWorkerRestartWindow,
  WORKER_RESTART_WINDOW_MS,
} from "../../sessions/worker-restart-budget";
import { AcpUndispatchedError } from "./antigravity-acp";
import type { AntigravityResumeRefusal } from "./antigravity-turn-failure";
import { sameManagedBinding, sameTarget, type AntigravityRunnerRecord } from "./session-target";

function unconfirmed() {
  return new AcpUndispatchedError("control-outcome-unconfirmed");
}

export function assertResidentRepairScope(
  allowed: boolean,
  cached: AntigravityRunnerRecord | undefined,
  target: Parameters<typeof sameTarget>[1],
) {
  if (!allowed || !cached || !sameTarget(cached, target))
    throw new AcpUndispatchedError("stale-or-disabled-control");
}

export function assertAntigravityRecoveredSource(
  record: AntigravityRunnerRecord | undefined,
  read: () => string | null,
) {
  if (record?.recovered && record.idleCliVersion.cliDatabaseIdentity !== read())
    throw new AcpUndispatchedError("session-open-elsewhere");
}

export function assertNoPendingAntigravityRepair(dataDir: string, sessionId: string) {
  try {
    if (!hasPendingAntigravityRepair(dataDir, sessionId)) return;
  } catch {
    // An unreadable ledger is not evidence that the previous repair settled.
  }
  throw unconfirmed();
}

function transaction<T>(dataDir: string, write: (db: DatabaseSync) => T) {
  try {
    const db = openManagedLedger(dataDir, false, 0);
    if (!db) throw unconfirmed();
    try {
      beginManagedLedgerWrite(db);
      const result = write(db);
      db.exec("COMMIT");
      return result;
    } finally {
      // Closing rolls back an uncommitted transaction.
      db.close();
    }
  } catch (error) {
    if (error instanceof AcpUndispatchedError) throw error;
    throw unconfirmed();
  }
}

export type ColdRecoveryAttempt = {
  begin(lease: SharedSlotLeaseHandle, verify: () => void, checkDeadline: () => void): void;
  settingsMismatch(): void;
  rejected(reason: AntigravityResumeRefusal): void;
  complete(): void;
};

const mismatchPrefix = "cold-settings:";
const refusalPrefix = "cold-refusal:";

function coldRecoveryId(prefix: string, evidence: unknown) {
  return prefix + createHash("sha256").update(JSON.stringify(evidence)).digest("hex");
}

function refusalId(reason: AntigravityResumeRefusal, evidence: unknown) {
  return coldRecoveryId(`${refusalPrefix}${reason}:`, evidence);
}

export function coldRecoveryBlocker(
  dataDir: string,
  id: string,
  settingsEvidence: unknown,
  connectionEvidence?: unknown,
) {
  return withManagedLedgerReader(
    dataDir,
    (db) => {
      if (
        !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='managed_antigravity_repairs_v1'").get()
      )
        return;
      const settled = db.prepare(
        "SELECT 1 FROM managed_antigravity_repairs_v1 WHERE id=? AND session_id=? AND state='settled'",
      );
      if (settingsEvidence && settled.get(coldRecoveryId(mismatchPrefix, settingsEvidence), id))
        return "settings-unverified" as const;
      if (!connectionEvidence) return;
      for (const reason of ["antigravity-login-required", "session-unavailable"] as const)
        if (settled.get(refusalId(reason, connectionEvidence), id)) return reason;
    },
    "no-wait",
  );
}

/** Uses the existing repair ledger. Unconfirmed writes remain fenced across lease and host changes. */
export function coldRecoveryAttempt(
  dataDir: string,
  binding: NonNullable<AntigravityRunnerRecord["binding"]>,
  settingsEvidence: unknown,
  connectionEvidence: unknown,
  verifyRefusalTarget: () => void,
): ColdRecoveryAttempt {
  const id = "cold-recovery:" + randomUUID();
  let lease: SharedSlotLeaseHandle | undefined;
  const matches =
    "id=? AND session_id=? AND native_id=? AND binding_host_id=? AND binding_created_at=? " +
    "AND slot_id=? AND lease_epoch=? AND host_instance_id=? AND state='attaching'";
  const identity = (expected: SharedSlotLeaseHandle) =>
    [
      id,
      binding.sessionId,
      binding.nativeId,
      binding.hostId,
      binding.createdAt,
      expected.slotId,
      expected.leaseEpoch,
      expected.hostInstanceId,
    ] as const;
  const verify = (db: DatabaseSync, expected: SharedSlotLeaseHandle) => {
    const row = readManagedBindingFrom(db, binding);
    if (
      row.status !== "active" ||
      !sameManagedBinding(row.binding, binding) ||
      !sharedSlotLeaseMatches(db, expected)
    )
      throw unconfirmed();
  };
  const settle = (settledId?: string, confirm?: () => void) => {
    if (!lease) throw unconfirmed();
    const expected = lease;
    transaction(dataDir, (db) => {
      verify(db, expected);
      confirm?.();
      if (settledId)
        db.prepare(
          "DELETE FROM managed_antigravity_repairs_v1 WHERE session_id=? AND binding_created_at=? AND state='settled' AND (id LIKE 'cold-settings:%' OR id LIKE 'cold-refusal:%')",
        ).run(binding.sessionId, binding.createdAt);
      const changed = settledId
        ? db
            .prepare(
              `UPDATE managed_antigravity_repairs_v1 SET state='settled',id=? WHERE ${matches}`,
            )
            .run(settledId, ...identity(expected)).changes
        : db
            .prepare(`DELETE FROM managed_antigravity_repairs_v1 WHERE ${matches}`)
            .run(...identity(expected)).changes;
      if (changed !== 1) throw unconfirmed();
    });
  };
  return {
    begin(expected, recheck, checkDeadline) {
      if (lease) throw unconfirmed();
      transaction(dataDir, (db) => {
        verify(db, expected);
        db.exec(AGY_REPAIR_TABLE);
        const window = readWorkerRestartWindow(db, binding.sessionId, Date.now());
        if (window.pending || window.repairPending) throw unconfirmed();
        recheck();
        checkDeadline();
        db.prepare(
          "INSERT INTO managed_antigravity_repairs_v1 VALUES(?,?,?,?,?,?,?,?,?,'attaching')",
        ).run(...identity(expected), Date.now());
        checkDeadline();
      });
      try {
        checkDeadline();
      } catch (error) {
        // The original reservation is still ours and no frame has been handed to the stream.
        transaction(dataDir, (db) => {
          db.prepare(`DELETE FROM managed_antigravity_repairs_v1 WHERE ${matches}`).run(
            ...identity(expected),
          );
        });
        throw error;
      }
      lease = expected;
    },
    complete: () => settle(),
    settingsMismatch: () => settle(coldRecoveryId(mismatchPrefix, settingsEvidence)),
    rejected: (reason) => settle(refusalId(reason, connectionEvidence), verifyRefusalTarget),
  };
}

export type RepairCheck = (phase: "attach" | "settings") => void;

export async function replaceAntigravityResident<T>(
  dataDir: string,
  record: AntigravityRunnerRecord | undefined,
  verifyClose: (record: AntigravityRunnerRecord) => void,
  connect: (verifyRepair?: RepairCheck) => Promise<T>,
) {
  const binding = record?.binding;
  if (!record || binding?.storageScope !== "shared-slot") {
    record?.runner.close();
    return connect();
  }
  const { runner } = record;
  const lease = runner.sharedLease;
  if (!lease || lease.slotId !== binding.slotId || lease.bindingHostId !== binding.hostId)
    throw unconfirmed();
  if (!runner.connected) {
    // A dead reference needs no maintenance frame. Cold attachment still checks the ledger.
    await runner.closeShared();
    return connect();
  }
  const id = randomUUID();
  const match = (db: DatabaseSync) => {
    const current = readManagedBindingFrom(db, binding);
    if (
      current.status !== "active" ||
      !sameManagedBinding(current.binding, binding) ||
      !sharedSlotLeaseMatches(db, lease)
    )
      throw unconfirmed();
  };
  const original = [
    id,
    binding.sessionId,
    binding.nativeId,
    binding.hostId,
    binding.createdAt,
    lease.slotId,
    lease.leaseEpoch,
    lease.hostInstanceId,
  ] as const;
  const byRepair =
    "id=? AND session_id=? AND native_id=? AND binding_host_id=? AND binding_created_at=? " +
    "AND slot_id=? AND lease_epoch=? AND host_instance_id=?";
  let reserved = false;
  let attaching = false;
  const settle = () => {
    if (!reserved) return;
    transaction(dataDir, (db) => {
      match(db);
      const result = db
        .prepare(
          `UPDATE managed_antigravity_repairs_v1 SET state='settled' WHERE ${byRepair} AND state=?`,
        )
        .run(...original, attaching ? "attaching" : "closing");
      if (result.changes !== 1) throw unconfirmed();
    });
  };
  await runner.closeShared(
    (checkDeadline) => {
      runner.assertRepairCapacity();
      verifyClose(record);
      checkDeadline();
      transaction(dataDir, (db) => {
        match(db);
        db.exec(AGY_REPAIR_TABLE);
        const now = Date.now();
        const window = readWorkerRestartWindow(db, binding.sessionId, now);
        if (window.pending || window.repairPending) throw unconfirmed();
        if (window.retryAt !== null) throw new AcpUndispatchedError("worker-restart-rate-limit");
        db.prepare(
          "DELETE FROM managed_antigravity_repairs_v1 WHERE attempted_at<=? AND state='settled' AND id NOT LIKE 'cold-settings:%' AND id NOT LIKE 'cold-refusal:%'",
        ).run(now - WORKER_RESTART_WINDOW_MS);
        db.prepare(
          "INSERT INTO managed_antigravity_repairs_v1 VALUES(?,?,?,?,?,?,?,?,?,'closing')",
        ).run(...original, now);
        checkDeadline();
      });
      try {
        checkDeadline();
      } catch (error) {
        // The ACP writer has not called write(). Only this reservation can be released.
        transaction(dataDir, (db) => {
          db.prepare(
            `DELETE FROM managed_antigravity_repairs_v1 WHERE ${byRepair} AND state='closing'`,
          ).run(...original);
        });
        throw error;
      }
      reserved = true;
    },
    () => {
      // The ACP client invokes this only for the original timed-out close ID.
      // A failed settlement keeps the repair fenced without poisoning its neighbors.
      try {
        settle();
      } catch {
        console.warn("Antigravity late close: repair settlement unconfirmed");
      }
    },
  );
  if (!reserved) return connect();
  const verifyRepair: RepairCheck = (phase) => {
    transaction(dataDir, (db) => {
      match(db);
      if (phase === "attach" && !attaching) {
        const changed = db
          .prepare(
            `UPDATE managed_antigravity_repairs_v1 SET state='attaching' WHERE ${byRepair} AND state='closing'`,
          )
          .run(...original);
        if (changed.changes !== 1) throw unconfirmed();
      } else if (
        !db
          .prepare(
            `SELECT 1 FROM managed_antigravity_repairs_v1 WHERE ${byRepair} AND state='attaching'`,
          )
          .get(...original)
      )
        throw unconfirmed();
    });
    attaching = true;
  };
  let attached: T;
  try {
    attached = await connect(verifyRepair);
  } catch (error) {
    // An acknowledged close counts even if reconnect was fenced before writing.
    if (!attaching) settle();
    throw error;
  }
  settle();
  return attached;
}

export function residentAntigravitySendVersion(
  resident: AntigravityRunnerRecord,
  dispatchStore: AntigravityDispatchStore,
) {
  const baseline = resident.idleCliVersion;
  if (!resident.runner.snapshot().sendEnabled) return baseline;
  try {
    const version = dispatchStore.version(
      resident.nativeId,
      false,
      resident.binding,
      "dispatch-check",
    );
    if (
      version.cliDatabaseIdentity === baseline.cliDatabaseIdentity &&
      version.cli === baseline.cli
    )
      return version;
    traceAntigravityStoreCheck(baseline, version, "dispatch-check");
  } catch {
    // Without the resident's file evidence, resolve the target through the native list again.
  }
}

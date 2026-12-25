import type { AntigravityDispatchStore } from "./dispatch-store";
import { traceAntigravityStoreCheck } from "./admission-trace";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  beginManagedLedgerWrite,
  openManagedLedger,
  withManagedLedgerReader,
} from "../../managed-ledger";
import { readManagedBindingFrom } from "../../sessions/managed-bindings";
import { sharedSlotLeaseMatches } from "../../sessions/shared-slot-leases";
import {
  AGY_REPAIR_TABLE,
  hasPendingAntigravityRepair,
  readWorkerRestartWindow,
  WORKER_RESTART_WINDOW_MS,
} from "../../sessions/worker-restart-budget";
import { AcpUndispatchedError } from "./antigravity-acp";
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

export type RepairCheck = (phase: "attach" | "settings") => void;
export type ResidentRepair = {
  verify: RepairCheck;
  publish<T>(verify: () => T, connected: () => boolean): T;
  refuse(recheck: () => void, verifySource: () => unknown): boolean;
  retry(recheck: () => void, verifySource: () => unknown): boolean;
  canRetry(): boolean;
  assertSettled(): void;
};

export async function replaceAntigravityResident<T>(
  dataDir: string,
  record: AntigravityRunnerRecord | undefined,
  verifyClose: (record: AntigravityRunnerRecord) => void,
  connect: (repair?: ResidentRepair) => Promise<T>,
  nextDatabase?: string | null,
) {
  const binding = record?.binding;
  if (!record || binding?.storageScope !== "shared-slot") {
    record?.runner.close();
    if (
      record?.idleCliVersion.cliDatabaseIdentity === nextDatabase &&
      (await record?.lease?.waitForExit()) === false
    )
      throw new AcpUndispatchedError("session-open-elsewhere");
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
  let settled = false;
  let retryAvailable = false;
  let settlementWriteStarted = false;
  const settle = (recheck?: () => void, verifySource?: () => unknown) => {
    if (!reserved) return;
    // The caller may consult other ledger-backed host state.
    settlementWriteStarted = false;
    try {
      recheck?.();
      settlementWriteStarted = true;
      transaction(dataDir, (db) => {
        match(db);
        verifySource?.();
        const result = db
          .prepare(
            `UPDATE managed_antigravity_repairs_v1 SET state='settled' WHERE ${byRepair} AND state=?`,
          )
          .run(...original, attaching ? "attaching" : "closing");
        if (result.changes !== 1) throw unconfirmed();
      });
    } catch (error) {
      throw error;
    }
    settled = true;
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
          "DELETE FROM managed_antigravity_repairs_v1 WHERE attempted_at<=? AND state='settled'",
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
        settle(() => verifyClose(record));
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
  try {
    return await connect({
      assertSettled: () => {
        if (
          !settled ||
          !withManagedLedgerReader(
            dataDir,
            (db) => {
              match(db);
              return !!db
                .prepare(
                  `SELECT 1 FROM managed_antigravity_repairs_v1 WHERE ${byRepair} AND state='settled'`,
                )
                .get(...original);
            },
            "no-wait",
          )
        )
          throw unconfirmed();
      },
      verify: verifyRepair,
      publish: (verify, connected) => {
        if (!connected()) throw unconfirmed();
        try {
          settle(verify);
        } catch (error) {
          if (settlementWriteStarted) retryAvailable = true;
          throw error;
        }
        if (!connected()) throw unconfirmed();
        const checked = withManagedLedgerReader(
          dataDir,
          (db) => {
            match(db);
            return { value: verify() };
          },
          "no-wait",
        );
        if (!checked) throw unconfirmed();
        return checked.value;
      },
      refuse: (recheck, verifySource) => {
        try {
          if (!attaching || settled) return false;
          settle(recheck, verifySource);
          return true;
        } catch {
          return false;
        }
      },
      retry: (recheck, verifySource) => {
        try {
          if (settled) return true;
          if (!attaching || !retryAvailable) return false;
          retryAvailable = false;
          settle(recheck, verifySource);
          return settled;
        } catch {
          return false;
        }
      },
      canRetry: () => retryAvailable,
    });
  } catch (error) {
    // An acknowledged close counts even if reconnect was fenced before writing.
    if (!attaching) settle();
    throw error;
  }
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

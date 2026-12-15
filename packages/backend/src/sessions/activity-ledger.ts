import type { DatabaseSync } from "node:sqlite";
import { openManagedLedger, withManagedLedgerReader } from "../managed-ledger";
import {
  loadManagedActivity,
  reportActivityFailure,
  saveManagedActivity,
  type ManagedActivityFact,
  type ManagedActivityOwner,
} from "./activity-storage";

export type { ManagedActivityFact, ManagedActivityOwner } from "./activity-storage";

export function recordManagedActivity(
  dataDir: string,
  salt: string,
  owner: ManagedActivityOwner,
  fact: ManagedActivityFact,
  current: (database: DatabaseSync) => boolean,
): boolean {
  let database: DatabaseSync | null = null;
  try {
    // Activity is ancillary. It must never wait behind the control ledger's writer.
    database = openManagedLedger(dataDir, false, 0);
    if (!database) return false;
    database.exec("BEGIN IMMEDIATE");
    const changed = current(database) && saveManagedActivity(database, dataDir, salt, owner, fact);
    database.exec("COMMIT");
    return changed;
  } catch {
    if (database?.isTransaction) database.exec("ROLLBACK");
    reportActivityFailure("write");
    return false;
  } finally {
    database?.close();
  }
}

export function readManagedActivity(
  dataDir: string,
  salt: string,
  owners: readonly ManagedActivityOwner[],
): (number | undefined)[] {
  try {
    const values = withManagedLedgerReader(
      dataDir,
      (database) => loadManagedActivity(database, dataDir, salt, owners),
      "no-wait",
    );
    if (values) return values;
  } catch {
    reportActivityFailure("read");
  }
  return owners.map(() => undefined);
}

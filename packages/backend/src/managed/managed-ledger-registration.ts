import type { DatabaseSync } from "node:sqlite";
import {
  otherManagedNativeOwner,
  openManagedLedger,
  beginManagedLedgerWrite,
} from "../managed-ledger";
import { managedDeleteProtectionChange } from "../sessions/managed-delete-protection-change";
import { queueReadFactsChanged } from "../sessions/queue-read-world";
import { commitReadDeliveryFacts } from "../sessions/read-delivery-write";
import { codexAttributionChanged } from "../scope-versions";

/** Insert an adopted record only while its native writer proof remains held. */
export function registerUnownedManagedRecord(
  dataDir: string,
  record: Record<string, unknown> & { id: string; native_id: string },
  verifyWriter: () => void,
): void {
  const database = openManagedLedger(dataDir, true, 0);
  if (!database) throw new Error("session-unavailable");
  try {
    beginManagedLedgerWrite(database);
    verifyWriter();
    if (otherManagedNativeOwner(database, record.id, record.native_id))
      throw new Error("session-not-adoptable");
    const result = database
      .prepare("INSERT INTO managed_sessions(id, record) VALUES (?, ?) ON CONFLICT(id) DO NOTHING")
      .run(record.id, JSON.stringify(record));
    if (!result.changes) throw new Error("session-busy");
    const changed = managedDeleteProtectionChange(dataDir, record.id, undefined, record);
    commitReadDeliveryFacts(database, dataDir, () => {
      changed?.();
      queueReadFactsChanged(dataDir, "ledger", [record.id]);
    });
    codexAttributionChanged(dataDir, { sessions: [record.id], nativeIds: [record.native_id] });
  } catch (error) {
    if (database.isTransaction) database.exec("ROLLBACK");
    throw error;
  } finally {
    database.close();
  }
}

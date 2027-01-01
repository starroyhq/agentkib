import type { DatabaseSync } from "node:sqlite";

export const MANAGED_LEDGER_SCHEMA_VERSION = 1;

type LedgerWrite = (database: DatabaseSync) => void;
type Normalize = (database: DatabaseSync) => void;

export function readManagedLedgerSchemaVersion(database: DatabaseSync): number | undefined {
  return (database.prepare("PRAGMA user_version").get() as { user_version?: number }).user_version;
}

export function assertManagedLedgerVersionSupported(database: DatabaseSync): number | undefined {
  const version = readManagedLedgerSchemaVersion(database);
  if (version !== undefined && version > MANAGED_LEDGER_SCHEMA_VERSION)
    throw new Error("unsupported-managed-ledger-version");
  return version;
}

export function markManagedLedgerSchemaVersion(database: DatabaseSync): void {
  database.exec(`PRAGMA user_version = ${MANAGED_LEDGER_SCHEMA_VERSION}`);
}

export function reconcileManagedLedgerSchema(
  database: DatabaseSync,
  beginWrite: LedgerWrite,
  normalize: Normalize,
): void {
  // A versioned ledger has already migrated provenance. Leave any missing
  // source observable to the consumers that rely on it.
  if (assertManagedLedgerVersionSupported(database) === MANAGED_LEDGER_SCHEMA_VERSION) return;
  beginWrite(database);
  if (assertManagedLedgerVersionSupported(database) !== MANAGED_LEDGER_SCHEMA_VERSION) {
    database.exec(
      "CREATE TABLE IF NOT EXISTS managed_session_origins(session_id TEXT PRIMARY KEY, create_request_id TEXT NOT NULL UNIQUE, native_id TEXT NOT NULL, device_id TEXT NOT NULL, workspace_id TEXT NOT NULL, runtime_boot_id TEXT NOT NULL, cli_database_identity TEXT NOT NULL, request_fingerprint TEXT NOT NULL, claim_id TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, origin_state TEXT NOT NULL CHECK(origin_state='accepted-completed'));",
    );
    normalize(database);
    markManagedLedgerSchemaVersion(database);
  }
  database.exec("COMMIT");
}

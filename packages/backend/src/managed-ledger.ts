import {
  authorizeQueueEvidenceWrite,
  dispatchManagedCommandInTransaction,
  resolvePreparedManagedCommand,
  type PreparedSettingsReceipt,
} from "./sessions/queue-evidence-commit";
export { dispatchManagedCommandInTransaction, resolvePreparedManagedCommand };
import { updateCommandEvidencePreservingQueue } from "./sessions/queue-private-evidence";
import { replayQueueEffectReceipt } from "./sessions/queue-evidence-row";
import { observeControlClaimPreparation } from "./sessions/control-claim-observation";
import { assertPersistedScheduledControlOwnership } from "./sessions/scheduled-control-ownership";
import {
  managedAttributionChanged,
  managedDeleteProtectionChange,
} from "./sessions/managed-delete-protection-change";
import { DatabaseSync } from "node:sqlite";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
} from "node:fs";
import path from "node:path";
import { restrictRemotePath } from "./remote-tls";
import { codexAttributionChanged } from "./scope-versions";
import { queueReadFactsChanged } from "./sessions/queue-read-world";
import { notifyManagedCommandResolution } from "./sessions/managed-command-resolutions";
import { commitReadDeliveryFacts, writeReadDeliveryFacts } from "./sessions/read-delivery-write";
import { registerWriteGuards } from "./sessions/queued-upload-write";
import { beginManagedLedgerWrite, guardLedgerWrites } from "./managed/transition-write-sink";
import { observeCommittedManagedClaim } from "./managed/d4-claim-observer";
import { prepareManagedCommandInTransaction } from "./managed/prepare-managed-command";
import {
  submittedPreservationState,
  submittedSettlementState,
} from "./managed/submitted-intent-state";
export { prepareManagedCommandInTransaction } from "./managed/prepare-managed-command";
export { beginManagedLedgerWrite };
import { managedLedgerPath } from "./sessions/read-delivery-database";
import { sqliteLockFailure } from "./sqlite-lock-timing";
import { projectCodexControlAck } from "./agents/codex/control-reasons";
import { capturePersonStop } from "./sessions/person-stop";
import {
  retireCodexActivity,
  writeCodexSnapshotActivity,
  type ManagedSnapshotActivity,
} from "./sessions/activity-identities";
import {
  hasManagedActivity,
  reportActivityFailure,
  type ManagedActivityFact,
} from "./sessions/activity-storage";
import {
  addManagedReceiptRetention,
  ageManagedReceipts,
} from "./sessions/managed-receipt-retention";

export {
  notifyManagedCommandResolution,
  observeManagedCommandResolutions,
} from "./sessions/managed-command-resolutions";
import {
  observeManagedCommandCompletion as observeManagedCommandCompletionImpl,
  type ManagedCompletionCapabilities,
} from "./sessions/managed-command-completion";
export function observeManagedCommandCompletion(
  dataDir: string,
  sessionId: string,
  capabilities: ManagedCompletionCapabilities,
  expectedEvidence: Record<string, string>,
  result: Record<string, unknown>,
): void {
  const database = openManagedLedger(dataDir);
  if (!database) return;
  try {
    observeManagedCommandCompletionImpl(
      database,
      dataDir,
      sessionId,
      capabilities,
      expectedEvidence,
      result,
      beginManagedLedgerWrite,
    );
  } finally {
    database.close();
  }
}
function installSubmittedIntentSnapshotGuard(database: DatabaseSync): void {
  database.exec(`
    CREATE TRIGGER IF NOT EXISTS managed_commands_submitted_intent_snapshot_immutable
    BEFORE UPDATE OF submitted_intent_snapshot ON managed_commands
    WHEN OLD.submitted_intent_snapshot IS NOT NEW.submitted_intent_snapshot
    BEGIN
      SELECT RAISE(ABORT, 'submitted-intent-snapshot-immutable');
    END;
    CREATE TRIGGER IF NOT EXISTS managed_commands_submitted_intent_snapshot_delete
    BEFORE DELETE ON managed_commands
    WHEN OLD.submitted_intent_snapshot IS NOT NULL
      AND OLD.evidence LIKE '%"executionMode":"antigravity-acp-managed"%'
    BEGIN
      SELECT RAISE(ABORT, 'submitted-intent-snapshot-delete-forbidden');
    END
  `);
}

/** Open and migrate the private durable Codex ledger using the native schema. */
export function openManagedLedger(
  dataDir: string,
  create = false,
  busyTimeout = 3000,
): DatabaseSync | null {
  const file = managedLedgerPath(dataDir);
  const directory = path.dirname(file);
  if (!existsSync(file) && !create) return null;
  if (create) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!existsSync(file)) {
      let fd: number | undefined;
      try {
        fd = openSync(
          file,
          constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW,
          0o600,
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    }
  }
  const directoryStat = lstatSync(directory);
  const fileStat = lstatSync(file);
  if (
    directoryStat.isSymbolicLink() ||
    !directoryStat.isDirectory() ||
    fileStat.isSymbolicLink() ||
    !fileStat.isFile()
  )
    throw new Error("invalid-managed-ledger");
  if (process.platform === "win32" || (directoryStat.mode & 0o7777) !== 0o700)
    restrictRemotePath(directory, true);
  if (process.platform === "win32" || (fileStat.mode & 0o7777) !== 0o600) restrictRemotePath(file);

  const database = new DatabaseSync(file);
  try {
    database.exec(`PRAGMA busy_timeout = ${busyTimeout}`);
    guardLedgerWrites(database); // The guard can touch a recovering WAL before BEGIN.
    const journal = database.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
    if (journal.journal_mode !== "wal") database.exec("PRAGMA journal_mode = WAL");
    const columns = commandColumns(database);
    const tables = database
      .prepare(
        "SELECT count(*) AS count FROM sqlite_master WHERE type='table' AND name IN ('managed_sessions','managed_commands','managed_events')",
      )
      .get() as { count: number };
    // Existing ledgers need no DDL or writer lock just to open a connection.
    if (
      tables.count === 3 &&
      [
        "evidence",
        "device_id",
        "claim_version",
        "prune_after",
        "submitted_intent_snapshot",
        "ledger_row_state",
        "preservation_state",
        "settlement_state",
      ].every((name) => columns.has(name))
    ) {
      const origins = database
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='managed_session_origins'",
        )
        .get();
      if (!origins) {
        beginManagedLedgerWrite(database);
        database.exec(
          "CREATE TABLE managed_session_origins(session_id TEXT PRIMARY KEY, create_request_id TEXT NOT NULL UNIQUE, native_id TEXT NOT NULL, device_id TEXT NOT NULL, workspace_id TEXT NOT NULL, runtime_boot_id TEXT NOT NULL, cli_database_identity TEXT NOT NULL, request_fingerprint TEXT NOT NULL, claim_id TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, origin_state TEXT NOT NULL CHECK(origin_state='accepted-completed'));",
        );
        database.exec("COMMIT");
      }
      installSubmittedIntentSnapshotGuard(database);
      registerWriteGuards(database);
      return database;
    }
    beginManagedLedgerWrite(database);
    database.exec(
      "CREATE TABLE IF NOT EXISTS managed_sessions(id TEXT PRIMARY KEY, record TEXT NOT NULL);" +
        "CREATE TABLE IF NOT EXISTS managed_session_origins(session_id TEXT PRIMARY KEY, create_request_id TEXT NOT NULL UNIQUE, native_id TEXT NOT NULL, device_id TEXT NOT NULL, workspace_id TEXT NOT NULL, runtime_boot_id TEXT NOT NULL, cli_database_identity TEXT NOT NULL, request_fingerprint TEXT NOT NULL, claim_id TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, origin_state TEXT NOT NULL CHECK(origin_state='accepted-completed'));" +
        "CREATE TABLE IF NOT EXISTS managed_commands(request_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, fingerprint TEXT NOT NULL, phase TEXT NOT NULL, result TEXT);" +
        "CREATE TABLE IF NOT EXISTS managed_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, event_id TEXT NOT NULL, event TEXT NOT NULL, UNIQUE(session_id,event_id));",
    );
    // Recheck after taking the lock: another runtime may have migrated it first.
    const migratedColumns = commandColumns(database);
    if (!migratedColumns.has("evidence"))
      database.exec("ALTER TABLE managed_commands ADD COLUMN evidence TEXT");
    if (!migratedColumns.has("device_id"))
      database.exec("ALTER TABLE managed_commands ADD COLUMN device_id TEXT NOT NULL DEFAULT ''");
    if (!migratedColumns.has("claim_version"))
      database.exec(
        "ALTER TABLE managed_commands ADD COLUMN claim_version INTEGER NOT NULL DEFAULT 0",
      );
    if (!migratedColumns.has("prune_after")) addManagedReceiptRetention(database);
    if (!migratedColumns.has("submitted_intent_snapshot"))
      database.exec("ALTER TABLE managed_commands ADD COLUMN submitted_intent_snapshot TEXT");
    if (!migratedColumns.has("ledger_row_state"))
      database.exec(
        "ALTER TABLE managed_commands ADD COLUMN ledger_row_state TEXT NOT NULL DEFAULT 'prepared'",
      );
    if (!migratedColumns.has("preservation_state"))
      database.exec(
        "ALTER TABLE managed_commands ADD COLUMN preservation_state TEXT NOT NULL DEFAULT 'not-applicable'",
      );
    if (!migratedColumns.has("settlement_state"))
      database.exec(
        "ALTER TABLE managed_commands ADD COLUMN settlement_state TEXT NOT NULL DEFAULT 'pending'",
      );
    database.exec(`
      UPDATE managed_commands
      SET ledger_row_state=CASE WHEN phase='resolved' THEN 'resolved' ELSE 'prepared' END,
          preservation_state=CASE WHEN phase='resolved' THEN 'unknown-unproven' ELSE 'not-applicable' END,
          settlement_state=CASE WHEN phase='resolved' THEN 'withheld' ELSE 'pending' END
      WHERE submitted_intent_snapshot IS NULL
        AND (ledger_row_state='prepared' OR preservation_state='not-applicable' OR settlement_state='pending')
    `);
    database.exec("COMMIT");
    installSubmittedIntentSnapshotGuard(database);
    registerWriteGuards(database);
    return database;
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // A failed commit may already have ended the transaction.
    }
    database.close();
    throw error;
  }
}

export function pruneManagedCommandReceipts(dataDir: string, now = Date.now()): number {
  const database = openManagedLedger(dataDir, false, 0);
  if (!database) return 0;
  try {
    return ageManagedReceipts(database, now);
  } finally {
    database.close();
  }
}

export function startManagedCommandRetention(dataDir: string): () => void {
  let warned = false;
  const timer = setInterval(() => {
    try {
      pruneManagedCommandReceipts(dataDir);
      warned = false;
    } catch (error) {
      // Maintenance yields to a foreground writer; the next tick revisits the batch.
      if (sqliteLockFailure(error) || warned) return;
      warned = true;
      console.warn("AgentKib could not compact managed command receipts");
    }
  }, 60_000);
  timer.unref();
  return () => clearInterval(timer);
}

function commandColumns(database: DatabaseSync): Set<string> {
  return new Set(
    (database.prepare("PRAGMA table_info(managed_commands)").all() as Array<{ name: string }>).map(
      (column) => column.name,
    ),
  );
}

function hasLedgerTable(database: DatabaseSync, name: string): boolean {
  return (
    database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !==
    undefined
  );
}

type ManagedLedgerReader = {
  references: number;
  database?: DatabaseSync;
  identity?: string;
  lastUsed: number;
};
const managedLedgerReaders = new Map<string, ManagedLedgerReader>();
const retainedReaderConnections = new Set<DatabaseSync>();
const MAX_READER_CONNECTIONS = 4;
let readerUseSequence = 0;
/** A runtime owns its reader lifetime; standalone calls still close their files immediately. */
export function retainManagedLedgerReaders(dataDir: string): () => void {
  const key = path.resolve(dataDir);
  const reader = managedLedgerReaders.get(key) ?? { references: 0, lastUsed: 0 };
  reader.references += 1;
  managedLedgerReaders.set(key, reader);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    reader.references -= 1;
    if (reader.references !== 0) return;
    closeRetainedReader(reader);
    managedLedgerReaders.delete(key);
  };
}

function closeRetainedReader(reader: ManagedLedgerReader): void {
  if (!reader.database) return;
  retainedReaderConnections.delete(reader.database);
  reader.database.close();
  reader.database = undefined;
  reader.identity = undefined;
}

function releaseManagedLedgerReader(database: DatabaseSync): void {
  if (!retainedReaderConnections.has(database)) database.close();
}

/** Reads must not take a writer lock, migrate the schema or change permissions. */
function openManagedLedgerForRead(
  dataDir: string,
  mode: "retained" | "no-wait" = "retained",
): DatabaseSync | null {
  const file = managedLedgerPath(dataDir);
  const directory = path.dirname(file);
  const reader = mode === "no-wait" ? undefined : managedLedgerReaders.get(path.resolve(dataDir));
  let identity: string;
  try {
    const directoryStat = lstatSync(directory, { bigint: true });
    const fileStat = lstatSync(file, { bigint: true });
    if (!directoryStat.isDirectory() || !fileStat.isFile())
      throw new Error("invalid-managed-ledger");
    // Recheck access without closing a separate descriptor on POSIX, which would
    // release SQLite's process-wide locks. Windows access() does not check ACLs.
    if (process.platform === "win32") {
      const access = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      closeSync(access);
    } else {
      accessSync(file, constants.R_OK);
    }
    // WAL appends keep the connection. Recreated sidecars can strand a reader
    // on old descriptors even if the main database still has the same identity.
    const sidecars = reader
      ? ["-wal", "-shm"].map((suffix) =>
          lstatSync(file + suffix, { bigint: true, throwIfNoEntry: false }),
        )
      : [];
    identity = [directoryStat, fileStat, ...sidecars]
      .map((stat) =>
        stat ? [stat.dev, stat.ino, stat.birthtimeNs, stat.mode, stat.uid, stat.gid].join(":") : "",
      )
      .join("/");
  } catch (error) {
    if (reader) closeRetainedReader(reader);
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (reader) {
    reader.lastUsed = ++readerUseSequence;
    if (reader.identity !== identity) closeRetainedReader(reader);
    if (reader.database) return reader.database;
  }
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    database.exec(
      `PRAGMA busy_timeout = ${mode === "no-wait" ? 0 : 3000}; PRAGMA cache_size = -256; PRAGMA mmap_size = 0`,
    );
    if (reader) {
      if (retainedReaderConnections.size >= MAX_READER_CONNECTIONS) {
        const oldest = [...managedLedgerReaders.values()]
          .filter((entry) => entry.database)
          .sort((left, right) => left.lastUsed - right.lastUsed)[0];
        if (oldest) closeRetainedReader(oldest);
      }
      reader.database = database;
      reader.identity = identity;
      retainedReaderConnections.add(database);
    }
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

export function withManagedLedgerReader<T>(
  dataDir: string,
  read: (database: DatabaseSync) => T,
  mode?: "no-wait",
): T | null {
  const database = openManagedLedgerForRead(dataDir, mode);
  if (!database) return null;
  try {
    return read(database);
  } finally {
    releaseManagedLedgerReader(database);
  }
}

export function readManagedRecord(
  dataDir: string,
  sessionId: string,
  scope?: "catalog" | "no-wait",
): Record<string, unknown> | null {
  const database = openManagedLedgerForRead(dataDir, scope === "no-wait" ? scope : undefined);
  if (!database) return null;
  try {
    const row = (
      scope === "catalog"
        ? database
            .prepare(`SELECT record FROM managed_sessions WHERE id=? AND rowid >= COALESCE(
            (SELECT rowid FROM managed_sessions ORDER BY rowid DESC LIMIT 1 OFFSET ?), rowid
          )`)
            .get(sessionId, MANAGED_CATALOG_RECORD_LIMIT - 1)
        : database.prepare("SELECT record FROM managed_sessions WHERE id=?").get(sessionId)
    ) as { record: string } | undefined;
    if (!row) return null;
    const record: unknown = JSON.parse(row.record);
    if (!isObject(record) || record.id !== sessionId) throw new Error("invalid-managed-record");
    return record;
  } finally {
    releaseManagedLedgerReader(database);
  }
}

/** Check exact native ownership before choosing a managed row over its indexed representation. */
export function hasOtherManagedNativeOwner(
  dataDir: string,
  sessionId: string,
  nativeId: string,
): boolean {
  const database = openManagedLedgerForRead(dataDir);
  if (!database) return false;
  try {
    return (
      database
        .prepare(
          `SELECT 1 FROM managed_sessions
           WHERE id <> ? AND lower(json_extract(record, '$.native_id')) = lower(?)
             AND (json_extract(record, '$.released') IS NOT 1
               OR json_extract(record, '$.adopted') IS NOT 1)
           LIMIT 1`,
        )
        .get(sessionId, nativeId) !== undefined
    );
  } finally {
    releaseManagedLedgerReader(database);
  }
}

export function listManagedRecords(dataDir: string): Array<Record<string, unknown>> {
  const database = openManagedLedgerForRead(dataDir);
  if (!database) return [];
  try {
    const rows = database
      .prepare("SELECT record FROM managed_sessions ORDER BY rowid DESC LIMIT 20000")
      .all() as Array<{ record: string }>;
    return rows.map(({ record: value }) => {
      const record: unknown = JSON.parse(value);
      if (!isObject(record)) throw new Error("invalid-managed-record");
      return record;
    });
  } finally {
    releaseManagedLedgerReader(database);
  }
}

export const MANAGED_CATALOG_RECORD_LIMIT = 20_000;

/** Directory ownership reads must not create, migrate or change ledger permissions. */
export function readManagedCatalogSnapshot(dataDir: string): {
  records: Array<Record<string, unknown>>;
  complete: boolean;
} {
  const database = openManagedLedgerForRead(dataDir);
  if (!database) return { records: [], complete: true };
  try {
    database.exec("BEGIN");
    // Completeness and owners share one read snapshot. A truncated ledger must
    // not hide an older conflicting native owner and grant a display exception.
    const incomplete = database
      .prepare("SELECT EXISTS(SELECT 1 FROM managed_sessions LIMIT 1 OFFSET ?) AS found")
      .get(MANAGED_CATALOG_RECORD_LIMIT) as { found: number };
    const rows = database
      .prepare("SELECT record FROM managed_sessions ORDER BY rowid DESC LIMIT ?")
      .all(MANAGED_CATALOG_RECORD_LIMIT) as Array<{ record: string }>;
    const records = rows.map(({ record: value }) => {
      const record: unknown = JSON.parse(value);
      if (!isObject(record)) throw new Error("invalid-managed-record");
      return record;
    });
    database.exec("COMMIT");
    return { records, complete: incomplete.found === 0 };
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Retain the original read error if SQLite already ended its transaction.
    }
    throw error;
  } finally {
    releaseManagedLedgerReader(database);
  }
}

function upsertManagedRecord(database: DatabaseSync, id: string, record: Record<string, unknown>) {
  let replacedRecord: string | undefined;
  // Capture the row this statement actually replaces without a separate read or writer lock.
  database.function("capture_managed_record", { directOnly: true }, (previous, next) => {
    replacedRecord = String(previous);
    return next;
  });
  database
    .prepare(
      `INSERT INTO managed_sessions(id,record) VALUES(?,?) ON CONFLICT(id) DO UPDATE
       SET record=capture_managed_record(managed_sessions.record, excluded.record)`,
    )
    .run(id, JSON.stringify(record));
  return replacedRecord;
}

export function saveManagedRecord(dataDir: string, record: Record<string, unknown>): void {
  const id = record.id;
  if (typeof id !== "string" || id.length === 0) throw new Error("invalid-managed-record");
  const database = openManagedLedger(dataDir, true);
  if (!database) throw new Error("session-unavailable");
  try {
    const activity = hasManagedActivity(database);
    beginManagedLedgerWrite(database);
    const previous = upsertManagedRecord(database, id, record);
    if (activity) retireCodexActivity(database, dataDir, previous, record);
    const changed = managedDeleteProtectionChange(dataDir, id, previous, record);
    commitReadDeliveryFacts(database, dataDir, () => {
      changed?.();
      queueReadFactsChanged(dataDir, "ledger", [id]);
    });
    if (managedAttributionChanged(previous, record))
      changedManagedScope(dataDir, id, nativeIdFromStoredRecord(previous), record.native_id);
  } catch (error) {
    if (database.isTransaction) database.exec("ROLLBACK");
    throw error;
  } finally {
    database.close();
  }
}

function changedManagedScope(dataDir: string, id: string, ...nativeIds: unknown[]): void {
  codexAttributionChanged(dataDir, {
    sessions: [id],
    nativeIds: nativeIds.filter((nativeId): nativeId is string => typeof nativeId === "string"),
  });
}

/** Roll back a first attachment while its owner still holds the managed session lease. */
export function deleteManagedSessionRecord(dataDir: string, sessionId: string): void {
  const database = openManagedLedger(dataDir);
  if (!database) return;
  try {
    beginManagedLedgerWrite(database);
    const deleted = database
      .prepare("DELETE FROM managed_sessions WHERE id=? RETURNING record")
      .get(sessionId);
    retireCodexActivity(database, dataDir, deleted?.record);
    const changed =
      deleted && managedDeleteProtectionChange(dataDir, sessionId, String(deleted.record));
    commitReadDeliveryFacts(database, dataDir, () => {
      changed?.();
      if (deleted) queueReadFactsChanged(dataDir, "ledger", [sessionId]);
    });
    if (deleted) {
      changedManagedScope(dataDir, sessionId, nativeIdFromStoredRecord(deleted.record));
    }
  } catch (error) {
    if (database.isTransaction) database.exec("ROLLBACK");
    throw error;
  } finally {
    database.close();
  }
}

/**
 * The usage limit a session's last turn met, as its notice stood, so that the notice outlives a
 * restart (`usage-limit.ts`); null clears it. Kept apart from the other tables: nothing else
 * reads it, and an older ledger gains it on the first write.
 */
export function saveManagedUsageLimit(
  dataDir: string,
  sessionId: string,
  limit: Record<string, unknown> | null,
  savedAt = Date.now(),
  publish?: () => void,
): void {
  // Nothing to clear in a ledger that was never written.
  if (!limit && !existsSync(path.join(dataDir, "codex-managed", "executions.sqlite"))) {
    if (publish) writeReadDeliveryFacts(dataDir, publish);
    return;
  }
  const database = openManagedLedger(dataDir, true);
  if (!database) throw new Error("session-unavailable");
  try {
    database.exec(
      "CREATE TABLE IF NOT EXISTS managed_usage_limits(session_id TEXT PRIMARY KEY, record TEXT NOT NULL, saved_at INTEGER NOT NULL)",
    );
    if (publish) beginManagedLedgerWrite(database);
    if (limit)
      database
        .prepare(
          "INSERT INTO managed_usage_limits(session_id,record,saved_at) VALUES(?,?,?) ON CONFLICT(session_id) DO UPDATE SET record=excluded.record,saved_at=excluded.saved_at",
        )
        .run(sessionId, JSON.stringify(limit), savedAt);
    else database.prepare("DELETE FROM managed_usage_limits WHERE session_id=?").run(sessionId);
    if (publish) commitReadDeliveryFacts(database, dataDir, publish);
  } finally {
    database.close();
  }
}

/** The usage limit kept for a session (see `saveManagedUsageLimit`), with when it was kept. */
export function readManagedUsageLimit(
  dataDir: string,
  sessionId: string,
  mode?: "no-wait",
): { limit: Record<string, unknown>; savedAt: number } | null {
  const database = openManagedLedgerForRead(dataDir, mode);
  if (!database) return null;
  try {
    if (!hasLedgerTable(database, "managed_usage_limits")) return null;
    const row = database
      .prepare("SELECT record,saved_at FROM managed_usage_limits WHERE session_id=?")
      .get(sessionId) as { record: string; saved_at: number } | undefined;
    if (!row) return null;
    const limit: unknown = JSON.parse(row.record);
    return isObject(limit) ? { limit, savedAt: row.saved_at } : null;
  } finally {
    releaseManagedLedgerReader(database);
  }
}

export function listManagedUsageLimits(
  dataDir: string,
  agent: string,
): Array<{ session_id: string; record: string; saved_at: number }> {
  return (
    withManagedLedgerReader(dataDir, (database) => {
      if (!hasLedgerTable(database, "managed_usage_limits")) return [];
      return database
        .prepare(`SELECT session_id,record,saved_at FROM managed_usage_limits WHERE CASE WHEN json_valid(record)
        THEN json_extract(record, '$.agent') = ? END`)
        .all(agent) as Array<{ session_id: string; record: string; saved_at: number }>;
    }) ?? []
  );
}

// Read-only lookups also work before the evidence column has been added.
const managedCommandReplaySql = "SELECT * FROM managed_commands WHERE request_id=?";

type ManagedCommandReplayRow = {
  session_id: string;
  device_id?: string | null;
  fingerprint: string;
  phase: string;
  result: string | null;
  evidence?: string | null;
  submitted_intent_snapshot?: string | null;
  ledger_row_state?: string | null;
  preservation_state?: string | null;
  settlement_state?: string | null;
};

function isAntigravityManagedRow(row: ManagedCommandReplayRow): boolean {
  try {
    const evidence = row.evidence ? JSON.parse(row.evidence) : null;
    return (
      evidence?.executionMode === "antigravity-acp-managed" &&
      ["send", "settings", "antigravity-create"].includes(evidence.operation)
    );
  } catch {
    return false;
  }
}

function failClosedManagedReplay(row: ManagedCommandReplayRow, requestId: string) {
  if (!isAntigravityManagedRow(row)) return;
  const snapshot = row.submitted_intent_snapshot;
  const ledger = row.ledger_row_state;
  const preservation = row.preservation_state;
  const settlement = row.settlement_state;
  if (
    !snapshot ||
    !ledger ||
    !preservation ||
    !settlement ||
    (ledger === "resolved" && preservation === "not-applicable" && settlement === "pending") ||
    (settlement === "withheld" && preservation === "not-applicable")
  )
    return {
      accepted: false,
      completed: false,
      requestId,
      controlOutcome: "unknown",
      reason: "submitted-intent-unproven",
    };
  if (settlement === "withheld" || preservation.startsWith("unknown-"))
    return {
      accepted: false,
      completed: false,
      requestId,
      controlOutcome: "unknown",
      reason: "control-outcome-unconfirmed",
    };
  return undefined;
}

function projectedManagedResult(value: string, storedEvidence?: string | null) {
  const result: unknown = JSON.parse(value);
  if (!isObject(result)) throw new Error("invalid-managed-command-result");
  let evidence: unknown;
  try {
    evidence = storedEvidence ? JSON.parse(storedEvidence) : null;
  } catch {
    return result;
  }
  return projectCodexControlAck(result, isObject(evidence) ? evidence.executionMode : undefined);
}

type ManagedCommandReplay =
  | { settled: true; result: Record<string, unknown> }
  | { settled: false; phase: string };

/** Distinguish a stored receipt from a claim that has no result yet. */
export function readManagedCommandReplay(
  dataDir: string,
  requestId: string,
  fingerprint: string,
  settledFor?: { sessionId: string; deviceId: string; operation: string },
): ManagedCommandReplay | null {
  const database = openManagedLedgerForRead(dataDir);
  if (!database) return null;
  try {
    if (!hasLedgerTable(database, "managed_commands")) return null;
    const row = database.prepare(managedCommandReplaySql).get(requestId) as
      | ManagedCommandReplayRow
      | undefined;
    if (!row) return null;
    observeControlClaimPreparation(requestId);
    if (row.fingerprint !== fingerprint) throw new Error("request-id-reused-with-different-input");
    if (settledFor) {
      if (
        row.phase !== "resolved" ||
        row.session_id !== settledFor.sessionId ||
        row.device_id !== settledFor.deviceId ||
        !row.evidence
      )
        return null;
      let evidence: unknown;
      try {
        evidence = JSON.parse(row.evidence);
      } catch {
        return null;
      }
      if (!isObject(evidence) || evidence.operation !== settledFor.operation) return null;
    }
    return row.result
      ? { settled: true, result: projectedManagedResult(row.result, row.evidence) }
      : { settled: false, phase: row.phase };
  } finally {
    releaseManagedLedgerReader(database);
  }
}

/** Return a completed receipt or a fail-closed result for any earlier claim. */
export function replayManagedCommand(
  dataDir: string,
  requestId: string,
  fingerprint: string,
): Record<string, unknown> | null {
  const replay = readManagedCommandReplay(dataDir, requestId, fingerprint);
  if (!replay) return null;
  if (replay.settled) return replay.result;
  return {
    accepted: false,
    completed: false,
    requestId,
    controlOutcome: "unknown",
    reason: replay.phase === "prepared" ? "request-interrupted" : "control-outcome-unconfirmed",
  };
}

/** Claim a command atomically before any external side effect can be dispatched. */
export function claimManagedCommand(
  dataDir: string,
  requestId: string,
  sessionId: string,
  fingerprint: string,
  deviceId: string | null,
  evidence: Record<string, unknown>,
  submittedIntentSnapshot?: Record<string, unknown>,
): Record<string, unknown> | null {
  if (typeof evidence.operation !== "string" || evidence.operation.length === 0)
    throw new Error("missing-command-operation");
  const database = openManagedLedger(dataDir, true);
  if (!database) throw new Error("session-unavailable");
  try {
    beginManagedLedgerWrite(database);
    const prior = database.prepare(managedCommandReplaySql).get(requestId) as
      | ManagedCommandReplayRow
      | undefined;
    if (prior) {
      observeControlClaimPreparation(requestId);
      if (prior.fingerprint !== fingerprint)
        throw new Error("request-id-reused-with-different-input");
      database.exec("COMMIT");
      if (prior.result) return projectedManagedResult(prior.result, prior.evidence);
      return {
        accepted: false,
        completed: false,
        requestId,
        controlOutcome: "unknown",
        reason: prior.phase === "prepared" ? "request-interrupted" : "control-outcome-unconfirmed",
      };
    }
    prepareManagedCommandInTransaction(
      database,
      requestId,
      sessionId,
      fingerprint,
      deviceId,
      evidence,
      submittedIntentSnapshot,
    );
    database.exec("COMMIT");
    observeCommittedManagedClaim(database, requestId);
    return null;
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the transaction error if SQLite already ended the transaction.
    }
    throw error;
  } finally {
    database.close();
  }
}

/** Remove deleted conversations' records and events; command receipts stay replayable. */
export function deleteManagedSessions(dataDir: string, ids: readonly string[]): void {
  const database = openManagedLedger(dataDir);
  if (!database) return;
  const sessions: string[] = [],
    nativeIds: string[] = [],
    publish: Array<() => void> = [];
  try {
    beginManagedLedgerWrite(database);
    const deleteReports = hasLedgerTable(database, "worker_report_deliveries")
      ? database.prepare("DELETE FROM worker_report_deliveries WHERE session_id=?")
      : undefined;
    const deleteBindings = hasLedgerTable(database, "worker_report_messages")
      ? database.prepare("DELETE FROM worker_report_messages WHERE session_id=?")
      : undefined;
    for (const id of new Set(ids)) {
      const deleted = database
        .prepare("DELETE FROM managed_sessions WHERE id=? RETURNING record")
        .get(id);
      if (deleted) {
        retireCodexActivity(database, dataDir, deleted.record);
        sessions.push(id);
        const changed = managedDeleteProtectionChange(dataDir, id, String(deleted.record));
        if (changed) publish.push(changed);
        const nativeId = nativeIdFromStoredRecord(deleted.record);
        if (nativeId) nativeIds.push(nativeId);
      }
      database.prepare("DELETE FROM managed_events WHERE session_id=?").run(id);
      deleteReports?.run(id);
      deleteBindings?.run(id);
    }
    commitReadDeliveryFacts(database, dataDir, () => {
      for (const changed of publish) changed();
      queueReadFactsChanged(dataDir, "ledger", sessions);
    });
    if (sessions.length) codexAttributionChanged(dataDir, { sessions, nativeIds });
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Keep the delete failure if SQLite already ended the transaction.
    }
    throw error;
  } finally {
    database.close();
  }
}

function nativeIdFromStoredRecord(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  try {
    const record: unknown = JSON.parse(value);
    if (isObject(record) && typeof record.native_id === "string") return record.native_id;
  } catch {
    // A damaged row has no usable native identity to invalidate.
  }
}

export function dispatchManagedCommand(dataDir: string, requestId: string): void {
  const database = openManagedLedger(dataDir);
  if (!database) throw new Error("session-unavailable");
  try {
    beginManagedLedgerWrite(database);
    dispatchManagedCommandInTransaction(database, requestId);
    const session = database
      .prepare("SELECT session_id FROM managed_commands WHERE request_id=?")
      .get(requestId);
    commitReadDeliveryFacts(database, dataDir, () => {
      if (typeof session?.session_id === "string")
        queueReadFactsChanged(dataDir, "ledger", [session.session_id]);
    });
  } finally {
    database.close();
  }
  capturePersonStop(requestId)?.();
}

export function annotateManagedCommand(
  dataDir: string,
  requestId: string,
  evidence: Record<string, unknown>,
): void {
  const database = openManagedLedger(dataDir);
  if (!database) throw new Error("session-unavailable");
  try {
    const changed = updateCommandEvidencePreservingQueue(database, requestId, evidence, "prepared");
    if (changed !== 1) throw new Error("control-ledger-not-prepared");
  } finally {
    database.close();
  }
}

export function acknowledgeDispatchedManagedCommand(
  dataDir: string,
  requestId: string,
  evidence: Record<string, unknown>,
): void {
  const database = openManagedLedger(dataDir);
  if (!database) throw new Error("session-unavailable");
  try {
    const changed = updateCommandEvidencePreservingQueue(
      database,
      requestId,
      evidence,
      "dispatched",
    );
    if (changed !== 1) throw new Error("control-ledger-not-dispatched");
  } finally {
    database.close();
  }
}

/** Stash native input identity against the original claim without changing its outcome. */
export function annotateManagedInputMessage(
  dataDir: string,
  input: {
    requestId: string;
    sessionId: string;
    commandId: string;
    bindingId: string;
    nativeId: string;
    messageId: string;
    turnId?: string;
  },
): void {
  const database = openManagedLedger(dataDir);
  if (!database) throw new Error("session-unavailable");
  try {
    const row = database.prepare(managedCommandReplaySql).get(input.requestId) as
      | (ManagedCommandReplayRow & { session_id: string })
      | undefined;
    if (!row?.evidence || row.session_id !== input.sessionId) return;
    const evidence: unknown = JSON.parse(row.evidence);
    if (
      !isObject(evidence) ||
      evidence.executionMode !== "claude-follower" ||
      (evidence.operation !== "send" && evidence.operation !== "steer") ||
      evidence.commandId !== input.commandId ||
      evidence.bindingId !== input.bindingId ||
      evidence.nativeId !== input.nativeId ||
      (evidence.operation === "steer" && evidence.turnId !== input.turnId) ||
      evidence.nativeMessageId !== undefined
    )
      return;
    if (
      row.phase !== "dispatched" &&
      !(
        row.phase === "resolved" &&
        row.result &&
        projectedManagedResult(row.result, row.evidence).controlOutcome === "accepted"
      )
    )
      return;
    authorizeQueueEvidenceWrite("retain", input.sessionId, row.session_id, [row, input]);
    database
      .prepare(
        "UPDATE managed_commands SET evidence=? WHERE request_id=? AND session_id=? AND phase=? AND evidence=?",
      )
      .run(
        JSON.stringify({ ...evidence, nativeMessageId: input.messageId }),
        input.requestId,
        input.sessionId,
        row.phase,
        row.evidence,
      );
  } finally {
    database.close();
  }
}
export function finishManagedCommand(
  dataDir: string,
  requestId: string,
  result: Record<string, unknown>,
  recoveryEvidence?: Record<string, unknown>,
): boolean {
  const database = openManagedLedger(dataDir);
  if (!database) throw new Error("session-unavailable");
  try {
    beginManagedLedgerWrite(database);
    const current = database.prepare(managedCommandReplaySql).get(requestId);
    if (!current) return false;
    assertPersistedScheduledControlOwnership(database, current);
    const options = { native: true, recoveryEvidence };
    if (replayQueueEffectReceipt(current, result, options)) return false;
    authorizeQueueEvidenceWrite("settle", requestId, String(current.request_id), [current, result]);
    const preservation = submittedPreservationState(result);
    const settlement = submittedSettlementState(result);
    const { changes } = database
      .prepare(
        "UPDATE managed_commands SET phase='resolved',ledger_row_state='resolved',preservation_state=?,settlement_state=?,result=? WHERE request_id=?",
      )
      .run(preservation, settlement, JSON.stringify(result), requestId);
    commitReadDeliveryFacts(database, dataDir, () => {
      if (changes) queueReadFactsChanged(dataDir, "ledger");
    });
    if (changes && result.controlOutcome !== "unknown")
      notifyManagedCommandResolution(dataDir, requestId);
    return changes === 1;
  } finally {
    database.close();
  }
}
export function saveManagedSettingsReceipt(
  dataDir: string,
  record: { id: string } & Record<string, unknown>,
  requestId: string,
  result: Record<string, unknown>,
): void {
  const database = openManagedLedger(dataDir);
  if (!database) throw new Error("session-unavailable");
  try {
    beginManagedLedgerWrite(database);
    const previous = upsertManagedRecord(database, record.id, record);
    if (record.released === true) retireCodexActivity(database, dataDir, previous, record);
    resolvePreparedManagedCommand(database, record.id, { requestId, result });
    const changed = managedDeleteProtectionChange(dataDir, record.id, previous, record);
    commitReadDeliveryFacts(database, dataDir, () => {
      changed?.();
      queueReadFactsChanged(dataDir, "ledger", [record.id]);
    });
    if (managedAttributionChanged(previous, record))
      changedManagedScope(dataDir, record.id, nativeIdFromStoredRecord(previous), record.native_id);
  } catch (error) {
    if (database.isTransaction) database.exec("ROLLBACK");
    throw error;
  } finally {
    database.close();
  }
}
export function managedSessionHasUnknownCommands(
  dataDir: string,
  sessionId: string,
  mode?: "no-wait",
): boolean {
  return managedSessionHasCommand(dataDir, sessionId, false, mode);
}

export function managedSessionHasPendingCommands(dataDir: string, sessionId: string): boolean {
  return managedSessionHasCommand(dataDir, sessionId, true);
}

function managedSessionHasCommand(
  dataDir: string,
  sessionId: string,
  includePrepared: boolean,
  mode?: "no-wait",
) {
  const database = openManagedLedgerForRead(dataDir, mode);
  if (!database) return false;
  try {
    if (!hasLedgerTable(database, "managed_commands")) return false;
    const phase = includePrepared ? "phase IN ('prepared','dispatched')" : "phase='dispatched'";
    const row = database
      .prepare(
        `SELECT EXISTS(SELECT 1 FROM managed_commands WHERE session_id=? AND ${phase}) AS found`,
      )
      .get(sessionId) as { found: number };
    return row.found === 1;
  } finally {
    releaseManagedLedgerReader(database);
  }
}

export type UnknownManagedCommand = { requestId: string; evidence: Record<string, unknown> | null };
export type UnknownManagedCommands = readonly UnknownManagedCommand[];
export type PendingManagedCommand = UnknownManagedCommand & { phase: "prepared" | "dispatched" };

function queryManagedCommands(
  dataDir: string,
  sessionId?: string,
  includePrepared = false,
  mode?: "no-wait",
) {
  const commands = withManagedLedgerReader(
    dataDir,
    (database) => {
      // Old receipts remain readable; the next actual write performs schema migration.
      const columns = commandColumns(database);
      if (columns.size === 0) return [];
      const evidence = columns.has("evidence") ? "evidence" : "NULL AS evidence";
      const scoped = sessionId === undefined ? "" : " AND session_id=?";
      const phases = includePrepared ? "phase IN ('prepared','dispatched')" : "phase='dispatched'";
      const rows = database
        .prepare(
          `SELECT session_id,request_id,phase,${evidence} FROM managed_commands WHERE ${phases}${scoped}`,
        )
        .all(...(sessionId === undefined ? [] : [sessionId])) as Array<{
        session_id: string;
        request_id: string;
        phase: PendingManagedCommand["phase"];
        evidence: string | null;
      }>;
      return rows.map((row) => {
        let value: unknown = null;
        try {
          if (row.evidence !== null) value = JSON.parse(row.evidence);
        } catch {
          // An unreadable scope is an unclassified command and cannot be retired automatically.
        }
        return {
          sessionId: row.session_id,
          phase: row.phase,
          command: { requestId: row.request_id, evidence: isObject(value) ? value : null },
        };
      });
    },
    mode,
  );
  return commands ?? [];
}

export function readUnknownManagedCommands(
  dataDir: string,
  sessionId: string,
  mode?: "no-wait",
): UnknownManagedCommand[] {
  return queryManagedCommands(dataDir, sessionId, false, mode).map(({ command }) => command);
}

export function readPendingManagedCommands(
  dataDir: string,
  sessionId: string,
): PendingManagedCommand[] {
  return queryManagedCommands(dataDir, sessionId, true).map(({ command, phase }) => ({
    ...command,
    phase,
  }));
}

/** Read the durable fences for a whole directory from one ledger snapshot. */
export function readUnknownManagedCommandsBySession(dataDir: string, includePrepared = false) {
  const commands = new Map<string, UnknownManagedCommand[]>();
  try {
    for (const { sessionId, command } of queryManagedCommands(
      dataDir,
      undefined,
      includePrepared,
    )) {
      const known = commands.get(sessionId);
      if (known) known.push(command);
      else commands.set(sessionId, [command]);
    }
    return commands;
  } catch {
    // A directory can still show history while the ledger cannot prove admission.
    return null;
  }
}

export function readManagedEvents(
  dataDir: string,
  sessionId: string,
  cursor: string | null | undefined,
  limit: number,
) {
  const database = openManagedLedgerForRead(dataDir);
  if (!database) throw new Error("session-unavailable");
  try {
    let before = 9_223_372_036_854_775_807n;
    if (cursor !== undefined && cursor !== null) {
      if (!/^\d+$/.test(cursor)) throw new Error("invalid-cursor");
      before = BigInt(cursor);
      if (before > 18_446_744_073_709_551_615n) throw new Error("invalid-cursor");
    }
    const pageSize = Math.min(100, Math.max(1, limit));
    if (!hasLedgerTable(database, "managed_events"))
      return { events: [], next_cursor: null, warnings: [] };
    const statement = database.prepare(
      "SELECT sequence,event_id,event FROM managed_events WHERE session_id=? AND sequence<? ORDER BY sequence DESC LIMIT ?",
    );
    statement.setReadBigInts(true);
    const rows = statement.all(sessionId, before, pageSize + 1) as Array<{
      sequence: bigint;
      event_id: string;
      event: string;
    }>;
    const more = rows.length > pageSize;
    const page = rows.slice(0, pageSize);
    return {
      // The ledger stores identity in its indexed event_id column and omits it
      // from the JSON payload. Restore it at the API boundary: transcript
      // consumers use this stable ID for pagination, deduplication, and DOM keys.
      events: page
        .map((row) => ({ id: row.event_id, ...(JSON.parse(row.event) as Record<string, unknown>) }))
        .reverse(),
      next_cursor: more && page.length ? String(page.at(-1)!.sequence) : null,
      warnings: [],
    };
  } finally {
    releaseManagedLedgerReader(database);
  }
}

/** Read only identities for one bounded, verified native message page. */
export function readManagedEventIdentities(dataDir: string, sessionId: string, ids: string[]) {
  let database: DatabaseSync | null = null;
  try {
    // Identity evidence is optional. Use a separate connection so the no-wait
    // policy cannot change the timeout of other retained ledger reads.
    database = openManagedLedgerForRead(dataDir, "no-wait");
    if (!database) return [];
    if (!hasLedgerTable(database, "managed_events")) return [];
    return database
      .prepare(
        `SELECT event_id,
          CASE WHEN json_valid(event) THEN event ->> '$.turn_id' END AS turn_id,
          CASE WHEN json_valid(event) THEN event ->> '$.kind' END AS kind
        FROM managed_events WHERE session_id=? AND event_id IN (SELECT value FROM json_each(?))`,
      )
      .all(sessionId, JSON.stringify(ids)) as Array<{
      event_id: string;
      turn_id: string;
      kind: string;
    }>;
  } catch {
    return [];
  } finally {
    database?.close();
  }
}

/** Persist a native goal refresh only while the managed identity and snapshot stay current. */
export function persistManagedGoal(
  dataDir: string,
  expected: {
    id: string;
    workspaceId: string;
    nativeId: string;
    workspace: string;
    home: string;
    goal: unknown;
  },
  goal: Record<string, unknown> | null,
): number | null {
  const database = openManagedLedger(dataDir);
  if (!database) return null;
  try {
    beginManagedLedgerWrite(database);
    const row = database
      .prepare("SELECT record FROM managed_sessions WHERE id=?")
      .get(expected.id) as { record: string } | undefined;
    if (!row) {
      database.exec("COMMIT");
      return null;
    }
    const record: unknown = JSON.parse(row.record);
    if (
      !isObject(record) ||
      record.workspace_id !== expected.workspaceId ||
      record.native_id !== expected.nativeId ||
      record.workspace !== expected.workspace ||
      record.home !== expected.home ||
      !sameJson(record.goal ?? null, expected.goal ?? null)
    ) {
      database.exec("COMMIT");
      return null;
    }

    const previousGoal = isObject(record.goal) ? record.goal : null;
    const revision =
      isObject(record.snapshot) &&
      Number.isSafeInteger(record.snapshot.revision) &&
      Number(record.snapshot.revision) >= 0
        ? Number(record.snapshot.revision)
        : 0;
    const invalidatesRevision = ["objective", "status", "tokenBudget"].some(
      (key) => previousGoal?.[key] !== goal?.[key],
    );
    const snapshot = isObject(record.snapshot) ? record.snapshot : {};
    record.goal = goal;
    record.snapshot = {
      ...snapshot,
      ...(invalidatesRevision ? { revision: revision + 1 } : { revision }),
      goal,
    };
    database
      .prepare("UPDATE managed_sessions SET record=? WHERE id=?")
      .run(JSON.stringify(record), expected.id);
    database.exec("COMMIT");
    return invalidatesRevision ? revision + 1 : revision;
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // The transaction may already have committed before a later close error.
    }
    throw error;
  } finally {
    database.close();
  }
}

/** Persist one ordered runner event without overwriting a concurrent ledger revision. */
export function persistManagedSnapshot(
  dataDir: string,
  expected: {
    id: string;
    workspaceId: string;
    workspace: string;
    home: string;
    nativeId: string | null;
    ledgerRevision: number;
  },
  snapshot: Record<string, unknown>,
  updates: {
    nativeId: string | null;
    tokenUsage: unknown;
    goal: unknown;
    nativeSettings: unknown;
    model?: unknown;
    effort?: unknown;
    serviceTier?: unknown;
    policyId?: unknown;
    mode?: unknown;
    title?: unknown;
    archived?: unknown;
  },
  event?: Record<string, unknown> | Record<string, unknown>[],
  receipt?: PreparedSettingsReceipt,
  activity?: ManagedSnapshotActivity & { fact: ManagedActivityFact },
): number {
  const nextRevision = revisionOf(snapshot.revision);
  if (nextRevision === null) throw new Error("invalid-managed-revision");
  const database = openManagedLedger(dataDir);
  if (!database) throw new Error("session-unavailable");
  try {
    beginManagedLedgerWrite(database);
    const row = database
      .prepare("SELECT record FROM managed_sessions WHERE id=?")
      .get(expected.id) as { record: string } | undefined;
    if (!row) throw new Error("session-unavailable");
    const record: unknown = JSON.parse(row.record);
    const currentSnapshot = isObject(record) && isObject(record.snapshot) ? record.snapshot : {};
    const currentNative =
      isObject(record) && typeof record.native_id === "string" ? record.native_id : null;
    if (
      !isObject(record) ||
      record.workspace_id !== expected.workspaceId ||
      record.workspace !== expected.workspace ||
      record.home !== expected.home ||
      record.released === true ||
      record.archived === true ||
      currentNative !== expected.nativeId ||
      (revisionOf(currentSnapshot.revision) ?? 0) !== expected.ledgerRevision
    )
      throw new Error("managed-snapshot-changed");

    record.snapshot = snapshot;
    record.native_id = updates.nativeId;
    record.token_usage = updates.tokenUsage;
    record.goal = updates.goal;
    record.native_settings = updates.nativeSettings;
    if (updates.model !== undefined) record.model = updates.model;
    if (updates.effort !== undefined) record.effort = updates.effort;
    if (updates.serviceTier !== undefined) record.service_tier = updates.serviceTier;
    if (updates.policyId !== undefined) record.policy_id = updates.policyId;
    if (updates.mode !== undefined) record.mode = updates.mode;
    if (updates.title !== undefined) record.title = updates.title;
    if (updates.archived !== undefined) record.archived = updates.archived;
    database
      .prepare("UPDATE managed_sessions SET record=? WHERE id=?")
      .run(JSON.stringify(record), expected.id);
    const events = Array.isArray(event) ? event : event ? [event] : [];
    let inputSequence: number | undefined;
    if (events.length) {
      // Skipping existing rows before INSERT also avoids advancing sqlite_sequence on replay.
      const insert = database.prepare(
        `INSERT INTO managed_events(session_id,event_id,event)
         SELECT ?,?,?
         WHERE NOT EXISTS (SELECT 1 FROM managed_events WHERE session_id=? AND event_id=?)`,
      );
      const updateTurnMeta = database.prepare(
        `UPDATE managed_events SET event=json_set(event,'$.turn_meta',json(?))
         WHERE session_id=? AND event_id=? AND (event -> '$.turn_meta') IS NOT ?`,
      );
      for (const item of events) {
        if (typeof item.id !== "string") continue;
        const { id, ...payload } = item;
        const inserted = insert.run(expected.id, id, JSON.stringify(payload), expected.id, id);
        if (
          inserted.changes !== 0 &&
          activity?.fact.event.kind === "steer" &&
          payload.kind === "user-message" &&
          payload.turn_id === activity.fact.event.turnId &&
          id === activity.fact.event.inputId
        )
          inputSequence = Number(inserted.lastInsertRowid);
        // A finished turn adds metadata without replacing the first-written item body.
        if (inserted.changes === 0 && isObject(payload.turn_meta)) {
          const turnMeta = JSON.stringify(payload.turn_meta);
          updateTurnMeta.run(turnMeta, expected.id, id, turnMeta);
        }
      }
    }
    const activityChanged =
      activity && writeCodexSnapshotActivity(database, dataDir, record, activity, inputSequence);
    if (receipt) resolvePreparedManagedCommand(database, expected.id, receipt);
    const changed = managedDeleteProtectionChange(dataDir, expected.id, String(row.record), record);
    commitReadDeliveryFacts(database, dataDir, () => {
      changed?.();
      queueReadFactsChanged(dataDir, "ledger", [expected.id]);
    });
    if (activityChanged) {
      try {
        activity.notify?.();
      } catch {
        reportActivityFailure("write");
      }
    }
    if (currentNative !== updates.nativeId)
      changedManagedScope(dataDir, expected.id, currentNative, updates.nativeId);
    return nextRevision;
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // The transaction may have failed before it started or already rolled back.
    }
    throw error;
  } finally {
    database.close();
  }
}

/** Bind ordered state writes to one managed session identity and its current DB revision. */
export function createManagedSnapshotWriter(
  dataDir: string,
  record: {
    id: string;
    workspace_id: string;
    workspace: string;
    home: string;
    native_id?: string | null;
    snapshot?: Record<string, unknown>;
  },
  activity?: ManagedSnapshotActivity,
) {
  let nativeId = typeof record.native_id === "string" ? record.native_id : null;
  let ledgerRevision = revisionOf(record.snapshot?.revision) ?? 0;
  return (
    state: {
      nativeId: string | null;
      record: Readonly<Record<string, unknown>>;
      snapshot(runtimeBootId: string, controls: boolean): Record<string, unknown>;
    },
    event?: Record<string, unknown> | Record<string, unknown>[],
    receipt?: PreparedSettingsReceipt,
    fact?: ManagedActivityFact,
  ) => {
    const current = state.record;
    const snapshot = state.snapshot("", false);
    if (isObject(current.snapshot) && isObject(current.snapshot.confirmedTurnPolicy))
      snapshot.confirmedTurnPolicy = current.snapshot.confirmedTurnPolicy;
    if (isObject(current.snapshot) && current.snapshot.settingsStaged === true) {
      snapshot.settingsStaged = true;
      if (current.snapshot.policyOnlyStaged === true) snapshot.policyOnlyStaged = true;
    }
    const nextRevision = persistManagedSnapshot(
      dataDir,
      {
        id: record.id,
        workspaceId: record.workspace_id,
        workspace: record.workspace,
        home: record.home,
        nativeId,
        ledgerRevision,
      },
      snapshot,
      {
        nativeId: state.nativeId,
        tokenUsage: current.token_usage ?? null,
        goal: current.goal ?? null,
        nativeSettings: current.native_settings ?? null,
        model: current.model ?? null,
        effort: current.effort ?? null,
        serviceTier: current.service_tier ?? null,
        policyId: current.policy_id ?? null,
        mode: current.mode ?? null,
        title: current.title ?? null,
        archived: current.archived ?? false,
      },
      event,
      receipt,
      fact && activity ? { ...activity, fact } : undefined,
    );
    nativeId = state.nativeId;
    ledgerRevision = nextRevision;
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function revisionOf(value: unknown): number | null {
  return Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : null;
}

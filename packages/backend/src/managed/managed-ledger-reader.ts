import { accessSync, closeSync, constants, lstatSync, openSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { managedLedgerPath } from "../sessions/read-delivery-database";
import * as managedLedgerSchema from "./managed-ledger-schema";

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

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

export function releaseManagedLedgerReader(database: DatabaseSync): void {
  if (!retainedReaderConnections.has(database)) database.close();
}

/** Reads must not take a writer lock, migrate the schema or change permissions. */
export function openManagedLedgerForRead(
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
    managedLedgerSchema.assertManagedLedgerVersionSupported(database);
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
    return otherManagedNativeOwner(database, sessionId, nativeId);
  } finally {
    releaseManagedLedgerReader(database);
  }
}

export function otherManagedNativeOwner(
  database: DatabaseSync,
  sessionId: string,
  nativeId: string,
) {
  return !!database
    .prepare(
      `SELECT 1 FROM managed_sessions
       WHERE id <> ? AND lower(json_extract(record, '$.native_id')) = lower(?)
         AND (json_extract(record, '$.released') IS NOT 1
           OR json_extract(record, '$.adopted') IS NOT 1)
       LIMIT 1`,
    )
    .get(sessionId, nativeId);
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

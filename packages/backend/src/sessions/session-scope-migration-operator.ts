import {
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdtempSync,
  openSync,
  realpathSync,
  rmSync,
} from "node:fs";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import type { HistorySearch } from "../history-search";
import { isReparseOrSymlink, moveNoReplace } from "../native-files";
import type { BackendStore } from "../store";
import { timestamp } from "../timestamps";
import {
  type ScopeMigrationCandidate,
  summarizeSessionScopeMigration,
} from "./session-scope-migration";
import {
  type SessionScopeRecord,
  SESSION_SCOPE_REGISTRY_META_TABLE,
  SESSION_SCOPE_REGISTRY_TABLE,
} from "./session-scope-registry";

/** A local preview. Candidate metadata is never a source of authorization. */
export function inspectSessionScopeMigration(store: Pick<BackendStore, "sql" | "sessions">) {
  const { sql, sessions } = store;
  const { database } = sql;
  const hasTable = (name: string) =>
    sql.one("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?", name) !== undefined;
  database.exec("BEGIN DEFERRED");
  try {
    const rows = [
      ...sql.rows(
        "SELECT id,workspace_id,agent,created_at,updated_at FROM conversation_sessions ORDER BY id",
      ),
      ...(hasTable("conversation_collection_sessions")
        ? sql.rows(
            "SELECT id,workspace_id,agent,created_at,updated_at FROM conversation_collection_sessions ORDER BY id",
          )
        : []),
    ];
    const registryGeneration =
      hasTable(SESSION_SCOPE_REGISTRY_TABLE) && hasTable(SESSION_SCOPE_REGISTRY_META_TABLE)
        ? sql.one(`SELECT registry_generation FROM ${SESSION_SCOPE_REGISTRY_META_TABLE} WHERE id=1`)
            ?.registry_generation
        : undefined;
    const counts = new Map<string, number>();
    const ids = rows.map(({ id }) => String(id));
    for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
    const records: ReadonlyMap<string, SessionScopeRecord> =
      typeof registryGeneration === "bigint" && registryGeneration >= 0n
        ? sessions.scopeRegistry.readForSessions(ids)
        : new Map();
    const candidates = rows.map((row): ScopeMigrationCandidate => {
      const id = String(row.id);
      const workspace_id = String(row.workspace_id);
      const agent = String(row.agent);
      const record = records.get(id);
      return {
        sessionId: id,
        workspaceId: workspace_id,
        agent,
        observedAt: timestamp(row.updated_at ?? row.created_at, true),
        disposition:
          counts.get(id) === 1 &&
          record?.sourceHostId === null &&
          sessions.catalogScopeMatches({ id, workspace_id, agent }, record.scope, record)
            ? record.scope
            : "unregistered",
      };
    });
    return {
      ...summarizeSessionScopeMigration(candidates),
      registryGeneration:
        typeof registryGeneration === "bigint" && registryGeneration >= 0n
          ? registryGeneration.toString()
          : null,
    };
  } finally {
    database.exec("ROLLBACK");
  }
}

const sqliteSidecars = ["-wal", "-shm", "-journal"] as const;

function safeFile(filename: string) {
  const stat = lstatSync(filename, { bigint: true, throwIfNoEntry: false });
  if (
    stat &&
    (!stat.isFile() ||
      isReparseOrSymlink(filename, stat) ||
      stat.nlink !== 1n ||
      (process.getuid && stat.uid !== BigInt(process.getuid())))
  )
    throw new Error("session-scope-unsafe-search-index");
  return stat;
}

function backupDirectory(filename: string) {
  if (!path.isAbsolute(filename) || path.resolve(filename) !== filename)
    throw new Error("session-scope-backup-path");
  const directory = path.dirname(filename);
  const stat = lstatSync(directory, { bigint: true });
  if (
    !stat.isDirectory() ||
    isReparseOrSymlink(directory, stat) ||
    realpathSync(directory) !== directory ||
    (process.getuid && (stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o077n) !== 0n))
  )
    throw new Error("session-scope-backup-directory");
  return { directory, identity: [stat.dev, stat.ino] as const };
}

function searchIndexShape(database: DatabaseSync): void {
  const version = database.prepare("SELECT value FROM metadata WHERE key='version'").get()?.value;
  if (typeof version !== "string" || !version.length)
    throw new Error("session-scope-not-search-index");
  database.prepare("SELECT session_id,workspace_id,agent,owner_key FROM sessions LIMIT 0").all();
  database.prepare("SELECT session_id,record_id,content_hash FROM chunks LIMIT 0").all();
}

function assertDistinctBackup(source: string, backupFile: string) {
  if (
    path.resolve(source) === backupFile ||
    sqliteSidecars.some((suffix) => `${source}${suffix}` === backupFile)
  )
    throw new Error("session-scope-backup-is-live-index");
  for (const suffix of sqliteSidecars)
    if (lstatSync(backupFile + suffix, { throwIfNoEntry: false }))
      throw new Error("session-scope-backup-has-sidecars");
}

function syncFile(filename: string, sealed = false): void {
  const fd = openSync(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (sealed) fchmodSync(fd, 0o400);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Explicit local operation. The backup path is chosen by the local operator. */
export async function prepareSessionScopeMigration(search: HistorySearch, backupFile: string) {
  const preflight = inspectSessionScopeMigration(search.store);
  const destination = backupDirectory(backupFile);
  const source = search.filename;
  assertDistinctBackup(source, backupFile);
  if (safeFile(backupFile)) throw new Error("session-scope-backup-exists");
  const sourceStat = safeFile(source);
  if (!sourceStat) return { preflight, backup: "no-index" as const };
  for (const suffix of sqliteSidecars) safeFile(source + suffix);

  const stage = mkdtempSync(path.join(destination.directory, ".scope-search-backup-"));
  const stagedFile = path.join(stage, "index.sqlite");
  try {
    const read = new DatabaseSync(source, { readOnly: true });
    try {
      read.exec("PRAGMA busy_timeout=1000; PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
      searchIndexShape(read);
      await backup(read, stagedFile);
      const current = safeFile(source);
      if (sourceStat.dev !== current?.dev || sourceStat.ino !== current.ino)
        throw new Error("session-scope-search-index-changed");
    } finally {
      read.close();
    }

    const copy = new DatabaseSync(stagedFile);
    try {
      copy.exec("PRAGMA trusted_schema=OFF");
      if (
        copy.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode !== "delete" ||
        copy.prepare("PRAGMA quick_check").get()?.quick_check !== "ok"
      )
        throw new Error("session-scope-backup-unverified");
    } finally {
      copy.close();
    }
    syncFile(stagedFile, true);
    const current = backupDirectory(backupFile);
    if (
      current.identity[0] !== destination.identity[0] ||
      current.identity[1] !== destination.identity[1]
    )
      throw new Error("session-scope-backup-directory-changed");
    moveNoReplace(stagedFile, backupFile);
    if (process.platform !== "win32") syncFile(destination.directory);
    return { preflight, backup: "saved" as const };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function assertScopedSearch(search: HistorySearch): void {
  if (search.environment.AGENTKIB_CATALOG_SCOPE !== "owned")
    throw new Error("session-scope-rollback-requires-owned-scope");
}

/** Rebuild the replaceable cache under the existing owned scope while retaining the offline backup. */
export async function rollbackSessionScopeMigration(search: HistorySearch, backupFile: string) {
  assertScopedSearch(search);
  backupDirectory(backupFile);
  assertDistinctBackup(search.filename, backupFile);
  const stat = safeFile(backupFile);
  if (!stat || (stat.mode & 0o222n) !== 0n) throw new Error("session-scope-backup-not-sealed");
  const archive = new DatabaseSync(backupFile, { readOnly: true });
  try {
    archive.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
    searchIndexShape(archive);
  } finally {
    archive.close();
  }
  await search.clear();
  assertScopedSearch(search);
  search.refresh(undefined, true);
  return inspectSessionScopeMigration(search.store);
}

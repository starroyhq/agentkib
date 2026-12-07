import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { accessSync, constants, lstatSync, type BigIntStats } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

/** `app_state.schema_compat_version` values whose message format this reader was verified with. */
const COMPATIBLE_SCHEMAS = new Set(["0"]);

export interface Source {
  db: DatabaseSync;
  identity: string;
  fileIdentity: string;
  /** Messages are readable: the columns exist and Devin's compatibility marker is a known one. */
  history: boolean;
  tools: boolean;
  verify(): void;
}
export type SourceIssue = Extract<
  (typeof REMOTE_ERROR_CODES)[keyof typeof REMOTE_ERROR_CODES],
  `devin-source-${string}`
>;
class SourceError extends Error {
  constructor(
    readonly issue: SourceIssue,
    message: string,
  ) {
    super(message);
  }
}
type SourceFailure = NodeJS.ErrnoException & { errcode?: number };
export function sourceIssue(file: string, error: unknown): SourceIssue {
  if (error instanceof SourceError) return error.issue;
  let failure = error as SourceFailure | null;
  if (((failure?.errcode ?? 0) & 0xff) === 14) {
    // SQLITE_CANTOPEN includes OS permission errors and a database that disappeared.
    try {
      accessSync(file, constants.R_OK);
    } catch (error) {
      failure = error as NodeJS.ErrnoException;
    }
  }
  if (absent(failure)) return REMOTE_ERROR_CODES.devinSourceChanged;
  if (failure?.code === "EACCES" || failure?.code === "EPERM")
    return REMOTE_ERROR_CODES.devinSourceDenied;
  if (failure?.code === "EBUSY" || failure?.code === "EAGAIN")
    return REMOTE_ERROR_CODES.devinSourceBusy;
  // SQLite extended result codes keep the primary result in the low byte.
  switch ((failure?.errcode ?? 0) & 0xff) {
    case 5: // SQLITE_BUSY
    case 6: // SQLITE_LOCKED
      return REMOTE_ERROR_CODES.devinSourceBusy;
    case 3: // SQLITE_PERM
    case 8: // SQLITE_READONLY (for example, recovery needs write access to the WAL)
    case 23: // SQLITE_AUTH
      return REMOTE_ERROR_CODES.devinSourceDenied;
    case 11: // SQLITE_CORRUPT
    case 26: // SQLITE_NOTADB
      return REMOTE_ERROR_CODES.devinSourceCorrupt;
    case 17: // SQLITE_SCHEMA
      return REMOTE_ERROR_CODES.devinSourceChanged;
    default:
      return REMOTE_ERROR_CODES.devinSourceUnavailable;
  }
}
function absent(error: unknown): boolean {
  return ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException | null)?.code ?? "");
}
/** Metadata of an existing regular file. Links and other kinds of entries are refused. */
function regular(file: string): BigIntStats | null {
  try {
    const info = lstatSync(file, { bigint: true });
    if (!info.isFile())
      throw new SourceError(REMOTE_ERROR_CODES.devinSourceUnsafe, "Unsafe Devin session database");
    return info;
  } catch (error) {
    if (absent(error)) return null;
    throw error;
  }
}
const SIDECARS = ["-wal", "-shm", "-journal"] as const;
const stamp = ({ dev, ino, size, mtimeNs, ctimeNs }: BigIntStats) =>
  [dev, ino, size, mtimeNs, ctimeNs].join(":");
interface SourceRevision {
  main: BigIntStats;
  identity: string;
  closed: boolean;
}
export function sourceRevision(file: string): SourceRevision | null {
  const main = regular(file);
  if (!main) return null;
  const revision = [stamp(main)];
  let closed = true;
  for (const suffix of SIDECARS) {
    const info = regular(file + suffix);
    if (!info) continue;
    closed = false;
    // The shared-memory file contains locking data, not a committed database revision.
    if (suffix !== "-shm") revision.push(`${suffix}:${stamp(info)}`);
  }
  return { main, identity: revision.join("/"), closed };
}
export function columns(db: DatabaseSync, table: string): Set<string> {
  return new Set(
    db
      .prepare("SELECT name FROM pragma_table_info(?)")
      .all(table)
      .map((row) => String(row.name)),
  );
}
export function openSource(file: string, revision: SourceRevision): Source {
  const { main, identity, closed } = revision;
  // A database no process has open is opened immutable, so reading it creates no sidecars. A live
  // one keeps normal locking: one read transaction sees one committed snapshot of Devin's writes.
  const db = new DatabaseSync(closed ? `${pathToFileURL(file).href}?immutable=1` : file, {
    readOnly: true,
    timeout: 1000,
  });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN DEFERRED");
    const sessions = columns(db, "sessions");
    if (
      !["id", "working_directory", "title", "created_at", "last_activity_at", "hidden"].every(
        (name) => sessions.has(name),
      )
    )
      throw new SourceError(
        REMOTE_ERROR_CODES.devinSourceUnsupported,
        "Unsupported Devin session database",
      );
    const nodes = columns(db, "message_nodes");
    const tools = columns(db, "tool_call_state");
    const compat = columns(db, "app_state").has("value")
      ? db.prepare("SELECT value FROM app_state WHERE key='schema_compat_version'").get()?.value
      : undefined;
    return {
      db,
      identity,
      fileIdentity: `${main.dev}:${main.ino}:${main.birthtimeNs}`,
      history:
        sessions.has("main_chain_id") &&
        ["session_id", "node_id", "parent_node_id", "chat_message", "metadata"].every((name) =>
          nodes.has(name),
        ) &&
        (compat === undefined || compat === null || COMPATIBLE_SCHEMAS.has(String(compat))),
      tools: ["session_id", "tool_call_id", "tool_call_json", "tool_call_update_json"].every(
        (name) => tools.has(name),
      ),
      verify() {
        const current = lstatSync(file, { bigint: true });
        if (
          current.dev !== main.dev ||
          current.ino !== main.ino ||
          (closed &&
            (stamp(current) !== stamp(main) || SIDECARS.some((suffix) => regular(file + suffix))))
        )
          throw new SourceError(
            REMOTE_ERROR_CODES.devinSourceChanged,
            "Devin session database changed during read",
          );
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
export function readSource<T>(
  file: string,
  revision: SourceRevision,
  read: (source: Source) => T,
): T {
  const source = openSource(file, revision);
  try {
    const value = read(source);
    source.verify();
    return value;
  } finally {
    source.db.close();
  }
}

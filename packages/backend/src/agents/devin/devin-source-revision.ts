import { accessSync, closeSync, constants, lstatSync, openSync, type BigIntStats } from "node:fs";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";

export type SourceIssue = Extract<
  (typeof REMOTE_ERROR_CODES)[keyof typeof REMOTE_ERROR_CODES],
  `devin-source-${string}`
>;
export class SourceError extends Error {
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
export const fileIdentity = ({ dev, ino, birthtimeNs }: BigIntStats) =>
  [dev, ino, birthtimeNs].join(":");
const accessStamp = (info: BigIntStats) =>
  [fileIdentity(info), info.mode, info.uid, info.gid].join(":");
const stamp = (info: BigIntStats) =>
  [accessStamp(info), info.size, info.mtimeNs, info.ctimeNs].join(":");

export interface SourceRevision {
  main: BigIntStats;
  identity: string;
  closed: boolean;
  files: readonly string[];
}

export function sourceRevision(file: string): SourceRevision | null {
  const main = regular(file);
  if (!main) return null;
  const revision = [stamp(main)];
  const files = [file];
  for (const suffix of SIDECARS) {
    const sidecar = file + suffix;
    const info = regular(sidecar);
    if (!info) continue;
    files.push(sidecar);
    // SHM contributes identity and access, not the changing lock bytes or timestamps.
    revision.push(`${suffix}:${suffix === "-shm" ? accessStamp(info) : stamp(info)}`);
  }
  return { main, identity: revision.join("/"), closed: files.length === 1, files };
}

export function assertCatalogReadable(revision: SourceRevision): void {
  // Metadata equality cannot prove current read access, for example after an ACL change.
  for (const file of revision.files) {
    // Windows accessSync does not check ACLs. Avoid opening extra descriptors on POSIX SQLite files.
    if (process.platform === "win32") closeSync(openSync(file, "r"));
    else accessSync(file, constants.R_OK);
  }
}

export function verifySourceRevision(file: string, revision: SourceRevision): void {
  let current: SourceRevision | null;
  try {
    current = sourceRevision(file);
  } catch (error) {
    throw new SourceError(sourceIssue(file, error), "Devin session database changed during read");
  }
  if (!current || current.closed !== revision.closed || current.identity !== revision.identity) {
    throw new SourceError(
      REMOTE_ERROR_CODES.devinSourceChanged,
      "Devin session database changed during read",
    );
  }
}

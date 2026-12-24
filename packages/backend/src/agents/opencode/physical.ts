import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type BigIntStats,
} from "node:fs";
import { posix as path } from "node:path";
import { OpenCodeBindingError, type OpenCodeBindingReason } from "./binding-errors";

export type OpenCodePathIdentity = Readonly<{
  path: string;
  kind: "file" | "directory";
  device: string;
  inode: string;
  mode: number;
  birthtimeNs: string | null;
}>;

type PathEntry = { path: string; stat: BigIntStats };

export function openCodePathKey(identity: OpenCodePathIdentity): string {
  return JSON.stringify([
    identity.path,
    identity.kind,
    identity.device,
    identity.inode,
    identity.mode,
    identity.birthtimeNs,
  ]);
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function identityFor(entry: PathEntry): OpenCodePathIdentity {
  const { stat } = entry;
  return Object.freeze({
    path: entry.path,
    kind: stat.isDirectory() ? "directory" : "file",
    device: String(stat.dev),
    inode: String(stat.ino),
    mode: Number(stat.mode),
    birthtimeNs: stat.birthtimeNs > 0n ? String(stat.birthtimeNs) : null,
  });
}

function samePhysicalFile(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.birthtimeNs === right.birthtimeNs &&
    (!left.isFile() || right.nlink === 1n)
  );
}

function samplePath(
  name: string,
  reason: OpenCodeBindingReason,
): {
  entries: PathEntry[];
  leaf: PathEntry | null;
} {
  if (
    !path.isAbsolute(name) ||
    name !== path.normalize(name) ||
    (name !== "/" && name.endsWith("/")) ||
    name.includes("\0")
  ) {
    throw new OpenCodeBindingError(reason);
  }
  const entries: PathEntry[] = [];
  const parts = name.split("/").filter(Boolean);
  let current = "/";
  for (let index = 0; index <= parts.length; index++) {
    let stat: BigIntStats;
    try {
      stat = lstatSync(current, { bigint: true });
    } catch (error) {
      if (isMissing(error)) return { entries, leaf: null };
      throw error;
    }
    const last = index === parts.length;
    if (stat.ino <= 0n || (!stat.isDirectory() && !(last && stat.isFile() && stat.nlink === 1n))) {
      throw new OpenCodeBindingError(reason);
    }
    entries.push({ path: current, stat });
    if (!last) current = path.join(current, parts[index]!);
  }
  return { entries, leaf: entries.at(-1)! };
}

function sameSample(left: PathEntry[], right: PathEntry[]): boolean {
  return (
    left.length === right.length &&
    left.every((entry, index) => {
      const next = right[index]!;
      return entry.path === next.path && samePhysicalFile(entry.stat, next.stat);
    })
  );
}

function sameFileBytes(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs
  );
}

export function inspectOpenCodePath<Value>(
  name: string,
  reason: OpenCodeBindingReason,
  read?: (fd: number, stat: BigIntStats) => Value,
): { identity: OpenCodePathIdentity; value: Value | undefined } | null {
  try {
    const initial = samplePath(name, reason);
    if (!initial.leaf) {
      const final = samplePath(name, reason);
      if (final.leaf || !sameSample(initial.entries, final.entries)) {
        throw new OpenCodeBindingError(reason);
      }
      return null;
    }
    const { stat } = initial.leaf;
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const fd = openSync(name, stat.isDirectory() ? flags | constants.O_DIRECTORY : flags);
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (
        !samePhysicalFile(stat, opened) ||
        realpathSync.native(name) !== name ||
        (read && (!opened.isFile() || !sameFileBytes(stat, opened)))
      ) {
        throw new OpenCodeBindingError(reason);
      }
      const value = read?.(fd, opened);
      const final = samplePath(name, reason);
      if (
        !final.leaf ||
        !sameSample(initial.entries, final.entries) ||
        realpathSync.native(name) !== name ||
        (read &&
          (!sameFileBytes(opened, fstatSync(fd, { bigint: true })) ||
            !sameFileBytes(opened, final.leaf.stat)))
      ) {
        throw new OpenCodeBindingError(reason);
      }
      return { identity: identityFor(initial.leaf), value };
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new OpenCodeBindingError(reason);
  }
}

export function readOpenCodeFile(fd: number, size: bigint, limit: number): Buffer {
  if (size > BigInt(limit)) throw new OpenCodeBindingError("configuration-unverified");
  const bytes = Buffer.alloc(Number(size));
  let offset = 0;
  while (offset < bytes.length) {
    const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
    if (!read) throw new OpenCodeBindingError("configuration-unverified");
    offset += read;
  }
  return bytes;
}

export type OpenCodePhysicalDatabase = Readonly<{
  parent: OpenCodePathIdentity;
  file: OpenCodePathIdentity | null;
}>;

export function observeOpenCodeDatabase(name: string): OpenCodePhysicalDatabase {
  const reason = "physical-target-unverified";
  const directory = path.dirname(name);
  const parent = inspectOpenCodePath(directory, reason)?.identity;
  if (parent?.kind !== "directory") throw new OpenCodeBindingError(reason);
  const database = inspectOpenCodePath(name, reason)?.identity ?? null;
  if (database && database.kind !== "file") throw new OpenCodeBindingError(reason);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const sidecar = inspectOpenCodePath(name + suffix, reason)?.identity;
    if (sidecar && (!database || sidecar.kind !== "file")) {
      throw new OpenCodeBindingError(reason);
    }
  }
  const observedParent = inspectOpenCodePath(directory, reason)?.identity;
  const observedDatabase = inspectOpenCodePath(name, reason)?.identity;
  if (
    !observedParent ||
    openCodePathKey(parent) !== openCodePathKey(observedParent) ||
    (database
      ? !observedDatabase || openCodePathKey(database) !== openCodePathKey(observedDatabase)
      : observedDatabase)
  ) {
    throw new OpenCodeBindingError(reason);
  }
  return Object.freeze({ parent, file: database });
}

import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { BigIntStats } from "node:fs";
import { lstat } from "node:fs/promises";
import { isReparseOrSymlink } from "../../native-files";
import { lexicalPathIdentity, pathIdentity } from "../../paths";
import { transcriptOpenError } from "../../session-history-errors";
import {
  fingerprintSessionLog,
  isSessionLogRepacked,
  isSessionLogVersion,
  openSessionLog,
  sessionLogIdentity,
  type SessionLogSnapshot,
} from "../../session-log-reader";
import { currentTask } from "../../task-executor";
import { codexRollouts, COMPRESSED_ROLLOUT, isCompressedRollout } from "./codex-rollout-files";

export function codexRolloutPath(file: string) {
  const compressed = isCompressedRollout(file);
  const logicalPath = compressed ? file.slice(0, -COMPRESSED_ROLLOUT.length) : file;
  // The plain file can vanish on compression, so keep the indexed spelling stable.
  return { logicalPath: lexicalPathIdentity(logicalPath), compressed };
}

export interface CodexRolloutProof {
  file: string;
  storage: BigIntStats;
  length: number;
  fingerprint: string;
}

async function storageVersion(file: string): Promise<BigIntStats> {
  try {
    const stat = await lstat(file, { bigint: true });
    if (!stat.isFile() || isReparseOrSymlink(file, stat)) throw new Error("Unsafe rollout");
    return stat;
  } catch (error) {
    throw transcriptOpenError(error);
  }
}

export function sameRolloutStorage(first: CodexRolloutProof, second: CodexRolloutProof): boolean {
  return (
    pathIdentity(first.file) === pathIdentity(second.file) &&
    sessionLogIdentity(first.storage) === sessionLogIdentity(second.storage) &&
    first.storage.birthtimeNs === second.storage.birthtimeNs
  );
}

export function sameRolloutVersion(first: CodexRolloutProof, second: CodexRolloutProof): boolean {
  return (
    sameRolloutStorage(first, second) &&
    first.storage.size === second.storage.size &&
    first.storage.mtimeNs === second.storage.mtimeNs &&
    first.storage.ctimeNs === second.storage.ctimeNs
  );
}

async function fingerprint(log: SessionLogSnapshot, length: number): Promise<string> {
  const witness = fingerprintSessionLog(length);
  let range = witness.next();
  while (!range.done) {
    currentTask()?.checkpoint();
    const { count, position } = range.value;
    const sample = Buffer.allocUnsafe(count);
    let offset = 0;
    while (offset < count) {
      const { bytesRead } = await log.readCurrent(
        sample,
        offset,
        count - offset,
        position + offset,
      );
      if (!bytesRead) throw new Error(REMOTE_ERROR_CODES.historyReadFailed);
      offset += bytesRead;
    }
    range = witness.next(sample);
  }
  return range.value;
}

async function readProof<T>(
  file: string,
  storage: BigIntStats,
  read: (log: SessionLogSnapshot) => Promise<T>,
): Promise<T> {
  const task = currentTask();
  task?.checkpoint();
  const plain = await codexRollouts.plain(file, task?.signal);
  const log = await openSessionLog(plain);
  try {
    const value = await read(log);
    // A concurrent write here proves only that this sample did not complete.
    if (!(await isSessionLogVersion(file, storage)))
      throw new Error(REMOTE_ERROR_CODES.historyReadFailed);
    task?.checkpoint();
    return value;
  } finally {
    await log.close();
  }
}

export async function readCodexRolloutProof(
  file: string,
  previous?: CodexRolloutProof,
): Promise<CodexRolloutProof> {
  const storage = await storageVersion(file);
  if (previous && sameRolloutVersion(previous, { ...previous, file, storage })) return previous;
  return readProof(file, storage, async (log) => {
    const length = Number(log.opened.size);
    if (!Number.isSafeInteger(length)) throw new Error("TRANSCRIPT_UNREADABLE");
    return { file, storage, length, fingerprint: await fingerprint(log, length) };
  });
}

export async function continuesCodexRollout(
  first: CodexRolloutProof,
  next: CodexRolloutProof,
): Promise<boolean> {
  if (next.length < first.length) return false;
  if (
    !sameRolloutStorage(first, next) &&
    !isSessionLogRepacked(codexRolloutPath(first.file), codexRolloutPath(next.file))
  )
    return false;
  const prefix =
    first.length === next.length
      ? next.fingerprint
      : await readProof(next.file, next.storage, (log) => fingerprint(log, first.length));
  return first.fingerprint === prefix;
}

import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat } from "node:fs/promises";
import { isReparseOrSymlink } from "../../native-files";
import { lexicalPathIdentity, pathIdentity } from "../../paths";
import { TranscriptPathChangedError, transcriptOpenError } from "../../session-history-errors";
import {
  isSessionLogVersion,
  openSessionLog,
  sessionLogFingerprintRanges,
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
  const hash = createHash("sha256");
  for (const { count, position } of sessionLogFingerprintRanges(length)) {
    currentTask()?.checkpoint();
    const sample = Buffer.allocUnsafe(count);
    let offset = 0;
    while (offset < count) {
      const { bytesRead } = await log.readCurrent(
        sample,
        offset,
        count - offset,
        position + offset,
      );
      if (!bytesRead) throw new TranscriptPathChangedError();
      offset += bytesRead;
    }
    hash.update(sample);
  }
  return hash.digest("hex");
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
    if (!(await isSessionLogVersion(file, storage))) throw new TranscriptPathChangedError();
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
  if (sameRolloutStorage(first, next)) {
    if (first.length === next.length) return first.fingerprint === next.fingerprint;
    return (
      first.length < next.length &&
      first.fingerprint ===
        (await readProof(next.file, next.storage, (log) => fingerprint(log, first.length)))
    );
  }
  const before = codexRolloutPath(first.file),
    after = codexRolloutPath(next.file);
  return (
    before.logicalPath === after.logicalPath &&
    before.compressed !== after.compressed &&
    first.length === next.length &&
    first.fingerprint === next.fingerprint
  );
}

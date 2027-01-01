import { AsyncLocalStorage } from "node:async_hooks";
import { constants, lstatSync, openSync, statSync, type BigIntStats } from "node:fs";
import { isFile } from "../files";
import { lexicalPathIdentity } from "../paths";

export type ClaudeSourceObservation = {
  file: string;
  stat(location: "path" | "descriptor", stat: BigIntStats): void;
  pathFailed(error: unknown): void;
  opening(stat: BigIntStats, prefix: Buffer): boolean;
};

type BoundPath = { sources: ClaudeSourceObservation[]; sampled: boolean };
const lookup = new AsyncLocalStorage<Map<string, BoundPath>>();

/** Ownership discovery can disprove a bound source, but cannot establish one. */
export function withClaudeSourceObservation<T>(
  sources: ClaudeSourceObservation[],
  read: () => T,
): T {
  if (sources.length === 0) return read();
  const paths = new Map<string, BoundPath>();
  for (const source of sources) {
    const key = lexicalPathIdentity(source.file);
    const path = paths.get(key);
    if (path) path.sources.push(source);
    else paths.set(key, { sources: [source], sampled: false });
  }
  return lookup.run(paths, () => {
    try {
      return read();
    } finally {
      // Directory discovery skips missing files and links before any transcript read.
      for (const { sources, sampled } of paths.values()) {
        if (sampled) continue;
        const { file } = sources[0]!;
        try {
          sampleClaudeTranscriptPath(file, () => lstatSync(file, { bigint: true }));
        } catch {
          // Keep the reader's original result or ownership error.
        }
      }
    }
  });
}

function publishPathFailure(entry: BoundPath, error: unknown): void {
  entry.sampled = true;
  for (const source of entry.sources) source.pathFailed(error);
}

function sampleBoundPath(entry: BoundPath, read: () => BigIntStats): BigIntStats {
  entry.sampled = true;
  let stat: BigIntStats;
  try {
    stat = read();
  } catch (error) {
    publishPathFailure(entry, error);
    throw error;
  }
  for (const source of entry.sources) source.stat("path", stat);
  return stat;
}

export function sampleClaudeTranscriptPath(file: string, read: () => BigIntStats): BigIntStats {
  const entry = lookup.getStore()?.get(lexicalPathIdentity(file));
  return entry ? sampleBoundPath(entry, read) : read();
}

export function isObservedClaudeTranscriptFile(file: string): boolean {
  const entry = lookup.getStore()?.get(lexicalPathIdentity(file));
  if (!entry) return isFile(file);
  try {
    return sampleBoundPath(entry, () => statSync(file, { bigint: true })).isFile();
  } catch {
    return false;
  }
}

export function openObservedClaudeTranscript(file: string): number {
  try {
    return openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    const entry = lookup.getStore()?.get(lexicalPathIdentity(file));
    // The pathname may disappear after the last stat but before the descriptor opens.
    if (entry) publishPathFailure(entry, error);
    throw error;
  }
}

export function observeClaudeTranscriptDescriptor(file: string, stat: BigIntStats): void {
  const entry = lookup.getStore()?.get(lexicalPathIdentity(file));
  if (!entry) return;
  for (const source of entry.sources) source.stat("descriptor", stat);
}

export const CLAUDE_SOURCE_HEAD_BYTES = 16 * 1024;

/** Keep pieces from a single descriptor read sequence; never combine independent samples. */
export function observeClaudeTranscriptOpening(file: string, stat: BigIntStats) {
  const entry = lookup.getStore()?.get(lexicalPathIdentity(file));
  if (!entry) return;
  let pending = entry.sources;
  const observe = (bytes: Buffer) =>
    (pending = pending.filter((source) => !source.opening(stat, bytes)));
  let prefix: Buffer | undefined;
  let filled = 0;
  return (position: number, bytes: Buffer) => {
    if (
      !pending.length ||
      position !== filled ||
      filled >= CLAUDE_SOURCE_HEAD_BYTES ||
      !bytes.length
    )
      return;
    if (!prefix && bytes.length >= CLAUDE_SOURCE_HEAD_BYTES) {
      filled = CLAUDE_SOURCE_HEAD_BYTES;
      observe(bytes.subarray(0, filled));
      return;
    }
    prefix ??= Buffer.allocUnsafe(CLAUDE_SOURCE_HEAD_BYTES);
    filled += bytes.copy(prefix, filled, 0, CLAUDE_SOURCE_HEAD_BYTES - filled);
    observe(prefix.subarray(0, filled));
  };
}

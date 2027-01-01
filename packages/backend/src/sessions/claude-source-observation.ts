import { AsyncLocalStorage } from "node:async_hooks";
import { constants, lstatSync, openSync, statSync, type BigIntStats } from "node:fs";
import { isFile } from "../files";
import { lexicalPathIdentity } from "../paths";
import type { SessionLogObserver } from "../session-log-reader";

type ObservePageBytes = (position: number, bytes: Buffer) => void;

export type ClaudeSourceObservation = {
  owner: object;
  key: string;
  file: string;
  order: number;
  asyncObserver(): SessionLogObserver;
  stat(location: "path" | "descriptor", stat: BigIntStats | undefined): void;
  pathFailed(error: unknown): void;
  opening(stat: BigIntStats, prefix: Buffer): boolean;
  capturePageByteObserver(stat: BigIntStats): ObservePageBytes | undefined;
};

type BoundSource = { source: ClaudeSourceObservation; sampled: boolean };
type BoundPath = readonly BoundSource[];
const lookup = new AsyncLocalStorage<Map<string, BoundPath>>();

/** Ownership discovery can disprove a bound source, but cannot establish one. */
export function withClaudeSourceObservation<T>(
  sources: ClaudeSourceObservation[],
  read: () => T,
  sampleUnseen = true,
): T {
  if (!sources.length) return read();
  const paths = new Map(lookup.getStore());
  const captured = [...paths.values()].flat();
  const added: BoundSource[] = [];
  for (const source of sources) {
    if (
      captured.some(({ source: prior }) => prior.owner === source.owner && prior.key === source.key)
    )
      continue;
    const key = lexicalPathIdentity(source.file);
    const bound = { source, sampled: false };
    paths.set(key, [...(paths.get(key) ?? []), bound]);
    captured.push(bound);
    added.push(bound);
  }
  if (!added.length) return read();
  return lookup.run(paths, () => {
    try {
      return read();
    } finally {
      if (sampleUnseen)
        for (const {
          source: { file },
          sampled,
        } of added) {
          if (sampled) continue;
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
  for (const bound of entry) {
    bound.sampled = true;
    bound.source.pathFailed(error);
  }
}

function sampleBoundPath<T extends BigIntStats | undefined>(entry: BoundPath, read: () => T): T {
  let stat: T;
  try {
    stat = read();
  } catch (error) {
    publishPathFailure(entry, error);
    throw error;
  }
  for (const bound of entry) {
    bound.sampled = true;
    bound.source.stat("path", stat);
  }
  return stat;
}

export function sampleClaudeTranscriptPath<T extends BigIntStats | undefined>(
  file: string,
  read: () => T,
): T {
  const entry = lookup.getStore()?.get(lexicalPathIdentity(file));
  return entry ? sampleBoundPath(entry, read) : read();
}

export function claudeObservedHistoryVersion(
  id: string,
  indexed: unknown,
  identity: unknown[],
  file: string,
): string {
  const stat = sampleClaudeTranscriptPath(file, () => lstatSync(file, { bigint: true }));
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("invalid-Claude-transcript");
  return JSON.stringify([
    id,
    indexed,
    identity,
    file,
    ...[stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String),
  ]);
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
  for (const { source } of entry) source.stat("descriptor", stat);
}

/** One physical sample can prove a contradiction in several independent bound scopes. */
export function observeClaudeTranscriptLog(file: string): SessionLogObserver | undefined {
  const sources = lookup.getStore()?.get(lexicalPathIdentity(file));
  if (!sources?.length) return;
  const observers = sources
    .map(({ source }) => source)
    .sort((a, b) => a.order - b.order)
    .map((source) => source.asyncObserver());
  return {
    sample(location, read) {
      // Use one global acquisition order when readers share more than one slot.
      const sample = observers.reduceRight(
        (next, observer) => () => observer.sample(location, next),
        read,
      );
      return sample();
    },
    assertCurrent() {},
    observeOpeningBytes(position, prefix) {
      for (const observer of observers) observer.observeOpeningBytes(position, prefix);
    },
    capturePageByteObserver() {
      return combinePageByteObservers(
        observers.map((observer) => observer.capturePageByteObserver?.()),
      );
    },
  };
}

export const CLAUDE_SOURCE_HEAD_BYTES = 16 * 1024;

function combinePageByteObservers(
  observers: (ObservePageBytes | undefined)[],
): ObservePageBytes | undefined {
  const listeners = observers.filter((observer) => observer !== undefined);
  if (!listeners.length) return;
  return (position, bytes) => {
    for (const observe of listeners) observe(position, bytes);
  };
}

/** Attribute each physical chunk to the source captured for this descriptor. */
export function observeClaudeTranscriptBytes(file: string, stat: BigIntStats, start: number) {
  const entry = lookup.getStore()?.get(lexicalPathIdentity(file));
  if (!entry) return;
  const sources = entry.map(({ source }) => source);
  const compare = combinePageByteObservers(
    sources.map((source) => source.capturePageByteObserver(stat)),
  );
  let pending = start === 0 ? sources : [];
  const observeOpening = (bytes: Buffer) =>
    (pending = pending.filter((source) => !source.opening(stat, bytes)));
  let prefix: Buffer | undefined;
  let filled = 0;
  return (position: number, bytes: Buffer) => {
    if (!bytes.length) return;
    // Complete the opening from this read sequence before comparing any other bytes.
    if (pending.length && position === filled && filled < CLAUDE_SOURCE_HEAD_BYTES) {
      if (!prefix && bytes.length >= CLAUDE_SOURCE_HEAD_BYTES) {
        filled = CLAUDE_SOURCE_HEAD_BYTES;
        observeOpening(bytes.subarray(0, filled));
      } else {
        prefix ??= Buffer.allocUnsafe(CLAUDE_SOURCE_HEAD_BYTES);
        filled += bytes.copy(prefix, filled, 0, CLAUDE_SOURCE_HEAD_BYTES - filled);
        observeOpening(prefix.subarray(0, filled));
      }
    }
    compare?.(position, bytes);
  };
}

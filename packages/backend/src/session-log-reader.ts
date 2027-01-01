import { createHash } from "node:crypto";
import { constants, type BigIntStats, type Stats } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { isReparseOrSymlink } from "./native-files";

export const SESSION_LOG_BLOCK_BYTES = 64 * 1024;
const MAX_CACHED_LOGS = 8;
const LOG_IDLE_MS = 1_000;
const MAX_LOG_BLOCKS = (4 * 1024 * 1024) / SESSION_LOG_BLOCK_BYTES;
const APPEND_PROBE_BYTES = 1024;
export const SESSION_LOG_APPEND_PROBE_BUDGET = 2 * APPEND_PROBE_BYTES;

type Block = { position: number; bytes: Buffer };
type ObserveLogRead = (position: number, bytes: Buffer) => void;
/** The generation object belongs to an open descriptor; its metadata stamp can recur. */
export type SessionLogGeneration = { fileVersion: string; stat: BigIntStats };
type Version = {
  stat: BigIntStats;
  generation: SessionLogGeneration;
  reuse: object;
  blocks: Map<number, Block>;
  ready: Promise<void>;
  reads: Map<string, Promise<Buffer>>;
  discardedBlocks: Set<number>;
  first?: Block;
  last?: Block;
};

export type SessionLogObserver = {
  sample(
    location: "path" | "open" | "descriptor",
    read: () => Promise<BigIntStats>,
  ): Promise<BigIntStats>;
  assertCurrent(): void;
  observeOpeningBytes(position: number, prefix: Buffer): void;
  observeContentConflict?(): void;
  capturePageByteObserver?(): ObserveLogRead | undefined;
};

type GenerationObservation = { generation: SessionLogGeneration; observed: BigIntStats };

export interface SessionLogSnapshot {
  readonly opened: BigIntStats;
  bytesCurrent(): boolean;
  invalidateBytes(): void;
  generation(): Promise<SessionLogGeneration>;
  currentGeneration(): Promise<SessionLogGeneration | undefined>;
  observeGeneration(): Promise<GenerationObservation | undefined>;
  pathStat(): Promise<BigIntStats>;
  stat(): Promise<Stats>;
  stat(options: { bigint: true }): Promise<BigIntStats>;
  /** The callback receives only physical bytes read by this caller, in file coordinates. */
  read(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
    observeRead?: ObserveLogRead,
  ): Promise<{ bytesRead: number }>;
  readCurrent(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
    observeOpening?: (bytesRead: number) => void,
  ): Promise<{ bytesRead: number }>;
  observeOpeningBytes?(position: number, prefix: Buffer): void;
  compareCachedRead(): ObserveLogRead;
  close(): Promise<void>;
}

export function sessionLogIdentity(stat: BigIntStats): string {
  return process.platform === "win32" && !stat.ino
    ? `${stat.dev}:${stat.birthtimeNs}`
    : `${stat.dev}:${stat.ino}`;
}

/** Bounded samples of a logical transcript, ending at the previous EOF on append. */
export function sessionLogFingerprintRanges(length: number) {
  const count = Math.min(length, 4096);
  const samples = Math.min(8, Math.ceil(length / 4096));
  return Array.from({ length: samples }, (_, index) => ({
    count,
    position: samples === 1 ? 0 : Math.floor(((length - count) * index) / (samples - 1)),
  }));
}

export type SessionLogRollout = { logicalPath: string; compressed: boolean };

/** The idle compressor changes storage, while preserving the logical byte addresses. */
export function isSessionLogRepacked(before?: SessionLogRollout, after?: SessionLogRollout) {
  return (
    before !== undefined &&
    after !== undefined &&
    before.logicalPath === after.logicalPath &&
    before.compressed !== after.compressed
  );
}

/** The same logical prefix witness backs both retained cursors and source scopes. */
export function* fingerprintSessionLog(
  length: number,
  fresh = false,
): Generator<{ count: number; position: number; fresh: boolean }, string, Buffer> {
  const hash = createHash("sha256");
  for (const range of sessionLogFingerprintRanges(length)) hash.update(yield { ...range, fresh });
  return hash.digest("hex");
}

export function sameSessionLogSource(first: BigIntStats, next: BigIntStats): boolean {
  return (
    sessionLogIdentity(first) === sessionLogIdentity(next) && first.birthtimeNs === next.birthtimeNs
  );
}

function sameVersion(first: BigIntStats, next: BigIntStats): boolean {
  return (
    first.birthtimeNs === next.birthtimeNs &&
    first.size === next.size &&
    first.mtimeNs === next.mtimeNs &&
    first.ctimeNs === next.ctimeNs
  );
}

export function sameSessionLogVersion(first: BigIntStats, next: BigIntStats): boolean {
  return sameSessionLogSource(first, next) && sameVersion(first, next);
}

export class UnsafeSessionLogPath extends Error {}

async function logStat(file: string, observer?: SessionLogObserver): Promise<BigIntStats> {
  const read = async () => {
    const info = await lstat(file, { bigint: true });
    if (!info.isFile() || isReparseOrSymlink(file, info))
      throw new UnsafeSessionLogPath("unsafe transcript source");
    return info;
  };
  return observer ? observer.sample("path", read) : read();
}

export async function isSessionLogVersion(file: string, version: BigIntStats): Promise<boolean> {
  return sameSessionLogVersion(version, await logStat(file));
}

async function readBytes(
  fd: FileHandle,
  position: number,
  length: number,
  observer?: SessionLogObserver,
  observeRead?: ObserveLogRead,
): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await fd.read(bytes, filled, length - filled, position + filled);
    if (!bytesRead) break;
    const start = filled;
    filled += bytesRead;
    if (position === 0) observer?.observeOpeningBytes(position, bytes.subarray(0, filled));
    observeRead?.(position + start, bytes.subarray(start, filled));
  }
  return bytes.subarray(0, filled);
}

type ByteEpochs = { version: object; reuse: object };

function captureByteUse(epochs: ByteEpochs) {
  const version = epochs.version;
  let reused: object | undefined;
  return {
    current: () => version === epochs.version && (reused === undefined || reused === epochs.reuse),
    reuse(epoch: object) {
      reused ??= epoch;
    },
  };
}

/** Cached bytes belong to this path and an open descriptor, which pins the inode. */
class SessionLog {
  users = 0;
  cached = false;
  #fd?: Promise<FileHandle>;
  #idle?: NodeJS.Timeout;
  #version?: Version;
  #epochs: ByteEpochs = { version: {}, reuse: {} };

  constructor(
    readonly id: string,
    readonly cacheKey?: string,
  ) {}

  matchesGeneration(generation: SessionLogGeneration, stat: BigIntStats): boolean {
    return this.#version?.generation === generation && sameVersion(generation.stat, stat);
  }

  invalidateVersion(): void {
    this.#epochs.version = {};
    this.#epochs.reuse = {};
    this.#version?.blocks.clear();
    this.#version?.reads.clear();
    this.#version = undefined;
  }

  async acquire(
    file: string,
    info: BigIntStats,
    observer?: SessionLogObserver,
  ): Promise<SessionLogSnapshot> {
    clearTimeout(this.#idle);
    this.users++;
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      if (--this.users) return;
      if (!this.cached) return this.#close();
      this.#idle = setTimeout(() => void this.dropCache(), LOG_IDLE_MS).unref();
    };
    try {
      const handle = () =>
        (this.#fd ??= open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)));
      const opening = async () => (await handle()).stat({ bigint: true });
      const opened = await (observer ? observer.sample("open", opening) : opening());
      const fd = await handle();
      const descriptorStat = () => {
        const take = () => fd.stat({ bigint: true });
        return observer ? observer.sample("descriptor", take) : take();
      };
      const pathStat = () => logStat(file, observer);
      observer?.assertCurrent();
      if (!opened.isFile() || !sameSessionLogSource(info, opened))
        throw new Error("transcript replaced while opening");
      const byteUse = captureByteUse(this.#epochs);
      const bytesCurrent = byteUse.current;
      const observePageBytes = observer?.capturePageByteObserver?.();
      const version = this.#select(fd, opened, observer, observePageBytes);
      const stat = (options?: { bigint: true }) => (options ? descriptorStat() : fd.stat());
      const observeGeneration = async () => {
        await version.ready;
        const current = await pathStat();
        observer?.assertCurrent();
        if (!bytesCurrent() || !sameSessionLogSource(opened, current)) return;
        const selected = this.#select(fd, current, observer, observePageBytes);
        await selected.ready;
        // Keep the actual post-probe sample, even when it differs.
        const observed = selected === version ? current : await pathStat();
        return { generation: selected.generation, observed };
      };
      return {
        opened,
        bytesCurrent,
        invalidateBytes: () => this.invalidateVersion(),
        generation: async () => {
          await version.ready;
          return version.generation;
        },
        currentGeneration: async () => {
          const result = await observeGeneration();
          if (result && sameSessionLogVersion(result.generation.stat, result.observed))
            return result.generation;
        },
        observeGeneration,
        pathStat,
        stat: stat as SessionLogSnapshot["stat"],
        read: async (buffer, offset, length, position, observeRead) => {
          if (released) throw new Error("transcript read after close");
          await version.ready;
          const observePhysical =
            observeRead && observePageBytes
              ? (position: number, bytes: Buffer) => {
                  observePageBytes(position, bytes);
                  observeRead(position, bytes);
                }
              : (observePageBytes ?? observeRead);
          let filled = 0;
          while (filled < length) {
            const at = position + filled;
            const count = Math.min(
              length - filled,
              SESSION_LOG_BLOCK_BYTES - (at % SESSION_LOG_BLOCK_BYTES),
            );
            const part = await this.#block(
              fd,
              version,
              at,
              count,
              observer,
              () => byteUse.reuse(version.reuse),
              observePhysical,
            );
            part.copy(buffer, offset + filled);
            filled += part.length;
            if (part.length < count) break;
          }
          return { bytesRead: filled };
        },
        readCurrent: async (buffer, offset, length, position, observeOpening) => {
          if (released) throw new Error("transcript read after close");
          const result = await fd.read(buffer, offset, length, position);
          if (result.bytesRead) {
            observeOpening?.(result.bytesRead);
            observePageBytes?.(position, buffer.subarray(offset, offset + result.bytesRead));
          }
          return result;
        },
        observeOpeningBytes:
          observer && ((position, prefix) => observer.observeOpeningBytes(position, prefix)),
        compareCachedRead: () => {
          const compared = this.#version;
          return (position, bytes) => {
            if (compared && this.#version === compared)
              this.#discardDisprovedBlocks(compared, position, bytes);
          };
        },
        close: release,
      };
    } catch (error) {
      await this.dropCache();
      await release();
      throw error;
    }
  }

  async dropCache(): Promise<void> {
    this.cached = false;
    this.#version?.blocks.clear();
    if (this.cacheKey && cached.get(this.cacheKey) === this) cached.delete(this.cacheKey);
    if (!this.users) await this.#close();
  }

  async #close(): Promise<void> {
    clearTimeout(this.#idle);
    if (this.cacheKey && active.get(this.cacheKey) === this) active.delete(this.cacheKey);
    const handle = this.#fd;
    this.#fd = undefined;
    this.#version = undefined;
    await handle?.then((fd) => fd.close()).catch(() => {});
  }

  #select(
    fd: FileHandle,
    stat: BigIntStats,
    observer?: SessionLogObserver,
    observePageBytes?: ObserveLogRead,
  ): Version {
    const previous = this.#version;
    if (previous && sameVersion(previous.stat, stat)) return previous;
    // A snapshot's file version can be checked after the byte reader is evicted.
    const fileVersion = `${this.id}:${stat.birthtimeNs}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    const version: Version = {
      stat,
      generation: { fileVersion, stat },
      reuse: this.#epochs.reuse,
      blocks: new Map(),
      reads: new Map(),
      discardedBlocks: new Set(),
      ready: Promise.resolve(),
    };
    if (previous && stat.ctimeNs < previous.stat.ctimeNs) return version;
    this.#version = version;
    if (
      previous &&
      stat.birthtimeNs === previous.stat.birthtimeNs &&
      stat.size > previous.stat.size
    ) {
      version.ready = (async () => {
        await previous.ready;
        // An in-place append can retain bytes after checking the old head and tail.
        const { first, last } = previous;
        if (!first || !last) return;
        const compareProbe =
          (expected: Block): ObserveLogRead =>
          (position, bytes) => {
            observePageBytes?.(position, bytes);
            const offset = position - expected.position;
            if (!bytes.equals(expected.bytes.subarray(offset, offset + bytes.length)))
              observer?.observeContentConflict?.();
          };
        const [headNow, tailNow] = await Promise.all([
          readBytes(fd, first.position, first.bytes.length, observer, compareProbe(first)),
          readBytes(fd, last.position, last.bytes.length, observer, compareProbe(last)),
        ]);
        if (first.bytes.equals(headNow) && last.bytes.equals(tailNow)) {
          version.first = first;
          version.last = last;
          if (this.cached && this.#version === version)
            for (const [key, block] of previous.blocks) version.blocks.set(key, block);
        }
      })().catch(() => {
        version.blocks.clear();
      });
    }
    return version;
  }

  // A newly started physical read can disprove a cached range. Its callback
  // must never touch a replacement version selected while it was in flight.
  #discardDisprovedBlocks(version: Version, position: number, sampled: Buffer): void {
    for (const [key, block] of version.blocks) {
      const start = Math.max(position, block.position);
      const end = Math.min(position + sampled.length, block.position + block.bytes.length);
      if (end <= start) continue;
      if (
        sampled
          .subarray(start - position, end - position)
          .equals(block.bytes.subarray(start - block.position, end - block.position))
      )
        continue;
      version.discardedBlocks.add(key);
      version.blocks.delete(key);
    }
  }

  async #block(
    fd: FileHandle,
    version: Version,
    position: number,
    length: number,
    observer: SessionLogObserver | undefined,
    reuse: () => void,
    observeRead?: ObserveLogRead,
  ): Promise<Buffer> {
    // Appends racing this read can be observed by its caller, but never seed
    // this version with bytes that weren't in its opening snapshot.
    if (version.reuse !== this.#epochs.reuse || BigInt(position + length) > version.stat.size)
      return readBytes(fd, position, length, observer, observeRead);
    const key = Math.floor(position / SESSION_LOG_BLOCK_BYTES);
    if (version.discardedBlocks.has(key))
      return readBytes(fd, position, length, observer, observeRead);
    const cached = version.blocks.get(key);
    if (cached && cached.position <= position) {
      const index = position - cached.position;
      if (index + length <= cached.bytes.length) {
        reuse();
        return cached.bytes.subarray(index, index + length);
      }
    }
    const request = `${position}:${length}`;
    const active = version.reads.get(request);
    if (active) {
      reuse();
      return active;
    }
    const loading = (async () => {
      const retained = cached?.position === position ? cached.bytes : undefined;
      if (retained) reuse();
      const bytes = retained
        ? Buffer.concat([
            retained,
            await readBytes(
              fd,
              position + retained.length,
              length - retained.length,
              observer,
              observeRead,
            ),
          ])
        : await readBytes(fd, position, length, observer, observeRead);
      if (
        bytes.length === length &&
        this.#version === version &&
        version.reuse === this.#epochs.reuse
      ) {
        if (!version.first || position < version.first.position)
          version.first = { position, bytes: Buffer.from(bytes.subarray(0, APPEND_PROBE_BYTES)) };
        const end = position + bytes.length;
        if (!version.last || end > version.last.position + version.last.bytes.length) {
          const tail = Buffer.from(bytes.subarray(-APPEND_PROBE_BYTES));
          version.last = { position: end - tail.length, bytes: tail };
        }
        if (this.cached && !version.discardedBlocks.has(key)) {
          version.blocks.delete(key);
          if (version.blocks.size >= MAX_LOG_BLOCKS)
            version.blocks.delete(version.blocks.keys().next().value!);
          version.blocks.set(key, { position, bytes });
        }
      }
      return bytes;
    })();
    version.reads.set(request, loading);
    try {
      return await loading;
    } finally {
      if (version.reads.get(request) === loading) version.reads.delete(request);
    }
  }
}

const active = new Map<string, SessionLog>();
const cached = new Map<string, SessionLog>();
const sessionLogCacheKey = (file: string, identity: string) => JSON.stringify([file, identity]);

function canShareSessionLog(stat: BigIntStats): boolean {
  // Compatibility: Without an inode each reader needs its own descriptor.
  return stat.ino !== 0n;
}

export function invalidateSessionLogVersion(file: string, stat: BigIntStats): void {
  active.get(sessionLogCacheKey(file, sessionLogIdentity(stat)))?.invalidateVersion();
}

/** A path stat can confirm continuity only while the descriptor that witnessed it is open. */
export async function observeOpenSessionLogGeneration(
  file: string,
  generation: SessionLogGeneration,
  observer: SessionLogObserver,
): Promise<BigIntStats | undefined> {
  const stat = await logStat(file, observer);
  if (!canShareSessionLog(stat)) return;
  const reader = active.get(sessionLogCacheKey(file, sessionLogIdentity(stat)));
  if (reader?.matchesGeneration(generation, stat) && sameSessionLogSource(stat, generation.stat))
    return stat;
}

export async function openSessionLog(
  file: string,
  observer?: SessionLogObserver,
): Promise<SessionLogSnapshot> {
  const info = await logStat(file, observer);
  observer?.assertCurrent();
  const id = sessionLogIdentity(info);
  if (!canShareSessionLog(info)) return new SessionLog(id).acquire(file, info, observer);
  const key = sessionLogCacheKey(file, id);
  const reader = active.get(key) ?? new SessionLog(id, key);
  active.set(key, reader);
  cached.delete(key);
  if (cached.size >= MAX_CACHED_LOGS) void cached.values().next().value!.dropCache();
  reader.cached = true;
  cached.set(key, reader);
  return reader.acquire(file, info, observer);
}

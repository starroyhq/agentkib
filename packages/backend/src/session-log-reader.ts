import { createHash } from "node:crypto";
import { constants, type BigIntStats, type Stats } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { isReparseOrSymlink } from "./native-files";

export const SESSION_LOG_BLOCK_BYTES = 64 * 1024;
const MAX_CACHED_LOGS = 8;
const LOG_IDLE_MS = 1_000;
const MAX_LOG_BLOCKS = (4 * 1024 * 1024) / SESSION_LOG_BLOCK_BYTES;
const APPEND_PROBE_BYTES = 1024;

type Block = { position: number; bytes: Buffer };
/** The generation object belongs to an open descriptor; its metadata stamp can recur. */
export type SessionLogGeneration = { fileVersion: string; stat: BigIntStats };
type Version = {
  stat: BigIntStats;
  generation: SessionLogGeneration;
  blocks: Map<number, Block>;
  ready: Promise<void>;
  reads: Map<string, Promise<Buffer>>;
  first?: Block;
  last?: Block;
};

export interface SessionLogSnapshot {
  readonly opened: BigIntStats;
  generation(): Promise<SessionLogGeneration>;
  currentGeneration(): Promise<SessionLogGeneration | undefined>;
  stat(): Promise<Stats>;
  stat(options: { bigint: true }): Promise<BigIntStats>;
  read(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ bytesRead: number }>;
  readCurrent(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ bytesRead: number }>;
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

function sameVersion(first: BigIntStats, next: BigIntStats): boolean {
  return (
    first.birthtimeNs === next.birthtimeNs &&
    first.size === next.size &&
    first.mtimeNs === next.mtimeNs &&
    first.ctimeNs === next.ctimeNs
  );
}

async function logStat(file: string): Promise<BigIntStats> {
  const info = await lstat(file, { bigint: true });
  if (!info.isFile() || isReparseOrSymlink(file, info)) throw new Error("unsafe transcript source");
  return info;
}

export async function isSessionLogVersion(file: string, version: BigIntStats): Promise<boolean> {
  const current = await logStat(file);
  return (
    sessionLogIdentity(current) === sessionLogIdentity(version) && sameVersion(current, version)
  );
}

async function readBytes(fd: FileHandle, position: number, length: number): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await fd.read(bytes, filled, length - filled, position + filled);
    if (!bytesRead) break;
    filled += bytesRead;
  }
  return bytes.subarray(0, filled);
}

/** Cached bytes belong to this path and an open descriptor, which pins the inode. */
class SessionLog {
  users = 0;
  cached = false;
  #fd?: Promise<FileHandle>;
  #idle?: NodeJS.Timeout;
  #version?: Version;

  constructor(
    readonly id: string,
    readonly cacheKey?: string,
  ) {}

  matchesGeneration(generation: SessionLogGeneration, stat: BigIntStats): boolean {
    return this.#version?.generation === generation && sameVersion(generation.stat, stat);
  }

  async acquire(file: string): Promise<SessionLogSnapshot> {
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
      const fd = await (this.#fd ??= open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)));
      const opened = await fd.stat({ bigint: true });
      if (!opened.isFile() || sessionLogIdentity(opened) !== this.id)
        throw new Error("transcript replaced while opening");
      const version = this.#select(fd, opened);
      const stat = (options?: { bigint: true }) => (options ? fd.stat(options) : fd.stat());
      return {
        opened,
        generation: async () => {
          await version.ready;
          return version.generation;
        },
        currentGeneration: async () => {
          // An append witness reads from the descriptor. Check the path after it completes.
          await version.ready;
          const current = await logStat(file);
          if (sessionLogIdentity(current) !== this.id) return;
          const selected = this.#select(fd, current);
          await selected.ready;
          if (selected !== version && !(await isSessionLogVersion(file, current))) return;
          return selected.generation;
        },
        stat: stat as SessionLogSnapshot["stat"],
        read: async (buffer, offset, length, position) => {
          if (released) throw new Error("transcript read after close");
          await version.ready;
          let filled = 0;
          while (filled < length) {
            const at = position + filled;
            const count = Math.min(
              length - filled,
              SESSION_LOG_BLOCK_BYTES - (at % SESSION_LOG_BLOCK_BYTES),
            );
            const part = await this.#block(fd, version, at, count);
            part.copy(buffer, offset + filled);
            filled += part.length;
            if (part.length < count) break;
          }
          return { bytesRead: filled };
        },
        readCurrent: async (buffer, offset, length, position) => {
          if (released) throw new Error("transcript read after close");
          return fd.read(buffer, offset, length, position);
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

  #select(fd: FileHandle, stat: BigIntStats): Version {
    const previous = this.#version;
    if (previous && sameVersion(previous.stat, stat)) return previous;
    // A snapshot's file version can be checked after the byte reader is evicted.
    const fileVersion = `${this.id}:${stat.birthtimeNs}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    const version: Version = {
      stat,
      generation: { fileVersion, stat },
      blocks: new Map(),
      reads: new Map(),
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
        const [headNow, tailNow] = await Promise.all([
          readBytes(fd, first.position, first.bytes.length),
          readBytes(fd, last.position, last.bytes.length),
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

  async #block(
    fd: FileHandle,
    version: Version,
    position: number,
    length: number,
  ): Promise<Buffer> {
    // Appends racing this read can be observed by its caller, but never seed
    // this version with bytes that weren't in its opening snapshot.
    if (BigInt(position + length) > version.stat.size) return readBytes(fd, position, length);
    const key = Math.floor(position / SESSION_LOG_BLOCK_BYTES);
    const cached = version.blocks.get(key);
    if (cached && cached.position <= position) {
      const index = position - cached.position;
      if (index + length <= cached.bytes.length)
        return cached.bytes.subarray(index, index + length);
    }
    const request = `${position}:${length}`;
    const active = version.reads.get(request);
    if (active) return active;
    const loading = (async () => {
      const retained = cached?.position === position ? cached.bytes : undefined;
      const bytes = retained
        ? Buffer.concat([
            retained,
            await readBytes(fd, position + retained.length, length - retained.length),
          ])
        : await readBytes(fd, position, length);
      if (bytes.length === length && this.#version === version) {
        if (!version.first || position < version.first.position)
          version.first = { position, bytes: Buffer.from(bytes.subarray(0, APPEND_PROBE_BYTES)) };
        const end = position + bytes.length;
        if (!version.last || end > version.last.position + version.last.bytes.length) {
          const tail = Buffer.from(bytes.subarray(-APPEND_PROBE_BYTES));
          version.last = { position: end - tail.length, bytes: tail };
        }
        if (this.cached) {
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
      version.reads.delete(request);
    }
  }
}

const active = new Map<string, SessionLog>();
const cached = new Map<string, SessionLog>();
const sessionLogCacheKey = (file: string, identity: string) => JSON.stringify([file, identity]);

/** A path stat can confirm continuity only while the descriptor that witnessed it is open. */
export async function isOpenSessionLogGeneration(
  file: string,
  generation: SessionLogGeneration,
): Promise<boolean> {
  const stat = await logStat(file);
  if (!stat.ino) return false;
  const reader = active.get(sessionLogCacheKey(file, sessionLogIdentity(stat)));
  return reader?.matchesGeneration(generation, stat) ?? false;
}

export async function openSessionLog(file: string): Promise<SessionLogSnapshot> {
  const info = await logStat(file);
  const id = sessionLogIdentity(info);
  // Compatibility: Without an inode each reader needs its own descriptor.
  if (!info.ino) return new SessionLog(id).acquire(file);
  const key = sessionLogCacheKey(file, id);
  const reader = active.get(key) ?? new SessionLog(id, key);
  active.set(key, reader);
  cached.delete(key);
  if (cached.size >= MAX_CACHED_LOGS) void cached.values().next().value!.dropCache();
  reader.cached = true;
  cached.set(key, reader);
  return reader.acquire(file);
}

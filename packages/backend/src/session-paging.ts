import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type BigIntStats,
} from "node:fs";
import { setImmediate } from "node:timers/promises";
import {
  fingerprintSessionLog,
  isSessionLogRepacked,
  openSessionLog,
  SESSION_LOG_BLOCK_BYTES,
  type SessionLogRollout,
  type SessionLogSnapshot,
} from "./session-log-reader";
import { isReparseOrSymlink } from "./native-files";
import {
  TranscriptCacheLimitError,
  TranscriptPathChangedError,
  transcriptOpenError,
} from "./session-history-errors";
import { finiteJson } from "./config-merge";
import { compareUtf8 } from "./workspaces";
import {
  MAX_LINE_BYTES,
  MAX_PAGE_BYTES,
  type HistoryFormat,
  type ConversationEvent,
  type ConversationEventPage,
} from "./session-events";
import {
  initialEventState,
  nativeHistoryRules,
  unknownHistoryHeader,
  parseEventRecord,
  associationCount,
  associationBytes,
  type EventState,
  type HistoryScanContext,
  type TranscriptToolOutput,
} from "./session-event-parser";
import { toolEventBytes } from "./conversation-tools";
import { bindHistoryDelivery } from "./sessions/history-delivery";
import { TurnSummaryProjection } from "./session-turn-summary";
import { MAX_IMAGE_RECORD_BYTES, SessionImages } from "./session-images";
import {
  CLAUDE_SOURCE_REOPEN_READ_BUDGET,
  CLAUDE_TRANSCRIPT_READ_BUDGET,
  ClaudeBlockSources,
  type ClaudeBlockSource,
  type ClaudeLogProof,
  type ClaudeLogRead,
} from "./agents/claude/claude-block-identity";

type TranscriptReadContext = HistoryScanContext & {
  toolOutput?: TranscriptToolOutput;
  rollout?: SessionLogRollout;
  claudeSourceReadBytes?: number;
};
const EMPTY_BLOCK = Buffer.alloc(0);
const SCAN_BYTES = 16 * 1024 * 1024,
  SCAN_LINES = 20_000,
  FIRST_PAGE_BYTES = 4 * 1024 * 1024,
  FIRST_PAGE_TURNS = 20,
  TURN_LOOKAHEAD_LINES = 1024,
  TURN_LOOKAHEAD_ITEMS = 512,
  MAX_STATES = 32,
  MAX_LIVE_PAGES = 2,
  MAX_CACHE_BYTES = 64 * 1024 * 1024,
  TTL = 15 * 60 * 1000;
interface SnapshotVersion {
  length: number;
  modified: bigint;
  changed: bigint;
  identity: string;
}
interface Snapshot extends SnapshotVersion {
  path: string;
  scope: string;
  fingerprint: string;
  rollout?: SessionLogRollout;
}
type FingerprintWindow = { position: number; bytes: Buffer };
type RetainedWindow = FingerprintWindow & { holders: number };
type PageGeneration = {
  scope: string;
  version: number;
  windows: Set<RetainedWindow>;
  dependencies: Set<PageDependency>;
  stopWatching?: () => void;
  stopObservingBytes?: () => void;
};
type PageDependency = {
  read: ClaudeLogRead;
  page: PageGeneration;
  bytesCurrent: () => boolean;
  windows: Set<RetainedWindow>;
  holders: number;
  reading: boolean;
  opened?: BigIntStats;
  snapshot?: Snapshot;
  versionRejected?: true;
};
type CursorRecord = {
  created: number;
  lastUsed: number;
  state: State;
  size: number;
  pins: number;
  dependency?: PageDependency;
  release?: () => void;
};
type ObservePageWindow = (
  window: FingerprintWindow,
  physical: boolean,
  retainWindow: boolean,
) => void;

function windowsConflict(left: FingerprintWindow, right: FingerprintWindow): boolean {
  const start = Math.max(left.position, right.position);
  const end = Math.min(left.position + left.bytes.length, right.position + right.bytes.length);
  return (
    end > start &&
    !left.bytes
      .subarray(start - left.position, end - left.position)
      .equals(right.bytes.subarray(start - right.position, end - right.position))
  );
}

function outsideWindow(window: FingerprintWindow, covered: FingerprintWindow): FingerprintWindow[] {
  const start = Math.max(window.position, covered.position);
  const end = Math.min(
    window.position + window.bytes.length,
    covered.position + covered.bytes.length,
  );
  if (end <= start) return [window];
  const remaining: FingerprintWindow[] = [];
  if (window.position < start)
    remaining.push({
      position: window.position,
      bytes: window.bytes.subarray(0, start - window.position),
    });
  if (end < window.position + window.bytes.length)
    remaining.push({ position: end, bytes: window.bytes.subarray(end - window.position) });
  return remaining;
}

class TranscriptSnapshotConflict extends Error {
  constructor(
    readonly snapshot: Snapshot,
    readonly reason: "version" | "prefix",
  ) {
    super(REMOTE_ERROR_CODES.transcriptCursorStale);
  }
}

interface State extends EventState {
  snapshot: Snapshot;
  position: number;
  fragments: Buffer[];
  fragmentBytes: number;
  oversized: boolean;
  trailing: boolean;
}
type PageCandidate = {
  page: ConversationEventPage;
  cursor?: { state: State; size: number };
};
type PageDelivery = {
  candidate: PageCandidate;
  proof?: ClaudeLogProof;
  dependency?: PageDependency;
  releaseShared?: () => void;
  cache?: { key: string; version: string };
};
function readExact(fd: number, length: number, offset: number): Buffer {
  const bytes = Buffer.allocUnsafe(length);
  let count = 0;
  while (count < length) {
    const size = readSync(fd, bytes, count, length - count, offset + count);
    if (!size) throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
    count += size;
  }
  return bytes;
}
async function readExactAsync(
  fd: SessionLogSnapshot,
  { count, position, fresh, fingerprint }: BlockRead,
  read?: ClaudeLogRead,
  observeWindow?: ObservePageWindow,
): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(count);
  let filled = 0;
  const observeRead =
    fingerprint &&
    observeWindow &&
    ((position: number, bytes: Buffer) =>
      observeWindow({ position, bytes }, true, fingerprint === true));
  while (filled < count) {
    const compareCache = fresh && observeRead ? fd.compareCachedRead() : undefined;
    const { bytesRead } = fresh
      ? await fd.readCurrent(
          buffer,
          filled,
          count - filled,
          position + filled,
          position === 0
            ? (bytesRead) =>
                read?.observeOpeningBytes(position, buffer.subarray(0, filled + bytesRead))
            : undefined,
        )
      : await fd.read(buffer, filled, count - filled, position + filled, observeRead || undefined);
    if (!bytesRead) throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
    filled += bytesRead;
    if (fresh) {
      compareCache?.(position + filled - bytesRead, buffer.subarray(filled - bytesRead, filled));
      observeRead?.(position + filled - bytesRead, buffer.subarray(filled - bytesRead, filled));
    }
  }
  if (fingerprint) observeWindow?.({ position, bytes: buffer }, false, true);
  return buffer;
}
function openHistory(file: string): number {
  try {
    const metadata = lstatSync(file);
    if (!metadata.isFile() || isReparseOrSymlink(file, metadata))
      throw new Error("Unsafe history source");
    return openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    throw transcriptOpenError(error);
  }
}
function* fingerprint(
  length: number,
  fresh = false,
  rollout?: SessionLogRollout,
): ReadSteps<string> {
  if (rollout) {
    const witness = fingerprintSessionLog(length, fresh);
    let range = witness.next();
    while (!range.done) range = witness.next((yield range.value) as Buffer);
    return range.value;
  }
  const count = Math.min(length, 4096);
  const ranges = [
    { count, position: 0 },
    { count, position: Math.max(0, length - count) },
  ];
  const hash = createHash("sha256");
  for (const range of ranges) hash.update((yield { ...range, fresh, fingerprint: true }) as Buffer);
  return hash.digest("hex");
}
function identity(metadata: BigIntStats): string {
  return process.platform === "win32"
    ? String(metadata.birthtimeNs)
    : `${metadata.dev}:${metadata.ino}`;
}
type RecordRead =
  | { type: "line"; offset: number; bytes: Buffer }
  | { type: "oversized" | "budget" | "end" };
type BlockRead = { count: number; position: number; fresh?: boolean; fingerprint?: true };
type StatRead = { stat: true };
type ReadSteps<R> = Generator<BlockRead | StatRead | null, R, Buffer | BigIntStats>;

class ReverseReader {
  buffer: Buffer = Buffer.alloc(0);
  index = 0;
  bytes = 0;
  constructor(readonly byteLimit: number) {}
  *next(state: State): ReadSteps<RecordRead> {
    const finish = (offset: number): RecordRead => {
      const oversized = state.oversized;
      state.oversized = false;
      const bytes = Buffer.concat(state.fragments.reverse(), state.fragmentBytes);
      state.fragments = [];
      state.fragmentBytes = 0;
      return oversized ? { type: "oversized" } : { type: "line", offset, bytes };
    };
    for (;;) {
      if (state.position === 0)
        return state.fragmentBytes || state.oversized ? finish(0) : { type: "end" };
      if (this.index === 0) {
        if (this.bytes >= this.byteLimit) return { type: "budget" };
        const count = Math.min(
          state.position % SESSION_LOG_BLOCK_BYTES || SESSION_LOG_BLOCK_BYTES,
          state.position,
          this.byteLimit - this.bytes,
        );
        this.buffer = (yield { count, position: state.position - count }) as Buffer;
        this.index = count;
        this.bytes += count;
      }
      const newline = this.buffer.lastIndexOf(10, this.index - 1),
        start = Math.max(0, newline + 1),
        part = this.buffer.subarray(start, this.index);
      state.position -= part.length;
      this.index = start;
      if (!state.oversized) {
        const limit = ["codex", "claude-code"].includes(state.format)
          ? MAX_IMAGE_RECORD_BYTES
          : MAX_LINE_BYTES;
        if (state.fragmentBytes + part.length > limit) {
          state.fragments = [];
          state.fragmentBytes = 0;
          state.oversized = true;
        } else if (part.length) {
          state.fragments.push(part);
          state.fragmentBytes += part.length;
        }
      }
      if (newline >= 0) {
        this.index--;
        state.position--;
        return finish(state.position + 1);
      }
    }
  }
}
/** Bytes of variable event content and additional projection metadata. */
function eventPageBytes(event: ConversationEvent): number {
  return (
    (event.content ? Buffer.byteLength(event.content) : 0) +
    toolEventBytes(event) +
    (event.block_identity ? Buffer.byteLength(JSON.stringify(event.block_identity)) : 0) +
    (event.images ? Buffer.byteLength(JSON.stringify(event.images)) : 0)
  );
}

/** Associate only rows the native reader assigned to exactly the same turn. */
function attachTurnSummaries(events: ConversationEvent[], older: boolean, damaged: boolean) {
  const turns = new Map<string, { end: ConversationEvent; evidence: TurnSummaryProjection }>();
  for (const event of events) {
    if (!event.turn_id || !event.turn_meta?.outcome || turns.has(event.turn_id)) continue;
    turns.set(event.turn_id, {
      end: event,
      evidence: new TurnSummaryProjection(event.turn_id),
    });
  }
  if (!turns.size) return;
  // Reverse scan order is newest-first. Supply evidence in transcript order.
  let oldestTurn: string | undefined;
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!;
    if (event.turn_id) {
      oldestTurn ??= event.turn_id;
      turns.get(event.turn_id)?.evidence.add(event);
    }
  }
  let budget = MAX_PAGE_BYTES - events.reduce((bytes, event) => bytes + eventPageBytes(event), 0);
  for (const [turnId, { end, evidence }] of turns) {
    const summary = evidence.summary(damaged || (older && oldestTurn === turnId));
    if (!summary) continue;
    const bytes = 16 + Buffer.byteLength(JSON.stringify(summary));
    if (bytes > budget) continue;
    budget -= bytes;
    end.turn_meta = { ...end.turn_meta, summary };
  }
}
function estimatedBytes(state: State): number {
  return (
    state.fragmentBytes +
    associationBytes(state) +
    state.pending.reduce(
      (sum, event) =>
        sum +
        256 +
        toolEventBytes(event) +
        (event.images ? Buffer.byteLength(JSON.stringify(event.images)) : 0) +
        [event.id, event.content, event.turn_id, event.tool_name, event.tool_status].reduce<number>(
          (size, value) => size + (value ? Buffer.byteLength(value) : 0),
          0,
        ),
      0,
    )
  );
}
function clone(state: State): State {
  const { fragments, ...values } = state;
  return {
    ...structuredClone(values),
    fragments: state.fragmentBytes
      ? [Buffer.concat([...fragments].reverse(), state.fragmentBytes)]
      : [],
  };
}
/** A page read with `retain` false: older history exists, but no cursor was kept for it. */
export const UNRETAINED_CURSOR = "history-v1-unretained";
/** Snapshot-bound reverse pages remain replayable without loading the whole native transcript. */
export class SessionPaging {
  #states = new Map<string, CursorRecord>();
  #retiredCursors = new Set<CursorRecord>();
  #cursorBytes = 0;
  #cursorAccess = 0;
  #pageBytes = 0;
  #expiry?: ReturnType<typeof setTimeout>;
  #generation = 0;
  #livePages = new Map<
    string,
    { version: string; page: ConversationEventPage; dependency?: PageDependency }
  >();
  #liveReads = new Map<string, { pending: Promise<PageDelivery>; dependency?: PageDependency }>();
  #pageGenerations = new Map<string, PageGeneration>();
  readonly claudeBlocks = new ClaudeBlockSources();
  /**
   * Drops expired scan states when they expire. They were dropped only when another one was
   * stored, so the last ones read kept up to the whole cache budget while the app sat idle.
   */
  #expireLater(): void {
    if (this.#expiry || !this.#states.size) return;
    const oldest = Math.min(...[...this.#states.values()].map((record) => record.created));
    this.#expiry = setTimeout(
      () => {
        this.#expiry = undefined;
        const now = performance.now();
        this.#pruneCursors(now);
        this.#expireLater();
      },
      Math.max(0, oldest + TTL - performance.now()),
    );
    this.#expiry.unref();
  }
  #images = new SessionImages();
  clear(): void {
    this.#generation++;
    for (const key of this.#states.keys()) this.#forgetCursor(key);
    for (const key of this.#livePages.keys()) this.#evictCachedPage(key);
    for (const page of this.#pageGenerations.values()) this.#dropPageGeneration(page);
    this.#liveReads.clear();
    this.claudeBlocks.clear();
    this.#images.clear();
    if (this.#expiry) clearTimeout(this.#expiry);
    this.#expiry = undefined;
  }
  image(file: string, imageId: string, scope = file) {
    return this.#images.read(scope, file, imageId);
  }

  hasImageReferences(ids: readonly string[]): boolean {
    return this.#images.hasReferences(ids);
  }
  /**
   * Cursors keep the first read's tool paths. The provider supplies the output adapter on every read.
   * `retain` false is for readers that only need this page and whether older history exists,
   * such as stream snapshots polled every 250 ms: they keep no cursor, so they cannot push the
   * cursors that clients hold out of the cache. Their `next_cursor` is [UNRETAINED_CURSOR].
   */
  read(
    file: string,
    cursor: string | null,
    limit: number,
    format: HistoryFormat,
    context: TranscriptReadContext = {},
    retain = true,
    imageScope = file,
    imageScanBudget?: { remainingBytes: number },
  ): ConversationEventPage {
    const generation = this.#generation;
    const input = this.#pinCursor(cursor);
    try {
      const fd = openHistory(file);
      let candidate: PageCandidate;
      try {
        const page = this.#readPage(
          file,
          cursor,
          limit,
          format,
          context,
          retain,
          imageScope,
          imageScanBudget,
          false,
          undefined,
          input,
        );
        let next = page.next();
        while (!next.done) {
          const block = next.value;
          next = page.next(
            !block
              ? EMPTY_BLOCK
              : "stat" in block
                ? fstatSync(fd, { bigint: true })
                : readExact(fd, block.count, block.position),
          );
        }
        candidate = next.value;
      } finally {
        closeSync(fd);
      }
      this.#assertCursorCurrent(generation, cursor, input);
      return this.#publishPage(candidate);
    } finally {
      if (input) this.#unpinCursor(cursor, input);
    }
  }

  async readTranscript(
    file: string,
    cursor: string | null,
    limit: number,
    format: "codex" | "claude-code",
    context: TranscriptReadContext,
    retain: boolean,
    imageScope: string = file,
    imageScanBudget?: { remainingBytes: number },
    claudeNativeId?: string,
  ): Promise<ConversationEventPage> {
    const generation = this.#generation;
    const read = claudeNativeId
      ? this.claudeBlocks.begin(imageScope, file, cursor === null)
      : undefined;
    const input = this.#pinCursor(cursor);
    let dependency: PageDependency | undefined;
    let delivery: PageDelivery | undefined;
    try {
      const open = () =>
        openSessionLog(file, read).catch((error) => {
          if (error instanceof Error && error.message === REMOTE_ERROR_CODES.transcriptCursorStale)
            throw error;
          throw transcriptOpenError(error);
        });
      const preparePageSource = (handle: SessionLogSnapshot) =>
        read && claudeNativeId
          ? this.claudeBlocks.preparePageSource(read, claudeNativeId, handle)
          : undefined;
      let fd = await open();
      let pagingContext = context;
      try {
        const originalScope = read?.scope;
        const publishedVersion = read?.hasPublishedVersion(fd.opened);
        const initialSource = preparePageSource(fd);
        let prepared = initialSource ? await initialSource : undefined;
        if (prepared && prepared.source.scope !== originalScope) {
          // A published version with contradictory bytes must fail this request.
          if (cursor !== null || publishedVersion)
            throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
          // Preparing the new source retired the old byte view. Obtain both
          // the byte view and the opening proof again before reading any page bytes.
          const preparedScope = prepared.source.scope;
          await fd.close();
          fd = await open();
          prepared = await preparePageSource(fd);
          if (prepared?.source.scope !== preparedScope || !fd.bytesCurrent())
            throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
          pagingContext = {
            ...context,
            claudeSourceReadBytes:
              (context.claudeSourceReadBytes ?? 0) + CLAUDE_SOURCE_REOPEN_READ_BUDGET,
          };
        }
        if (read)
          dependency = this.#capturePageDependency(
            read,
            fd.bytesCurrent,
            cursor === null ? fd.opened : undefined,
          );
        if (input && input.dependency?.page !== dependency?.page)
          throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
        const verify = async () => {
          if (!read) return;
          const proof = await this.claudeBlocks.verify(read, fd, prepared?.witness);
          if (!proof) throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
          return proof;
        };
        const load = async (): Promise<PageDelivery> => {
          const candidate = await this.#readTranscriptPage(
            fd,
            file,
            cursor,
            limit,
            format,
            pagingContext,
            retain,
            imageScope,
            imageScanBudget,
            prepared?.source,
            read,
            dependency,
            input,
          ).catch(async (error: unknown) => {
            if (dependency && error instanceof TranscriptSnapshotConflict) {
              if (error.reason === "prefix")
                this.#invalidatePageGeneration(dependency, fd.invalidateBytes);
              else this.#invalidateSnapshotVersion(dependency.page, error.snapshot);
            }
            // A failed page can still have observed a path interruption.
            if (read?.current()) await fd.pathStat().catch(() => {});
            throw error;
          });
          const proof = await verify();
          if (prepared) candidate.page.block_source_scope = prepared.source.scope;
          return { candidate, proof, dependency };
        };
        if (generation !== this.#generation)
          throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
        delivery =
          cursor !== null || retain || imageScanBudget
            ? await load()
            : await this.#readBackgroundPage(
                fd,
                file,
                limit,
                format,
                context,
                imageScope,
                prepared?.source,
                dependency,
                load,
                verify,
              );
      } finally {
        await fd.close();
      }

      // Release can wait on a real close. Check the lineage at the actual handoff.
      const check = this.#pageHandoff(
        generation,
        read,
        delivery.proof,
        dependency,
        delivery.dependency,
        cursor,
        input,
      );
      check();
      if (read && (!delivery.proof || !read.publish(delivery.proof)))
        throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
      const page = this.#publishPage(delivery.candidate, dependency);
      if (delivery.cache && (!read || (delivery.proof && read.canCache(delivery.proof))))
        this.#cachePage(delivery.cache, page, delivery.dependency);
      return dependency ? bindHistoryDelivery(page, check) : page;
    } finally {
      delivery?.releaseShared?.();
      if (dependency) this.#releasePageReader(dependency);
      if (input) this.#unpinCursor(cursor, input);
      read?.release();
    }
  }

  async #readBackgroundPage(
    fd: SessionLogSnapshot,
    file: string,
    limit: number,
    format: "codex" | "claude-code",
    context: TranscriptReadContext,
    imageScope: string,
    source: ClaudeBlockSource | undefined,
    dependency: PageDependency | undefined,
    load: () => Promise<PageDelivery>,
    verify: () => Promise<ClaudeLogProof | undefined>,
  ): Promise<PageDelivery> {
    const metadata = source ? fd.opened : await fd.stat({ bigint: true });
    const key = JSON.stringify([
      file,
      imageScope,
      limit,
      format,
      context.workspace,
      context.cwd,
      context.home,
      context.codexManagedMessageIds,
      Boolean(context.toolOutput),
    ]);
    const version = [
      identity(metadata),
      metadata.size,
      metadata.mtimeNs,
      metadata.ctimeNs,
      dependency?.page.scope,
      dependency?.page.version,
    ].join(":");
    const cached = this.#livePages.get(key);
    if (
      cached?.version === version &&
      this.#pageDependencyCurrent(cached.dependency) &&
      this.#images.hasReferences(
        cached.page.events.flatMap((event) => event.images?.map((image) => image.id) ?? []),
      )
    ) {
      const releaseShared = cached.dependency && this.#retainPageEvidence(cached.dependency);
      try {
        return {
          candidate: { page: structuredClone(cached.page) },
          proof: await verify(),
          dependency: cached.dependency,
          cache: { key, version },
          releaseShared,
        };
      } catch (error) {
        releaseShared?.();
        throw error;
      }
    }
    const request = JSON.stringify([key, version]);
    const active = this.#liveReads.get(request);
    if (active && this.#pageDependencyCurrent(active.dependency)) {
      const releaseShared = active.dependency && this.#retainPageEvidence(active.dependency);
      try {
        const result = await active.pending;
        return {
          ...result,
          candidate: { page: structuredClone(result.candidate.page) },
          releaseShared,
        };
      } catch (error) {
        releaseShared?.();
        throw error;
      }
    }
    const loading = (async () => {
      const result = await load();
      const current = await fd.stat({ bigint: true });
      if (
        identity(current) === identity(metadata) &&
        current.size === metadata.size &&
        current.mtimeNs === metadata.mtimeNs &&
        current.ctimeNs === metadata.ctimeNs
      )
        result.cache = { key, version };
      return result;
    })();
    const flight = { pending: loading, dependency };
    this.#liveReads.set(request, flight);
    try {
      return await loading;
    } finally {
      if (this.#liveReads.get(request) === flight) this.#liveReads.delete(request);
    }
  }

  #cachePage(
    cache: { key: string; version: string },
    page: ConversationEventPage,
    dependency?: PageDependency,
  ): void {
    if (!this.#pageDependencyCurrent(dependency)) return;
    if (this.#livePages.get(cache.key)?.dependency === dependency)
      this.#livePages.delete(cache.key);
    else {
      this.#evictCachedPage(cache.key);
      if (dependency) this.#retainPageEvidence(dependency);
    }
    if (this.#livePages.size >= MAX_LIVE_PAGES)
      this.#evictCachedPage(this.#livePages.keys().next().value!);
    this.#livePages.set(cache.key, {
      version: cache.version,
      page: structuredClone(page),
      dependency,
    });
  }

  #evictCachedPage(key: string): void {
    const owner = this.#livePages.get(key)?.dependency;
    this.#livePages.delete(key);
    if (owner) this.#releasePageEvidence(owner);
  }

  async #readTranscriptPage(
    fd: SessionLogSnapshot,
    file: string,
    cursor: string | null,
    limit: number,
    format: "codex" | "claude-code",
    context: TranscriptReadContext,
    retain: boolean,
    imageScope: string,
    imageScanBudget?: { remainingBytes: number },
    blockSource?: ClaudeBlockSource,
    read?: ClaudeLogRead,
    dependency?: PageDependency,
    input?: CursorRecord,
  ): Promise<PageCandidate> {
    const generation = this.#generation;
    const page = this.#readPage(
      file,
      cursor,
      limit,
      format,
      context,
      retain,
      imageScope,
      imageScanBudget,
      cursor === null,
      blockSource,
      input,
      dependency && ((snapshot) => (dependency.snapshot = snapshot)),
    );
    let next = page.next();
    const observeWindow =
      dependency && !context.rollout
        ? (window: FingerprintWindow, physical: boolean, retainWindow: boolean) =>
            this.#observePageWindow(
              dependency,
              window,
              physical,
              retainWindow,
              cursor !== null || retain,
            )
        : undefined;
    // The first stat must describe the exact descriptor version that supplied the block identities.
    if (blockSource && !next.done) next = page.next(fd.opened);
    while (!next.done) {
      const block = next.value;
      const bytes = block
        ? "stat" in block
          ? await fd.stat({ bigint: true })
          : await readExactAsync(fd, block, read, observeWindow)
        : await setImmediate(EMPTY_BLOCK);
      if (this.#generation !== generation)
        throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
      next = page.next(bytes);
    }
    return next.value;
  }

  *#readPage(
    file: string,
    cursor: string | null,
    limit: number,
    format: HistoryFormat,
    context: TranscriptReadContext,
    retain: boolean,
    imageScope: string,
    imageScanBudget?: { remainingBytes: number },
    firstScreen = false,
    claudeBlockSource?: ClaudeBlockSource,
    input?: CursorRecord,
    bindSnapshot?: (snapshot: Snapshot) => void,
  ): ReadSteps<PageCandidate> {
    const { toolOutput, rollout, claudeSourceReadBytes = 0, ...toolContext } = context;
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("Invalid event limit");
    const metadata = (yield { stat: true }) as BigIntStats;
    if (!metadata.isFile() || metadata.size > BigInt(Number.MAX_SAFE_INTEGER))
      throw new Error("TRANSCRIPT_UNREADABLE");
    let state: State;
    if (cursor !== null) {
      if (!cursor.startsWith("history-v1-") || Buffer.byteLength(cursor) > 64)
        throw new Error(REMOTE_ERROR_CODES.transcriptCursorInvalid);
      if (!input) throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
      state = clone(input.state);
      if (Boolean(state.context.codexManagedMessageIds) !== Boolean(context.codexManagedMessageIds))
        throw new Error(REMOTE_ERROR_CODES.transcriptCursorInvalid);
      if (claudeBlockSource && state.claudeBlockSource?.scope !== claudeBlockSource.scope)
        throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
      bindSnapshot?.(state.snapshot);
    } else {
      const length = Number(metadata.size);
      const snapshot: Snapshot = {
        path: file,
        scope: imageScope,
        length,
        modified: metadata.mtimeNs,
        changed: metadata.ctimeNs,
        identity: identity(metadata),
        fingerprint: "",
        rollout,
      };
      bindSnapshot?.(snapshot);
      snapshot.fingerprint = yield* fingerprint(length, false, rollout);
      state = {
        ...initialEventState(format, toolContext),
        claudeBlockSource,
        snapshot,
        position: length,
        fragments: [],
        fragmentBytes: 0,
        oversized: false,
        trailing: true,
      };
    }
    yield* this.#validate(file, format, imageScope, state, rollout);
    const rules = nativeHistoryRules[format];
    const groupByOpeningRecord = rules?.groupByOpeningRecord;
    if (!groupByOpeningRecord) state.turnRangeStart = 0;
    const reader = new ReverseReader(
        Math.min(
          firstScreen
            ? Math.max(
                0,
                FIRST_PAGE_BYTES -
                  24 * 1024 -
                  (claudeBlockSource ? CLAUDE_TRANSCRIPT_READ_BUDGET + claudeSourceReadBytes : 0),
              )
            : SCAN_BYTES,
          imageScanBudget?.remainingBytes ?? SCAN_BYTES,
        ),
      ),
      events: ConversationEvent[] = [],
      warnings = new Set<string>();
    let lines = 0,
      historyLines = 0,
      eventBytes = 0,
      pendingBytes = state.pending.reduce((sum, event) => sum + eventPageBytes(event), 0);
    let lookahead: number | undefined;
    let fullAtLine: number | undefined;
    const turns = new Set<string | number>();
    let yieldAt = performance.now() + 8;
    const damaged = (oversized = false) => {
      state.candidateTurn = null;
      if (!oversized || groupByOpeningRecord) state.turnMeta = null;
      state.turnRangeStart = events.length + (groupByOpeningRecord ? state.pending.length : 0);
      state.associationWarning = true;
      warnings.add(oversized ? "TRANSCRIPT_OVERSIZED_LINES" : "TRANSCRIPT_DAMAGED_LINES");
    };
    for (;;) {
      const next = state.pending[0];
      const full =
        events.length >= Math.min(100, Math.max(1, limit)) ||
        (next !== undefined && eventBytes + eventPageBytes(next) > MAX_PAGE_BYTES);
      if (full) {
        // An image-bearing message can have its only usable image on the
        // immediately older mirror row. Resolve that bounded mirror window
        // before sending the page, keeping other newly parsed items pending.
        lookahead ??= events.at(-1)?.attachment_count ? 64 : 0;
        fullAtLine ??= historyLines;
        // Keep the opener in the cursor's pending window, even when it falls
        // on an older page. A damaged or very long turn can stay unidentified.
        const needOpener =
          groupByOpeningRecord &&
          state.turnRangeStart < events.length &&
          historyLines - fullAtLine < TURN_LOOKAHEAD_LINES &&
          state.pending.length < TURN_LOOKAHEAD_ITEMS &&
          pendingBytes < MAX_PAGE_BYTES;
        if (lookahead <= 0 && !needOpener) break;
      }
      if (state.pending.length && !full) {
        const next = state.pending[0]!,
          bytes = eventPageBytes(next);
        if (
          events.length >= Math.min(100, Math.max(1, limit)) ||
          eventBytes + bytes > MAX_PAGE_BYTES
        )
          break;
        eventBytes += bytes;
        pendingBytes -= bytes;
        events.push(state.pending.shift()!);
        continue;
      }
      if (turns.size >= FIRST_PAGE_TURNS) break;
      if (lines >= SCAN_LINES) {
        warnings.add("TRANSCRIPT_SCAN_BUDGET");
        break;
      }
      const record = yield* reader.next(state);
      if (record.type === "budget") {
        warnings.add("TRANSCRIPT_SCAN_BUDGET");
        break;
      }
      if (record.type === "end") break;
      if (record.type === "oversized") {
        state.trailing = false;
        damaged(true);
        continue;
      }
      if (record.type !== "line") continue;
      if (lookahead !== undefined) lookahead--;
      if (state.trailing) {
        state.trailing = false;
        if (!record.bytes.length || record.bytes.equals(Buffer.from("\r"))) continue;
      }
      lines++;
      state.sequence++;
      if (lines % 16 === 0 && performance.now() >= yieldAt) {
        yield null;
        yieldAt = performance.now() + 8;
      }
      if (!record.bytes.length) continue;
      if (rules && unknownHistoryHeader(record.bytes, rules)) continue;
      let value: unknown;
      try {
        value = JSON.parse(
          new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(record.bytes),
        );
        if (rules && !rules.include(value)) continue;
        finiteJson(value);
        // Request blobs and other ignored rows still count against the raw scan limits.
        historyLines++;
      } catch {
        damaged();
        continue;
      }
      const images = this.#images.register(
        imageScope,
        record.offset,
        record.bytes,
        value,
        format,
        context.cwd ?? context.workspace ?? "",
      );
      if (record.bytes.length > MAX_LINE_BYTES && !images.length) {
        damaged(true);
        continue;
      }
      const pending = state.pending.length;
      try {
        const start = parseEventRecord(
          state,
          record.offset,
          value,
          events,
          images,
          record.offset + record.bytes.length + 1,
          toolOutput,
        );
        if (firstScreen && start !== undefined) turns.add(start);
      } catch (error) {
        if (!(error instanceof TypeError || error instanceof RangeError)) throw error;
        state.pending.length = pending;
        damaged();
        continue;
      }
      if (groupByOpeningRecord) {
        for (let index = pending; index < state.pending.length; index++)
          pendingBytes += eventPageBytes(state.pending[index]!);
      } else {
        // Mirror rows can update an item already in the queue.
        pendingBytes = state.pending.reduce((sum, event) => sum + eventPageBytes(event), 0);
      }
      if (associationCount(state) > 20_000 || pendingBytes > 8 * MAX_PAGE_BYTES)
        throw new Error("TRANSCRIPT_SCAN_STATE_LIMIT");
    }
    yield* this.#validate(file, format, imageScope, state, rollout);
    if (imageScanBudget) imageScanBudget.remainingBytes -= reader.bytes;
    while (
      events.length > 1 &&
      events.reduce((total, event) => total + eventPageBytes(event), 0) > MAX_PAGE_BYTES
    )
      state.pending.unshift(events.pop()!);
    if (groupByOpeningRecord)
      state.turnRangeStart = Math.max(0, state.turnRangeStart - events.length);
    if (state.associationWarning) warnings.add("TRANSCRIPT_ASSOCIATION_WINDOW");
    const older = state.position > 0 || state.pending.length > 0 || state.fragmentBytes > 0;
    attachTurnSummaries(events, older, warnings.size > 0);
    let pending: PageCandidate["cursor"];
    if (older && retain) {
      const size = estimatedBytes(state);
      if (size > MAX_CACHE_BYTES) throw new Error("TRANSCRIPT_SCAN_STATE_LIMIT");
      pending = { state: clone(state), size };
    }
    return {
      page: {
        events: events.reverse(),
        next_cursor: older && !retain ? UNRETAINED_CURSOR : null,
        warnings: [...warnings].sort(compareUtf8),
      },
      cursor: pending,
    };
  }

  #capturePageDependency(
    read: ClaudeLogRead,
    bytesCurrent: () => boolean,
    opened?: BigIntStats,
  ): PageDependency {
    if (!read.pagesCurrent()) throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
    const scope = read.scope;
    let page = this.#pageGenerations.get(scope);
    if (!page || page.version !== read.pageVersion) {
      if (page) this.#retirePageGeneration(page);
      const current: PageGeneration = {
        scope,
        version: read.pageVersion,
        windows: new Set(),
        dependencies: new Set(),
      };
      current.stopWatching = read.onPageInvalidated((previous) => {
        if (!previous) this.#retirePageGeneration(current);
        else
          this.#invalidateSnapshotVersion(current, {
            identity: identity(previous),
            length: Number(previous.size),
            modified: previous.mtimeNs,
            changed: previous.ctimeNs,
          });
      });
      current.stopObservingBytes = read.watchPageBytes((position, bytes) => {
        this.#observePageBytes(current, read, { position, bytes });
      });
      this.#pageGenerations.set(scope, current);
      page = current;
    }
    const dependency = {
      read,
      page,
      bytesCurrent,
      windows: new Set<RetainedWindow>(),
      holders: 1,
      reading: true,
      opened,
    };
    page.dependencies.add(dependency);
    return dependency;
  }

  #pageDependencyCurrent(dependency?: PageDependency): boolean {
    return (
      !dependency ||
      (!dependency.versionRejected &&
        (!dependency.opened || !dependency.read.versionRejected(dependency.opened)) &&
        dependency.read.pagesCurrent() &&
        dependency.bytesCurrent())
    );
  }

  #pageHandoff(
    generation: number,
    read: ClaudeLogRead | undefined,
    proof: ClaudeLogProof | undefined,
    consumer: PageDependency | undefined,
    producer: PageDependency | undefined,
    cursor: string | null,
    input: CursorRecord | undefined,
  ): () => void {
    return () => {
      this.#assertCursorCurrent(generation, cursor, input);
      if (
        !this.#pageDependencyCurrent(consumer) ||
        !this.#pageDependencyCurrent(producer) ||
        (read && (!proof || !read.usable(proof)))
      )
        throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
    };
  }

  #observePageBytes(page: PageGeneration, read: ClaudeLogRead, window: FingerprintWindow): void {
    // The producer has already bound these physical bytes to this S/E. A
    // rejected delivery may still carry a contradiction about that generation.
    for (const previous of page.windows) {
      if (!windowsConflict(previous, window)) continue;
      read.invalidatePages();
      return;
    }
  }

  #observePageWindow(
    dependency: PageDependency,
    window: FingerprintWindow,
    physical: boolean,
    retainWindow: boolean,
    foreground: boolean,
  ): void {
    if (!this.#pageDependencyCurrent(dependency) || !window.bytes.length) return;
    const { page } = dependency;
    let uncovered = [window];
    for (const previous of page.windows) {
      const start = Math.max(previous.position, window.position);
      const end = Math.min(
        previous.position + previous.bytes.length,
        window.position + window.bytes.length,
      );
      if (end <= start) continue;
      if (!physical && windowsConflict(previous, window)) {
        dependency.versionRejected = true;
        return;
      }
      if (retainWindow) {
        this.#holdWindow(dependency, previous);
        uncovered = uncovered.flatMap((part) => outsideWindow(part, previous));
      }
    }
    if (!retainWindow) return;
    const bytes = uncovered.reduce((total, part) => total + part.bytes.length, 0);
    if (!bytes) return;
    this.#reservePageBytes(bytes, foreground);
    let saved: RetainedWindow[];
    try {
      saved = uncovered.map((part) => ({
        position: part.position,
        bytes: Buffer.from(part.bytes),
        holders: 0,
      }));
    } catch (error) {
      this.#pageBytes -= bytes;
      throw error;
    }
    for (const part of saved) {
      page.windows.add(part);
      this.#holdWindow(dependency, part);
    }
  }

  #holdWindow(dependency: PageDependency, window: RetainedWindow): void {
    if (dependency.windows.has(window)) return;
    dependency.windows.add(window);
    window.holders++;
  }

  #invalidatePageGeneration(dependency: PageDependency, invalidateBytes: () => void): void {
    if (dependency.read.invalidatePages()) invalidateBytes();
  }

  #retirePageGeneration(page: PageGeneration): void {
    for (const [key, record] of this.#states)
      if (record.dependency?.page === page) this.#forgetCursor(key);
    for (const [key, cached] of this.#livePages)
      if (cached.dependency?.page === page) this.#evictCachedPage(key);
    for (const [key, flight] of this.#liveReads)
      if (flight.dependency?.page === page) this.#liveReads.delete(key);
    this.#dropPageGeneration(page);
  }

  #invalidateSnapshotVersion(page: PageGeneration, snapshot: SnapshotVersion): void {
    const matches = (candidate?: SnapshotVersion) =>
      candidate?.identity === snapshot.identity &&
      candidate.length === snapshot.length &&
      candidate.modified === snapshot.modified &&
      candidate.changed === snapshot.changed;
    for (const dependency of page.dependencies)
      if (matches(dependency.snapshot)) dependency.versionRejected = true;
    for (const [key, { state, dependency }] of this.#states)
      if (dependency?.page === page && matches(state.snapshot)) this.#forgetCursor(key);
    for (const [key, { dependency }] of this.#livePages)
      if (dependency?.page === page && matches(dependency.snapshot)) {
        dependency.versionRejected = true;
        this.#evictCachedPage(key);
      }
    for (const [key, { dependency }] of this.#liveReads)
      if (dependency?.page === page && matches(dependency.snapshot)) this.#liveReads.delete(key);
  }

  #releasePageReader(dependency: PageDependency): void {
    dependency.reading = false;
    this.#releasePageEvidence(dependency);
  }

  #retainPageEvidence(dependency: PageDependency): () => void {
    dependency.holders++;
    return () => this.#releasePageEvidence(dependency);
  }

  #releasePageEvidence(dependency: PageDependency): void {
    if (--dependency.holders) return;
    const { page } = dependency;
    for (const window of dependency.windows)
      if (!--window.holders && page.windows.delete(window)) this.#pageBytes -= window.bytes.length;
    dependency.windows.clear();
    page.dependencies.delete(dependency);
    if (!page.dependencies.size) this.#dropPageGeneration(page);
  }

  #dropPageGeneration(page: PageGeneration): void {
    page.stopWatching?.();
    page.stopObservingBytes?.();
    if (this.#pageGenerations.get(page.scope) === page) this.#pageGenerations.delete(page.scope);
  }

  #activeCursor(key: string | null) {
    if (key === null) return;
    const record = this.#states.get(key);
    if (record && performance.now() - record.created < TTL) return record;
    if (record) this.#forgetCursor(key);
  }

  #assertCursorCurrent(generation: number, cursor: string | null, input?: CursorRecord): void {
    if (generation !== this.#generation || (input && this.#activeCursor(cursor) !== input))
      throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
  }

  #pinCursor(key: string | null): CursorRecord | undefined {
    const record = this.#activeCursor(key);
    if (!record) return;
    record.pins++;
    record.lastUsed = ++this.#cursorAccess;
    return record;
  }

  #unpinCursor(key: string | null, record: CursorRecord): void {
    if (--record.pins) return;
    if (this.#retiredCursors.delete(record)) this.#releaseCursor(record);
    else this.#activeCursor(key);
  }

  #pruneCursors(now: number): void {
    for (const [key, record] of this.#states)
      if (now - record.created >= TTL) this.#forgetCursor(key);
  }

  #forgetCursor(key: string): void {
    const record = this.#states.get(key);
    if (!record) return;
    this.#states.delete(key);
    if (record.pins) this.#retiredCursors.add(record);
    else this.#releaseCursor(record);
  }

  #releaseCursor(record: CursorRecord): void {
    this.#cursorBytes -= record.size;
    record.release?.();
  }

  #evictableCursorBytes(idle: CursorRecord[]): number {
    let bytes = 0;
    const dependencies = new Map<PageDependency, number>();
    const windows = new Map<RetainedWindow, number>();
    for (const { size, dependency } of idle) {
      bytes += size;
      if (dependency) dependencies.set(dependency, (dependencies.get(dependency) ?? 0) + 1);
    }
    // A shared window is freed only when every retaining dependency leaves.
    for (const [dependency, releases] of dependencies) {
      if (releases !== dependency.holders) continue;
      for (const window of dependency.windows) {
        const remaining = (windows.get(window) ?? window.holders) - 1;
        if (remaining) windows.set(window, remaining);
        else bytes += window.bytes.length;
      }
    }
    return bytes;
  }

  #reservePageBytes(bytes: number, foreground: boolean, cursor = false): void {
    this.#pruneCursors(performance.now());
    const fits = (freedBytes = 0, freedStates = 0) =>
      this.#cursorBytes + this.#pageBytes + bytes - freedBytes <= MAX_CACHE_BYTES &&
      (!cursor || this.#states.size + this.#retiredCursors.size - freedStates < MAX_STATES);
    for (const [key, { dependency }] of this.#livePages) {
      if (fits()) break;
      if (dependency && !dependency.reading) this.#evictCachedPage(key);
    }
    if (foreground && !fits()) {
      const candidates = [...this.#states].filter(([, record]) => !record.pins);
      if (
        !fits(this.#evictableCursorBytes(candidates.map(([, record]) => record)), candidates.length)
      )
        throw new TranscriptCacheLimitError();
      candidates.sort((a, b) => a[1].lastUsed - b[1].lastUsed);
      for (const [key] of candidates) {
        if (fits()) break;
        this.#forgetCursor(key);
      }
    }
    if (!fits()) throw new TranscriptCacheLimitError();
    if (!cursor) this.#pageBytes += bytes;
  }

  #publishPage(
    { page, cursor }: PageCandidate,
    dependency?: PageDependency,
  ): ConversationEventPage {
    if (!cursor) return page;
    const { state, size } = cursor;
    this.#reservePageBytes(size, true, true);
    const next = `history-v1-${randomUUID()}`;
    const releaseSource = dependency?.read.retainCursor();
    const releaseEvidence = dependency && this.#retainPageEvidence(dependency);
    this.#states.set(next, {
      created: performance.now(),
      lastUsed: ++this.#cursorAccess,
      state,
      size,
      pins: 0,
      dependency,
      release:
        dependency &&
        (() => {
          releaseSource?.();
          releaseEvidence?.();
        }),
    });
    this.#cursorBytes += size;
    this.#expireLater();
    return { ...page, next_cursor: next };
  }

  *#validate(
    file: string,
    format: HistoryFormat,
    scope: string,
    state: State,
    rollout?: SessionLogRollout,
  ): ReadSteps<void> {
    const snapshot = state.snapshot;
    if (state.format !== format || snapshot.scope !== scope)
      throw new Error(REMOTE_ERROR_CODES.transcriptCursorInvalid);
    // The native idle compressor preserves byte offsets in the same logical rollout.
    const storageChanged = isSessionLogRepacked(snapshot.rollout, rollout);
    if (snapshot.path !== file && !storageChanged) throw new TranscriptPathChangedError();
    const metadata = (yield { stat: true }) as BigIntStats;
    const length = BigInt(snapshot.length);
    if (
      metadata.size < length ||
      (!storageChanged &&
        (identity(metadata) !== snapshot.identity ||
          (metadata.size === length &&
            (metadata.mtimeNs !== snapshot.modified || metadata.ctimeNs !== snapshot.changed))))
    )
      throw new TranscriptSnapshotConflict(snapshot, "version");
    const fresh = storageChanged || metadata.size !== length;
    if ((yield* fingerprint(snapshot.length, fresh, rollout)) !== snapshot.fingerprint)
      throw new TranscriptSnapshotConflict(snapshot, "prefix");
    if (storageChanged) {
      state.snapshot = {
        ...snapshot,
        path: file,
        modified: metadata.mtimeNs,
        changed: metadata.ctimeNs,
        identity: identity(metadata),
        rollout,
      };
    }
  }
}

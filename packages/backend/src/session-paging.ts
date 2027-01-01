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
import { TranscriptPathChangedError, transcriptOpenError } from "./session-history-errors";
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
const DEAD_DEPENDENCY_SWEEP_THRESHOLD = 128;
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
interface Snapshot {
  path: string;
  scope: string;
  length: number;
  modified: bigint;
  changed: bigint;
  identity: string;
  fingerprint: string;
  rollout?: SessionLogRollout;
}
type FingerprintWindow = { position: number; bytes: Buffer };
type PageWitness = { snapshot: Snapshot; windows: FingerprintWindow[]; fresh: boolean };
type WitnessState = "unopposed" | "compatible" | "insufficient" | "disproved";
type PendingPageWitness = PageWitness & {
  blockScope: string;
  status: WitnessState;
  reservedBytes: number;
  opening?: true;
  owner?: PageDependency;
};
type SnapshotConflictKind = "version" | "prefix";
type SnapshotLoss = { snapshot: Snapshot; kind: SnapshotConflictKind };
type PageDependency = {
  scope: string;
  snapshot?: Snapshot;
  bytesCurrent?: () => boolean;
  losses?: SnapshotLoss[];
  revoked: boolean;
  witness?: PendingPageWitness;
  joinedReaders: number;
  cachedWitness?: true;
  releaseWitnessOnIdle?: true;
  sharedWitnessOwner?: PageDependency;
};
function sameSnapshot(left: Snapshot, right: Snapshot, kind: SnapshotConflictKind): boolean {
  return (
    left.path === right.path &&
    left.scope === right.scope &&
    left.identity === right.identity &&
    left.length === right.length &&
    left.fingerprint === right.fingerprint &&
    (kind === "prefix" || (left.modified === right.modified && left.changed === right.changed))
  );
}
class TranscriptSnapshotConflict extends Error {
  constructor(
    readonly snapshot: Snapshot,
    readonly kind: SnapshotConflictKind,
    readonly windows?: FingerprintWindow[],
  ) {
    super(REMOTE_ERROR_CODES.transcriptCursorStale);
  }
}

function comparePageWitness(
  candidate: PageWitness,
  observedSnapshot: Snapshot,
  windows: readonly FingerprintWindow[] | undefined,
): "compatible" | "insufficient" | "disproved" {
  const eof = candidate.snapshot.length;
  if (!windows) return "insufficient";
  let complete = observedSnapshot.length > eof;
  for (const observed of windows) {
    // For a longer snapshot, both of its sampled windows inside the shorter EOF
    // are covered by the shorter snapshot's existing head and tail windows.
    const end = Math.min(eof, observed.position + observed.bytes.length);
    let covered = observed.position;
    for (const expected of candidate.windows) {
      const start = Math.max(observed.position, expected.position);
      const limit = Math.min(end, expected.position + expected.bytes.length);
      if (limit <= start) continue;
      if (
        !observed.bytes
          .subarray(start - observed.position, limit - observed.position)
          .equals(expected.bytes.subarray(start - expected.position, limit - expected.position))
      )
        return "disproved";
      if (start <= covered) covered = Math.max(covered, limit);
    }
    if (covered < end) complete = false;
  }
  return complete ? "compatible" : "insufficient";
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
  witness?: PageWitness;
};
type PageDelivery = {
  candidate: PageCandidate;
  proof?: ClaudeLogProof;
  dependency?: PageDependency;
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
  { count, position, fresh, witnessFor }: BlockRead,
  read?: ClaudeLogRead,
  observeWindow?: (snapshot: Snapshot, window: FingerprintWindow) => void,
): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(count);
  let filled = 0;
  const observeRead =
    witnessFor && observeWindow
      ? (position: number, bytes: Buffer) => observeWindow(witnessFor, { position, bytes })
      : undefined;
  while (filled < count) {
    const { bytesRead } = fresh
      ? await fd.readCurrent(buffer, filled, count - filled, position + filled)
      : await fd.read(buffer, filled, count - filled, position + filled, observeRead);
    if (!bytesRead) throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
    filled += bytesRead;
    if (fresh && (position === 0 || witnessFor)) {
      const bytes = buffer.subarray(0, filled);
      if (position === 0) read?.observeOpeningBytes(position, bytes);
      if (witnessFor) observeWindow?.(witnessFor, { position, bytes });
    }
  }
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
  pageWitness?: PageWitness,
  retainOpening?: (witness: PageWitness, bytes: number) => void,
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
  for (const range of ranges) {
    const bytes = (yield { ...range, fresh, witnessFor: pageWitness?.snapshot }) as Buffer;
    if (pageWitness) {
      pageWitness.windows.push({ position: range.position, bytes });
      if (pageWitness.windows.length === 1) retainOpening?.(pageWitness, count * ranges.length);
    }
    hash.update(bytes);
  }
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
type BlockRead = { count: number; position: number; fresh?: boolean; witnessFor?: Snapshot };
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
  #states = new Map<
    string,
    { created: number; state: State; size: number; release?: () => void }
  >();
  #expiry?: ReturnType<typeof setTimeout>;
  #generation = 0;
  #livePages = new Map<
    string,
    { version: string; page: ConversationEventPage; dependency?: PageDependency }
  >();
  #liveReads = new Map<string, { pending: Promise<PageDelivery>; dependency?: PageDependency }>();
  #pageDependencies = new Set<WeakRef<PageDependency>>();
  #pendingWitnesses = new Set<PendingPageWitness>();
  #pendingWitnessBytes = 0;
  readonly claudeBlocks = new ClaudeBlockSources();
  /**
   * Drops expired scan states when they expire. They were dropped only when another one was
   * stored, so the last ones read kept up to the whole cache budget while the app sat idle.
   */
  #expireLater(): void {
    if (this.#expiry || !this.#states.size) return;
    const oldest = Math.min(...[...this.#states.values()].map((cached) => cached.created));
    this.#expiry = setTimeout(
      () => {
        this.#expiry = undefined;
        const now = performance.now();
        for (const [key, cached] of this.#states)
          if (now - cached.created >= TTL) this.#forgetCursor(key);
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
    for (const witness of this.#pendingWitnesses) this.#releaseWitness(witness);
    for (const key of this.#livePages.keys()) this.#evictCachedPage(key);
    this.#liveReads.clear();
    this.#pageDependencies.clear();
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
    const fd = openHistory(file);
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
      return this.#publishPage(next.value);
    } finally {
      closeSync(fd);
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
    const dependency = read && this.#capturePageDependency(read.scope);
    let witness: PendingPageWitness | undefined;
    try {
      const fd = await openSessionLog(file, read).catch((error) => {
        if (error instanceof Error && error.message === REMOTE_ERROR_CODES.transcriptCursorStale)
          throw error;
        throw transcriptOpenError(error);
      });
      if (dependency) dependency.bytesCurrent = fd.bytesCurrent;
      let delivery: PageDelivery;
      try {
        const prepared =
          read && claudeNativeId
            ? await this.claudeBlocks.prepare(read, claudeNativeId, fd)
            : undefined;
        if (dependency && read && dependency.scope !== read.scope) {
          dependency.scope = read.scope;
          dependency.losses = undefined;
        }
        const bindSnapshot = (snapshot: Snapshot, samples?: PageWitness) => {
          if (!dependency) return;
          const opening = dependency.witness;
          if (opening?.opening) {
            opening.opening = undefined;
            if (opening.status === "disproved")
              this.#invalidateSnapshot(snapshot, dependency.scope, "prefix");
          }
          this.#bindPageDependency(dependency, snapshot);
          if (samples && !dependency.witness)
            dependency.witness = this.#registerWitness(samples, dependency.scope, dependency);
        };
        const retainOpening = (samples: PageWitness, bytes: number) => {
          if (!dependency) return;
          const opening = this.#registerWitness(samples, dependency.scope, dependency, bytes);
          if (!opening) throw new Error("TRANSCRIPT_SCAN_STATE_LIMIT");
          opening.opening = true;
          dependency.witness = opening;
        };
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
            context,
            retain,
            imageScope,
            imageScanBudget,
            prepared?.source,
            read,
            bindSnapshot,
            retainOpening,
          ).catch(async (error: unknown) => {
            if (read?.current() && error instanceof TranscriptSnapshotConflict) {
              this.#invalidateSnapshot(error.snapshot, read.scope, error.kind);
              if (error.kind === "prefix") {
                this.#recordPrefixEvidence(error.snapshot, read.scope, error.windows, "conflict");
                // New physical evidence can disprove bytes cached after an earlier conflict.
                if (read.invalidatePages()) fd.invalidateBytes(error.windows !== undefined);
              }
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
                read?.pageVersion,
                dependency,
                load,
                verify,
              );
        const independent = delivery.candidate.witness;
        delivery.candidate.witness = undefined;
        if (
          independent?.fresh &&
          cursor !== null &&
          this.#activeCursor(cursor) &&
          generation === this.#generation &&
          fd.bytesCurrent() &&
          read?.pagesCurrent() &&
          delivery.proof &&
          read.usable(delivery.proof)
        ) {
          this.#releaseWitness(dependency?.witness);
          if (dependency) dependency.witness = undefined;
          witness = this.#registerWitness(independent, read.scope);
        }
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
      );
      check();
      if (
        read &&
        ((cursor !== null && !this.#activeCursor(cursor)) ||
          (!read.pagesCurrent() && witness?.status !== "compatible") ||
          !fd.bytesCurrent() ||
          !delivery.proof ||
          !read.publish(delivery.proof))
      )
        throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
      this.#releaseWitness(witness);
      const page = this.#publishPage(delivery.candidate, read);
      if (delivery.cache && (!read || (delivery.proof && read.canCache(delivery.proof))))
        this.#cachePage(delivery.cache, page, delivery.dependency);
      return dependency ? bindHistoryDelivery(page, check) : page;
    } finally {
      this.#releaseWitness(witness);
      this.#releasePageWitness(dependency);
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
    pageVersion: number | undefined,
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
      source?.scope,
      pageVersion,
    ].join(":");
    const cached = this.#livePages.get(key);
    if (
      cached?.version === version &&
      this.#pageDependencyCurrent(cached.dependency) &&
      (!source || context.rollout || this.#hasPageWitness(cached.dependency)) &&
      this.#images.hasReferences(
        cached.page.events.flatMap((event) => event.images?.map((image) => image.id) ?? []),
      )
    ) {
      if (dependency && cached.dependency?.snapshot)
        this.#bindPageDependency(dependency, cached.dependency.snapshot);
      this.#retainPageWitness(dependency, cached.dependency);
      return {
        candidate: { page: structuredClone(cached.page) },
        proof: await verify(),
        dependency: cached.dependency,
        cache: { key, version },
      };
    }
    const request = JSON.stringify([key, version]);
    const active = this.#liveReads.get(request);
    if (
      active &&
      !active.dependency?.losses?.length &&
      this.#pageDependencyCurrent(active.dependency)
    ) {
      this.#retainPageWitness(dependency, active.dependency);
      const result = await active.pending;
      const witness = active.dependency?.witness;
      if (source && !context.rollout && (!witness || !this.#pendingWitnesses.has(witness)))
        throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
      if (dependency && result.dependency?.snapshot)
        this.#bindPageDependency(dependency, result.dependency.snapshot);
      return { ...result, candidate: { page: structuredClone(result.candidate.page) } };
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
    // A cached Claude page supplies its original windows to subsequent readers.
    if (dependency && !dependency.snapshot?.rollout && !this.#hasPageWitness(dependency)) return;
    if (this.#livePages.get(cache.key)?.dependency === dependency)
      this.#livePages.delete(cache.key);
    else this.#evictCachedPage(cache.key);
    if (this.#livePages.size >= MAX_LIVE_PAGES)
      this.#evictCachedPage(this.#livePages.keys().next().value!);
    if (dependency?.witness) dependency.cachedWitness = true;
    this.#livePages.set(cache.key, {
      version: cache.version,
      page: structuredClone(page),
      dependency,
    });
  }

  #evictCachedPage(key: string): void {
    const owner = this.#livePages.get(key)?.dependency;
    this.#livePages.delete(key);
    if (!owner) return;
    owner.cachedWitness = undefined;
    this.#releaseIdlePageWitness(owner);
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
    bindSnapshot?: (snapshot: Snapshot, samples?: PageWitness) => void,
    retainOpening?: (witness: PageWitness, bytes: number) => void,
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
      bindSnapshot,
      retainOpening,
    );
    let next = page.next();
    const observeWindow = read
      ? (snapshot: Snapshot, window: FingerprintWindow) => {
          // An actual overlap can disprove another page before we have our own full fingerprint.
          if (
            this.#generation === generation &&
            read.current() &&
            this.#recordPrefixEvidence(snapshot, read.scope, [window], "observed-window")
          )
            fd.invalidateReusableBytes();
        }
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
    bindSnapshot?: (snapshot: Snapshot, samples?: PageWitness) => void,
    retainOpening?: (witness: PageWitness, bytes: number) => void,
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
      const cached = this.#activeCursor(cursor);
      if (!cached) throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
      state = clone(cached.state);
      if (Boolean(state.context.codexManagedMessageIds) !== Boolean(context.codexManagedMessageIds))
        throw new Error(REMOTE_ERROR_CODES.transcriptCursorInvalid);
      if (claudeBlockSource && state.claudeBlockSource?.scope !== claudeBlockSource.scope)
        throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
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
      const opening: PageWitness | undefined =
        claudeBlockSource && !rollout ? { snapshot, windows: [], fresh: false } : undefined;
      snapshot.fingerprint = yield* fingerprint(length, false, rollout, opening, retainOpening);
      bindSnapshot?.(snapshot, opening);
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
    const collectWitness = claudeBlockSource !== undefined && !rollout;
    if (cursor !== null) bindSnapshot?.(state.snapshot);
    const firstWitness = yield* this.#validate(
      file,
      format,
      imageScope,
      state,
      rollout,
      collectWitness,
    );
    if (firstWitness) bindSnapshot?.(state.snapshot, firstWitness);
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
    const witness = yield* this.#validate(file, format, imageScope, state, rollout, collectWitness);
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
      witness,
    };
  }

  // Upper projections and local flights keep only the dependencies they can still deliver.
  #capturePageDependency(scope: string): PageDependency {
    if (this.#pageDependencies.size > DEAD_DEPENDENCY_SWEEP_THRESHOLD)
      for (const reference of this.#pageDependencies)
        if (!reference.deref()) this.#pageDependencies.delete(reference);
    const dependency: PageDependency = { scope, revoked: false, joinedReaders: 0 };
    this.#pageDependencies.add(new WeakRef(dependency));
    return dependency;
  }

  #bindPageDependency(dependency: PageDependency, snapshot: Snapshot): void {
    dependency.snapshot = snapshot;
    if (dependency.losses?.some((loss) => sameSnapshot(loss.snapshot, snapshot, loss.kind)))
      dependency.revoked = true;
    dependency.losses = undefined;
    if (dependency.revoked) throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
  }

  #pageDependencyCurrent(dependency?: PageDependency): boolean {
    return !dependency?.revoked && dependency?.bytesCurrent?.() !== false;
  }

  #pageHandoff(
    generation: number,
    read: ClaudeLogRead | undefined,
    proof: ClaudeLogProof | undefined,
    consumer: PageDependency | undefined,
    producer: PageDependency | undefined,
  ): () => void {
    return () => {
      if (
        generation !== this.#generation ||
        !this.#pageDependencyCurrent(consumer) ||
        !this.#pageDependencyCurrent(producer) ||
        (read && (!proof || !read.usable(proof)))
      )
        throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
    };
  }

  #invalidateSnapshot(snapshot: Snapshot, scope: string, kind: SnapshotConflictKind): void {
    for (const reference of this.#pageDependencies) {
      const candidate = reference.deref();
      if (!candidate) {
        this.#pageDependencies.delete(reference);
        continue;
      }
      if (candidate.scope !== scope || candidate.revoked) continue;
      if (candidate.snapshot) {
        if (sameSnapshot(candidate.snapshot, snapshot, kind)) candidate.revoked = true;
      } else {
        // A first reader may still be waiting for its fingerprint. Preserve the conflict it crossed.
        const losses = (candidate.losses ??= []);
        if (
          !losses.some((loss) => loss.kind === kind && sameSnapshot(loss.snapshot, snapshot, kind))
        )
          losses.push({ snapshot, kind });
      }
    }
    for (const [key, cached] of this.#livePages)
      if (cached.dependency?.revoked) this.#evictCachedPage(key);
    for (const [key, { state }] of this.#states)
      if (state.claudeBlockSource?.scope === scope && sameSnapshot(state.snapshot, snapshot, kind))
        this.#forgetCursor(key);
  }

  #hasPageWitness(dependency?: PageDependency): boolean {
    return dependency?.witness !== undefined && this.#pendingWitnesses.has(dependency.witness);
  }

  #retainPageWitness(consumer?: PageDependency, owner?: PageDependency): void {
    if (!consumer || !owner) return;
    // The original window may still be in flight. Reserve the same witness before awaiting it.
    consumer.sharedWitnessOwner = owner;
    owner.joinedReaders++;
  }

  #releasePageWitness(dependency?: PageDependency): void {
    if (!dependency) return;
    const owner = dependency.sharedWitnessOwner;
    if (owner) {
      dependency.sharedWitnessOwner = undefined;
      owner.joinedReaders--;
      this.#releaseIdlePageWitness(owner);
    }
    dependency.releaseWitnessOnIdle = true;
    this.#releaseIdlePageWitness(dependency);
  }

  #releaseIdlePageWitness(dependency: PageDependency): void {
    if (!dependency.releaseWitnessOnIdle || dependency.cachedWitness || dependency.joinedReaders)
      return;
    this.#releaseWitness(dependency.witness);
    dependency.witness = undefined;
  }

  #registerWitness(
    witness: PageWitness,
    blockScope: string,
    owner?: PageDependency,
    reservedBytes = witness.windows.reduce((total, range) => total + range.bytes.length, 0),
  ): PendingPageWitness | undefined {
    if (this.#cachedBytes() + this.#pendingWitnessBytes + reservedBytes > MAX_CACHE_BYTES) return;
    const pending: PendingPageWitness = {
      ...witness,
      blockScope,
      status: "unopposed",
      owner,
      reservedBytes,
    };
    this.#pendingWitnesses.add(pending);
    this.#pendingWitnessBytes += reservedBytes;
    return pending;
  }

  #releaseWitness(witness?: PendingPageWitness): void {
    if (!witness || !this.#pendingWitnesses.delete(witness)) return;
    this.#pendingWitnessBytes -= witness.reservedBytes;
    witness.windows = [];
    witness.status = "insufficient";
  }

  #recordPrefixEvidence(
    observedSnapshot: Snapshot,
    blockScope: string,
    windows: readonly FingerprintWindow[] | undefined,
    evidence: "observed-window" | "conflict",
  ): boolean {
    let disproved = false;
    for (const witness of this.#pendingWitnesses) {
      if (witness.blockScope !== blockScope || witness.status === "disproved") continue;
      const { snapshot } = witness;
      if (
        snapshot.path !== observedSnapshot.path ||
        snapshot.scope !== observedSnapshot.scope ||
        snapshot.identity !== observedSnapshot.identity
      )
        continue;
      const result = comparePageWitness(witness, observedSnapshot, windows);
      if (result === "disproved") {
        witness.status = result;
        disproved = true;
        if (!witness.opening) this.#invalidateSnapshot(snapshot, blockScope, "prefix");
      } else if (evidence === "conflict" && !witness.opening && witness.status !== "insufficient") {
        witness.status = result;
      }
    }
    return disproved;
  }

  #activeCursor(key: string) {
    const record = this.#states.get(key);
    if (record && performance.now() - record.created < TTL) return record;
  }

  #cachedBytes(): number {
    return [...this.#states.values()].reduce((sum, cached) => sum + cached.size, 0);
  }

  #forgetCursor(key: string): void {
    this.#states.get(key)?.release?.();
    this.#states.delete(key);
  }

  #publishPage({ page, cursor }: PageCandidate, read?: ClaudeLogRead): ConversationEventPage {
    if (!cursor) return page;
    const { state, size } = cursor;
    const now = performance.now();
    for (const [key, cached] of this.#states)
      if (now - cached.created >= TTL) this.#forgetCursor(key);
    while (this.#states.size >= MAX_STATES || this.#cachedBytes() + size > MAX_CACHE_BYTES) {
      const oldest = this.#states.keys().next().value;
      if (!oldest) break;
      this.#forgetCursor(oldest);
    }
    const cachedBytes = this.#cachedBytes();
    for (const [key, cached] of this.#livePages) {
      if (cachedBytes + size + this.#pendingWitnessBytes <= MAX_CACHE_BYTES) break;
      if (cached.dependency?.cachedWitness && !cached.dependency.joinedReaders)
        this.#evictCachedPage(key);
    }
    for (const witness of this.#pendingWitnesses) {
      if (cachedBytes + size + this.#pendingWitnessBytes <= MAX_CACHE_BYTES) break;
      if (!witness.opening && !witness.owner?.joinedReaders) this.#releaseWitness(witness);
    }
    if (cachedBytes + size + this.#pendingWitnessBytes > MAX_CACHE_BYTES)
      throw new Error("TRANSCRIPT_SCAN_STATE_LIMIT");
    const next = `history-v1-${randomUUID()}`;
    this.#states.set(next, {
      created: now,
      state,
      size,
      release: read?.retainCursor(),
    });
    this.#expireLater();
    return { ...page, next_cursor: next };
  }

  *#validate(
    file: string,
    format: HistoryFormat,
    scope: string,
    state: State,
    rollout?: SessionLogRollout,
    collectWitness = false,
  ): ReadSteps<PageWitness | undefined> {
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
    const witness: PageWitness | undefined = collectWitness
      ? { snapshot, windows: [], fresh }
      : undefined;
    if ((yield* fingerprint(snapshot.length, fresh, rollout, witness)) !== snapshot.fingerprint)
      throw new TranscriptSnapshotConflict(
        snapshot,
        "prefix",
        fresh ? witness?.windows : undefined,
      );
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
    return witness;
  }
}

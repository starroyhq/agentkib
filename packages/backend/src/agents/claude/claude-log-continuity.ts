import { createHash, randomBytes } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import {
  invalidateSessionLogVersion,
  sameSessionLogSource,
  sameSessionLogVersion,
  UnsafeSessionLogPath,
  type SessionLogGeneration,
  type SessionLogObserver,
} from "../../session-log-reader";
import {
  CLAUDE_SOURCE_HEAD_BYTES,
  type ClaudeSourceObservation,
} from "../../sessions/claude-source-observation";

type ObservePageBytes = (position: number, bytes: Buffer) => void;

const MAX_SOURCES = 128;
let slotOrder = 0;

export type ClaudeOpeningRecord = { fingerprint: string; recordUnverified?: true };
export type ClaudeLogProof = { generation: SessionLogGeneration; sequence: number };

type ObservedVersion = { rejected?: true };

type Lineage = {
  readonly file: string;
  readonly scope: string;
  nativeRef?: string;
  observed?: BigIntStats;
  observedVersion: ObservedVersion;
  versionConflictThrough: number;
  pageVersion: number;
  pageInvalidations?: Set<(previous?: BigIntStats) => void>;
  observePageBytes?: ObservePageBytes;
  opening?: ClaudeOpeningRecord;
  proof?: ClaudeLogProof;
  cursors: number;
};
type Slot = {
  readonly order: number;
  lineage?: Lineage;
  tail: Promise<void>;
  sequence: number;
  synchronousThrough: number;
  readers: number;
};

function newLineage(file: string, observed?: BigIntStats): Lineage {
  return {
    file,
    scope: randomBytes(16).toString("base64url"),
    observed,
    observedVersion: {},
    versionConflictThrough: -1,
    pageVersion: 0,
    cursors: 0,
  };
}

export function staleClaudeLog(): Error {
  return new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
}

function pathLost(error: unknown): boolean {
  return (
    error instanceof UnsafeSessionLogPath ||
    (error instanceof Error &&
      "code" in error &&
      ["ENOENT", "ENOTDIR", "ELOOP"].includes(String(error.code)))
  );
}

function retire(slot: Slot, lineage: Lineage): void {
  if (slot.lineage !== lineage) return;
  slot.lineage = undefined;
  if (lineage.observed) invalidateSessionLogVersion(lineage.file, lineage.observed);
  notifyPageInvalidations(lineage);
}

function notifyPageInvalidations(lineage: Lineage, previous?: BigIntStats): void {
  const listeners = lineage.pageInvalidations;
  if (!previous) lineage.pageInvalidations = undefined;
  listeners?.forEach((listener) => listener(previous));
}

function breaksContinuity(previous: BigIntStats | undefined, stat: BigIntStats): boolean {
  return !!previous && (!sameSessionLogSource(previous, stat) || stat.size < previous.size);
}

function recordStat(lineage: Lineage, stat: BigIntStats, sequence: number): void {
  const previous = lineage.observed;
  const previousVersion = lineage.observedVersion;
  lineage.observed = stat;
  if (previous === undefined || sameSessionLogVersion(previous, stat)) return;
  lineage.observedVersion = {};
  // An append leaves the previous prefix eligible. Equal-length drift disproves that version.
  if (previous.size !== stat.size) return;
  previousVersion.rejected = true;
  lineage.versionConflictThrough = sequence;
  notifyPageInvalidations(lineage, previous);
}

export function completeClaudeOpening(bytes: Buffer): ClaudeOpeningRecord | undefined {
  const prefix = bytes.subarray(0, CLAUDE_SOURCE_HEAD_BYTES);
  for (let start = 0; start < prefix.length;) {
    const end = prefix.indexOf(10, start);
    if (end < 0) return;
    const row = prefix.subarray(start, end);
    start = end + 1;
    if (row.some((byte) => byte !== 32 && byte !== 9 && byte !== 13))
      return { fingerprint: createHash("sha256").update(row).digest("hex") };
  }
}

function disprovesOpening(lineage: Lineage, opening: ClaudeOpeningRecord): boolean {
  return (
    !!lineage.opening &&
    !lineage.opening.recordUnverified &&
    !opening.recordUnverified &&
    lineage.opening.fingerprint !== opening.fingerprint
  );
}

/** Each request holds its original lineage. Only the slot owns the highest observed size. */
export class ClaudeLogRead implements SessionLogObserver {
  #lineage: Lineage;
  #firstPath = true;
  #pageVersion: number;
  readonly #samples = new WeakMap<BigIntStats, { sequence: number; version: ObservedVersion }>();

  constructor(
    readonly file: string,
    private readonly slot: Slot,
    lineage: Lineage,
    private readonly allowsNewLineage: boolean,
    private readonly attached: () => boolean,
    readonly release: () => void,
  ) {
    this.#lineage = lineage;
    this.#pageVersion = lineage.pageVersion;
  }

  get scope() {
    return this.#lineage.scope;
  }

  get opening() {
    return this.#lineage.opening;
  }

  hasPublishedVersion(stat: BigIntStats): boolean {
    const published = this.#lineage.proof?.generation.stat;
    return published !== undefined && sameSessionLogVersion(published, stat);
  }

  current(): boolean {
    return this.attached() && this.slot.lineage === this.#lineage;
  }

  assertCurrent(): void {
    if (!this.current()) throw staleClaudeLog();
  }

  sample(
    location: "path" | "open" | "descriptor",
    read: () => Promise<BigIntStats>,
    observeOnly = false,
  ): Promise<BigIntStats> {
    const observation = this.slot.tail.then(async () => {
      if (observeOnly && !this.current()) return read();
      this.assertCurrent();
      const firstPath = location === "path" && this.#firstPath;
      if (firstPath) this.#firstPath = false;
      const sequence = ++this.slot.sequence;
      const previous = this.#lineage.observed;
      let stat: BigIntStats;
      try {
        stat = await read();
      } catch (error) {
        if (this.current() && location !== "descriptor" && pathLost(error)) this.#retire();
        throw error;
      }
      if (observeOnly && !this.current()) return stat;
      this.assertCurrent();
      const overlaps = sequence < this.slot.synchronousThrough;
      if (
        this.#lineage.file !== this.file ||
        breaksContinuity(previous, stat) ||
        (location === "path" && !stat.isFile())
      ) {
        this.#retire();
        if (observeOnly) return stat;
        if (overlaps || !firstPath || !this.allowsNewLineage) throw staleClaudeLog();
        this.#startLineage(stat);
      } else {
        // An ownership check can run while the asynchronous syscall is pending.
        // Only equal samples can safely share the result across that overlap.
        if (overlaps && !sameSessionLogVersion(this.#lineage.observed!, stat)) {
          if (observeOnly) return stat;
          throw staleClaudeLog();
        }
        if (!overlaps) recordStat(this.#lineage, stat, sequence);
      }
      this.#samples.set(stat, {
        sequence: overlaps ? this.slot.synchronousThrough : sequence,
        version: this.#lineage.observedVersion,
      });
      return stat;
    });
    // Reduce this sample before the next one starts, even if its caller has already moved on.
    this.slot.tail = observation.then(
      () => {},
      () => {},
    );
    return observation;
  }

  #startLineage(observed?: BigIntStats): void {
    this.slot.lineage = this.#lineage = newLineage(this.file, observed);
    this.#pageVersion = this.#lineage.pageVersion;
  }

  #retire(): void {
    retire(this.slot, this.#lineage);
  }

  /** A complete first row can disprove the identity even if the rest of the read fails. */
  observePartialOpening(opening: ClaudeOpeningRecord): void {
    this.assertCurrent();
    if (disprovesOpening(this.#lineage, opening)) this.#retire();
  }

  /** Accept only actual, contiguous bytes from one read beginning at offset zero. */
  observeOpeningBytes(position: number, prefix: Buffer): void {
    if (position !== 0 || !this.current()) return;
    const opening = completeClaudeOpening(prefix);
    if (opening) this.observePartialOpening(opening);
  }

  observeOpening(opening: ClaudeOpeningRecord, preparingPage = false): void {
    this.assertCurrent();
    if (opening.recordUnverified && this.opening && !this.opening.recordUnverified)
      throw staleClaudeLog();
    if (disprovesOpening(this.#lineage, opening)) {
      const observed = this.#lineage.observed;
      this.#retire();
      if (!preparingPage || !this.allowsNewLineage) throw staleClaudeLog();
      this.#startLineage(observed);
    }
    this.#lineage.opening = opening;
  }

  bindNativeRef(nativeRef: string): void {
    this.#lineage.nativeRef = nativeRef;
  }

  proved(generation: SessionLogGeneration): boolean {
    const proof = this.#lineage.proof;
    return (
      this.current() &&
      proof?.generation === generation &&
      proof.sequence > this.#lineage.versionConflictThrough
    );
  }

  /** The opened sample may be rejected before its page has attached a listener. */
  versionRejected(stat: BigIntStats): boolean {
    return this.#samples.get(stat)?.version.rejected === true;
  }

  candidate(generation: SessionLogGeneration, sample: BigIntStats): ClaudeLogProof {
    return { generation, sequence: this.#samples.get(sample)!.sequence };
  }

  usable(proof: ClaudeLogProof): boolean {
    return this.current() && proof.sequence > this.#lineage.versionConflictThrough;
  }

  publish(proof: ClaudeLogProof): boolean {
    if (!this.usable(proof)) return false;
    const previous = this.#lineage.proof;
    if (!previous || previous.sequence <= proof.sequence) this.#lineage.proof = proof;
    return true;
  }

  canCache(proof: ClaudeLogProof): boolean {
    const { observed, proof: latest } = this.#lineage;
    return (
      this.usable(proof) &&
      latest === proof &&
      !!observed &&
      sameSessionLogVersion(proof.generation.stat, observed)
    );
  }

  get pageVersion() {
    return this.#pageVersion;
  }

  pagesCurrent(): boolean {
    return this.current() && this.#pageVersion === this.#lineage.pageVersion;
  }

  capturePageByteObserver(): ObservePageBytes {
    const lineage = this.#lineage;
    const version = this.#pageVersion;
    return (position, bytes) => {
      if (this.attached() && this.slot.lineage === lineage && lineage.pageVersion === version)
        lineage.observePageBytes?.(position, bytes);
    };
  }

  watchPageBytes(listener: ObservePageBytes): () => void {
    if (!this.pagesCurrent()) throw staleClaudeLog();
    const lineage = this.#lineage;
    lineage.observePageBytes = listener;
    return () => {
      if (lineage.observePageBytes === listener) lineage.observePageBytes = undefined;
    };
  }

  onPageInvalidated(listener: (previous?: BigIntStats) => void): () => void {
    if (!this.pagesCurrent()) throw staleClaudeLog();
    const listeners = (this.#lineage.pageInvalidations ??= new Set());
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  /** A disproved page prefix invalidates derived pages, while the opening witness survives. */
  invalidatePages(): boolean {
    if (!this.pagesCurrent()) return false;
    this.#lineage.pageVersion++;
    if (this.#lineage.observed) invalidateSessionLogVersion(this.file, this.#lineage.observed);
    notifyPageInvalidations(this.#lineage);
    return true;
  }

  observeContentConflict(): void {
    this.invalidatePages();
  }

  retainCursor(): () => void {
    const lineage = this.#lineage;
    lineage.cursors++;
    return () => {
      lineage.cursors--;
    };
  }
}

/** Bound logical lineages separately from the shared descriptor and byte cache. */
export class ClaudeLogContinuity {
  #slots = new Map<string, Slot>();

  clear(): void {
    for (const slot of this.#slots.values()) if (slot.lineage) retire(slot, slot.lineage);
    this.#slots.clear();
  }

  start(key: string, file: string, allowsNewLineage: boolean): ClaudeLogRead {
    const slot = this.#slots.get(key) ?? {
      readers: 0,
      sequence: 0,
      synchronousThrough: 0,
      order: ++slotOrder,
      tail: Promise.resolve(),
    };
    const lineage = (slot.lineage ??= newLineage(file));
    this.#slots.delete(key);
    this.#slots.set(key, slot);
    return this.#read(key, file, slot, lineage, allowsNewLineage);
  }

  live(key: string) {
    const slot = this.#slots.get(key);
    const lineage = slot?.lineage;
    if (!slot || !lineage?.proof || !lineage.opening || lineage.opening.recordUnverified) return;
    return {
      lineage,
      reopen: () => this.#read(key, lineage.file, slot, lineage, false),
    };
  }

  observeBound(matches: (key: string, nativeRef: string) => boolean): ClaudeSourceObservation[] {
    const sources: ClaudeSourceObservation[] = [];
    for (const [key, slot] of this.#slots) {
      const lineage = slot.lineage;
      const bound = lineage?.observed;
      if (!lineage?.nativeRef || !bound || !matches(key, lineage.nativeRef)) continue;
      const current = () => this.#slots.get(key) === slot && slot.lineage === lineage;
      sources.push({
        owner: this,
        key,
        file: lineage.file,
        order: slot.order,
        asyncObserver() {
          const read = new ClaudeLogRead(lineage.file, slot, lineage, false, current, () => {});
          return {
            sample: (location, take) => read.sample(location, take, true),
            assertCurrent() {},
            observeOpeningBytes: (position, prefix) => read.observeOpeningBytes(position, prefix),
            capturePageByteObserver: () => read.capturePageByteObserver(),
          };
        },
        capturePageByteObserver(stat) {
          if (!current() || !sameSessionLogSource(bound, stat)) return;
          const read = new ClaudeLogRead(lineage.file, slot, lineage, false, current, () => {});
          return read.capturePageByteObserver();
        },
        stat(location, stat) {
          if (!current()) return;
          if (
            !stat ||
            breaksContinuity(lineage.observed, stat) ||
            (location === "path" && !stat.isFile())
          ) {
            retire(slot, lineage);
            return;
          }
          slot.synchronousThrough = ++slot.sequence;
          recordStat(lineage, stat, slot.sequence);
        },
        pathFailed(error) {
          if (current() && pathLost(error)) retire(slot, lineage);
        },
        opening(stat, prefix) {
          if (
            !current() ||
            !lineage.opening ||
            lineage.opening.recordUnverified ||
            !sameSessionLogSource(bound, stat)
          )
            return true;
          const opening = completeClaudeOpening(prefix);
          if (opening && disprovesOpening(lineage, opening)) retire(slot, lineage);
          return opening !== undefined;
        },
      });
    }
    return sources;
  }

  #read(key: string, file: string, slot: Slot, lineage: Lineage, allowsNewLineage: boolean) {
    slot.readers++;
    return new ClaudeLogRead(
      file,
      slot,
      lineage,
      allowsNewLineage,
      () => this.#slots.get(key) === slot,
      () => {
        slot.readers--;
        this.#trim(key);
      },
    );
  }

  #trim(keep: string): void {
    if (this.#slots.size <= MAX_SOURCES) return;
    for (const [key, slot] of this.#slots) {
      if (key === keep || slot.readers || slot.lineage?.cursors) continue;
      if (slot.lineage) retire(slot, slot.lineage);
      this.#slots.delete(key);
      if (this.#slots.size <= MAX_SOURCES) return;
    }
  }
}

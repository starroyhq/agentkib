import { randomBytes } from "node:crypto";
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

const MAX_SOURCES = 128;

export type ClaudeOpeningRecord = { fingerprint: string; recordUnverified?: true };
export type ClaudeLogProof = { generation: SessionLogGeneration; sequence: number };

type Lineage = {
  readonly file: string;
  readonly scope: string;
  observed?: BigIntStats;
  uncertainThrough: number;
  opening?: ClaudeOpeningRecord;
  proof?: ClaudeLogProof;
  cursors: number;
};
type Slot = {
  lineage?: Lineage;
  tail: Promise<void>;
  sequence: number;
  readers: number;
};

function newLineage(file: string, observed?: BigIntStats): Lineage {
  return {
    file,
    scope: randomBytes(16).toString("base64url"),
    observed,
    uncertainThrough: -1,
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

/** Each request holds its original lineage. Only the slot owns the highest observed size. */
export class ClaudeLogRead implements SessionLogObserver {
  #lineage: Lineage;
  #firstPath = true;
  #lastSample = -1;
  readonly #sequences = new WeakMap<BigIntStats, number>();

  constructor(
    readonly file: string,
    private readonly slot: Slot,
    lineage: Lineage,
    private readonly allowsNewLineage: boolean,
    private readonly attached: () => boolean,
    readonly release: () => void,
  ) {
    this.#lineage = lineage;
  }

  get scope() {
    return this.#lineage.scope;
  }

  get opening() {
    return this.#lineage.opening;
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
  ): Promise<BigIntStats> {
    const observation = this.slot.tail.then(async () => {
      this.assertCurrent();
      const firstPath = location === "path" && this.#firstPath;
      if (firstPath) this.#firstPath = false;
      const sequence = ++this.slot.sequence;
      this.#lastSample = sequence;
      let stat: BigIntStats;
      try {
        stat = await read();
      } catch (error) {
        if (this.current() && location !== "descriptor" && pathLost(error)) this.#retire();
        throw error;
      }
      this.assertCurrent();
      const previous = this.#lineage.observed;
      if (
        this.#lineage.file !== this.file ||
        (previous && (!sameSessionLogSource(previous, stat) || stat.size < previous.size))
      ) {
        this.#retire();
        if (!firstPath || !this.allowsNewLineage) throw staleClaudeLog();
        this.slot.lineage = this.#lineage = newLineage(this.file, stat);
      } else {
        if (previous?.size === stat.size && !sameSessionLogVersion(previous, stat))
          this.#lineage.uncertainThrough = sequence;
        this.#lineage.observed = stat;
      }
      this.#sequences.set(stat, sequence);
      return stat;
    });
    // Reduce this sample before the next one starts, even if its caller has already moved on.
    this.slot.tail = observation.then(
      () => {},
      () => {},
    );
    return observation;
  }

  #retire(): void {
    const { file, observed } = this.#lineage;
    if (observed) invalidateSessionLogVersion(file, observed);
    this.slot.lineage = undefined;
  }

  observeOpening(opening: ClaudeOpeningRecord, preparingPage = false): void {
    this.assertCurrent();
    if (this.opening && this.opening.fingerprint !== opening.fingerprint) {
      const observed = this.#lineage.observed;
      this.#retire();
      if (!preparingPage || !this.allowsNewLineage) throw staleClaudeLog();
      this.slot.lineage = this.#lineage = newLineage(this.file, observed);
    }
    this.#lineage.opening = opening;
  }

  proved(generation: SessionLogGeneration): boolean {
    const proof = this.#lineage.proof;
    return (
      this.current() &&
      proof?.generation === generation &&
      proof.sequence > this.#lineage.uncertainThrough
    );
  }

  candidate(generation: SessionLogGeneration, sample: BigIntStats): ClaudeLogProof {
    return { generation, sequence: this.#sequences.get(sample)! };
  }

  usable(proof: ClaudeLogProof): boolean {
    return this.current() && proof.sequence > this.#lineage.uncertainThrough;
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

  uncertain(): void {
    if (!this.current() || this.#lastSample < (this.#lineage.proof?.sequence ?? -1)) return;
    this.#lineage.uncertainThrough = Math.max(this.#lineage.uncertainThrough, this.#lastSample);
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
    for (const { lineage } of this.#slots.values())
      if (lineage?.observed) invalidateSessionLogVersion(lineage.file, lineage.observed);
    this.#slots.clear();
  }

  start(key: string, file: string, allowsNewLineage: boolean): ClaudeLogRead {
    const slot = this.#slots.get(key) ?? { readers: 0, sequence: 0, tail: Promise.resolve() };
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
    for (const [key, { readers, lineage }] of this.#slots) {
      if (key === keep || readers || lineage?.cursors) continue;
      if (lineage?.observed) invalidateSessionLogVersion(lineage.file, lineage.observed);
      this.#slots.delete(key);
      if (this.#slots.size <= MAX_SOURCES) return;
    }
  }
}

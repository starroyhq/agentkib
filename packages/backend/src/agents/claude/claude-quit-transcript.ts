import { createHash } from "node:crypto";
import { lstatSync, type BigIntStats } from "node:fs";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { isReparseOrSymlink } from "../../native-files";
import { historyReadResult } from "../../read-state-history";
import type { ReadCheckpoint } from "../../read-state-ledger";
import { claudeTurnStart } from "../../session-event-parser";
import { SESSION_LOG_BLOCK_BYTES, type SessionLogSnapshot } from "../../session-log-reader";
import { readVerifiedClaudeTail } from "./claude-terminal-turn-evidence";
import {
  createClaudeInputReadBudget,
  parseClaudeTranscriptMark,
  readClaudeInputBytes,
  type ClaudeInputReadBudget,
} from "./claude-transcript-mark";

// Quit reads at most 64 MiB after admission, in 64 KiB blocks, with a 512 KiB
// per-record parse limit and a one-second deadline including open and stat.
// The checkpoint hashes the last 64 KiB at its offset, regardless of log size.
const MAX_SUFFIX_BYTES = 64 * 1024 * 1024;
const MAX_ROW_BYTES = 512 * 1024;
const TAIL_BYTES = SESSION_LOG_BLOCK_BYTES;
const DEADLINE_MS = 1_000;
const NEWLINE = 10;

export type ClaudeQuitTranscriptProof = {
  dev: string;
  ino: string;
  birthtimeNs: string;
  mtimeNs: string;
  ctimeNs: string;
  offset: number;
  tailDigest: string;
};

export type ClaudeQuitTurnObservation = {
  proof: ClaudeQuitTranscriptProof;
  state: "open" | "finished" | "unknown";
};

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function parseClaudeQuitTranscriptProof(
  value: unknown,
): ClaudeQuitTranscriptProof | undefined {
  if (!object(value)) return;
  const { dev, ino, birthtimeNs, mtimeNs, ctimeNs, offset, tailDigest } = value;
  const unsigned = (part: unknown): part is string =>
    typeof part === "string" && /^\d{1,32}$/.test(part);
  const timestamp = (part: unknown): part is string =>
    typeof part === "string" && /^-?\d{1,32}$/.test(part);
  if (
    unsigned(dev) &&
    unsigned(ino) &&
    timestamp(birthtimeNs) &&
    timestamp(mtimeNs) &&
    timestamp(ctimeNs) &&
    typeof offset === "number" &&
    Number.isSafeInteger(offset) &&
    offset >= 0 &&
    typeof tailDigest === "string" &&
    /^[0-9a-f]{64}$/.test(tailDigest)
  )
    return { dev, ino, birthtimeNs, mtimeNs, ctimeNs, offset, tailDigest };
}

type Incarnation = Pick<ClaudeQuitTranscriptProof, "dev" | "ino" | "birthtimeNs">;

function incarnation(file: BigIntStats): Incarnation {
  return { dev: String(file.dev), ino: String(file.ino), birthtimeNs: String(file.birthtimeNs) };
}

function sameIncarnation(left: Incarnation, right: Incarnation): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}

function matchesVersion(file: BigIntStats, proof: ClaudeQuitTranscriptProof): boolean {
  return (
    file.isFile() &&
    sameIncarnation(incarnation(file), proof) &&
    file.size === BigInt(proof.offset) &&
    String(file.mtimeNs) === proof.mtimeNs &&
    String(file.ctimeNs) === proof.ctimeNs
  );
}

/** The async digest was checked before this final synchronous send guard. */
export function matchesClaudeQuitTranscriptVersion(
  transcript: string,
  proof: ClaudeQuitTranscriptProof,
): boolean {
  try {
    const file = lstatSync(transcript, { bigint: true });
    return matchesVersion(file, proof) && !isReparseOrSymlink(transcript, file);
  } catch {
    return false;
  }
}

const readingTranscripts = new Set<string>();

async function readWithinBudget<T>(
  transcript: string,
  read: (
    log: SessionLogSnapshot,
    version: BigIntStats,
    budget: ClaudeInputReadBudget,
  ) => Promise<T | undefined>,
): Promise<T | undefined> {
  if (readingTranscripts.has(transcript)) return;
  readingTranscripts.add(transcript);
  const budget = createClaudeInputReadBudget({
    maxBytes: MAX_SUFFIX_BYTES + 2 * TAIL_BYTES + 1,
    timeoutMs: DEADLINE_MS,
  });
  // A timed-out filesystem call can still be in flight. A second observation
  // does not start until the first descriptor has actually drained.
  const reading = readVerifiedClaudeTail(transcript, (log, version) =>
    read(log, version, budget),
  ).finally(() => readingTranscripts.delete(transcript));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), DEADLINE_MS);
    timer.unref();
  });
  try {
    const result = await Promise.race([reading, timeout]);
    return performance.now() < budget.deadline ? result : undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function readRange(
  log: SessionLogSnapshot,
  budget: ClaudeInputReadBudget,
  position: number,
  length: number,
): Promise<Buffer | undefined> {
  const buffer = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await readClaudeInputBytes(
      log,
      budget,
      buffer,
      filled,
      length - filled,
      position + filled,
    );
    if (!bytesRead) return;
    filled += bytesRead;
  }
  return buffer;
}

async function tailDigest(log: SessionLogSnapshot, budget: ClaudeInputReadBudget, offset: number) {
  const length = Math.min(TAIL_BYTES, offset);
  const bytes = await readRange(log, budget, offset - length, length);
  return bytes && createHash("sha256").update(bytes).digest("hex");
}

async function checkpoint(
  log: SessionLogSnapshot,
  file: BigIntStats,
  budget: ClaudeInputReadBudget,
): Promise<ClaudeQuitTranscriptProof | undefined> {
  const offset = Number(file.size);
  const digest = await tailDigest(log, budget, offset);
  if (!digest) return;
  return {
    ...incarnation(file),
    mtimeNs: String(file.mtimeNs),
    ctimeNs: String(file.ctimeNs),
    offset,
    tailDigest: digest,
  };
}

type ScanState = ClaudeQuitTurnObservation["state"];

function applyRow(
  row: Record<string, unknown>,
  pos: number,
  cursor: ReadCheckpoint,
  turnId: string,
  state: ScanState,
  terminalOnly: boolean,
): ScanState {
  if (terminalOnly && row.turn_id !== turnId) return state;
  const previous = cursor.lastTurnId;
  const terminal = historyReadResult("claude-code", row, pos, cursor);
  if (terminal) {
    if (terminal.turnId === turnId) return "finished";
    if (terminal.turnId === cursor.lastTurnId) cursor.lastTurnId = null;
    return state;
  }
  if (terminalOnly) return state;
  if (state === "open" && cursor.lastTurnId !== previous) return "finished";
  return cursor.lastTurnId === turnId &&
    row.type === "user" &&
    row.uuid === turnId &&
    claudeTurnStart(row, pos) !== undefined
    ? "open"
    : state;
}

async function scanSuffix(
  log: SessionLogSnapshot,
  budget: ClaudeInputReadBudget,
  transcript: string,
  nativeId: string,
  turnId: string,
  from: number,
  to: number,
  initial: ScanState,
  terminalOnly = false,
): Promise<ScanState> {
  if (to - from > MAX_SUFFIX_BYTES) return "unknown";
  if (from === to) return initial;
  const preceding = from === 0 ? NEWLINE : (await readRange(log, budget, from - 1, 1))?.[0];
  if (preceding === undefined) return "unknown";
  // Admission can race an older row already being appended. Its remaining bytes
  // do not prove the newly admitted input.
  let skipPartial = preceding !== NEWLINE;
  const cursor: ReadCheckpoint = {
    file: transcript,
    identity: "",
    offset: from,
    baselineEnd: from,
    lastItemId: null,
    lastTurnId: initial === "open" ? turnId : null,
  };
  const decoder = new TextDecoder("utf8", { fatal: true });
  let state = initial;
  let rowStart = from;
  let parts: Buffer[] = [];
  for (let position = from, blocks = 0; position < to; blocks++) {
    if (blocks > 0 && blocks % 16 === 0) await yieldToEventLoop();
    const chunk = await readRange(
      log,
      budget,
      position,
      Math.min(SESSION_LOG_BLOCK_BYTES, to - position),
    );
    if (!chunk) return "unknown";
    for (let index = 0; index < chunk.length;) {
      const newline = chunk.indexOf(NEWLINE, index);
      const end = newline < 0 ? chunk.length : newline;
      if (!skipPartial) {
        if (position + end - rowStart > MAX_ROW_BYTES) return "unknown";
        if (end > index) parts.push(chunk.subarray(index, end));
        if (newline >= 0 && parts.length) {
          let row: unknown;
          try {
            const line = decoder.decode(parts.length === 1 ? parts[0] : Buffer.concat(parts));
            if (line.trim()) row = JSON.parse(line);
          } catch {
            return "unknown";
          }
          if (object(row) && row.sessionId === nativeId) {
            state = applyRow(row, rowStart, cursor, turnId, state, terminalOnly);
            if (state === "finished") return state;
          }
        }
      }
      if (newline < 0) break;
      skipPartial = false;
      parts = [];
      index = end + 1;
      rowStart = position + index;
    }
    position += chunk.length;
  }
  return rowStart === to ? state : "unknown";
}

export function observeClaudeQuitTurn(
  transcript: string,
  nativeId: string,
  turnId: string,
  value: unknown,
): Promise<ClaudeQuitTurnObservation | undefined> {
  const mark = parseClaudeTranscriptMark(value, nativeId);
  return readWithinBudget(transcript, async (log, file, budget) => {
    const proof = await checkpoint(log, file, budget);
    if (!proof) return;
    const state =
      mark &&
      mark.size <= proof.offset &&
      (mark.dev === undefined ||
        (proof.dev === mark.dev &&
          proof.ino === mark.ino &&
          proof.birthtimeNs === mark.birthtimeNs))
        ? await scanSuffix(
            log,
            budget,
            transcript,
            nativeId,
            turnId,
            mark.size,
            proof.offset,
            "unknown",
          )
        : "unknown";
    return { proof, state };
  });
}

export function observeClaudeQuitStop(
  transcript: string,
  nativeId: string,
  turnId: string,
  before: ClaudeQuitTurnObservation,
): Promise<ClaudeQuitTurnObservation | undefined> {
  return readWithinBudget(transcript, async (log, file, budget) => {
    const old = before.proof;
    const sameVersion = matchesVersion(file, old);
    if (
      Number(file.size) < old.offset ||
      (Number(file.size) === old.offset && !sameVersion) ||
      !sameIncarnation(incarnation(file), old) ||
      (await tailDigest(log, budget, old.offset)) !== old.tailDigest
    )
      return;
    const proof = sameVersion ? old : await checkpoint(log, file, budget);
    if (!proof) return;
    // After an uncertain start, only a native terminal naming this precise turn
    // can prove it finished. The append cannot authorize a continuation.
    const state =
      before.state === "finished"
        ? before.state
        : await scanSuffix(
            log,
            budget,
            transcript,
            nativeId,
            turnId,
            old.offset,
            proof.offset,
            before.state,
            before.state === "unknown",
          );
    return { proof, state };
  });
}

export async function verifyClaudeQuitTranscript(
  transcript: string,
  proof: ClaudeQuitTranscriptProof,
) {
  return (
    (await readWithinBudget(
      transcript,
      async (log, file, budget) =>
        matchesVersion(file, proof) &&
        (await tailDigest(log, budget, proof.offset)) === proof.tailDigest,
    )) === true
  );
}

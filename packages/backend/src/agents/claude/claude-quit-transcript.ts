import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type BigIntStats,
} from "node:fs";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { isReparseOrSymlink } from "../../native-files";
import { historyReadResult } from "../../read-state-history";
import type { ReadCheckpoint } from "../../read-state-ledger";
import { claudeTurnStart } from "../../session-event-parser";
import { SESSION_LOG_BLOCK_BYTES, type SessionLogSnapshot } from "../../session-log-reader";
import type { ClaudeQuitValidationCheck } from "../../sessions/claude-quit-validation-trace";
import { readVerifiedClaudeTail } from "./claude-terminal-turn-evidence";
import {
  createClaudeInputReadBudget,
  parseClaudeTranscriptMark,
  readClaudeInputBytes,
  type ClaudeInputReadBudget,
} from "./claude-transcript-mark";

// Quit reads at most 64 MiB after admission, in 64 KiB blocks, with a 16 MiB
// per-record parse limit and a one-second deadline including open and stat.
// The checkpoint hashes the last 64 KiB at its offset, regardless of log size.
const MAX_SUFFIX_BYTES = 64 * 1024 * 1024;
const MAX_ROW_BYTES = 16 * 1024 * 1024;
const MAX_STEERING_IDS = 128;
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

export type ClaudeQuitTurnObservation = { proof: ClaudeQuitTranscriptProof } & (
  | { state: "open"; admissionOffset: number; steeringIds: ReadonlySet<string> }
  | { state: "finished" | "unknown" }
);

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

function versionMismatch(file: BigIntStats, proof: ClaudeQuitTranscriptProof) {
  if (!file.isFile()) return "transcript-type";
  if (!sameIncarnation(incarnation(file), proof)) return "transcript-identity";
  if (file.size !== BigInt(proof.offset)) return "transcript-size";
  if (String(file.mtimeNs) !== proof.mtimeNs || String(file.ctimeNs) !== proof.ctimeNs)
    return "transcript-timestamps";
}

function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Recheck at most 64 KiB just before stdin dispatch, even on coarse-timestamp filesystems. */
export function checkClaudeQuitTranscriptVersion(
  transcript: string,
  proof: ClaudeQuitTranscriptProof,
): ClaudeQuitValidationCheck | undefined {
  try {
    const file = lstatSync(transcript, { bigint: true });
    const mismatch = versionMismatch(file, proof);
    if (mismatch) return mismatch;
    if (isReparseOrSymlink(transcript, file)) return "transcript-type";
    const fd = openSync(
      transcript,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const mismatch = versionMismatch(fstatSync(fd, { bigint: true }), proof);
      if (mismatch) return mismatch;
      const bytes = Buffer.allocUnsafe(Math.min(TAIL_BYTES, proof.offset));
      const start = proof.offset - bytes.length;
      let filled = 0;
      while (filled < bytes.length) {
        const count = readSync(fd, bytes, filled, bytes.length - filled, start + filled);
        if (!count) return "transcript-read";
        filled += count;
      }
      if (digest(bytes) !== proof.tailDigest) return "transcript-tail";
      const after = versionMismatch(fstatSync(fd, { bigint: true }), proof);
      if (after) return after;
      const current = lstatSync(transcript, { bigint: true });
      return (
        versionMismatch(current, proof) ??
        (isReparseOrSymlink(transcript, current) ? "transcript-type" : undefined)
      );
    } finally {
      closeSync(fd);
    }
  } catch {
    return "transcript-read";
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
  return bytes && digest(bytes);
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
  {
    from,
    to,
    terminalOnly = false,
    steeringIds,
  }: { from: number; to: number; terminalOnly?: boolean; steeringIds?: ReadonlySet<string> },
): Promise<ScanState> {
  if (from >= to || to - from > MAX_SUFFIX_BYTES) return "unknown";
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
    lastTurnId: null,
  };
  const decoder = new TextDecoder("utf8", { fatal: true });
  let state: ScanState = "unknown";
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
          if (
            object(row) &&
            row.sessionId === nativeId &&
            !(row.type === "user" && typeof row.uuid === "string" && steeringIds?.has(row.uuid))
          ) {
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
  steeringIds?: readonly string[],
): Promise<ClaudeQuitTurnObservation | undefined> {
  const mark = parseClaudeTranscriptMark(value, nativeId);
  return readWithinBudget(transcript, async (log, file, budget) => {
    const proof = await checkpoint(log, file, budget);
    if (!proof) return;
    if (
      !mark ||
      mark.size > proof.offset ||
      (steeringIds?.length ?? 0) > MAX_STEERING_IDS ||
      (mark.dev !== undefined &&
        (proof.dev !== mark.dev ||
          proof.ino !== mark.ino ||
          proof.birthtimeNs !== mark.birthtimeNs))
    )
      return { proof, state: "unknown" };
    const steering = new Set(steeringIds?.filter((id) => id !== turnId));
    const state = await scanSuffix(log, budget, transcript, nativeId, turnId, {
      from: mark.size,
      to: proof.offset,
      steeringIds: steering,
    });
    return state === "open"
      ? { proof, state, admissionOffset: mark.size, steeringIds: steering }
      : { proof, state };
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
    const sameVersion = versionMismatch(file, old) === undefined;
    if (
      Number(file.size) < old.offset ||
      (Number(file.size) === old.offset && !sameVersion) ||
      !sameIncarnation(incarnation(file), old) ||
      (await tailDigest(log, budget, old.offset)) !== old.tailDigest
    )
      return;
    if (sameVersion) return before;
    const proof = await checkpoint(log, file, budget);
    if (!proof) return;
    if (before.state === "finished") return { proof, state: "finished" };
    if (before.state === "open") {
      // Growth and a matching boundary do not rule out a rewrite earlier in
      // the marked suffix. Prove the open turn again before saving the checkpoint.
      const state = await scanSuffix(log, budget, transcript, nativeId, turnId, {
        from: before.admissionOffset,
        to: proof.offset,
        steeringIds: before.steeringIds,
      });
      return state === "open" ? { ...before, proof } : { proof, state };
    }
    // After an uncertain start, only a native terminal naming this precise turn
    // can prove it finished. The append cannot authorize a continuation.
    const state = await scanSuffix(log, budget, transcript, nativeId, turnId, {
      from: old.offset,
      to: proof.offset,
      terminalOnly: true,
    });
    return { proof, state: state === "finished" ? state : "unknown" };
  });
}

export async function checkClaudeQuitTranscript(
  transcript: string,
  proof: ClaudeQuitTranscriptProof,
): Promise<ClaudeQuitValidationCheck | undefined> {
  const result = await readWithinBudget(transcript, async (log, file, budget) => {
    const mismatch = versionMismatch(file, proof);
    if (mismatch) return mismatch;
    const tail = await tailDigest(log, budget, proof.offset);
    if (tail === undefined) return "transcript-read";
    return tail !== proof.tailDigest ? "transcript-tail" : true;
  });
  return result === true ? undefined : (result ?? "transcript-read");
}

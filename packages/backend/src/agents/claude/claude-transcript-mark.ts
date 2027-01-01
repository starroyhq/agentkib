import { lstatSync, type BigIntStats } from "node:fs";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { isReparseOrSymlink } from "../../native-files";
import { SESSION_LOG_BLOCK_BYTES, type SessionLogSnapshot } from "../../session-log-reader";
import { readVerifiedClaudeTail } from "./claude-terminal-turn-evidence";

export const MAX_CLAUDE_MARK_SCAN_BYTES = 256 * 1024 * 1024;
export const MAX_CLAUDE_INPUT_ROW_BYTES = 32 * 1024 * 1024;
const MAX_SCAN_CURSORS = 128;
const NEWLINE = 10;

export type ClaudeInputReadBudget = {
  remainingBytes: number;
  readonly deadline: number;
};

export function createClaudeInputReadBudget({
  maxBytes = MAX_CLAUDE_MARK_SCAN_BYTES,
  timeoutMs = Infinity,
}: { maxBytes?: number; timeoutMs?: number } = {}): ClaudeInputReadBudget {
  return {
    remainingBytes: Math.max(0, Math.min(Math.floor(maxBytes), MAX_CLAUDE_MARK_SCAN_BYTES)),
    deadline: performance.now() + timeoutMs,
  };
}

export function claudeInputReadBytesAvailable(budget: ClaudeInputReadBudget): number {
  return performance.now() < budget.deadline ? budget.remainingBytes : 0;
}

export async function readClaudeInputBytes(
  log: SessionLogSnapshot,
  budget: ClaudeInputReadBudget,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number,
  observeOpening?: (bytesRead: number) => void,
): Promise<{ bytesRead: number }> {
  const count = Math.min(length, claudeInputReadBytesAvailable(budget));
  if (count === 0) return { bytesRead: 0 };
  budget.remainingBytes -= count;
  let bytesRead = 0;
  try {
    const result = await log.readCurrent(buffer, offset, count, position, (count) => {
      bytesRead = count;
      observeOpening?.(count);
    });
    bytesRead = result.bytesRead;
    return result;
  } finally {
    budget.remainingBytes += count - bytesRead;
  }
}

export type ClaudeTranscriptMark = {
  nativeId: string;
  size: number;
  dev?: string;
  ino?: string;
  birthtimeNs?: string;
};

/** Capture only metadata, synchronously before the command can reach the native writer. */
export function captureClaudeTranscriptMark(
  transcript: string | undefined,
  nativeId: string,
  matches?: (file: BigIntStats) => boolean,
): ClaudeTranscriptMark | undefined {
  if (transcript === undefined) return { nativeId, size: 0 };
  try {
    const file = lstatSync(transcript, { bigint: true });
    if (
      !file.isFile() ||
      isReparseOrSymlink(transcript, file) ||
      file.size > BigInt(Number.MAX_SAFE_INTEGER) ||
      (matches && !matches(file))
    )
      return undefined;
    return { nativeId, size: Number(file.size), ...identity(file) };
  } catch {
    return undefined;
  }
}

function identity(file: BigIntStats) {
  return { dev: String(file.dev), ino: String(file.ino), birthtimeNs: String(file.birthtimeNs) };
}

export function parseClaudeTranscriptMark(
  value: unknown,
  nativeId: string,
): ClaudeTranscriptMark | undefined {
  if (!value || typeof value !== "object") return undefined;
  const mark = value as Partial<ClaudeTranscriptMark>;
  if (
    mark.nativeId !== nativeId ||
    typeof mark.size !== "number" ||
    !Number.isSafeInteger(mark.size) ||
    mark.size < 0
  )
    return undefined;
  if (mark.dev === undefined && mark.ino === undefined && mark.birthtimeNs === undefined)
    return mark.size === 0 ? { nativeId, size: 0 } : undefined;
  return typeof mark.dev === "string" &&
    typeof mark.ino === "string" &&
    typeof mark.birthtimeNs === "string" &&
    /^\d+$/.test(mark.dev) &&
    /^\d+$/.test(mark.ino) &&
    /^\d+$/.test(mark.birthtimeNs)
    ? { nativeId, size: mark.size, dev: mark.dev, ino: mark.ino, birthtimeNs: mark.birthtimeNs }
    : undefined;
}

function matchesFile(mark: ClaudeTranscriptMark, current: ReturnType<typeof identity>) {
  return (
    mark.dev === undefined ||
    (mark.dev === current.dev &&
      mark.ino === current.ino &&
      mark.birthtimeNs === current.birthtimeNs)
  );
}

type Cursor = { offset: number; skipLine: boolean; skippedLargeRow: boolean };
export type ClaudeMarkedInputRead =
  | { status: "delivered"; coverage: "complete" }
  | { status: "unconfirmed"; coverage: "complete" | "partial" | "unknown" };
const unavailable: ClaudeMarkedInputRead = { status: "unconfirmed", coverage: "unknown" };
const incomplete = { status: "unconfirmed", coverage: "partial" } as const;
const cursors = new Map<string, Cursor>();

async function readBlock(
  log: SessionLogSnapshot,
  budget: ClaudeInputReadBudget,
  offset: number,
  length: number,
) {
  const bytes = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await readClaudeInputBytes(
      log,
      budget,
      bytes,
      filled,
      length - filled,
      offset + filled,
    );
    if (!bytesRead)
      return !claudeInputReadBytesAvailable(budget) && filled
        ? bytes.subarray(0, filled)
        : undefined;
    filled += bytesRead;
  }
  return bytes;
}

/** Search the post-claim range without decoding unrelated JSONL records. Cursors live only in RAM. */
export async function scanClaudeMarkedRange(
  transcript: string,
  nativeId: string,
  value: unknown,
  scope: readonly (string | undefined)[],
  match: (line: readonly Buffer[]) => boolean,
  budget: ClaudeInputReadBudget,
): Promise<ClaudeMarkedInputRead | "fallback"> {
  const mark = parseClaudeTranscriptMark(value, nativeId);
  if (!mark) return "fallback";
  const result = await readVerifiedClaudeTail(transcript, async (log, file) => {
    const current = identity(file);
    const size = Number(file.size);
    if (!matchesFile(mark, current) || size < mark.size) return "fallback" as const;
    const key = JSON.stringify([transcript, scope, mark, current]);
    const previous = cursors.get(key);
    const cursor = previous && previous.offset <= size ? previous : undefined;
    let lineStart = cursor?.offset ?? mark.size;
    const start = lineStart;
    if (start === size) {
      const footer = size === 0 ? NEWLINE : (await readBlock(log, budget, size - 1, 1))?.[0];
      if (footer === undefined && !claudeInputReadBytesAvailable(budget))
        return { key, next: cursor, outcome: incomplete };
      return {
        key,
        outcome:
          footer === NEWLINE && !cursor?.skippedLargeRow
            ? ({ status: "unconfirmed", coverage: "complete" } as const)
            : unavailable,
      };
    }
    // The mark may have landed inside a row another writer was appending. That
    // row started before this claim and cannot identify its input.
    const preceding =
      cursor || start === 0 ? NEWLINE : (await readBlock(log, budget, start - 1, 1))?.[0];
    if (preceding === undefined)
      return !claudeInputReadBytesAvailable(budget) ? { key, outcome: incomplete } : undefined;
    let skipLine = cursor?.skipLine ?? preceding !== NEWLINE;
    let skippedLargeRow = cursor?.skippedLargeRow ?? false;
    // Reserve a byte for the footer if this pass cannot reach EOF in full.
    const available = claudeInputReadBytesAvailable(budget);
    const end = size - start <= available ? size : start + Math.max(0, available - 1);
    let parts: Buffer[] = [];
    let position = start;
    for (let blocks = 0; position < end; blocks++) {
      if (blocks > 0 && blocks % 32 === 0) await yieldToEventLoop();
      const chunk = await readBlock(
        log,
        budget,
        position,
        Math.min(SESSION_LOG_BLOCK_BYTES, end - position),
      );
      if (!chunk) {
        if (claudeInputReadBytesAvailable(budget)) return undefined;
        break;
      }
      let seen: number | undefined;
      for (let index = 0; index < chunk.length;) {
        const newline = chunk.indexOf(NEWLINE, index);
        const boundary = newline === -1 ? chunk.length : newline;
        if (!skipLine) {
          if (position + boundary - lineStart > MAX_CLAUDE_INPUT_ROW_BYTES) {
            skipLine = true;
            skippedLargeRow = true;
            parts = [];
          } else if (boundary > index) {
            parts.push(chunk.subarray(index, boundary));
          }
        }
        if (newline === -1) break;
        if (!skipLine && parts.length && match(parts)) {
          seen = lineStart;
          break;
        }
        parts = [];
        skipLine = false;
        index = boundary + 1;
        lineStart = position + index;
      }
      position += chunk.length;
      if (seen !== undefined) {
        const footer =
          position === size ? chunk.at(-1) : (await readBlock(log, budget, size - 1, 1))?.[0];
        if (footer === undefined && !claudeInputReadBytesAvailable(budget)) {
          const next = { offset: seen, skipLine: false, skippedLargeRow };
          return { key, next, outcome: incomplete };
        }
        return {
          key,
          outcome:
            footer === NEWLINE
              ? ({ status: "delivered", coverage: "complete" } as const)
              : unavailable,
        };
      }
    }
    if (position < size) {
      const next = { offset: skipLine ? position : lineStart, skipLine, skippedLargeRow };
      return { key, next, outcome: incomplete };
    }
    return {
      key,
      outcome:
        lineStart === size && !skippedLargeRow
          ? ({ status: "unconfirmed", coverage: "complete" } as const)
          : unavailable,
    };
  });
  if (result === "fallback") return result;
  if (!result) return unavailable;
  cursors.delete(result.key);
  if (result.next) {
    if (cursors.size >= MAX_SCAN_CURSORS) cursors.delete(cursors.keys().next().value!);
    cursors.set(result.key, result.next);
  }
  return result.outcome;
}

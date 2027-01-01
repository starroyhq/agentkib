import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type BigIntStats,
} from "node:fs";
import {
  observeClaudeTranscriptDescriptor,
  observeClaudeTranscriptOpening,
  openObservedClaudeTranscript,
  sampleClaudeTranscriptPath,
} from "./sessions/claude-source-observation";

export const JSON_LINE_READ_BLOCK_BYTES = 64 * 1024;
/** Snapshot-length streaming keeps native metadata discovery independent of transcript size. */
export function* jsonLines(
  file: string,
  options: {
    bytes: number;
    lines?: number;
    rejectOversized?: boolean;
    onRead?: (bytes: number) => void;
    readLimit?: () => number;
    onOpen?: (stat: BigIntStats) => void;
    observeTranscript?: boolean;
  },
): Generator<{ line: number; value: unknown }> {
  const path = options.observeTranscript
    ? sampleClaudeTranscriptPath(file, () => lstatSync(file, { bigint: true }))
    : lstatSync(file);
  if (!path.isFile()) throw new Error("Transcript must be a regular file");
  const fd = options.observeTranscript
    ? openObservedClaudeTranscript(file)
    : openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const observed =
      options.observeTranscript || options.onOpen ? fstatSync(fd, { bigint: true }) : undefined;
    const metadata = observed ?? fstatSync(fd);
    if (observed) {
      if (options.observeTranscript) observeClaudeTranscriptDescriptor(file, observed);
      options.onOpen?.(observed);
    }
    const opening =
      observed && options.observeTranscript
        ? observeClaudeTranscriptOpening(file, observed)
        : undefined;
    if (!metadata.isFile()) throw new Error("Transcript must be a regular file");
    if (options.rejectOversized && metadata.size > options.bytes)
      throw new Error("Transcript exceeds the 256 MiB read limit");
    const length = Math.min(Number(metadata.size), options.bytes),
      block = Buffer.allocUnsafe(JSON_LINE_READ_BLOCK_BYTES);
    let position = 0,
      number = 0,
      size = 0,
      oversized = false;
    let fragments: Buffer[] = [];
    while (position < length && number < (options.lines ?? Infinity)) {
      const allowed = Math.min(block.length, length - position, options.readLimit?.() ?? Infinity);
      if (allowed <= 0) return;
      const count = readSync(fd, block, 0, allowed, position);
      options.onRead?.(count);
      if (!count) break;
      opening?.(position, block.subarray(0, count));
      position += count;
      let start = 0;
      for (let i = 0; i < count; i++)
        if (block[i] === 10) {
          number++;
          const part = block.subarray(start, i + 1);
          size += part.length;
          if (!oversized && size <= 4 * 1024 * 1024) {
            fragments.push(Buffer.from(part));
            try {
              const value: unknown = JSON.parse(
                new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
                  Buffer.concat(fragments, size),
                ),
              );
              yield { line: number, value };
            } catch {}
          }
          fragments = [];
          size = 0;
          oversized = false;
          start = i + 1;
          if (number >= (options.lines ?? Infinity)) break;
        }
      if (number >= (options.lines ?? Infinity)) break;
      if (start < count) {
        const part = block.subarray(start, count);
        size += part.length;
        if (size > 4 * 1024 * 1024) {
          oversized = true;
          fragments = [];
        } else if (!oversized) fragments.push(Buffer.from(part));
      }
    }
  } finally {
    closeSync(fd);
  }
}

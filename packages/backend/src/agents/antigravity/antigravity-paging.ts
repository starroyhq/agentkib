import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { parseAntigravityReplay } from "./antigravity-replay";
import type { AntigravitySession } from "./antigravity-sessions";
import type { ConversationEvent, ConversationEventPage } from "../../session-events";
import { UNRETAINED_CURSOR } from "../../session-paging";
export interface AntigravityHistory {
  executable(): string;
  strictSnapshot?: true;
  resolve(nativeRef: string, deadline: number, workspace?: string): Promise<AntigravitySession>;
  replay(
    nativeRef: string,
    deadline: number,
    workspace: string | undefined,
    preserveCursorSource: boolean,
  ): Promise<{ session: AntigravitySession; updates: Record<string, unknown>[] }>;
}
interface Snapshot {
  id: bigint;
  bound: boolean;
  executable: string;
  nativeRef: string;
  workspace: string;
  created: number;
  bytes: number;
  events: ConversationEvent[];
  warnings: string[];
}
type Cursor =
  | { type: "latest" }
  | { type: "legacy"; end: bigint }
  | { type: "snapshot"; id: bigint; end: bigint; bound: boolean };
const MAX_BYTES = 256 * 1024 * 1024,
  MAX_U64 = 18446744073709551615n;
const MAX_USIZE = process.arch === "ia32" ? 4294967295n : MAX_U64;
const processEpoch = randomUUID().replaceAll("-", "");
const boundPrefix = "antigravity-bound-v1-";
const nativePrefix = "antigravity-v3-";
const ambiguousPrefix = "antigravity-v2-";
let snapshots: Snapshot[] = [],
  nextId = 1n;

const sharedIndexPrefix = `antigravity-shared-index-v1-${processEpoch}-`;

export function formatSharedIndexCursor(proof: string, offset: string) {
  return `${sharedIndexPrefix}${proof}-${offset}`;
}

export function sharedIndexCursorOffset(proof: string, value: string) {
  const prefix = `${sharedIndexPrefix}${proof}-`;
  if (!value.startsWith(prefix)) throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
  return value.slice(prefix.length);
}

export function isSharedIndexCursor(value: string | null | undefined) {
  return value?.startsWith("antigravity-shared-index-v1-") === true;
}

function sharedHistoryCursor(value: string | null | undefined) {
  return value?.startsWith(boundPrefix) === true || isSharedIndexCursor(value);
}

export function checkHistoryCursor(value: string | null | undefined, bound: boolean) {
  // Compatibility: V2 snapshots did not encode the native or bound source.
  if (value?.startsWith(ambiguousPrefix)) throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
  if (value && bound !== sharedHistoryCursor(value))
    throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
}
const length = (value: string | null | undefined) =>
  value === null || value === undefined ? 0 : Buffer.byteLength(value);
function integer(value: string, max: bigint): bigint {
  if (!/^\+?\d+$/.test(value)) throw new Error("Invalid Antigravity event cursor");
  const number = BigInt(value);
  if (number > max) throw new Error("Invalid Antigravity event cursor");
  return number;
}
function cursor(value: string | null, bound: boolean): Cursor {
  if (value === null) return { type: "latest" };
  checkHistoryCursor(value, bound);
  if (value.startsWith("antigravity-v1-"))
    return { type: "legacy", end: integer(value.slice("antigravity-v1-".length), MAX_USIZE) };
  const prefix = bound ? boundPrefix : nativePrefix;
  if (!value.startsWith(prefix)) throw new Error("Invalid Antigravity event cursor");
  const [epoch, id, end, ...extra] = value.slice(prefix.length).split("-");
  if (epoch !== processEpoch || !id || !end || extra.length)
    throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
  const snapshot = integer(id, MAX_U64);
  if (snapshot === 0n) throw new Error("Invalid Antigravity event cursor");
  return { type: "snapshot", id: snapshot, end: integer(end, MAX_USIZE), bound };
}

let expiry: ReturnType<typeof setTimeout> | undefined;
function prune(): void {
  const now = performance.now();
  snapshots = snapshots.filter((snapshot) => now - snapshot.created < 120_000);
}
/** Snapshots, up to MAX_BYTES of events, were dropped only by the next read after they expired. */
function expireLater(): void {
  if (expiry || !snapshots.length) return;
  const oldest = Math.min(...snapshots.map((snapshot) => snapshot.created));
  expiry = setTimeout(
    () => {
      expiry = undefined;
      prune();
      expireLater();
    },
    Math.max(0, oldest + 120_000 - performance.now()),
  );
  expiry.unref();
}
function page(
  events: ConversationEvent[],
  warnings: string[],
  end: bigint,
  limit: number,
  cursorAt: (offset: number) => string,
): ConversationEventPage {
  if (end > BigInt(events.length)) throw new Error("Invalid Antigravity event cursor");
  const offset = Number(end),
    start = Math.max(0, offset - limit);
  return {
    events: structuredClone(events.slice(start, offset)),
    warnings: [...warnings],
    next_cursor: start > 0 ? cursorAt(start) : null,
  };
}
function snapshotCursor(id: bigint, bound: boolean) {
  const prefix = bound ? boundPrefix : nativePrefix;
  return (offset: number) => `${prefix}${processEpoch}-${id}-${offset}`;
}

/** Four immutable, source-bound snapshots share one 256 MiB budget. */
export class AntigravityPaging {
  constructor(readonly history: AntigravityHistory) {}
  async readEvents(
    nativeRef: string,
    value: string | null,
    limit: number,
    workspace?: string,
    retain = true,
  ): Promise<ConversationEventPage> {
    const deadline = performance.now() + 15_000;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500)
      throw new Error("Invalid event page size");
    const bound = this.history.strictSnapshot === true;
    const position = cursor(value, bound);
    const check = () => {
      if (performance.now() >= deadline)
        throw new Error("Antigravity ACP replay timed out while paginating history");
    };
    if (position.type === "snapshot") {
      const executable = this.history.executable();
      prune();
      const snapshot = snapshots.find(
        (snapshot) =>
          snapshot.id === position.id &&
          snapshot.bound === position.bound &&
          snapshot.executable === executable &&
          snapshot.nativeRef === nativeRef,
      );
      if (
        snapshot &&
        (await this.history.resolve(nativeRef, deadline, workspace)).workspace ===
          snapshot.workspace
      ) {
        const result = page(
          snapshot.events,
          snapshot.warnings,
          position.end,
          limit,
          snapshotCursor(snapshot.id, snapshot.bound),
        );
        check();
        return result;
      }
      throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
    }
    const { session, updates } = await this.history.replay(
        nativeRef,
        deadline,
        workspace,
        position.type !== "latest",
      ),
      parsed = parseAntigravityReplay(updates, deadline);
    check();
    const end = position.type === "latest" ? BigInt(parsed.events.length) : position.end;
    if (position.type === "legacy" || !retain || end <= BigInt(limit)) {
      const result = page(parsed.events, parsed.warnings, end, limit, (offset) =>
        retain ? `antigravity-v1-${offset}` : UNRETAINED_CURSOR,
      );
      check();
      return result;
    }
    if (end > BigInt(parsed.events.length)) throw new Error("Invalid Antigravity event cursor");
    // ConversationEvent is 160 bytes on the supported 64-bit Rust targets; retain its cache accounting.
    let bytes = parsed.warnings.reduce((total, warning) => total + length(warning), 0);
    for (const event of parsed.events)
      bytes +=
        160 +
        length(event.id) +
        length(event.worker_report_native_message_id) +
        length(event.turn_id) +
        length(event.content) +
        length(event.tool_name) +
        length(event.tool_status);
    if (bytes > MAX_BYTES) {
      if (this.history.strictSnapshot) throw new Error(REMOTE_ERROR_CODES.transcriptScanStateLimit);
      const result = page(
        parsed.events,
        parsed.warnings,
        end,
        limit,
        (offset) => `antigravity-v1-${offset}`,
      );
      check();
      return result;
    }
    const snapshot: Snapshot = {
      id: nextId,
      bound,
      executable: this.history.executable(),
      nativeRef: session.id,
      workspace: session.workspace,
      created: performance.now(),
      bytes,
      events: parsed.events,
      warnings: parsed.warnings,
    };
    nextId = (nextId + 1n) & MAX_U64;
    prune();
    snapshots.push(snapshot);
    let total = snapshots.reduce((total, snapshot) => total + snapshot.bytes, 0);
    while (snapshots.length > 4 || total > MAX_BYTES) total -= snapshots.shift()!.bytes;
    expireLater();
    const result = page(
      snapshot.events,
      snapshot.warnings,
      end,
      limit,
      snapshotCursor(snapshot.id, snapshot.bound),
    );
    check();
    return result;
  }
}

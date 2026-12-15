import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import type { DshBridgeHistoryPage, DshBridgeHistoryRecord } from "@agentkib/runtime-protocol";
import { historyQuestionnaire } from "./dsh-history-questions";
import { sanitizeSessionText } from "../../session-handoff";
import type { ConversationEvent } from "../../session-events";
import { turnIdOf } from "./dsh-turn-id";
import { resolveEventClock, type EventClock } from "../../sessions/event-clock";

// Independent of terminal observations, local writer freshness and the catalog's updatedAt.
export class DshHistoryClocks {
  #known = new Map<string, EventClock>();

  forPage(page: DshBridgeHistoryPage, source: string) {
    const now = Date.now();
    const generation = localContext.get(page)?.generation ?? source;
    const scope = Number.isSafeInteger(page.createdAt)
      ? JSON.stringify([generation, page.sessionId, page.cwd, page.createdAt])
      : undefined;
    return (record: DshBridgeHistoryRecord) => {
      if (record.kind === "tool-result") return null;
      const native =
        record.kind === "tool-call"
          ? toolKey(record)
          : record.kind === "user"
            ? record.id
            : "commandId" in record
              ? record.commandId
              : record.turn;
      const key =
        scope && native !== undefined && Number.isSafeInteger(record.seq)
          ? createHash("sha256")
              .update(scope)
              .update(JSON.stringify([record.seq, record.kind, native]))
              .digest("hex")
          : undefined;
      const prior = key ? this.#known.get(key) : undefined;
      const clock = resolveEventClock(
        prior,
        record.time === null
          ? null
          : {
              source: "native",
              atMs: record.time,
              precisionMs: 1,
            },
        now,
      );
      if (!clock) return null;
      if (key && !prior) {
        this.#known.set(key, clock);
        if (this.#known.size > 4096) this.#known.delete(this.#known.keys().next().value!);
      }
      return new Date(clock.atMs).toISOString();
    };
  }
}

type ToolCall = Extract<DshBridgeHistoryRecord, { kind: "tool-call" }>;
type ToolResult = Extract<DshBridgeHistoryRecord, { kind: "tool-result" }>;

function toolKey(record: ToolCall | ToolResult) {
  const { turn, callId } = record;
  if (
    Number.isSafeInteger(turn) &&
    turn > 0 &&
    typeof callId === "string" &&
    callId.trim() &&
    callId.length <= 256 &&
    !/[\p{Cc}\p{Cf}]/u.test(callId)
  )
    return JSON.stringify([turn, callId]);
}

// Keep bounded context only for the lifetime of this one validated local page.
const localContext = new WeakMap<
  DshBridgeHistoryPage,
  {
    generation: string;
    earlier: DshBridgeHistoryRecord[];
    fromStart: boolean;
  }
>();
export const DSH_CONTEXT_RECORDS = 99; // One of the 100 native positions is the shared anchor.

function needsOverlap(page: DshBridgeHistoryPage) {
  if (page.nextBefore === null) return false;
  const started = new Set<number>();
  for (const item of page.records) {
    if (item.kind === "turn-start") started.add(item.turn);
    if (item.kind === "tool-result" && !started.has(item.turn) && toolKey(item)) return true;
  }
  return false;
}

export function attachDshToolContext(
  page: DshBridgeHistoryPage,
  candidates: DshBridgeHistoryRecord[],
  first: number,
  generation: string,
  hasOlder: boolean,
) {
  const earlier = needsOverlap(page)
    ? structuredClone(candidates.slice(Math.max(0, first - DSH_CONTEXT_RECORDS), first))
    : [];
  localContext.set(page, { generation, earlier, fromStart: !hasOlder && earlier.length === first });
}

export type DshToolCoverage = {
  earlier: readonly DshBridgeHistoryRecord[];
  fromStart: boolean;
  throughEnd: boolean;
};

/** At most one native page, overlapping the first record. Never join different snapshots. */
export async function dshToolContext(
  page: DshBridgeHistoryPage,
  throughEnd: boolean,
  read: (before: number) => Promise<DshBridgeHistoryPage | null>,
): Promise<DshToolCoverage> {
  const own = { earlier: [], fromStart: page.nextBefore === null, throughEnd };
  const first = page.records[0];
  if (
    !first ||
    page.nextBefore !== first.seq ||
    !Number.isSafeInteger(first.seq + 1) ||
    !needsOverlap(page)
  )
    return own;
  const local = localContext.get(page);
  if (local) return { earlier: local.earlier, fromStart: local.fromStart, throughEnd };
  const earlier = await read(first.seq + 1).catch(() => null);
  if (
    !earlier ||
    earlier.sessionId !== page.sessionId ||
    !Number.isSafeInteger(page.cursor) ||
    earlier.cursor !== page.cursor ||
    earlier.cwd !== page.cwd ||
    !Number.isSafeInteger(page.createdAt) ||
    earlier.createdAt !== page.createdAt ||
    !Array.isArray(earlier.records) ||
    earlier.records.length > 100 ||
    !isDeepStrictEqual(earlier.records.at(-1), first) ||
    !earlier.records.every(
      (record, i, all) =>
        Number.isSafeInteger(record.seq) && record.seq >= 0 && (!i || all[i - 1]!.seq < record.seq),
    )
  )
    return own;
  return {
    earlier: earlier.records.slice(0, -1),
    fromStart: earlier.nextBefore === null,
    throughEnd,
  };
}

/** A result changes a unique earlier call. It never supplies the call's position or clock. */
export function dshHistoryRows(
  input: readonly DshBridgeHistoryRecord[],
  coverage?: DshToolCoverage,
) {
  const earlier = coverage?.earlier ?? [];
  // A repeated copy at the same native sequence is one observation. Equal text at
  // distinct sequences is never a reason to collapse two calls or results.
  const records = input.every((r, i) => !i || r.seq > input[i - 1]!.seq)
    ? input
    : [...input]
        .sort((a, b) => a.seq - b.seq)
        .filter(
          (record, i, all) =>
            !i || record.seq !== all[i - 1]!.seq || !isDeepStrictEqual(record, all[i - 1]),
        );
  const pairs = new Map<string, { call?: ToolCall; result?: ToolResult; conflict?: boolean }>();
  const starts = new Map<number, number>();
  const ends = new Map<number, number>();
  for (const record of [...earlier, ...records]) {
    if (record.kind === "turn-start") starts.set(record.turn, record.seq);
    if (record.kind === "turn-end" && !ends.has(record.turn)) ends.set(record.turn, record.seq);
    if (record.kind !== "tool-call" && record.kind !== "tool-result") continue;
    const key = toolKey(record);
    if (!key) continue;
    const pair = pairs.get(key) ?? {};
    if (record.kind === "tool-call") {
      if (pair.call) pair.conflict = true;
      pair.call = record;
    } else {
      if (pair.result) pair.conflict = true;
      pair.result = record;
    }
    pairs.set(key, pair);
  }
  const results = new Map<ToolCall, ToolResult>();
  const visible = new Set(records);
  for (const { call, result, conflict } of pairs.values())
    if (
      !conflict &&
      call &&
      result &&
      visible.has(result) &&
      Number.isSafeInteger(call.seq) &&
      Number.isSafeInteger(result.seq) &&
      call.seq >= 0 &&
      call.seq < result.seq &&
      // An adjacent page proves continuity, not uniqueness. A clipped end can hide
      // another use of the same key unless the corresponding turn boundary is visible.
      (!coverage || coverage.fromStart || (starts.get(call.turn) ?? Infinity) < call.seq) &&
      (!coverage || coverage.throughEnd || (ends.get(call.turn) ?? -Infinity) > result.seq)
    )
      results.set(call, result);
  // A shared row ID is a pagination anchor. Extend only by a contiguous suffix of calls
  // whose results are on this page. Never jump over a message or consume the old cursor.
  let first = earlier.length;
  while (first > 0) {
    const item = earlier[first - 1]!;
    if (item.kind !== "tool-call" || !results.has(item)) break;
    first--;
  }
  const consumed = new Set<ToolResult>();
  return [...earlier.slice(first), ...records].flatMap((record) => {
    if (record.kind === "tool-result" && consumed.has(record)) return [];
    const result = record.kind === "tool-call" ? results.get(record) : undefined;
    if (result) consumed.add(result);
    if ((record.kind === "tool-call" || record.kind === "tool-result") && record.questionnaire) {
      const key = toolKey(record);
      if (!key || pairs.get(key)?.conflict)
        return [{ record: { ...record, questionnaire: undefined }, result }];
    }
    return [{ record, result }];
  });
}

export function dshToolEvent(
  record: ToolCall | ToolResult,
  result: ToolResult | undefined,
  timestamp: string | null,
): ConversationEvent {
  const call = record.kind === "tool-call" ? record : undefined;
  const output = record.kind === "tool-result" ? record : result;
  const questionnaire =
    (!call || call.name === "ask_user_question") &&
    (historyQuestionnaire(output?.questionnaire) ?? historyQuestionnaire(call?.questionnaire));
  return {
    timestamp,
    attachment_count: 0,
    duration_ms: null,
    id: call ? `dsh-tool:${call.seq}` : `dsh:${record.seq}`,
    kind: "tool-summary",
    ...(Number.isSafeInteger(record.turn) && record.turn > 0
      ? { turn_id: turnIdOf(record.turn)! }
      : {}),
    content:
      !questionnaire && output?.preview ? sanitizeSessionText(output.preview, { value: 0 }) : null,
    tool_name: call ? sanitizeSessionText(call.name, { value: 0 }) : null,
    tool_status:
      output?.isError && !questionnaire
        ? "failed"
        : output || questionnaire
          ? "completed"
          : "running",
    ...(questionnaire ? { questionnaire } : {}),
    truncated: output?.truncated ?? false,
  };
}

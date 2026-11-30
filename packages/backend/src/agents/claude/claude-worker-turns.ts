import type { LaneEndedTurn } from "../../orchestration-service";
import { verifiedNativeJsonlTail } from "../../native-jsonl-tail";
import { claudeReadReplyId, historyReadResult } from "../../read-state-history";
import type { ReadCheckpoint, ReadStateLedger } from "../../read-state-ledger";
import { jsonTimestamp } from "../../session-history";

const MAX_TURNS = 50;
const BRIDGE_COMPLETION_SKEW_MS = 2_000;
const AMBIGUOUS_COMPLETION_GRACE_MS = 45_000;
const nativeIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const nativeReplyPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?::text:[1-9]\d*)?$/i;

const nativeIdOf = (value: unknown) =>
  typeof value === "string" && nativeIdPattern.test(value) ? value : null;

export function claudeWorkerReplyReportIds(itemId?: string | null): string[] {
  return itemId && nativeReplyPattern.test(itemId) ? [`claude-reply:${itemId}`] : [];
}

type NativeLink = {
  id: string | null;
  position: number;
  parent: string | null;
  start: boolean;
  end: boolean;
  reply: string | null | undefined;
};
type HistoryTurn = { turn: LaneEndedTurn; nativeTerminal: boolean };
type ObservedTurn = { turn: LaneEndedTurn; unanchoredTerminal: boolean; positioned: boolean };

function nativeTurnIdentity(
  prompt: string | null,
  marker: NativeLink,
  links: ReadonlyMap<string, NativeLink | null>,
): { prompt: string; reply: string | null | undefined } | undefined {
  if (!prompt || (marker.id && links.get(marker.id) !== marker)) return;
  let link = marker;
  let reply: string | null | undefined;
  for (let depth = 0; link.parent && depth < 8_192; depth++) {
    const id = link.parent;
    const parent = links.get(id);
    if (!parent || parent.position >= link.position || parent.end) break;
    if (parent.start) return id === prompt ? { prompt: id, reply } : undefined;
    if (reply === undefined && parent.reply !== undefined) reply = parent.reply;
    link = parent;
  }
}

/** A quit candidate must still be the latest native prompt and have no terminal marker. */
export function claudeWorkerHistoryHasOpenTurn(file: string, nativeId: string, turnId: string) {
  const cursor: ReadCheckpoint = {
    file,
    identity: "",
    offset: 0,
    baselineEnd: 0,
    lastItemId: null,
    lastTurnId: null,
  };
  for (const [position, line] of verifiedNativeJsonlTail(file, true).entries()) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return false;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const row = value as Record<string, unknown>;
    if (row.sessionId !== nativeId) continue;
    if (historyReadResult("claude-code", row, position, cursor)) cursor.lastTurnId = null;
  }
  return cursor.lastTurnId === turnId;
}

/** Only native completion markers in the verified parent transcript can prove an offline turn. */
export function claudeWorkerHistoryTurns(file: string, nativeId: string): LaneEndedTurn[] {
  return readClaudeWorkerHistory(file, nativeId).map(({ turn }) => turn);
}

function readClaudeWorkerHistory(file: string, nativeId: string): HistoryTurn[] {
  const cursor: ReadCheckpoint = {
    file,
    identity: "",
    offset: 0,
    baselineEnd: 0,
    lastItemId: null,
    lastTurnId: null,
  };
  const links = new Map<string, NativeLink | null>();
  const turns: Array<HistoryTurn & { marker: NativeLink; prompt: string | null }> = [];
  let startedAt: string | null = null;
  let startedFromSdk = false;
  for (const [position, line] of verifiedNativeJsonlTail(file).entries()) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const row = value as Record<string, unknown>;
    if (
      row.sessionId !== nativeId ||
      row.isSidechain ||
      row.isCompactSummary ||
      row.agentId != null ||
      row.parent_tool_use_id != null
    )
      continue;
    const previousTurn = cursor.lastTurnId;
    const result = historyReadResult("claude-code", row, position, cursor);
    const start = cursor.lastTurnId !== previousTurn;
    if (start) {
      startedAt = jsonTimestamp(row.timestamp);
      startedFromSdk = row.entrypoint === "sdk-cli";
    }
    const rowId = nativeIdOf(row.uuid);
    const link: NativeLink = {
      id: rowId,
      position,
      parent: nativeIdOf(row.parentUuid),
      start,
      end: result !== null,
      reply: claudeReadReplyId(row),
    };
    if (rowId) links.set(rowId, links.has(rowId) ? null : link);
    if (!result) continue;
    const endedAt = result.completedAt;
    const explicitId = nativeIdOf(row.turn_id);
    const fallbackId = rowId ?? result.itemId ?? nativeIdOf(result.turnId);
    const turnId = explicitId ?? (fallbackId ? `claude-history:${fallbackId}` : null);
    const duration = row.duration_ms ?? row.durationMs;
    const startFromDuration =
      endedAt &&
      typeof duration === "number" &&
      Number.isSafeInteger(duration) &&
      duration > 0 &&
      duration < Date.parse(endedAt)
        ? new Date(Date.parse(endedAt) - duration).toISOString()
        : null;
    const beganAt = startedAt ?? startFromDuration;
    if (turnId && endedAt && beganAt && Date.parse(beganAt) <= Date.parse(endedAt)) {
      turns.push({
        turn: {
          turnId,
          outcome: result.outcome === "ended" ? "completed" : result.outcome,
          startedAt: beganAt,
          endedAt,
          ...(result.itemId ? { historyTurnId: result.itemId } : {}),
        },
        nativeTerminal: !startedFromSdk && row.entrypoint !== "sdk-cli",
        marker: link,
        prompt: nativeIdOf(cursor.lastTurnId),
      });
    }
    cursor.lastTurnId = null;
    cursor.lastItemId = null;
    startedAt = null;
    startedFromSdk = false;
  }
  return turns.slice(-MAX_TURNS).map(({ turn, nativeTerminal, marker, prompt }) => {
    const identity = nativeTurnIdentity(prompt, marker, links);
    if (!identity) return { turn, nativeTerminal };
    return {
      turn: {
        ...turn,
        historyTurnId: identity.reply || undefined,
        reportTurnIds: [identity.prompt, ...claudeWorkerReplyReportIds(identity.reply)],
      },
      nativeTerminal,
    };
  });
}

function matchingIdentity(native: LaneEndedTurn, live: LaneEndedTurn): boolean {
  return (
    native.turnId === live.turnId ||
    native.reportTurnIds?.some((id) => id === live.turnId || live.reportTurnIds?.includes(id)) ===
      true
  );
}

function bridgeCompletionOverlap(native: LaneEndedTurn, live: LaneEndedTurn): boolean {
  if (!native.startedAt) return false;
  const end = Date.parse(native.endedAt ?? "");
  const liveEnd = Date.parse(live.endedAt ?? "");
  return (
    Math.abs(end - liveEnd) <= BRIDGE_COMPLETION_SKEW_MS &&
    (live.startedAt === null ||
      (Date.parse(live.startedAt) <= end && Date.parse(native.startedAt) <= liveEnd))
  );
}

/** Legacy bridge timing only selects a candidate receipt. A recorded reply must prove the match. */
function bridgeReportHints(
  history: HistoryTurn[],
  observations: ObservedTurn[],
  anchored: ReadonlyMap<HistoryTurn, LaneEndedTurn>,
) {
  const terminalTurns = history.filter(({ nativeTerminal }) => nativeTerminal);
  // A positioned observation was already attached to a specific native row. Its timing alone
  // cannot be used to consume a different row, including after transcript replacement.
  const unanchored = observations.filter(
    ({ unanchoredTerminal, positioned }) => unanchoredTerminal && !positioned,
  );
  const candidates = new Map<HistoryTurn, ObservedTurn[]>();
  const overlaps = new Set<HistoryTurn>();
  for (const [index, native] of terminalTurns.entries()) {
    const { turn } = native;
    if (!turn.reportTurnIds?.length || anchored.has(native) || turn.outcome === "failed") continue;
    const start = Date.parse(turn.startedAt ?? "");
    const end = Date.parse(turn.endedAt ?? "");
    const next = terminalTurns[index + 1]?.turn;
    const prior = terminalTurns[index - 1]?.turn;
    const nextStart = next ? Date.parse(next.startedAt ?? "") : Infinity;
    const priorEnd = prior ? Date.parse(prior.endedAt ?? "") : -Infinity;
    const nearby = unanchored.filter((live) => bridgeCompletionOverlap(turn, live.turn));
    if (!nearby.length) continue;
    overlaps.add(native);
    if (priorEnd > start || nextStart < end) continue;
    const fenced = nearby.filter(({ turn: live }) => {
      const liveEnd = Date.parse(live.endedAt ?? "");
      return liveEnd >= start && liveEnd < nextStart;
    });
    candidates.set(native, fenced);
  }
  const matched = new Map<HistoryTurn, ObservedTurn>();
  const used = new Set<ObservedTurn>();
  // Precise clock ticks keep adjacent completions with late/missing start hooks distinct.
  // Where they differ, a unique pair must still fit within one native prompt's window.
  for (const exactTime of [true, false]) {
    const claims = new Map<ObservedTurn, number>();
    const available = new Map<HistoryTurn, ObservedTurn[]>();
    for (const [turn, matches] of candidates) {
      if (matched.has(turn)) continue;
      const options = matches.filter(
        (live) => !used.has(live) && (!exactTime || live.turn.endedAt === turn.turn.endedAt),
      );
      for (const option of options) claims.set(option, (claims.get(option) ?? 0) + 1);
      available.set(turn, options);
    }
    for (const [turn, options] of available) {
      const [live] = options;
      if (!live || options.length !== 1 || claims.get(live) !== 1) continue;
      matched.set(turn, live);
      used.add(live);
    }
  }
  return { matched, overlaps, used };
}

export function claudeWorkerEndedTurns(
  ledger: ReadStateLedger,
  key: string,
  file: string | undefined,
  nativeId: string,
): LaneEndedTurn[] {
  const observed = ledger
    .recentTerminalResults(key, true)
    .flatMap(({ result, startedAt, positioned }): ObservedTurn[] =>
      result.turnId && result.completedAt
        ? [
            {
              turn: {
                turnId: result.turnId,
                outcome: result.outcome === "ended" ? "completed" : result.outcome,
                startedAt,
                endedAt: result.completedAt,
                ...(result.itemId
                  ? {
                      historyTurnId: result.itemId,
                      reportTurnIds: claudeWorkerReplyReportIds(result.itemId),
                    }
                  : {}),
              },
              unanchoredTerminal:
                result.itemId === null &&
                (result.outcome === "ended" || result.outcome === "cancelled"),
              positioned: positioned === true,
            },
          ]
        : [],
    );
  const history = file ? readClaudeWorkerHistory(file, nativeId) : [];
  const anchored = new Map<HistoryTurn, LaneEndedTurn>();
  const recoveredLive = new Set<ObservedTurn>();
  for (const native of history) {
    const exact = observed.filter((live) => matchingIdentity(native.turn, live.turn));
    for (const live of exact) recoveredLive.add(live);
    if (exact[0]) anchored.set(native, exact[0].turn);
  }
  const liveOnly = observed.filter((live) => !recoveredLive.has(live));
  const hints = bridgeReportHints(history, liveOnly, anchored);
  const recovered = history.map((native): LaneEndedTurn => {
    const turn =
      native.nativeTerminal && native.turn.reportTurnIds?.length && native.turn.historyTurnId
        ? { ...native.turn, recordReplyProof: true as const }
        : native.turn;
    const exact = anchored.get(native);
    if (exact)
      return {
        ...turn,
        outcome: exact.outcome,
        reportTurnIds: [...new Set([exact.turnId, ...(turn.reportTurnIds ?? [])])],
      };
    if (!hints.overlaps.has(native)) return turn;
    const hint = hints.matched.get(native);
    return {
      ...turn,
      ...(hint && { reportedTurnHint: hint.turn.turnId }),
      reportNotBefore: Date.parse(turn.endedAt!) + AMBIGUOUS_COMPLETION_GRACE_MS,
    };
  });
  return [
    ...liveOnly
      .filter((live) => !hints.used.has(live) && live.turn.startedAt !== null)
      .map(({ turn }) => turn),
    ...recovered,
  ]
    .sort((a, b) => Date.parse(a.endedAt!) - Date.parse(b.endedAt!))
    .slice(-MAX_TURNS);
}

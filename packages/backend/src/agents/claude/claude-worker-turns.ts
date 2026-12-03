import { pairNativeReportTurns } from "../../orchestration/native-report-pairing";
import type { LaneEndedTurn } from "../../orchestration-service";
import { verifiedNativeJsonlTail } from "../../native-jsonl-tail";
import { historyReadResult } from "../../read-state-history";
import { conversationReadKey, ReadStateLedger, type ReadCheckpoint } from "../../read-state-ledger";
import { jsonTimestamp } from "../../session-history";

const MAX_TURNS = 50;
const nativeIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  const cursor: ReadCheckpoint = {
    file,
    identity: "",
    offset: 0,
    baselineEnd: 0,
    lastItemId: null,
    lastTurnId: null,
  };
  const turns: LaneEndedTurn[] = [];
  let startedAt: string | null = null;
  for (const [position, line] of verifiedNativeJsonlTail(file).entries()) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const row = value as Record<string, unknown>;
    if (row.sessionId !== nativeId) continue;
    const previousTurn = cursor.lastTurnId;
    const result = historyReadResult("claude-code", row, position, cursor);
    if (cursor.lastTurnId !== previousTurn) startedAt = jsonTimestamp(row.timestamp);
    if (!result) continue;
    const endedAt = result.completedAt;
    const explicitId =
      typeof row.turn_id === "string" && nativeIdPattern.test(row.turn_id) ? row.turn_id : null;
    const markerId =
      typeof row.uuid === "string" && nativeIdPattern.test(row.uuid) ? row.uuid : null;
    const fallbackId =
      markerId ??
      result.itemId ??
      (result.turnId && nativeIdPattern.test(result.turnId) ? result.turnId : null);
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
    const start = startedAt ?? startFromDuration;
    if (turnId && endedAt && start && Date.parse(start) <= Date.parse(endedAt)) {
      turns.push({
        turnId,
        outcome: result.outcome === "ended" ? "completed" : result.outcome,
        startedAt: start,
        endedAt,
        ...(result.turnId && nativeIdPattern.test(result.turnId)
          ? { taskTurnId: result.turnId }
          : {}),
        ...(result.itemId ? { historyTurnId: result.itemId } : {}),
      });
    }
    cursor.lastTurnId = null;
    cursor.lastItemId = null;
    startedAt = null;
  }
  return turns.slice(-MAX_TURNS);
}

/** Attach the native row to its observed completion and return rows the caller must still add. */
export function claudeWorkerUnobservedTurns(
  history: readonly LaneEndedTurn[],
  observed: readonly LaneEndedTurn[],
): LaneEndedTurn[] {
  // Compatibility: Terminal completions without a shared native ID are paired provisionally.
  const paired = pairNativeReportTurns(history, observed);
  return history.flatMap((turn, index) => {
    const live = paired.get(index);
    if (!live) return [turn];
    // The caller already includes started observations in its bounded list, by reference.
    // Attach the provisional evidence there so a pair occupies one slot in the list.
    const evidence = {
      turnId: turn.turnId,
      taskTurnId: turn.taskTurnId,
      historyTurnId: turn.historyTurnId,
      startedAt: turn.startedAt,
      endedAt: turn.endedAt,
      outcome: turn.outcome,
    };
    if (live.startedAt !== null) {
      live.pairedNativeTurn = evidence;
      return [];
    }
    return [{ ...live, startedAt: turn.startedAt, pairedNativeTurn: evidence }];
  });
}

export function readClaudeWorkerEndedTurns(
  dataDir: string,
  home: string,
  nativeId: string,
  transcript?: string | null,
): LaneEndedTurn[] {
  const observed = new ReadStateLedger(dataDir)
    .recentTerminalResults(conversationReadKey("claude-code", home, nativeId))
    .flatMap(({ result, startedAt }): LaneEndedTurn[] =>
      result.turnId && result.completedAt
        ? [
            {
              turnId: result.turnId,
              outcome: result.outcome === "ended" ? "completed" : result.outcome,
              startedAt,
              endedAt: result.completedAt,
              ...(result.itemId ? { historyTurnId: result.itemId } : {}),
            },
          ]
        : [],
    );
  const history = transcript ? claudeWorkerHistoryTurns(transcript, nativeId) : [];
  return [
    ...observed.filter((turn) => turn.startedAt !== null),
    ...claudeWorkerUnobservedTurns(history, observed),
  ]
    .sort((a, b) => Date.parse(a.endedAt!) - Date.parse(b.endedAt!))
    .slice(-50);
}

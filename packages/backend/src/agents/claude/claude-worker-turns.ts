import { pairNativeReportTurns } from "../../orchestration/native-report-pairing";
import type { LaneEndedTurn } from "../../orchestration-service";
import { verifiedNativeJsonlTail } from "../../native-jsonl-tail";
import { historyReadResult } from "../../read-state-history";
import { conversationReadKey, ReadStateLedger, type ReadCheckpoint } from "../../read-state-ledger";
import { messageText } from "../../session-events";
import { jsonTimestamp } from "../../session-history";

const MAX_TURNS = 50;
const nativeIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type ManagedTurnScan = { activeTurnId?: string };

const sdkRow = (row: Record<string, unknown>) =>
  row.entrypoint === "sdk-cli" &&
  !row.isSidechain &&
  !row.isSynthetic &&
  row.agentId == null &&
  row.parentToolUseId == null &&
  row.parent_tool_use_id == null;

function nativeUuid(value: unknown): string | undefined {
  return typeof value === "string" && nativeIdPattern.test(value) ? value : undefined;
}

/** Compatibility: Recover a managed SDK end when its terminal result was lost. */
class ClaudeSdkWorkerTurn {
  readonly #nodes: Set<string>;
  #compacting = false;
  #answer: { id: string; itemId: string; text: string } | undefined;
  completion: LaneEndedTurn | undefined;

  constructor(
    readonly turnId: string,
    readonly startedAt: string,
    readonly promptKey: string | undefined,
  ) {
    this.#nodes = new Set([turnId]);
  }

  observe(row: Record<string, unknown>, itemId: string | null) {
    if (!sdkRow(row)) return;
    const id = nativeUuid(row.uuid);
    if (!id || this.#nodes.has(id)) return;
    const parent = nativeUuid(row.parentUuid);
    if (row.type === "system" && row.subtype === "compact_boundary" && row.parentUuid === null) {
      this.#nodes.clear();
      this.#nodes.add(id);
      this.#compacting = true;
      this.#answer = undefined;
      this.completion = undefined;
      return;
    }
    if (!parent || !this.#nodes.has(parent)) return;
    if (row.isCompactSummary) {
      // SDK compaction can prune the original parent chain. Claude carries the same native
      // prompt key on the replacement summary when it is continuing the current turn.
      if (
        !this.#compacting ||
        row.type !== "user" ||
        !this.promptKey ||
        row.turnPromptId !== this.promptKey
      )
        return;
      // The matching summary is the only anchor across the compacted boundary.
      this.#nodes.clear();
      this.#compacting = false;
    }
    this.#nodes.add(id);
    // Metadata rows may be an ancestor of the final answer.
    if (this.#compacting || row.isMeta) return;
    if (row.type === "system" && row.subtype === "stop_hook_summary") {
      const answer = this.#answer;
      const endedAt = jsonTimestamp(row.timestamp);
      this.completion =
        answer &&
        parent === answer.id &&
        endedAt &&
        Date.parse(endedAt) >= Date.parse(this.startedAt) &&
        row.error == null &&
        row.preventedContinuation === false &&
        row.hasOutput === false &&
        typeof row.hookCount === "number" &&
        row.hookCount > 0 &&
        (row.stopReason === "" || row.stopReason === undefined) &&
        Array.isArray(row.hookErrors) &&
        row.hookErrors.length === 0 &&
        (row.failedHookErrorIndexes === undefined ||
          (Array.isArray(row.failedHookErrorIndexes) && row.failedHookErrorIndexes.length === 0))
          ? {
              turnId: this.turnId,
              taskTurnId: this.turnId,
              exactNativeTurn: true,
              historyTurnId: answer.itemId,
              replyText: answer.text,
              outcome: "completed",
              startedAt: this.startedAt,
              endedAt,
            }
          : undefined;
      return;
    }
    if (row.type === "attachment") return;
    this.completion = undefined;
    this.#answer = undefined;
    if (row.type !== "assistant" || row.isApiErrorMessage || !object(row.message)) return;
    const message = row.message;
    if (
      message.role !== "assistant" ||
      message.model === "<synthetic>" ||
      message.stop_reason !== "end_turn" ||
      row.error != null
    )
      return;
    if (itemId !== id && !itemId?.startsWith(`${id}:text:`)) return;
    const text = messageText(message.content);
    if (itemId && text) this.#answer = { id, itemId, text };
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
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
export function claudeWorkerHistoryTurns(
  file: string,
  nativeId: string,
  managed?: ManagedTurnScan,
): LaneEndedTurn[] {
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
  let sdk: ClaudeSdkWorkerTurn | undefined;
  const finishSdk = () => {
    if (sdk?.completion && sdk.turnId !== managed?.activeTurnId) turns.push(sdk.completion);
  };
  for (const [position, line] of verifiedNativeJsonlTail(file).entries()) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      sdk = undefined;
      continue;
    }
    if (!object(value)) continue;
    const row = value;
    if (row.sessionId !== nativeId) continue;
    const previousTurn = cursor.lastTurnId;
    const result = historyReadResult("claude-code", row, position, cursor);
    if (cursor.lastTurnId !== previousTurn) startedAt = jsonTimestamp(row.timestamp);
    if (cursor.lastTurnId !== previousTurn && !row.isMeta) {
      finishSdk();
      const promptId = nativeUuid(row.uuid);
      sdk =
        managed && row.type === "user" && sdkRow(row) && promptId && startedAt
          ? new ClaudeSdkWorkerTurn(promptId, startedAt, nativeUuid(row.turnPromptId))
          : undefined;
    }
    if (!result) {
      sdk?.observe(row, cursor.lastItemId);
      continue;
    }
    // A native turn-duration record takes precedence over a Stop summary.
    sdk = undefined;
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
  finishSdk();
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
  managed?: ManagedTurnScan,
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
  const history = transcript ? claudeWorkerHistoryTurns(transcript, nativeId, managed) : [];
  // A native SDK input UUID is the runner's exact turn ID. Never attach it to a
  // different live result merely because their timestamps are close.
  const sdk = new Map(
    history.flatMap((turn) => (turn.exactNativeTurn ? [[turn.turnId, turn]] : [])),
  );
  for (const turn of observed) {
    turn.startedAt ??= sdk.get(turn.turnId)?.startedAt ?? null;
    sdk.delete(turn.turnId);
  }
  return [
    ...observed.filter((turn) => turn.startedAt !== null),
    ...claudeWorkerUnobservedTurns(
      history.filter(({ exactNativeTurn }) => !exactNativeTurn),
      observed,
    ),
    ...sdk.values(),
  ]
    .sort((a, b) => Date.parse(a.endedAt!) - Date.parse(b.endedAt!))
    .slice(-50);
}

import { REMOTE_CONVERSATION_EVENTS } from "@agentkib/runtime-protocol";
import {
  codexTurnEndEvent,
  codexTurnEndId,
  isCodexTurnEndEvent,
} from "../sessions/codex-turn-end-event";
import { timestamp } from "../timestamps";
import type { SessionStreamSnapshot } from "../session-stream-reconciliation";

type Item = Record<string, unknown>;
type RetirementState = { removedItemIds: Set<string>; inheritedCodexTurns?: Set<string> };
const MAX_INHERITED_CODEX_TURNS = 128;

function outcome(item: Item): unknown {
  const meta = item.turn_meta;
  return meta && typeof meta === "object" && "outcome" in meta ? meta.outcome : undefined;
}

function matchingPersistedText(known: Item | undefined, item: Item): boolean {
  return (
    known !== undefined &&
    typeof item.id === "string" &&
    item.ephemeral !== true &&
    known.ephemeral !== true &&
    item.truncated !== true &&
    known.truncated !== true &&
    (item.kind === "user-message" || item.kind === "agent-message") &&
    known.kind === item.kind &&
    known.turn_id === item.turn_id &&
    typeof item.content === "string" &&
    item.content.trim().length > 0 &&
    known.content === item.content &&
    typeof item.timestamp === "string" &&
    known.timestamp === item.timestamp &&
    timestamp(item.timestamp, true) !== null &&
    !item.attachment_count &&
    !known.attachment_count
  );
}

/** A lagging Codex page can replace the rows of a turn before it includes the turn's end. */
export function reconcileCodexCompletion(
  previous: SessionStreamSnapshot,
  next: SessionStreamSnapshot,
  state: RetirementState,
): Item[] {
  const { items, live, blockSourceScope } = next;
  const mode = live.executionMode;
  const codex = mode === "codex-managed" || mode === "codex-follower";
  if (!codex && !state.inheritedCodexTurns?.size) return items;
  const sameSource =
    codex &&
    previous.live.executionMode === mode &&
    previous.live.workspaceId === live.workspaceId &&
    previous.live.sourceSessionId === live.sourceSessionId &&
    previous.blockSourceScope === blockSourceScope;

  const inherited = state.inheritedCodexTurns ?? new Set<string>();
  const prior = new Map<string, Item>();
  const conflicts = new Set(next.ambiguousCodexTurnIds);
  for (const item of previous.items) {
    const turn = item.turn_id;
    if (typeof turn !== "string" || !turn) continue;
    const status = outcome(item);
    if (status === "completed") {
      prior.set(turn, item);
      if (isCodexTurnEndEvent(item)) inherited.add(turn);
    }
    if (status === "aborted" || status === "failed") conflicts.add(turn);
  }

  const knownRows = new Map(previous.items.map((item) => [item.id, item]));
  const turns = new Map<
    string,
    { last: number; anchored: boolean; terminal: boolean; split: boolean }
  >();
  let lastOrdinaryIndex = -1;
  for (const [index, item] of items.entries()) {
    const turn = item.turn_id;
    const previousOrdinaryIndex = lastOrdinaryIndex;
    // Compaction is the only non-turn row that can separate two parts of a verified native turn.
    if (item.kind !== REMOTE_CONVERSATION_EVENTS.compactionBoundary.kind || turn != null)
      lastOrdinaryIndex = index;
    if (typeof turn !== "string" || !turn) continue;
    const state = turns.get(turn);
    const terminal = outcome(item) !== undefined || isCodexTurnEndEvent(item);
    const anchored = !blockSourceScope && matchingPersistedText(knownRows.get(item.id), item);
    turns.set(turn, {
      last: index,
      anchored: anchored || state?.anchored === true,
      terminal: terminal || state?.terminal === true,
      split:
        state !== undefined &&
        (state.split ||
          previousOrdinaryIndex > state.last ||
          (!blockSourceScope && index > state.last + 1)),
    });
  }

  const retained = new Set(items.filter(isCodexTurnEndEvent).map((item) => item.id));
  const markers = new Map<number, Item>();
  const active = (turn: string) =>
    live.status !== "idle" && (live.turnId === turn || live.transcriptTurnId === turn);
  if (sameSource) {
    for (const [turnId, carrier] of prior) {
      const turn = turns.get(turnId);
      if (!turn || turn.terminal || turn.split || conflicts.has(turnId)) continue;
      if (!blockSourceScope && !turn.anchored) continue;
      if (active(turnId)) continue;
      const meta = carrier.turn_meta as { duration_ms?: unknown };
      const marker = codexTurnEndEvent(
        turnId,
        {
          outcome: "completed",
          ...(typeof meta.duration_ms === "number" &&
          Number.isSafeInteger(meta.duration_ms) &&
          meta.duration_ms >= 0
            ? { duration_ms: meta.duration_ms }
            : {}),
        },
        isCodexTurnEndEvent(carrier) && typeof carrier.timestamp === "string"
          ? carrier.timestamp
          : null,
      );
      markers.set(turn.last, marker);
      inherited.add(turnId);
      retained.add(marker.id);
    }
  }

  const covered = new Set(next.authoritativeTurnIds);
  const retire = (turn: string) => {
    const id = codexTurnEndId(turn);
    if (retained.has(id)) return;
    state.removedItemIds.add(id);
    inherited.delete(turn);
  };
  // A bounded page may leave an older marker on the open client even after it
  // has scrolled out of the host snapshot. Track its ID until evidence supersedes it.
  for (const turn of inherited) {
    if (
      !sameSource ||
      next.completeItems ||
      turns.has(turn) ||
      covered.has(turn) ||
      conflicts.has(turn) ||
      active(turn)
    )
      retire(turn);
  }
  for (const turn of next.ambiguousCodexTurnIds ?? []) retire(turn);
  for (const turn of inherited) {
    if (inherited.size <= MAX_INHERITED_CODEX_TURNS) break;
    retire(turn);
  }
  state.inheritedCodexTurns = inherited.size ? inherited : undefined;
  for (const id of retained) if (typeof id === "string") state.removedItemIds.delete(id);

  if (!markers.size) return items;
  return items.flatMap((item, index) => {
    const marker = markers.get(index);
    return marker ? [item, marker] : [item];
  });
}

import { codexTurnEndEvent, isCodexTurnEndEvent } from "../sessions/codex-turn-end-event";
import type { SessionStreamSnapshot } from "../session-stream-reconciliation";

type Item = Record<string, unknown>;

function outcome(item: Item): unknown {
  const meta = item.turn_meta;
  return meta && typeof meta === "object" && "outcome" in meta ? meta.outcome : undefined;
}

/** A lagging Codex page can replace the rows of a turn before it includes the turn's end. */
export function reconcileCodexCompletion(
  previous: SessionStreamSnapshot,
  next: SessionStreamSnapshot,
): Item[] {
  const { items, live, blockSourceScope } = next;
  const mode = live.executionMode;
  if (
    (mode !== "codex-managed" && mode !== "codex-follower") ||
    previous.live.executionMode !== mode ||
    previous.live.workspaceId !== live.workspaceId ||
    previous.blockSourceScope !== blockSourceScope
  )
    return items;

  const prior = new Map<string, Item>();
  const conflicts = new Set<string>();
  for (const item of previous.items) {
    const turn = item.turn_id;
    if (typeof turn !== "string" || !turn) continue;
    const status = outcome(item);
    if (status === "completed") prior.set(turn, item);
    if (status === "aborted" || status === "failed") conflicts.add(turn);
  }
  if (!prior.size) return items;

  // Unscoped follower pages need a surviving row of the same turn to tie the two views together.
  const knownRows = new Map(previous.items.map((item) => [item.id, item]));
  const turns = new Map<
    string,
    { last: number; anchored: boolean; terminal: boolean; split: boolean }
  >();
  for (const [index, item] of items.entries()) {
    const turn = item.turn_id;
    if (typeof turn !== "string" || !prior.has(turn)) continue;
    const state = turns.get(turn) ?? {
      last: index,
      anchored: false,
      terminal: false,
      split: false,
    };
    state.split ||= index > state.last + 1;
    state.last = index;
    state.terminal ||= outcome(item) !== undefined || isCodexTurnEndEvent(item);
    const known = knownRows.get(item.id);
    state.anchored ||=
      item.ephemeral !== true &&
      known?.ephemeral !== true &&
      known?.turn_id === turn &&
      known.kind === item.kind &&
      known.timestamp === item.timestamp &&
      known.content === item.content;
    turns.set(turn, state);
  }

  const markers = new Map<number, Item>();
  for (const [turnId, { last, anchored, terminal, split }] of turns) {
    if (terminal || split || conflicts.has(turnId) || (!blockSourceScope && !anchored)) continue;
    if (live.status !== "idle" && (live.turnId === turnId || live.transcriptTurnId === turnId))
      continue;
    const carrier = prior.get(turnId)!;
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
    markers.set(last, marker);
  }
  if (!markers.size) return items;
  return items.flatMap((item, index) => {
    const marker = markers.get(index);
    return marker ? [item, marker] : [item];
  });
}

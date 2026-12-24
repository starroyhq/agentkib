import { REMOTE_CONVERSATION_EVENTS } from "@agentkib/runtime-protocol";
import {
  codexTurnEndEvent,
  codexTurnEndId,
  isCodexTurnEndEvent,
} from "../sessions/codex-turn-end-event";
import { timestamp } from "../timestamps";
import type { SessionStreamSnapshot } from "../session-stream-reconciliation";

type Item = Record<string, unknown>;
export type CodexEndState = { inherited: Set<string>; overflowed?: true };
type RetirementState = {
  removedItemIds: Set<string>;
  codexCompletionTracking?: CodexEndState;
};
const MAX_INHERITED_CODEX_TURNS = 128;
// The original evidence travels with the synthesized row in the host snapshot.
// Its lifetime is that of the row, without adding evidence to the wire payload.
const completionAnchors = new WeakMap<Item, string>();

function outcome(item: Item): unknown {
  const meta = item.turn_meta;
  return meta && typeof meta === "object" && "outcome" in meta ? meta.outcome : undefined;
}

function imageIdentity(image: unknown): { id: string; mimeType?: unknown } | undefined {
  if (
    image &&
    typeof image === "object" &&
    "id" in image &&
    typeof image.id === "string" &&
    image.id.trim()
  )
    return { id: image.id, mimeType: "mimeType" in image ? image.mimeType : undefined };
}

function matchingAttachments(known: Item, item: Item): boolean {
  // Sent-file records do not always expose a stable identity. Native image references
  // identify a source in the host's image registry and can be compared without opening it.
  if (
    [known, item].some(
      ({ attachments }) =>
        attachments !== undefined && (!Array.isArray(attachments) || attachments.length > 0),
    )
  )
    return false;
  const count = item.attachment_count === undefined ? 0 : item.attachment_count;
  const previousCount = known.attachment_count === undefined ? 0 : known.attachment_count;
  const current = item.images === undefined ? [] : item.images;
  const previous = known.images === undefined ? [] : known.images;
  if (
    count !== previousCount ||
    !Array.isArray(current) ||
    current.length !== count ||
    !Array.isArray(previous) ||
    previous.length !== count
  )
    return false;
  for (const [index, image] of current.entries()) {
    const left = imageIdentity(image);
    const right = imageIdentity(previous[index]);
    if (!left || !right || left.id !== right.id || left.mimeType !== right.mimeType) return false;
  }
  return true;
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
    matchingAttachments(known, item)
  );
}

function anchorStrength(item: Item) {
  if (Array.isArray(item.images) && item.images.length) return 2;
  return item.kind === "user-message" ? 1 : 0;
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
  if (!codex && !state.codexCompletionTracking) return items;
  const sameSource =
    codex &&
    previous.live.executionMode === mode &&
    previous.live.workspaceId === live.workspaceId &&
    previous.live.sourceSessionId === live.sourceSessionId &&
    previous.blockSourceScope === blockSourceScope;

  const tracking = state.codexCompletionTracking ?? { inherited: new Set<string>() };
  const { inherited } = tracking;
  const prior = new Map<string, Item>();
  const previousEnds = new Set<string>();
  const conflicts = new Set(next.ambiguousCodexTurnIds);
  for (const item of previous.items) {
    const turn = item.turn_id;
    if (typeof turn !== "string" || !turn) continue;
    const status = outcome(item);
    if (status === "completed") {
      prior.set(turn, item);
      if (isCodexTurnEndEvent(item)) previousEnds.add(turn);
    }
    if (status === "aborted" || status === "failed") conflicts.add(turn);
  }

  const knownRows = new Map(previous.items.map((item) => [item.id, item]));
  const turns = new Map<
    string,
    { last: number; anchor?: Item; terminal: boolean; split: boolean }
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
    let anchor = state?.anchor;
    const carrier = prior.get(turn);
    const originalAnchor = carrier && completionAnchors.get(carrier);
    if (
      !blockSourceScope &&
      (originalAnchor === undefined || originalAnchor === item.id) &&
      matchingPersistedText(knownRows.get(item.id), item) &&
      (!anchor || anchorStrength(item) > anchorStrength(anchor))
    ) {
      anchor = item;
    }
    turns.set(turn, {
      last: index,
      anchor,
      terminal: terminal || state?.terminal === true,
      split:
        state !== undefined &&
        (state.split ||
          previousOrdinaryIndex > state.last ||
          (!blockSourceScope && index > state.last + 1)),
    });
  }

  const retained = new Set(
    items.filter(isCodexTurnEndEvent).map((item) => {
      inherited.delete(String(item.turn_id));
      return item.id;
    }),
  );
  const markers = new Map<number, Item>();
  const active = (turn: string) =>
    live.status !== "idle" && (live.turnId === turn || live.transcriptTurnId === turn);
  if (sameSource) {
    for (const [turnId, carrier] of prior) {
      const turn = turns.get(turnId);
      if (!turn || turn.terminal || turn.split || conflicts.has(turnId)) continue;
      if (!blockSourceScope && !turn.anchor) continue;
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
      if (typeof turn.anchor?.id === "string") completionAnchors.set(marker, turn.anchor.id);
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
  for (const turn of new Set([...inherited, ...previousEnds])) {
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
  // Compatibility: Older clients need explicit Codex marker removals.
  // Older clients and unscoped reads cannot reconcile a proved source on both pages.
  if (sameSource && tracking.overflowed) {
    for (const item of items) {
      const status = outcome(item);
      if (
        typeof item.turn_id === "string" &&
        (status === "completed" || status === "aborted" || status === "failed")
      )
        retire(item.turn_id);
    }
  }
  if (!sameSource) tracking.overflowed = undefined;
  for (const turn of inherited) {
    if (inherited.size <= MAX_INHERITED_CODEX_TURNS) break;
    inherited.delete(turn);
    tracking.overflowed = true;
  }
  state.codexCompletionTracking = inherited.size || tracking.overflowed ? tracking : undefined;
  for (const id of retained) if (typeof id === "string") state.removedItemIds.delete(id);

  if (!markers.size) return items;
  return items.flatMap((item, index) => {
    const marker = markers.get(index);
    return marker ? [item, marker] : [item];
  });
}

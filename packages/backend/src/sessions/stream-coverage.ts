import {
  conversationBlockIdentity,
  nativeIdOfClaudeFollowerTool,
} from "@agentkib/runtime-protocol";

type Item = Record<string, unknown>;
type Scope = { removedItemIds: Set<string>; removedTurnIds: Set<string> };

export const OBSERVED_HISTORY_ITEM_PREFIX = "live:agy-observed:";

export function observedHistoryItem(item: Item) {
  return typeof item.id === "string" && item.id.startsWith(OBSERVED_HISTORY_ITEM_PREFIX);
}

export function recordRemovedObservedItems(before: Item[], after: Item[], removed: Set<string>) {
  const present = new Set(after.map((item) => item.id));
  for (const item of before)
    if (typeof item.id === "string" && observedHistoryItem(item) && !present.has(item.id))
      removed.add(item.id);
}

export function nativeToolIdOfPreview(item: Item) {
  if (item.kind === "tool-summary" && item.ephemeral === true && typeof item.id === "string")
    return nativeIdOfClaudeFollowerTool(item.id);
}

export function reconcileRemovedRows(
  source: Scope,
  before: Item[],
  after: Item[],
  complete: boolean,
  covered: Set<string>,
) {
  if (!complete && !covered.size) return;
  const presentIds = new Set(after.map((item) => item.id));
  const presentTurns = new Set(after.map((item) => item.turn_id));
  for (const item of before) {
    if (
      (complete || covered.has(String(item.turn_id))) &&
      typeof item.id === "string" &&
      !presentIds.has(item.id)
    )
      source.removedItemIds.add(item.id);
    if (
      typeof item.turn_id === "string" &&
      (complete || covered.has(item.turn_id)) &&
      !nativeToolIdOfPreview(item) &&
      !presentTurns.has(item.turn_id)
    )
      source.removedTurnIds.add(item.turn_id);
  }
  for (const id of presentIds) if (typeof id === "string") source.removedItemIds.delete(id);
  for (const id of presentTurns) if (typeof id === "string") source.removedTurnIds.delete(id);
}

export function hasForeignPreviewScope(item: Item, scope: string | undefined) {
  if (!scope || item.ephemeral !== true) return false;
  const previewScope = conversationBlockIdentity(item.block_identity)?.scope;
  return !!previewScope && previewScope !== scope;
}

import {
  conversationBlockIdentity,
  conversationBlockSourceScope,
  conversationBlockKey,
  duplicateConversationBlocks,
  mergeConversationBlocks,
} from "@agentkib/runtime-protocol";
import type { ConversationItem } from "./index";

// Retain one bounded native window's worth of settled identities through reconnects.
const MAX_SETTLED_BLOCKS = 4096;
const MAX_NATIVE_BLOCK_TURNS = 4096;

export type NativeBlockScopes = ReadonlyMap<string, string>;

/** Only a latest native read can replace the transcript scope for one proven turn. */
export function rememberNativeBlockScopes(
  previous: NativeBlockScopes | undefined,
  items: readonly ConversationItem[],
): NativeBlockScopes | undefined {
  const scopes = new Map<string, string | undefined>();
  for (const item of items) {
    if (item.ephemeral === true || !item.turn_id || !conversationBlockKey(item)) continue;
    const scope = conversationBlockIdentity(item.block_identity)?.scope;
    if (scope === undefined) continue;
    if (!scopes.has(item.turn_id)) scopes.set(item.turn_id, scope);
    else if (scopes.get(item.turn_id) !== scope) scopes.set(item.turn_id, undefined);
  }
  let updated: Map<string, string> | undefined;
  for (const [turn, scope] of scopes) {
    if (scope === undefined || scope === previous?.get(turn)) continue;
    updated ??= new Map(previous);
    updated.delete(turn);
    updated.set(turn, scope);
    if (updated.size > MAX_NATIVE_BLOCK_TURNS) updated.delete(updated.keys().next().value!);
  }
  return updated ?? previous;
}

export function foreignConversationBlock(
  scopes: NativeBlockScopes | undefined,
  turn: string | null | undefined,
  identity: unknown,
  sourceScope?: string,
): boolean {
  const current = sourceScope ?? (turn ? scopes?.get(turn) : undefined);
  if (current === undefined) return false;
  const block = conversationBlockIdentity(identity);
  return block !== undefined && block.scope !== current;
}

export function removeForeignConversationPreviews(
  items: ConversationItem[],
  scopes: NativeBlockScopes | undefined,
): ConversationItem[] {
  if (!scopes?.size) return items;
  const visible = items.filter(
    (item) =>
      !item.ephemeral || !foreignConversationBlock(scopes, item.turn_id, item.block_identity),
  );
  return visible.length === items.length ? items : visible;
}

/** A stream row from a superseded scope cannot replace independently read history. */
export function removeForeignConversationStreamRows(
  items: ConversationItem[],
  scopes: NativeBlockScopes | undefined,
  sourceScope?: string,
): ConversationItem[] {
  if (!sourceScope && !scopes?.size) return items;
  const current = items.filter(
    (item) => !foreignConversationBlock(scopes, item.turn_id, item.block_identity, sourceScope),
  );
  return current.length === items.length ? items : current;
}

/** A complete snapshot from only an older source cannot replace current rows or coverage. */
export function foreignConversationSnapshot(
  items: readonly ConversationItem[],
  scope?: string,
  witness?: unknown,
): boolean {
  if (!scope) return false;
  const proved = conversationBlockSourceScope(witness);
  if (proved !== undefined) return proved !== scope;
  let foreign = false;
  for (const item of items) {
    const source = conversationBlockIdentity(item.block_identity)?.scope;
    if (source === scope) return false;
    if (source !== undefined) foreign = true;
  }
  return foreign;
}

export function visibleConversationBlock(item: ConversationItem): boolean {
  // Only an explicit field selects the new behavior. Old hosted clients and
  // terminal bridges never declare that their existing preview lacks proof.
  return (
    item.ephemeral !== true ||
    item.block_identity === undefined ||
    conversationBlockKey(item) !== undefined
  );
}

/** Equal contents alone cannot identify two rows as the same display block. */
export function mergeConversationItems(
  previous: readonly ConversationItem[],
  incoming: readonly ConversationItem[],
): ConversationItem[] {
  const visible = previous.every(visibleConversationBlock)
    ? previous
    : previous.filter(visibleConversationBlock);
  const additions = incoming.every(visibleConversationBlock)
    ? incoming
    : incoming.filter(visibleConversationBlock);
  if (visible.some(conversationBlockKey) || additions.some(conversationBlockKey))
    return mergeConversationBlocks(visible, additions);

  const items = [...visible];
  const positions = new Map(items.map((item, index) => [item.id, index]));
  for (const item of additions) {
    const index = positions.get(item.id);
    if (index === undefined) {
      positions.set(item.id, items.length);
      items.push(item);
    } else items[index] = item;
  }
  return items;
}

export function rememberSettledBlocks(
  settled: ReadonlySet<string> | undefined,
  items: readonly ConversationItem[],
): ReadonlySet<string> | undefined {
  let next: Set<string> | undefined;
  for (const item of items) {
    if (item.ephemeral === true) continue;
    const key = conversationBlockKey(item);
    if (key === undefined || (next ?? settled)?.has(key)) continue;
    next ??= new Set(settled);
    next.add(key);
    if (next.size > MAX_SETTLED_BLOCKS) next.delete(next.values().next().value!);
  }
  return next ?? settled;
}

export function reconcileConversationSnapshot(
  previous: readonly ConversationItem[],
  incoming: ConversationItem[],
  settled: ReadonlySet<string> | undefined,
  removedItems: readonly string[] | undefined,
  removedTurns: readonly string[] | undefined,
): ConversationItem[] {
  if (!settled?.size) return incoming;
  let authoritative: Map<string, ConversationItem> | undefined;
  const removedIds = new Set(removedItems);
  const removedTurnIds = new Set(removedTurns);
  return incoming.flatMap((item) => {
    const key = item.ephemeral === true ? conversationBlockKey(item) : undefined;
    if (key === undefined || !settled.has(key)) return [item];
    if (!authoritative) {
      authoritative = new Map();
      for (const existing of previous) {
        if (
          existing.ephemeral === true ||
          removedIds.has(existing.id) ||
          (existing.turn_id && removedTurnIds.has(existing.turn_id))
        )
          continue;
        const existingKey = conversationBlockKey(existing);
        if (existingKey !== undefined) authoritative.set(existingKey, existing);
      }
    }
    const authority = authoritative.get(key);
    return authority ? [authority] : [];
  });
}

/** Development builds surface the invariant without exposing identities or their contents. */
export function assertUniqueConversationBlocks(
  items: readonly ConversationItem[],
  source: "stream" | "history",
): void {
  if ((import.meta as ImportMeta & { env?: { DEV?: boolean } }).env?.DEV !== true) return;
  const count = duplicateConversationBlocks(items);
  if (count > 0) console.warn("conversation-block-duplicate", { source, count });
}

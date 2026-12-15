import {
  CLAUDE_FOLLOWER_TOOL_PREFIX,
  REMOTE_CONVERSATION_EVENTS,
  conversationBlockIdentity,
  conversationBlockKey,
  duplicateConversationBlocks,
  mergeConversationBlocks,
} from "@agentkib/runtime-protocol";
import type { SessionStreamSnapshot } from "./session-stream-reconciliation";

type Item = Record<string, unknown>;

const eventKinds = new Set<unknown>(
  Object.values(REMOTE_CONVERSATION_EVENTS).map((event) => event.kind),
);

export function validHistoryItem(item: unknown): item is Item {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const { id, kind } = item as Item;
  return typeof id === "string" && id.trim().length > 0 && eventKinds.has(kind);
}

function matchesPreview(prior: Item | undefined, row: Item) {
  return prior?.ephemeral === true && prior.kind === row.kind && prior.turn_id === row.turn_id;
}

/** Resolve the whole frame before either map can discard evidence. A
 * competing address can only identify a previous owner or the one block
 * without its own unambiguous address elsewhere. Otherwise quarantine it. */
function checkBlockFrame(
  blocks: SessionBlockProjection,
  previous: readonly Item[],
  incoming: Item[],
) {
  if (!incoming.some((row) => row.block_identity !== undefined)) return;
  const known = new Map(previous.map((row) => [row.id, row]));
  const claims = new Map<string, Set<string>>();
  const anchored = new Set<string>();
  for (const row of previous) {
    const key = conversationBlockKey(row);
    if (key) anchored.add(key);
  }
  for (const row of incoming) {
    const key = conversationBlockKey(row);
    if (!key || typeof row.id !== "string") continue;
    const keys = claims.get(row.id) ?? new Set<string>();
    keys.add(key);
    claims.set(row.id, keys);
  }
  const resolved = new Map<string, string | undefined>();
  for (const [id, keys] of claims) {
    const prior = known.get(id);
    const owner = (prior && conversationBlockKey(prior)) ?? blocks.addressOwner(id);
    if (owner) resolved.set(id, owner);
    else if (keys.size === 1) anchored.add(keys.values().next().value!);
  }
  for (const [id, keys] of claims) {
    if (keys.size < 2 || resolved.has(id)) continue;
    const candidates = [...keys].filter((key) => !anchored.has(key));
    resolved.set(id, candidates.length === 1 ? candidates[0] : undefined);
  }
  const accepted = incoming.filter((row) => {
    if (typeof row.id !== "string") return false;
    const key = conversationBlockKey(row);
    if (row.block_identity === null && row.ephemeral === true)
      return !claims.has(row.id) && matchesPreview(known.get(row.id), row);
    return !key || !resolved.has(row.id) || resolved.get(row.id) === key;
  });
  if (accepted.length !== incoming.length) return accepted;
}

export function checkedSnapshot(
  blocks: SessionBlockProjection,
  previous: Item[],
  snapshot: SessionStreamSnapshot,
) {
  const accepted = checkBlockFrame(blocks, previous, snapshot.items);
  if (!accepted) return snapshot;
  return {
    ...snapshot,
    items: [...previous, ...accepted],
    completeItems: false,
    authoritativeTurnIds: [],
  };
}

export function publishedBlocks(blocks: SessionBlockProjection, previous: Item[], payload: Item) {
  const rows = Array.isArray(payload.items) ? payload.items.filter(validHistoryItem) : [];
  const accepted = checkBlockFrame(blocks, previous, rows);
  const incoming = accepted ?? rows;
  const partial =
    !!accepted || !Array.isArray(payload.items) || rows.length !== payload.items.length;
  const isString = (id: unknown): id is string => typeof id === "string";
  return {
    incoming,
    incomingIds: new Set(incoming.map((row) => row.id).filter(isString)),
    complete: payload.completeItems === true && !partial,
    replaceIds: new Set(
      !partial && Array.isArray(payload.replaceItemIds)
        ? payload.replaceItemIds.filter(isString)
        : [],
    ),
  };
}

/** Check both witnesses in one bounded pass. A vacant address returns -1,
 * a conflict returns null and must not be published as an ordinary update. */
export function blockPosition(items: readonly Item[], id: string, block?: string) {
  let match = -1;
  for (const [index, candidate] of items.entries()) {
    if (candidate.id === id) {
      const key = conversationBlockKey(candidate);
      if (block && key && key !== block) return null;
      return match < 0 ? index : match;
    }
    if (match < 0 && block && conversationBlockKey(candidate) === block) match = index;
  }
  return match;
}

export function bindNativeBlockRemovals(
  source: { nativeRemovalScope?: string; removedItemIds: Set<string>; removedTurnIds: Set<string> },
  scope: string | undefined,
): void {
  if (!scope || scope === source.nativeRemovalScope) return;
  // Absence in the old file does not prove absence in a new bounded page.
  for (const id of source.removedItemIds)
    if (!id.startsWith("live:") && !id.startsWith(CLAUDE_FOLLOWER_TOOL_PREFIX))
      source.removedItemIds.delete(id);
  source.removedTurnIds.clear();
  source.nativeRemovalScope = scope;
}

export function retainSnapshotBlockSource(
  scope: string | undefined,
  incoming: readonly Item[],
): string | undefined {
  if (
    scope &&
    incoming.every((item) => {
      const proven = conversationBlockIdentity(item.block_identity)?.scope;
      return proven === undefined || proven === scope;
    })
  )
    return scope;
}

export function mergePublishedSnapshotItems(
  source: {
    snapshot: { items: Item[]; blockSourceScope?: string };
    removedItemIds: Set<string>;
    removedTurnIds: Set<string>;
  },
  incoming: readonly Item[],
  replaceIds: ReadonlySet<string>,
  complete: boolean,
): { items: Item[]; blockSourceScope?: string } {
  const { snapshot, removedItemIds, removedTurnIds } = source;
  const blockSourceScope = retainSnapshotBlockSource(
    complete ? undefined : snapshot.blockSourceScope,
    incoming,
  );
  const incomingById = new Map(incoming.map((item) => [item.id, item]));
  const items = complete
    ? []
    : snapshot.items.filter((item) => {
        if (!replaceIds.has(String(item.id))) return true;
        // Finalization can name an already persisted ID alongside its preview.
        // Keep native rows in order so they remain usable as history anchors.
        const replacement = incomingById.get(item.id);
        return !!(
          blockSourceScope &&
          replacement &&
          replacement.kind === item.kind &&
          item.ephemeral !== true &&
          replacement.ephemeral !== true
        );
      });
  for (const item of incoming) {
    const index = items.findIndex((candidate) => candidate.id === item.id);
    if (index >= 0) items[index] = item;
    else items.push(item);
    if (typeof item.id === "string") removedItemIds.delete(item.id);
    if (typeof item.turn_id === "string") removedTurnIds.delete(item.turn_id);
  }
  return { items, blockSourceScope };
}

export function retainedCoverage(
  turns: string[] | undefined,
  before: Record<string, unknown>[],
  after: Record<string, unknown>[],
): string[] {
  const retained = new Set(after.map((item) => item.id));
  return (turns ?? []).filter((turn) =>
    before.every((item) => item.turn_id !== turn || retained.has(item.id)),
  );
}

export class SessionBlockProjection {
  readonly #confirmed = new Set<string>();
  readonly #addresses = new Map<string, string>();

  addressOwner(id: string) {
    return this.#addresses.get(id);
  }

  accepts(items: readonly Item[], id: string, row: Item, block: string | undefined) {
    if (row.block_identity === null && row.ephemeral === true)
      return items.some((item) => item.id === id && matchesPreview(item, row));
    const owner = this.#addresses.get(id);
    return !block || ((!owner || owner === block) && blockPosition(items, id, block) !== null);
  }

  constructor(private readonly limit: number) {}

  hasConfirmed(key: string | undefined): boolean {
    return key !== undefined && this.#confirmed.has(key);
  }

  project(previous: readonly Item[], incoming: Item[], removed: Set<string>): Item[] {
    if (!incoming.some(conversationBlockKey)) return incoming;
    const known = new Map<string, Item>();
    for (const item of previous) {
      const key = conversationBlockKey(item);
      if (key && item.ephemeral !== true) known.set(key, item);
    }
    const rows = incoming.flatMap((item) => {
      const key = conversationBlockKey(item);
      if (!key || item.ephemeral !== true) return [item];
      const native = known.get(key);
      if (native) return [native];
      // An evicted completed block still fences a late preview in the replay window.
      return this.hasConfirmed(key) ? [] : [item];
    });
    const projected = mergeConversationBlocks([], rows);
    if (process.env.NODE_ENV === "development") {
      const count = duplicateConversationBlocks(projected);
      if (count) process.stderr.write(`conversation-block-duplicate backend-projection ${count}\n`);
    }
    const byIdentity = new Map<string, Item>();
    const visibleIds = new Set(projected.map((item) => item.id));
    for (const item of projected) {
      const key = conversationBlockKey(item);
      if (!key) continue;
      byIdentity.set(key, item);
      // The old address of a moved block can still be in flight.
      if (typeof item.id === "string") {
        this.#addresses.delete(item.id);
        this.#addresses.set(item.id, key);
      }
      if (item.ephemeral !== true) {
        this.#confirmed.delete(key);
        this.#confirmed.add(key);
      }
    }
    for (const item of [...previous, ...incoming]) {
      if (typeof item.id !== "string" || visibleIds.has(item.id)) continue;
      const key = conversationBlockKey(item);
      if (key && (byIdentity.has(key) || (item.ephemeral === true && this.hasConfirmed(key))))
        removed.add(item.id);
    }
    while (this.#addresses.size > this.limit)
      this.#addresses.delete(this.#addresses.keys().next().value!);
    while (this.#confirmed.size > this.limit)
      this.#confirmed.delete(this.#confirmed.values().next().value!);
    return projected;
  }
}

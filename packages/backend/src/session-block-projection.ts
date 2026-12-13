import {
  CLAUDE_FOLLOWER_TOOL_PREFIX,
  conversationBlockIdentity,
  conversationBlockKey,
  duplicateConversationBlocks,
  mergeConversationBlocks,
} from "@agentkib/runtime-protocol";

type Item = Record<string, unknown>;

/** A wire address cannot be evidence for two different blocks in one source.
 * Check before either the ID map or the block map can overwrite a witness.
 * A conflicted frame is partial until an ordinary read supplies a clean page. */
export function checkBlockFrame(previous: readonly Item[], incoming: Item[]) {
  if (!incoming.some(conversationBlockKey)) return;
  const claims = new Map<string, string>();
  const accepted: Item[] = [];
  for (const row of previous) {
    const key = conversationBlockKey(row);
    if (key && typeof row.id === "string") claims.set(row.id, key);
  }
  for (const row of incoming) {
    const key = conversationBlockKey(row);
    if (key && typeof row.id === "string") {
      const prior = claims.get(row.id);
      if (prior && prior !== key) continue;
      claims.set(row.id, key);
    }
    accepted.push(row);
  }
  if (accepted.length !== incoming.length) return accepted;
}

export function occupiedBlockAddress(items: readonly Item[], id: unknown, key?: string) {
  if (!key) return false;
  const existing = items.find((item) => item.id === id);
  const prior = existing && conversationBlockKey(existing);
  return !!prior && prior !== key;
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
    while (this.#confirmed.size > this.limit)
      this.#confirmed.delete(this.#confirmed.values().next().value!);
    return projected;
  }
}

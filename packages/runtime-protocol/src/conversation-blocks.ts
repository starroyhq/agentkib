import { conversationBlockIdentity } from "./conversation-block-identity";

type BlockFields = {
  id?: unknown;
  kind?: unknown;
  turn_id?: unknown;
  ephemeral?: unknown;
  block_identity?: unknown;
};

function identityOf(item: BlockFields) {
  const identity = conversationBlockIdentity(item.block_identity);
  if (
    ((item.kind === "agent-message" || item.kind === "user-message") &&
      identity?.kind === "text") ||
    (item.kind === "tool-summary" && identity?.kind === "tool-use")
  )
    return identity;
}

/** The transcript block identity is separate from the wire address of the row. */
export function conversationBlockKey(item: object): string | undefined {
  const identity = identityOf(item);
  if (!identity) return;
  return `${identity.scope}:${identity.message}:${identity.index}:${identity.kind}`;
}

/** Count repeated display identities without retaining or returning any identifiers. */
export function duplicateConversationBlocks(items: readonly object[]): number {
  const seen = new Set<string>();
  let duplicates = 0;
  for (const item of items) {
    const key = conversationBlockKey(item);
    if (key === undefined) continue;
    if (seen.has(key)) duplicates++;
    else seen.add(key);
  }
  return duplicates;
}

function orderedBlock(item: BlockFields) {
  const identity = identityOf(item);
  if (!identity || typeof item.turn_id !== "string" || !item.turn_id) return;
  return { ...identity, turn: item.turn_id };
}

export function orderConversationBlocks<T extends object>(items: readonly T[]): T[] {
  const ordered = [...items];
  let start = 0;
  while (start < ordered.length) {
    const head = orderedBlock(ordered[start] as BlockFields);
    if (!head) {
      start++;
      continue;
    }
    const run = [{ item: ordered[start], index: head.index }];
    let end = start + 1;
    for (; end < ordered.length; end++) {
      const block = orderedBlock(ordered[end] as BlockFields);
      // Other messages, tool results, and uncertain rows are ordering boundaries.
      if (
        !block ||
        block.turn !== head.turn ||
        block.scope !== head.scope ||
        block.message !== head.message
      )
        break;
      run.push({ item: ordered[end], index: block.index });
    }
    run.sort((left, right) => left.index - right.index);
    for (const [offset, { item }] of run.entries()) ordered[start + offset] = item;
    start = end;
  }
  return ordered;
}

/** A verified native block replaces its preview without changing any transport address. */
export function mergeConversationBlocks<T extends object>(
  previous: readonly T[],
  incoming: readonly T[],
): T[] {
  const hasEvidence = (item: T) => (item as BlockFields).block_identity != null;
  if (!previous.some(hasEvidence) && !incoming.some(hasEvidence)) {
    const items = [...previous];
    const positions = new Map(items.map((item, index) => [(item as BlockFields).id, index]));
    for (const item of incoming) {
      const id = (item as BlockFields).id;
      const position = typeof id === "string" ? positions.get(id) : undefined;
      if (position === undefined) {
        if (typeof id === "string") positions.set(id, items.length);
        items.push(item);
      } else items[position] = item;
    }
    return items;
  }
  const rows: Array<{ item: T; key: string | undefined } | undefined> = [];
  const byBlock = new Map<string, number>();
  const byWire = new Map<string, number>();
  const remove = (position: number) => {
    const row = rows[position];
    if (!row) return;
    const id = (row.item as BlockFields).id;
    if (typeof id === "string") byWire.delete(id);
    if (row.key) byBlock.delete(row.key);
    rows[position] = undefined;
  };
  const insert = (item: T) => {
    const { id, ephemeral } = item as BlockFields;
    const key = conversationBlockKey(item);
    const blockPosition = key === undefined ? undefined : byBlock.get(key);
    const wirePosition = typeof id === "string" ? byWire.get(id) : undefined;
    const position = blockPosition ?? wirePosition ?? rows.length;
    const prior = rows[position];
    if (
      prior &&
      (prior.key || key) &&
      ephemeral === true &&
      (prior.item as BlockFields).ephemeral !== true
    )
      return;
    remove(position);
    if (wirePosition !== undefined && wirePosition !== position) remove(wirePosition);
    rows[position] = { item, key };
    if (key !== undefined) byBlock.set(key, position);
    if (typeof id === "string") byWire.set(id, position);
  };
  for (const item of previous) insert(item);
  for (const item of incoming) insert(item);
  const items = rows.flatMap((row) => (row ? [row.item] : []));
  return byBlock.size ? orderConversationBlocks(items) : items;
}

import { conversationBlockIdentity, conversationBlockKey } from "@agentkib/runtime-protocol";
import type { ConversationItem } from "./index";

const MAX_PROOFS = 4_096;
type Boundary = { through: number; present: ReadonlySet<string | undefined> };

function remember<T>(entries: Map<string, T>, key: string, value: T): void {
  entries.delete(key);
  entries.set(key, value);
  if (entries.size > MAX_PROOFS) entries.delete(entries.keys().next().value!);
}

/** Negative observations only apply to reads already issued when coverage was confirmed. */
export class HistoryOmissions {
  #source?: string;
  #identities = new Map<string, number>();
  #turns = new Map<string, Boundary>();
  #complete?: Boundary;
  #reopened = new Map<string, number>();

  acceptSource(source: string | undefined): void {
    if (!source || source === this.#source) return;
    this.#source = source;
    this.#identities.clear();
    this.#turns.clear();
    this.#complete = undefined;
    this.#reopened.clear();
  }

  snapshot(
    source: string,
    through: number,
    rows: readonly ConversationItem[],
    turns: readonly string[],
    complete: boolean,
  ): void {
    this.acceptSource(source);
    // A newer snapshot may verify an identity again. Keep its last negative
    // proof for the reads that started before that proof.
    for (const row of rows) {
      const key = conversationBlockKey(row);
      if (key === undefined || conversationBlockIdentity(row.block_identity)?.scope !== source)
        continue;
      const through = this.#omittedThrough(row, key);
      if (through > 0) remember(this.#identities, key, through);
    }
    if (complete) this.#complete = { through, present: new Set(rows.map(conversationBlockKey)) };
    // A pending page can contain an identity that has never been displayed.
    // Keep the authoritative boundary as well as known identity tombstones.
    const byTurn = new Map(turns.map((turn) => [turn, new Set<string>()]));
    for (const row of rows) {
      const key = conversationBlockKey(row);
      if (row.turn_id && key !== undefined) byTurn.get(row.turn_id)?.add(key);
    }
    for (const [turn, present] of byTurn) remember(this.#turns, turn, { through, present });
  }

  retire(item: ConversationItem, through: number): void {
    if (conversationBlockIdentity(item.block_identity)?.scope !== this.#source) return;
    const key = conversationBlockKey(item);
    if (key !== undefined) remember(this.#identities, key, through);
  }

  excludes(item: ConversationItem, order: number, observe: boolean): boolean {
    if (conversationBlockIdentity(item.block_identity)?.scope !== this.#source) return false;
    const key = conversationBlockKey(item);
    if (key === undefined) return false;
    if (order <= this.#omittedThrough(item, key)) return true;
    const turn = item.turn_id ? this.#turns.get(item.turn_id) : undefined;
    if (observe && turn && !turn.present.has(key)) remember(this.#reopened, key, order);
    return false;
  }

  reopened(item: ConversationItem): boolean {
    const key = conversationBlockKey(item);
    const turn = item.turn_id ? this.#turns.get(item.turn_id) : undefined;
    return key !== undefined && !!turn && (this.#reopened.get(key) ?? 0) > turn.through;
  }

  #omittedThrough(item: ConversationItem, key: string): number {
    const omitted = (proof: Boundary | undefined) =>
      proof && !proof.present.has(key) ? proof.through : 0;
    return Math.max(
      this.#identities.get(key) ?? 0,
      omitted(this.#complete),
      omitted(item.turn_id ? this.#turns.get(item.turn_id) : undefined),
    );
  }
}

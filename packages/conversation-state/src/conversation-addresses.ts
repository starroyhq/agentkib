import {
  conversationBlockIdentity,
  conversationBlockKey,
  conversationBlockSourceScope,
} from "@agentkib/runtime-protocol";
import type { ConversationItem, SessionStreamEvent } from "./index";

type Identity = Pick<ConversationItem, "id" | "kind" | "block_identity">;
type Delta = Extract<SessionStreamEvent, { type: "text-delta" }>["payload"];

const MAX_ALIASES = 4_096;

/** Wire aliases belong to one transcript. A hosted row keeps its first display address. */
export class ConversationAddresses {
  #source?: string;
  #addresses = new Map<string, string>();
  #displayOwners = new Map<string, string>();
  #currentWires = new Map<string, string>();
  #retired = new Map<string, string>();
  #aliases = new Map<string, string>();
  #unverifiedAddresses = new Set<string>();

  acceptSource(value: string | undefined): void {
    const source = conversationBlockSourceScope(value);
    if (source === undefined || source === this.#source) return;
    if (this.#source !== undefined) this.reset();
    this.#source = source;
  }

  reset(): void {
    this.#source = undefined;
    this.#addresses.clear();
    this.#displayOwners.clear();
    this.#currentWires.clear();
    this.#retired.clear();
    this.#aliases.clear();
    this.#unverifiedAddresses.clear();
  }

  row<T extends Identity>(item: T): T {
    const key = conversationBlockKey(item);
    if (key === undefined) {
      this.#unverifiedAddresses.add(item.id);
      return item;
    }
    const scope = conversationBlockIdentity(item.block_identity)?.scope;
    if (this.#source !== undefined && scope !== this.#source) return item;
    this.#source ??= scope;

    let address = this.#addresses.get(key);
    if (address === undefined) {
      address = item.id;
      if (this.#displayOwners.has(address)) {
        const prefix = `${item.id}~${key}`;
        address = prefix;
        for (
          let suffix = 1;
          this.#displayOwners.has(address) || this.#unverifiedAddresses.has(address);
          suffix++
        )
          address = `${prefix}~${suffix}`;
      }
      this.#displayOwners.set(address, key);
      this.#addresses.set(key, address);
    }
    this.#unverifiedAddresses.delete(item.id);
    const previous = this.#currentWires.get(key);
    if (previous !== undefined && previous !== item.id && this.#aliases.get(previous) === key)
      this.#retire(previous, key);
    this.#currentWires.set(key, item.id);
    this.#aliases.set(item.id, key);
    this.#retired.delete(item.id);
    return address === item.id ? item : { ...item, id: address };
  }

  rows<T extends Identity>(items: readonly T[]): T[] {
    return items.map((item) => this.row(item));
  }

  address(id: string): string {
    const key = this.#aliases.get(id) ?? this.#retired.get(id);
    return (key === undefined ? undefined : this.#addresses.get(key)) ?? id;
  }

  delta(payload: Delta): Delta {
    const { itemId } = payload;
    if (itemId === undefined) return payload;
    if (!payload.block_identity && !this.#aliases.has(itemId) && !this.#retired.has(itemId))
      this.#unverifiedAddresses.add(itemId);
    const address = payload.block_identity
      ? this.row({ id: itemId, kind: "agent-message", block_identity: payload.block_identity }).id
      : this.address(itemId);
    return address === itemId ? payload : { ...payload, itemId: address };
  }

  /** Retired verified addresses continue to route late deltas, and never delete the row. */
  removed(ids: readonly string[] | undefined): string[] {
    return (ids ?? []).filter((id) => {
      const key = this.#aliases.get(id) ?? this.#retired.get(id);
      if (key !== undefined) this.#retire(id, key);
      // A tombstone can precede an unverified history read.
      // They are never sufficient to remove a verified native row.
      return key === undefined && !this.#displayOwners.has(id);
    });
  }

  #retire(id: string, key: string): void {
    this.#aliases.delete(id);
    this.#retired.delete(id);
    this.#retired.set(id, key);
    if (this.#retired.size > MAX_ALIASES) this.#retired.delete(this.#retired.keys().next().value!);
  }
}

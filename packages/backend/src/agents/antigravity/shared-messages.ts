import { createHash, randomUUID } from "node:crypto";
import {
  ACP_WORKER_REPORT_MESSAGE_ID_LIMIT,
  trackAcpWorkerReportPrompt,
} from "../../acp-worker-report-prompt";
import type { ConversationEvent } from "../../session-events";
import type { ManagedBinding } from "../../sessions/managed-bindings";

const digest = (values: readonly unknown[]) =>
  createHash("sha256").update(JSON.stringify(values)).digest("base64url");

/** The same verified binding and source file must back both live and historical addresses. */
export function sharedMessageScope(binding: ManagedBinding, database: string | null) {
  if (binding.storageScope !== "shared-slot" || !binding.slotId || !database) return;
  return digest([
    binding.hostId,
    binding.workspaceId,
    binding.sessionId,
    binding.createdAt,
    binding.slotId,
    binding.nativeId,
    database,
  ]);
}

export function sharedMessageId(scope: string, kind: string, nativeId: string) {
  return "acp-message:" + digest([scope, kind, nativeId]);
}

type Row = Record<string, unknown>;

interface HistoryProof {
  occupied?: Set<string>;
  prefix?: { size: number; digest: string };
  skipped: number;
  pending: { kind: unknown; address?: string; content: string }[];
}
// Keep only digests, never message bodies. Busy reads cannot acquire the ACP
// writer again to check whether a new connection reused an earlier address.
const MAX_KNOWN_ADDRESSES = 4096;
const idleProofs = new Map<string, HistoryProof>();
const pendingProofs = new Map<string, HistoryProof>();
// At the hard pending limit, an untracked tail must not become proof of an
// empty tail later. A bounded membership filter can only downgrade coverage.
const droppedTails = new Uint8Array(8192);
function droppedTail(scope: string, remember = false) {
  const bytes = createHash("sha256").update(scope).digest();
  return [0, 2, 4].every((offset) => {
    const bit = bytes.readUInt16BE(offset);
    const cell = bit >> 3;
    const mask = 1 << (bit & 7);
    if (remember) droppedTails[cell] = droppedTails[cell]! | mask;
    return (droppedTails[cell]! & mask) !== 0;
  });
}

function cachedProof(scope: string) {
  return pendingProofs.get(scope) ?? idleProofs.get(scope);
}

function proof(scope: string): HistoryProof | undefined {
  return cachedProof(scope) ?? (droppedTail(scope) ? undefined : { pending: [], skipped: 0 });
}

function rememberIdleProof(scope: string, state: HistoryProof) {
  pendingProofs.delete(scope);
  idleProofs.delete(scope);
  idleProofs.set(scope, state);
  if (idleProofs.size > 64) idleProofs.delete(idleProofs.keys().next().value!);
}

function retainPendingProof(scope: string, state: HistoryProof) {
  if (pendingProofs.has(scope)) return true;
  idleProofs.delete(scope);
  // Allow one pending proof per possible conversation subscription. Ordinary
  // reads and later turns cannot evict evidence that still awaits history.
  if (pendingProofs.size >= 128) {
    droppedTail(scope, true);
    return false;
  }
  pendingProofs.set(scope, state);
  return true;
}
const isMessage = (row: Row | ConversationEvent) =>
  row.kind === "user-message" || row.kind === "agent-message";

// Reaching the start of the file is not evidence that the latest prompt has
// landed. Require continuity of the previously read prefix and the completed
// tail. Text can veto a truncated replay, never identify a message by itself.
export function sharedReplayCoversTail(scope: string, events: ConversationEvent[]) {
  const state = proof(scope);
  if (!state) return false;
  const messages = events.filter(isMessage);
  const addresses = messages.map((item) => item.id);
  const size = state.prefix?.size ?? 0;
  const start = state.prefix ? size + state.skipped : messages.length - state.pending.length;
  const covered =
    !state.pending.length ||
    ((state.prefix
      ? digest(addresses.slice(0, size)) === state.prefix.digest
      : state.pending.some((entry) => entry.address)) &&
      state.pending.every((entry, index) => {
        const row = messages[start + index];
        return (
          row !== undefined &&
          row.kind === entry.kind &&
          (!entry.address || row.id === entry.address || row.id.startsWith(entry.address + ":")) &&
          digest([row.content]) === entry.content
        );
      }));
  if (covered) {
    state.pending = [];
    state.skipped = 0;
    state.prefix = { size: addresses.length, digest: digest(addresses) };
    state.occupied = addresses.length <= MAX_KNOWN_ADDRESSES ? new Set(addresses) : undefined;
    rememberIdleProof(scope, state);
  }
  return covered;
}

/** A bounded active turn. Never replay earlier previews into a new subscription. */
export class SharedTurnMessages {
  readonly #items = new Map<string, Row>();
  readonly #local = "live:" + randomUUID();
  readonly #input = this.#local + ":user";
  readonly #prompt?: ReturnType<typeof trackAcpWorkerReportPrompt>;
  readonly #seenBefore = new Map<string, boolean>();
  readonly #native = new Map<string, string>();
  #last?: { kind: string; id: string; local: string };

  constructor(
    readonly turnId: string,
    readonly scope: string | undefined,
    input: Row,
    private readonly seen: (id: string) => boolean,
  ) {
    this.#items.set(this.#input, { ...input, id: this.#input });
    if (scope && input.attachment_count === 0 && typeof input.content === "string")
      this.#prompt = trackAcpWorkerReportPrompt(input.content);
  }

  observe(update: Row) {
    this.#prompt?.observe(update);
    const { messageId: id, sessionUpdate: kind } = update;
    if (
      (kind !== "user_message_chunk" && kind !== "agent_message_chunk") ||
      typeof id !== "string" ||
      id.length > ACP_WORKER_REPORT_MESSAGE_ID_LIMIT
    ) {
      this.#last = undefined;
      return;
    }
    if (this.#last?.kind === kind && this.#last.id === id) return this.#last.local;
    // A new run must not inherit an earlier fragment's accumulated text or delta offset.
    const reused = this.#seenBefore.has(id);
    this.#seenBefore.set(id, reused || this.seen(id));
    const local = reused ? "live:" + randomUUID() : id;
    this.#last = { kind, id, local };
    return local;
  }

  add(item: Row, messageId?: unknown) {
    const kind = String(item.kind);
    let id = String(item.id);
    if (kind !== "tool-summary") {
      const key =
        this.scope &&
        typeof messageId === "string" &&
        messageId.trim() &&
        this.#seenBefore.has(messageId)
          ? sharedMessageId(this.scope, kind, messageId)
          : undefined;
      const state = this.scope ? cachedProof(this.scope) : undefined;
      id =
        key &&
        !this.#seenBefore.get(String(messageId)) &&
        state?.occupied &&
        !state.occupied.has(key)
          ? key
          : this.#local + ":" + digest([kind, id]);
      if (key) this.#native.set(id, key);
    }
    // A native ID proves identity, not that a partial history already contains this reply.
    const row = { ...item, id, ephemeral: true };
    this.#items.set(id, row);
    // Keep both opening witnesses until the echo check settles, plus the latest 99 items.
    if (this.#items.size > 101) {
      const echo = this.#echo();
      for (const key of this.#items.keys()) {
        if (key === this.#input || key === echo) continue;
        this.#items.delete(key);
        this.#native.delete(key);
        break;
      }
    }
    return row;
  }

  #echo() {
    const echo = this.#prompt?.match();
    if (!echo || !this.scope) return;
    const address = sharedMessageId(this.scope, "user-message", echo);
    for (const [id, key] of this.#native) if (key === address) return id;
  }

  finish() {
    if (!this.scope) return;
    const state = proof(this.scope);
    if (!state || !retainPendingProof(this.scope, state)) return;
    for (const item of this.snapshot().items.filter(isMessage)) {
      const address = this.#native.get(String(item.id));
      if (address && state.occupied) {
        if (state.occupied.size >= MAX_KNOWN_ADDRESSES) state.occupied = undefined;
        else state.occupied.add(address);
      }
      if (state.pending.length === 256) {
        state.pending.shift();
        state.skipped++;
      }
      state.pending.push({ kind: item.kind, address, content: digest([item.content]) });
    }
  }

  snapshot() {
    let items = [...this.#items.values()];
    const replaceItemIds: string[] = [];
    const echo = this.#echo();
    const confirmed = echo && this.#items.get(echo);
    if (confirmed) {
      const input = this.#items.get(this.#input)!;
      items = items.filter((item) => item !== confirmed);
      items[0] = { ...input, id: confirmed.id };
      replaceItemIds.push(this.#input);
    }
    // The first row is the opening input. Keep that boundary even when tools fill the window.
    if (items.length > 100) items = [items[0]!, ...items.slice(-99)];
    return { items, replaceItemIds };
  }
}

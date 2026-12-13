import { createHash, randomUUID } from "node:crypto";
import {
  ACP_WORKER_REPORT_MESSAGE_ID_LIMIT,
  trackAcpWorkerReportPrompt,
} from "../../acp-worker-report-prompt";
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

/** A bounded active turn. Never replay earlier previews into a new subscription. */
export class SharedTurnMessages {
  readonly #items = new Map<string, Row>();
  readonly #local = "live:" + randomUUID();
  readonly #input = this.#local + ":user";
  readonly #prompt?: ReturnType<typeof trackAcpWorkerReportPrompt>;
  readonly #seenBefore = new Map<string, boolean>();

  constructor(
    readonly turnId: string,
    readonly scope: string | undefined,
    input: Row,
    private readonly seen: (id: string) => boolean,
  ) {
    this.#items.set(this.#input, { ...input, id: this.#input });
    if (scope && input.attachment_count === 0 && typeof input.content === "string")
      this.#prompt = trackAcpWorkerReportPrompt(input.content, seen);
  }

  observe(update: Row) {
    this.#prompt?.observe(update);
    const id = update.messageId;
    if (
      (update.sessionUpdate === "user_message_chunk" ||
        update.sessionUpdate === "agent_message_chunk") &&
      typeof id === "string" &&
      id.length <= ACP_WORKER_REPORT_MESSAGE_ID_LIMIT &&
      !this.#seenBefore.has(id)
    )
      this.#seenBefore.set(id, this.seen(id));
  }

  add(item: Row, messageId?: unknown) {
    const kind = String(item.kind);
    let id = String(item.id);
    if (kind !== "tool-summary") {
      id =
        this.scope &&
        typeof messageId === "string" &&
        messageId.trim() &&
        this.#seenBefore.get(messageId) === false
          ? sharedMessageId(this.scope, kind, messageId)
          : this.#local + ":" + digest([kind, id]);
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
        break;
      }
    }
    return row;
  }

  #echo() {
    const echo = this.#prompt?.match();
    return echo && this.scope && sharedMessageId(this.scope, "user-message", echo);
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

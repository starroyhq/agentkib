import { conversationBlockIdentity, conversationBlockKey } from "@agentkib/runtime-protocol";
import type { ConversationItem } from "./index";

type Source = "history" | "live" | "preview";
type Observation = { item: ConversationItem; source: Source; rank: number };
type Evidence = {
  fields: Partial<Record<Source, ConversationItem>>;
  body?: Observation;
  tool?: Observation;
  attachmentCount: number;
};

export type RetainedConversationObservations = { scope?: string; rows: [string, Evidence][] };

const terminalToolStates = new Set([
  "complete",
  "completed",
  "success",
  "failed",
  "error",
  "cancelled",
  "canceled",
  "interrupted",
  "declined",
  "denied",
  "rejected",
]);
const runningToolStates = new Set(["running", "inprogress", "in-progress", "pending"]);

function toolRank(status: string) {
  const normalized = status.toLowerCase();
  return terminalToolStates.has(normalized) ? 2 : runningToolStates.has(normalized) ? 1 : 0;
}

function bodyObservation(
  previous: Observation | undefined,
  item: ConversationItem,
  source: Source,
) {
  if (typeof item.content !== "string") return previous;
  const rank = source === "preview" ? 0 : item.truncated ? 1 : 2;
  if (
    !previous ||
    rank > previous.rank ||
    (rank === previous.rank && item.content.startsWith(previous.item.content ?? ""))
  )
    return { item, source, rank };
  return previous;
}

function toolObservation(
  previous: Observation | undefined,
  item: ConversationItem,
  source: Source,
) {
  if (typeof item.tool_status !== "string") return previous;
  const rank = source === "preview" ? -1 : toolRank(item.tool_status);
  if (
    !previous ||
    rank > previous.rank ||
    (rank === previous.rank && (source === "history" || previous.source !== "history"))
  )
    return { item, source, rank };
  return previous;
}

/** Resolve one verified block from accepted raw observations, independently of its position. */
function projectObservation(address: string, evidence: Evidence): ConversationItem {
  const { history, live, preview } = evidence.fields;
  const body = evidence.body?.item;
  const tool = evidence.tool?.item;
  const images = history?.images ?? live?.images;
  const attachments = history?.attachments ?? live?.attachments;
  const phase = history?.message_phase ?? live?.message_phase ?? preview?.message_phase;
  const item = {
    ...(history || live ? {} : preview),
    ...live,
    ...history,
    id: address,
    ephemeral: history || live ? (history?.ephemeral ?? live?.ephemeral) : true,
    attachment_count: Math.max(
      evidence.attachmentCount,
      images?.length ?? 0,
      attachments?.length ?? 0,
    ),
  } as ConversationItem;
  if (item.ephemeral === undefined) delete item.ephemeral;
  if (body) {
    item.content = body.content;
    item.truncated = body.truncated;
  }
  if (tool) {
    item.tool_status = tool.tool_status;
    if (tool.duration_ms !== undefined) item.duration_ms = tool.duration_ms;
    if (tool.tool_name !== undefined) item.tool_name = tool.tool_name;
  }
  if (phase === undefined) delete item.message_phase;
  else item.message_phase = phase;
  if (images === undefined) delete item.images;
  else item.images = images;
  if (attachments === undefined) delete item.attachments;
  else item.attachments = attachments;
  return item;
}

export class ConversationObservations {
  #scope?: string;
  #rows = new Map<string, Evidence>();

  constructor(retained?: RetainedConversationObservations) {
    this.#scope = retained?.scope;
    for (const [key, evidence] of retained?.rows ?? [])
      this.#rows.set(key, { ...evidence, fields: { ...evidence.fields } });
  }

  retain(items: readonly ConversationItem[]): RetainedConversationObservations | undefined {
    const rows: [string, Evidence][] = [];
    for (const item of items) {
      const key = conversationBlockKey(item);
      const evidence = key === undefined ? undefined : this.#rows.get(key);
      if (key !== undefined && evidence)
        rows.push([key, { ...evidence, fields: { ...evidence.fields } }]);
    }
    return rows.length ? { scope: this.#scope, rows } : undefined;
  }

  acceptSource(scope: string | undefined): void {
    if (scope === undefined || scope === this.#scope) return;
    if (this.#scope !== undefined) this.reset();
    this.#scope = scope;
  }

  reset(): void {
    this.#scope = undefined;
    this.#rows.clear();
  }

  observe(items: readonly ConversationItem[], source: "history" | "live"): void {
    for (const item of items) {
      const key = conversationBlockKey(item);
      const scope = conversationBlockIdentity(item.block_identity)?.scope;
      if (!key || !scope || (this.#scope !== undefined && this.#scope !== scope)) continue;
      this.#scope ??= scope;
      const kind = item.ephemeral ? "preview" : source;
      let evidence = this.#rows.get(key);
      if (!evidence) {
        evidence = { fields: {}, attachmentCount: 0 };
        this.#rows.set(key, evidence);
      }
      const fields = Object.fromEntries(
        Object.entries(item).filter(([, value]) => value !== undefined),
      );
      evidence.fields[kind] = { ...evidence.fields[kind], ...fields } as ConversationItem;
      evidence.body = bodyObservation(evidence.body, item, kind);
      evidence.tool = toolObservation(evidence.tool, item, kind);
      evidence.attachmentCount = Math.max(evidence.attachmentCount, item.attachment_count ?? 0);
    }
  }

  withdrawPreview(address: string): void {
    for (const [key, evidence] of this.#rows) {
      if (evidence.fields.preview?.id !== address) continue;
      if (evidence.fields.history || evidence.fields.live) {
        delete evidence.fields.preview;
        if (evidence.body?.source === "preview") delete evidence.body;
        if (evidence.tool?.source === "preview") delete evidence.tool;
      } else {
        this.#rows.delete(key);
      }
      return;
    }
  }

  forgetWhere(removes: (item: ConversationItem) => boolean): void {
    for (const [key, { fields }] of this.#rows) {
      const observation = fields.history ?? fields.live ?? fields.preview;
      if (observation && removes(observation)) this.#rows.delete(key);
    }
  }

  project(items: ConversationItem[]): ConversationItem[] {
    return items.map((item) => {
      const key = conversationBlockKey(item);
      const evidence = key === undefined ? undefined : this.#rows.get(key);
      return evidence ? projectObservation(item.id, evidence) : item;
    });
  }
}

import { acpObject, stringifyAcpJson } from "../../acp-json";

type CompactionRecord = {
  compactionId: string;
  position: number;
  status: string;
  terminal: boolean;
  summary?: Record<string, unknown>[] | null;
  chunks: Record<string, unknown>[];
  error?: string | null;
  _meta?: Record<string, unknown> | null;
};
const compactionTerminal = new Set(["completed", "failed", "cancelled"]);

/** Preview v1 extension: omitted fields are patches; first receipt fixes timeline position. */
export class AcpCompactionState {
  #records = new Map<string, CompactionRecord>();
  #nextPosition = 0;
  get active(): boolean {
    return [...this.#records.values()].some((record) => !record.terminal);
  }
  snapshot(): CompactionRecord[] {
    return structuredClone([...this.#records.values()]);
  }
  isTerminal(id: string): boolean {
    return this.#records.get(id)?.terminal === true;
  }
  apply(update: Record<string, unknown>): boolean {
    const position = this.#nextPosition++;
    const kind = update.sessionUpdate;
    if (kind !== "compaction_update" && kind !== "compaction_summary_chunk") return false;
    const id = update.compactionId;
    if (typeof id !== "string" || !id.trim() || Buffer.byteLength(id) > 256)
      throw new Error("Invalid ACP compaction ID");
    const previous = this.#records.get(id);
    if (kind === "compaction_summary_chunk") {
      if (!previous || previous.terminal || previous.status !== "in_progress")
        throw new Error("ACP compaction summary chunk outside active compaction");
      const chunk = {
        content: this.#content(update.content),
        ...(Object.hasOwn(update, "_meta") ? { _meta: this.#meta(update._meta) } : {}),
      };
      const next = { ...previous, chunks: [...previous.chunks, chunk] };
      this.#save(id, next);
      return true;
    }
    if (typeof update.status !== "string" || !update.status || update.status.length > 128)
      throw new Error("Invalid ACP compaction status");
    if (previous?.terminal && update.status === "in_progress")
      throw new Error("ACP compaction ID reused after completion");
    const next: CompactionRecord = previous
      ? structuredClone(previous)
      : { compactionId: id, position, status: update.status, terminal: false, chunks: [] };
    next.status = update.status;
    // Unknown future statuses cannot terminate an active compaction.
    next.terminal = next.terminal || compactionTerminal.has(update.status);
    if (Object.hasOwn(update, "summary")) {
      if (update.summary !== null && !Array.isArray(update.summary))
        throw new Error("Invalid ACP compaction summary");
      if (Array.isArray(update.summary) && update.summary.length && update.status !== "completed")
        throw new Error("ACP compaction summary is only valid on completion");
      next.summary =
        update.summary === null ? null : update.summary.map((block) => this.#content(block));
      next.chunks = [];
    }
    if (Object.hasOwn(update, "error")) {
      if (update.error !== null && typeof update.error !== "string")
        throw new Error("Invalid ACP compaction error");
      if (typeof update.error === "string" && update.status !== "failed")
        throw new Error("ACP compaction error is only valid on failure");
      next.error = update.error;
    }
    if (Object.hasOwn(update, "_meta")) {
      next._meta = this.#meta(update._meta);
    }
    this.#save(id, next);
    return true;
  }
  #meta(value: unknown): Record<string, unknown> | null {
    if (value !== null && (typeof value !== "object" || Array.isArray(value)))
      throw new Error("Invalid ACP compaction metadata");
    return value === null ? null : (structuredClone(value) as Record<string, unknown>);
  }
  #content(value: unknown): Record<string, unknown> {
    const block = acpObject(value);
    if (
      typeof block.type !== "string" ||
      !block.type ||
      (block.type === "text" && typeof block.text !== "string")
    )
      throw new Error("Invalid ACP compaction content block");
    return structuredClone(block);
  }
  #save(id: string, record: CompactionRecord): void {
    if (!this.#records.has(id) && this.#records.size >= 1024)
      throw new Error("ACP compaction history limit exceeded");
    const records = [...this.#records.values()].filter((entry) => entry.compactionId !== id);
    records.push(record);
    if (record.chunks.length > 4096 || Buffer.byteLength(stringifyAcpJson(records)) > 1024 * 1024)
      throw new Error("ACP compaction content limit exceeded");
    this.#records.set(id, record);
  }
}

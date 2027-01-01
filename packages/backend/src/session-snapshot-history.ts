import { conversationBlockSourceScope } from "@agentkib/runtime-protocol";
import { projectWorkerDispatches } from "./orchestration/worker-dispatch-projection";
import type { WorkerDispatchAdapter } from "./orchestration/worker-dispatch-proof";
import { projectWorkerReports } from "./worker-report-ledger";
import {
  carryHistoryDelivery,
  historyDeliveryCurrent,
  requireHistoryDelivery,
} from "./sessions/history-delivery";

export interface SnapshotHistory {
  items: Record<string, unknown>[];
  completeItems: boolean;
  blockSourceScope?: string;
}

const record = (item: unknown): item is Record<string, unknown> =>
  !!item && typeof item === "object" && !Array.isArray(item);

const incompleteHistoryWarnings = new Set([
  "TRANSCRIPT_DAMAGED_LINES",
  "TRANSCRIPT_OVERSIZED_LINES",
  "TRANSCRIPT_ASSOCIATION_WINDOW",
  "TRANSCRIPT_SCAN_BUDGET",
]);

export function snapshotHistoryFromPage(
  value: unknown,
  dataDir: string,
  sessionId: string,
  workerDispatchAdapter?: WorkerDispatchAdapter,
): SnapshotHistory {
  const page = record(value)
    ? projectWorkerDispatches(
        dataDir,
        sessionId,
        projectWorkerReports(dataDir, sessionId, value),
        workerDispatchAdapter,
      )
    : {};
  return snapshotHistoryFromNativePage(page, value);
}

/** Convert a native page for live streams without consulting the managed ledger. */
export function snapshotHistoryFromNativePage(
  page: Record<string, unknown>,
  original: unknown = page,
): SnapshotHistory {
  const blockSourceScope = conversationBlockSourceScope(page.block_source_scope);
  // Exhausting the cursor only proves the scan reached the beginning. A scan
  // that lost rows or turn associations cannot make omissions authoritative.
  const incomplete =
    Array.isArray(page.warnings) &&
    page.warnings.some((warning) => incompleteHistoryWarnings.has(warning));
  return carryHistoryDelivery(original, {
    items: Array.isArray(page.events) ? page.events.filter(record) : [],
    completeItems: page.next_cursor === null && !incomplete,
    ...(blockSourceScope && { blockSourceScope }),
  });
}

const MAX_ENTRIES = 32;
const MAX_BYTES = 8 * 1024 * 1024;

/** Only the historical projection is reusable; live/control checks always run separately. */
export class SessionSnapshotHistory {
  #entries = new Map<
    string,
    { version: string; value: SnapshotHistory; bytes: number; imageIds: string[] }
  >();
  #bytes = 0;
  #revision = 0;

  constructor(
    private readonly hasImageReferences?: (ids: readonly string[]) => boolean,
    private readonly projectionVersion?: (sessionId: string) => string | null,
  ) {}

  invalidate(sessionId?: string): void {
    this.#revision++;
    if (sessionId === undefined) {
      this.#entries.clear();
      this.#bytes = 0;
    } else this.#remove(sessionId);
  }

  async read(
    sessionId: string,
    version: () => Promise<string | null>,
    load: () => Promise<SnapshotHistory>,
    signal?: AbortSignal,
  ): Promise<SnapshotHistory> {
    signal?.throwIfAborted();
    const revision = this.#revision;
    const readVersion = async () => {
      const native = await version();
      return native === null
        ? null
        : JSON.stringify([native, this.projectionVersion?.(sessionId) ?? null]);
    };
    let before: string | null;
    try {
      before = await readVersion();
    } catch (error) {
      signal?.throwIfAborted();
      this.#remove(sessionId);
      throw error;
    }
    signal?.throwIfAborted();
    // A managed/unsupported source must use the regular authorized read path;
    // never reuse an indexed projection after its ownership changes.
    if (before === null) {
      this.#remove(sessionId);
      return requireHistoryDelivery(await load());
    }
    const cached = this.#entries.get(sessionId);
    if (
      cached?.version === before &&
      revision === this.#revision &&
      historyDeliveryCurrent(cached.value) &&
      (!cached.imageIds.length || this.hasImageReferences?.(cached.imageIds) !== false)
    ) {
      this.#entries.delete(sessionId);
      this.#entries.set(sessionId, cached);
      return carryHistoryDelivery(cached.value, structuredClone(cached.value));
    }
    this.#remove(sessionId);
    const value = await load();
    signal?.throwIfAborted();
    // An append, replacement, index change or invalidation during the read must
    // not seed a later poll with an older projection under a newer identity.
    const after = await readVersion();
    signal?.throwIfAborted();
    requireHistoryDelivery(value);
    if (after !== before || revision !== this.#revision) return value;
    const bytes = Buffer.byteLength(JSON.stringify(value));
    if (bytes > MAX_BYTES) return value;
    this.#remove(sessionId);
    while (this.#entries.size >= MAX_ENTRIES || this.#bytes + bytes > MAX_BYTES) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#remove(oldest);
    }
    // An unchanged transcript can outlive the opaque media references returned by its last read.
    const imageIds = new Set<string>();
    for (const item of value.items) {
      if (!Array.isArray(item.images)) continue;
      for (const image of item.images)
        if (typeof image?.id === "string" && image.id.startsWith("session-image-v1-"))
          imageIds.add(image.id);
    }
    this.#entries.set(sessionId, {
      version: before,
      value: carryHistoryDelivery(value, structuredClone(value)),
      bytes,
      imageIds: [...imageIds],
    });
    this.#bytes += bytes;
    return value;
  }

  #remove(sessionId: string): void {
    const previous = this.#entries.get(sessionId);
    if (previous) this.#bytes -= previous.bytes;
    this.#entries.delete(sessionId);
  }
}

import { HandoffWork } from "./handoff-work";
import { McpReadWork } from "./mcp-read-work";
import { SessionTransferReadWork } from "./session-transfer-read-work";
import type { HandoffReadInput, HandoffReadKind, HandoffReadOutput } from "./handoff-read-tasks";
import { BackendTaskError, BoundedTaskQueue } from "./task-executor";
import type { CatalogObservationInput } from "./sessions/history-provider";

type NativeRead = Extract<
  HandoffReadKind,
  | `devin-${string}`
  | "dsh-history"
  | "dsh-historyJump"
  | "claude-catalog-transcripts"
  | "codex-indexed-ref-hints"
  | "codex-historyJump"
  | "read-state-transcript"
>;

type ProjectionRead = Extract<HandoffReadKind, `${string}-historyProjection`>;

/** Native reads share one bounded lane, separate from handoffs and search. */
export class NativeHistoryWork {
  readonly #queue = new BoundedTaskQueue({ name: "Native history", timeoutMs: 15_000 });
  #worker: HandoffWork;
  #projectionWorker?: HandoffWork;
  readonly #projectionQueue = new BoundedTaskQueue({
    name: "History projection",
    timeoutMs: 15_000,
  });
  #catalogWorker?: HandoffWork;
  readonly #catalogQueue = new BoundedTaskQueue({
    name: "Codex catalog observation",
    timeoutMs: 15_000,
  });
  readonly mcpReads: McpReadWork;
  readonly sessionTransferReads: SessionTransferReadWork;

  constructor(readonly filename: string) {
    this.#worker = new HandoffWork({ filename });
    this.mcpReads = new McpReadWork(filename);
    this.sessionTransferReads = new SessionTransferReadWork(filename);
  }

  read<K extends NativeRead>(kind: K, input: HandoffReadInput<K>): Promise<HandoffReadOutput<K>> {
    return this.#queue.run(async (task) => {
      if (this.#worker.closed) this.#worker = new HandoffWork({ filename: this.filename });
      const worker = this.#worker;
      try {
        return await worker.read(kind, input, task);
      } catch (error) {
        // An exited worker closes its owner. Keep ordinary native read errors intact.
        if (error instanceof BackendTaskError || !worker.closed) throw error;
        throw new BackendTaskError(
          "worker-failed",
          error instanceof Error ? error.message : undefined,
        );
      }
    });
  }

  projectHistory<K extends ProjectionRead>(
    kind: K,
    input: HandoffReadInput<K>,
  ): Promise<HandoffReadOutput<K>> {
    return this.#projectionQueue.run((task) => {
      if (!this.#projectionWorker || this.#projectionWorker.closed)
        this.#projectionWorker = new HandoffWork({ filename: this.filename });
      return this.#projectionWorker.read(kind, input, task);
    });
  }

  observeCodexCatalog(input: CatalogObservationInput) {
    return this.#catalogQueue.run((task) => {
      if (!this.#catalogWorker || this.#catalogWorker.closed)
        this.#catalogWorker = new HandoffWork({ filename: this.filename });
      return this.#catalogWorker.read("codex-catalog-observation", input, task);
    });
  }

  async close() {
    this.#queue.stop();
    this.#catalogQueue.stop();
    this.#projectionQueue.stop();
    await Promise.all([
      this.#queue.drain().then(() => this.#worker.close()),
      this.#catalogQueue.drain().then(() => this.#catalogWorker?.close()),
      this.#projectionQueue.drain().then(() => this.#projectionWorker?.close()),
      this.mcpReads.close(),
      this.sessionTransferReads.close(),
    ]);
  }
}

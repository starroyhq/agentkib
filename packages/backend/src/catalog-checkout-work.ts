import type { CatalogCheckoutInput } from "./git-checkouts";
import { HandoffWork } from "./handoff-work";
import { BackendTaskError, BoundedTaskQueue, currentTask } from "./task-executor";

/** Git metadata is read in its own worker, independent of transcript readers and handoffs. */
export class CatalogCheckoutWork {
  readonly #queue = new BoundedTaskQueue({ name: "Catalog Git checkouts", timeoutMs: 15_000 });
  #worker: HandoffWork;

  constructor(readonly filename: string) {
    this.#worker = new HandoffWork({ filename });
  }

  read(input: CatalogCheckoutInput) {
    return this.#queue.run(async (task) => {
      if (this.#worker.closed) this.#worker = new HandoffWork({ filename: this.filename });
      try {
        return await this.#worker.read("catalog-checkouts", input, task);
      } catch (error) {
        if (error instanceof BackendTaskError) throw error;
        throw new BackendTaskError("worker-failed");
      }
    }, currentTask()?.signal);
  }

  stop() {
    this.#queue.stop();
  }

  async close() {
    await this.#queue.close();
    await this.#worker.close();
  }
}

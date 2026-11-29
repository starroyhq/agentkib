import type { HandoffReadInput, HandoffReadOutput } from "./handoff-read-tasks";
import { HandoffWork } from "./handoff-work";
import {
  BackendTaskError,
  BoundedTaskQueue,
  currentTask,
  TaskAdmissionError,
} from "./task-executor";

type TransferRead = "native-import-list" | "sanitize-handoff";

/** Terminating a slow transfer read leaves the live handoff and native history workers intact. */
export class SessionTransferReadWork {
  readonly #queue = new BoundedTaskQueue({
    name: "Session transfer reads",
    capacity: 11,
    timeoutMs: 30_000,
  });
  #worker: HandoffWork;

  constructor(readonly filename: string) {
    this.#worker = new HandoffWork({ filename });
  }

  async read<K extends TransferRead>(
    kind: K,
    input: HandoffReadInput<K>,
  ): Promise<HandoffReadOutput<K>> {
    const owner = currentTask();
    try {
      return await this.#queue.run(
        (task) => {
          if (this.#worker.closed) this.#worker = new HandoffWork({ filename: this.filename });
          return this.#worker.read(kind, input, task);
        },
        owner?.signal,
        owner?.deadlineAt,
      );
    } catch (error) {
      if (error instanceof BackendTaskError && error.reason === "queue-full")
        throw new TaskAdmissionError();
      throw error;
    }
  }

  async close(): Promise<void> {
    await this.#queue.close();
    await this.#worker.close();
  }
}

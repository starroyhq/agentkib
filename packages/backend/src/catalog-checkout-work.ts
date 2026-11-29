import {
  catalogCheckoutDirectories,
  checkoutCodexHome,
  type CatalogCheckoutInput,
  type CatalogCheckoutRead,
  type CatalogCheckoutStore,
  type CheckoutWorkspace,
} from "./git-checkouts";
import { HandoffWork } from "./handoff-work";
import { BackendTaskError, BoundedTaskQueue, currentTask } from "./task-executor";

// Both phases of one catalog read share this allowance.
export const CATALOG_CHECKOUT_TIMEOUT_MS = 5_000;

/** Git metadata is read in its own worker, independent of transcript readers and handoffs. */
export class CatalogCheckoutWork {
  readonly #queue = new BoundedTaskQueue({
    name: "Catalog Git checkouts",
    timeoutMs: CATALOG_CHECKOUT_TIMEOUT_MS,
  });
  #worker: HandoffWork;

  constructor(readonly filename: string) {
    this.#worker = new HandoffWork({ filename });
  }

  read(input: CatalogCheckoutInput, deadlineAt?: number) {
    return this.#queue.run(
      async (task) => {
        if (this.#worker.closed) this.#worker = new HandoffWork({ filename: this.filename });
        try {
          return await this.#worker.read("catalog-checkouts", input, task);
        } catch (error) {
          if (error instanceof BackendTaskError) throw error;
          throw new BackendTaskError("worker-failed");
        }
      },
      currentTask()?.signal,
      deadlineAt,
    );
  }

  stop() {
    this.#queue.stop();
  }

  async close() {
    await this.#queue.close();
    await this.#worker.close();
  }
}

/** The directory can still be read when Git work is unavailable or beyond its budget. */
export async function catalogCheckoutFacts(
  store: CatalogCheckoutStore,
  environment: NodeJS.ProcessEnv,
  registrations: readonly CheckoutWorkspace[],
  rows: readonly unknown[],
  read: CatalogCheckoutRead,
  deadlineAt = Date.now() + CATALOG_CHECKOUT_TIMEOUT_MS,
) {
  currentTask()?.checkpoint();
  if (Date.now() >= deadlineAt) return;
  const input = {
    workspaces: registrations,
    directories: catalogCheckoutDirectories(store, rows),
    codexHome: checkoutCodexHome(environment),
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const expired = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), Math.max(0, deadlineAt - Date.now()));
      timer.unref();
    });
    // The worker holds its queue slot until it stops, even after this deadline.
    return await Promise.race([expired, read(input, deadlineAt)]);
  } catch (error) {
    currentTask()?.checkpoint();
    if (
      error instanceof BackendTaskError &&
      (error.reason === "worker-failed" ||
        error.reason === "queue-full" ||
        error.reason === "deadline-exceeded")
    )
      return;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";

// Leave room for admission and the response within the shortest remote request deadline (15 s).
const TRANSFER_FENCE_MS = 5_000;

/** Stops new report attempts during a transfer and lets the current attempt settle. */
export class LeadReportPumps {
  #active = new Map<string, { promise: Promise<void>; resolve: () => void }>();
  #transferring = new Set<string>();

  busy(id: string): boolean {
    return this.#active.has(id) || this.transferring(id);
  }

  transferring(id: string): boolean {
    return this.#transferring.has(id);
  }

  start(id: string): void {
    let settle!: () => void;
    const promise = new Promise<void>((resolve) => (settle = resolve));
    this.#active.set(id, { promise, resolve: settle });
  }

  finish(id: string): void {
    const active = this.#active.get(id);
    this.#active.delete(id);
    active?.resolve();
  }

  async quiesce<T>(
    source: string,
    target: string,
    prepare: (assertWithinDeadline: () => void) => T | Promise<T>,
  ): Promise<T> {
    const sessions = new Set([source, target]);
    if ([...sessions].some((id) => this.transferring(id)))
      throw new Error(REMOTE_ERROR_CODES.operationBusy);
    for (const id of sessions) this.#transferring.add(id);
    const deadline = performance.now() + TRANSFER_FENCE_MS;
    const busy = new Error(REMOTE_ERROR_CODES.operationBusy);
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(busy);
      }, TRANSFER_FENCE_MS);
    });
    const assertWithinDeadline = () => {
      if (expired || performance.now() >= deadline) throw busy;
    };
    const run = async () => {
      await Promise.all([...sessions].map((id) => this.#active.get(id)?.promise));
      assertWithinDeadline();
      return prepare(assertWithinDeadline);
    };
    try {
      return await Promise.race([run(), timeout]);
    } finally {
      clearTimeout(timer);
      for (const id of sessions) this.#transferring.delete(id);
    }
  }
}

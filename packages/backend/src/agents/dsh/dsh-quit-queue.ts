import { QUIT_ADMISSION_LEASE_MS, QUIT_ADMISSION_TIMEOUT_MS } from "../../local-runtime-ipc";
import { z } from "zod";
import type { QuitWorkNativeQueue } from "../../sessions/quit-work";

const nativeQueueSchema = z
  .array(
    z.object({
      id: z.string().min(1).max(256),
      count: z.number().int().positive(),
      signature: z.string().regex(/^[a-f0-9]{64}$/),
    }),
  )
  .max(512);

export function readDshQuitQueue(
  value: unknown,
  runtimeToken: string,
  session: (id: string) => { sessionId: string; title: string },
): QuitWorkNativeQueue | null {
  const parsed = nativeQueueSchema.safeParse(value);
  if (!parsed.success) return null;
  return parsed.data.map(({ id, count, signature }) => ({
    ...session(id),
    agent: "deepseek-harness",
    count,
    signature: `${runtimeToken}:${signature}`,
  }));
}

export function confirmedDshQuitQueue(
  current: QuitWorkNativeQueue | null,
  confirmed: QuitWorkNativeQueue | null,
  allowUnconfirmed = false,
): boolean {
  if (current === null) return confirmed === null || allowUnconfirmed;
  return current.every((item) =>
    confirmed?.some(
      ({ sessionId, signature }) => sessionId === item.sessionId && signature === item.signature,
    ),
  );
}

/** Poll only until the queue changes. The owning bridge observes changes on its normal stream. */
export class DshQuitQueueSampling {
  #index = 0;
  #nextAt = 0;

  ready(now: number): boolean {
    return now >= this.#nextAt;
  }

  defer(now: number, interval: number): void {
    const delays = [1, 2, 4, 12] as const;
    this.#nextAt = now + delays[this.#index]! * interval;
    this.#index = Math.min(this.#index + 1, delays.length - 1);
  }

  reset(): void {
    this.#index = 0;
    this.#nextAt = 0;
  }
}

export class DshQuitAdmission {
  #reservation?: NodeJS.Timeout;
  #shuttingDown = false;

  get reserved(): boolean {
    return this.#shuttingDown || this.#reservation !== undefined;
  }

  blocks(command: string, managed: boolean): boolean {
    return (
      (this.#shuttingDown || (managed && this.reserved)) &&
      !["quit-queues", "quit-candidate", "quit-interrupt"].includes(command)
    );
  }

  beginShutdown(): void {
    this.#shuttingDown = true;
    this.cancel();
  }

  async check(
    read: (timeoutMs: number) => Promise<QuitWorkNativeQueue | null>,
    wait: Promise<void> | undefined,
    confirmed: QuitWorkNativeQueue | null,
    reserve: boolean,
    allowUnconfirmed: boolean,
    verified?: (queue: QuitWorkNativeQueue | null) => void,
  ): Promise<boolean> {
    const deadline = performance.now() + QUIT_ADMISSION_TIMEOUT_MS;
    if (wait) await wait;
    if (this.reserved) return false;
    const reservation = reserve
      ? setTimeout(() => this.cancel(), QUIT_ADMISSION_LEASE_MS).unref()
      : undefined;
    this.#reservation = reservation;
    let allowed = false;
    try {
      const remaining = deadline - performance.now();
      const current = remaining > 0 ? await read(remaining).catch(() => null) : null;
      if (reserve && this.#reservation !== reservation) return false;
      allowed = confirmedDshQuitQueue(current, confirmed, allowUnconfirmed);
      if (allowed && reserve) verified?.(current);
      return allowed;
    } finally {
      if (reservation && !allowed && this.#reservation === reservation) this.cancel();
    }
  }

  cancel(): void {
    clearTimeout(this.#reservation);
    this.#reservation = undefined;
  }
}

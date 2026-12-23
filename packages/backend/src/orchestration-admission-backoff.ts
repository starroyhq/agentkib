export type AdmissionBackoffState = {
  available: boolean;
  retryAt: number | null;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
};

export type AdmissionBackoffOptions = {
  baseDelayMs?: number;
  maxDelayMs?: number;
  stableSamples?: number;
};

/**
 * Throttles repeated admission probes while requiring stable recovery evidence.
 * A failed first probe is visible immediately, while a previously unavailable
 * admission needs two consecutive successful probes before it becomes usable.
 */
export class AdmissionBackoff {
  readonly #baseDelayMs: number;
  readonly #maxDelayMs: number;
  readonly #stableSamples: number;
  readonly #states = new Map<string, AdmissionBackoffState>();

  constructor(options: AdmissionBackoffOptions = {}) {
    this.#baseDelayMs = options.baseDelayMs ?? 1_000;
    this.#maxDelayMs = options.maxDelayMs ?? 5 * 60_000;
    this.#stableSamples = options.stableSamples ?? 2;
    if (
      !Number.isFinite(this.#baseDelayMs) ||
      this.#baseDelayMs <= 0 ||
      !Number.isFinite(this.#maxDelayMs) ||
      this.#maxDelayMs < this.#baseDelayMs ||
      !Number.isInteger(this.#stableSamples) ||
      this.#stableSamples < 2
    )
      throw new Error("invalid-admission-backoff-options");
  }

  observe(key: string, probe: () => boolean, now = Date.now()): AdmissionBackoffState {
    const prior = this.#states.get(key);
    if (prior && !prior.available && prior.retryAt !== null && now < prior.retryAt)
      return { ...prior };

    const available = probe();
    if (available) {
      const consecutiveSuccesses = (prior?.consecutiveSuccesses ?? 0) + 1;
      if (prior && !prior.available && consecutiveSuccesses < this.#stableSamples) {
        const next = {
          ...prior,
          consecutiveSuccesses,
          consecutiveFailures: 0,
          retryAt: now + this.#baseDelayMs,
        };
        this.#states.set(key, next);
        return { ...next };
      }
      const next: AdmissionBackoffState = {
        available: true,
        retryAt: null,
        consecutiveFailures: 0,
        consecutiveSuccesses,
      };
      this.#states.set(key, next);
      return { ...next };
    }

    const consecutiveFailures = (prior?.consecutiveFailures ?? 0) + 1;
    if (prior?.available && consecutiveFailures < this.#stableSamples) {
      const next = {
        ...prior,
        consecutiveFailures,
        consecutiveSuccesses: 0,
      };
      this.#states.set(key, next);
      return { ...next };
    }
    const delay = Math.min(
      this.#maxDelayMs,
      this.#baseDelayMs * 2 ** Math.min(consecutiveFailures - 1, 30),
    );
    const next: AdmissionBackoffState = {
      available: false,
      retryAt: now + delay,
      consecutiveFailures,
      consecutiveSuccesses: 0,
    };
    this.#states.set(key, next);
    return { ...next };
  }

  peek(key: string): AdmissionBackoffState | undefined {
    const state = this.#states.get(key);
    return state && { ...state };
  }

  /** User or network state changes can explicitly reopen the fast probe lane. */
  reset(key: string): void {
    this.#states.delete(key);
  }

  clear(): void {
    this.#states.clear();
  }
}

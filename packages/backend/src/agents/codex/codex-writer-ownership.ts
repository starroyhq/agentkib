import { captureReadDeliveryLease } from "../../sessions/read-delivery-observation";
import {
  observeReadDeliveryLease,
  type ReadDeliveryLease,
} from "../../sessions/read-delivery-lease";
import type { QueueReadWitness } from "../../sessions/queue-read-world";
import {
  pendingCodexFollowerCapabilityFacts,
  publishCodexReadFacts,
} from "./codex-follower-read-evidence";

type Ownership = { checkedAt: number; reason: string | null };
type Observation = { value: Ownership; proof?: ReadDeliveryLease; cached: boolean };

function fact(observation: Observation | undefined): string {
  return JSON.stringify([observation?.value?.reason, observation?.proof]);
}

/** The standby cache and the last consumed writer evidence have separate lifetimes. */
export class CodexWriterOwnership {
  readonly #observed = new Map<string, Observation>();

  constructor(
    private readonly dataDir: string,
    private readonly hasReads: (id: string) => boolean,
  ) {}

  get(id: string): Ownership | undefined {
    const current = this.#observed.get(id);
    return current?.cached ? current.value : undefined;
  }

  delete(id: string): void {
    // Refreshing the cache is not a writer change. An outstanding read still pins its
    // original evidence, and the next observation must invalidate it if the lease moved.
    const prior = this.#observed.get(id);
    if (prior && this.hasReads(id)) prior.cached = false;
    else this.#observed.delete(id);
  }

  set(
    id: string,
    value: Ownership,
    proof?: ReadDeliveryLease,
    cached = true,
  ): Promise<void> | undefined {
    const prior = this.#observed.get(id);
    const next = {
      value,
      proof: proof ?? (prior?.value?.reason === value.reason ? prior?.proof : undefined),
      cached,
    };
    if (
      pendingCodexFollowerCapabilityFacts(this.dataDir, id) ||
      (this.hasReads(id) && fact(prior) !== fact(next))
    )
      return publishCodexReadFacts(this.dataDir, id, () => this.#observed.set(id, next));
    this.#observed.set(id, next);
  }

  sample(id: string, lock: () => string, cached = true) {
    let proof: ReadDeliveryLease | undefined;
    try {
      proof = observeReadDeliveryLease(lock());
    } catch {
      // No trusted lock entry can be associated with the session.
    }
    const reason =
      proof?.state === "free"
        ? null
        : proof?.state === "held"
          ? "codex-owner-busy"
          : "codex-owner-check-unavailable";
    const pending = this.set(id, { checkedAt: Date.now(), reason }, proof, cached);
    return { reason, proof, pending };
  }

  async capture(id: string, lock: () => string, witness: QueueReadWitness) {
    const { reason, proof, pending } = this.sample(id, lock);
    if (pending) await pending;
    const observation = this.#observed.get(id);
    if (
      !proof ||
      !observation ||
      fact(observation) !== fact({ value: { checkedAt: 0, reason }, proof, cached: true })
    )
      witness.close();
    else {
      witness.observe("queue", () => fact(this.#observed.get(id)));
      captureReadDeliveryLease(proof);
    }
    return reason;
  }
}

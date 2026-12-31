import { randomUUID } from "node:crypto";

export type ClaudeWorkspaceAffiliation =
  | { kind: "absent"; workspaceId: null; epoch: string }
  | { kind: "bound"; workspaceId: string; workspace: string; epoch: string };

export type ClaudeWorkspaceWitness = {
  fact: ClaudeWorkspaceAffiliation;
  /** Recheck the captured physical source without acquiring another owner. */
  validate(): boolean;
  /** Check the captured generation and deadline without doing I/O. */
  liveAt(now: number, monotonic?: number): boolean;
};

/** Retain the epoch of observed IDs, including after a binding disappears. */
export class ClaudeWorkspaceAffiliations {
  readonly #observed = new Map<
    string,
    { identity: string | null; epoch: string; unproven?: true }
  >();

  observe(sessionId: string, identity: string | null): string | undefined {
    const existing = this.#observed.get(sessionId);
    if (existing) {
      // A change that bypassed this runtime's publication invalidates continuity for its boot.
      if (existing.identity !== identity) existing.unproven = true;
      return existing.unproven ? undefined : existing.epoch;
    }
    const epoch = randomUUID();
    this.#observed.set(sessionId, { identity, epoch });
    return epoch;
  }

  replacement(sessionId: string, identity: string | null): (() => void) | undefined {
    const observed = this.#observed.get(sessionId);
    if (!observed || (!observed.unproven && observed.identity === identity)) return;
    return () => this.#observed.set(sessionId, { identity, epoch: randomUUID() });
  }

  current(sessionId: string, epoch: string): boolean {
    const observed = this.#observed.get(sessionId);
    return !!observed && !observed.unproven && observed.epoch === epoch;
  }

  renewLease(sessionId: string) {
    const observed = this.#observed.get(sessionId);
    if (observed && !observed.unproven) observed.epoch = randomUUID();
  }
}

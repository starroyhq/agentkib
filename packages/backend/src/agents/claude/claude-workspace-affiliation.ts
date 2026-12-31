import { randomUUID } from "node:crypto";

export type ClaudeWorkspaceAffiliation =
  | { workspaceId: null; epoch: string }
  | { workspaceId: string; workspace: string; epoch: string };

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
    if (!observed || observed.unproven || observed.identity === identity) return;
    return () => this.#observed.set(sessionId, { identity, epoch: randomUUID() });
  }

  renewLease(sessionId: string) {
    const observed = this.#observed.get(sessionId);
    if (observed && !observed.unproven) observed.epoch = randomUUID();
  }
}

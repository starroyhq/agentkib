export const CLAUDE_LOCKED_READS = new Set([
  "live",
  "capabilities",
  "inspect",
  "context",
  "events",
  "subagents",
  "subagent-events",
  "settings-state",
  "usage",
  "goal",
  "resources",
  "reconcile",
  "queue-list",
]);

export const CLAUDE_RECONCILIATION_TRIGGERS = new Set(["live", "capabilities", "inspect", "send"]);

/** Retry at most one recovery per maintenance tick, and only for a limited window. */
export class ClaudeAutomaticReconciliation {
  #pending = new Map<string, { due: number; expires: number }>();

  remember(id: string, now = Date.now()): void {
    if (this.#pending.has(id)) return;
    if (this.#pending.size >= 64) this.#pending.delete(this.#pending.keys().next().value!);
    this.#pending.set(id, { due: now + 5_000, expires: now + 120_000 });
  }

  async retry(reconcile: (id: string) => Promise<boolean>, now = Date.now()): Promise<void> {
    for (const [id, pending] of this.#pending) {
      if (pending.expires <= now) {
        this.#pending.delete(id);
        continue;
      }
      if (pending.due > now) continue;
      pending.due = now + 10_000;
      if (await reconcile(id).catch(() => false)) this.#pending.delete(id);
      return;
    }
  }
}

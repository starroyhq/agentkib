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
export const CLAUDE_WRITE_BEFORE_RECONCILIATION = new Set([
  "send",
  "steer",
  "stop",
  "approve",
  "answer",
  "queue-steer",
  "release",
  "settings",
  "settings-prepare",
  "schedule-prepare",
  "schedule-dispatch",
]);

const retryDelays = [5_000, 10_000, 45_000];

/** Only one recovery per maintenance tick. Inaccessible writers remain pending at a lower rate. */
export class ClaudeAutomaticReconciliation {
  #pending = new Map<string, { due: number; attempts: number; started: boolean }>();

  has(id: string): boolean {
    return this.#pending.has(id);
  }

  started(id: string): boolean {
    return this.#pending.get(id)?.started === true;
  }

  begin(id: string): void {
    this.remember(id);
    this.#pending.get(id)!.started = true;
  }

  forget(id: string): void {
    this.#pending.delete(id);
  }

  remember(id: string, now = Date.now()): void {
    if (this.#pending.has(id)) return;
    if (this.#pending.size >= 64) this.#pending.delete(this.#pending.keys().next().value!);
    this.#pending.set(id, { due: now + retryDelays[0]!, attempts: 0, started: false });
  }

  async retry(
    reconcile: (id: string, finalize: boolean) => Promise<boolean>,
    now = Date.now(),
  ): Promise<void> {
    for (const [id, pending] of this.#pending) {
      if (pending.due > now) continue;
      pending.due = now + (retryDelays[++pending.attempts] ?? 300_000);
      if (await reconcile(id, pending.attempts >= retryDelays.length).catch(() => false))
        this.#pending.delete(id);
      return;
    }
  }
}

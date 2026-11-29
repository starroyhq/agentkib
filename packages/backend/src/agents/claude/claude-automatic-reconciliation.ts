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
  "adopt-terminal",
  "handover-terminal",
  "release",
  "settings",
  "settings-prepare",
  "queue-steer",
  "schedule-prepare",
  "schedule-dispatch",
]);

const retryDelays = [5_000, 10_000, 45_000];
const DISCOVERY_INTERVAL_MS = 30_000;
const MIN_RETRY_INTERVAL_MS = 1_000;
const MAX_PENDING_SESSIONS = 64;
type Pending = { due: number; attempts: number; started: boolean };
type Reconcile = (id: string, finalize: boolean) => Promise<boolean>;

/** Verify unresolved receipts independently from reading or scheduling the session. */
export class ClaudeAutomaticReconciliation {
  #pending = new Map<string, Pending>();
  #reconcile?: Reconcile;
  #discover?: () => Iterable<string>;
  #discoveryAt = Infinity;
  #nextRecoveryAt = 0;
  #timer?: ReturnType<typeof setTimeout>;
  #timerAt = Infinity;
  #running?: Promise<void>;
  #stopped = false;

  start(reconcile: Reconcile, discover?: () => Iterable<string>): void {
    if (this.#stopped || this.#reconcile) return;
    this.#reconcile = reconcile;
    this.#discover = discover;
    if (discover) this.#discoveryAt = Date.now();
    this.#arm();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#pending.clear();
    this.#discover = undefined;
    this.#reconcile = undefined;
    await this.#running;
  }

  has(id: string): boolean {
    return this.#pending.has(id);
  }

  started(id: string): boolean {
    return this.#pending.get(id)?.started === true;
  }

  begin(id: string): void {
    this.remember(id);
    const pending = this.#pending.get(id);
    if (pending) pending.started = true;
  }

  forget(id: string): void {
    if (this.#pending.delete(id)) this.#arm();
  }

  remember(id: string, now = Date.now()): void {
    if (this.#remember(id, now)) this.#arm();
  }

  #remember(id: string, now: number): boolean {
    if (this.#stopped || this.#pending.has(id) || this.#pending.size >= MAX_PENDING_SESSIONS)
      return false;
    this.#pending.set(id, { due: now + retryDelays[0]!, attempts: 0, started: false });
    return true;
  }

  #nextPending(before = Infinity): [string, Pending] | undefined {
    let earliest: [string, Pending] | undefined;
    for (const row of this.#pending) {
      if (row[1].due <= before && (!earliest || row[1].due < earliest[1].due)) earliest = row;
    }
    return earliest;
  }

  #arm(): void {
    if (!this.#reconcile) return;
    const due = this.#running ? Infinity : (this.#nextPending()?.[1].due ?? Infinity);
    const at = Math.min(this.#discoveryAt, Math.max(due, this.#nextRecoveryAt));
    if (at === this.#timerAt) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#timerAt = at;
    if (at === Infinity) return;
    const timer = setTimeout(
      () => {
        if (this.#timer !== timer) return;
        this.#timer = undefined;
        this.#timerAt = Infinity;
        this.#tick();
      },
      Math.max(0, at - Date.now()),
    );
    this.#timer = timer;
    timer.unref();
  }

  #tick(): void {
    const reconcile = this.#reconcile;
    if (!reconcile) return;
    const now = Date.now();
    if (this.#discover && this.#discoveryAt <= now) {
      this.#discoveryAt = now + DISCOVERY_INTERVAL_MS;
      try {
        if (this.#pending.size < MAX_PENDING_SESSIONS)
          for (const id of this.#discover()) {
            this.#remember(id, now);
            if (this.#pending.size >= MAX_PENDING_SESSIONS) break;
          }
      } catch {
        // Retry the read-only discovery after a transient ledger failure.
      }
    }
    if (!this.#running && this.#nextRecoveryAt <= now) {
      const next = this.#nextPending(now);
      if (next) {
        this.#nextRecoveryAt = now + MIN_RETRY_INTERVAL_MS;
        void this.#run(next, reconcile, now);
      }
    }
    this.#arm();
  }

  retry(reconcile: Reconcile, now = Date.now()): Promise<void> {
    if (this.#running) return this.#running;
    const next = this.#nextPending(now);
    return next ? this.#run(next, reconcile, now) : Promise.resolve();
  }

  #run([id, pending]: [string, Pending], reconcile: Reconcile, now: number): Promise<void> {
    pending.due = now + (retryDelays[++pending.attempts] ?? 300_000);
    this.#running = Promise.resolve()
      .then(
        () =>
          this.#pending.get(id) === pending &&
          reconcile(id, pending.attempts >= retryDelays.length),
      )
      .catch(() => false)
      .then((settled) => {
        if (settled && this.#pending.get(id) === pending) this.#pending.delete(id);
      })
      .finally(() => {
        this.#running = undefined;
        this.#arm();
      });
    return this.#running;
  }
}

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
  #startupWriters = new Set<string>();
  #reconcile?: Reconcile;
  #discover?: () => Iterable<string>;
  #discoveryAt = Infinity;
  #overflow?: { id: string; finalizeAt?: number };
  #overflowReadAfter = 0;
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

  discoverStartupWriters(ids: readonly string[]): void {
    if (this.#stopped || !ids.length) return;
    for (const id of ids) this.#startupWriters.add(id);
    this.#discoveryAt = Date.now();
    this.#arm();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#pending.clear();
    this.#startupWriters.clear();
    this.#discover = undefined;
    this.#reconcile = undefined;
    await this.#running;
  }

  has(id: string): boolean {
    return this.#pending.has(id);
  }

  canProbeOnRead(id: string, now = Date.now()): boolean {
    if (this.#stopped) return false;
    const pending = this.#pending.get(id);
    return pending
      ? !pending.started
      : this.#pending.size < MAX_PENDING_SESSIONS || now >= this.#overflowReadAfter;
  }

  begin(id: string, now = Date.now()): void {
    this.remember(id, now);
    const pending = this.#pending.get(id);
    if (pending) pending.started = true;
    // Overflow reads share a cooldown without displacing tracked sessions or delaying discovery.
    else if (!this.#stopped && now >= this.#overflowReadAfter)
      this.#overflowReadAfter = now + retryDelays[0]!;
  }

  forget(id: string): void {
    this.#startupWriters.delete(id);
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
    const due = Math.min(this.#discoveryAt, this.#nextPending()?.[1].due ?? Infinity);
    const at = this.#running ? Infinity : Math.max(due, this.#nextRecoveryAt);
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
    if (!reconcile || this.#running) return;
    const now = Date.now();
    if (this.#discoveryAt <= now) {
      this.#discoveryAt =
        this.#discover || this.#startupWriters.size ? now + DISCOVERY_INTERVAL_MS : Infinity;
      try {
        if (this.#pending.size === MAX_PENDING_SESSIONS)
          this.#probeOverflow(this.#discoverSessions(), reconcile, now);
        else
          for (const id of this.#discoverSessions()) {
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

  *#discoverSessions(): Iterable<string> {
    yield* this.#discover?.() ?? [];
    yield* this.#startupWriters;
  }

  #probeOverflow(ids: Iterable<string>, reconcile: Reconcile, now: number): void {
    const cursor = this.#overflow;
    let first: string | undefined;
    let next: string | undefined;
    let retry: string | undefined;
    for (const id of ids) {
      if (this.#pending.has(id)) continue;
      if (cursor?.id === id && cursor.finalizeAt !== undefined) {
        retry = id;
        break;
      }
      if (first === undefined || id < first) first = id;
      if ((!cursor || id > cursor.id) && (next === undefined || id < next)) next = id;
    }
    const id = retry ?? next ?? first;
    if (id === undefined) return;
    // Keep one cursor, with no retry slot for overflow. Give a newly seen receipt two
    // discovery intervals for readback before attempting to retire it without a match.
    const finalizeAt = (retry ? cursor?.finalizeAt : undefined) ?? now + 2 * DISCOVERY_INTERVAL_MS;
    const finalize = now >= finalizeAt;
    this.#nextRecoveryAt = now + MIN_RETRY_INTERVAL_MS;
    void this.#probe(
      () => !this.#stopped && reconcile(id, finalize),
      (settled) => {
        if (settled) this.#startupWriters.delete(id);
        this.#overflow = { id, finalizeAt: settled || finalize ? undefined : finalizeAt };
      },
    );
  }

  retry(reconcile: Reconcile, now = Date.now()): Promise<void> {
    if (this.#running) return this.#running;
    const next = this.#nextPending(now);
    return next ? this.#run(next, reconcile, now) : Promise.resolve();
  }

  #run([id, pending]: [string, Pending], reconcile: Reconcile, now: number): Promise<void> {
    pending.due = now + (retryDelays[++pending.attempts] ?? 300_000);
    return this.#probe(
      () =>
        this.#pending.get(id) === pending && reconcile(id, pending.attempts >= retryDelays.length),
      (settled) => {
        if (settled && this.#pending.get(id) === pending) this.forget(id);
      },
    );
  }

  #probe(
    check: () => boolean | Promise<boolean>,
    onResult: (settled: boolean) => void,
  ): Promise<void> {
    this.#running = Promise.resolve()
      .then(check)
      .catch(() => false)
      .then(onResult)
      .finally(() => {
        this.#running = undefined;
        this.#arm();
      });
    return this.#running;
  }
}

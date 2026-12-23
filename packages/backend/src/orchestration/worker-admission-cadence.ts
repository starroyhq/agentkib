const steadyProbeInterval = 60_000;

type ScheduledProbe =
  | { candidate: object; phase: "reserved" }
  | { candidate: object; phase: "reading"; startedAt: number };

type Settlement = { kind: "withdrawn" } | { kind: "confirming" } | { kind: "finished"; at: number };

const settlement = {
  reserved: { withdrawn: "release", confirming: "release", finished: "release" },
  reading: { withdrawn: "from-start", confirming: "release", finished: "from-finish" },
} as const;

/** Pace actual slow probes across Leads, with a reservation until the read starts. */
export class WorkerAdmissionCadence {
  #waiting = new Map<object, number>();
  #active?: ScheduledProbe;
  #next = 0;

  /** Sample the known shared lower bound at delivery without reserving a probe. */
  projectDeadline(localDeadline: number): () => number {
    return () => Math.max(localDeadline, this.#next);
  }

  enter(candidate: object, now: number): (() => number | undefined) | undefined {
    for (const [waiting, seenAt] of this.#waiting)
      if (now - seenAt >= steadyProbeInterval) this.#waiting.delete(waiting);
    this.#waiting.set(candidate, now);
    const first = this.#waiting.keys().next().value;
    // The pending probe can release credit or start a quiet interval before this view is delivered.
    if (this.#active || now < this.#next || first !== candidate)
      return () => (this.#waiting.has(candidate) && !this.#active ? this.#next : undefined);
    this.#waiting.delete(candidate);
    this.#active = { candidate, phase: "reserved" };
  }

  start(candidate: object, now: number): void {
    if (this.#active?.candidate === candidate && this.#active.phase === "reserved")
      this.#active = { candidate, phase: "reading", startedAt: now };
  }

  finish(candidate: object, now: number, recovering: boolean): void {
    this.#settle(candidate, recovering ? { kind: "confirming" } : { kind: "finished", at: now });
  }

  remove(candidate: object): void {
    this.#waiting.delete(candidate);
    this.#settle(candidate, { kind: "withdrawn" });
  }

  #settle(candidate: object, event: Settlement): void {
    const probe = this.#active;
    if (probe?.candidate !== candidate) return;
    this.#active = undefined;
    const action = settlement[probe.phase][event.kind];
    if (action === "from-finish" && event.kind === "finished")
      this.#next = event.at + steadyProbeInterval;
    if (action === "from-start" && probe.phase === "reading")
      this.#next = probe.startedAt + steadyProbeInterval;
  }

  reset() {
    this.#waiting.clear();
    this.#active = undefined;
    this.#next = 0;
  }
}

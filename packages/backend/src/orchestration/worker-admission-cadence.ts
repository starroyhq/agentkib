const steadyProbeInterval = 60_000;

/** Pace actual slow probes across Leads. Measure the quiet interval from completion. */
export class WorkerAdmissionCadence {
  #waiting = new Map<object, number>();
  #active?: object;
  #next = 0;

  enter(candidate: object, now: number): number | undefined {
    for (const [waiting, seenAt] of this.#waiting)
      if (now - seenAt >= steadyProbeInterval) this.#waiting.delete(waiting);
    this.#waiting.set(candidate, now);
    const first = this.#waiting.keys().next().value;
    if (this.#active || now < this.#next || first !== candidate)
      return Math.max(now + 1_000, this.#next);
    this.#waiting.delete(candidate);
    this.#active = candidate;
  }

  finish(candidate: object, now: number, recovering: boolean) {
    if (this.#active !== candidate) return;
    this.#active = undefined;
    this.#next = recovering ? now : now + steadyProbeInterval;
  }

  remove(candidate: object) {
    this.#waiting.delete(candidate);
  }

  reset() {
    this.#waiting.clear();
    this.#active = undefined;
    this.#next = 0;
  }
}

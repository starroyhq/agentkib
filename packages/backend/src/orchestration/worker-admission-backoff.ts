const firstDelay = 1_000;
const maxDelay = 300_000;

type Clock = { monotonic(): number; wall(): number };
type Observation<T> = { value: T; retryAt?: number };
type ProbeState<T> = {
  retryAfter: number;
  delay: number;
  recovering: boolean;
  confirmedUnavailable: boolean;
  failure: T;
};
type Assignment<T> = { state?: ProbeState<T>; pending?: Promise<Observation<T>> };

export class WorkerAdmissionBackoff<T> {
  readonly #leads = new Map<string, Map<string, Assignment<T>>>();

  constructor(
    private readonly clock: Clock = { monotonic: () => performance.now(), wall: () => Date.now() },
  ) {}

  observe(
    leadId: string,
    assignment: string,
    probe: () => Promise<T>,
    failureOf: (sample: T) => T | undefined,
    withdrawn: T,
  ): Promise<Observation<T>> {
    let lead = this.#leads.get(leadId);
    if (!lead) this.#leads.set(leadId, (lead = new Map()));
    let entry = lead.get(assignment);
    if (!entry) lead.set(assignment, (entry = {}));
    if (entry.pending) return entry.pending;
    const previous = entry.state;
    if (previous && this.clock.monotonic() < previous.retryAfter)
      return Promise.resolve(this.#project(previous.failure, previous));
    const record = entry;
    const current = () => this.#leads.get(leadId) === lead && lead.get(assignment) === record;
    record.pending = Promise.resolve()
      .then(() => (current() ? probe() : withdrawn))
      .then((value) => {
        if (!current()) return { value: withdrawn };
        const failure = failureOf(value);
        if (failure === undefined && (!previous?.confirmedUnavailable || previous.recovering)) {
          record.state = undefined;
          return { value };
        }
        const delay =
          failure === undefined
            ? previous!.delay
            : Math.min(maxDelay, previous ? previous.delay * 2 : firstDelay);
        record.state = {
          delay,
          confirmedUnavailable: previous !== undefined,
          recovering: failure === undefined,
          retryAfter: this.clock.monotonic() + (failure === undefined ? firstDelay : delay),
          failure: failure ?? previous!.failure,
        };
        return this.#project(record.state.failure, record.state);
      })
      .finally(() => {
        record.pending = undefined;
        if (current() && !record.state) this.reset(leadId, assignment);
      });
    return record.pending;
  }

  #project(value: T, state: ProbeState<T>) {
    const remaining = state.retryAfter - this.clock.monotonic();
    return {
      value,
      ...(remaining > 0 && { retryAt: Math.ceil(this.clock.wall() + remaining) }),
    };
  }

  observation(leadId: string, assignment: string): object | undefined {
    return this.#leads.get(leadId)?.get(assignment)?.state;
  }

  reset(leadId: string, assignment?: string): void {
    if (assignment === undefined) this.#leads.delete(leadId);
    else {
      const lead = this.#leads.get(leadId);
      if (lead?.delete(assignment) && !lead.size) this.#leads.delete(leadId);
    }
  }

  resetWhere(leadId: string, matches: (assignment: string) => boolean): void {
    for (const assignment of this.#leads.get(leadId)?.keys() ?? [])
      if (matches(assignment)) this.reset(leadId, assignment);
  }

  clear(): void {
    this.#leads.clear();
  }
}

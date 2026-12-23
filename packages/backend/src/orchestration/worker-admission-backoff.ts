import type { WorkerAdmissionCadence } from "./worker-admission-cadence";
import type { WorkerAdmissionDeadline } from "./worker-admission-clock";

const firstDelay = 1_000;
const maxDelay = 300_000;

type Observation<T> = { value: T; retryAfter?: WorkerAdmissionDeadline };
type ProbeState<T> = {
  retryAfter: number;
  delay: number;
  recovering: boolean;
  failure: T;
};
type Assignment<T> = { state?: ProbeState<T>; pending?: Promise<Observation<T>> };

export class WorkerAdmissionBackoff<T> {
  readonly #leads = new Map<string, Map<string, Assignment<T>>>();

  constructor(
    private readonly now = () => performance.now(),
    private readonly cadence?: WorkerAdmissionCadence,
  ) {}

  observe(
    leadId: string,
    assignment: string,
    probe: () => Promise<T>,
    failureOf: (sample: T) => T | undefined,
    withdrawn: T,
    verifiedActive?: (sample: T) => boolean,
  ): Promise<Observation<T>> {
    let lead = this.#leads.get(leadId);
    if (!lead) this.#leads.set(leadId, (lead = new Map()));
    let entry = lead.get(assignment);
    if (!entry) lead.set(assignment, (entry = {}));
    if (entry.pending) return entry.pending;
    const previous = entry.state;
    const cadence = previous?.delay === maxDelay && !previous.recovering ? this.cadence : undefined;
    const now = this.now();
    if (previous && now < previous.retryAfter)
      return Promise.resolve({
        value: previous.failure,
        retryAfter: cadence?.projectDeadline(previous.retryAfter) ?? previous.retryAfter,
      });
    const waitUntil = cadence?.enter(entry, now);
    if (previous && waitUntil !== undefined)
      return Promise.resolve({ value: previous.failure, retryAfter: waitUntil });
    const record = entry;
    const current = () => this.#leads.get(leadId) === lead && lead.get(assignment) === record;
    record.pending = Promise.resolve()
      .then(() => {
        if (!current()) return withdrawn;
        cadence?.start(record, this.now());
        return probe();
      })
      .then((value) => {
        if (!current()) return { value: withdrawn };
        const failure = failureOf(value);
        if (
          failure === undefined &&
          (!previous || previous.recovering || verifiedActive?.(value))
        ) {
          record.state = undefined;
          return { value };
        }
        const delay =
          failure === undefined
            ? previous!.delay
            : Math.min(maxDelay, previous ? previous.delay * 2 : firstDelay);
        record.state = {
          delay,
          recovering: failure === undefined,
          retryAfter: this.now() + (failure === undefined ? firstDelay : delay),
          failure: failure ?? previous!.failure,
        };
        return { value: record.state.failure, retryAfter: record.state.retryAfter };
      })
      .finally(() => {
        cadence?.finish(record, this.now(), record.state?.recovering === true);
        record.pending = undefined;
        if (current() && !record.state) this.reset(leadId, assignment);
      });
    return record.pending;
  }

  observation(leadId: string, assignment: string): ProbeState<T> | undefined {
    return this.#leads.get(leadId)?.get(assignment)?.state;
  }

  reset(leadId: string, assignment?: string): void {
    const lead = this.#leads.get(leadId);
    if (assignment === undefined) {
      for (const entry of lead?.values() ?? []) this.cadence?.remove(entry);
      this.#leads.delete(leadId);
    } else {
      const entry = lead?.get(assignment);
      if (entry) this.cadence?.remove(entry);
      if (lead?.delete(assignment) && !lead.size) this.#leads.delete(leadId);
    }
  }

  resetWhere(leadId: string, matches: (assignment: string) => boolean): void {
    for (const assignment of this.#leads.get(leadId)?.keys() ?? [])
      if (matches(assignment)) this.reset(leadId, assignment);
  }

  clear(): void {
    for (const leadId of this.#leads.keys()) this.reset(leadId);
  }
}

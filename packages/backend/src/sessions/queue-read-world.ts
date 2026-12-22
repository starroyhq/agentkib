import { pathIdentity } from "../paths";

type Domain = "index" | "ledger" | "queue" | "registry";
type Fact = string | number | boolean | null | undefined;
type Projection = { domain: Domain; read: () => Fact; original: Fact };

const roots = new Map<string, Set<QueueReadWorld>>();

/** A read from one opening of the authority. Once invalidated it cannot recover. */
export class QueueReadWitness {
  #valid: boolean;
  #projections: Projection[] = [];

  constructor(
    valid: boolean,
    private readonly forget: () => void,
  ) {
    this.#valid = valid;
  }

  observe(domain: Domain, read: () => Fact): void {
    // A read may learn a new dependency after an await. Its older evidence still has to hold.
    if (!this.#valid) throw new Error("session-unavailable");
    try {
      this.#projections.push({ domain, read, original: read() });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  current(): boolean {
    this.changed();
    return this.#valid;
  }

  changed(domain?: Domain): void {
    if (!this.#valid) return;
    try {
      for (const fact of this.#projections) {
        if (
          (domain === undefined || fact.domain === domain) &&
          !Object.is(fact.original, fact.read())
        ) {
          this.close();
          return;
        }
      }
    } catch {
      // Loss of evidence can invalidate a read, but must never turn a commit into a failure.
      this.close();
    }
  }

  close(): void {
    if (!this.#valid) return;
    this.#valid = false;
    this.#projections = [];
    this.forget();
  }
}

class QueueReadWorld {
  #reads = new Map<string, Set<QueueReadWitness>>();
  #closed = false;

  constructor(private readonly siblings: Set<QueueReadWorld>) {}

  read(sessionId: string): QueueReadWitness {
    const valid = !this.#closed && this.siblings.size === 1;
    const active = this.#reads.get(sessionId) ?? new Set();
    const witness = new QueueReadWitness(valid, () => {
      active.delete(witness);
      if (!active.size) this.#reads.delete(sessionId);
    });
    if (valid) {
      active.add(witness);
      this.#reads.set(sessionId, active);
    }
    return witness;
  }

  changed(domain: Domain, ids?: readonly string[]): void {
    const change = (reads?: Set<QueueReadWitness>) => {
      for (const read of reads ?? []) read.changed(domain);
    };
    if (ids) for (const id of ids) change(this.#reads.get(id));
    else for (const reads of this.#reads.values()) change(reads);
  }

  revoke(): void {
    for (const reads of this.#reads.values()) for (const read of reads) read.close();
  }

  close(): void {
    this.#closed = true;
    this.siblings.delete(this);
    this.revoke();
  }
}

/** Only the runtime owning this physical root may create and consume in-process evidence. */
export function openQueueReadWorld(dataDir: string) {
  const root = pathIdentity(dataDir);
  const readers = roots.get(root) ?? new Set<QueueReadWorld>();
  for (const reader of readers) reader.revoke();
  const world = new QueueReadWorld(readers);
  readers.add(world);
  roots.set(root, readers);
  return {
    read: (sessionId: string) => world.read(sessionId),
    close() {
      world.close();
      if (!readers.size && roots.get(root) === readers) roots.delete(root);
    },
  };
}

/** Call synchronously after the outer commit, before notifications or callbacks. */
export function queueReadFactsChanged(
  dataDir: string,
  domain: Domain,
  ids?: readonly string[],
): void {
  if (!roots.size) return;
  for (const world of roots.get(pathIdentity(dataDir)) ?? []) world.changed(domain, ids);
}

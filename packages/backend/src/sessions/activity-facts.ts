import { validEventClock, type EventClock } from "./event-clock";

/** Provider-verified canonical owner. Generation identifies creation/binding, never a lease. */
export type ActivityIdentity = Readonly<{
  dataDomain: string;
  saltEpoch: string;
  workspaceId: string;
  provider: string;
  sessionId: string;
  generation: string;
}>;

type Mode = "managed" | "external";
export type ActivityWriter = ActivityIdentity & Readonly<{ mode: Mode }>;

/** Only actual transitions qualify. In particular, an accepted request is not an opened turn. */
export type ActivityEvent =
  | { kind: "created" }
  | { kind: "opened" | "first-input" | "completed" | "failed" | "stopped"; turnId: string }
  | { kind: "steer"; turnId: string; inputId: string }
  | { kind: "approval" | "question" | "blocker"; turnId: string; interactionId: string };

export type ActivityFact = Readonly<{
  origin: "first-live" | "history" | "replay" | "update" | "unconfirmed";
  // Verified monotone first-insertion position within this owner, stable across retries.
  // Transport sequence, scan order and observation counters cannot establish this.
  sequence: number;
  event: ActivityEvent;
  clock: EventClock | null;
}>;

type ActivityScan = {
  kind: "created" | "native-turn" | "external-update" | "mtime";
  clock: EventClock | null;
};

export function activityFactKey(event: ActivityEvent): string | undefined {
  if (event.kind === "created") return "created";
  if (!event.turnId.trim()) return;
  switch (event.kind) {
    case "opened":
    case "first-input":
      return JSON.stringify(["opened", event.turnId]);
    case "completed":
    case "failed":
    case "stopped":
      return JSON.stringify(["terminal", event.turnId]);
    case "steer":
      if (event.inputId.trim()) return JSON.stringify([event.kind, event.turnId, event.inputId]);
      return;
    case "approval":
    case "question":
    case "blocker":
      if (event.interactionId.trim())
        return JSON.stringify([event.kind, event.turnId, event.interactionId]);
  }
}

export interface ActivityStore {
  /** Only the authoritative ownership boundary binds or retires. Missing scan rows do neither. */
  bind(owner: ActivityIdentity, mode: Mode, verifiedAliases?: readonly string[]): ActivityWriter;
  retire(writer: ActivityWriter): void;
  commit(writer: ActivityWriter, fact: ActivityFact): boolean;
  scan(writer: ActivityWriter, evidence: ActivityScan): void;
  /** One UTC value per requested row. Reject an entire stale read before it can refill a cache. */
  project(
    rows: readonly ActivityIdentity[],
    visible: ReadonlySet<ActivityWriter>,
    expectedRevision?: number,
  ): (number | undefined)[] | undefined;
  readonly revision: number;
  nextDeadline(): number | undefined;
  flush(): void;
}

type Row = {
  writer: ActivityWriter;
  claims: string[];
  sequence: number;
  recent: Set<string>;
  published?: number;
  pending?: number;
  lastNotice?: number;
};

const fastWindow = 100;
const externalWindow = 2500;
const recentWitnesses = 64;

function address(owner: ActivityIdentity, id = owner.sessionId) {
  return JSON.stringify([owner.dataDomain, owner.saltEpoch, owner.workspaceId, owner.provider, id]);
}

type Options = {
  utcNow?: () => number;
  monotonicNow?: () => number;
  publish?: (owners: readonly ActivityWriter[]) => void;
};

/** Host-local only. A scheduler can wake at nextDeadline(); reads also settle due work. */
export class MemoryActivityStore implements ActivityStore {
  readonly #owners = new Map<string, Row>();
  readonly #claims = new Map<string, Set<Row>>();
  readonly #fast = new Map<Row, number>();
  readonly #external = new Set<Row>();
  #deadline?: number;
  #revision = 0;
  readonly #utc: () => number;
  readonly #now: () => number;
  readonly #publish?: Options["publish"];

  constructor(options: Options = {}) {
    this.#utc = options.utcNow ?? Date.now;
    this.#now = options.monotonicNow ?? (() => performance.now());
    this.#publish = options.publish;
  }

  get revision() {
    this.flush();
    return this.#revision;
  }

  bind(owner: ActivityIdentity, mode: Mode, verifiedAliases: readonly string[] = []) {
    const { dataDomain, saltEpoch, workspaceId, provider, sessionId, generation } = owner;
    const writer = Object.freeze({
      dataDomain,
      saltEpoch,
      workspaceId,
      provider,
      sessionId,
      generation,
      mode,
    });
    if (!Object.values(writer).every((id) => id.trim())) throw new Error("invalid-activity-owner");
    const key = address(owner);
    let row = this.#owners.get(key);
    if (row && (row.writer.generation !== owner.generation || row.writer.mode !== mode)) {
      this.retire(row.writer);
      row = undefined;
    }
    if (row) this.#unclaim(row);
    else row = { writer, claims: [], sequence: 0, recent: new Set() };
    row.writer = writer;
    row.claims = [
      key,
      ...verifiedAliases.filter((id) => id.trim()).map((id) => address(owner, id)),
    ];
    this.#owners.set(key, row);
    for (const claim of row.claims) {
      const owners = this.#claims.get(claim) ?? new Set();
      owners.add(row);
      this.#claims.set(claim, owners);
    }
    this.#revision++;
    return writer;
  }

  #unclaim(row: Row) {
    for (const claim of row.claims) {
      const owners = this.#claims.get(claim);
      owners?.delete(row);
      if (!owners?.size) this.#claims.delete(claim);
    }
  }

  #current(writer: ActivityWriter) {
    const row = this.#owners.get(address(writer));
    return row?.writer === writer ? row : undefined;
  }

  retire(writer: ActivityWriter) {
    const row = this.#current(writer);
    if (!row) return;
    this.#unclaim(row);
    this.#owners.delete(address(writer));
    this.#fast.delete(row);
    this.#external.delete(row);
    if (!this.#external.size) this.#deadline = undefined;
    this.#revision++;
  }

  commit(writer: ActivityWriter, fact: ActivityFact) {
    if (writer.mode !== "managed" || fact.origin !== "first-live") return false;
    const key = activityFactKey(fact.event);
    if (!key || !fact.clock || !validEventClock(fact.clock, this.#utc())) return false;
    const now = this.#now();
    this.#settle(now);
    const row = this.#current(writer);
    if (
      !row ||
      !Number.isSafeInteger(fact.sequence) ||
      fact.sequence <= row.sequence ||
      row.recent.has(key)
    )
      return false;
    row.sequence = fact.sequence;
    // A single transition can have multiple witnesses (opening and first input).
    // Older retries remain excluded by the source position after eviction.
    if (row.recent.size >= recentWitnesses) row.recent.delete(row.recent.values().next().value!);
    row.recent.add(key);
    this.#advance(row, fact.clock.atMs, now);
    return true;
  }

  scan(writer: ActivityWriter, { kind, clock }: ActivityScan) {
    if (!clock || clock.source !== "native" || !validEventClock(clock, this.#utc())) return;
    if (
      writer.mode === "managed"
        ? kind !== "created" && kind !== "native-turn"
        : kind !== "external-update"
    )
      return;
    const now = this.#now();
    this.#settle(now);
    const row = this.#current(writer);
    if (!row) return;
    if (writer.mode === "managed" || row.published === undefined) {
      this.#advance(row, clock.atMs, now);
    } else if (clock.atMs > (row.pending ?? row.published)) {
      row.pending = clock.atMs;
      this.#external.add(row);
      this.#deadline ??= now + externalWindow;
    }
  }

  #advance(row: Row, atMs: number, now: number) {
    if (row.published !== undefined && row.published >= atMs) return;
    row.published = atMs;
    this.#revision++;
    if (row.lastNotice !== undefined && now < row.lastNotice + fastWindow) {
      this.#fast.set(row, row.lastNotice + fastWindow);
      return;
    }
    row.lastNotice = now;
    this.#publish?.([row.writer]);
  }

  nextDeadline() {
    let next = this.#deadline;
    for (const due of this.#fast.values()) if (next === undefined || due < next) next = due;
    return next;
  }

  flush() {
    this.#settle(this.#now());
  }

  #settle(now: number) {
    const batch: ActivityWriter[] = [];
    for (const [row, due] of this.#fast) {
      if (due > now) continue;
      this.#fast.delete(row);
      row.lastNotice = now;
      batch.push(row.writer);
    }
    if (this.#deadline !== undefined && now >= this.#deadline) {
      for (const row of this.#external) {
        row.published = row.pending;
        row.pending = undefined;
        batch.push(row.writer);
      }
      this.#external.clear();
      this.#deadline = undefined;
      this.#revision++;
    }
    if (batch.length) this.#publish?.(batch);
  }

  project(
    rows: readonly ActivityIdentity[],
    visible: ReadonlySet<ActivityWriter>,
    expectedRevision?: number,
  ) {
    this.flush();
    if (expectedRevision !== undefined && this.#revision !== expectedRevision) return;
    return rows.map((requested) => {
      // Resolve conflicts before filtering hidden owners. A restricted view cannot prove uniqueness.
      const claims = this.#claims.get(address(requested));
      if (claims?.size !== 1) return;
      const row = claims.values().next().value!;
      if (row.writer.generation === requested.generation && visible.has(row.writer))
        return row.published;
    });
  }
}

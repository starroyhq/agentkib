import {
  REMOTE_ERROR_CODES,
  parseRemoteErrorCode,
  type RemoteErrorCode,
} from "@agentkib/runtime-protocol";
import { recordSessionSnapshotRead } from "./local-runtime-activity";
import type { SessionSnapshotReadTrace } from "./local-runtime-trace";
import type { SessionStreamSnapshot } from "./session-stream-reconciliation";

const SLOW_READ_MS = 2_000;
const READ_TIMEOUT_MS = 10_000;
const MAX_READS_PER_SESSION = 2;
const MAX_OUTSTANDING_READS = 128;

type Key = string | symbol;
type Source = { key: Key; historyRevision: number; pollFailures?: number };
type Snapshot = SessionStreamSnapshot;
type Read = (id: string, signal: AbortSignal) => Promise<Snapshot>;
type ReadSlot = { deadline: number };
type Pending = {
  source: Source | undefined;
  revision: number | undefined;
  promise: Promise<Snapshot>;
  complete(snapshot: Snapshot): void;
  cancel(): void;
};

export class SessionSnapshotCapacityError extends Error {
  constructor(readonly scope: "session" | "global") {
    super(REMOTE_ERROR_CODES.queueFull);
  }
}

function readReason(error: unknown): RemoteErrorCode {
  const reason = error instanceof Error ? error.message : error;
  return parseRemoteErrorCode(reason) ?? REMOTE_ERROR_CODES.requestFailed;
}

export class SessionSnapshotReads {
  #pending = new Map<Key, Pending>();
  #active = new Set<Pending>();
  #outstanding = new Map<string, Set<ReadSlot>>();
  #outstandingCount = 0;

  constructor(
    private readonly load: Read,
    private readonly catalogActivityRevision?: () => number,
  ) {}

  currentCatalog(snapshot: Snapshot): boolean {
    return snapshot.catalogActivityRevision === this.catalogActivityRevision?.();
  }

  requireCurrentCatalog(snapshot: Snapshot): void {
    if (!this.currentCatalog(snapshot)) throw new Error(REMOTE_ERROR_CODES.catalogStaleDetail);
  }

  /** Use an existing baseline only while it covers the latest committed activity. */
  opening(id: string, source: (Source & { snapshot: Snapshot }) | undefined, key: Key) {
    if (!id && source && this.currentCatalog(source.snapshot))
      return Promise.resolve(source.snapshot);
    return this.read(id, source, key);
  }

  read(id: string, source?: Source, key = source?.key ?? id): Promise<Snapshot> {
    const revision = source?.historyRevision;
    const catalogActivityRevision = !id ? this.catalogActivityRevision?.() : undefined;
    const prior = this.#pending.get(key);
    if (prior && prior.source === source && prior.revision === revision) return prior.promise;

    // Slots belong to the actual read, even after its subscriber times out.
    // Every authorization view of one session shares the same two slots.
    const started = performance.now();
    const failures = source?.pollFailures ?? 0;
    const trace = (phase: SessionSnapshotReadTrace["phase"], reason?: RemoteErrorCode) => {
      if (!id) return;
      recordSessionSnapshotRead(id, {
        kind: "session-snapshot-read",
        phase,
        consecutiveFailures: failures + (phase === "failed" ? 1 : 0),
        durationMs: performance.now() - started,
        ...(reason && { reason }),
      });
    };
    const slots = this.#outstanding.get(id) ?? new Set<ReadSlot>();
    if (slots.size >= MAX_READS_PER_SESSION) {
      if ([...slots].some(({ deadline }) => deadline > started))
        return Promise.reject(new SessionSnapshotCapacityError("session"));
      trace("failed", REMOTE_ERROR_CODES.queueFull);
      return Promise.reject(new Error(REMOTE_ERROR_CODES.queueFull));
    }
    if (id && this.#outstandingCount >= MAX_OUTSTANDING_READS)
      return Promise.reject(new SessionSnapshotCapacityError("global"));
    const slot = { deadline: started + READ_TIMEOUT_MS };

    const controller = new AbortController();
    let resolve!: (snapshot: Snapshot) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<Snapshot>((accept, refuse) => {
      resolve = accept;
      reject = refuse;
    });
    let running = true;
    const cancel = () => finish(undefined, new Error("session-stream-unavailable"), true);
    const expire = () => finish(undefined, new Error(REMOTE_ERROR_CODES.deadlineExceeded));
    const complete = (value: Snapshot) => {
      if (id && performance.now() >= slot.deadline) expire();
      else
        finish(
          catalogActivityRevision !== undefined ? { ...value, catalogActivityRevision } : value,
        );
    };
    const pending: Pending = { source, revision, promise, complete, cancel };
    const timeout = id && setTimeout(expire, READ_TIMEOUT_MS);
    const slow = id && setTimeout(() => trace("slow"), SLOW_READ_MS);
    if (timeout) timeout.unref?.();
    if (slow) slow.unref?.();
    const finish = (snapshot?: Snapshot, error?: unknown, closed = false) => {
      if (!this.#active.delete(pending)) return;
      if (timeout) clearTimeout(timeout);
      if (slow) clearTimeout(slow);
      if (this.#pending.get(key) === pending) this.#pending.delete(key);
      if (snapshot) {
        if (failures) trace("recovered");
        resolve(snapshot);
      } else {
        if (!closed) trace("failed", readReason(error));
        reject(error);
      }
      if (running) controller.abort(error);
    };
    this.#pending.set(key, pending);
    this.#active.add(pending);
    if (id) {
      slots.add(slot);
      this.#outstanding.set(id, slots);
      this.#outstandingCount++;
    }
    let task;
    try {
      task = this.load(id, controller.signal);
    } catch (error) {
      task = Promise.reject(error);
    }
    const settled = () => {
      running = false;
      if (!id) return;
      slots.delete(slot);
      if (!slots.size) this.#outstanding.delete(id);
      this.#outstandingCount--;
    };
    void task.then(
      (value) => {
        settled();
        complete(value);
      },
      (error) => {
        settled();
        finish(undefined, error);
      },
    );
    return promise;
  }

  complete(key: Key, snapshot: Snapshot) {
    this.#pending.get(key)?.complete(snapshot);
  }

  close() {
    for (const pending of this.#active) pending.cancel();
  }
}

export function unavailableSessionSnapshot(snapshot: Snapshot): Snapshot | undefined {
  const { live } = snapshot;
  if (live.reason === REMOTE_ERROR_CODES.sessionUnavailable && live.status === "outcome-unknown")
    return;
  return {
    ...snapshot,
    live: {
      ...live,
      status: "outcome-unknown",
      reason: REMOTE_ERROR_CODES.sessionUnavailable,
      turnId: null,
      ...(live.externalTurn !== undefined && { externalTurn: null }),
      activity: null,
      sendEnabled: false,
      stopEnabled: false,
      approvals: [],
      questions: [],
      streamText: "",
    },
  };
}

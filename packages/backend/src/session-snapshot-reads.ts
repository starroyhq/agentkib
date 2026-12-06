import {
  REMOTE_ERROR_CODES,
  parseRemoteErrorCode,
  type RemoteErrorCode,
} from "@agentkib/runtime-protocol";
import { recordSessionSnapshotRead } from "./local-runtime-activity";
import type { SessionStreamSnapshot } from "./session-stream-reconciliation";

const SLOW_READ_MS = 2_000;
const READ_TIMEOUT_MS = 10_000;
const MAX_DETACHED_PER_SESSION = 2;
const MAX_DETACHED_READS = 128;

type Key = string | symbol;
type Source = { key: Key; historyRevision: number; pollFailures?: number };
type Snapshot = SessionStreamSnapshot;
type Read = (id: string, signal: AbortSignal) => Promise<Snapshot>;
type Pending = {
  source: Source | undefined;
  revision: number | undefined;
  promise: Promise<Snapshot>;
  complete(snapshot: Snapshot): void;
  cancel(): void;
};

export type SessionSnapshotReadTrace = {
  kind: "session-snapshot-read";
  session: string;
  phase: "slow" | "failed" | "recovered";
  durationMs: number;
  consecutiveFailures: number;
  reason?: RemoteErrorCode;
};

function readReason(error: unknown): RemoteErrorCode {
  const reason = error instanceof Error ? error.message : error;
  return parseRemoteErrorCode(reason) ?? REMOTE_ERROR_CODES.requestFailed;
}

export class SessionSnapshotReads {
  #pending = new Map<Key, Pending>();
  #active = new Set<Pending>();
  #detached = new Map<string, number>();
  #detachedCount = 0;

  constructor(private readonly load: Read) {}

  read(id: string, source?: Source, key = source?.key ?? id): Promise<Snapshot> {
    const revision = source?.historyRevision;
    const prior = this.#pending.get(key);
    if (prior && prior.source === source && prior.revision === revision) return prior.promise;

    // A read that does not honor cancellation may still settle. Give retry one
    // extra slot without creating unbounded detached work across scope changes.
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
    if (
      id &&
      ((this.#detached.get(id) ?? 0) >= MAX_DETACHED_PER_SESSION ||
        this.#detachedCount >= MAX_DETACHED_READS)
    ) {
      trace("failed", REMOTE_ERROR_CODES.queueFull);
      return Promise.reject(new Error(REMOTE_ERROR_CODES.queueFull));
    }

    const controller = new AbortController();
    let resolve!: (snapshot: Snapshot) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<Snapshot>((accept, refuse) => {
      resolve = accept;
      reject = refuse;
    });
    let running = true;
    let detached = false;
    const cancel = () => finish(undefined, new Error("session-stream-unavailable"), true);
    const expire = () => finish(undefined, new Error(REMOTE_ERROR_CODES.deadlineExceeded));
    const complete = (value: Snapshot) => {
      if (id && performance.now() - started >= READ_TIMEOUT_MS) expire();
      else finish(value);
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
      if (id && running) {
        detached = true;
        this.#detached.set(id, (this.#detached.get(id) ?? 0) + 1);
        this.#detachedCount++;
      }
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
    let task;
    try {
      task = this.load(id, controller.signal);
    } catch (error) {
      task = Promise.reject(error);
    }
    const settled = () => {
      running = false;
      if (!detached) return;
      const remaining = (this.#detached.get(id) ?? 1) - 1;
      if (remaining) this.#detached.set(id, remaining);
      else this.#detached.delete(id);
      this.#detachedCount--;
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

import { REMOTE_CONTROL_OUTCOMES } from "@agentkib/runtime-protocol";
import type { LocalRuntimeTraceLockHolder } from "@agentkib/backend/local-runtime-trace";

export const USER_ADMISSION_WAIT_MS = 5_000;

type Release = () => void;
type AdmissionRequest = {
  holder: LocalRuntimeTraceLockHolder;
  requestId?: string;
  deadline: number;
  signal?: AbortSignal;
  priority?: "front";
  ready?: () => boolean;
};
type Waiting = AdmissionRequest & { finish(release?: Release): void };

/** Global admission belongs to the desktop host, including its local and paired services. */
export class AdmissionArbiter {
  #holder?: LocalRuntimeTraceLockHolder;
  #queue: Waiting[] = [];

  constructor(private readonly onIdle: () => void) {}

  get holder() {
    return this.#holder;
  }

  get hasWaitingUsers() {
    return this.#queue.length !== 0;
  }

  wouldWait(ready: () => boolean) {
    return !!this.#holder || this.#queue.length > 0 || !ready();
  }

  tryAcquireAutomatic(holder: LocalRuntimeTraceLockHolder): Release | undefined {
    if (this.#holder || this.#queue.length) return;
    return this.#take(holder);
  }

  acquireUser(input: AdmissionRequest): Promise<Release | undefined> {
    if (input.signal?.aborted || Date.now() >= input.deadline) return Promise.resolve(undefined);
    if (input.requestId && this.#queue.some((entry) => entry.requestId === input.requestId))
      return Promise.resolve(undefined);
    if (!this.#holder && !this.#queue.length && input.ready?.() !== false)
      return Promise.resolve(this.#take(input.holder));

    return new Promise((resolve) => {
      const finish = (release?: Release) => {
        const index = this.#queue.indexOf(entry);
        if (index === -1) return;
        this.#queue.splice(index, 1);
        clearTimeout(timeout);
        input.signal?.removeEventListener("abort", cancel);
        resolve(release);
      };
      const cancel = () => {
        finish();
        this.advance();
      };
      const entry = { ...input, finish };
      const timeout = setTimeout(cancel, input.deadline - Date.now());
      input.signal?.addEventListener("abort", cancel, { once: true });
      const normal = input.priority === "front" ? this.#queue.findIndex((q) => !q.priority) : -1;
      this.#queue.splice(normal < 0 ? this.#queue.length : normal, 0, entry);
      if (!this.#holder) this.advance();
    });
  }

  /** A session reservation can outlive its global permit during a phased send. */
  advance() {
    if (this.#holder) return;
    for (const waiting of [...this.#queue]) {
      if (waiting.signal?.aborted || Date.now() >= waiting.deadline) {
        waiting.finish();
      } else if (waiting.ready?.() !== false) {
        waiting.finish(this.#take(waiting.holder));
        return;
      }
    }
    if (!this.#queue.length) this.onIdle();
  }

  #take(holder: LocalRuntimeTraceLockHolder): Release {
    holder.startedAt = Date.now();
    this.#holder = holder;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.#holder = undefined;
      this.advance();
    };
  }
}

type RequestIdentity = { requestId: string; deviceId: string };
export type AdmissionIdentity = {
  operation: string;
  sessionId?: string;
  workspaceId?: string;
  identity?: RequestIdentity;
};
function key({ deviceId, requestId }: RequestIdentity) {
  return JSON.stringify([deviceId, requestId]);
}

const MAX_REFUSALS = 10_000;
type Refusal = {
  found: true;
  requestId: string;
  status: typeof REMOTE_CONTROL_OUTCOMES.notDispatched;
  operation: string;
  sessionId?: string;
  workspaceId?: string;
};

export class UndispatchedAdmissions {
  #receipts = new Map<string, Refusal>();

  get(identity: RequestIdentity) {
    return this.#receipts.get(key(identity));
  }

  remember({ identity, operation, sessionId, workspaceId }: AdmissionIdentity) {
    if (!identity) return;
    this.#receipts.set(key(identity), {
      found: true,
      requestId: identity.requestId,
      status: REMOTE_CONTROL_OUTCOMES.notDispatched,
      operation,
      ...(sessionId && { sessionId }),
      ...(workspaceId && { workspaceId }),
    });
    if (this.#receipts.size > MAX_REFUSALS) {
      const oldest = this.#receipts.keys().next();
      if (!oldest.done) this.#receipts.delete(oldest.value);
    }
  }
}

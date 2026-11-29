import { REMOTE_CONTROL_OUTCOMES } from "@agentkib/runtime-protocol";

export type ControlOutcomeFence = {
  requestId: string;
  sessionId: string;
  operation: string;
  deviceId: string;
  workspaceId?: string;
  createdAt: number;
};

export type OutcomeReceipt = {
  found: boolean;
  requestId: string;
  sessionId?: string;
  operation?: string;
  workspaceId?: string;
  status?: string;
  executionMode?: string;
  completionObserved?: unknown;
  ack?: unknown;
};

const MAX_LATE_RECONCILE_RECEIPTS = 8;
const RECEIPT_READ_INTERVAL_MS = 5_000;
const RECEIPT_READ_WINDOW_MS = 120_000;
const MAX_RECEIPT_READS_PER_INTERVAL = 8;
const MAX_OBSERVED_RECEIPTS = 1_024;

/** A retired or transport-lost command can only be verified through its original receipt. */
export class ControlReceiptObservation {
  readonly #pending = new Map<string, { read: () => Promise<boolean>; expiresAt: number }>();
  #timer?: ReturnType<typeof setTimeout>;
  #checking = false;

  observe(requestId: string, read: () => Promise<boolean>): void {
    if (this.#pending.has(requestId)) return;
    if (this.#pending.size >= MAX_OBSERVED_RECEIPTS)
      this.#pending.delete(this.#pending.keys().next().value!);
    this.#pending.set(requestId, { read, expiresAt: Date.now() + RECEIPT_READ_WINDOW_MS });
    this.#schedule();
  }

  forget(requestId: string): void {
    this.#pending.delete(requestId);
    if (!this.#pending.size) this.#cancelTimer();
  }

  close(): void {
    this.#pending.clear();
    this.#cancelTimer();
  }

  #schedule(): void {
    if (!this.#pending.size || this.#timer || this.#checking) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.#check();
    }, RECEIPT_READ_INTERVAL_MS);
    this.#timer.unref?.();
  }

  #cancelTimer(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  async #check(): Promise<void> {
    this.#checking = true;
    const batch = [...this.#pending].slice(0, MAX_RECEIPT_READS_PER_INTERVAL);
    try {
      await Promise.all(
        batch.map(async ([requestId, pending]) => {
          const done = Date.now() >= pending.expiresAt || (await pending.read().catch(() => false));
          if (this.#pending.get(requestId) !== pending) return;
          this.#pending.delete(requestId);
          // A pending receipt goes behind the other requests, even after a failed lookup.
          if (!done) this.#pending.set(requestId, pending);
        }),
      );
    } finally {
      this.#checking = false;
      this.#schedule();
    }
  }
}

/** The ledger has already scoped this receipt read to the caller's device. */
export function receiptSettlesOutcomeFence(
  receipt: OutcomeReceipt,
  fence: ControlOutcomeFence | undefined,
  requestId: string,
  deviceId: string,
  acceptRetired = false,
): fence is ControlOutcomeFence {
  if (
    receipt.found !== true ||
    receipt.requestId !== requestId ||
    !fence ||
    fence.requestId !== requestId ||
    fence.deviceId !== deviceId ||
    receipt.sessionId !== fence.sessionId ||
    receipt.operation !== fence.operation ||
    (receipt.workspaceId !== undefined &&
      fence.workspaceId !== undefined &&
      receipt.workspaceId !== fence.workspaceId)
  )
    return false;

  if (receipt.status === "accepted" || receipt.status === REMOTE_CONTROL_OUTCOMES.notDispatched)
    return true;
  if (!acceptRetired || receipt.status !== REMOTE_CONTROL_OUTCOMES.unknown) return false;

  // Retiring an orphaned command releases its transport fence. Its result stays unknown.
  const value = receipt.ack;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const ack = value as Record<string, unknown>;
  return (
    receipt.executionMode === "claude-managed" &&
    typeof receipt.workspaceId === "string" &&
    receipt.workspaceId.length > 0 &&
    receipt.completionObserved === false &&
    ack.recovery === "orphaned-claude-command" &&
    ack.controlOutcome === REMOTE_CONTROL_OUTCOMES.unknown &&
    ack.accepted === false &&
    ack.completed === false &&
    ack.requestId === requestId &&
    ack.sessionId === fence.sessionId
  );
}

type LateReconcile = {
  sessionId: string;
  requestId: string;
  workspaceId: string;
  fences: ReadonlySet<ControlOutcomeFence> | undefined;
  timedOut: (error: unknown) => boolean;
  current: (fence: ControlOutcomeFence) => boolean;
  receipt: (scope: { requestId: string; deviceId: string }) => Promise<unknown>;
  settle: (fence: ControlOutcomeFence) => void;
};

/** The backend can finish after HTTP has timed out and the original browser has gone away. */
export function observeLateClaudeReconcile(
  response: Promise<unknown>,
  pending: Promise<unknown>,
  options?: LateReconcile,
): Promise<unknown> {
  if (!options?.fences?.size) return response;
  const fences: ControlOutcomeFence[] = [];
  for (const fence of options.fences) {
    if (fence.operation !== "send" && fence.operation !== "stop") continue;
    fences.push(fence);
    if (fences.length === MAX_LATE_RECONCILE_RECEIPTS) break;
  }
  return response.catch((error: unknown) => {
    if (options.timedOut(error)) {
      void pending
        .then(async (result) => {
          if (!result || typeof result !== "object") return;
          const ack = result as Record<string, unknown>;
          if (
            ack.requestId !== options.requestId ||
            ack.sessionId !== options.sessionId ||
            ack.accepted !== true ||
            ack.completed !== true ||
            ack.controlOutcome !== "accepted" ||
            ack.reconciled !== true
          )
            return;

          // Observe a bounded batch once. A later receipt read can still settle a missed fence.
          await Promise.allSettled(
            fences.map(async (fence) => {
              if (!options.current(fence)) return;
              const { requestId, deviceId } = fence;
              const value = await options.receipt({ requestId, deviceId });
              if (!value || typeof value !== "object") return;
              const receipt = value as OutcomeReceipt;
              if (
                receipt.status === REMOTE_CONTROL_OUTCOMES.unknown &&
                receipt.workspaceId === options.workspaceId &&
                receiptSettlesOutcomeFence(receipt, fence, requestId, deviceId, true) &&
                options.current(fence)
              )
                options.settle(fence);
            }),
          );
        })
        .catch(() => undefined);
    }
    throw error;
  });
}

/** Track unresolved requests without restricting new commands. The Provider owns native authority. */
export class ControlOutcomeFences {
  readonly sessions = new Set<string>();
  readonly #requests = new Map<string, ControlOutcomeFence>();
  readonly #bySession = new Map<string, Set<ControlOutcomeFence>>();

  record(entry: Omit<ControlOutcomeFence, "createdAt">): ControlOutcomeFence | undefined {
    if (this.#requests.has(entry.requestId)) return;
    const fence = { ...entry, createdAt: Date.now() };
    const entries = this.#bySession.get(entry.sessionId) ?? new Set<ControlOutcomeFence>();
    entries.add(fence);
    this.#bySession.set(entry.sessionId, entries);
    this.#requests.set(entry.requestId, fence);
    this.sessions.add(entry.sessionId);
    return fence;
  }

  get(requestId: string): ControlOutcomeFence | undefined {
    return this.#requests.get(requestId);
  }

  forSession(sessionId: string): ReadonlySet<ControlOutcomeFence> | undefined {
    return this.#bySession.get(sessionId);
  }

  settle(sessionId: string, requestId: string): boolean {
    const fence = this.#requests.get(requestId);
    if (fence?.sessionId !== sessionId) return false;
    this.#requests.delete(requestId);
    const entries = this.#bySession.get(sessionId);
    entries?.delete(fence);
    if (!entries?.size) {
      this.#bySession.delete(sessionId);
      this.sessions.delete(sessionId);
    }
    return true;
  }
}

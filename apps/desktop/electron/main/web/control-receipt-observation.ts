import type { WebAccessService } from "./service";
import { REMOTE_CONTROL_OUTCOMES } from "@agentkib/runtime-protocol";
import { confirmsSessionDeletion } from "./deleted-session-uploads";

export type ObservedControlReceipt = {
  requestId: string;
  sessionId: string;
  operation: string;
  deviceId: string;
  workspaceId?: string;
  createdAt: number;
  deletedUploads?: { runtimeBootId: string; remove: () => Promise<void> };
};

export type OutcomeReceipt = {
  found: boolean;
  requestId: string;
  sessionId?: string;
  operation?: string;
  workspaceId?: string;
  status?: string;
  executionMode?: string;
  runtimeBootId?: unknown;
  completionObserved?: unknown;
  ack?: unknown;
};

const FIRST_READ_MS = 5_000;
// Observations at 5 s, 15 s, and 60 s, then every five minutes.
const RETRY_DELAYS_MS = [10_000, 45_000, 300_000] as const;
const MAX_OBSERVATION_MS = 30 * 60_000;
const MAX_READS_PER_BATCH = 8;
const MAX_OBSERVED_RECEIPTS = 1_024;

type Observation = {
  target: ObservedControlReceipt;
  owner?: object;
  read: (target: ObservedControlReceipt) => Promise<boolean | "busy">;
  attempt: number;
  due: number;
};

/** Holds identities and deletion cleanup for bounded receipt reads, never admission state. */
export class ControlReceiptObservation {
  readonly #pending = new Map<string, Observation>();
  #timer?: ReturnType<typeof setTimeout>;
  #timerAt = Infinity;
  #running = false;
  #batchAt = 0;

  get size(): number {
    return this.#pending.size;
  }

  get(requestId: string): ObservedControlReceipt | undefined {
    return this.#pending.get(requestId)?.target;
  }

  observe(
    entry: Omit<ObservedControlReceipt, "createdAt">,
    read: Observation["read"],
    owner?: object,
  ): void {
    if (this.#pending.has(entry.requestId)) return;
    if (this.#pending.size >= MAX_OBSERVED_RECEIPTS)
      this.#pending.delete(this.#pending.keys().next().value!);
    const createdAt = Date.now();
    this.#pending.set(entry.requestId, {
      target: { ...entry, createdAt },
      owner,
      read,
      attempt: 0,
      due: createdAt + FIRST_READ_MS,
    });
    this.#schedule();
  }

  finish(sessionId: string, requestId: string): boolean {
    if (this.get(requestId)?.sessionId !== sessionId) return false;
    this.#pending.delete(requestId);
    this.#schedule();
    return true;
  }

  wakeSession(sessionId: string): void {
    for (const entry of this.#pending.values())
      if (entry.target.sessionId === sessionId) entry.due = Date.now();
    this.#schedule();
  }

  close(owner: object): void {
    for (const [id, entry] of this.#pending) if (entry.owner === owner) this.#pending.delete(id);
    this.#schedule();
  }

  #schedule(): void {
    if (this.#running) return;
    const due = Math.min(...[...this.#pending.values()].map((entry) => entry.due));
    const at = Math.max(due, this.#batchAt);
    if (at === this.#timerAt) return;
    clearTimeout(this.#timer);
    this.#timerAt = at;
    if (at === Infinity) return;
    this.#timer = setTimeout(() => void this.#check(), Math.max(0, at - Date.now()));
    this.#timer.unref?.();
  }

  async #check(): Promise<void> {
    this.#timerAt = Infinity;
    this.#running = true;
    try {
      const now = Date.now();
      const batch = [...this.#pending.values()]
        .filter((entry) => entry.due <= now)
        .slice(0, MAX_READS_PER_BATCH);
      await Promise.all(
        batch.map(async (entry) => {
          const { requestId, createdAt } = entry.target;
          const done =
            now - createdAt >= MAX_OBSERVATION_MS ||
            (await entry.read(entry.target).catch(() => false));
          if (this.#pending.get(requestId) !== entry) return;
          if (done === true) this.#pending.delete(requestId);
          else {
            const delay =
              done === "busy"
                ? FIRST_READ_MS
                : (RETRY_DELAYS_MS[entry.attempt++] ?? RETRY_DELAYS_MS[2]);
            entry.due = Math.min(Date.now() + delay, createdAt + MAX_OBSERVATION_MS);
          }
        }),
      );
    } finally {
      this.#running = false;
      this.#batchAt = Date.now() + 1_000;
      this.#schedule();
    }
  }
}

/** The ledger has already scoped this receipt read to the caller's device. */
export function isFinishedReceipt(
  receipt: OutcomeReceipt,
  observation: ObservedControlReceipt | undefined,
  requestId: string,
  deviceId: string,
): observation is ObservedControlReceipt {
  if (
    receipt.found !== true ||
    receipt.requestId !== requestId ||
    !observation ||
    observation.requestId !== requestId ||
    observation.deviceId !== deviceId ||
    receipt.sessionId !== observation.sessionId ||
    receipt.operation !== observation.operation ||
    (receipt.workspaceId !== undefined &&
      observation.workspaceId !== undefined &&
      receipt.workspaceId !== observation.workspaceId)
  )
    return false;

  if (receipt.status === "accepted")
    return !observation.deletedUploads || confirmsSessionDeletion(receipt, observation);
  if (receipt.status === REMOTE_CONTROL_OUTCOMES.notDispatched) return true;
  if (receipt.status !== REMOTE_CONTROL_OUTCOMES.unknown) return false;

  // A precise retirement marker is terminal; it does not certify a successful input.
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
    ack.sessionId === observation.sessionId
  );
}

export async function controlReceipt(
  svc: WebAccessService,
  requestId: string,
  deviceId: string,
  control: { priorUncertain: boolean },
): Promise<Record<string, unknown> | undefined> {
  if (svc.requests.has(requestId)) control.priorUncertain = true;
  if (!svc.options.receiptRequest) return;
  const alreadyUncertain = control.priorUncertain;
  control.priorUncertain = true;
  const prior = (await svc.options.receiptRequest({ requestId, deviceId })) as Record<
    string,
    unknown
  >;
  if (prior?.found === false && prior.requestId === requestId)
    control.priorUncertain = alreadyUncertain;
  return prior;
}

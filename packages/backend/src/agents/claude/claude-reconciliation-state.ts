import type { SessionReconciliation } from "@agentkib/runtime-protocol";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { ClaudeRecord } from "./claude-managed-record";
import { claudeOwnedWriterUnconfirmed } from "./claude-writer-cleanup";

type Live = Record<string, unknown>;
export type ClaudeConversationAliaser = (
  sessionId: string,
  previousId: string,
  itemId: string,
  live: Live,
) => void;

export type ClaudeConversationPublisher = (
  sessionId: string,
  type: "state" | "text-delta" | "item-upsert" | "snapshot" | "invalidate",
  payload: Live,
  live?: Live,
  observationOnly?: true,
) => void;

export function publishClaudeLive(
  publish: ClaudeConversationPublisher | undefined,
  sessionId: string,
  current: () => Live,
): void {
  if (!publish) return;
  try {
    const live = current();
    publish(sessionId, "state", live, live);
  } catch {
    // A failed observation cannot change an already dispatched control.
  }
}

function publishClaudeReconciliation(
  publish: ClaudeConversationPublisher | undefined,
  sessionId: string,
  live: Live,
  recovered = false,
): void {
  if (recovered && live.status === "idle" && live.executionLocation === null)
    publishClaudeLive(publish, sessionId, () => live);
  else publish?.(sessionId, "state", { reconciliation: live.reconciliation }, live, true);
  publish?.(sessionId, "invalidate", { domains: ["capabilities"] });
}

export type ClaudeReconcileFailure = {
  revision: number;
  turnId: string | null;
  status: string;
  reason: "outcome-unknown" | "writer-unconfirmed" | "state-unknown";
};

export function validClaudeReconcileFailure(value: unknown): value is ClaudeReconcileFailure {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<ClaudeReconcileFailure>;
  return (
    Number.isSafeInteger(row.revision) &&
    (row.turnId === null || typeof row.turnId === "string") &&
    typeof row.status === "string" &&
    (row.reason === "outcome-unknown" ||
      row.reason === "writer-unconfirmed" ||
      row.reason === "state-unknown")
  );
}

function turnId(live: Live): string | null {
  return typeof live.turnId === "string" ? live.turnId : null;
}

function claudeReconcileFailure(
  record: ClaudeRecord,
  live: Live,
  reason: string,
): ClaudeReconcileFailure {
  return {
    revision: Number(record.snapshot.revision ?? 0),
    turnId: turnId(live),
    status: String(live.status),
    reason:
      reason === REMOTE_ERROR_CODES.claudeOwnerCheckUnavailable
        ? "state-unknown"
        : claudeOwnedWriterUnconfirmed(record)
          ? "writer-unconfirmed"
          : "outcome-unknown",
  };
}

export function restrictClaudeLiveControls(live: Live): Live {
  const copy: Live = { ...live, sendEnabled: false, stopEnabled: false };
  for (const key of ["approvals", "questions"] as const)
    if (Array.isArray(live[key]))
      copy[key] = live[key].map((item) => ({ ...item, supported: false }));
  return copy;
}

export class ClaudeReconciliationState {
  readonly #pending = new Map<string, { key: string; result: Promise<unknown>; live?: Live }>();

  async run(id: string, key: string, operation: () => Promise<unknown>): Promise<unknown> {
    // Reserve before the session queue. A second request must never turn into a delayed retry.
    const previous = this.#pending.get(id);
    if (previous) {
      if (previous.key === key) return previous.result;
      throw new Error("session-busy");
    }
    const result = Promise.resolve().then(operation);
    this.#pending.set(id, { key, result });
    try {
      return await result;
    } finally {
      this.#pending.delete(id);
    }
  }

  async automatic(
    id: string,
    read: () => Promise<Live>,
    recover: () => Promise<boolean>,
    publish: ClaudeConversationPublisher | undefined,
  ): Promise<boolean> {
    const result = await this.run(id, "automatic", async () => {
      publishClaudeReconciliation(publish, id, this.start(id, await read()));
      let recovered = false;
      try {
        recovered = await recover();
        return recovered;
      } finally {
        this.finish(id);
        const live = await read().catch(() => undefined);
        if (live) publishClaudeReconciliation(publish, id, live, recovered);
      }
    });
    return result === true;
  }

  observe(
    id: string,
    publish: ClaudeConversationPublisher | undefined,
    store: { load: () => ClaudeRecord | null; save: (record: ClaudeRecord) => void },
  ) {
    let observation: Live | undefined;
    let recovered = false;
    return {
      started: (live: Live) => {
        observation = live;
        publishClaudeReconciliation(publish, id, this.start(id, live));
      },
      settled: (live: Live, failure: string | null, recoveredState = false) => {
        const current = store.load();
        if (current && (failure || current.reconcileFailure)) {
          current.reconcileFailure = failure
            ? claudeReconcileFailure(current, live, failure)
            : undefined;
          store.save(current);
        }
        this.finish(id);
        live.reconciliation = this.project(id, current, live);
        observation = live;
        recovered = recoveredState;
      },
      publishSettled: () => {
        if (observation) publishClaudeReconciliation(publish, id, observation, recovered);
      },
    };
  }

  start(id: string, live: Live) {
    const pending = this.#pending.get(id);
    if (!pending) throw new Error("Reconciliation was not reserved");
    // Reads use the verified snapshot while this attempt holds the session queue.
    const checking = { ...live, reconciliation: { phase: "reconciling" } };
    pending.live = checking;
    return checking;
  }

  finish(id: string) {
    const pending = this.#pending.get(id);
    if (pending) delete pending.live;
  }

  current(id: string, controls: boolean): Live | undefined {
    const live = this.#pending.get(id)?.live;
    return live && (controls ? live : restrictClaudeLiveControls(live));
  }

  checking(id: string): boolean {
    return this.#pending.get(id)?.live !== undefined;
  }

  project(
    id: string,
    record: ClaudeRecord | null,
    live: Live,
    pending = false,
  ): SessionReconciliation | null {
    if (!record || record.released) return null;
    if (this.#pending.get(id)?.live) return { phase: "reconciling" };
    if (pending || (live.status === "outcome-unknown" && claudeOwnedWriterUnconfirmed(record)))
      return { phase: "unconfirmed" };
    const failure = record.reconcileFailure;
    return failure &&
      failure.revision === Number(record.snapshot.revision ?? 0) &&
      failure.turnId === turnId(live) &&
      failure.status === live.status
      ? { phase: "unconfirmed" }
      : null;
  }
}

// Compatibility: Project Claude recovery in the legacy capability fields.
export function projectClaudeRecoveryFeatures(
  features: Record<string, { available: boolean; reason?: unknown }>,
  live: Live,
  options: { canEndProcess: boolean; canFork: boolean },
): void {
  const stage = live.reconciliation as SessionReconciliation | null;
  if (stage?.phase === "reconciling")
    features.reconcile = { available: false, reason: "reconciling" };
  if (stage?.phase === "reconciling" || live.status !== "outcome-unknown") return;
  if (
    features.reconcile?.available &&
    live.ownershipReason === REMOTE_ERROR_CODES.claudeOwnerCheckUnavailable
  )
    features.reconcile = { available: true, reason: "state-unknown" };
  if (options.canEndProcess) features["end-process"] = { available: true };
  if (options.canFork) features["recovery-fork"] = { available: true };
}

import type {
  SessionReconciliation,
  SessionReconciliationFailureReason,
} from "@agentkib/runtime-protocol";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { ClaudeRecord } from "./claude-managed-record";

type Live = Record<string, unknown>;
export type ClaudeConversationPublisher = (
  sessionId: string,
  type: "state" | "text-delta" | "item-upsert" | "snapshot" | "invalidate",
  payload: Live,
  live?: Live,
) => void;

function publishClaudeReconciliation(
  publish: ClaudeConversationPublisher | undefined,
  sessionId: string,
  live: Live,
): void {
  publish?.(sessionId, "state", live, live);
  publish?.(sessionId, "invalidate", { domains: ["capabilities"] });
}

export type ClaudeReconcileFailure = {
  revision: number;
  turnId: string | null;
  status: string;
  reason: SessionReconciliationFailureReason;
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
      reason === REMOTE_ERROR_CODES.claudeOwnerBusy ||
      reason === REMOTE_ERROR_CODES.claudeBackgroundSessionRunning ||
      reason === REMOTE_ERROR_CODES.ownerOpenedElsewhere
        ? "writer-unconfirmed"
        : reason === REMOTE_ERROR_CODES.claudeOwnerCheckUnavailable
          ? "state-unknown"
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

  observe(
    id: string,
    publish: ClaudeConversationPublisher | undefined,
    store: { load: () => ClaudeRecord | null; save: (record: ClaudeRecord) => void },
  ) {
    let observation: Live | undefined;
    return {
      started: (live: Live) => {
        observation = live;
        publishClaudeReconciliation(publish, id, this.start(id, live));
      },
      settled: (live: Live, failure: string | null) => {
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
      },
      publishSettled: () => {
        if (observation) publishClaudeReconciliation(publish, id, observation);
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

  project(id: string, record: ClaudeRecord | null, live: Live): SessionReconciliation | null {
    if (!record || record.released) return null;
    if (this.#pending.get(id)?.live) return { phase: "reconciling" };
    const failure = record.reconcileFailure;
    return failure &&
      failure.revision === Number(record.snapshot.revision ?? 0) &&
      failure.turnId === turnId(live) &&
      failure.status === live.status
      ? { phase: "reconcile-failed", reason: failure.reason }
      : null;
  }
}

// Compatibility: Project Claude recovery in the legacy capability fields.
export function projectClaudeRecoveryFeatures(
  features: Record<string, { available: boolean; reason?: unknown }>,
  live: Live,
  canEndProcess: boolean,
  canFork: boolean,
): void {
  const stage = live.reconciliation as SessionReconciliation | null;
  if (stage?.phase === "reconciling")
    features.reconcile = { available: false, reason: "reconciling" };
  for (const [key, allowed] of [
    ["end-process", canEndProcess],
    ["recovery-fork", canFork],
  ] as const) {
    if (allowed) features[key] = { available: true };
    else if (stage)
      features[key] = {
        available: false,
        reason: stage.phase === "reconciling" ? "reconciling" : "operation-unavailable",
      };
  }
}

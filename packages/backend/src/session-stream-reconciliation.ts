import type { SnapshotHistory } from "./session-snapshot-history";

type Live = Record<string, unknown>;

export interface SessionStreamSnapshot extends SnapshotHistory {
  live: Live;
  authoritativeTurnIds?: string[];
  stateOnly?: true;
}

/** History replay would detach this verified live turn. Ordinary history reads still fail busy. */
export class ActiveTurnHistoryBusy extends Error {
  readonly reason = "session-busy";
  constructor(readonly turnId: string) {
    super("session-busy");
  }
}

export async function streamHistoryForLive(live: Live, read: () => Promise<SnapshotHistory>) {
  try {
    return await read();
  } catch (error) {
    if (
      !(error instanceof ActiveTurnHistoryBusy) ||
      error.turnId !== live.turnId ||
      (live.status !== "running" && live.status !== "waiting-approval")
    )
      throw error;
    return { items: [], completeItems: false, stateOnly: true as const };
  }
}

export function isReconciling(live: Live): boolean {
  const phase = live.reconciliation;
  return (
    !!phase &&
    typeof phase === "object" &&
    !Array.isArray(phase) &&
    "phase" in phase &&
    phase.phase === "reconciling"
  );
}

export function reconcilingSessionSnapshot(live: Live): SessionStreamSnapshot | undefined {
  if (isReconciling(live)) return { live, items: [], completeItems: false, stateOnly: true };
}

/** Use full live only to seed a cold read. An ongoing stream owns its own running state. */
export function mergeReconciliationPhase(current: Live | undefined, observed: Live, patch: Live) {
  if (!current) return observed;
  const identity = ["runtimeBootId", "executionMode", "sourceSessionId", "workspaceId"];
  if (identity.every((key) => current[key] === observed[key])) return { ...current, ...patch };
}

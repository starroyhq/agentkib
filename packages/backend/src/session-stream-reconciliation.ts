import type { SnapshotHistory } from "./session-snapshot-history";

type Live = Record<string, unknown>;

export interface SessionStreamSnapshot extends SnapshotHistory {
  live: Live;
  authoritativeTurnIds?: string[];
  stateOnly?: true;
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

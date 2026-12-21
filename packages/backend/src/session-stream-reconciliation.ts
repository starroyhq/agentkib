import type { SnapshotHistory } from "./session-snapshot-history";

type Live = Record<string, unknown>;

export interface SessionStreamSnapshot extends SnapshotHistory {
  live: Live;
  authoritativeTurnIds?: string[];
  stateOnly?: true;
  catalogActivityRevision?: number;
  /** The provider must still own the observed attachment at delivery. */
  verifyObservedHistory?: () => void;
}

export function streamObservedHistory(
  live: Live,
  observation: { items: Live[]; verify: () => void },
): SessionStreamSnapshot {
  const { items, verify } = observation;
  return {
    live: { ...live, streamText: "" },
    items,
    completeItems: false,
    verifyObservedHistory: verify,
  };
}

export function observedHistoryCurrent(snapshot: SessionStreamSnapshot) {
  try {
    snapshot.verifyObservedHistory?.();
    return true;
  } catch {
    return false;
  }
}

export function observePublication(
  source: { snapshot: SessionStreamSnapshot; historyRevision: number },
  type: string,
  live?: Live,
) {
  if (
    !source.snapshot.verifyObservedHistory ||
    !live ||
    (type !== "snapshot" && type !== "text-delta")
  )
    return false;
  // One provider sample merges both rounds. Raw frame continuations use different IDs.
  source.historyRevision++;
  return true;
}

/** History replay would detach this verified live turn. Ordinary history reads still fail busy. */
export class ActiveTurnHistoryBusy extends Error {
  readonly reason = "session-busy";
  constructor(
    readonly turnId: string,
    readonly uncertain = false,
    readonly turnItems?: (turnId: string) => Live[],
  ) {
    super("session-busy");
  }
}

export async function streamHistoryForLive(
  live: Live,
  read: () => Promise<SnapshotHistory>,
  project?: (page: unknown) => SnapshotHistory,
) {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof ActiveTurnHistoryBusy) || error.turnId !== live.turnId) throw error;
    // A timed-out prompt may still be executing. Reopen observation only, never its controls.
    const matches = error.uncertain
      ? live.status === "outcome-unknown" &&
        live.reason === "control-outcome-unconfirmed" &&
        live.sendEnabled === false &&
        live.stopEnabled === false &&
        Array.isArray(live.approvals) &&
        !live.approvals.length
      : live.status === "running" || live.status === "waiting-approval";
    if (!matches) throw error;
    const items =
      project && error.turnItems ? project({ events: error.turnItems(error.turnId) }).items : [];
    return { items, completeItems: false, stateOnly: true as const };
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

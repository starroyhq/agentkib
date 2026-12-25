import { createContext, useCallback, useContext } from "react";
import type { CompactionComposerQueueState } from "../../compaction-visibility";
import type { InlineQueueSnapshot } from "./inline-queue-state";

export const InlineQueueRecoveryContext = createContext<
  ((sessionId: string | undefined) => void) | undefined
>(undefined);

/** Reports the managed queue read already owned by the composer to Slot B. */
export const InlineQueueSnapshotContext = createContext<
  ((snapshot: InlineQueueSnapshot | undefined) => void) | undefined
>(undefined);

export type CompactionComposerSubmitReport = {
  sessionId: string;
  state: CompactionComposerQueueState;
};

/** Shares the composer's live queue-submit state during compaction with SessionReader. */
export const CompactionComposerSubmitContext = createContext<
  ((report: CompactionComposerSubmitReport | undefined) => void) | undefined
>(undefined);

export function useInlineQueueSnapshotReporter(
  setSnapshot: (snapshot: InlineQueueSnapshot | undefined) => void,
) {
  const reportSnapshot = useContext(InlineQueueSnapshotContext);
  return useCallback(
    (snapshot: InlineQueueSnapshot | undefined) => {
      setSnapshot(snapshot);
      reportSnapshot?.(snapshot);
    },
    [reportSnapshot, setSnapshot],
  );
}

import { useEffect, useRef, useState } from "react";
import type { useInteractionOutcomes } from "../../interaction-outcomes";
import type { useOutcomeDrafts } from "./outcome-drafts";
import {
  readPending,
  subscribePending,
  type PendingControl,
  type PendingInteractionSettlement,
} from "./pending-controls";

export function usePendingSessionOutcomes(
  pendingScopeKey: string | undefined,
  pruneOutcomeDrafts: ReturnType<typeof useOutcomeDrafts>["prune"],
  recordInteractionOutcome: ReturnType<typeof useInteractionOutcomes>["record"],
) {
  const durableScope = useRef<string | undefined>(undefined);
  const durablePending = useRef<PendingControl[]>([]);
  const [pendingOutcomes, setPendingOutcomes] = useState<PendingControl[]>([]);
  const outcomeReads = useRef(new Set<string>());
  useEffect(() => {
    const update = (settled?: PendingInteractionSettlement) => {
      if (pendingScopeKey !== durableScope.current) return;
      if (settled && settled.scope === pendingScopeKey)
        recordInteractionOutcome(settled.entry, settled.outcome);
      try {
        const pending = pendingScopeKey ? readPending(pendingScopeKey) : [];
        durablePending.current = pending;
        setPendingOutcomes(pending.filter((entry) => entry.kind !== "create"));
        pruneOutcomeDrafts(pendingScopeKey, pending, outcomeReads.current);
      } catch {
        // A broken store still fails closed when a command attempts to record its identity.
        setPendingOutcomes([]);
      }
    };
    update();
    return subscribePending(update);
  }, [pendingScopeKey, pruneOutcomeDrafts, recordInteractionOutcome]);
  return { durableScope, durablePending, outcomeReads, pendingOutcomes, setPendingOutcomes };
}

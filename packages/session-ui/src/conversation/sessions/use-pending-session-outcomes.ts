import { useEffect, useRef, useState, type RefObject } from "react";
import type { Live } from "@agentkib/web-client";
import type { useInteractionOutcomes } from "../../interaction-outcomes";
import type { ControlNotice } from "./session-control-notice";
import type { LastControlReceipt } from "./session-controller-types";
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

export function useAcceptedControlNotice(
  receipt: RefObject<LastControlReceipt | undefined>,
  live: Live | undefined,
  selected: string,
  notice: ControlNotice | undefined,
  clearNotice: (notice: undefined) => void,
) {
  useEffect(() => {
    const pending = receipt.current;
    if (live?.sessionId !== selected || notice !== "accepted" || pending?.sessionId !== selected)
      return;
    if (
      [
        "running",
        "awaiting-approval",
        "waiting-approval",
        "awaiting-input",
        "waiting-input",
      ].includes(live.status) &&
      live.turnId
    ) {
      if (!pending.turnId || pending.turnId === live.turnId) {
        pending.turnId = live.turnId;
        pending.observedActive = true;
      }
    } else if (
      live.status === "idle" &&
      pending.observedActive &&
      (!live.turnId || live.turnId === pending.turnId)
    ) {
      receipt.current = undefined;
      clearNotice(undefined);
    }
  }, [receipt, live, selected, notice, clearNotice]);
}

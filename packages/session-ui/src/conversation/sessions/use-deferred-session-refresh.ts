import { useCallback, useRef, type RefObject } from "react";
import type { Access } from "@agentkib/web-client";

export function useDeferredSessionRefresh(
  generation: RefObject<number>,
  readinessEpoch: RefObject<number>,
  selection: RefObject<string>,
  accessRef: RefObject<Access | undefined>,
) {
  const refreshWake = useRef(0);
  const deferredRefresh = useRef<
    | {
        generation: number;
        readiness: number;
        sessionId: string;
        resume: () => void;
      }
    | undefined
  >(undefined);
  const resumeDeferredRefresh = useCallback(() => {
    const pending = deferredRefresh.current;
    if (!pending) return;
    deferredRefresh.current = undefined;
    if (
      pending.generation === generation.current &&
      pending.readiness === readinessEpoch.current &&
      pending.sessionId === selection.current &&
      accessRef.current?.status === "approved" &&
      accessRef.current.protocolVersion === 2
    )
      pending.resume();
  }, [accessRef, generation, readinessEpoch, selection]);
  const wakeDeferredRefresh = useCallback(() => {
    refreshWake.current++;
    resumeDeferredRefresh();
  }, [resumeDeferredRefresh]);
  return { deferredRefresh, refreshWake, resumeDeferredRefresh, wakeDeferredRefresh };
}

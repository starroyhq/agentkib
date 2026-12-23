import { useCallback, useRef, type RefObject } from "react";
import type { Access } from "@agentkib/web-client";

export function useDeferredSessionRefresh(
  generation: RefObject<number>,
  selection: RefObject<string>,
  accessRef: RefObject<Access | undefined>,
  setControlReady: (value: boolean) => void,
) {
  const refreshRequired = useRef(false);
  const readinessEpoch = useRef(0);
  const refreshWake = useRef(0);
  const readContention = useRef({ version: 0, wake: 0 });
  const refreshFlight = useRef<
    { generation: number; readiness: number; presentationOnly: boolean } | undefined
  >(undefined);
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
  const beginRefresh = useCallback(
    (visit: number, readiness: number, presentationOnly: boolean) => {
      const flight = { generation: visit, readiness, presentationOnly };
      const requireControlRefresh = () => {
        flight.presentationOnly = false;
        refreshRequired.current = true;
        setControlReady(false);
      };
      refreshFlight.current = flight;
      deferredRefresh.current = undefined;
      if (!presentationOnly) requireControlRefresh();
      return { flight, requireControlRefresh };
    },
    [setControlReady],
  );
  const onBusyRead = useCallback(
    (wake: number, visit: number, recover: () => void) => {
      if (visit !== generation.current || accessRef.current?.status !== "approved") return;
      readContention.current = { version: readContention.current.version + 1, wake };
      refreshRequired.current = true;
      setControlReady(false);
      const pending = deferredRefresh.current;
      const current = (entry: { generation: number; readiness: number } | undefined) =>
        entry?.generation === visit && entry.readiness === readinessEpoch.current;
      if (current(pending)) {
        if (wake !== refreshWake.current) resumeDeferredRefresh();
      } else if (!current(refreshFlight.current)) {
        // A late busy response may have been overtaken by a successful refresh.
        recover();
      }
    },
    [accessRef, generation, resumeDeferredRefresh, setControlReady],
  );
  return {
    beginRefresh,
    onBusyRead,
    deferredRefresh,
    readinessEpoch,
    refreshRequired,
    readContention,
    refreshFlight,
    refreshWake,
    resumeDeferredRefresh,
    wakeDeferredRefresh,
  };
}

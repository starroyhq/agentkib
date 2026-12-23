import { useCallback, useRef, type RefObject } from "react";
import type { Access, ConversationSessionSummary } from "@agentkib/web-client";

export function useDeferredSessionRefresh(
  generation: RefObject<number>,
  selection: RefObject<string>,
  accessRef: RefObject<Access | undefined>,
  setControlReady: (value: boolean) => void,
) {
  const refreshRequired = useRef(false);
  const refreshFlight = useRef<
    { generation: number; readiness: number; presentationOnly: boolean } | undefined
  >(undefined);
  const workspaceEpoch = useRef(0);
  const invalidatedVisit = useRef<number | undefined>(undefined);
  const evidenceEpoch = useRef(0);
  const captureControlEvidence = () => {
    const epoch = evidenceEpoch.current;
    return () => epoch === evidenceEpoch.current && invalidatedVisit.current !== generation.current;
  };
  const invalidateControlEvidence = useCallback(() => {
    // A refusal belongs to this visit and converts its in-flight refresh to a full verification.
    evidenceEpoch.current++;
    invalidatedVisit.current = generation.current;
    const flight = refreshFlight.current;
    if (flight?.generation === generation.current) flight.presentationOnly = false;
    refreshRequired.current = true;
    setControlReady(false);
  }, [generation, setControlReady]);
  const observeWorkspace = useCallback(
    (before: ConversationSessionSummary[], after: ConversationSessionSummary[]) => {
      const id = selection.current;
      if (!id) return;
      const previous = before.find((row) => row.id === id);
      const current = after.find((row) => row.id === id);
      if (!previous || !current || previous.workspace_id === current.workspace_id) return;
      workspaceEpoch.current++;
      invalidateControlEvidence();
      return true;
    },
    [selection, invalidateControlEvidence],
  );
  const finishControlRefresh = useCallback(
    (ready: boolean) => {
      invalidatedVisit.current = undefined;
      refreshRequired.current = false;
      setControlReady(ready);
    },
    [setControlReady],
  );
  const readinessEpoch = useRef(0);
  const refreshWake = useRef(0);
  const readContention = useRef({ version: 0, wake: 0 });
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
    (visit: number, readiness: number, presentationOnly: boolean, reconnecting: boolean) => {
      const flight = { generation: visit, readiness, presentationOnly };
      refreshFlight.current = flight;
      deferredRefresh.current = undefined;
      // A fresh stream can independently restore a transport-only disconnect.
      if (!presentationOnly && !reconnecting) {
        refreshRequired.current = true;
        setControlReady(false);
      }
      return flight;
    },
    [setControlReady],
  );
  const onBusyRead = useCallback(
    (wake: number, visit: number, recover: () => void) => {
      if (visit !== generation.current || accessRef.current?.status !== "approved") return;
      readContention.current = { version: readContention.current.version + 1, wake };
      invalidateControlEvidence();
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
    [accessRef, generation, invalidateControlEvidence, resumeDeferredRefresh],
  );
  return {
    beginRefresh,
    finishControlRefresh,
    captureControlEvidence,
    invalidateControlEvidence,
    observeWorkspace,
    workspaceEpoch,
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

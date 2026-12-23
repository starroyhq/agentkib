import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { Access, ConversationSessionSummary, Live } from "@agentkib/web-client";

import {
  liveAdmissionEvidence,
  reduceSendAdmission,
  sendAdmissionPhase,
  type AdmissionEvent,
  type ControlEvidenceCheck,
  type LiveAdmissionSource,
  type SendAdmission,
} from "./session-send-admission";
import { matchesControlWorkspace, type SessionRefresh } from "../../session-read-retry";
import { sameAccessScope } from "./session-online-degradation";
import {
  stopMatchesDisplay,
  stopPermit,
  type PendingStopEntry,
  type StopAdmissionTicket,
  type StopObservation,
} from "./session-stop-admission";

export function useDeferredSessionRefresh(
  generation: RefObject<number>,
  selection: RefObject<string>,
  accessRef: RefObject<Access | undefined>,
  setControlReady: (value: boolean) => void,
  catalog: RefObject<ConversationSessionSummary[]>,
) {
  const refreshRequired = useRef(false);
  const refreshFlight = useRef<
    { generation: number; readiness: number; presentationOnly: boolean } | undefined
  >(undefined);
  const workspaceEpoch = useRef(0);
  const [fencedVisit, setFencedVisit] = useState<number>();
  const [admissionProjection, setAdmissionProjection] = useState<{
    visit: number;
    phase: ReturnType<typeof sendAdmissionPhase>;
    waitingForStream: boolean;
  }>({ visit: generation.current, phase: "unverified", waitingForStream: false });
  const [, publishStopPermit] = useState<ReturnType<typeof stopPermit>>();
  const authorityEpoch = useRef(0);
  const admission = useRef<{ visit: number; state: SendAdmission }>({
    visit: generation.current,
    state: { version: 0 },
  });
  const outstandingStops = useRef(new Map<string, NonNullable<StopObservation["pending"]>>());
  const stopRequests = useRef(new Map<string, string>());
  const observedReads = useRef(
    new WeakMap<
      Live,
      { started: SendAdmission; accepted: SendAdmission; current: () => boolean }
    >(),
  );
  const catalogBinding = useRef<{ visit: number; workspace: string; missing: boolean }>(undefined);
  const recoverBinding = useRef<SessionRefresh>(undefined);
  const activeAdmission = useCallback(() => {
    if (admission.current.visit !== generation.current) {
      const pending = outstandingStops.current.get(selection.current);
      admission.current = {
        visit: generation.current,
        state: { version: 0, ...(pending && { stop: { pending, awaitingBaseline: true } }) },
      };
    }
    return admission.current.state;
  }, [generation, selection]);
  const applyAdmission = useCallback(
    (event: AdmissionEvent) => {
      const previous = activeAdmission();
      const next = reduceSendAdmission(previous, event);
      admission.current.state = next;
      const nextPhase = sendAdmissionPhase(next);
      const nextWaitingForStream = Boolean(next.waitingForStream);
      const currentVisit = generation.current;
      setAdmissionProjection((previous) =>
        previous.visit === currentVisit &&
        previous.phase === nextPhase &&
        previous.waitingForStream === nextWaitingForStream
          ? previous
          : {
              visit: currentVisit,
              phase: nextPhase,
              waitingForStream: nextWaitingForStream,
            },
      );
      if (next.stop?.pending !== previous.stop?.pending) {
        if (next.stop?.pending) outstandingStops.current.set(selection.current, next.stop.pending);
        else outstandingStops.current.delete(selection.current);
      }
      const permit = stopPermit(next);
      if (permit !== stopPermit(previous)) publishStopPermit(permit);
      setFencedVisit(
        next.fence || next.transportLost || next.live?.permitted === false
          ? generation.current
          : undefined,
      );
      if (next.fence) {
        const flight = refreshFlight.current;
        if (flight?.generation === generation.current) flight.presentationOnly = false;
        refreshRequired.current = true;
        setControlReady(false);
      }
      return next;
    },
    [generation, selection, activeAdmission, setControlReady],
  );
  const captureScope = useCallback(() => {
    const visit = generation.current,
      workspace = workspaceEpoch.current,
      authority = authorityEpoch.current;
    return () =>
      visit === generation.current &&
      workspace === workspaceEpoch.current &&
      authority === authorityEpoch.current;
  }, [generation]);
  const captureControlEvidence = (): ControlEvidenceCheck => {
    const current = activeAdmission();
    const owner = admission.current,
      id = selection.current,
      access = accessRef.current;
    const catalogAtClick = catalog.current,
      authority = authorityEpoch.current;
    return ({ send, departed } = {}) => {
      const state = owner.state;
      // A dedicated direct preflight can finish the original click after
      // navigation while its scope and observed catalog are still unchanged.
      const sameVisit =
        owner.visit === generation.current ||
        (departed && id !== selection.current && catalogAtClick === catalog.current);
      return (
        !!sameVisit &&
        authority === authorityEpoch.current &&
        sameAccessScope(access, accessRef.current) &&
        current.version === state.version &&
        !state.fence &&
        !state.transportLost &&
        (!send || state.live?.permitted === true)
      );
    };
  };
  const captureStop = (
    displayed: Live | undefined,
    entries: readonly PendingStopEntry[],
  ): StopAdmissionTicket | undefined => {
    const target = stopPermit(activeAdmission());
    const visit = captureScope();
    const access = accessRef.current;
    if (
      !target ||
      !stopMatchesDisplay(target, displayed) ||
      displayed?.sessionId !== selection.current ||
      !matchesControlWorkspace(catalog.current, displayed) ||
      access?.status !== "approved" ||
      access.protocolVersion !== 2 ||
      !access.experimentalEnabled ||
      !access.device?.send ||
      entries.some(
        (entry) =>
          entry.kind === "stop" &&
          entry.sessionId === displayed.sessionId &&
          (stopRequests.current.get(entry.requestId) ?? target.turnId) === target.turnId,
      )
    )
      return;
    let started = false;
    return {
      ...target,
      begin(requestId) {
        if (
          started ||
          !visit() ||
          !sameAccessScope(access, accessRef.current) ||
          !accessRef.current?.device?.send ||
          stopPermit(activeAdmission()) !== target
        )
          return false;
        started = true;
        // Keep turn correlation for unknown receipts within this controller.
        // An older turn's receipt still needs settlement, independently of the new turn.
        const currentIds = new Set(entries.map((entry) => entry.requestId));
        for (const id of stopRequests.current.keys())
          if (!currentIds.has(id)) stopRequests.current.delete(id);
        stopRequests.current.set(requestId, target.turnId);
        applyAdmission({ type: "stop-started", target, requestId });
        return true;
      },
    };
  };
  const invalidateStopEvidence = useCallback(() => {
    applyAdmission({ type: "stop-invalidated" });
  }, [applyAdmission]);
  const verifyStopPresentation = useCallback(() => {
    applyAdmission({ type: "stop-presentation-complete" });
  }, [applyAdmission]);
  const refuseStop = useCallback(
    (sessionId: string, requestId: string) => {
      stopRequests.current.delete(requestId);
      if (sessionId === selection.current) applyAdmission({ type: "stop-refused", requestId });
      else if (outstandingStops.current.get(sessionId)?.requestId === requestId)
        outstandingStops.current.delete(sessionId);
    },
    [applyAdmission, selection],
  );
  const invalidateControlEvidence = useCallback(
    (reason: "busy" | "authority" | "workspace" = "busy") => {
      applyAdmission({ type: "invalidate", reason });
    },
    [applyAdmission],
  );
  const noteAuthorityChanged = useCallback(() => {
    authorityEpoch.current++;
    invalidateControlEvidence("authority");
  }, [invalidateControlEvidence]);
  const noteTransport = useCallback(
    (ready: boolean) => {
      const previous = activeAdmission();
      const next = applyAdmission({ type: ready ? "stream-ready" : "transport-lost" });
      if (previous.waitingForStream && !next.fence && ready) refreshRequired.current = false;
    },
    [activeAdmission, applyAdmission],
  );
  const observeLive = useCallback(
    (
      next: Live,
      started: SendAdmission | undefined,
      publish: boolean,
      source: LiveAdmissionSource,
      completeSnapshot: boolean,
      stopVerified = false,
      replayed = false,
    ) => {
      if (next.sessionId !== selection.current) return false;
      const current = activeAdmission();
      const currentOwnerGeneration =
        !started || started.ownerGeneration === current.ownerGeneration;
      if (currentOwnerGeneration && !matchesControlWorkspace(catalog.current, next)) {
        invalidateControlEvidence("workspace");
        return false;
      }
      // A refresh may apply a refusal before its history read completes.
      // Carry that decision only to publication of the exact same response.
      const observed = source === "read" ? observedReads.current.get(next) : undefined;
      if (observed && observed.started === started) {
        if (publish) observedReads.current.delete(next);
        return (
          currentOwnerGeneration &&
          observed.current() &&
          current.version === observed.accepted.version &&
          current.live === observed.accepted.live
        );
      }
      const currentWholeState =
        (source === "stream" && completeSnapshot) ||
        (source === "read" && started !== undefined && started.live === current.live);
      const evidence = liveAdmissionEvidence(next, source, currentWholeState);
      if (replayed) evidence.stop = undefined;
      const accepted = applyAdmission({
        type: "live",
        evidence,
        started: started?.live,
        publish,
        currentOwnerGeneration,
        startedStop: started && { observation: started.stop },
        liveResponse: source === "read" ? next : undefined,
        completeSnapshot,
        stopVerified,
      });
      if (accepted.live !== evidence) return false;
      if (
        source === "read" &&
        !publish &&
        started &&
        next.revision === 0 &&
        evidence.revision === null
      )
        observedReads.current.set(next, { started, accepted, current: captureScope() });
      return true;
    },
    [activeAdmission, applyAdmission, captureScope, catalog, invalidateControlEvidence, selection],
  );
  const observeWorkspace = useCallback(
    (records: ConversationSessionSummary[], complete: boolean, verifying: boolean) => {
      const id = selection.current;
      if (!id) return;
      const row = records.find((entry) => entry.id === id && entry.availability === "readable");
      const previous =
        catalogBinding.current?.visit === generation.current
          ? catalogBinding.current
          : {
              visit: generation.current,
              workspace: catalog.current.find((entry) => entry.id === id)?.workspace_id,
              missing: false,
            };
      if (!row) {
        if (
          (complete || records.some((entry) => entry.id === id)) &&
          previous.workspace !== undefined &&
          !previous.missing
        ) {
          catalogBinding.current = { ...previous, workspace: previous.workspace, missing: true };
          workspaceEpoch.current++;
          applyAdmission({ type: "directory", binding: "missing" });
        }
        return;
      }
      catalogBinding.current = {
        visit: generation.current,
        workspace: row.workspace_id,
        missing: false,
      };
      if (
        previous.workspace === undefined ||
        (!previous.missing && previous.workspace === row.workspace_id)
      )
        return;
      const visit = generation.current;
      const epoch = ++workspaceEpoch.current;
      applyAdmission({ type: "directory", binding: "changed" });
      if (!verifying)
        queueMicrotask(() => {
          if (visit === generation.current && epoch === workspaceEpoch.current)
            void recoverBinding.current?.(false, true);
        });
      return true;
    },
    [selection, generation, catalog, applyAdmission],
  );
  const finishControlRefresh = useCallback(
    (ready: boolean, waitingForStream = false) => {
      if (ready || waitingForStream)
        applyAdmission({ type: "verified", waitForStream: waitingForStream });
      refreshRequired.current = !!activeAdmission().fence;
      setControlReady(ready && !refreshRequired.current);
    },
    [setControlReady, activeAdmission, applyAdmission],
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
        applyAdmission({ type: "stop-refresh" });
        refreshRequired.current = true;
        setControlReady(false);
      }
      return flight;
    },
    [applyAdmission, setControlReady],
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
    stopAdmission: {
      capture: captureStop,
      invalidate: invalidateStopEvidence,
      refuse: refuseStop,
      verifyPresentation: verifyStopPresentation,
    },
    captureScope,
    sendFenced: fencedVisit === generation.current,
    sendAdmissionProjection: {
      captureControlEvidence,
      sendAdmissionPhase:
        admissionProjection.visit === generation.current ? admissionProjection.phase : "unverified",
      sendAdmissionWaitingForStream:
        admissionProjection.visit === generation.current && admissionProjection.waitingForStream,
    },
    activeAdmission,
    noteAuthorityChanged,
    authorityEpoch,
    noteTransport,
    observeLive,
    recoverBinding,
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

export function useSessionRefreshRecovery(
  refresh: SessionRefresh,
  target: RefObject<SessionRefresh | undefined>,
  onBusy: ReturnType<typeof useDeferredSessionRefresh>["onBusyRead"],
  generation: RefObject<number>,
) {
  useEffect(() => {
    target.current = refresh;
  }, [target, refresh]);
  return useCallback(
    (wake: number, visit = generation.current) => {
      onBusy(wake, visit, () => void refresh(false, true));
    },
    [generation, onBusy, refresh],
  );
}

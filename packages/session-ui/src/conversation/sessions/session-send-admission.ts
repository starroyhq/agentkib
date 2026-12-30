import { liveControlOwnerIdentity } from "../../agents/session-turn-controls";
import { ApiError, type Live } from "@agentkib/web-client";

export type AdmissionFence = "busy" | "authority" | "workspace" | "unlisted" | "inconsistent";
export type LiveAdmissionSource = "stream" | "read" | "retained";

export type ControlEvidenceCheck = (options?: { send?: boolean; departed?: boolean }) => boolean;

export interface LiveAdmissionObservation {
  started?: SendAdmission;
  publish?: boolean;
  source?: LiveAdmissionSource;
  completeSnapshot?: boolean;
  stopVerified?: boolean;
  replayed?: boolean;
}

export interface LiveAdmissionEvidence {
  owner: string;
  revision: number | null;
  permitted: boolean;
  control: string;
  source: LiveAdmissionSource;
  stop?: { target?: StopTarget; turnId?: string | null; idle: boolean; control: string };
}

export interface SendAdmission {
  fence?: AdmissionFence;
  live?: LiveAdmissionEvidence;
  transportLost?: boolean;
  waitingForStream?: boolean;
  ownerGeneration?: number;
  stop?: StopObservation;
  stopDuringRefresh?: StopTarget | null;
  version: number;
}

export type AdmissionEvent =
  | { type: "invalidate"; reason: AdmissionFence }
  | { type: "directory"; binding: "missing" | "changed" }
  | { type: "verified"; waitForStream?: boolean }
  | { type: "transport-lost" }
  | { type: "stream-ready" }
  | { type: "stop-invalidated" }
  | { type: "stop-refresh" }
  | { type: "stop-presentation-complete" }
  | { type: "stop-started"; target: StopTarget; requestId: string }
  | { type: "stop-refused"; requestId: string }
  | {
      type: "live";
      evidence: LiveAdmissionEvidence;
      started?: LiveAdmissionEvidence;
      publish: boolean;
      currentOwnerGeneration?: boolean;
      startedStop?: { observation?: StopObservation };
      liveResponse?: object;
      completeSnapshot?: boolean;
      stopVerified?: boolean;
    };

export function liveAdmissionEvidence(
  live: Live,
  source: LiveAdmissionSource,
  currentWholeState = false,
): LiveAdmissionEvidence {
  // An unavailable snapshot carries no CAS revision. Preserve a real initial
  // revision zero so a healthy native owner can still take its first input.
  const unavailable =
    currentWholeState &&
    live.revision === 0 &&
    live.status === "unsupported" &&
    live.sendEnabled === false;
  const revision =
    !unavailable && Number.isSafeInteger(live.revision) && live.revision >= 0
      ? live.revision
      : null;
  const owner = liveControlOwnerIdentity(live);
  return {
    owner,
    revision,
    permitted:
      revision !== null && live.sendEnabled && live.activity !== "compacting" && !live.cancelling,
    control: JSON.stringify({
      status: live.status,
      turnId: live.turnId,
      ownershipReason: live.ownershipReason,
      approvals: (live.approvals ?? []).map((item) => item.requestId).sort(),
      questions: (live.questions ?? []).map((item) => item.requestId).sort(),
    }),
    source,
    stop: {
      target: stopTarget(live, owner, revision),
      turnId: live.turnId,
      idle: live.status === "idle" && !live.turnId,
      control: JSON.stringify({
        status: live.status,
        turnId: live.turnId,
        ownershipReason: live.ownershipReason,
        approvals: (live.approvals ?? []).map((item) => item.requestId).sort(),
        questions: (live.questions ?? []).map((item) => item.requestId).sort(),
      }),
    },
  };
}

export function reduceSendAdmission(state: SendAdmission, event: AdmissionEvent): SendAdmission {
  switch (event.type) {
    case "invalidate":
      return {
        ...state,
        fence: state.fence === "unlisted" ? "unlisted" : event.reason,
        waitingForStream: undefined,
        version: state.version + 1,
        stop: fenceStop(state),
        stopDuringRefresh: state.stopDuringRefresh === undefined ? undefined : null,
      };
    case "directory":
      return {
        fence: event.binding === "missing" ? "unlisted" : "workspace",
        transportLost: state.transportLost,
        ownerGeneration: (state.ownerGeneration ?? 0) + 1,
        version: state.version + 1,
        stop: fenceStop(state),
        stopDuringRefresh: state.stopDuringRefresh === undefined ? undefined : null,
      };
    case "stop-invalidated":
      return withStop(state, fenceStop(state));
    case "stop-refresh":
      return { ...state, stopDuringRefresh: stopPermit(state) ?? null };
    case "stop-presentation-complete":
      return { ...state, stopDuringRefresh: undefined };
    case "stop-started":
      return stopPermit(state) === event.target
        ? {
            ...state,
            stop: { ...state.stop, pending: { target: event.target, requestId: event.requestId } },
          }
        : state;
    case "stop-refused":
      return state.stop?.pending?.requestId === event.requestId
        ? withStop(state, { awaitingBaseline: true, observed: state.stop.observed })
        : state;
    case "transport-lost":
      return state.transportLost
        ? state.waitingForStream
          ? { ...state, waitingForStream: undefined }
          : state
        : {
            ...state,
            transportLost: true,
            waitingForStream: undefined,
            version: state.version + 1,
            stop: fenceStop(state),
            stopDuringRefresh: state.stopDuringRefresh === undefined ? undefined : null,
          };
    case "stream-ready":
      if (!state.transportLost && !state.waitingForStream) return state;
      return {
        ...state,
        transportLost: undefined,
        waitingForStream: undefined,
        fence: state.waitingForStream ? undefined : state.fence,
        stopDuringRefresh: state.waitingForStream ? undefined : state.stopDuringRefresh,
      };
    case "verified":
      if (state.fence === "unlisted" || !state.live) return state;
      if (event.waitForStream) return { ...state, waitingForStream: true };
      const verifiedStop =
        !state.stop?.target && !state.stop?.withdrawn && state.live.stop?.target
          ? {
              target: state.live.stop.target,
              observed: {
                owner: state.live.owner,
                revision: state.live.revision,
                source: state.live.source,
                control: state.live.stop.control,
              },
            }
          : state.stop;
      return state.transportLost
        ? state.waitingForStream
          ? { ...state, waitingForStream: undefined }
          : state
        : {
            ...state,
            fence: undefined,
            waitingForStream: undefined,
            stop: verifiedStop,
            stopDuringRefresh: undefined,
          };
    case "live": {
      if (event.currentOwnerGeneration === false) return state;
      const { live: previous } = state;
      const { evidence, started, publish } = event;
      const replaced = !!previous && previous.owner !== evidence.owner;
      if (replaced && evidence.source !== "stream") {
        if (started?.owner === evidence.owner) return state;
        if (!publish || started?.owner !== previous.owner)
          return reduceSendAdmission(state, { type: "invalidate", reason: "inconsistent" });
      }
      if (previous && !replaced) {
        const ordered =
          (evidence.source === "stream" && previous.source === "stream") || started === previous;
        if (previous.revision === null && evidence.revision !== null && !ordered) return state;
        if (
          evidence.revision !== null &&
          previous.revision !== null &&
          evidence.revision < previous.revision
        ) {
          if (!evidence.permitted && evidence.source === "read" && started === previous)
            return reduceSendAdmission(state, { type: "invalidate", reason: "inconsistent" });
          return state;
        }
        // At equal CAS revisions an ordered stream patch or a solicited read can
        // restore a grant only after observing the restriction it supersedes.
        if (
          evidence.revision === previous.revision &&
          evidence.permitted &&
          !previous.permitted &&
          !ordered
        )
          return withStop(
            state,
            observeStop(state.stop, event),
            event.publish || event.stopVerified === true,
          );
      }
      const stop = observeStop(state.stop, event);
      if (!publish && (evidence.permitted || evidence.source !== "read"))
        return withStop(state, stop, event.publish || event.stopVerified === true);
      const invalidates =
        !!previous &&
        (replaced ||
          (previous.permitted && (!evidence.permitted || previous.control !== evidence.control)));
      return {
        ...state,
        live: evidence,
        version: state.version + Number(invalidates),
        waitingForStream: invalidates ? undefined : state.waitingForStream,
        ownerGeneration: replaced ? (state.ownerGeneration ?? 0) + 1 : state.ownerGeneration,
        ...stopProjection(state, stop, event.publish || event.stopVerified === true),
      };
    }
  }
}

function withStop(
  state: SendAdmission,
  stop: StopObservation | undefined,
  releaseRefresh = false,
): SendAdmission {
  return stop === state.stop && !releaseRefresh
    ? state
    : { ...state, ...stopProjection(state, stop, releaseRefresh) };
}

function stopProjection(
  state: SendAdmission,
  stop: StopObservation | undefined,
  releaseRefresh = false,
) {
  const retained = state.stopDuringRefresh;
  return {
    stop,
    stopDuringRefresh:
      releaseRefresh || retained === undefined || sameStopTurn(stop?.target, retained)
        ? undefined
        : null,
  };
}

export function sendAdmissionPhase(
  state: SendAdmission,
): AdmissionFence | "disconnected" | "unverified" | "denied" | "allowed" {
  if (state.fence) return state.fence;
  if (state.transportLost) return "disconnected";
  if (!state.live) return "unverified";
  return state.live.permitted ? "allowed" : "denied";
}

export interface StopTarget {
  owner: string;
  turnId: string;
  revision: number;
}

export interface StopObservation {
  target?: StopTarget;
  observed?: {
    owner: string;
    revision: number | null;
    source: LiveAdmissionSource;
    control: string;
  };
  provisionalRead?: object;
  awaitingBaseline?: boolean;
  pending?: { target: StopTarget; requestId: string };
  withdrawn?: boolean;
}

export type StopAdmissionTicket = StopTarget & {
  begin(requestId: string): boolean;
};

export interface SessionStopAdmission {
  capture(
    live: Live | undefined,
    entries: readonly PendingStopEntry[],
  ): StopAdmissionTicket | undefined;
  refuse(sessionId: string, requestId: string): void;
}

export function guardedStopAdmission(
  admission: SessionStopAdmission,
  blocked: () => boolean,
): SessionStopAdmission {
  return {
    capture(live, entries) {
      const ticket = blocked() ? undefined : admission.capture(live, entries);
      return ticket && { ...ticket, begin: (requestId) => !blocked() && ticket.begin(requestId) };
    },
    refuse: admission.refuse,
  };
}

export type StopLiveObserver = (
  next: Live,
  started: SendAdmission | undefined,
  publish: boolean,
  source: LiveAdmissionSource,
  completeSnapshot: boolean,
  stopVerified: boolean,
  replayed: boolean,
) => unknown;

export function observeStopAfterHistoryFailure(
  state: Live | ApiError,
  observe: StopLiveObserver,
  started: SendAdmission,
  stopVerified: boolean,
): void {
  if (!(state instanceof ApiError))
    observe(state, started, false, "read", false, stopVerified, false);
}

export function stopVisible(
  live: Live | undefined,
  streamReconnecting: boolean,
  reconciling: boolean,
  capabilityAvailable: boolean,
): boolean {
  return (
    capabilityAvailable &&
    !!live?.turnId &&
    !streamReconnecting &&
    (live.stopEnabled === true || reconciling)
  );
}

export function stopTarget(
  live: Live,
  owner: string,
  revision: number | null,
): StopTarget | undefined {
  if (
    revision === null ||
    live.stopEnabled !== true ||
    typeof live.turnId !== "string" ||
    !live.turnId ||
    live.cancelling ||
    live.reconciliation ||
    live.status === "outcome-unknown" ||
    live.status === "unsupported" ||
    live.status === "archived"
  )
    return;
  return { owner, turnId: live.turnId, revision };
}

export type PendingStopEntry = { kind: string; sessionId?: string; requestId: string };

export function stopMatchesDisplay(target: StopTarget, live: Live | undefined): boolean {
  return !!live && live.turnId === target.turnId && liveControlOwnerIdentity(live) === target.owner;
}

export function sameStopTurn(
  first: StopTarget | undefined,
  second: StopTarget | null | undefined,
): boolean {
  return !!first && !!second && first.turnId === second.turnId && first.owner === second.owner;
}

function approvalIds(control: string): string[] {
  try {
    const value = JSON.parse(control) as { approvals?: unknown };
    return Array.isArray(value.approvals)
      ? value.approvals.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

export function stopPermit(state: SendAdmission): StopTarget | undefined {
  if (state.fence || state.transportLost || state.stop?.pending || state.stop?.withdrawn) return;
  const target = state.stop?.target;
  if (state.stopDuringRefresh === undefined || sameStopTurn(target, state.stopDuringRefresh))
    return target;
}

export function stopAdmissionPhase(state: SendAdmission) {
  if (state.fence) return state.fence;
  if (state.transportLost) return "disconnected";
  if (state.stop?.pending) return "pending";
  if (state.stop?.awaitingBaseline || !state.stop) return "unverified";
  if (stopPermit(state)) return "allowed";
  return state.stopDuringRefresh !== undefined ? "verifying" : "denied";
}

export function fenceStop(state: SendAdmission): StopObservation {
  return { awaitingBaseline: true, pending: state.stop?.pending };
}

// Called only after the shared live-source ownership and revision checks.
export function observeStop(
  previous: StopObservation | undefined,
  {
    evidence,
    publish,
    startedStop,
    liveResponse,
    stopVerified,
    completeSnapshot,
  }: Extract<AdmissionEvent, { type: "live" }>,
): StopObservation | undefined {
  const frame = evidence.stop;
  if (!frame || evidence.source === "retained") return previous;
  const read = evidence.source === "read";
  if (
    read &&
    (!startedStop ||
      (startedStop.observation !== previous &&
        !(publish && liveResponse && liveResponse === previous?.provisionalRead)))
  )
    return previous;
  if ((!previous || previous.awaitingBaseline) && !read && !completeSnapshot) return previous;
  const observed = previous?.observed;
  if (
    observed &&
    observed.owner === evidence.owner &&
    observed.revision !== null &&
    evidence.revision !== null &&
    evidence.revision < observed.revision
  )
    return previous;

  const target = frame.target;
  const same = sameStopTurn(previous?.target, target);
  const sameBaseline = startedStop?.observation === previous;
  if (
    target &&
    !previous?.target &&
    observed &&
    observed.revision !== null &&
    evidence.revision !== null &&
    observed.revision === evidence.revision &&
    observed.source === "read" &&
    evidence.source !== "read"
  )
    return previous;
  if (
    previous?.target &&
    approvalIds(observed?.control ?? "").length > 0 &&
    approvalIds(frame.control).length > 0 &&
    approvalIds(observed?.control ?? "").join("\u0000") !==
      approvalIds(frame.control).join("\u0000")
  )
    return {
      ...previous,
      target: undefined,
      awaitingBaseline: true,
      withdrawn: true,
      observed: {
        owner: evidence.owner,
        revision: evidence.revision,
        source: evidence.source,
        control: frame.control,
      },
      provisionalRead: undefined,
    };
  if (!read && !completeSnapshot && previous?.target && !target && startedStop) return previous;
  if (
    !read &&
    !completeSnapshot &&
    target &&
    previous?.target &&
    !same &&
    (!publish || !!startedStop)
  )
    return previous;
  if (
    !read &&
    target &&
    !same &&
    observed?.source === "read" &&
    observed.owner === target.owner &&
    (observed.revision === null || observed.revision === target.revision)
  )
    return previous;
  // A prepublication read can withdraw a permit. It can renew a shown turn
  // only when the caller has independently verified this live response.
  if (!publish && same && !stopVerified) return previous;
  const canPublish = publish && (!previous?.withdrawn || completeSnapshot || read);
  const granted =
    canPublish || (stopVerified && previous?.target !== undefined && same) ? target : undefined;
  const pending = previous?.pending;
  const originalEnded =
    !!pending &&
    evidence.revision !== null &&
    (evidence.owner === pending.target.owner
      ? evidence.revision >= pending.target.revision &&
        (frame.idle || (!!frame.turnId && frame.turnId !== pending.target.turnId))
      : !!granted && granted.turnId !== pending.target.turnId);
  return {
    target: same && previous?.target?.revision === granted?.revision ? previous?.target : granted,
    observed: {
      owner: evidence.owner,
      revision: evidence.revision,
      source: evidence.source,
      control: frame.control,
    },
    provisionalRead: read && !publish ? liveResponse : undefined,
    awaitingBaseline: previous?.awaitingBaseline && !publish,
    pending: originalEnded ? undefined : pending,
    withdrawn: granted ? false : previous?.withdrawn || (!!previous?.target && !frame.idle),
  };
}

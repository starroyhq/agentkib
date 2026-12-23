import { liveControlOwnerIdentity } from "../../agents/session-turn-controls";
import type { Live } from "@agentkib/web-client";
import {
  fenceStop,
  observeStop,
  sameStopTurn,
  stopPermit,
  stopTarget,
  type StopObservation,
  type StopTarget,
} from "./session-stop-admission";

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

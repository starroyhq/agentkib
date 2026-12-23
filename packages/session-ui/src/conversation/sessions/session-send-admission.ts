import { liveControlOwnerIdentity } from "../../agents/session-turn-controls";
import type { Live } from "@agentkib/web-client";

export type AdmissionFence = "busy" | "authority" | "workspace" | "unlisted" | "inconsistent";
export type LiveAdmissionSource = "stream" | "read" | "retained";

export type ControlEvidenceCheck = (options?: { send?: boolean; departed?: boolean }) => boolean;

export interface LiveAdmissionObservation {
  started?: SendAdmission;
  publish?: boolean;
  source?: LiveAdmissionSource;
  completeSnapshot?: boolean;
}

export interface LiveAdmissionEvidence {
  owner: string;
  revision: number | null;
  permitted: boolean;
  control: string;
  source: LiveAdmissionSource;
}

export interface SendAdmission {
  fence?: AdmissionFence;
  live?: LiveAdmissionEvidence;
  transportLost?: boolean;
  waitingForStream?: boolean;
  ownerGeneration?: number;
  version: number;
}

export type AdmissionEvent =
  | { type: "invalidate"; reason: AdmissionFence }
  | { type: "directory"; binding: "missing" | "changed" }
  | { type: "verified"; waitForStream?: boolean }
  | { type: "transport-lost" }
  | { type: "stream-ready" }
  | {
      type: "live";
      evidence: LiveAdmissionEvidence;
      started?: LiveAdmissionEvidence;
      publish: boolean;
      currentOwnerGeneration?: boolean;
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
  return {
    owner: liveControlOwnerIdentity(live),
    revision,
    permitted:
      revision !== null && live.sendEnabled && live.activity !== "compacting" && !live.cancelling,
    control: JSON.stringify([live.status, live.turnId, live.ownershipReason]),
    source,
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
      };
    case "directory":
      return {
        fence: event.binding === "missing" ? "unlisted" : "workspace",
        transportLost: state.transportLost,
        ownerGeneration: (state.ownerGeneration ?? 0) + 1,
        version: state.version + 1,
      };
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
          };
    case "stream-ready":
      if (!state.transportLost && !state.waitingForStream) return state;
      return {
        ...state,
        transportLost: undefined,
        waitingForStream: undefined,
        fence: state.waitingForStream ? undefined : state.fence,
      };
    case "verified":
      if (state.fence === "unlisted" || !state.live) return state;
      if (event.waitForStream) return { ...state, waitingForStream: true };
      return state.transportLost
        ? state.waitingForStream
          ? { ...state, waitingForStream: undefined }
          : state
        : { ...state, fence: undefined, waitingForStream: undefined };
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
          return state;
      }
      if (!publish && (evidence.permitted || evidence.source !== "read")) return state;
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
      };
    }
  }
}

export function sendAdmissionPhase(
  state: SendAdmission,
): AdmissionFence | "disconnected" | "unverified" | "denied" | "allowed" {
  if (state.fence) return state.fence;
  if (state.transportLost) return "disconnected";
  if (!state.live) return "unverified";
  return state.live.permitted ? "allowed" : "denied";
}

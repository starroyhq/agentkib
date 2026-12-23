import { ApiError, type Live } from "@agentkib/web-client";
import type { AdmissionEvent, LiveAdmissionSource, SendAdmission } from "./session-send-admission";
import { liveControlOwnerIdentity } from "../../agents/session-turn-controls";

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

export function stopAdmissionReady(
  admission: SessionStopAdmission,
  live: Live | undefined,
  entries: readonly PendingStopEntry[],
  blocked: boolean,
): boolean {
  return !blocked && !!admission.capture(live, entries);
}

export function stopReadVerified(
  current: boolean,
  contention: number,
  version: number,
  blocked: boolean,
): boolean {
  return current && contention === version && !blocked;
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

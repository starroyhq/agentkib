import type { SessionMutation } from "../session-control";
import {
  REMOTE_ERROR_CODES,
  type Access,
  type ApiError,
  type ControlReceipt,
  type Live,
  type SessionAction,
  type SessionCapabilities,
  type SessionProviderDeclaration,
} from "@agentkib/web-client";
import { claudeTurnControls, isLegacyClaudeFollower } from "./claude-code/turn-controls";
import { dshTurnControls } from "./deepseek-harness/turn-controls";

type ConnectionKind = NonNullable<SessionProviderDeclaration["connection"]>["kind"];

export interface SessionTurnControlRegistration {
  allowsSendStatus(live: Live): boolean;
  stopRequiresCapability?(live: Live): boolean;
}

const turnControls: Partial<Record<ConnectionKind, SessionTurnControlRegistration>> = {
  "terminal-bridge": claudeTurnControls,
  "plugin-bridge": dshTurnControls,
};

function registeredTurnControls(provider: SessionProviderDeclaration | undefined) {
  const connection = provider?.connection?.kind;
  return connection ? turnControls[connection] : undefined;
}

/** Codex App follower IPC is unavailable: both sending and stopping must remain disabled. */
export function isCodexFollowerUnavailable(
  live: Live | undefined,
  capabilities: SessionCapabilities | undefined,
  selected?: string,
): boolean {
  const code = REMOTE_ERROR_CODES.codexDesktopIpcUnavailable;
  const liveMatches = !selected || live?.sessionId === selected;
  if (liveMatches && live?.reason === code) return true;
  const capMatches = !selected || capabilities?.sessionId === selected;
  return !!(
    capMatches &&
    capabilities &&
    (capabilities.reason === code ||
      capabilities.features.send?.reason === code ||
      capabilities.features.stop?.reason === code)
  );
}

/** Checks only whether the status permits sending. Device and live grants remain required. */
export function sessionSendStatusAllows(
  provider: SessionProviderDeclaration | undefined,
  live: Live,
  capabilities?: SessionCapabilities,
  selected?: string,
): boolean {
  if (isCodexFollowerUnavailable(live, capabilities, selected ?? live.sessionId)) return false;
  return (
    live.status === "idle" ||
    live.status === "outcome-unknown" ||
    registeredTurnControls(provider)?.allowsSendStatus(live) === true
  );
}

/** A terminal following a session requires a current stop grant for that session. */
export function sessionStopCapabilityAllows(
  live: Live | undefined,
  capabilities: SessionCapabilities | undefined,
  selected: string,
  provider?: SessionProviderDeclaration,
): boolean {
  if (!live) return false;
  if (isCodexFollowerUnavailable(live, capabilities, selected)) return false;
  const requiresCapability =
    isLegacyClaudeFollower(live) ||
    registeredTurnControls(provider)?.stopRequiresCapability?.(live) === true;
  return (
    !requiresCapability ||
    (live.sessionId === selected &&
      capabilities?.sessionId === selected &&
      capabilities.features.stop?.available === true)
  );
}

export function sessionControlAvailability({
  ready,
  sendReady = ready,
  access,
  live,
  capabilities,
  selected,
  provider,
  canWriteSend,
  canWriteStop,
}: {
  ready: boolean;
  sendReady?: boolean;
  access?: Access;
  live?: Live;
  capabilities?: SessionCapabilities;
  selected: string;
  provider?: SessionProviderDeclaration;
  canWriteSend: boolean;
  canWriteStop: boolean;
}) {
  const permitted =
    access?.protocolVersion === 2 && access.experimentalEnabled && access.device?.send;
  return {
    canSend: !!(
      permitted &&
      sendReady &&
      canWriteSend &&
      live?.sendEnabled &&
      live.sessionId === selected &&
      sessionSendStatusAllows(provider, live, capabilities, selected) &&
      live.activity !== "compacting"
    ),
    canStop: !!(
      permitted &&
      ready &&
      canWriteStop &&
      live?.stopEnabled === true &&
      sessionStopCapabilityAllows(live, capabilities, selected, provider) &&
      live.turnId
    ),
  };
}

export function sessionTurnReadiness(
  access: Access | undefined,
  live: Live | undefined,
  controlReady: boolean,
  online: boolean,
  mutation: SessionMutation,
) {
  return {
    ready: controlReady && online && (!mutation || mutation === "send"),
    sendReady: (controlReady || hostAdmitsManagedSend(access, live)) && online && !mutation,
  };
}

export function hostAdmitsManagedSend(access: Access | undefined, live: Live | undefined) {
  return (
    (access?.sendAdmissionVersion ?? 0) >= 1 &&
    live?.executionMode === "claude-managed" &&
    (live.sendAdmissionVersion ?? 0) >= 1
  );
}

// Managed Claude opens the native turn with the request UUID. A direct ack
// can omit the native message ID, so require the matching live turn itself.
export function admittedSendTurn(
  ack: Extract<ControlReceipt, { found: true; sessionId: string }>["ack"],
  sent: Live,
  requestId: string,
  stillCurrent: () => boolean,
) {
  if (
    !sent.runtimeBootId ||
    ack?.accepted !== true ||
    ack.completed !== false ||
    !("controlOutcome" in ack) ||
    ack.controlOutcome !== "accepted" ||
    ack.requestId !== requestId ||
    ack.sessionId !== sent.sessionId ||
    !("runtimeBootId" in ack) ||
    ack.runtimeBootId !== sent.runtimeBootId ||
    ack.queuedSubmission ||
    ack.status === "queued" ||
    (ack.nativeMessageId !== undefined && ack.nativeMessageId !== requestId)
  )
    return;
  return (state: Live) =>
    state.sessionId === sent.sessionId &&
    state.runtimeBootId === sent.runtimeBootId &&
    state.executionMode === sent.executionMode &&
    state.turnId === requestId &&
    (state.sendAdmissionVersion ?? 0) >= 1 &&
    Number.isSafeInteger(state.revision) &&
    state.revision > sent.revision &&
    state.status === "running" &&
    state.sendEnabled === false &&
    !state.ownershipReason &&
    (state.executionLocation == null || state.executionLocation === "agentkib") &&
    !state.cancelling &&
    !state.reconciliation &&
    (state.execution == null || state.execution.owner === "agentkib") &&
    stillCurrent();
}

export function steerTurnEnded(previous: Live, next: Live | undefined, turnId?: string) {
  return (
    !!turnId &&
    previous.turnId === turnId &&
    previous.status === "running" &&
    next?.status === "idle" &&
    next.sessionId === previous.sessionId &&
    next.executionMode === previous.executionMode &&
    next.runtimeBootId === previous.runtimeBootId &&
    next.revision >= previous.revision
  );
}

/** Older hosts reject stale steer requests without the specific end-of-turn reason. */
export function steerRefusalEndsTurn(
  action: SessionAction,
  error: Pick<ApiError, "code" | "reason"> | undefined,
  previous: Live,
  next: Live | undefined,
  turnId?: string,
) {
  if (action !== "steer" || !error) return false;
  if (error.code === REMOTE_ERROR_CODES.turnEnded || error.reason === REMOTE_ERROR_CODES.turnEnded)
    return true;
  return (
    !error.reason &&
    (error.code === REMOTE_ERROR_CODES.staleState ||
      error.code === REMOTE_ERROR_CODES.turnUnavailable ||
      error.code === REMOTE_ERROR_CODES.controlPreflightRejected ||
      error.code === REMOTE_ERROR_CODES.capabilityUnavailable) &&
    steerTurnEnded(previous, next, turnId)
  );
}

export function sameModelSendState(previous: Live, current: Live) {
  return (
    previous.sessionId === current.sessionId &&
    previous.runtimeBootId === current.runtimeBootId &&
    previous.executionMode === current.executionMode &&
    previous.execution?.owner === current.execution?.owner &&
    previous.connectionGeneration === current.connectionGeneration &&
    previous.executionLocation === current.executionLocation &&
    previous.ownershipReason === current.ownershipReason &&
    previous.status === current.status &&
    previous.turnId === current.turnId
  );
}

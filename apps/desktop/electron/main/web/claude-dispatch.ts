import type { LocalRuntimeTraceLockHolder } from "@agentkib/backend/local-runtime-trace";
import { webControlLock } from "./web-control-state";
import {
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  REMOTE_FEATURE_VERSIONS,
  type ClaudeSendPhase,
} from "@agentkib/runtime-protocol";
import { RuntimeRequestError } from "../runtime-host";
import { canSendWithWorkspaceResume } from "./codex-workspace-resume";
import { sendAdmissionRefusal } from "./continuation-reason";
import { HttpError } from "./http-error";
import type { HostSessionRequest } from "./service";
import { once, type EventEmitter } from "node:events";

export const CLAUDE_SEND_ADMISSION_PHASES = "claude-send-admission-phases";
export const WEB_ADMISSION_RELEASED = "admission-released";
const ADMISSION_EVENT_WAIT_MS = 750;
const ADMISSION_REENTRY_MS = 5_000;

type WebAdmissionReentry = {
  holder: LocalRuntimeTraceLockHolder;
  requestId: string;
  deadline: number;
  signal: AbortSignal;
  priority: "front";
};

export async function waitForWebAdmission(take: () => boolean, events: EventEmitter) {
  const deadline = AbortSignal.timeout(ADMISSION_EVENT_WAIT_MS);
  while (!deadline.aborted) {
    if (take()) return true;
    try {
      await once(events, WEB_ADMISSION_RELEASED, { signal: deadline });
    } catch (error) {
      if (deadline.aborted) return false;
      throw error;
    }
  }
  return false;
}

export function reserveWebTurn(
  active: Map<string, LocalRuntimeTraceLockHolder>,
  sessionId: string | undefined,
  operation: string,
  gate: { signal?: AbortSignal } & (
    | {
        held(): boolean;
        set(holder?: LocalRuntimeTraceLockHolder): void;
        events: EventEmitter;
      }
    | {
        releaseInitial(): void;
        acquireUser(input: WebAdmissionReentry): Promise<(() => void) | undefined>;
      }
  ),
) {
  const holder = webControlLock(operation);
  let releaseGlobal: (() => void) | undefined;
  if ("releaseInitial" in gate) releaseGlobal = () => gate.releaseInitial();
  else {
    gate.set(holder);
    releaseGlobal = () => gate.set();
  }
  if (sessionId) active.set(sessionId, holder);
  const closed = new AbortController();
  const signal = gate.signal ? AbortSignal.any([closed.signal, gate.signal]) : closed.signal;
  const isOpen = () => !signal.aborted;
  const yieldGlobal = () => {
    const release = releaseGlobal;
    releaseGlobal = undefined;
    release?.();
  };
  return {
    yieldGlobal,
    isOpen,
    resumeGlobal: async (requestId: string) => {
      if (!isOpen()) return false;
      if (!("acquireUser" in gate))
        return waitForWebAdmission(() => {
          if (!isOpen() || gate.held()) return false;
          gate.set(webControlLock(operation));
          releaseGlobal = () => gate.set();
          return true;
        }, gate.events);
      const deadline = Date.now() + ADMISSION_REENTRY_MS;
      const waiting = AbortSignal.any([signal, AbortSignal.timeout(ADMISSION_REENTRY_MS)]);
      const release = await gate.acquireUser({
        holder: webControlLock(operation),
        requestId,
        deadline,
        signal: waiting,
        priority: "front",
      });
      if (!release) return false;
      if (waiting.aborted || Date.now() >= deadline) {
        release();
        return false;
      }
      releaseGlobal = release;
      return true;
    },
    release: () => {
      if (closed.signal.aborted) return;
      closed.abort();
      if (sessionId) active.delete(sessionId);
      yieldGlobal();
    },
  };
}

export function unsettledClaudeSend(
  params: Record<string, unknown>,
  reason: string = REMOTE_ERROR_CODES.sendAdmissionUnsettled,
) {
  return {
    accepted: false,
    completed: false,
    controlOutcome: "not-dispatched",
    requestId: params.requestId,
    sessionId: params.sessionId,
    runtimeBootId: params.runtimeBootId,
    reason,
    error: reason,
  };
}

export function claudeSendAccess(scopeRuntime?: () => { capabilities: string[] } | undefined) {
  return !scopeRuntime || scopeRuntime()?.capabilities.includes("claude-send-admission-v1")
    ? { sendAdmissionVersion: REMOTE_FEATURE_VERSIONS.sendAdmissionVersion }
    : {};
}

export function assertLegacySendPreflight(
  snapshot: Parameters<typeof canSendWithWorkspaceResume>[0],
  semantic: boolean,
  workspaceResume?: HostSessionRequest["host"]["workspaceResume"],
) {
  if (semantic && !workspaceResume) return;
  if ((snapshot as { activity?: unknown }).activity === "compacting")
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.sessionCompacting);
  if (!canSendWithWorkspaceResume(snapshot, workspaceResume))
    throw new HttpError(409, ...sendAdmissionRefusal(snapshot));
}

export function usesClaudeSendAdmission(
  operation: unknown,
  snapshot: {
    executionMode?: unknown;
    sendAdmissionVersion?: unknown;
  },
): boolean {
  return (
    operation === "send" &&
    snapshot.executionMode === "claude-managed" &&
    typeof snapshot.sendAdmissionVersion === "number" &&
    snapshot.sendAdmissionVersion >= 1
  );
}

export function carryClaudeSendAdmission(
  params: Record<string, unknown>,
  snapshot: {
    executionMode?: unknown;
    sendAdmission?: unknown;
    sendAdmissionVersion?: unknown;
    sendClaimSequence?: unknown;
  },
) {
  if (usesClaudeSendAdmission(params.operation, snapshot)) {
    if (typeof snapshot.sendClaimSequence === "number")
      params.sendClaimSequence = snapshot.sendClaimSequence;
    return;
  }
  // Legacy runtime snapshots omit sendAdmission and keep exact revision checks.
  if (
    params.operation === "send" &&
    snapshot.executionMode === "claude-managed" &&
    typeof snapshot.sendAdmission === "string" &&
    /^[a-f0-9]{64}$/.test(snapshot.sendAdmission)
  )
    params.sendAdmission = snapshot.sendAdmission;
}

// The same reservation set is shared by local and remote routes. Only a stop
// for this session may bypass an admitted semantic send's host reservation.
const waitingClaudeSends = new WeakMap<
  Map<string, LocalRuntimeTraceLockHolder>,
  Map<string, symbol>
>();

export function stopDuringClaudeSend(
  active: Map<string, LocalRuntimeTraceLockHolder>,
  operation: string,
  sessionId?: string,
) {
  return (
    operation === "stop" && !!sessionId && waitingClaudeSends.get(active)?.has(sessionId) === true
  );
}

export function trackWaitingClaudeSend(
  active: Map<string, LocalRuntimeTraceLockHolder>,
  sessionId?: string,
): () => void {
  if (!sessionId) return () => undefined;
  const waiting = waitingClaudeSends.get(active) ?? new Map<string, symbol>();
  const marker = Symbol();
  waiting.set(sessionId, marker);
  waitingClaudeSends.set(active, waiting);
  return () => {
    if (waiting.get(sessionId) === marker) waiting.delete(sessionId);
  };
}

export function requestSessionThroughHost(
  invoke: (params: HostSessionRequest) => Promise<unknown>,
  params: unknown,
  {
    target,
    restrictCodexNativePolicy,
    approvalAudit,
    workspaceResume,
    claudeSendPhase,
    standaloneDelete,
  }: Omit<HostSessionRequest["host"], "request" | "restrictCodexNativePolicy"> & {
    restrictCodexNativePolicy: boolean;
  },
) {
  const { terminalDisplay, catalogDisplay, catalogProof, ...request } = params as Record<
    string,
    unknown
  >;
  return requestSessionWithTerminalDisplay(invoke, terminalDisplay, {
    host: {
      request,
      ...(catalogDisplay === true && { catalogDisplay: true }),
      ...(catalogProof === true && { catalogProof: true }),
      ...(target ? { target } : {}),
      ...(restrictCodexNativePolicy ? { restrictCodexNativePolicy: true } : {}),
      ...(approvalAudit ? { approvalAudit } : {}),
      ...(workspaceResume ? { workspaceResume } : {}),
      ...(claudeSendPhase ? { claudeSendPhase } : {}),
      ...(standaloneDelete ? { standaloneDelete } : {}),
    },
  });
}

export function requestSessionWithoutHost(
  options: {
    managedRequest?: (params: unknown) => Promise<unknown>;
    claudeManagedRequest?: (params: unknown) => Promise<unknown>;
    sessionProviderRequest?: (params: unknown) => Promise<unknown>;
    runtimeRequest?: (params: unknown) => Promise<unknown>;
  },
  params: unknown,
  target: HostSessionRequest["host"]["target"],
): Promise<unknown> {
  const {
    terminalDisplay: _display,
    catalogDisplay: _catalogDisplay,
    catalogProof: _catalogProof,
    ...request
  } = params as Record<string, unknown>;
  const native = { codex: options.managedRequest, "claude-code": options.claudeManagedRequest };
  const dispatch = target
    ? native[target]
    : request.operation === "provider-options" || request.operation === "provider-create"
      ? (options.sessionProviderRequest ?? options.runtimeRequest)
      : options.runtimeRequest;
  return dispatch?.(request) ?? Promise.reject(new Error(REMOTE_ERROR_CODES.runtimeUnavailable));
}

export function requestSessionWithTerminalDisplay(
  invoke: (params: HostSessionRequest) => Promise<unknown>,
  terminalDisplay: unknown,
  input: HostSessionRequest,
): Promise<unknown> {
  if (terminalDisplay !== true || input.host.request.operation !== "live") return invoke(input);
  return invoke({ host: { ...input.host, terminalDisplay: true } }).catch((error: unknown) => {
    // Same-version legacy runtimes can reject the display field before the read.
    if (
      error instanceof RuntimeRequestError &&
      error.code === REMOTE_ERROR_CONTRACT.rpcInvalidParams.ipc.rpcCode &&
      error.message.includes('"terminalDisplay"')
    )
      return invoke(input);
    throw error;
  });
}

export function settingsWriteStateRequest(
  sessionId: string,
  executionMode: unknown,
  body: Record<string, unknown>,
) {
  const request = { operation: "settings-state", sessionId };
  const changesModelSettings = body.model !== undefined || typeof body.effort === "string";
  return executionMode === "claude-managed" && changesModelSettings
    ? { ...request, refreshModelCatalog: true }
    : request;
}

// These runtime errors can be raised before any native command is claimed.
const PRE_DISPATCH_ERRORS = new Set([
  "web-busy",
  "stale-Claude-revision",
  "session-busy",
  "session-managed-by-another-runtime",
  "session-already-bridged",
  "claude-bridge-disconnected",
  "claude-follower-attachments-unavailable",
  "unverified-session-identity",
]);

const terminalForeground = REMOTE_ERROR_CONTRACT.claudeTerminalForegroundUnconfirmed;

export function terminalHandoverRefusal(reason: unknown) {
  if (reason === terminalForeground.code || reason === REMOTE_ERROR_CODES.claudeTerminalExitRefused)
    return reason;
}

function preDispatchReason(error: unknown, operation: unknown): string | undefined {
  if (!(error instanceof RuntimeRequestError)) return;
  if (operation === "handover-terminal") {
    const data = error.data;
    if (
      error.code === terminalForeground.ipc.rpcCode &&
      data &&
      typeof data === "object" &&
      "detail" in data &&
      data.detail === terminalForeground.ipc.detail
    )
      return terminalForeground.code;
    return;
  }
  if (
    error.code === -32000 &&
    (PRE_DISPATCH_ERRORS.has(error.message) ||
      (operation === "release" && error.message === REMOTE_ERROR_CODES.controlOutcomeUnconfirmed))
  )
    return error.message;
}

export async function dispatchSemanticClaudeSend(
  params: Record<string, unknown>,
  slot: ReturnType<typeof reserveWebTurn>,
  options: {
    wait?: () => Promise<unknown>;
    dispatch(phase?: Exclude<ClaudeSendPhase, "wait">): Promise<unknown>;
    validate(): string | void | Promise<string | void>;
  },
) {
  if (!options.wait) return options.dispatch();
  slot.yieldGlobal();
  const prepared = await options.wait();
  if (
    typeof prepared !== "object" ||
    !prepared ||
    !("ready" in prepared) ||
    prepared.ready !== true
  )
    return prepared;
  if (!("grant" in prepared) || typeof prepared.grant !== "string")
    return unsettledClaudeSend(params);
  if (typeof params.requestId !== "string" || !(await slot.resumeGlobal(params.requestId)))
    return unsettledClaudeSend(params);
  const refusal = await options.validate();
  if (refusal || !slot.isOpen()) return unsettledClaudeSend(params, refusal || undefined);
  return options.dispatch({ grant: prepared.grant });
}

/** A preflight rejection describes this attempt, not necessarily the original request. */
export async function dispatchClaude(
  invoke: (params: unknown) => Promise<unknown>,
  receipt: (params: { requestId: string; deviceId: string }) => Promise<unknown>,
  params: Record<string, unknown>,
): Promise<unknown> {
  try {
    return await invoke(params);
  } catch (error) {
    const reason = preDispatchReason(error, params.operation);
    if (!reason) throw error;
    if (typeof params.requestId !== "string" || typeof params.deviceId !== "string") throw error;
    // The authoritative ledger must also have no claim for this request. A
    // repeat attempt rejected at preflight cannot override an execution it found.
    const prior = await receipt({ requestId: params.requestId, deviceId: params.deviceId });
    if (
      !prior ||
      typeof prior !== "object" ||
      !("found" in prior) ||
      prior.found !== false ||
      !("requestId" in prior) ||
      prior.requestId !== params.requestId
    )
      throw error;
    return {
      accepted: false,
      completed: false,
      controlOutcome: "not-dispatched",
      requestId: params.requestId,
      sessionId: params.sessionId,
      runtimeBootId: params.runtimeBootId,
      reason,
      error: reason,
    };
  }
}

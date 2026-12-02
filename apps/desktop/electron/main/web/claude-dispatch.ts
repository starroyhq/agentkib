import { REMOTE_ERROR_CODES, REMOTE_ERROR_CONTRACT } from "@agentkib/runtime-protocol";
import { RuntimeRequestError } from "../runtime-host";
import type { HostSessionRequest } from "./service";

export function carryClaudeSendAdmission(
  params: Record<string, unknown>,
  snapshot: { executionMode?: unknown; sendAdmission?: unknown },
) {
  // Legacy runtime snapshots omit sendAdmission and keep exact revision checks.
  if (
    params.operation === "send" &&
    snapshot.executionMode === "claude-managed" &&
    typeof snapshot.sendAdmission === "string" &&
    /^[a-f0-9]{64}$/.test(snapshot.sendAdmission)
  )
    params.sendAdmission = snapshot.sendAdmission;
}

export function requestSessionThroughHost(
  invoke: (params: HostSessionRequest) => Promise<unknown>,
  params: unknown,
  {
    target,
    restrictCodexNativePolicy,
    approvalAudit,
    workspaceResume,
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

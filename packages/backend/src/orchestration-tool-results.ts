import {
  controlRequestFingerprint,
  currentWorkerAdmissionFingerprint,
  withWorkerSendTrace,
} from "./control-delivery-trace";
import { withSessionLockEvidence, type SessionLockEvidence } from "./session-lock-evidence";
import {
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES as codes,
  parseRemoteErrorCode,
  type RemoteErrorCode,
} from "@agentkib/runtime-protocol";
import { readControlReceipt } from "./control-receipt";
import { recordLocalRuntimeTrace } from "./local-runtime-activity";
import { isTraceWorkerWrite, LOCAL_RUNTIME_TRACE_WORKER_METHOD } from "./local-runtime-trace";
import {
  addLeadRecord,
  discardWorkerTaskTitle,
  type LaneAgent,
  type LeadRegistry,
} from "./orchestration-registry";
import type { EndpointResult } from "./orchestration-endpoint";
import type { WorkerWorkspaceIdentity } from "./orchestration/worker-workspace-identity";
import type { LaneHost } from "./orchestration-service";
import { workerToolReadOnly } from "./orchestration-tools";
import { isObject } from "./orchestration-worker-state";
import { ProjectAgentCommandRefusal } from "./project-agent-refusal";
import { WorkerDispatchAdmissionRefusal } from "./orchestration/worker-send-admission";
import { LeadCallerAbandonedError } from "./orchestration/lead-caller-abandoned";
import {
  matchesWorkerControlReceipt,
  observeWorkerControlReceipt,
  workerReceiptVerdict,
} from "./orchestration/worker-dispatch-ledger";

type WorkerControlOutcome = "accepted" | "not-dispatched" | "unknown";
type Response = {
  accepted: boolean;
  requestId?: string;
  controlOutcome: WorkerControlOutcome;
  outcome?: "unknown";
  unknownSince?: number;
  reason?: RemoteErrorCode;
  reasonDetail?: RemoteErrorCode;
};
type ControlRequest = {
  operation: string;
  sessionId: string;
  requestId: string;
  deviceId: string;
  workspaceId?: string;
  runtimeBootId?: unknown;
  agent?: LaneAgent;
  leadId?: string;
  laneId?: string;
  source?: "worker-send" | "host-forwarded";
};

export type WorkerStopResult = Omit<Response, "controlOutcome"> & {
  controlOutcome?: WorkerControlOutcome;
  cancelled?: true;
  dismissed?: true;
  rpcReason?: RemoteErrorCode;
};

export function workerToolReason(value: unknown): RemoteErrorCode | undefined {
  return parseRemoteErrorCode(value instanceof Error ? value.message : value);
}

export function traceWorkerFailure(
  stage: "worker-live-read" | "worker-history-read" | "worker-turn-scan" | "worker-bookkeeping",
  started: number,
  reason: RemoteErrorCode,
  identity?: WorkerWorkspaceIdentity,
): void {
  recordLocalRuntimeTrace({
    kind: "request",
    method: LOCAL_RUNTIME_TRACE_WORKER_METHOD,
    durationMs: performance.now() - started,
    stage,
    outcome: "failed",
    reason,
    ...(identity && {
      session: identity.sessionId,
      workspaceId: identity.workspaceId,
      ...(identity.registeredPath !== undefined && {
        registeredPathIdentity: identity.registeredPath,
      }),
      ...(identity.nativeCwd !== undefined && { nativeCwdIdentity: identity.nativeCwd }),
      ...(identity.launchRevision !== undefined && { launchRevision: identity.launchRevision }),
      ...(identity.runtimeBootId !== undefined && { runtimeBootId: identity.runtimeBootId }),
    }),
  });
}

function traceWorkerControl(
  operation: string,
  stage: "worker-control" | "worker-transport",
  started: number,
  result: EndpointResult,
  evidence?: SessionLockEvidence,
  requestId?: unknown,
): void {
  let body: unknown;
  try {
    body = JSON.parse(result.text);
  } catch {
    // An unexpected reply cannot establish whether a write took effect.
  }
  const ack = isObject(body) ? body : {};
  const reason = workerToolReason(ack.reasonDetail) ?? workerToolReason(ack.reason);
  const lockDecision =
    reason === codes.sessionOpenElsewhere ||
    reason === codes.sessionUnavailable ||
    (reason === codes.workerNotControllable && evidence !== undefined)
      ? evidence
      : undefined;
  const requestFingerprint =
    currentWorkerAdmissionFingerprint() ??
    (lockDecision
      ? (controlRequestFingerprint(ack.requestId) ?? controlRequestFingerprint(requestId))
      : undefined);
  const trace = {
    kind: "request" as const,
    method: LOCAL_RUNTIME_TRACE_WORKER_METHOD,
    operation,
    durationMs: performance.now() - started,
    stage,
    ...(lockDecision && { decisionStage: lockDecision.stage }),
    ...(lockDecision && "facts" in lockDecision && { lock: lockDecision.facts }),
    ...(requestFingerprint && { requestFingerprint }),
  };
  if (ack.controlOutcome === "unknown" || ack.outcome === "unknown") {
    recordLocalRuntimeTrace({
      ...trace,
      outcome: "unknown",
      reason: reason ?? codes.controlOutcomeUnconfirmed,
    });
  } else if (ack.controlOutcome === "not-dispatched") {
    recordLocalRuntimeTrace({
      ...trace,
      outcome: "refused",
      reason: reason ?? codes.requestFailed,
    });
  } else if (ack.accepted === true) {
    recordLocalRuntimeTrace({ ...trace, outcome: "accepted" });
  } else {
    recordLocalRuntimeTrace({
      ...trace,
      outcome: "unknown",
      reason: codes.controlOutcomeUnconfirmed,
    });
  }
}

export async function observeWorkerTool(
  name: string,
  input: Record<string, unknown>,
  call: () => Promise<EndpointResult>,
): Promise<EndpointResult> {
  if (!isTraceWorkerWrite(name) || workerToolReadOnly(name, input)) return call();
  const observe = () => observeWorkerControl(name, call, input.requestId);
  return name === "worker_send" ? withWorkerSendTrace(observe) : observe();
}

export async function observeWorkerControl(
  operation: string,
  call: () => Promise<EndpointResult>,
  requestId?: unknown,
): Promise<EndpointResult> {
  const started = performance.now();
  return withSessionLockEvidence(async (read) => {
    const result = await call();
    traceWorkerControl(operation, "worker-control", started, result, read(), requestId);
    return result;
  });
}

export function workerToolTransportFailure(
  name: string,
  input: Record<string, unknown>,
  started: number,
  phase: "not-dispatched" | "unknown",
  notDispatchedReason: RemoteErrorCode = codes.leadUnavailable,
): EndpointResult {
  const readOnly = workerToolReadOnly(name, input);
  const result =
    phase === "not-dispatched"
      ? workerRefusal(notDispatchedReason)
      : readOnly
        ? workerRefusal(codes.workerProbeFailed)
        : workerRefusal(codes.controlOutcomeUnconfirmed, { outcome: "unknown" });
  if (isTraceWorkerWrite(name) && !readOnly)
    traceWorkerControl(name, "worker-transport", started, result);
  return result;
}

export function preserveWorkerOutcome<T>(record: () => T): T | undefined {
  const started = performance.now();
  try {
    return record();
  } catch {
    traceWorkerFailure("worker-bookkeeping", started, codes.workerControlRecordFailed);
  }
}

export async function readWorkerState(
  lanes: Pick<LaneHost, "live" | "observe">,
  sessionId: string,
  intent?: "supervision" | "send",
) {
  const started = performance.now();
  try {
    const live = await (intent === "supervision"
      ? (lanes.observe?.(sessionId) ?? lanes.live(sessionId))
      : intent === "send"
        ? lanes.live(sessionId, intent)
        : lanes.live(sessionId));
    return isObject(live) ? { live } : { live: null, reason: codes.workerStateUnavailable };
  } catch (error) {
    const reason = workerToolReason(error) ?? codes.workerProbeFailed;
    traceWorkerFailure("worker-live-read", started, reason);
    return { live: null, reason };
  }
}

export function workerRefusal(
  value: unknown,
  details: Record<string, unknown> = {},
): EndpointResult {
  const unknown = details.outcome === "unknown";
  return {
    isError: true,
    text: JSON.stringify({
      ...details,
      accepted: false,
      reason:
        workerToolReason(value) ??
        (unknown ? codes.controlOutcomeUnconfirmed : codes.requestFailed),
      controlOutcome: unknown
        ? REMOTE_CONTROL_OUTCOMES.unknown
        : REMOTE_CONTROL_OUTCOMES.notDispatched,
    }),
  };
}

export function workerCallRefusal(error: unknown): EndpointResult {
  return error instanceof ProjectAgentCommandRefusal && error.rpcReason
    ? workerRefusal(error.rpcReason, { reasonDetail: workerToolReason(error) })
    : workerRefusal(error);
}

export async function workerDecisionResult(
  registry: LeadRegistry,
  leadId: string,
  laneId: string,
  request: ControlRequest & { operation: "approve" | "answer"; decision?: unknown },
  dispatch: () => Promise<unknown>,
): Promise<EndpointResult> {
  const { result } = await workerControl(registry.dataDir, request, dispatch);
  recordWorkerControl(
    registry,
    leadId,
    laneId,
    request.operation,
    request.requestId,
    result.accepted ? String(request.decision ?? "answered") : result.controlOutcome,
  );
  return workerControlText(result);
}

export function workerControlUnavailable(reasonDetail?: RemoteErrorCode): EndpointResult {
  return workerRefusal(codes.workerNotControllable, { reasonDetail });
}

export function workerControlResult(
  dataDir: string,
  request: ControlRequest,
  reply: unknown,
): Response {
  const ack = isObject(reply) ? reply : {};
  let phase: WorkerControlOutcome;
  let reason =
    workerToolReason(ack.error) ?? workerToolReason(ack.reason) ?? workerToolReason(reply);
  let reasonDetail = workerToolReason(ack.reasonDetail);
  if (ack.controlOutcome === REMOTE_CONTROL_OUTCOMES.unknown || ack.outcome === "unknown") {
    phase = REMOTE_CONTROL_OUTCOMES.unknown;
  } else if (
    ack.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched ||
    // Only ordinary sends have a fresh host-generated number at this boundary.
    (reply instanceof WorkerDispatchAdmissionRefusal &&
      request.source === "worker-send" &&
      controlRequestFingerprint(request.requestId) !== undefined)
  ) {
    phase = REMOTE_CONTROL_OUTCOMES.notDispatched;
  } else if (ack.accepted === true) {
    phase = "accepted";
  } else {
    phase = REMOTE_CONTROL_OUTCOMES.unknown;
    try {
      const snapshot = request.workspaceId
        ? observeWorkerControlReceipt(dataDir, { ...request, workspaceId: request.workspaceId })
        : undefined;
      const receipt = request.workspaceId
        ? snapshot?.receipt
        : readControlReceipt(dataDir, { requestId: request.requestId, deviceId: request.deviceId });
      const recorded = request.workspaceId ? snapshot?.dispatch : null;
      if (matchesWorkerControlReceipt(receipt, request, [request.operation], recorded)) {
        phase = workerReceiptVerdict(receipt, request, recorded);
        if (phase !== "unknown" && isObject(receipt.ack))
          reason =
            workerToolReason(receipt.ack.error) ?? workerToolReason(receipt.ack.reason) ?? reason;
        if (phase !== "unknown" && isObject(receipt.ack))
          reasonDetail = workerToolReason(receipt.ack.reasonDetail);
      }
    } catch {
      // A missing or unreadable receipt cannot prove that the original call was refused.
    }
  }
  const accepted = phase === "accepted";
  const unknown = phase === REMOTE_CONTROL_OUTCOMES.unknown;
  return {
    accepted,
    requestId: request.requestId,
    controlOutcome: phase,
    ...(unknown ? { outcome: "unknown" as const } : {}),
    ...(request.operation === "send" &&
      phase === REMOTE_CONTROL_OUTCOMES.notDispatched &&
      reasonDetail && { reasonDetail }),
    ...(!accepted
      ? { reason: reason ?? (unknown ? codes.controlOutcomeUnconfirmed : codes.requestFailed) }
      : {}),
  };
}

export function workerControlText(
  result: Response,
  fields?: Record<string, unknown>,
): EndpointResult {
  const missingReason = !result.accepted && !result.reason && !fields?.reason;
  const defaultReason =
    result.controlOutcome === "unknown" ? codes.controlOutcomeUnconfirmed : codes.requestFailed;
  return {
    text: JSON.stringify({ ...result, ...fields, ...(missingReason && { reason: defaultReason }) }),
    isError: !result.accepted,
  };
}

export function workerStopRefusal(
  reason: RemoteErrorCode,
  rpcReason: RemoteErrorCode,
  delegated: boolean,
): WorkerStopResult {
  return delegated
    ? { accepted: false, reason: rpcReason, ...(reason !== rpcReason && { reasonDetail: reason }) }
    : { accepted: false, reason, ...(reason !== rpcReason && { rpcReason }) };
}

export function workerStopCancellationUnknown(
  requestId: string,
  result: { error: unknown } | "dismissed",
  delegated: boolean,
): WorkerStopResult {
  if (result !== "dismissed" && result.error instanceof LeadCallerAbandonedError)
    throw result.error;
  const dismissed = result === "dismissed";
  return {
    // Removing the queued item cannot settle the original native send.
    accepted: dismissed,
    ...(dismissed && { dismissed }),
    requestId,
    controlOutcome: "unknown",
    outcome: "unknown",
    reason: codes.controlOutcomeUnconfirmed,
    ...(!delegated &&
      !dismissed && {
        rpcReason: workerToolReason(result.error) ?? codes.projectAgentFailed,
      }),
  };
}

export function workerStopPanelResult(raw: unknown, result: Response, delegated: boolean) {
  if (delegated || result.accepted) return result;
  const reportedReason = workerToolReason(
    raw instanceof Error ? raw.message : isObject(raw) ? raw.reason : undefined,
  );
  // This pre-dispatch refusal was unregistered in the original panel IPC.
  const legacyPanelStopReason =
    reportedReason === codes.sessionRunnerUnavailable ? codes.projectAgentFailed : reportedReason;
  const rpcReason =
    isObject(raw) && raw.controlOutcome === "unknown"
      ? codes.controlOutcomeUnconfirmed
      : (legacyPanelStopReason ?? codes.projectAgentFailed);
  return rpcReason === result.reason ? result : { ...result, rpcReason };
}

export async function workerControl(
  dataDir: string,
  request: ControlRequest,
  call: () => Promise<unknown>,
) {
  let raw: unknown;
  try {
    raw = await call();
  } catch (error) {
    raw = error;
  }
  return { raw, result: workerControlResult(dataDir, request, raw) };
}

export function recordWorkerControl(
  registry: LeadRegistry,
  leadId: string,
  laneId: string,
  operation: Parameters<typeof addLeadRecord>[1],
  requestId: string,
  outcome: WorkerControlOutcome | string,
): boolean {
  const recorded = preserveWorkerOutcome(() => {
    registry.update(leadId, (current) => {
      if (
        (operation === "send" && outcome === "not-dispatched") ||
        (operation === "stop" && outcome === "cancelled")
      )
        discardWorkerTaskTitle(current, laneId, requestId);
      addLeadRecord(
        current,
        operation,
        laneId,
        requestId,
        outcome === "not-dispatched" ? "refused" : outcome,
      );
    });
    return true;
  });
  return recorded ?? false;
}

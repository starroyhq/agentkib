import { randomUUID as readRequestId } from "node:crypto";
import {
  currentReadRefusal,
  deliverStagedRead,
  discardStagedRead,
  handoffReadOnce,
  hasReadRefusal,
  hasStagedRead,
  stagedReadResponse,
  readHandoffStarted,
  type ReadDeliveryDestination,
} from "./read-delivery";
import {
  beginSendScopeAdmission,
  readExpectedSendScope,
  replayPinnedSend,
  type SendScopeAdmission,
} from "./send-scope-admission";
import { traceHostControlReceived, traceHostReceipt, WebRequestTrace } from "./request-trace";
import {
  CONVERSATION_PROTOCOL_VERSION,
  SESSION_OUTCOME_GRACE_MS,
  REMOTE_CAPABILITIES,
  REMOTE_CONTROL_OUTCOMES,
  parseRemoteErrorCode,
  queueEditIsCrossDevice,
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  REMOTE_HEADERS,
  REMOTE_ROUTE,
  REMOTE_ROUTE_BASE,
  REMOTE_ROUTE_PREFIXES,
  isProjectAgentProtectedResumeControlOperation,
  type SessionApprovalAuditContext,
  type ClaudeSendPhase,
} from "@agentkib/runtime-protocol";
import { ArtifactError } from "./artifacts";
import { AttachmentError } from "./attachments";
import {
  CLAUDE_SEND_ADMISSION_PHASES,
  dispatchSemanticClaudeSend,
  reserveWebTurn,
  stopDuringClaudeSend,
  trackWaitingClaudeSend,
} from "./claude-dispatch";
import {
  isFinishedReceipt,
  type ObservedControlReceipt,
  type OutcomeReceipt,
} from "./control-receipt-observation";
import {
  invalidateHostSchedule,
  type ClaudeScheduledSession,
  type ScheduleInvalidationSource,
} from "./claude-scheduler";
import { CLAUDE_LOCAL_OWNER, isLocalClaudeRead, localClaudeRequest } from "./local-claude";
import { supportsProjectAgentResumeGuard } from "./project-agent-resume-authorization";
import { workspaceResumeConfirmation } from "./codex-workspace-resume";
import { HttpError, WebAdmissionBusyError } from "./http-error";
import type { WorkspaceFileLease } from "./workspace-file-scope";
import { codexPermission, isCodexMode } from "./session-capability-projection";
import {
  LocalConversationResponse,
  managedActionInputHash,
  responseControlOutcome,
  isConversationPath,
  isHistoryReadConversationPath,
  type ConversationRequest,
} from "./conversation-transport";
import { shadowCurrentDecision } from "./session-scope-shadow-http";
import { projectLocalStreamEvent, snapshotField } from "./catalog-stream";
import type { SessionStreamEvent, SessionSubscription } from "../../generated/runtime-protocol";
import { rememberRequest } from "./web-control-state";
import type { SessionTarget } from "./service-types";
import { startPreview, fileWorkspaces } from "./server-lifecycle";
import {
  codexScope,
  sessionScope,
  lanCodexScopeAllowed,
  queueScope,
  recordExpiredApproval,
  readApprovalEvidence,
  assertHistoryScope,
  resolveHistoryInput,
  replayHistoryRequest,
} from "./session-history";
import type { WebAccessService } from "./service";

export function setSharedRuntimePrimary(svc: WebAccessService, primary: boolean): void {
  svc.sharedRuntimePrimary = primary;
  svc.scheduler?.setSharedRuntimePrimary(primary);
}

export async function localClaude(svc: WebAccessService, input: unknown): Promise<unknown> {
  if (!svc.claudeSessionRequest || !svc.options.receiptRequest)
    throw new Error("runtime_unavailable");
  if (
    input &&
    typeof input === "object" &&
    "operation" in input &&
    ["files", "file-text", "file-preview"].includes(String(input.operation))
  ) {
    const body = input as Record<string, unknown>;
    const sessionId = svc.field(body.sessionId);
    const lease = await svc.workspaceFileLease();
    const { scope } = await svc.localArtifactScope(sessionId, lease);
    await startPreview(svc, true);
    const artifacts = svc.desktopArtifacts;
    if (!artifacts) throw new Error(REMOTE_ERROR_CODES.previewUnavailable);
    if (body.operation === "files") {
      const result = await artifacts.list(
        scope,
        body.directoryId === undefined ? undefined : svc.field(body.directoryId),
        lease,
      );
      if (lease) await lease.confirm();
      return result;
    }
    if (body.operation === "file-text") {
      const result = await artifacts.readText(
        scope,
        svc.field(body.artifactId),
        svc.field(body.revision),
        lease,
      );
      if (lease) await lease.confirm();
      return result;
    }
    return artifacts.issueTicket(
      scope,
      {
        artifactId: svc.field(body.artifactId),
        expectedRevision: svc.field(body.revision),
        download: body.download === true,
      },
      lease,
    );
  }
  const body = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const operation = String(body.operation);
  if (
    isProjectAgentProtectedResumeControlOperation(operation) &&
    !supportsProjectAgentResumeGuard(svc)
  )
    return { error: REMOTE_ERROR_CODES.capabilityUnavailable };
  const mutation = ["create", "release", "reconcile", "send", "stop", "approve", "answer"].includes(
    operation,
  );
  const sessionId = typeof body.sessionId === "string" ? body.sessionId : undefined;
  const requestId = typeof body.requestId === "string" ? body.requestId : undefined;
  if (mutation) traceHostControlReceived(svc, "desktop-local", operation, requestId);
  let sendScope: SendScopeAdmission;
  let expectedSendScope: ReturnType<typeof readExpectedSendScope>;
  if ((operation === "send" && requestId) || Object.hasOwn(body, "expectedSendScope")) {
    const control = { priorUncertain: false };
    try {
      expectedSendScope = readExpectedSendScope(operation, body);
      const prior = requestId
        ? await svc.controlReceipt(requestId, CLAUDE_LOCAL_OWNER, control)
        : undefined;
      const pinned = await replayPinnedSend(
        svc,
        "desktop-local",
        "send",
        operation,
        body,
        expectedSendScope,
        prior,
        control,
      );
      if (pinned) return pinned.ack;
      sendScope = beginSendScopeAdmission(svc, "desktop-local", "send", expectedSendScope);
      if (
        prior?.found === true &&
        (body.historyReferences !== undefined || prior.historyInputHash)
      ) {
        await codexScope(svc, svc.field(body.sessionId), "desktop-local", false);
        const replay = replayHistoryRequest(prior, body, operation, control);
        if (replay !== undefined) return replay;
      }
    } catch (error) {
      return {
        accepted: false,
        completed: false,
        requestId,
        controlOutcome: control.priorUncertain
          ? REMOTE_CONTROL_OUTCOMES.unknown
          : REMOTE_CONTROL_OUTCOMES.notDispatched,
        error: error instanceof Error ? error.message : REMOTE_ERROR_CODES.invalidRequest,
        ...(error instanceof HttpError && error.reason && { reason: error.reason }),
      };
    }
  }
  const reserve = mutation && !stopDuringClaudeSend(svc.active, operation, sessionId);
  if (reserve && (svc.admission || (sessionId && svc.active.has(sessionId)))) {
    const trace =
      svc.options.traceRequest && new WebRequestTrace(operation, svc.options.traceRequest);
    const control = { priorUncertain: true };
    if (requestId) {
      control.priorUncertain = svc.requests.has(requestId);
      try {
        await svc.controlReceipt(requestId, CLAUDE_LOCAL_OWNER, control);
      } catch {
        control.priorUncertain = true;
      }
    }
    const reply = {
      accepted: false,
      completed: false,
      requestId,
      controlOutcome: control.priorUncertain
        ? REMOTE_CONTROL_OUTCOMES.unknown
        : REMOTE_CONTROL_OUTCOMES.notDispatched,
      error: svc.admission ? REMOTE_ERROR_CODES.operationBusy : REMOTE_ERROR_CODES.outcomeUnknown,
    };
    if (reply.error === REMOTE_ERROR_CODES.operationBusy)
      trace?.respond(409, reply, false, undefined, svc.admissionHolder);
    return reply;
  }
  const slot = reserve ? reserveTurnAdmission(svc, operation, sessionId) : undefined;
  const boot = svc.bootId;
  let dispatched = false;
  let released = false;
  let approvalAudit: SessionApprovalAuditContext | undefined =
    svc.options.sessionRequest && (operation === "approve" || operation === "answer")
      ? { source: { kind: "desktop", deviceId: CLAUDE_LOCAL_OWNER } }
      : undefined;
  const invoke = (target: SessionTarget | undefined, params: unknown, semanticSend?: true) => {
    const value = params as Record<string, unknown>;
    const dispatching = mutation && value.operation === operation;
    const dispatch = (phase?: Exclude<ClaudeSendPhase, "wait">) => {
      const scope = dispatching ? sendScope?.claim() : undefined;
      const workspaceResume =
        value.operation === operation
          ? workspaceResumeConfirmation(body, operation, true)
          : undefined;
      if (dispatching) {
        dispatched = true;
        if (requestId) rememberRequest(svc.requests, requestId);
        if (sessionId && requestId && operation !== "reconcile") {
          trackOutcome(svc, "desktop-local", codexPermission(operation), {
            sessionId,
            requestId,
            operation,
            deviceId: CLAUDE_LOCAL_OWNER,
            ...(expectedSendScope && { workspaceId: expectedSendScope.workspaceId }),
          });
        }
      } else if (!mutation && svc.admission && !isLocalClaudeRead(body))
        throw new WebAdmissionBusyError(svc.admissionHolder);
      return svc.requestSession(params, target, false, dispatching ? approvalAudit : undefined, {
        claudeSendPhase: phase,
        workspaceResume,
        scope,
      });
    };
    return semanticSend
      ? sendThroughAdmission(
          svc,
          value,
          slot!,
          dispatch,
          () => (boot !== svc.bootId ? REMOTE_ERROR_CODES.staleBoot : undefined),
          sendScope,
        )
      : dispatch();
  };
  try {
    const result = await localClaudeRequest(
      {
        requireManagedStop: operation === "stop" && !reserve,
        prepareSendScope:
          sendScope &&
          ((live) => {
            sendScope?.snapshot(live);
            return { expectedSendScope, publicInputHash: managedActionInputHash(operation, body) };
          }),
        managed: (params, semanticSend) => invoke("claude-code", params, semanticSend),
        runtime: (params) => invoke(undefined, params),
        approvalEvidence: async (snapshot, params) => {
          if (approvalAudit)
            approvalAudit = {
              ...approvalAudit,
              ...(await readApprovalEvidence(svc, snapshot, params)),
            };
        },
        expiredApproval: (snapshot, params) => {
          if (approvalAudit) void recordExpiredApproval(svc, approvalAudit, snapshot, params);
        },
        receipt: svc.options.receiptRequest,
        interactionDecisions: svc.interactionDecisions,
        sawDispatch: (id) => svc.requests.has(id),
        attachments: svc.attachmentStore,
        history: async (body) => {
          const history = await resolveHistoryInput(svc, body, "desktop-local", "send");
          return {
            ...history,
            validate: () => assertHistoryScope(svc, "desktop-local", history.scopeKey),
          };
        },
      },
      input,
    );
    if (operation === "receipt") traceHostReceipt(svc.options.traceRequest, requestId, result);
    if (result && typeof result === "object") {
      const value = result as Record<string, unknown>;
      if (
        !dispatched &&
        mutation &&
        value.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched &&
        sessionId &&
        !!requestId &&
        svc.requests.has(requestId)
      )
        return { ...value, controlOutcome: REMOTE_CONTROL_OUTCOMES.unknown };
      const settledSession =
        sessionId ?? (typeof value.sessionId === "string" ? value.sessionId : undefined);
      const acknowledged =
        value.requestId === requestId &&
        (operation === "receipt" && requestId
          ? isFinishedReceipt(
              value as OutcomeReceipt,
              svc.receiptObservation.get(requestId),
              requestId,
              CLAUDE_LOCAL_OWNER,
            )
          : value.accepted === true ||
            value.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched);
      released = operation === "release" && dispatched && acknowledged && value.accepted === true;
      if (operation === "reconcile" && settledSession && value.reconciled === true) {
        svc.receiptObservation.wakeSession(settledSession);
      } else if (
        settledSession &&
        acknowledged &&
        requestId &&
        (mutation || !svc.active.has(settledSession))
      ) {
        settleOutcome(svc, settledSession, requestId);
      }
    }
    return result;
  } catch (error) {
    if (!sendScope || !(error instanceof HttpError)) throw error;
    return {
      accepted: false,
      completed: false,
      requestId,
      sessionId,
      controlOutcome: dispatched
        ? REMOTE_CONTROL_OUTCOMES.unknown
        : REMOTE_CONTROL_OUTCOMES.notDispatched,
      error: error.code,
      ...(error.reason && { reason: error.reason }),
    };
  } finally {
    slot?.release();
    if (mutation) {
      notifyControlChanged(svc, sessionId ?? "");
      if (released && sessionId) svc.scheduler?.sessionReleased(sessionId);
    }
  }
}

export async function localArtifactScope(
  svc: WebAccessService,
  sessionId: string,
  view?: WorkspaceFileLease | "verified",
) {
  const session = await svc.catalogSession(sessionId);
  if (session?.agent !== "claude-code") throw new Error(REMOTE_ERROR_CODES.workspaceNotAuthorized);
  const { workspace_id: workspaceId } = session;
  const root = (await fileWorkspaces(svc, view)).find((row) => row.id === workspaceId)?.path;
  if (!root) throw new Error(REMOTE_ERROR_CODES.workspaceNotAuthorized);
  return { scope: { deviceId: CLAUDE_LOCAL_OWNER, sessionId, workspaceId }, root };
}

function isLocalScheduledDevice(svc: WebAccessService, deviceId: string) {
  return deviceId === svc.localDevice.id || deviceId === CLAUDE_LOCAL_OWNER;
}

function scheduledDeviceHash(svc: WebAccessService, deviceId: string) {
  // Local queue items keep their original owner ID, but both use desktop authorization.
  return isLocalScheduledDevice(svc, deviceId)
    ? "desktop-local"
    : svc.credentials.find((credential) => credential.device.id === deviceId)?.hash;
}

export function ownsScheduledDevice(
  svc: WebAccessService,
  deviceId: string,
  agent?: ClaudeScheduledSession["agent"],
) {
  if (svc.disposed || (svc.options.mode === "lan" && agent !== "codex")) return false;
  if (isLocalScheduledDevice(svc, deviceId))
    return svc.options.mode !== "lan" && svc.sharedRuntimePrimary !== false;
  if (!svc.server) return false;
  return (
    !svc.expiringDeviceIds.has(deviceId) &&
    svc.credentials.some((credential) => credential.device.id === deviceId)
  );
}

export async function authorizeScheduledWork(
  svc: WebAccessService,
  session: ClaudeScheduledSession,
) {
  svc.checkCredentialExpiry();
  const work = session.next;
  if (session.agent === "codex") {
    if (!work || !svc.options.verifiedCodex || !ownsScheduledDevice(svc, work.deviceId, "codex"))
      throw new Error("scheduled-control-unavailable");
    const hash = scheduledDeviceHash(svc, work.deviceId);
    if (!hash) throw new Error("scheduled-device-unavailable");
    svc.grant(hash, REMOTE_CAPABILITIES.device.send);
    if (svc.options.mode !== "lan") svc.grant(hash, REMOTE_CAPABILITIES.device.advancedControl);
    if (work.requiresAttachments) svc.grant(hash, REMOTE_CAPABILITIES.device.attachments);
    if ((await queueScope(svc, session.sessionId, hash)) !== session.workspaceId)
      throw new Error(REMOTE_ERROR_CODES.workspaceNotAuthorized);
    svc.checkCredentialExpiry();
    if (!ownsScheduledDevice(svc, work.deviceId, "codex"))
      throw new Error("scheduled-control-unavailable");
    const current = svc.grant(hash, REMOTE_CAPABILITIES.device.send);
    if (svc.options.mode !== "lan") svc.grant(hash, REMOTE_CAPABILITIES.device.advancedControl);
    if (work.requiresAttachments) svc.grant(hash, REMOTE_CAPABILITIES.device.attachments);
    if (!svc.controlsEnabled(session.sessionId, current))
      throw new Error(REMOTE_ERROR_CODES.controlUnavailable);
    return { restrictNativePolicy: !svc.isFullAccess(current) };
  }
  const antigravity = session.agent === "antigravity";
  const verified = {
    devin: svc.options.verifiedDevinManaged,
    antigravity:
      svc.options.verifiedAntigravityManaged && !svc.options.disabledSessionProviders?.antigravity,
    "deepseek-harness": svc.options.verifiedDshFollower,
    claude: svc.options.verifiedClaudeManaged,
  }[session.agent ?? "claude"];
  if (!work || !verified || !ownsScheduledDevice(svc, work.deviceId))
    throw new Error("scheduled-control-unavailable");
  const hash = scheduledDeviceHash(svc, work.deviceId);
  if (!hash) throw new Error("scheduled-device-unavailable");
  const device = svc.grant(hash, REMOTE_CAPABILITIES.device.send);
  svc.grant(hash, REMOTE_CAPABILITIES.device.advancedControl);
  if (work.kind === "goal") svc.fullAccess(hash);
  if (work.requiresAttachments) {
    svc.grant(hash, REMOTE_CAPABILITIES.device.attachments);
    if (work.originDeviceId && work.originDeviceId !== work.deviceId)
      throw new Error("attachment-owner-changed");
  }
  if (!(await svc.workspaceAllowed(session.workspaceId, device)))
    throw new Error(REMOTE_ERROR_CODES.workspaceNotAuthorized);
  svc.checkCredentialExpiry();
  if (!ownsScheduledDevice(svc, work.deviceId)) throw new Error("scheduled-control-unavailable");
  const current = svc.grant(hash, REMOTE_CAPABILITIES.device.send);
  svc.grant(hash, REMOTE_CAPABILITIES.device.advancedControl);
  if (work.kind === "goal") svc.fullAccess(hash);
  if (work.requiresAttachments) svc.grant(hash, REMOTE_CAPABILITIES.device.attachments);
  if (!svc.controlsEnabled(session.sessionId, current))
    throw new Error(REMOTE_ERROR_CODES.controlUnavailable);
  if (antigravity)
    return {
      restrictNativePolicy:
        !svc.isFullAccess(current) || queueEditIsCrossDevice(work.editedByDeviceId, work.deviceId),
    };
}

export function invalidateScheduledDevice(
  svc: WebAccessService,
  deviceId: string,
  source: ScheduleInvalidationSource,
) {
  return invalidateHostSchedule(svc.scheduler, svc.claudeSessionRequest, deviceId, source);
}

type LocalReadResponse = { status: number; body: unknown };

export type LocalReadDelivery = ReadDeliveryDestination & {
  handoff(response: LocalReadResponse): void;
};

export function localRequest(
  svc: WebAccessService,
  path: string,
  body?: unknown,
  upload?: Uint8Array,
  readSignal?: AbortSignal,
  destination?: LocalReadDelivery,
): Promise<LocalReadResponse> {
  return new Promise((resolve, reject) => {
    void localRequestResponse(svc, path, body, upload, readSignal, destination, resolve).then(
      resolve,
      reject,
    );
  });
}

async function localRequestResponse(
  svc: WebAccessService,
  path: string,
  body: unknown,
  upload: Uint8Array | undefined,
  readSignal: AbortSignal | undefined,
  destination: LocalReadDelivery | undefined,
  settle: (response: LocalReadResponse) => void,
): Promise<LocalReadResponse> {
  if (!path.startsWith("/")) path = `/${path}`;
  if (svc.options.mode === "lan" || !isConversationPath(path, body !== undefined || !!upload))
    return {
      status: REMOTE_ERROR_CONTRACT.notFound.http.status,
      body: {
        error: REMOTE_ERROR_CODES.notFound,
        controlOutcome: REMOTE_CONTROL_OUTCOMES.notDispatched,
      },
    };
  const control = { request: false, dispatched: false, priorUncertain: false };
  const res = new LocalConversationResponse();
  const method = body === undefined && !upload ? "GET" : "POST";
  const url = path.startsWith(`${REMOTE_ROUTE_BASE}/`) ? path : `${REMOTE_ROUTE_BASE}${path}`;
  const trace = svc.requestTraces.observe(method, url, res, control);
  const cancelRead = () => {
    if (trace) trace.cancelled = true;
    res.destroy();
  };
  try {
    if (readSignal && (upload || !isHistoryReadConversationPath(path)))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.historyReadRouteRequired);
    if (readSignal?.aborted)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.historyRequestCancelled);
    readSignal?.addEventListener("abort", cancelRead, { once: true });
    if (
      path.includes(REMOTE_ROUTE_PREFIXES.files) ||
      path.includes(REMOTE_ROUTE.artifacts) ||
      path.includes(REMOTE_ROUTE.artifactTickets) ||
      path.includes(REMOTE_ROUTE.diff) ||
      path.includes(REMOTE_ROUTE.codexContextOptions) ||
      path.includes(REMOTE_ROUTE.managedResources)
    )
      await startPreview(svc, true);
    const bytes = upload ?? Buffer.from(body === undefined ? "" : JSON.stringify(body));
    if (upload && upload.byteLength > 25 * 1024 * 1024)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.attachmentTooLarge);
    const req: ConversationRequest = {
      method,
      url,
      headers: {
        host: `127.0.0.1:${svc.config.port}`,
        origin: `http://127.0.0.1:${svc.config.port}`,
        "content-type": "application/json",
        "x-csrf-token": "desktop-local",
        [REMOTE_HEADERS.protocol.toLowerCase()]: String(CONVERSATION_PROTOCOL_VERSION),
      },
      async *[Symbol.asyncIterator]() {
        yield bytes;
      },
    };
    await svc.handle(req, res, control, true);
    if (readSignal?.aborted)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.historyRequestCancelled);
    const response = hasStagedRead(res)
      ? stagedReadResponse(res)
      : { status: res.statusCode, body: res.body };
    if (!hasStagedRead(res)) {
      if (destination) {
        destination.authorize();
        handoffReadOnce(res, () => destination.handoff(response));
      }
      return response;
    }
    return await deliverStagedRead(
      res,
      destination ?? { scope: ["local", readRequestId()], authorize() {} },
      Buffer.from(JSON.stringify(response)),
      () => {
        destination?.handoff(response);
        settle(response);
        return response;
      },
    );
  } catch (failure) {
    if (readHandoffStarted(res)) throw failure;
    try {
      destination?.authorize();
    } catch (error) {
      res.destroy();
      throw error;
    }
    const error = currentReadRefusal(res, failure);
    const known =
      error instanceof HttpError ||
      error instanceof ArtifactError ||
      error instanceof AttachmentError;
    const runtimeUnavailable =
      error instanceof Error &&
      error.message === REMOTE_ERROR_CODES.runtimeUnavailable &&
      !isHistoryReadConversationPath(path);
    const response = {
      status: known ? error.status : 500,
      body: {
        ...(error instanceof HttpError
          ? error.responseBody()
          : {
              error:
                ((known || runtimeUnavailable) && parseRemoteErrorCode(error.message)) ||
                REMOTE_ERROR_CODES.requestFailed,
              ...(error instanceof AttachmentError && error.reason && { reason: error.reason }),
            }),
        ...responseControlOutcome(control),
      },
    };
    if (destination || hasReadRefusal(res)) {
      destination?.authorize();
      handoffReadOnce(res, () => {
        destination?.handoff(response);
        settle(response);
      });
    }
    svc.options.scopeShadow?.complete(res, shadowCurrentDecision(response.status, response.body));
    svc.requestTraces.error(res, error, response.status, response.body);
    return response;
  } finally {
    discardStagedRead(res);
    readSignal?.removeEventListener("abort", cancelRead);
  }
}

export async function localSubscribe(
  svc: WebAccessService,
  sessionId: string,
  afterCursor: string | undefined,
  listener: (event: SessionStreamEvent) => void,
): Promise<SessionSubscription> {
  if (sessionId) svc.field(sessionId);
  if (!svc.options.conversationHub) throw new Error(REMOTE_ERROR_CODES.incompatibleProtocol);
  const platform = svc.options.projectAgentPlatform;
  const project = (event: SessionStreamEvent) => projectLocalStreamEvent(event, platform);
  const subscription = await svc.options.conversationHub.subscribe(
    sessionId,
    afterCursor,
    (event) => listener(project(event)),
  );
  return {
    ...subscription,
    events: subscription.events.map(project),
  };
}

export function onControlChanged(
  svc: WebAccessService,
  listener: (sessionId: string) => void,
): () => void {
  svc.controlEvents.on("changed", listener);
  return () => svc.controlEvents.off("changed", listener);
}

export function notifyControlChanged(svc: WebAccessService, sessionId: string) {
  if (svc.pendingControlNotifications.has(sessionId)) return;
  svc.pendingControlNotifications.add(sessionId);
  // Coalesce promise settlement with response finish. Never mark an active
  // command unknown just because its native state arrived before its reply.
  setImmediate(() => {
    svc.pendingControlNotifications.delete(sessionId);
    svc.controlEvents.emit("changed", sessionId);
  });
}

export function settleOutcome(svc: WebAccessService, sessionId: string, requestId: string) {
  if (svc.receiptObservation.finish(sessionId, requestId)) notifyControlChanged(svc, sessionId);
}

export function releaseDispatch(svc: WebAccessService, sessionId: string, shared: boolean) {
  let ownsReservation = true;
  return () => {
    if (!ownsReservation) return;
    ownsReservation = false;
    svc.active.delete(sessionId);
    if (shared) svc.setAdmissionHolder();
    notifyControlChanged(svc, sessionId);
  };
}

export function reserveTurnAdmission(svc: WebAccessService, operation: string, sessionId?: string) {
  return reserveWebTurn(svc.active, sessionId, operation, {
    held: () => svc.admission,
    set: (holder) => svc.setAdmissionHolder(holder),
    events: svc.controlEvents,
  });
}

export async function sendThroughAdmission(
  svc: WebAccessService,
  params: Record<string, unknown>,
  slot: ReturnType<typeof reserveTurnAdmission>,
  dispatch: (phase?: Exclude<ClaudeSendPhase, "wait">) => Promise<unknown>,
  validate: () => string | void | Promise<string | void>,
  scope?: SendScopeAdmission,
) {
  const finishWaiting = trackWaitingClaudeSend(svc.active, svc.field(params.sessionId));
  // Legacy v1 runtimes wait inside a single request.
  const split =
    svc.options.sessionRequest &&
    svc.options.scopeRuntime?.()?.capabilities.includes(CLAUDE_SEND_ADMISSION_PHASES);
  return dispatchSemanticClaudeSend(params, slot, {
    dispatch,
    validate,
    wait: split
      ? () =>
          svc.runtime(
            params,
            svc.requestSession(params, "claude-code", false, undefined, {
              claudeSendPhase: "wait",
              scope: scope?.claim(),
            }),
          )
      : undefined,
  }).finally(finishWaiting);
}

export function trackOutcome(
  svc: WebAccessService,
  hash: string,
  permission: ReturnType<typeof codexPermission>,
  entry: Omit<ObservedControlReceipt, "createdAt">,
) {
  svc.receiptObservation.observe(
    entry,
    (target) => readTrackedOutcome(svc, hash, permission, target),
    svc,
  );
}

async function readTrackedOutcome(
  svc: WebAccessService,
  hash: string,
  permission: ReturnType<typeof codexPermission>,
  target: ObservedControlReceipt,
): Promise<boolean | "busy"> {
  const { requestId, sessionId, deviceId } = target;
  const current = () => !svc.disposed && svc.receiptObservation.get(requestId) === target;
  const read = svc.options.receiptRequest;
  if (!current()) return true;
  if (!read) return false;
  if (svc.active.has(sessionId)) return "busy";
  const grant = () => svc.grant(hash, permission);
  const device = grant();
  if (device.id !== deviceId && !(device.id === "desktop-local" && deviceId === CLAUDE_LOCAL_OWNER))
    return true;
  const stamp = svc.grantStamp(hash);
  const boot = svc.bootId;
  const receipt = (await svc.runtime({ operation: "receipt" }, read({ requestId, deviceId }))) as
    | OutcomeReceipt
    | undefined;
  if (!receipt || !isFinishedReceipt(receipt, target, requestId, deviceId)) return false;
  const workspaceId = target.workspaceId ?? receipt.workspaceId;
  if (
    workspaceId &&
    !(svc.options.mode === "lan" && isCodexMode(receipt.executionMode)
      ? await lanCodexScopeAllowed(svc, sessionId, workspaceId)
      : await svc.workspaceAllowed(workspaceId, device))
  )
    return false;
  if (!current()) return true;
  if (
    boot !== svc.bootId ||
    grant() !== device ||
    stamp !== svc.grantStamp(hash) ||
    svc.active.has(sessionId)
  )
    return false;
  if (receipt.status === "accepted" && target.deletedUploads) await target.deletedUploads.remove();
  settleOutcome(svc, sessionId, requestId);
  return true;
}

export async function abandonOutcome(
  svc: WebAccessService,
  hash: string,
  body: Record<string, unknown>,
) {
  const device = svc.grant(hash);
  const boot = svc.bootId;
  const readerScope = svc.readerScope();
  const requestId = svc.field(body.requestId, 128);
  const sessionId = svc.field(body.sessionId);
  if (
    !/^[a-f0-9-]{36}$/i.test(requestId) ||
    Object.keys(body).some((key) => key !== "requestId" && key !== "sessionId")
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidInput);
  await sessionScope(svc, sessionId, hash, false);
  const sameAuthority = () =>
    svc.bootId === boot && svc.readerScope() === readerScope && svc.grant(hash) === device;
  if (!sameAuthority())
    throw new HttpError(
      REMOTE_ERROR_CONTRACT.accessChanged.http.overrides.accessRevokedDuringRequest,
      REMOTE_ERROR_CODES.accessChanged,
    );
  const observed = svc.receiptObservation.get(requestId);
  if (
    observed &&
    (observed.sessionId !== sessionId ||
      (observed.deviceId !== device.id &&
        !(device.id === svc.localDevice.id && observed.deviceId === CLAUDE_LOCAL_OWNER)))
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.requestNotAuthorized);
  if (svc.active.has(sessionId)) throw new WebAdmissionBusyError(svc.active.get(sessionId));
  if (observed && Date.now() - observed.createdAt < SESSION_OUTCOME_GRACE_MS)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.outcomeGracePeriod);
  if (svc.options.receiptRequest) {
    const proof = await svc
      .runtime(
        { operation: "receipt" },
        svc.options.receiptRequest({
          requestId,
          deviceId: observed?.deviceId ?? device.id,
        }),
      )
      .catch(() => undefined);
    if (!sameAuthority())
      throw new HttpError(
        REMOTE_ERROR_CONTRACT.accessChanged.http.overrides.accessRevokedDuringRequest,
        REMOTE_ERROR_CODES.accessChanged,
      );
    if (svc.active.has(sessionId)) throw new WebAdmissionBusyError(svc.active.get(sessionId));
    if (
      snapshotField(proof, "found") === true &&
      snapshotField(proof, "requestId") === requestId &&
      snapshotField(proof, "sessionId") === sessionId &&
      (!observed || snapshotField(proof, "operation") === observed.operation) &&
      ["accepted", REMOTE_CONTROL_OUTCOMES.notDispatched].includes(
        String(snapshotField(proof, "status")),
      )
    ) {
      settleOutcome(svc, sessionId, requestId);
      return { abandoned: false };
    }
  }
  // Legacy abandonment only drops receipt observation; the command ID remains consumed.
  rememberRequest(svc.requests, requestId);
  settleOutcome(svc, sessionId, requestId);
  return { abandoned: true };
}

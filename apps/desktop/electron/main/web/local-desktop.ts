import { acquireWebUser } from "./user-admission";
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
import { workspaceResumeConfirmation } from "./codex-workspace-resume";
import { HttpError, WebAdmissionBusyError } from "./http-error";
import type { WorkspaceFileLease } from "./workspace-file-scope";
import { codexPermission, isCodexMode } from "./session-capability-projection";
import {
  LocalConversationResponse,
  responseControlOutcome,
  isConversationPath,
  isHistoryReadConversationPath,
  type ConversationRequest,
} from "./conversation-transport";
import { shadowCurrentDecision } from "./session-scope-shadow-http";
import { snapshotField } from "./catalog-stream";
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

export async function localClaude(
  svc: WebAccessService,
  input: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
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
  const mutation = ["create", "release", "reconcile", "send", "stop", "approve", "answer"].includes(
    operation,
  );
  const sessionId = typeof body.sessionId === "string" ? body.sessionId : undefined;
  const requestId = typeof body.requestId === "string" ? body.requestId : undefined;
  if (mutation) traceHostControlReceived(svc, "desktop-local", operation, requestId);
  if (operation === "send" && requestId) {
    const control = { priorUncertain: false };
    try {
      const prior = await svc.controlReceipt(requestId, CLAUDE_LOCAL_OWNER, control);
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
      };
    }
  }
  const reserve = mutation && !stopDuringClaudeSend(svc.active, operation, sessionId);
  const boot = svc.bootId;
  const control = { priorUncertain: !!requestId && svc.requests.has(requestId) };
  let slot: ReturnType<typeof reserveTurnAdmission> | undefined;
  let permit: Awaited<ReturnType<typeof acquireWebUser>> | undefined;
  if (reserve) {
    try {
      permit = await acquireWebUser(svc, {
        operation,
        sessionId,
        identity: requestId ? { requestId, deviceId: CLAUDE_LOCAL_OWNER } : undefined,
        signal,
        control,
      });
      permit.holder.agent = "claude-code";
      slot = reserveTurnAdmission(svc, operation, sessionId, permit);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      const reply = {
        accepted: false,
        completed: false,
        requestId,
        controlOutcome: control.priorUncertain
          ? REMOTE_CONTROL_OUTCOMES.unknown
          : REMOTE_CONTROL_OUTCOMES.notDispatched,
        error: error.code,
      };
      if (error instanceof WebAdmissionBusyError && svc.options.traceRequest)
        new WebRequestTrace(operation, svc.options.traceRequest).respond(
          409,
          reply,
          false,
          undefined,
          error.lockHolder,
          error.admissionWait,
        );
      return reply;
    }
  }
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
      const workspaceResume =
        value.operation === operation
          ? workspaceResumeConfirmation(body, operation, true)
          : undefined;
      if (dispatching) {
        permit?.ensureConnected();
        if (boot !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
        dispatched = true;
        if (requestId) rememberRequest(svc.requests, requestId);
        if (sessionId && requestId && operation !== "reconcile") {
          trackOutcome(svc, "desktop-local", codexPermission(operation), {
            sessionId,
            requestId,
            operation,
            deviceId: CLAUDE_LOCAL_OWNER,
          });
        }
      } else if (!mutation && svc.admission && !isLocalClaudeRead(body))
        throw new WebAdmissionBusyError(svc.admissionHolder);
      return svc.requestSession(params, target, false, dispatching ? approvalAudit : undefined, {
        claudeSendPhase: phase,
        workspaceResume,
      });
    };
    return semanticSend
      ? sendThroughAdmission(svc, value, slot!, dispatch, () =>
          boot !== svc.bootId ? REMOTE_ERROR_CODES.staleBoot : undefined,
        )
      : dispatch();
  };
  try {
    const result = await localClaudeRequest(
      {
        requireManagedStop: operation === "stop" && !reserve,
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
        receipt: (input) =>
          Promise.resolve(
            svc.admissionState.undispatched.get(input) ?? svc.options.receiptRequest!(input),
          ),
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
  } finally {
    slot?.release();
    permit?.finish();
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

export function ownsScheduledDevice(
  svc: WebAccessService,
  deviceId: string,
  agent?: ClaudeScheduledSession["agent"],
) {
  if (svc.disposed || (svc.options.mode === "lan" && agent !== "codex")) return false;
  if ([svc.localDevice.id, CLAUDE_LOCAL_OWNER].includes(deviceId))
    return svc.sharedRuntimePrimary !== false;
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
    const credential = svc.credentials.find((item) => item.device.id === work.deviceId);
    if (!credential) throw new Error("scheduled-device-unavailable");
    svc.grant(credential.hash, REMOTE_CAPABILITIES.device.send);
    if (svc.options.mode !== "lan")
      svc.grant(credential.hash, REMOTE_CAPABILITIES.device.advancedControl);
    if (work.requiresAttachments)
      svc.grant(credential.hash, REMOTE_CAPABILITIES.device.attachments);
    if ((await queueScope(svc, session.sessionId, credential.hash, true)) !== session.workspaceId)
      throw new Error(REMOTE_ERROR_CODES.workspaceNotAuthorized);
    svc.checkCredentialExpiry();
    if (!ownsScheduledDevice(svc, work.deviceId, "codex"))
      throw new Error("scheduled-control-unavailable");
    const current = svc.grant(credential.hash, REMOTE_CAPABILITIES.device.send);
    if (svc.options.mode !== "lan")
      svc.grant(credential.hash, REMOTE_CAPABILITIES.device.advancedControl);
    if (work.requiresAttachments)
      svc.grant(credential.hash, REMOTE_CAPABILITIES.device.attachments);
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
  const local = [svc.localDevice.id, CLAUDE_LOCAL_OWNER].includes(work.deviceId);
  const hash = local
    ? "desktop-local"
    : svc.credentials.find((c) => c.device.id === work.deviceId)?.hash;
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

export async function localRequest(
  svc: WebAccessService,
  path: string,
  body?: unknown,
  upload?: Uint8Array,
  readSignal?: AbortSignal,
  senderSignal?: AbortSignal,
) {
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
  const disconnect = () => res.destroy();
  try {
    if (readSignal && (upload || !isHistoryReadConversationPath(path)))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.historyReadRouteRequired);
    if (readSignal?.aborted)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.historyRequestCancelled);
    readSignal?.addEventListener("abort", cancelRead, { once: true });
    if (senderSignal?.aborted) disconnect();
    senderSignal?.addEventListener("abort", disconnect, { once: true });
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
    return { status: res.statusCode, body: res.body };
  } catch (error) {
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
        error:
          ((known || runtimeUnavailable) && parseRemoteErrorCode(error.message)) ||
          REMOTE_ERROR_CODES.requestFailed,
        ...((error instanceof HttpError || error instanceof AttachmentError) && error.reason
          ? { reason: error.reason }
          : {}),
        ...responseControlOutcome(control),
      },
    };
    svc.options.scopeShadow?.complete(res, shadowCurrentDecision(response.status, response.body));
    svc.requestTraces.error(res, error, response.status, response.body);
    return response;
  } finally {
    readSignal?.removeEventListener("abort", cancelRead);
    senderSignal?.removeEventListener("abort", disconnect);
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
  return svc.options.conversationHub.subscribe(sessionId, afterCursor, listener);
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

export function releaseDispatch(
  svc: WebAccessService,
  sessionId: string,
  releaseGlobal?: () => void,
) {
  let ownsReservation = true;
  return () => {
    if (!ownsReservation) return;
    ownsReservation = false;
    svc.active.delete(sessionId);
    releaseGlobal?.();
    svc.admissionState.arbiter.advance();
    notifyControlChanged(svc, sessionId);
  };
}

export function reserveTurnAdmission(
  svc: WebAccessService,
  operation: string,
  sessionId: string | undefined,
  permit: Awaited<ReturnType<typeof acquireWebUser>>,
) {
  const arbiter = svc.admissionState.arbiter;
  const slot = reserveWebTurn(svc.active, sessionId, operation, {
    releaseInitial: permit.release,
    signal: permit.signal,
    acquireUser: (input) =>
      arbiter.acquireUser({ ...input, holder: { ...permit.holder, startedAt: Date.now() } }),
  });
  if (sessionId) svc.active.set(sessionId, permit.holder);
  return {
    ...slot,
    release() {
      slot.release();
      arbiter.advance();
    },
  };
}

export async function sendThroughAdmission(
  svc: WebAccessService,
  params: Record<string, unknown>,
  slot: ReturnType<typeof reserveTurnAdmission>,
  dispatch: (phase?: Exclude<ClaudeSendPhase, "wait">) => Promise<unknown>,
  validate: () => string | void | Promise<string | void>,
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

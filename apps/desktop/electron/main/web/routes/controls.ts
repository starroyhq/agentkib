import { isSerialQueueMode } from "@agentkib/backend/session-control-validation";
import {
  approvalRequiresFullCard,
  isProjectAgentProtectedResumeOperation,
  REMOTE_CAPABILITIES,
  REMOTE_CONTROL_OUTCOMES,
  parseRemoteErrorCode,
  sessionTurnInProgress,
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  REMOTE_ROUTE,
  REMOTE_ROUTE_PREFIXES,
  managedAgentOf,
  matchesAcceptedSend,
  sessionMessageFits,
  type ClaudeSendPhase,
  type RemoteErrorCode,
} from "@agentkib/runtime-protocol";
import { LivePreviewError } from "../live-preview";
import {
  dispatchClaude,
  assertLegacySendPreflight,
  carryClaudeSendAdmission,
  stopDuringClaudeSend,
  usesClaudeSendAdmission,
} from "../claude-dispatch";
import {
  expiredInteractionRefusal,
  interactionFor,
  nativeApprovalOffered,
  pendingInteractionRefusal,
  readSessionTurnInput,
  stopRefusal,
  type SessionTurnSnapshot,
} from "../session-control-reasons";
import { workspaceResumeConfirmation } from "../codex-workspace-resume";
import {
  beginSendScopeAdmission,
  readExpectedSendScope,
  replayPinnedSend,
} from "../send-scope-admission";
import { HttpError, WebAdmissionBusyError } from "../http-error";
import { continuationRuntimeRefusal } from "../continuation-reason";
import { replayClaudeAttachments, serialAttachmentResult } from "../claude-attachment-receipts";
import { workspaceFileScope } from "../workspace-file-scope";
import { isCodexMode, serialQueueAttachmentKinds } from "../session-capability-projection";
import { resolvePendingInteractionDecision } from "../pending-interactions";
import {
  isProjectAgentAssignmentControl,
  liveMessageLimitBytes,
  managedActionInputHash,
} from "../conversation-transport";
import { correlatedHandledElsewhere, interactionTarget } from "../interaction-decision-evidence";
import { snapshotField } from "../catalog-stream";
import {
  ATTACHMENT_FORMATS,
  type AttachmentAvailability,
  attachmentInputFormat,
  prepareControlAttachments,
  assertQueueAttachmentGrant,
  assertNoPriorAttachment,
  replayQueuedAttachments,
} from "../session-attachments";
import {
  admitSessionAction,
  projectAgent,
  prepareClaudeSettings,
  manage,
} from "../session-actions";
import { rememberRequest } from "../web-control-state";
import { traceHostControlReceived } from "../request-trace";
import {
  requireConversationProtocol,
  type PostRouteContext,
  type RouteHandler,
} from "../service-types";
import { artifactsFor, fileRoots } from "../server-lifecycle";
import { pushActionSubscription } from "./device";
import {
  notifyControlChanged,
  settleOutcome,
  reserveTurnAdmission,
  sendThroughAdmission,
  trackOutcome,
  abandonOutcome,
} from "../local-desktop";
import { optionalString, resolveContextResources } from "../session-projection";
import {
  codexScope,
  lanCodexScopeAllowed,
  approvalAuditSource,
  recordExpiredApproval,
  readApprovalEvidence,
  recordStaleClientApproval,
  approvalRuleRequest,
  historyTargetScope,
  assertHistoryScope,
  resolveHistoryInput,
  replayHistoryRequest,
  pendingInteractionDescriptions,
} from "../session-history";
import type { WebAccessService } from "../service";

export function matchControlPreflight(
  svc: WebAccessService,
  { res, url, path, hash, body }: PostRouteContext,
): RouteHandler | undefined {
  if (path === REMOTE_ROUTE.abandonRequest)
    return async () => svc.json(res, 200, await abandonOutcome(svc, hash, body));
  if (path === REMOTE_ROUTE.approvalRulesRevoke)
    return () => {
      if (
        url.search ||
        Object.keys(body).some((key) => !["workspaceId", "agent", "ruleId"].includes(key))
      )
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidApprovalRuleRequest);
      const agent = managedAgentOf(body.agent);
      if (!agent) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidAgent);
      return approvalRuleRequest(
        svc,
        res,
        hash,
        body.workspaceId === undefined ? undefined : svc.field(body.workspaceId),
        { agent, ruleId: svc.field(body.ruleId, 128) },
      );
    };
}

export function matchManagedAction(
  svc: WebAccessService,
  { res, control, path, hash, legacyCodex, body, legacyOperation }: PostRouteContext,
): RouteHandler | undefined {
  if (path === REMOTE_ROUTE.managedAction)
    return () => {
      const operation = legacyOperation ?? svc.field(body.operation, 64);
      svc.requestTraces.get(res)?.setOperation(operation);
      return admitSessionAction(svc, res, hash, operation, body, control, !legacyCodex);
    };
}

export async function handleControlPost(
  svc: WebAccessService,
  { req, res, control, url, path, hash, trustedLocal, lan, body }: PostRouteContext,
) {
  if (path === REMOTE_ROUTE.managedSettingsPrepare) {
    requireConversationProtocol(req);
    return prepareClaudeSettings(svc, res, hash, body);
  }
  if (path === REMOTE_ROUTE.managedProjectAgent) {
    const assigning = isProjectAgentAssignmentControl(req.method, path, body.operation);
    if (isProjectAgentProtectedResumeOperation(body.operation)) requireConversationProtocol(req);
    if (control.request && !assigning)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidInput);
    if (assigning) {
      control.request = true;
      if (url.searchParams.getAll("operation").some((hint) => hint !== body.operation))
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidInput);
      requireConversationProtocol(req);
    }
    return projectAgent(svc, res, hash, "POST", body, assigning ? control : undefined);
  }
  // Opens a terminal on this computer for Devin CLI's own login or workspace trust, so only
  // the desktop app itself may ask; remote devices only see the explanation.
  if (path === REMOTE_ROUTE.devinTerminal) {
    if (!trustedLocal || lan) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.ownerRequired);
    const action = body.action === "login" || body.action === "trust" ? body.action : null;
    if (!action) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidInput);
    const params: Record<string, unknown> = { operation: "devin-terminal", action };
    if (action === "trust")
      params.workspaceId =
        body.sessionId !== undefined
          ? await codexScope(svc, svc.field(body.sessionId), hash, false)
          : svc.field(body.workspaceId);
    return svc.json(res, 200, await svc.requestSession(params));
  }
  if (path.startsWith(REMOTE_ROUTE_PREFIXES.managed))
    return manage(
      svc,
      req,
      res,
      hash,
      path.slice(REMOTE_ROUTE_PREFIXES.managed.length),
      body,
      control,
    );
  if (path === REMOTE_ROUTE.artifactTickets) {
    const workspaceId = svc.field(body.workspaceId);
    const device = svc.grant(hash, REMOTE_CAPABILITIES.device.files);
    const lease = await svc.workspaceFileLease(true);
    const roots = await fileRoots(svc, device, lease);
    const scope = workspaceFileScope(device.id, workspaceId, roots);
    svc.grant(hash, REMOTE_CAPABILITIES.device.files);
    const artifacts = artifactsFor(svc, scope.deviceId);
    if (!artifacts) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.previewUnavailable);
    const result = await artifacts.issueTicket(
      scope,
      {
        artifactId: svc.field(body.artifactId),
        ...(body.expectedRevision !== undefined
          ? { expectedRevision: svc.field(body.expectedRevision) }
          : {}),
        download: body.download === true,
      },
      lease,
    );
    svc.grant(hash, REMOTE_CAPABILITIES.device.files);
    return svc.json(res, 200, result);
  }
  if (path === REMOTE_ROUTE.livePreviewTickets) {
    const device = svc.fullAccess(hash, "advancedControl");
    const live = svc.livePreview;
    if (!live) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.previewUnavailable);
    const ticket = await live
      .issue(device.id, { port: body.port, path: body.path, secure: body.secure })
      .catch((error: unknown) => {
        if (error instanceof LivePreviewError)
          throw new HttpError(
            error.status,
            parseRemoteErrorCode(error.code) ?? REMOTE_ERROR_CODES.requestFailed,
          );
        throw error;
      });
    // Access can end while the port is probed; the ticket then dies on first use.
    svc.fullAccess(hash, "advancedControl");
    return svc.json(res, 200, ticket);
  }
  if (
    ![REMOTE_ROUTE.send, REMOTE_ROUTE.stop, REMOTE_ROUTE.approve, REMOTE_ROUTE.answer].some(
      (route) => route === path,
    )
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.notFound);
  const operation = path.slice(1);
  const expectedSendScope = readExpectedSendScope(operation, body);
  if (body.allowQueue !== undefined && (operation !== "send" || body.allowQueue !== true))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidInput);
  const permission = operation === "approve" ? "approve" : "send";
  svc.grant(hash, permission);
  const interactionDecisionId =
    body.interactionDecisionId === undefined
      ? undefined
      : svc.field(body.interactionDecisionId, 512);
  if (
    interactionDecisionId &&
    ((operation !== "approve" && operation !== "answer") ||
      body.decision !== undefined ||
      body.nativeDecision !== undefined)
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidDecision);
  const interactionRuntimeBootId = interactionDecisionId
    ? svc.field(body.interactionRuntimeBootId)
    : undefined;
  const requestId = svc.field(body.requestId, 128);
  if (
    interactionDecisionId &&
    !/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(requestId)
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidInput);
  traceHostControlReceived(svc, hash, operation, requestId, res);
  const pushSubscription =
    body.pushActionToken === undefined ? undefined : pushActionSubscription(svc, hash);
  const pushAction =
    pushSubscription && operation === "approve" && interactionDecisionId
      ? svc.pushApprovalActions.verify(
          svc.grant(hash, permission).id,
          body,
          pushSubscription.updatedAt,
        )
      : undefined;
  if (body.pushActionToken !== undefined && !pushAction)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.pushActionUnavailable);
  const checkPushAction = () => {
    if (!pushAction) return;
    if (pushAction.expiresAt <= Date.now())
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.interactionExpired);
    if (pushActionSubscription(svc, hash) !== pushSubscription)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.pushActionUnavailable);
  };
  const deviceId = svc.grant(hash, permission).id;
  const attachmentStamp = svc.grantStamp(hash);
  const prior = await svc.controlReceipt(requestId, deviceId, control);
  const sessionId = svc.field(body.sessionId);
  const pinnedReplay = await replayPinnedSend(
    svc,
    hash,
    permission,
    operation,
    body,
    expectedSendScope,
    prior,
    control,
  );
  if (pinnedReplay) return svc.json(res, 200, pinnedReplay.ack);
  const sendScope = beginSendScopeAdmission(svc, hash, permission, expectedSendScope);
  const target = interactionTarget(operation, sessionId, body);
  const replayedExpiry = () =>
    target && interactionRuntimeBootId && interactionDecisionId
      ? svc.interactionDecisions.replay(
          target,
          interactionRuntimeBootId,
          requestId,
          deviceId,
          interactionDecisionId,
        )
      : undefined;
  const expired = (
    genericReason: RemoteErrorCode,
    observed: { runtimeBootId?: string; executionMode?: string; providerHandled?: boolean } = {},
  ) => {
    const reason =
      target && interactionRuntimeBootId && interactionDecisionId
        ? svc.interactionDecisions.refuse(
            target,
            interactionRuntimeBootId,
            requestId,
            deviceId,
            interactionDecisionId,
            genericReason,
            observed,
          )
        : genericReason;
    return HttpError.fromContract(REMOTE_ERROR_CONTRACT.interactionExpired, reason);
  };
  const parallelStop = stopDuringClaudeSend(svc.active, operation, sessionId);
  if (svc.isFullAccess(svc.grant(hash))) await codexScope(svc, sessionId, hash, false);
  if (body.historyReferences !== undefined || prior?.historyInputHash)
    await historyTargetScope(svc, sessionId, hash);
  if (!svc.controlsEnabled(sessionId, svc.grant(hash)))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.sessionControlNotAllowed);
  if (body.historyReferences !== undefined && operation !== "send")
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.historyReferencesNotSupported);
  svc.grant(hash, permission);
  if (interactionDecisionId && prior?.found === true) {
    // The acknowledged payload stays on the device-bound receipt endpoint.
    // Never dispatch a second native decision to verify an already used ID.
    const conflict = prior.sessionId !== sessionId || prior.operation !== operation;
    control.priorUncertain = !["accepted", REMOTE_CONTROL_OUTCOMES.notDispatched].includes(
      String(prior.status),
    );
    if (conflict) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.requestIdConflict);
    if (control.priorUncertain) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.outcomeUnknown);
    const priorReason = replayedExpiry();
    if (
      prior.status === REMOTE_CONTROL_OUTCOMES.notDispatched &&
      (priorReason || expiredInteractionRefusal(prior.ack))
    ) {
      const recorded = snapshotField(prior.ack, "reason");
      const reason =
        priorReason ??
        (correlatedHandledElsewhere(prior.ack, requestId, sessionId, prior.runtimeBootId)
          ? REMOTE_ERROR_CODES.interactionHandledElsewhere
          : recorded === REMOTE_ERROR_CODES.interactionNoLongerPending ||
              recorded === REMOTE_ERROR_CODES.interactionNotActionable
            ? recorded
            : REMOTE_ERROR_CODES.interactionStateChanged);
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.interactionExpired, reason);
    }
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.duplicateRequest);
  }
  const priorExpiry = replayedExpiry();
  if (priorExpiry && !control.priorUncertain)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.interactionExpired, priorExpiry);
  checkPushAction();
  const historyReplay = replayHistoryRequest(prior, body, operation, control);
  if (historyReplay !== undefined) return svc.json(res, 200, historyReplay);
  if (body.bootId !== svc.bootId) {
    if (
      svc.options.sessionRequest &&
      typeof body.bootId === "string" &&
      body.bootId.length > 0 &&
      (operation === "approve" || operation === "answer")
    ) {
      const source = approvalAuditSource(
        svc,
        hash,
        svc.grant(hash, permission),
        req.headers["x-agentkib-client"],
      );
      void recordStaleClientApproval(
        svc,
        hash,
        source,
        { ...body, operation, sessionId, requestId },
        permission,
        interactionDecisionId,
      ).catch(() => undefined);
    }
    if (interactionDecisionId) throw expired(REMOTE_ERROR_CODES.interactionStateChanged);
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
  }
  if (operation === "send" && prior?.found === true && isSerialQueueMode(prior.executionMode)) {
    const ack = await replayQueuedAttachments(svc, prior, {
      hash,
      stamp: attachmentStamp,
      deviceId,
      sessionId,
      requestId,
      operation,
      body,
      control,
    });
    if (ack) {
      settleOutcome(svc, sessionId, requestId);
      return svc.json(res, 200, ack);
    }
  }
  // Bridged and managed providers replay a receipted request from their own ledger.
  const receiptedReplay =
    prior?.found === true &&
    prior.sessionId === sessionId &&
    (["claude-managed", "claude-follower", "dsh-follower"].includes(String(prior.executionMode)) ||
      (operation === "send" &&
        prior.operation === "send" &&
        isSerialQueueMode(prior.executionMode) &&
        snapshotField(prior.ack, "status") === "queued"));
  svc.grant(hash, permission);
  if (!receiptedReplay && svc.requests.has(requestId)) {
    control.priorUncertain = true;
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.duplicateRequest);
  }
  if (svc.active.has(sessionId) && !parallelStop)
    throw new WebAdmissionBusyError(svc.active.get(sessionId));
  if (!Number.isSafeInteger(body.expectedRevision) || Number(body.expectedRevision) < 0)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidRevision);
  const params: Record<string, unknown> = {
    operation,
    sessionId,
    requestId,
    deviceId: svc.grant(hash, permission).id,
    expectedRevision: body.expectedRevision,
    experimentalEnabled: true,
    ...(expectedSendScope && {
      expectedSendScope,
      publicInputHash: managedActionInputHash(operation, body),
    }),
  };
  let frozenText = readSessionTurnInput(
    operation,
    body,
    params,
    (value) => svc.field(value),
    () => {
      svc.grant(hash, REMOTE_CAPABILITIES.device.extendedApproval);
    },
    interactionDecisionId,
  );
  let historyScopeKey: string | undefined;
  if (svc.admission && !parallelStop) throw new WebAdmissionBusyError(svc.admissionHolder);
  svc.rate(`control:${hash}`, 30);
  if (!interactionDecisionId && !expectedSendScope) rememberRequest(svc.requests, requestId);
  const slot = parallelStop ? undefined : reserveTurnAdmission(svc, operation, sessionId);
  const boot = svc.bootId;
  let dispatched = false;
  let newlyPinnedDevice: string | undefined;
  try {
    const snapshot = (await svc.runtime({
      operation: "live",
      sessionId,
      experimentalEnabled: true,
    })) as SessionTurnSnapshot;
    svc.grant(hash, permission);
    if (boot !== svc.bootId) {
      if (interactionDecisionId) throw expired(REMOTE_ERROR_CODES.interactionStateChanged);
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
    }
    if (!(await svc.controlsEnabledForSnapshot(sessionId, snapshot, svc.grant(hash))))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.providerControlNotAllowed);
    sendScope?.snapshot(snapshot);
    let approvalAudit =
      svc.options.sessionRequest && (operation === "approve" || operation === "answer")
        ? approvalAuditSource(
            svc,
            hash,
            svc.grant(hash, permission),
            req.headers["x-agentkib-client"],
          )
        : undefined;
    const managedStop = operation === "stop" && snapshot?.executionMode === "claude-managed";
    if (parallelStop && !managedStop)
      throw new WebAdmissionBusyError(svc.active.get(sessionId) ?? svc.admissionHolder);
    const semanticSend = usesClaudeSendAdmission(operation, snapshot);
    const negotiatedQueue =
      operation === "send" &&
      body.allowQueue === true &&
      svc.sendQueueVersion(snapshot.executionMode) === 1;
    const acpQueue = negotiatedQueue && isSerialQueueMode(snapshot.executionMode);
    const serialAttachments = acpQueue && body.attachmentIds !== undefined;
    if (operation === "send" && isSerialQueueMode(snapshot.executionMode))
      await assertNoPriorAttachment(svc, deviceId, sessionId, requestId, control);
    if (
      !snapshot?.runtimeBootId ||
      (interactionRuntimeBootId && snapshot.runtimeBootId !== interactionRuntimeBootId) ||
      (!receiptedReplay &&
        !semanticSend &&
        !(managedStop && Number(body.expectedRevision) < Number(snapshot.revision)) &&
        snapshot.revision !== body.expectedRevision)
    ) {
      if (managedStop && !receiptedReplay) svc.requests.delete(requestId);
      if (approvalAudit && snapshot?.runtimeBootId)
        void recordExpiredApproval(
          svc,
          approvalAudit,
          snapshot,
          params,
          interactionDecisionId
            ? { id: interactionDecisionId, device: svc.grant(hash, permission) }
            : undefined,
        );
      if (interactionDecisionId)
        throw expired(REMOTE_ERROR_CODES.interactionStateChanged, snapshot);
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleState);
    }
    const workspaceResume =
      operation === "send" ? workspaceResumeConfirmation(body, operation, trustedLocal) : undefined;
    if (!receiptedReplay && operation === "send")
      assertLegacySendPreflight(
        snapshot,
        semanticSend || (acpQueue && sessionTurnInProgress(snapshot.status)),
        workspaceResume,
      );
    if (
      !receiptedReplay &&
      operation === "stop" &&
      (snapshot.stopEnabled !== true || snapshot.turnId !== params.turnId)
    ) {
      if (managedStop) svc.requests.delete(requestId);
      throw HttpError.fromContract(
        REMOTE_ERROR_CONTRACT.turnUnavailable,
        stopRefusal(snapshot, params.turnId),
      );
    }
    if (!receiptedReplay && operation === "answer") {
      const question = snapshot.questions?.find(
        (item) =>
          item.requestId === params.questionId &&
          item.turnId === params.turnId &&
          item.supported === true,
      );
      if (!question || !Array.isArray(question.questions) || !question.questions.length) {
        const reason = pendingInteractionRefusal(
          snapshot,
          "questions",
          params.questionId,
          params.turnId,
        );
        if (interactionDecisionId) throw expired(reason, snapshot);
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.questionUnavailable, reason);
      }
      const answers = body.answers as Record<string, string[]>;
      if (
        Object.keys(answers).length !== question.questions.length ||
        new Set(question.questions.map((item) => item.id)).size !== question.questions.length ||
        question.questions.some((item) => {
          const values = Object.hasOwn(answers, item.id) ? answers[item.id] : undefined;
          return (
            !values ||
            (item.multiSelect !== true && values.length !== 1) ||
            !Array.isArray(item.options) ||
            (item.allowCustom !== true &&
              values.some((value) => !item.options.some((option) => option.label === value)))
          );
        })
      )
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidAnswers);
    }
    if (
      permission === "approve" &&
      snapshot.approvals?.find((item) => item.requestId === params.approvalId)
        ?.requiresExtendedApproval === true
    )
      svc.grant(hash, REMOTE_CAPABILITIES.device.extendedApproval);
    const approval =
      operation === "approve"
        ? snapshot.approvals?.find(
            (item) =>
              item.requestId === params.approvalId &&
              item.turnId === params.turnId &&
              item.supported === true,
          )
        : undefined;
    if (!receiptedReplay && pushAction && approvalRequiresFullCard(approval))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.interactionDecisionUnavailable);
    if (!receiptedReplay && interactionDecisionId) {
      const device = svc.grant(hash, permission);
      const descriptions = await pendingInteractionDescriptions(
        svc,
        sessionId,
        snapshot,
        device,
        true,
      );
      if (
        !(await svc.controlsEnabledForSnapshot(sessionId, snapshot, device)) ||
        device !== svc.grant(hash, permission)
      )
        throw new HttpError(
          REMOTE_ERROR_CONTRACT.accessChanged.http.overrides.accessRevokedDuringRequest,
          REMOTE_ERROR_CODES.accessChanged,
        );
      if (boot !== svc.bootId) throw expired(REMOTE_ERROR_CODES.interactionStateChanged);
      const interaction = interactionFor(
        descriptions,
        operation === "approve" ? "approval" : "question",
        operation === "approve" ? params.approvalId : params.questionId,
        params.turnId,
      );
      if (!interaction)
        throw expired(
          operation === "approve"
            ? pendingInteractionRefusal(snapshot, "approvals", params.approvalId, params.turnId)
            : pendingInteractionRefusal(snapshot, "questions", params.questionId, params.turnId),
          snapshot,
        );
      const selected = resolvePendingInteractionDecision(
        interaction,
        approval,
        interactionDecisionId,
      );
      if (!selected?.decision.available)
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.interactionDecisionUnavailable);
      if (selected.nativeDecision !== undefined) {
        svc.grant(hash, REMOTE_CAPABILITIES.device.extendedApproval);
        params.nativeDecision = selected.nativeDecision;
        params.decision = "native";
      } else if (selected.nativeChoice !== undefined) {
        params.decision = selected.nativeChoice;
      }
    }
    if (!receiptedReplay && operation === "approve" && !nativeApprovalOffered(approval, params)) {
      throw HttpError.fromContract(
        REMOTE_ERROR_CONTRACT.approvalUnavailable,
        approval
          ? REMOTE_ERROR_CODES.interactionDecisionUnavailable
          : pendingInteractionRefusal(snapshot, "approvals", params.approvalId, params.turnId),
      );
    }
    if (
      acpQueue &&
      (body.historyReferences !== undefined || body.resourceIds !== undefined) &&
      sessionTurnInProgress(snapshot.status)
    )
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.capabilityUnavailable);
    if (operation === "send" && body.historyReferences !== undefined) {
      const history = await resolveHistoryInput(svc, body, hash, operation);
      frozenText = history.text;
      historyScopeKey = history.scopeKey;
      params.text = frozenText;
      params.historyReferences = history.references;
      params.historyInputHash = history.inputHash;
      if (!history.text.trim() && !(Array.isArray(body.attachmentIds) && body.attachmentIds.length))
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidText);
    }
    const limitBytes = liveMessageLimitBytes(snapshot);
    if (
      operation === "send" &&
      typeof frozenText === "string" &&
      !sessionMessageFits(frozenText, limitBytes)
    )
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidText);
    if (operation === "send" && snapshotField(snapshot, "executionMode") === "dsh-follower")
      params.commandAccess = svc.dshCommandAccess(svc.grant(hash, permission));
    if (
      negotiatedQueue &&
      ((acpQueue && body.historyReferences === undefined && body.resourceIds === undefined) ||
        snapshot.executionMode === "claude-managed" ||
        snapshot.executionMode === "dsh-follower")
    )
      params.allowQueue = true;
    if (operation === "send" && body.attachmentIds !== undefined) {
      const device = svc.grant(hash, REMOTE_CAPABILITIES.device.attachments);
      const workspaceId = await codexScope(svc, sessionId, hash, false);
      const capabilities = (await svc.requestSession({
        operation: "capabilities",
        sessionId,
        experimentalEnabled: true,
      })) as { executionMode?: string; features?: Record<string, AttachmentAvailability> };
      if (!receiptedReplay && capabilities.features?.attachments?.available !== true)
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.attachmentsUnavailable);
      const mode = (snapshot as { executionMode?: string }).executionMode;
      if (receiptedReplay && body.resourceIds === undefined) {
        const previous = await replayClaudeAttachments(svc.attachmentStore, prior, {
          deviceId: device.id,
          sessionId,
          requestId,
          expectedRevision: body.expectedRevision,
          attachmentIds: body.attachmentIds,
          text: String(frozenText ?? ""),
        });
        svc.grant(hash, permission);
        svc.grant(hash, REMOTE_CAPABILITIES.device.attachments);
        if (boot !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
        if (previous) {
          if (previous.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched) {
            control.priorUncertain = false;
            throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.controlPreflightRejected);
          }
          control.priorUncertain = previous.accepted !== true;
          if (previous.accepted !== true)
            throw new HttpError(
              REMOTE_ERROR_CONTRACT.outcomeUnknown.http.overrides.runtimeResponseUnconfirmed,
              REMOTE_ERROR_CODES.outcomeUnknown,
            );
          return svc.json(res, 200, previous);
        }
        if (prior?.executionMode === "claude-follower")
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.requestConflict);
      }
      const format = attachmentInputFormat(
        ATTACHMENT_FORMATS[mode ?? ""],
        capabilities.features?.attachments,
      );
      if (!format) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.attachmentsUnavailable);
      if (
        serialAttachments &&
        capabilities.executionMode !== undefined &&
        capabilities.executionMode !== mode
      )
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleState);
      const queueKinds =
        serialAttachments &&
        svc.supportsQueuedUploads &&
        format === "acp" &&
        capabilities.executionMode === mode &&
        params.allowQueue === true &&
        device.advancedControl === true
          ? serialQueueAttachmentKinds(capabilities.features)
          : undefined;
      if (serialAttachments && !queueKinds) {
        if (sessionTurnInProgress(snapshot.status))
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.attachmentsUnavailable);
        // Compatibility: Older ACP runtimes can send attachments directly but only queue text.
        delete params.allowQueue;
      }
      if (queueKinds) {
        assertQueueAttachmentGrant(svc, hash, deviceId, attachmentStamp);
        if (snapshotField(snapshot, "workspaceId") !== workspaceId)
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
      }
      if (format === "claude-terminal" && snapshotField(snapshot, "workspaceId") !== workspaceId)
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
      const prepared = await prepareControlAttachments(svc, hash, workspaceId, {
        deviceId: device.id,
        sessionId,
        ids: body.attachmentIds,
        text: String(frozenText ?? ""),
        requestId,
        limitBytes,
        format,
        queueKinds,
      });
      params.input = prepared.input;
      newlyPinnedDevice = prepared.newlyPinnedDevice;
      delete params.text;
      svc.grant(hash, REMOTE_CAPABILITIES.device.attachments);
    }
    if (operation === "send" && body.resourceIds !== undefined) {
      svc.fullAccess(hash);
      const capabilities = (await svc.requestSession({
        operation: "capabilities",
        sessionId,
        experimentalEnabled: true,
      })) as { features?: Record<string, { available: boolean }> };
      if (
        capabilities.features?.context?.available !== true &&
        (capabilities.features?.context !== undefined ||
          capabilities.features?.resources?.available !== true)
      )
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.contextUnavailable);
      const resourceRefs =
        (await resolveContextResources(
          svc,
          sessionId,
          hash,
          body.resourceIds,
          Number(body.expectedRevision),
          snapshot.executionMode === "codex-managed"
            ? "codex"
            : snapshot.executionMode === "claude-managed"
              ? "claude-code"
              : undefined,
        )) ?? [];
      const inputRows = Array.isArray(params.input) ? params.input.length : 1;
      if (inputRows > 11 || resourceRefs.length > 32)
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.tooManyInputItems);
      params.resourceRefs = resourceRefs;
    }
    svc.grant(hash, permission);
    if (boot !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
    if (historyScopeKey) await assertHistoryScope(svc, hash, historyScopeKey);
    if (approvalAudit && !receiptedReplay) {
      approvalAudit = {
        ...approvalAudit,
        ...(await readApprovalEvidence(svc, snapshot, params)),
      };
      const current = svc.grant(hash, permission);
      if (boot !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
      if (!(await svc.controlsEnabledForSnapshot(sessionId, snapshot, current)))
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.providerControlNotAllowed);
    }
    if (
      lan &&
      isCodexMode(snapshotField(snapshot, "executionMode")) &&
      !(await lanCodexScopeAllowed(svc, sessionId, String(snapshotField(snapshot, "workspaceId"))))
    )
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
    const device = svc.grant(hash, permission);
    if (
      operation === "send" &&
      svc.scheduler &&
      isCodexMode(snapshotField(snapshot, "executionMode")) &&
      (lan || device.advancedControl === true)
    )
      params.allowOwnerWait = true;
    if (serialAttachments && newlyPinnedDevice)
      assertQueueAttachmentGrant(svc, hash, deviceId, attachmentStamp);
    const restrictCodexNativePolicy = operation === "send" && !svc.isFullAccess(device);
    checkPushAction();
    if (pushAction && (params.nativeDecision !== undefined || approval?.requiresExtendedApproval))
      svc.grant(hash, REMOTE_CAPABILITIES.device.extendedApproval);
    params.runtimeBootId = snapshot.runtimeBootId;
    carryClaudeSendAdmission(params, snapshot);
    const dispatch = async (phase?: Exclude<ClaudeSendPhase, "wait">) => {
      const scope = sendScope?.claim();
      rememberRequest(svc.requests, requestId);
      dispatched = control.dispatched = true;
      svc.requestTraces.get(res)?.markDispatched();
      trackOutcome(svc, hash, permission, {
        sessionId,
        requestId,
        operation,
        deviceId: device.id,
        workspaceId:
          expectedSendScope?.workspaceId ?? optionalString(snapshotField(snapshot, "workspaceId")),
      });
      const claude = ["claude-managed", "claude-follower"].includes(String(snapshot.executionMode));
      const invoke = (value: unknown) =>
        svc.requestSession(
          value,
          phase ? "claude-code" : undefined,
          !claude && restrictCodexNativePolicy,
          approvalAudit,
          { claudeSendPhase: phase, workspaceResume, scope },
        );
      const result = await (claude && svc.options.receiptRequest
        ? dispatchClaude(invoke, svc.options.receiptRequest, params)
        : invoke(params));
      if (!prior?.found)
        svc.interactionDecisions.recordAccepted(target, snapshot, requestId, result);
      return result;
    };
    const stamp = svc.grantStamp(hash);
    const release = () => {
      slot?.release();
      notifyControlChanged(svc, sessionId);
    };
    const pending = (
      semanticSend && slot
        ? sendThroughAdmission(
            svc,
            params,
            slot,
            dispatch,
            async () => {
              const current = svc.grant(hash, permission);
              if (!(await svc.controlsEnabledForSnapshot(sessionId, snapshot, current)))
                throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.providerControlNotAllowed);
              if (historyScopeKey) await assertHistoryScope(svc, hash, historyScopeKey);
              svc.grant(hash, permission);
              if (stamp !== svc.grantStamp(hash))
                throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
            },
            sendScope,
          )
        : dispatch()
    ).finally(release);
    const result = await svc.runtime(params, pending).finally(release);
    const attachmentResult =
      serialAttachments && newlyPinnedDevice
        ? serialAttachmentResult(operation, result, requestId, sessionId, snapshot.runtimeBootId)
        : undefined;
    if (serialAttachments && newlyPinnedDevice && !attachmentResult)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.outcomeUnknown);
    // Runtime admission is not owner dispatch: the bridge rechecks state
    // under its operation lock. Only a correlated definitive rejection can
    // release this fence; timeouts and unrecognized responses stay uncertain.
    if (
      typeof result === "object" &&
      result !== null &&
      "accepted" in result &&
      result.accepted === false &&
      "completed" in result &&
      result.completed === false &&
      "controlOutcome" in result &&
      result.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched &&
      "requestId" in result &&
      result.requestId === requestId &&
      (!("sessionId" in result) || result.sessionId === sessionId) &&
      "runtimeBootId" in result &&
      result.runtimeBootId === snapshot.runtimeBootId &&
      (!serialAttachments || snapshotField(result, "sessionId") === sessionId)
    ) {
      settleOutcome(svc, sessionId, requestId);
      control.dispatched = false;
      control.priorUncertain = false;
      if (newlyPinnedDevice || snapshot.executionMode === "claude-managed")
        await svc.attachmentStore.settleUndispatched(String(params.deviceId), sessionId, requestId);
      svc.grant(hash, permission);
      if (boot !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
      if (interactionDecisionId && expiredInteractionRefusal(result)) {
        svc.requests.delete(requestId);
        throw expired(REMOTE_ERROR_CODES.interactionStateChanged, {
          runtimeBootId: snapshot.runtimeBootId,
          executionMode: snapshot.executionMode,
          providerHandled: correlatedHandledElsewhere(
            result,
            requestId,
            sessionId,
            snapshot.runtimeBootId,
          ),
        });
      }
      throw new HttpError(409, ...continuationRuntimeRefusal(result));
    }
    svc.grant(hash, permission);
    if (boot !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
    if (
      lan &&
      isCodexMode(snapshotField(snapshot, "executionMode")) &&
      !(await lanCodexScopeAllowed(svc, sessionId, String(snapshotField(snapshot, "workspaceId"))))
    )
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
    svc.grant(hash, permission);
    if (
      typeof result !== "object" ||
      result === null ||
      !("accepted" in result) ||
      result.accepted !== true ||
      (operation === "send" &&
        !matchesAcceptedSend(result, {
          requestId,
          sessionId,
          runtimeBootId: snapshot.runtimeBootId,
          workspaceId: snapshotField(snapshot, "workspaceId"),
        }))
    )
      throw new HttpError(
        REMOTE_ERROR_CONTRACT.outcomeUnknown.http.overrides.runtimeResponseUnconfirmed,
        REMOTE_ERROR_CODES.outcomeUnknown,
      );
    if (serialAttachments && newlyPinnedDevice) {
      if (attachmentResult === "direct")
        await svc.attachmentStore.settle(newlyPinnedDevice, sessionId, requestId);
      assertQueueAttachmentGrant(svc, hash, deviceId, attachmentStamp);
    }
    res.once("finish", () => {
      // Node finish confirms the server wrote the response, not that a
      // browser received it. No automatic resend is safe even after this.
      if (
        boot === svc.bootId &&
        !res.destroyed &&
        res.statusCode === 200 &&
        typeof result === "object" &&
        result !== null &&
        "accepted" in result &&
        result.accepted === true
      )
        settleOutcome(svc, sessionId, requestId);
    });
    return svc.json(res, 200, result);
  } finally {
    if (!dispatched && !parallelStop) {
      if (newlyPinnedDevice)
        await svc.attachmentStore.settleUndispatched(newlyPinnedDevice, sessionId, requestId);
      slot?.release();
    }
  }
}

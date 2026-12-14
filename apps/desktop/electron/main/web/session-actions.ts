import {
  antigravityPermissionRequiresFullAccess,
  isAntigravityPermissionMode,
  REMOTE_CAPABILITIES,
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  REMOTE_LEGACY_CODEX,
  REMOTE_MANAGED_ACTION_OPERATIONS,
  REMOTE_PROJECT_AGENT_ASSIGNMENT_CONTRACT,
  SESSION_MESSAGE_LIMITS,
  managedAgentOf,
  sessionProviderCapabilities,
  sessionProviderDeclaration,
  sessionMessageFits,
  type RemoteErrorCode,
  type SessionAttachmentKinds,
} from "@agentkib/runtime-protocol";
import {
  isSerialQueueMode,
  serialQueueRequiresSend,
  validateEmbeddedControl,
  type HostControlValidationCall,
  type HostControlValidationResult,
  type ProviderValidation,
} from "@agentkib/backend/session-control-validation";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import type { AttachmentFormat } from "./attachments";
import {
  dispatchClaude,
  settingsWriteStateRequest,
  terminalHandoverRefusal,
} from "./claude-dispatch";
import {
  projectQueueActionAck,
  refusedReceiptReason,
  queueActionRefusal,
  settingsActionRefusal,
  validateSessionActionSnapshot,
  type SessionActionSnapshot,
} from "./session-control-reasons";
import { requestProjectAgent } from "./project-agent-request";
import { traceHostControlReceived, traceHostQueueAdmission } from "./request-trace";
import { HttpError, WebAdmissionBusyError } from "./http-error";
import { captureDeletedSessionUploads } from "./deleted-session-uploads";
import { continuationPreflightReason } from "./continuation-reason";
import {
  canDeleteOwnerWait,
  codexPermission,
  isCodexMode,
  sessionDeleteRequiresManage,
  type QueueEntry,
} from "./session-capability-projection";
import {
  correlatedControlOutcome,
  dispatchProjectAgentControl,
  liveMessageLimitBytes,
  managedActionInputHash,
  type ConversationRequest,
  type ConversationResponse,
} from "./conversation-transport";
import type { ManagedActionResult } from "@agentkib/web-client";
import { snapshotField } from "./catalog-stream";
import { DEVIN_PERMISSION_MODES } from "./permission-catalog";
import { rememberRequest, webControlLock } from "./web-control-state";
import type { WebDevice, ActionOutcome, ActionAdmission, ActionDispatch } from "./service-types";
import {
  queueEntryHasAttachments,
  codexScope,
  sessionScope,
  queueScope,
  ownerWaitQueue,
  historyWorkspaceAllowed,
  historyAccessScope,
  assertHistoryScope,
  resolveHistoryInput,
  replayHistoryRequest,
  sessionProviderOperation,
} from "./session-history";
import {
  notifyControlChanged,
  settleOutcome,
  releaseDispatch,
  trackOutcome,
} from "./local-desktop";
import { registeredWorkspaces } from "./server-lifecycle";
import { projectSettings, resolveContextResources } from "./session-projection";
import type { WebAccessService } from "./service";

/**
 * The form each executor takes attachments in, by execution mode. Whether a session takes them
 * now is its `attachments` capability; a mode missing here takes none.
 */
export const ATTACHMENT_FORMATS: Readonly<Record<string, AttachmentFormat>> = {
  "codex-managed": "codex",
  "codex-follower": "codex",
  "claude-managed": "claude",
  "claude-follower": "claude-terminal",
  "dsh-follower": "dsh",
  "devin-print": "acp",
  "acp-managed": "acp",
};

export type AttachmentAvailability = {
  available: boolean;
  reason?: string;
  attachmentKinds?: SessionAttachmentKinds;
};

export function attachmentInputFormat(
  format: AttachmentFormat | undefined,
  feature: AttachmentAvailability | undefined,
): AttachmentFormat | undefined {
  return format === "dsh" && feature?.attachmentKinds?.image === false ? "link" : format;
}

function settingsNeedFullAccess(body: Record<string, unknown>, acpManaged: boolean): boolean {
  return (
    body.serviceTierId !== undefined ||
    body.policyId !== undefined ||
    body.mode === null ||
    body.restoreDefaults !== undefined ||
    body.resourceIds !== undefined ||
    (acpManaged &&
      isAntigravityPermissionMode(body.permissionMode) &&
      antigravityPermissionRequiresFullAccess(body.permissionMode))
  );
}

export async function admitSessionAction(
  svc: WebAccessService,
  res: ConversationResponse,
  hash: string,
  operation: string,
  body: Record<string, unknown>,
  control: ActionOutcome,
  generic = false,
) {
  const actions = generic ? REMOTE_MANAGED_ACTION_OPERATIONS : REMOTE_LEGACY_CODEX.postOperations;
  if (!actions.includes(operation)) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.notFound);
  // queue-add accepts the declaration at this boundary; its runtime request is projected below.
  if (body.allowQueue !== undefined && (operation !== "queue-add" || body.allowQueue !== true))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidInput);
  const opensPicker = operation === "open-model-picker";
  const settingsControl = operation === "settings" || opensPicker;
  if (
    opensPicker &&
    Object.keys(body).some(
      (field) =>
        !["operation", "agent", "bootId", "expectedRevision", "sessionId", "requestId"].includes(
          field,
        ),
    )
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidInput);
  const lanQueueDelete = svc.options.mode === "lan" && !generic && operation === "queue-delete";
  if (svc.options.mode === "lan" && !lanQueueDelete)
    throw new HttpError(
      REMOTE_ERROR_CONTRACT.capabilityUnavailable.http.overrides.routeDenied,
      REMOTE_ERROR_CODES.capabilityUnavailable,
    );
  if (operation === "adopt-terminal" && hash !== "desktop-local")
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.ownerRequired);
  if (operation === "handover-terminal") {
    if (
      body.handoffConfirmed !== true ||
      Object.keys(body).some(
        (key) =>
          ![
            "operation",
            "agent",
            "sessionId",
            "requestId",
            "expectedRevision",
            "bootId",
            "turnId",
            "handoffConfirmed",
          ].includes(key),
      )
    )
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidInput);
    svc.grant(hash, REMOTE_CAPABILITIES.device.send);
  }
  const permission = lanQueueDelete ? "send" : codexPermission(operation);
  const device = svc.grant(hash, permission);
  if (operation.startsWith("goal-")) svc.fullAccess(hash);
  if (operation === "fork") svc.grant(hash, REMOTE_CAPABILITIES.device.organize);
  const sessionId = svc.field(body.sessionId);
  if (lanQueueDelete) await queueScope(svc, sessionId, hash);
  else if (!generic || svc.isFullAccess(device)) await codexScope(svc, sessionId, hash, !generic);
  if (!svc.controlsEnabled(sessionId, device))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.sessionControlNotAllowed);

  if (operation === "inspect") return inspectSessionAction(svc, res, hash, sessionId, device);

  const requestId = svc.field(body.requestId, 128);
  if (!/^[a-f0-9-]{36}$/i.test(requestId))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidRequestId);
  traceHostControlReceived(svc, hash, operation, requestId, res);
  if (body.historyReferences !== undefined && !["steer", "queue-add"].includes(operation))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.historyReferencesNotSupported);
  const replay = await readSessionActionReceipt(svc, {
    hash,
    operation,
    body,
    control,
    permission,
    sessionId,
    requestId,
    opensPicker,
    generic,
  });
  if ("ack" in replay) return svc.json(res, 200, projectQueueActionAck(replay.ack));
  if (body.bootId !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
  if (
    operation !== "resume" &&
    (!Number.isSafeInteger(body.expectedRevision) || Number(body.expectedRevision) < 0)
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidRevision);
  if (svc.requests.has(requestId)) {
    control.priorUncertain = true;
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.outcomeUnknown);
  }
  if (svc.admission || svc.active.has(sessionId))
    throw new WebAdmissionBusyError(svc.admissionHolder ?? svc.active.get(sessionId));
  let workspaceId: string;
  if (lanQueueDelete) workspaceId = await queueScope(svc, sessionId, hash);
  else {
    const scope = await sessionScope(svc, sessionId, hash, !generic);
    workspaceId = scope.workspace_id;
    // A capability read can probe ACP before settings-state. Use the catalog identity here.
    if (
      operation === "settings" &&
      sessionProviderDeclaration(scope.agent)?.connection?.kind === "acp"
    ) {
      if (settingsNeedFullAccess(body, true)) svc.fullAccess(hash, "settings");
      else svc.grant(hash, permission);
    }
  }
  let removeDeletedUploads: ActionAdmission["removeDeletedUploads"];
  if (operation === "delete") {
    // The upload store can wait on a streaming upload. Reserve Web admission only afterwards.
    const grantStamp = svc.grantStamp(hash);
    const captured = await captureDeletedSessionUploads(svc.attachmentStore, sessionId);
    if (captured === "timed-out") {
      control.priorUncertain ||= svc.requests.has(requestId);
      throw HttpError.fromContract(
        control.priorUncertain
          ? REMOTE_ERROR_CONTRACT.outcomeUnknown
          : REMOTE_ERROR_CONTRACT.operationBusy,
      );
    }
    removeDeletedUploads = captured;
    if ((await codexScope(svc, sessionId, hash, !generic)) !== workspaceId)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
    const current = svc.grant(hash, permission);
    if (current.id !== device.id) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
    if (body.bootId !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
    if (grantStamp !== svc.grantStamp(hash))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
    if (!svc.controlsEnabled(sessionId, current))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.sessionControlNotAllowed);
  }
  if (svc.requests.has(requestId)) {
    control.priorUncertain = true;
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.outcomeUnknown);
  }
  if (svc.admission || svc.active.has(sessionId))
    throw new WebAdmissionBusyError(svc.admissionHolder ?? svc.active.get(sessionId));
  const admission: ActionAdmission = {
    hash,
    operation,
    body,
    control,
    permission,
    device,
    sessionId,
    requestId,
    workspaceId,
    removeDeletedUploads,
    legacyCodex: !generic,
    opensPicker,
    settingsControl,
    ...replay,
  };
  const holder = webControlLock(operation);
  if (!settingsControl) svc.setAdmissionHolder(holder);
  svc.active.set(sessionId, holder);
  const dispatch: ActionDispatch = { dispatched: false };
  try {
    const prepared = await prepareSessionAction(svc, admission, dispatch);
    return await dispatchSessionAction(
      svc,
      res,
      admission,
      dispatch,
      prepared.params,
      prepared.requiresSend,
    );
  } finally {
    if (!dispatch.dispatched) {
      svc.active.delete(sessionId);
      if (!settingsControl) svc.setAdmissionHolder();
      if (dispatch.newlyPinnedDevice)
        await svc.attachmentStore.settle(dispatch.newlyPinnedDevice, sessionId, requestId);
    }
  }
}

async function inspectSessionAction(
  svc: WebAccessService,
  res: ConversationResponse,
  hash: string,
  sessionId: string,
  device: WebDevice,
) {
  const operation = "inspect";
  const permission = codexPermission(operation);
  if (svc.admission) throw new WebAdmissionBusyError(svc.admissionHolder);
  const result = (await svc.runtime({
    operation,
    sessionId,
    deviceId: device.id,
    experimentalEnabled: true,
  })) as { reconciled?: boolean; context?: unknown };
  svc.grant(hash, permission);
  if (result.reconciled === true && !svc.active.has(sessionId))
    svc.receiptObservation.wakeSession(sessionId);
  const catalog = (await svc.scopeCatalog()) as {
    sessions: { id: string; workspace_id: string }[];
  };
  svc.grant(hash, permission);
  const workspaceId = catalog.sessions.find((item) => item.id === sessionId)?.workspace_id;
  return svc.json(res, 200, {
    ...result,
    ...(!workspaceId || !(await svc.workspaceAllowed(workspaceId, device))
      ? { context: { available: false, reason: REMOTE_ERROR_CODES.workspaceNotAuthorized } }
      : {}),
  });
}

async function readSessionActionReceipt(
  svc: WebAccessService,
  input: Pick<
    ActionAdmission,
    | "hash"
    | "operation"
    | "body"
    | "control"
    | "permission"
    | "sessionId"
    | "requestId"
    | "opensPicker"
  > & { generic: boolean },
): Promise<{ ack: unknown } | Pick<ActionAdmission, "prior" | "publicInputHash">> {
  const { hash, operation, body, control, permission, sessionId, requestId, opensPicker, generic } =
    input;
  const prior = await svc.controlReceipt(requestId, svc.grant(hash, permission).id, control);
  svc.grant(hash, permission);
  const publicInputHash = generic ? managedActionInputHash(operation, body) : undefined;
  if (generic && prior?.found === true && typeof prior.publicInputHash === "string") {
    await codexScope(svc, sessionId, hash, false);
    if (body.attachmentIds !== undefined) svc.grant(hash, REMOTE_CAPABILITIES.device.attachments);
    svc.grant(hash, permission);
    const serialQueue = isSerialQueueMode(prior.executionMode) && operation.startsWith("queue-");
    if (serialQueue && serialQueueRequiresSend(operation))
      svc.grant(hash, REMOTE_CAPABILITIES.device.send);
    if (
      prior.sessionId !== sessionId ||
      prior.operation !== operation ||
      prior.publicInputHash !== publicInputHash
    )
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.requestIdConflict);
    if (
      opensPicker &&
      (prior.requestId !== requestId ||
        (prior.status === "accepted" &&
          correlatedControlOutcome(prior.ack, requestId, sessionId, prior.runtimeBootId) !==
            "accepted"))
    ) {
      control.priorUncertain = true;
      throw new HttpError(
        REMOTE_ERROR_CONTRACT.outcomeUnknown.http.overrides.runtimeResponseUnconfirmed,
        REMOTE_ERROR_CODES.outcomeUnknown,
      );
    }
    if (prior.status === "accepted" && prior.ack && typeof prior.ack === "object") {
      control.priorUncertain = false;
      if (serialQueue) settleOutcome(svc, sessionId, requestId);
      return { ack: prior.ack };
    }
    control.priorUncertain = prior.status !== REMOTE_CONTROL_OUTCOMES.notDispatched;
    const reason = refusedReceiptReason(prior, requestId, sessionId);
    if (
      operation === "queue-delete" &&
      (prior.executionMode === "claude-managed" || prior.executionMode === "claude-follower")
    ) {
      const queueRefusal = queueActionRefusal(operation, prior.executionMode, reason);
      if (queueRefusal) throw queueRefusal;
    }
    const settingsRefusal = settingsActionRefusal(operation, reason);
    if (settingsRefusal) throw settingsRefusal;
    throw new HttpError(
      409,
      control.priorUncertain
        ? REMOTE_ERROR_CODES.outcomeUnknown
        : REMOTE_ERROR_CODES.controlPreflightRejected,
      undefined,
      reason,
    );
  }
  if (body.historyReferences !== undefined || prior?.historyInputHash)
    await codexScope(svc, sessionId, hash, !generic);
  const replay = replayHistoryRequest(prior, body, operation, control);
  if (replay !== undefined) return { ack: replay };
  return { prior, publicInputHash };
}

async function validateSessionAction(
  svc: WebAccessService,
  admission: ActionAdmission,
  executionMode?: string,
  settings?: NonNullable<HostControlValidationCall["request"]["settings"]>,
): Promise<ProviderValidation> {
  const { hash, permission, sessionId, operation, legacyCodex } = admission;
  const call: HostControlValidationCall = {
    sessionId,
    executionMode,
    request: { operation, legacyCodex, ...(settings ? { settings } : {}) },
    verified: {
      "claude-code": svc.options.verifiedClaudeManaged === true,
      devin: svc.options.verifiedDevinManaged === true,
      antigravity: svc.options.verifiedAntigravityManaged === true,
    },
    fullAccess: svc.isFullAccess(settings ? svc.grant(hash, permission) : admission.device),
  };
  const result = svc.options.sessionRequest
    ? ((await svc.runtime({
        operation: "provider-validate-control",
        call,
      })) as HostControlValidationResult)
    : validateEmbeddedControl(call);
  if ("error" in result) throw new HttpError(result.status, result.error);
  // A device can lose full access while the Provider is checking its settings.
  if (result.result.requiresFullAccess) svc.fullAccess(hash);
  return result.result;
}

export async function terminalAttachmentInput(
  svc: WebAccessService,
  hash: string,
  workspaceId: string,
  input: {
    deviceId: string;
    sessionId: string;
    ids: unknown;
    text: string;
    requestId: string;
    limitBytes: number;
  },
) {
  // Resolve the bound session's own root, which can be below the registered workspace.
  const context = (await svc.runtime({
    operation: "context",
    sessionId: input.sessionId,
    experimentalEnabled: true,
  })) as { available?: boolean; cwd?: string; executionMode?: string };
  if (
    context?.available !== true ||
    context.executionMode !== "claude-follower" ||
    typeof context.cwd !== "string" ||
    !isAbsolute(context.cwd)
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.attachmentsUnavailable);
  const workspace = (await registeredWorkspaces(svc)).find(({ id }) => id === workspaceId);
  if (!workspace) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
  const [root, cwd] = await Promise.all([
    realpath(workspace.path).catch(() => undefined),
    realpath(context.cwd).catch(() => undefined),
  ]);
  if (!root || !cwd || cwd !== context.cwd)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.attachmentsUnavailable);
  const within = relative(root, cwd);
  if (within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
  const device = svc.grant(hash, REMOTE_CAPABILITIES.device.attachments);
  if (
    device.id !== input.deviceId ||
    !(await svc.workspaceAllowed(workspaceId, device)) ||
    device !== svc.grant(hash, REMOTE_CAPABILITIES.device.attachments)
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
  return [
    await svc.attachmentStore.inputForTerminal(
      input.deviceId,
      input.sessionId,
      input.ids,
      input.text,
      cwd,
      input.requestId,
      input.limitBytes,
    ),
  ];
}

async function prepareSessionAction(
  svc: WebAccessService,
  admission: ActionAdmission,
  dispatch: ActionDispatch,
) {
  const {
    hash,
    operation,
    body,
    permission,
    device,
    sessionId,
    requestId,
    prior,
    publicInputHash,
  } = admission;
  const capabilities = (await svc.runtime({
    operation: "capabilities",
    sessionId,
    experimentalEnabled: true,
  })) as {
    features?: Record<string, AttachmentAvailability>;
    executionMode?: string;
    ownerWaitQueue?: boolean;
  };
  // Wait entries belong to AgentKib, independent of the native session's current owner.
  // Never fall through to a native deletion when a LAN client or a follower cancels one.
  const onlyWaitCanBeDeleted =
    svc.options.mode === "lan" ||
    (capabilities.executionMode === "codex-follower" && capabilities.ownerWaitQueue === true);
  const queuedWait =
    operation === "queue-delete" &&
    isCodexMode(capabilities.executionMode) &&
    (onlyWaitCanBeDeleted || capabilities.ownerWaitQueue === true)
      ? (await ownerWaitQueue(svc, sessionId, admission.workspaceId)).find(
          (item) => item.id === body.queuedSubmissionId,
        )
      : undefined;
  const ownerWaitOnly = operation === "queue-delete" && (onlyWaitCanBeDeleted || !!queuedWait);
  if (ownerWaitOnly && (!queuedWait || !canDeleteOwnerWait(queuedWait, device.id)))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.queueItemUnavailable);
  const policy: ProviderValidation = ownerWaitOnly
    ? { available: true }
    : await validateSessionAction(svc, admission, capabilities.executionMode);
  if (policy.requiresSend) svc.grant(hash, REMOTE_CAPABILITIES.device.send);
  if (
    policy.textOnlyQueue &&
    (body.attachmentIds !== undefined || body.historyReferences !== undefined)
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.capabilityUnavailable);
  if (!policy.available || capabilities.features?.[operation]?.available !== true)
    throw new HttpError(
      409,
      capabilities.features?.[operation]?.reason === REMOTE_ERROR_CODES.sessionCompacting
        ? REMOTE_ERROR_CODES.sessionCompacting
        : continuationPreflightReason(
            capabilities.features?.[operation]?.reason,
            REMOTE_ERROR_CODES.capabilityUnavailable,
          ),
    );
  // ACP settings-state can attach the native transport. Use its assembled snapshot for both checks.
  const acpSettingsWrite = operation === "settings" && capabilities.executionMode === "acp-managed";
  const needsFullSettingsAccess =
    operation === "settings" && settingsNeedFullAccess(body, acpSettingsWrite);
  if (acpSettingsWrite) {
    const currentGrant = () =>
      needsFullSettingsAccess ? svc.fullAccess(hash, "settings") : svc.grant(hash, permission);
    const current = currentGrant();
    const stamp = svc.grantStamp(hash);
    if (!(await svc.workspaceAllowed(admission.workspaceId, current)))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
    if (currentGrant().id !== device.id)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
    if (svc.grantStamp(hash) !== stamp)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
  }
  const settingsSnapshot =
    acpSettingsWrite || (operation === "settings" && capabilities.executionMode === "codex-managed")
      ? await svc.runtime(settingsWriteStateRequest(sessionId, capabilities.executionMode, body))
      : undefined;
  const settingsAdmission = settingsSnapshot as Partial<SessionActionSnapshot> | undefined;
  // Compatibility: Without a settings watermark, read the live snapshot separately.
  const snapshot = (
    settingsAdmission?.settingsRevisionFloor !== undefined
      ? settingsAdmission
      : await svc.runtime({
          operation: "live",
          sessionId,
          experimentalEnabled: true,
        })
  ) as SessionActionSnapshot;
  dispatch.executionMode = snapshot.executionMode;
  const expectedClaudeQueueMode =
    operation === "queue-delete" &&
    (capabilities.executionMode === "claude-follower" ||
      capabilities.executionMode === "claude-managed")
      ? capabilities.executionMode
      : undefined;
  if (expectedClaudeQueueMode && snapshot.executionMode !== expectedClaudeQueueMode)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleState);
  const expectedQueueAppendScope = validateSessionActionSnapshot(
    admission,
    snapshot,
    policy,
    capabilities.executionMode,
    (check) => traceHostQueueAdmission(svc, requestId, check),
  );
  if (operation === "queue-add" && admission.legacyCodex && snapshot.status !== "running")
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.queueRequiresRunningTurn);
  const params: Record<string, unknown> & { runtimeBootId: string } = {
    operation,
    sessionId,
    requestId,
    deviceId: device.id,
    expectedRevision: body.expectedRevision,
    runtimeBootId: snapshot.runtimeBootId,
    ...(expectedQueueAppendScope ? { expectedQueueAppendScope } : {}),
    ...(expectedClaudeQueueMode && { expectedClaudeQueueMode }),
    experimentalEnabled: true,
    ...(policy.publicReceipt ? { publicInputHash } : {}),
    ...(ownerWaitOnly ? { ownerWaitOnly: true } : {}),
  };
  if (operation === "handover-terminal") {
    params.confirmed = true;
    if (body.turnId !== undefined) params.turnId = svc.field(body.turnId);
  }
  // Every operation has an explicit public-field projection. Paths and raw RPC input never pass through.
  if (["steer", "queue-add", "queue-update"].includes(operation)) {
    const rawText = body.text === undefined ? "" : body.text;
    const limitBytes = liveMessageLimitBytes(snapshot);
    if (body.attachmentIds !== undefined && !Array.isArray(body.attachmentIds))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidAttachments);
    const hasAttachments = Array.isArray(body.attachmentIds) && body.attachmentIds.length > 0;
    if (operation === "queue-update" && hasAttachments)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.queueAttachmentsEditUnsupported);
    if (
      typeof rawText !== "string" ||
      !sessionMessageFits(rawText, limitBytes) ||
      (!rawText.trim() && !hasAttachments && body.historyReferences === undefined)
    )
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidText);
    let text: string = rawText;
    if (body.historyReferences !== undefined) {
      const history = await resolveHistoryInput(svc, body, hash, operation);
      text = history.text;
      dispatch.historyScopeKey = history.scopeKey;
      params.historyReferences = history.references;
      params.historyInputHash = history.inputHash;
      if (!sessionMessageFits(text, limitBytes) || (!text.trim() && !hasAttachments))
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidText);
    }
    params.text = text;
    // A queued edit stays a message; DSH runs only a newly sent line as a command.
    if (policy.useCommandAccess)
      params.commandAccess = svc.dshCommandAccess(svc.grant(hash, permission));
    if (hasAttachments) {
      svc.grant(hash, REMOTE_CAPABILITIES.device.attachments);
      const format = attachmentInputFormat(policy.inputFormat, capabilities.features?.attachments);
      if (capabilities.features?.attachments?.available !== true || !format)
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.attachmentsUnavailable);
      if (format === "claude-terminal") {
        if (snapshot.executionMode !== "claude-follower")
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleState);
        const alreadyPinned = (await svc.attachmentStore.pendingRequests(sessionId)).some(
          (item) => item.deviceId === device.id && item.requestId === requestId,
        );
        params.input = await terminalAttachmentInput(svc, hash, admission.workspaceId, {
          deviceId: device.id,
          sessionId,
          ids: body.attachmentIds,
          text,
          requestId,
          limitBytes,
        });
        dispatch.terminalAttachments = true;
        if (!alreadyPinned) dispatch.newlyPinnedDevice = device.id;
      } else if (format === "claude") {
        params.input = await svc.attachmentStore.inputForAgent(
          device.id,
          sessionId,
          body.attachmentIds,
          text,
          format,
          requestId,
          limitBytes,
        );
        if (prior?.found !== true) dispatch.newlyPinnedDevice = device.id;
      } else {
        params.input = await svc.attachmentStore.input(
          device.id,
          sessionId,
          body.attachmentIds,
          text,
          format,
          limitBytes,
        );
      }
      delete params.text;
    }
  }
  if (policy.queueItem) {
    const queued = (await svc.runtime({ operation: "queue-list", sessionId, limit: 100 })) as {
      data?: QueueEntry[];
    };
    if (
      (queued as { reason?: string }).reason === "queue-too-large" ||
      (queued.data?.length ?? 0) > 100
    )
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.queueTooLarge);
    const target = queued.data?.find((item) => item.id === body.queuedSubmissionId);
    // A terminal message of unknown outcome is never resent; deleting it is how it ends.
    const removable =
      policy.queueItem === "pending-or-unknown" ? ["pending", "unknown"] : ["pending"];
    if (!target || (target.status !== undefined && !removable.includes(target.status)))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.queueItemUnavailable);
    if (operation === "queue-update") {
      if (queueEntryHasAttachments(target) && target.actions?.update?.available !== true)
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.queueAttachmentsEditUnsupported);
      if (target.actions?.update?.available === false)
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.queueItemUnavailable);
    }
    if (
      operation === "queue-steer" &&
      (target.actions?.steer?.available === false ||
        (target.queueSteerDeviceId !== undefined && target.queueSteerDeviceId !== device.id))
    )
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.queueItemUnavailable);
  }
  if (operation === "steer") params.turnId = svc.field(body.turnId);
  if (["queue-update", "queue-delete", "queue-steer"].includes(operation))
    params.queuedSubmissionId = svc.field(body.queuedSubmissionId);
  if (operation === "queue-reorder") {
    if (
      !Array.isArray(body.queuedSubmissionIds) ||
      body.queuedSubmissionIds.length > 100 ||
      body.queuedSubmissionIds.some((id) => typeof id !== "string") ||
      new Set(body.queuedSubmissionIds).size !== body.queuedSubmissionIds.length
    )
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidQueueOrder);
    params.queuedSubmissionIds = body.queuedSubmissionIds.map((id) => svc.field(id));
  }
  if (operation === "rename") params.name = svc.field(body.name, 200);
  if (operation === "settings") {
    if (needsFullSettingsAccess) svc.fullAccess(hash, "settings");
    const read = settingsWriteStateRequest(sessionId, capabilities.executionMode, body);
    const state = settingsSnapshot ?? (await svc.runtime(read));
    const settingFields = [
      "expectedRevision",
      "expectedSettingsScope",
      "model",
      "effort",
      "mode",
      "serviceTierId",
      "policyId",
      "permissionMode",
      "restoreDefaults",
    ];
    const settings = await validateSessionAction(svc, admission, capabilities.executionMode, {
      state,
      body: Object.fromEntries(settingFields.map((key) => [key, body[key]])),
    });
    if (!settings.available || !settings.settings)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.capabilityUnavailable);
    Object.assign(params, settings.settings);
    if (acpSettingsWrite && settingsAdmission?.settingsRevisionFloor !== undefined) {
      params.expectedSettingsScope = settingsAdmission.settingsScope;
    }
  }
  if (operation === "goal-set") {
    const objective = svc.field(body.objective, 16_000);
    if (Buffer.byteLength(objective, "utf8") > 16_384)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidObjective);
    if (body.intent !== undefined && body.intent !== "start" && body.intent !== "update")
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidGoalIntent);
    const goal: Record<string, unknown> = { objective, intent: body.intent ?? "start" };
    if (body.tokenBudget !== undefined) {
      if (
        body.tokenBudget !== null &&
        (!Number.isSafeInteger(body.tokenBudget) || Number(body.tokenBudget) <= 0)
      )
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidTokenBudget);
      goal.tokenBudget = body.tokenBudget;
    }
    params.goal = goal;
  }
  if (body.resourceIds !== undefined) {
    if (!["steer", "queue-add", "queue-update"].includes(operation))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.resourcesNotSupported);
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
        operation === "steer" &&
          capabilities.executionMode === "claude-managed" &&
          snapshot.executionMode === "claude-managed"
          ? { minimum: snapshot.revision }
          : Number(body.expectedRevision),
      )) ?? [];
    const inputRows = Array.isArray(params.input) ? params.input.length : 1;
    if (inputRows > 11 || resourceRefs.length > 32)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.tooManyInputItems);
    params.resourceRefs = resourceRefs;
  }
  return { params, requiresSend: policy.requiresSend === true };
}

async function dispatchSessionAction(
  svc: WebAccessService,
  res: ConversationResponse,
  admission: ActionAdmission,
  dispatch: ActionDispatch,
  params: Record<string, unknown> & { runtimeBootId: string },
  requiresSend: boolean,
) {
  const {
    hash,
    operation,
    body,
    control,
    permission,
    sessionId,
    requestId,
    workspaceId,
    removeDeletedUploads,
    opensPicker,
    settingsControl,
  } = admission;
  const current = svc.grant(hash, permission);
  const checkDeleteRole = operation === "delete" && hash !== "desktop-local";
  const deleteGrant = checkDeleteRole ? svc.grantStamp(hash) : undefined;
  const scopeAllowed =
    params.ownerWaitOnly === true
      ? (await queueScope(svc, sessionId, hash)) === workspaceId
      : await svc.workspaceAllowed(workspaceId, current);
  if (!scopeAllowed) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
  if (checkDeleteRole && !svc.grant(hash, permission).manage) {
    // Assignments can change during preflight. Do not reuse a catalog read from the menu.
    const catalog = await svc.runtime({ operation: "catalog", assignmentScopeCheck: true });
    if (sessionDeleteRequiresManage(catalog, sessionId, workspaceId))
      svc.grant(hash, REMOTE_CAPABILITIES.device.manage);
  }
  if (svc.grant(hash, permission).id !== admission.device.id)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
  if (deleteGrant !== undefined && deleteGrant !== svc.grantStamp(hash))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
  if (body.bootId !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
  if (dispatch.historyScopeKey) await assertHistoryScope(svc, hash, dispatch.historyScopeKey);
  const dispatchGrant =
    operation === "settings" &&
    settingsNeedFullAccess(body, dispatch.executionMode === "acp-managed")
      ? svc.fullAccess(hash, "settings")
      : svc.grant(hash, permission);
  const restrictCodexNativePolicy = !svc.isFullAccess(dispatchGrant);
  const standaloneDelete = checkDeleteRole && !dispatchGrant.manage;
  if (requiresSend) svc.grant(hash, REMOTE_CAPABILITIES.device.send);
  if (dispatch.terminalAttachments) svc.grant(hash, REMOTE_CAPABILITIES.device.attachments);
  if (svc.requests.has(requestId)) {
    control.priorUncertain = true;
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.outcomeUnknown);
  }
  svc.rate(`control:${hash}`, 30);
  rememberRequest(svc.requests, requestId);
  trackOutcome(svc, hash, permission, {
    sessionId,
    requestId,
    operation,
    deviceId: current.id,
    workspaceId,
    ...(removeDeletedUploads && {
      deletedUploads: { runtimeBootId: params.runtimeBootId, remove: removeDeletedUploads },
    }),
  });
  dispatch.dispatched = true;
  control.dispatched = true;
  svc.requestTraces.get(res)?.markDispatched();
  let settingsConfirmed = false;
  const release = releaseDispatch(svc, sessionId, !settingsControl);
  const invoke = () =>
    svc.requestSession(params, undefined, restrictCodexNativePolicy, undefined, {
      ...(standaloneDelete && { standaloneDelete: true }),
    });
  const pending = Promise.resolve()
    .then(() =>
      (dispatch.terminalAttachments || operation === "handover-terminal") &&
      svc.options.receiptRequest
        ? dispatchClaude(invoke, svc.options.receiptRequest, params)
        : invoke(),
    )
    .then((result) => {
      if (
        (operation === "settings" || operation === "queue-resume") &&
        snapshotField(result, "accepted") === true &&
        svc.bootId === body.bootId
      )
        svc.scheduler?.sessionWorkChanged(sessionId);
      if (!settingsControl) return result;
      settingsConfirmed =
        correlatedControlOutcome(result, requestId, sessionId, params.runtimeBootId) !== undefined;
      // The HTTP request may time out while the backend still owns the control. A matching
      // settings result can settle its fence even if that response has already ended.
      if (settingsConfirmed && svc.bootId === body.bootId) {
        settleOutcome(svc, sessionId, requestId);
      }
      return result;
    })
    .finally(release);
  const reply = svc.runtime(params, pending);
  // An ordinary request may lose its transport reply while its provider still owns the command.
  const result = (await (["adopt-terminal", "handover-terminal"].includes(operation)
    ? reply
    : reply.finally(release))) as {
    accepted?: boolean;
    completed?: boolean;
    requestId?: string;
    controlOutcome?: string;
    reason?: string;
    error?: string;
  };
  svc.grant(hash, permission);
  if (requiresSend) svc.grant(hash, REMOTE_CAPABILITIES.device.send);
  if (body.bootId !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
  if (result.accepted !== true) {
    const reason = result.reason ?? result.error;
    const queueRefusal = queueActionRefusal(operation, dispatch.executionMode, reason);
    const refusal = operation === "handover-terminal" ? terminalHandoverRefusal(reason) : undefined;
    if (
      result.requestId === requestId &&
      result.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched &&
      (!settingsControl || settingsConfirmed) &&
      (!(refusal || queueRefusal) ||
        (result.completed === false &&
          correlatedControlOutcome(result, requestId, sessionId, params.runtimeBootId) ===
            REMOTE_CONTROL_OUTCOMES.notDispatched))
    ) {
      if (!settingsControl) settleOutcome(svc, sessionId, requestId);
      control.dispatched = false;
      if (refusal || queueRefusal) control.priorUncertain = false;
      if (dispatch.newlyPinnedDevice)
        await svc.attachmentStore.settle(dispatch.newlyPinnedDevice, sessionId, requestId);
      if (queueRefusal) throw queueRefusal;
      if (operation === "delete" && reason === REMOTE_ERROR_CODES.permissionDenied)
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.permissionDenied);
      const settingsRefusal =
        result.completed === false ? settingsActionRefusal(operation, reason) : undefined;
      if (settingsRefusal) throw settingsRefusal;
      throw new HttpError(409, refusal ?? continuationPreflightReason(reason));
    }
    throw new HttpError(
      REMOTE_ERROR_CONTRACT.outcomeUnknown.http.overrides.runtimeResponseUnconfirmed,
      REMOTE_ERROR_CODES.outcomeUnknown,
    );
  }
  if (removeDeletedUploads) await removeDeletedUploads();
  if (opensPicker && !settingsConfirmed)
    throw new HttpError(
      REMOTE_ERROR_CONTRACT.outcomeUnknown.http.overrides.runtimeResponseUnconfirmed,
      REMOTE_ERROR_CODES.outcomeUnknown,
    );
  if (!settingsControl)
    res.once("finish", () => {
      if (!res.destroyed && res.statusCode === 200) settleOutcome(svc, sessionId, requestId);
    });
  return svc.json(res, 200, projectQueueActionAck(result));
}

export async function projectAgent(
  svc: WebAccessService,
  res: ConversationResponse,
  hash: string,
  method: "GET" | "POST",
  body: Record<string, unknown>,
  assignmentControl?: ActionOutcome,
) {
  if (svc.options.mode === "lan")
    throw new HttpError(
      REMOTE_ERROR_CONTRACT.capabilityUnavailable.http.overrides.routeDenied,
      REMOTE_ERROR_CODES.capabilityUnavailable,
    );
  const request = svc.claudeSessionRequest;
  if (!request)
    throw new HttpError(
      REMOTE_ERROR_CONTRACT.capabilityUnavailable.http.overrides.serviceUnavailable,
      REMOTE_ERROR_CODES.capabilityUnavailable,
    );
  const result = await requestProjectAgent(method, body, {
    request: (params) => {
      if (method === "POST" && params.operation !== "lead-status" && svc.admission)
        throw new WebAdmissionBusyError(svc.admissionHolder);
      return assignmentControl
        ? dispatchProjectAgentControl(request, params, assignmentControl)
        : request(params);
    },
    accessIdentity: () =>
      JSON.stringify([
        svc.bootId,
        svc.grant(hash),
        svc.readerScope(),
        svc.config.allowedWorkspaceIds,
      ]),
    freshCatalog: () => svc.runtime({ operation: "catalog", assignmentScopeCheck: true }),
    readDisabledSessionProviders: svc.readDisabledSessionProviders,
    replyScope: (sessionIds) => svc.runtime({ operation: "assignment-reply-scope", sessionIds }),
    scopeAllows: (id, device) => historyWorkspaceAllowed(svc, id, device),
    local: hash === "desktop-local",
    grant: (permission) => svc.grant(hash, permission),
    fullAccess: () => svc.fullAccess(hash),
    workspaceAllowed: (id, device) => svc.workspaceAllowed(id, device),
    scope: () => historyAccessScope(svc, hash),
    catalog: () => svc.scopeCatalog(),
    session: async (id) => {
      const session = await sessionScope(svc, id, hash, false);
      // Other lead providers supply their own Worker tools.
      const leadsWithoutClaude =
        session.agent !== "claude-code" &&
        sessionProviderDeclaration(session.agent)?.projectAgent?.lead;
      if (!svc.options.verifiedClaudeManaged && !leadsWithoutClaude)
        throw new HttpError(
          REMOTE_ERROR_CONTRACT.capabilityUnavailable.http.overrides.serviceUnavailable,
          REMOTE_ERROR_CODES.capabilityUnavailable,
        );
      return session;
    },
    worker: (id) => sessionScope(svc, id, hash, false),
    field: (value, max) => svc.field(value, max),
  });
  return svc.json(
    res,
    200,
    assignmentControl
      ? {
          ...result,
          controlOutcome: REMOTE_PROJECT_AGENT_ASSIGNMENT_CONTRACT.assignSuccessOutcome,
        }
      : result,
  );
}

export async function prepareClaudeSettings(
  svc: WebAccessService,
  res: ConversationResponse,
  hash: string,
  body: Record<string, unknown>,
) {
  if (svc.options.mode === "lan")
    throw new HttpError(
      REMOTE_ERROR_CONTRACT.capabilityUnavailable.http.overrides.routeDenied,
      REMOTE_ERROR_CODES.capabilityUnavailable,
    );
  if (Object.keys(body).some((key) => !["sessionId", "bootId", "expectedRevision"].includes(key)))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidInput);
  const device = svc.fullAccess(hash, "advancedControl");
  svc.grant(hash, REMOTE_CAPABILITIES.device.settings);
  const sessionId = svc.field(body.sessionId);
  if (body.bootId !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
  if (!Number.isSafeInteger(body.expectedRevision) || Number(body.expectedRevision) < 0)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidRevision);
  if (
    !svc.options.verifiedClaudeManaged ||
    !svc.claudeSessionRequest ||
    !svc.controlsEnabled(sessionId, device)
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.sessionControlNotAllowed);
  const workspaceId = await codexScope(svc, sessionId, hash, false);
  if (svc.admission || svc.active.has(sessionId))
    throw new WebAdmissionBusyError(svc.admissionHolder ?? svc.active.get(sessionId));
  svc.active.set(sessionId, webControlLock("managedSettingsPrepare"));
  let started = false;
  try {
    const capabilities = (await svc.runtime({
      operation: "capabilities",
      sessionId,
      experimentalEnabled: true,
    })) as {
      executionMode?: string;
      features?: Record<string, { available?: boolean; reason?: string }>;
    };
    if (
      capabilities.executionMode !== "claude-managed" ||
      capabilities.features?.settings?.available !== true
    )
      throw new HttpError(
        409,
        continuationPreflightReason(
          capabilities.features?.settings?.reason,
          REMOTE_ERROR_CODES.capabilityUnavailable,
        ),
      );
    const live = (await svc.runtime({
      operation: "live",
      sessionId,
      experimentalEnabled: true,
    })) as {
      runtimeBootId?: string;
      revision?: number;
    };
    if (!live.runtimeBootId || live.revision !== body.expectedRevision)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleState);
    if (svc.fullAccess(hash, "advancedControl").id !== device.id)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
    svc.grant(hash, REMOTE_CAPABILITIES.device.settings);
    if (!(await svc.workspaceAllowed(workspaceId, device)))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
    if (svc.fullAccess(hash, "advancedControl").id !== device.id)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
    svc.grant(hash, REMOTE_CAPABILITIES.device.settings);
    if (body.bootId !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
    const params = {
      operation: "settings-prepare",
      sessionId,
      deviceId: device.id,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: body.expectedRevision,
      experimentalEnabled: true,
    };
    // Initialization has no command receipt. Keep only this session reserved
    // until the real preparation settles, even if the HTTP request times out.
    const pending = svc.claudeSessionRequest(params).finally(() => {
      svc.active.delete(sessionId);
      notifyControlChanged(svc, sessionId);
    });
    started = true;
    const settings = await svc.runtime(params, pending);
    if (body.bootId !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
    if (svc.fullAccess(hash, "advancedControl").id !== device.id)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
    svc.grant(hash, REMOTE_CAPABILITIES.device.settings);
    await codexScope(svc, sessionId, hash, false);
    if (body.bootId !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
    if (svc.fullAccess(hash, "advancedControl").id !== device.id)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
    svc.grant(hash, REMOTE_CAPABILITIES.device.settings);
    return svc.json(res, 200, {
      sessionId,
      ...projectSettings(settings, undefined, svc.isFullAccess(svc.grant(hash))),
    });
  } finally {
    if (!started) {
      svc.active.delete(sessionId);
    }
  }
}

export async function controlReceipt(
  svc: WebAccessService,
  requestId: string,
  deviceId: string,
  control: { priorUncertain: boolean },
): Promise<Record<string, unknown> | undefined> {
  if (svc.requests.has(requestId)) control.priorUncertain = true;
  if (!svc.options.receiptRequest) return;
  const alreadyUncertain = control.priorUncertain;
  control.priorUncertain = true;
  const prior = (await svc.options.receiptRequest({ requestId, deviceId })) as Record<
    string,
    unknown
  >;
  if (prior?.found === false && prior.requestId === requestId)
    control.priorUncertain = alreadyUncertain;
  return prior;
}

export async function manage(
  svc: WebAccessService,
  _req: ConversationRequest,
  res: ConversationResponse,
  hash: string,
  operation: string,
  body: Record<string, unknown>,
  control: { request: boolean; dispatched: boolean; priorUncertain: boolean },
) {
  svc.grant(hash, REMOTE_CAPABILITIES.device.manage);
  const agent = managedAgentOf(body.agent ?? "codex");
  if (!agent) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidAgent);
  const claude = agent === "claude-code";
  const releasing = claude && operation === "release";
  const ending = claude && operation === "reconcile" && body.endOwnedProcess === true;
  const provider = sessionProviderCapabilities(agent);
  const permissionField = sessionProviderDeclaration(agent)?.permissionField;
  // DeepSeek Harness only starts sessions here; its sessions are controlled through actions.
  if (agent === "deepseek-harness" && operation !== "create")
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.notFound);
  // Devin also only starts sessions here, with their first message.
  if (agent === "devin" && operation !== "create")
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.notFound);
  const requestId = svc.field(body.requestId, 128);
  if (agent === "claude-code")
    await svc.controlReceipt(
      requestId,
      svc.grant(hash, REMOTE_CAPABILITIES.device.manage).id,
      control,
    );
  const providerCreate =
    operation === "create" ? sessionProviderOperation(svc, agent, "create") : undefined;
  const managedRequest =
    providerCreate ??
    (() => {
      switch (agent) {
        case "codex":
          return svc.codexSessionRequest;
        case "claude-code":
          return svc.claudeSessionRequest;
        case "deepseek-harness":
          return (value: unknown) =>
            svc.requestSession({
              ...(value as Record<string, unknown>),
              operation: "dsh-create",
            });
        case "devin":
          return (value: unknown) =>
            svc.requestSession({
              ...(value as Record<string, unknown>),
              operation: "devin-create",
            });
        default:
          return undefined;
      }
    })();
  if (claude && !svc.options.verifiedClaudeManaged && (operation !== "reconcile" || ending))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.unsupportedHost);
  if (agent === "deepseek-harness" && svc.options.verifiedDshFollower !== true)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.unsupportedHost);
  if (agent === "devin" && svc.options.verifiedDevinManaged !== true)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.unsupportedHost);
  if (
    svc.options.acceptanceSessionId &&
    (operation === "create" || body.sessionId !== svc.options.acceptanceSessionId)
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.sessionControlNotAllowed);
  if (!managedRequest || !["create", "release", "reconcile"].includes(operation))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.notFound);
  if (body.bootId !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
  const params: Record<string, unknown> = {
    operation,
    requestId,
    deviceId: svc.grant(hash, REMOTE_CAPABILITIES.device.manage).id,
  };
  let creationNeedsFullAccess = false;
  let verifyPolicyReply = false;
  if (operation === "create") {
    params.workspaceId = svc.field(body.workspaceId);
    if (body.permissionMode !== undefined && permissionField !== "permissionMode")
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.unsupportedPermissionMode);
    if (agent === "codex") {
      const policyId =
        body.policyId === undefined ? "workspace-write-on-request" : svc.field(body.policyId, 128);
      if (
        ![
          "workspace-write-on-request",
          "workspace-write-auto-review",
          "full-access-on-request",
        ].includes(policyId)
      )
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.unsupportedPolicy);
      // Starting with another policy is changing it, which a session's settings allow only
      // to a device with full access.
      creationNeedsFullAccess = policyId !== "workspace-write-on-request";
      params.policyId = policyId;
    } else if (body.policyId !== undefined) {
      if (provider?.create.permissionPicker !== true || permissionField !== "policyId")
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.unsupportedPolicy);
      params.policyId = svc.field(body.policyId, 128);
      creationNeedsFullAccess = true;
      verifyPolicyReply = true;
    }
    if (body.mode !== undefined) {
      if (provider?.create.planMode !== "mode" || body.mode !== "plan")
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.unsupportedMode);
      svc.grant(hash, REMOTE_CAPABILITIES.device.settings);
      params.mode = body.mode;
    }
    if (body.model !== undefined) params.model = svc.field(body.model, 128);
    if (body.effort !== undefined) params.effort = svc.field(body.effort, 32);
    if (provider?.create.verifyStartupModel && body.verifyStartupModel !== undefined) {
      if (body.verifyStartupModel !== true)
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidInput);
      params.verifyStartupModel = true;
    }
    if (agent === "claude-code") {
      if (body.permissionMode !== undefined) {
        if (!["default", "plan", "acceptEdits"].includes(String(body.permissionMode)))
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.unsupportedPermissionMode);
        params.permissionMode = body.permissionMode;
      }
    }
    if (provider?.create.agentPresets && body.agentPreset !== undefined)
      params.agentPreset = svc.field(body.agentPreset, 128);
    if (provider?.create.serviceTiers && body.serviceTierId !== undefined)
      params.serviceTier = svc.field(body.serviceTierId, 128);
    if (agent === "devin" && body.permissionMode !== undefined) {
      const mode = String(body.permissionMode);
      if (!DEVIN_PERMISSION_MODES.includes(mode))
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.unsupportedPermissionMode);
      // Approving more without asking is changing what the session may do: full access only.
      creationNeedsFullAccess = mode === "smart" || mode === "dangerous";
      params.permissionMode = mode;
    }
    if (agent === "antigravity") {
      if (!svc.isFullAccess(svc.grant(hash))) params.requireInteractivePermission = true;
      if (body.permissionMode !== undefined) {
        if (!isAntigravityPermissionMode(body.permissionMode))
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.unsupportedPermissionMode);
        creationNeedsFullAccess = antigravityPermissionRequiresFullAccess(body.permissionMode);
        params.permissionMode = body.permissionMode;
      }
    }
    if (creationNeedsFullAccess) svc.fullAccess(hash);
    if (provider?.create.mode === "with-first-message") {
      if (typeof body.prompt !== "string" || !body.prompt.trim())
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.missingPrompt);
      if (!sessionMessageFits(body.prompt, SESSION_MESSAGE_LIMITS.bytes))
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.promptTooLarge);
      params.prompt = body.prompt;
    }
  } else {
    params.sessionId = svc.field(body.sessionId);
  }
  const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
  if (svc.admission || (sessionId && svc.active.has(sessionId)))
    throw new WebAdmissionBusyError(
      svc.admissionHolder ?? (sessionId ? svc.active.get(sessionId) : undefined),
    );
  if (agent !== "claude-code" && svc.requests.has(requestId)) {
    control.priorUncertain = true;
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.duplicateRequest);
  }
  const stamp = svc.grantStamp(hash);
  const session = sessionId ? await svc.catalogSession(sessionId) : undefined;
  const workspaceId =
    operation === "create"
      ? params.workspaceId
      : session && (!claude || session.agent === agent)
        ? session.workspace_id
        : undefined;
  if (
    typeof workspaceId !== "string" ||
    !(await svc.workspaceAllowed(workspaceId, svc.grant(hash)))
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
  if (body.bootId !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
  if (stamp !== svc.grantStamp(hash))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
  if (releasing || ending) {
    if (!Number.isSafeInteger(body.expectedRevision) || Number(body.expectedRevision) < 0)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidRevision);
    const live = await svc.runtime({ operation: "live", sessionId, experimentalEnabled: true });
    params.expectedRevision = body.expectedRevision;
    params.runtimeBootId = svc.field(snapshotField(live, "runtimeBootId"));
    if (ending) params.endOwnedProcess = true;
  }
  svc.grant(hash, REMOTE_CAPABILITIES.device.manage);
  if (creationNeedsFullAccess) svc.fullAccess(hash);
  if (params.mode === "plan") svc.grant(hash, REMOTE_CAPABILITIES.device.settings);
  if (body.bootId !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
  if (stamp !== svc.grantStamp(hash))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
  if (svc.admission || (sessionId && svc.active.has(sessionId)))
    throw new WebAdmissionBusyError(
      svc.admissionHolder ?? (sessionId ? svc.active.get(sessionId) : undefined),
    );
  if (agent !== "claude-code" && svc.requests.has(requestId)) {
    control.priorUncertain = true;
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.duplicateRequest);
  }
  svc.rate(`control:${hash}`, 30);
  svc.setAdmissionHolder(webControlLock(operation));
  rememberRequest(svc.requests, requestId);
  control.dispatched = true;
  svc.requestTraces.get(res)?.markDispatched();
  const receipt = claude ? svc.options.receiptRequest : undefined;
  const pending = Promise.resolve()
    .then(() =>
      receipt
        ? dispatchClaude(managedRequest!, receipt, params)
        : agent === "codex" && operation === "reconcile"
          ? svc.requestSession(
              params,
              "codex",
              !svc.isFullAccess(svc.grant(hash, REMOTE_CAPABILITIES.device.manage)),
            )
          : managedRequest!(params),
    )
    .finally(() => {
      svc.setAdmissionHolder();
      // A managed request may settle after the HTTP timeout, including create
      // before a session id is known. Wake receipt reconciliation in either case.
      notifyControlChanged(svc, sessionId ?? "");
    });
  if (releasing && sessionId)
    void pending.then(
      (reply) => {
        if (snapshotField(reply, "accepted") === true) svc.scheduler?.sessionReleased(sessionId);
      },
      () => undefined,
    );
  if (operation === "reconcile" && sessionId)
    void pending.then(
      (reply) => {
        if (
          body.bootId === svc.bootId &&
          snapshotField(reply, "requestId") === requestId &&
          snapshotField(reply, "sessionId") === sessionId &&
          snapshotField(reply, "reconciled") === true
        )
          svc.receiptObservation.wakeSession(sessionId);
      },
      () => undefined,
    );
  const result = (await svc.runtime(params, pending)) as ManagedActionResult;
  svc.grant(hash, REMOTE_CAPABILITIES.device.manage);
  if (body.bootId !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
  if (verifyPolicyReply && result?.accepted === true && result.policyId !== params.policyId) {
    // Creation is empty: without permission proof the client must retain the first message.
    control.dispatched = false;
    control.priorUncertain = false;
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.createPermissionUnconfirmed);
  }
  if (operation !== "reconcile" && result?.accepted !== true) {
    if (
      result?.accepted === false &&
      result.completed === false &&
      result.requestId === requestId &&
      result.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched
    ) {
      control.dispatched = false;
      control.priorUncertain = false;
      if (result.reason === REMOTE_ERROR_CODES.antigravityCapacityBusy)
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.controlPreflightRejected, result.reason);
      const safeReasons: readonly RemoteErrorCode[] = [
        REMOTE_ERROR_CODES.webBusy,
        REMOTE_ERROR_CODES.unverifiedInstallation,
        REMOTE_ERROR_CODES.claudeSessionFingerprintChanged,
        REMOTE_ERROR_CODES.sessionBusy,
        REMOTE_ERROR_CODES.sessionCompacting,
        REMOTE_ERROR_CODES.sessionReleased,
        REMOTE_ERROR_CODES.sessionRetiring,
        REMOTE_ERROR_CODES.staleClaudeRevision,
        REMOTE_ERROR_CODES.codexOwnerBusy,
        REMOTE_ERROR_CODES.codexCliVersionTooOld,
        REMOTE_ERROR_CODES.codexCliUnavailable,
        REMOTE_ERROR_CODES.codexCliVersionUnavailable,
        REMOTE_ERROR_CODES.codexOwnerCheckUnavailable,
        REMOTE_ERROR_CODES.platformUnsupported,
        REMOTE_ERROR_CODES.unsupportedCodexCliVersion,
        REMOTE_ERROR_CODES.unsupportedModelDetail,
        REMOTE_ERROR_CODES.unsupportedEffortDetail,
        REMOTE_ERROR_CODES.unsupportedServiceTierDetail,
        REMOTE_ERROR_CODES.claudeStartupModelsUnavailable,
        REMOTE_ERROR_CODES.sessionManagedByAnotherRuntime,
        REMOTE_ERROR_CODES.pauseOriginalGoalBeforeHandoff,
        REMOTE_ERROR_CODES.hostQueuePending,
        REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
        REMOTE_ERROR_CODES.codexPolicyMismatch,
        REMOTE_ERROR_CODES.codexWorkspaceMismatch,
        REMOTE_ERROR_CODES.codexSandboxMismatch,
        REMOTE_ERROR_CODES.codexWritableRootsMismatch,
        REMOTE_ERROR_CODES.remoteEnvironmentNotSupported,
        REMOTE_ERROR_CODES.dshRuntimeOffline,
        REMOTE_ERROR_CODES.dshCreateAmbiguous,
        REMOTE_ERROR_CODES.dshModelsUnavailable,
        REMOTE_ERROR_CODES.dshCreateModelSelectionUnsupported,
        REMOTE_ERROR_CODES.dshCreateModelNotApplied,
        REMOTE_ERROR_CODES.dshCreatePermissionSelectionUnsupported,
        REMOTE_ERROR_CODES.dshCreatePermissionNotApplied,
        REMOTE_ERROR_CODES.invalidPolicy,
        // Starting DeepSeek Harness in the background, and a session another DSH holds.
        REMOTE_ERROR_CODES.dshStartFailed,
        REMOTE_ERROR_CODES.dshVersionUnsupported,
        REMOTE_ERROR_CODES.dshLauncherUnavailable,
        REMOTE_ERROR_CODES.dshExited,
        REMOTE_ERROR_CODES.dshSessionInUse,
        REMOTE_ERROR_CODES.workspaceUnavailable,
      ];
      throw new HttpError(
        409,
        safeReasons.find((reason) => reason === result.reason) ??
          continuationPreflightReason(result.reason),
      );
    }
    throw new HttpError(
      REMOTE_ERROR_CONTRACT.outcomeUnknown.http.overrides.runtimeResponseUnconfirmed,
      REMOTE_ERROR_CODES.outcomeUnknown,
    );
  }
  return svc.json(res, 200, result);
}

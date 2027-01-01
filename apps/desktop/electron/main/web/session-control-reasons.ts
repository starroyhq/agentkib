import {
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  parseRemoteErrorCode,
  SESSION_MESSAGE_LIMITS,
  sessionMessageFits,
  type SessionPendingInteraction,
} from "@agentkib/runtime-protocol";
import {
  isSerialQueueMode,
  settingsRevisionMatches,
  type ProviderValidation,
} from "@agentkib/backend/session-control-validation";
import type { HostQueueAdmissionTraceCheck } from "@agentkib/backend/control-delivery-trace";
import { correlatedControlOutcome } from "./conversation-transport";
import { snapshotField } from "./catalog-stream";
import { HttpError } from "./http-error";

export interface SessionActionSnapshot {
  revision: number;
  settingsRevisionFloor?: number;
  settingsScope?: string;
  sessionId?: string;
  runtimeBootId: string;
  workspaceId?: string;
  status?: string;
  turnId?: string;
  executionMode?: string;
  executionLocation?: string | null;
  ownershipReason?: string | null;
  queueAppendScope?: string | null;
}

export interface SessionTurnSnapshot {
  runtimeBootId?: string;
  revision?: number;
  status?: string;
  executionMode?: string;
  turnId?: string;
  sendEnabled?: boolean;
  sendAdmission?: string;
  sendAdmissionVersion?: number;
  sendClaimSequence?: number;
  stopEnabled?: boolean;
  questions?: {
    requestId: unknown;
    turnId: string;
    supported: boolean;
    questions: {
      id: string;
      multiSelect: boolean;
      allowCustom: boolean;
      options: { label: string }[];
    }[];
  }[];
  approvals?: {
    requestId: unknown;
    turnId: string;
    supported: boolean;
    availableDecisions: string[];
    decisionOptions?: { decision: unknown }[];
    requiresExtendedApproval?: boolean;
  }[];
}

export function readSessionTurnInput(
  operation: string,
  body: Record<string, unknown>,
  params: Record<string, unknown>,
  field: (value: unknown) => string,
  grantExtendedApproval: () => void,
  interactionDecisionId?: string,
) {
  const frozenText =
    body.text === undefined && body.historyReferences !== undefined ? "" : body.text;
  if (operation === "send") {
    if (
      typeof frozenText !== "string" ||
      (!frozenText.trim() &&
        body.historyReferences === undefined &&
        !(Array.isArray(body.attachmentIds) && body.attachmentIds.length)) ||
      !sessionMessageFits(frozenText, SESSION_MESSAGE_LIMITS.bytes)
    )
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidText);
    params.text = frozenText;
  } else if (operation === "stop") {
    params.turnId = field(body.turnId);
  } else if (operation === "answer") {
    params.turnId = field(body.turnId);
    params.questionId =
      typeof body.questionId === "number" &&
      Number.isSafeInteger(body.questionId) &&
      body.questionId >= 0
        ? body.questionId
        : field(body.questionId);
    if (!body.answers || typeof body.answers !== "object" || Array.isArray(body.answers))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidAnswers);
    const entries = Object.entries(body.answers);
    if (
      !entries.length ||
      entries.length > 32 ||
      entries.some(
        ([key, values]) =>
          !key ||
          key.length > 4096 ||
          !Array.isArray(values) ||
          !values.length ||
          values.length > 64 ||
          values.some(
            (value) =>
              typeof value !== "string" ||
              !value.trim() ||
              value.length > 4096 ||
              Buffer.byteLength(value, "utf8") > 8192,
          ) ||
          new Set(values).size !== values.length,
      )
    )
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidAnswers);
    params.answers = body.answers;
    if (body.answerNotes !== undefined) params.answerNotes = body.answerNotes;
  } else {
    params.turnId = field(body.turnId);
    params.approvalId =
      typeof body.approvalId === "number" && Number.isSafeInteger(body.approvalId)
        ? body.approvalId
        : field(body.approvalId);
    if (body.nativeDecision !== undefined) {
      grantExtendedApproval();
      if (JSON.stringify(body.nativeDecision).length > 16384)
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidDecision);
      params.nativeDecision = body.nativeDecision;
      params.decision = typeof body.decision === "string" ? body.decision : "native";
    } else if (!interactionDecisionId) params.decision = field(body.decision);
  }
  return frozenText;
}

export function validateSessionActionSnapshot(
  action: {
    operation: string;
    body: Record<string, unknown>;
    workspaceId: string;
    sessionId?: string;
    hash?: string;
  },
  snapshot: SessionActionSnapshot,
  policy: ProviderValidation,
  executionMode?: string,
  onQueueRefusal?: (check: HostQueueAdmissionTraceCheck) => void,
): string | undefined {
  const { operation, body, workspaceId, sessionId } = action;
  const append = policy.appendToCurrentQueue === true;
  if (append && snapshot.workspaceId && snapshot.workspaceId !== workspaceId)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
  // This proof is carried only by the bundled desktop renderer, through trusted local IPC.
  const desktopQueueBoot =
    operation === "queue-add" && action.hash === "desktop-local"
      ? body.desktopQueueRuntimeBootId
      : undefined;
  if (desktopQueueBoot !== undefined && desktopQueueBoot !== snapshot.runtimeBootId) {
    onQueueRefusal?.("boot-mismatch");
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleState);
  }
  const suppliedScope = operation === "queue-add" ? body.expectedQueueAppendScope : undefined;
  const queueBindingMatches =
    snapshot.workspaceId === workspaceId &&
    snapshot.executionMode === executionMode &&
    (snapshot.executionLocation === "agentkib" || snapshot.executionLocation === null) &&
    snapshot.ownershipReason === null;
  const queueAppendScope =
    suppliedScope !== undefined &&
    append &&
    typeof suppliedScope === "string" &&
    /^[0-9a-f]{64}$/.test(suppliedScope) &&
    suppliedScope === snapshot.queueAppendScope &&
    queueBindingMatches
      ? suppliedScope
      : undefined;
  const earlierQueueRevision =
    queueAppendScope &&
    Number.isSafeInteger(snapshot.revision) &&
    Number(body.expectedRevision) < snapshot.revision;
  const managedClaudeSteer =
    operation === "steer" &&
    executionMode === "claude-managed" &&
    snapshot.executionMode === executionMode;
  const sameTurn =
    managedClaudeSteer &&
    typeof body.turnId === "string" &&
    !!body.turnId &&
    body.turnId === snapshot.turnId;
  const settingsRevision =
    operation === "settings" &&
    (executionMode === "codex-managed" ||
      (executionMode === "acp-managed" &&
        typeof snapshot.settingsScope === "string" &&
        !!snapshot.settingsScope)) &&
    snapshot.executionMode === executionMode &&
    snapshot.settingsRevisionFloor !== undefined &&
    snapshot.sessionId === sessionId &&
    snapshot.workspaceId === workspaceId &&
    settingsRevisionMatches(
      body.expectedRevision,
      snapshot.revision,
      snapshot.settingsRevisionFloor,
    );
  if (
    !snapshot.runtimeBootId ||
    (operation === "settings" &&
      snapshot.settingsRevisionFloor !== undefined &&
      !settingsRevision) ||
    (suppliedScope !== undefined && !queueAppendScope) ||
    (managedClaudeSteer && !sameTurn) ||
    (operation !== "resume" &&
      snapshot.revision !== body.expectedRevision &&
      !earlierQueueRevision &&
      !settingsRevision &&
      !(sameTurn && Number(body.expectedRevision) < snapshot.revision)) ||
    (append && snapshot.executionMode && snapshot.executionMode !== executionMode) ||
    (policy.idleExecutionMode &&
      (snapshot.status !== "idle" || snapshot.executionMode !== policy.idleExecutionMode))
  ) {
    if (operation === "queue-add" && executionMode === "claude-managed" && onQueueRefusal) {
      if (!snapshot.runtimeBootId) onQueueRefusal("runtime-unavailable");
      else if (!queueBindingMatches) onQueueRefusal("binding-unavailable");
      else if (suppliedScope === undefined && Number(body.expectedRevision) < snapshot.revision)
        onQueueRefusal("scope-missing");
      else if (suppliedScope !== undefined && !queueAppendScope)
        onQueueRefusal(snapshot.queueAppendScope ? "scope-mismatch" : "scope-unavailable");
      else if (Number(body.expectedRevision) > snapshot.revision) onQueueRefusal("revision-ahead");
      else onQueueRefusal("revision-mismatch");
    }
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleState);
  }
  return queueAppendScope;
}

export function stopRefusal(snapshot: { turnId?: string; status?: string }, turnId: unknown) {
  if (snapshot.status === "idle") return REMOTE_ERROR_CODES.turnEnded;
  if (snapshot.turnId === turnId) return REMOTE_ERROR_CODES.stopUnavailable;
  if (typeof snapshot.turnId === "string" && snapshot.turnId) return REMOTE_ERROR_CODES.turnChanged;
  return REMOTE_ERROR_CODES.stopUnavailable;
}

export function pendingInteractionRefusal(
  snapshot: unknown,
  field: "approvals" | "questions",
  id: unknown,
  turnId: unknown,
) {
  const rows = snapshotField(snapshot, field);
  return Array.isArray(rows) &&
    rows.some(
      (row) => snapshotField(row, "requestId") === id && snapshotField(row, "turnId") === turnId,
    )
    ? REMOTE_ERROR_CODES.interactionNotActionable
    : REMOTE_ERROR_CODES.interactionNoLongerPending;
}

export function nativeApprovalOffered(
  approval: { availableDecisions: string[]; decisionOptions?: { decision: unknown }[] } | undefined,
  params: { decision?: unknown; nativeDecision?: unknown },
) {
  return (
    approval &&
    (params.nativeDecision !== undefined
      ? approval.decisionOptions?.some(
          (option) => JSON.stringify(option.decision) === JSON.stringify(params.nativeDecision),
        )
      : Array.isArray(approval.availableDecisions) &&
        approval.availableDecisions.includes(String(params.decision)))
  );
}

/** The owner-wait receipt marker is host routing metadata. */
export function projectQueueActionAck(ack: unknown): unknown {
  if (snapshotField(ack, "ownerWaitOnly") !== true) return ack;
  const { ownerWaitOnly: _ownerWaitOnly, ...publicAck } = ack as Record<string, unknown>;
  return publicAck;
}

export function interactionFor(
  interactions: readonly SessionPendingInteraction[] | undefined,
  kind: SessionPendingInteraction["kind"],
  requestId: unknown,
  turnId: unknown,
) {
  return interactions?.find(
    (item) =>
      item.kind === kind && item.binding.requestId === requestId && item.binding.turnId === turnId,
  );
}

export function hasPendingRows(snapshot: unknown, field: "approvals" | "questions"): boolean {
  const rows = snapshotField(snapshot, field);
  return (
    Array.isArray(rows) && rows.some((item) => typeof snapshotField(item, "turnId") === "string")
  );
}

export function expiredInteractionRefusal(result: unknown): boolean {
  const reason = snapshotField(result, "reason") ?? snapshotField(result, "error");
  return (
    typeof reason === "string" &&
    new Set([
      "stale-runtime-boot",
      "stale-or-disabled-control",
      "stale-turn",
      REMOTE_ERROR_CODES.staleClaudeRevision,
      "stale Claude revision",
      "stale Claude turn",
      "stale Claude question",
      "stale-dsh-revision",
      "stale Antigravity revision",
      "stale Antigravity turn",
      "missing-approval",
      "missing-question",
      "approval-unavailable",
      "question-unavailable",
      "interaction-answered-elsewhere",
      REMOTE_ERROR_CODES.interactionHandledElsewhere,
      REMOTE_ERROR_CODES.interactionStateChanged,
      REMOTE_ERROR_CODES.interactionNotActionable,
      REMOTE_ERROR_CODES.interactionNoLongerPending,
    ]).has(reason)
  );
}

/** The caller has already checked the receipt's device, operation and input binding. */
export function refusedReceiptReason(
  receipt: Record<string, unknown>,
  requestId: unknown,
  sessionId: unknown,
) {
  const { ack } = receipt;
  if (
    typeof requestId !== "string" ||
    typeof sessionId !== "string" ||
    receipt.requestId !== requestId ||
    receipt.sessionId !== sessionId ||
    receipt.status !== REMOTE_CONTROL_OUTCOMES.notDispatched ||
    snapshotField(ack, "completed") !== false ||
    correlatedControlOutcome(ack, requestId, sessionId, receipt.runtimeBootId) !==
      REMOTE_CONTROL_OUTCOMES.notDispatched
  )
    return undefined;
  return (
    parseRemoteErrorCode(snapshotField(ack, "reason")) ??
    parseRemoteErrorCode(snapshotField(ack, "error"))
  );
}

/** The caller has verified a matching, undispatched refusal. */
export function settingsActionRefusal(operation: string, reason: unknown) {
  if (operation === "settings" && reason === REMOTE_ERROR_CODES.staleClaudeRevision)
    return HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleState, reason);
}

/** Preserve model guidance only for a correlated refusal on the original send. */
export function sendModelReceiptRefusal(operation: string, reason: unknown) {
  if (operation !== "send") return;
  if (reason === REMOTE_ERROR_CODES.accountRestricted)
    return HttpError.fromContract(REMOTE_ERROR_CONTRACT.accountRestricted);
  if (reason === REMOTE_ERROR_CODES.modelUnverified)
    return HttpError.fromContract(REMOTE_ERROR_CONTRACT.modelUnverified);
}

/** Only validations inside the AgentKib-owned serial queue transaction can issue these receipts. */
function serialQueueTransactionReason(operation: string, executionMode: unknown, reason: unknown) {
  if (!isSerialQueueMode(executionMode)) return undefined;
  if (operation === "queue-add" && reason === REMOTE_ERROR_CODES.queueLimit) return reason;
  if (operation === "queue-reorder" && reason === REMOTE_ERROR_CODES.staleQueueOrder) return reason;
  if (
    (operation === "queue-update" || operation === "queue-delete") &&
    reason === REMOTE_ERROR_CODES.queueItemUnavailableDetail
  )
    return reason;
}

export function queueActionRefusal(operation: string, executionMode: unknown, reason: unknown) {
  if (
    operation === "queue-add" &&
    executionMode === "codex-managed" &&
    reason === REMOTE_ERROR_CODES.staleState
  )
    return HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleState);
  if (
    operation === "queue-delete" &&
    (executionMode === "claude-managed" || executionMode === "claude-follower")
  ) {
    // Keep the detailed refusal in the receipt. Queue deletion uses the public HTTP error codes.
    if (reason === REMOTE_ERROR_CODES.staleClaudeRevision)
      return HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleState);
    if (
      executionMode === "claude-managed" &&
      reason === REMOTE_ERROR_CODES.queueItemUnavailableDetail
    )
      return HttpError.fromContract(REMOTE_ERROR_CONTRACT.queueItemUnavailable);
  }
  if (
    operation === "queue-add" &&
    executionMode === "claude-managed" &&
    reason === REMOTE_ERROR_CODES.staleClaudeRevision
  )
    return HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleState, reason);
  const serial = serialQueueTransactionReason(operation, executionMode, reason);
  if (serial) return HttpError.fromContract(REMOTE_ERROR_CONTRACT.requestFailed, serial);
}

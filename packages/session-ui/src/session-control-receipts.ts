import { isQueueResumeRefusal } from "./conversation/sessions/queue-pause-recovery";
import { sessionDegradationMemory } from "./conversation/sessions/session-control-notice";
import { useEffect, useRef } from "react";
import {
  ApiError,
  isLegacyPreparedReceipt,
  isSessionSettingsAction,
  managedAgentOf,
  matchesSettingsAck,
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES,
  settledReceipt,
  type Access,
  type ControlReceipt,
  type ConversationSessionSummary,
  type Live,
  type SessionAction,
  type SessionActionBody,
  type SessionActionResult,
  type SessionCapabilities,
  type WebClient,
} from "@agentkib/web-client";
import {
  isQueuedSendAcknowledgement,
  sessionControlRefusalReason,
  type ControlNotice,
  type NotDispatchedReason,
  type SessionControlPending,
} from "./session-control";
import {
  findSourceSessionInput,
  matchesSourceSessionInputReceipt,
} from "./session-continuation-drafts";
import { canDeleteLockedQueue, sessionQueuePanel } from "./agents/session-queue";

export function sessionActionRefusalReason(
  action: SessionAction,
  agent?: string,
  refusal?: ApiError,
) {
  if (action === "queue-resume" && refusal) {
    const { reason, code } = refusal;
    if (reason && isQueueResumeRefusal(reason)) return reason;
    if (isQueueResumeRefusal(code)) return code;
  }
  return sessionControlRefusalReason(agent, refusal?.code);
}

export function useTerminalFormInvalidation(
  live: Live | undefined,
  selected: string,
  online: boolean,
  setModal: (value: undefined) => void,
  setHistorySearchOpen: (value: boolean) => void,
) {
  const binding = useRef<{ sessionId: string; mode?: string; generation?: string }>(undefined);
  const present = !!live;
  const mode = live?.executionMode;
  const generation = live?.connectionGeneration;
  useEffect(() => {
    const previous = binding.current;
    binding.current = present ? { sessionId: selected, mode, generation } : undefined;
    const changed =
      previous?.sessionId === selected &&
      (previous.mode === "claude-follower" || mode === "claude-follower") &&
      (previous.mode !== mode || previous.generation !== generation);
    if (!changed && !(mode === "claude-follower" && !online)) return;
    setModal(undefined);
    setHistorySearchOpen(false);
  }, [selected, present, mode, generation, online, setModal, setHistorySearchOpen]);
}
import {
  forgetPending,
  isSessionInputControl,
  readPending,
  type PendingControl,
} from "./conversation/sessions/pending-controls";
import type { useInteractionOutcomes } from "./interaction-outcomes";
import { retryBusyRead } from "./session-read-retry";
import type { InteractionLocale } from "./interaction-model";

type DisplayTitle = (title: string | null | undefined, untitled: string) => string;

export function controllerDisplayFields({
  current,
  sessions,
  locale,
  desktop,
  untitled,
  unknown,
  displaySessionTitle,
}: {
  current?: ConversationSessionSummary;
  sessions: readonly ConversationSessionSummary[];
  locale: InteractionLocale;
  desktop: boolean;
  untitled: string;
  unknown: string;
  displaySessionTitle: DisplayTitle;
}) {
  const currentTitle = displaySessionTitle(current?.title, untitled);
  const formatCatalogTime = (value?: string | null) =>
    value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString(locale) : unknown;
  const sourceTitle = (id: string) => {
    const source = sessions.find((session) => session.id === id);
    return source ? displaySessionTitle(source.title, untitled) : desktop ? id : undefined;
  };
  return { currentTitle, formatCatalogTime, sourceTitle };
}

export function clearNoticeOnHealthyRefresh<
  T extends { notice?: ControlNotice; reason?: NotDispatchedReason; source?: string },
>(previous: T, live: { sessionId?: string; reason?: string } | undefined, selected: string): T {
  const clear =
    previous.notice === "uncertain" ||
    (previous.notice === "notDispatched" &&
      previous.reason === "codex-desktop-ipc-unavailable" &&
      (!live || live.sessionId !== selected || live.reason !== "codex-desktop-ipc-unavailable"));
  return clear
    ? { ...previous, notice: undefined, reason: undefined, source: undefined }
    : previous;
}

export async function abandonControlObservation(
  client: WebClient,
  requestId: string,
  sessionId: string,
  scope: string,
  durableScope: { current: string | undefined },
  reconcile: (sessionId: string, requestId: string) => Promise<unknown>,
) {
  await reconcile(sessionId, requestId);
  if (
    scope !== durableScope.current ||
    !readPending(scope).some((item) => item.requestId === requestId)
  )
    return false;
  try {
    const outcome = await client.abandonOutcome(requestId, sessionId);
    if (!outcome.abandoned) {
      await reconcile(sessionId, requestId);
      return false;
    }
  } catch (error) {
    // Older hosts have no transport-fence abandonment endpoint.
    if (!(error instanceof ApiError && error.status === 404)) throw error;
  }
  return scope === durableScope.current;
}

export function sessionActionOutcomeUnknown(live?: Live, capabilities?: SessionCapabilities) {
  const reason = REMOTE_ERROR_CODES.controlOutcomeUnconfirmed;
  return (
    live?.status === "outcome-unknown" || live?.reason === reason || capabilities?.reason === reason
  );
}

export function queueAppendEvidence(live: Live, desktop: boolean) {
  return {
    ...(live.queueAppendScope && { expectedQueueAppendScope: live.queueAppendScope }),
    ...(desktop &&
      live.executionMode === "claude-managed" && {
        desktopQueueRuntimeBootId: live.runtimeBootId ?? null,
      }),
  };
}

export function matchesQueueAppendState(previous: Live, next?: Live): next is Live {
  return (
    !!next &&
    next.sessionId === previous.sessionId &&
    next.runtimeBootId === previous.runtimeBootId &&
    next.executionMode === previous.executionMode &&
    next.connectionGeneration === previous.connectionGeneration &&
    (previous.executionMode !== "claude-managed" ||
      (previous.queueAppendScope
        ? next.queueAppendScope === previous.queueAppendScope &&
          (next.executionLocation === "agentkib" || next.executionLocation === null) &&
          !next.ownershipReason
        : !next.queueAppendScope &&
          next.executionLocation === previous.executionLocation &&
          next.ownershipReason === previous.ownershipReason)) &&
    !sessionActionOutcomeUnknown(next)
  );
}

export function sameQueueAppendSession(
  session: ConversationSessionSummary | undefined,
  catalog: readonly ConversationSessionSummary[],
) {
  return (
    !!session &&
    catalog.some(
      ({ id, agent, workspace_id }) =>
        id === session.id && agent === session.agent && workspace_id === session.workspace_id,
    )
  );
}

export async function refreshQueueAppendRevision(
  live: Live,
  stillCurrent: () => boolean,
  verifyAccess: () => Promise<unknown>,
  readLive: () => Promise<Live>,
) {
  if (
    !live.queueAppendScope ||
    !live.runtimeBootId ||
    !stillCurrent() ||
    !(await verifyAccess()) ||
    !stillCurrent()
  )
    return;
  const next = await retryBusyRead(() => {
    if (!stillCurrent()) throw new DOMException("Session scope changed", "AbortError");
    return readLive();
  });
  if (matchesQueueAppendState(live, next) && Number.isSafeInteger(next.revision))
    return next.revision;
}

export function isDismissibleOwnerWait(state: Live | undefined, id: string, requestId?: string) {
  const wait = state?.ownerWait;
  return (
    state?.sessionId === id &&
    wait?.source === "user" &&
    wait.status === "paused" &&
    wait.dismissible === true &&
    wait.requestId === requestId
  );
}

/** Only an explicitly unexecuted append may create a second command identity. */
export async function retryStaleQueueAppend<T>(
  action: SessionAction,
  attempt: (revision?: number) => Promise<T>,
  refreshRevision: () => Promise<number | undefined>,
  stillCurrent: () => boolean,
): Promise<T> {
  try {
    return await attempt();
  } catch (error) {
    if (
      action !== "queue-add" ||
      !(error instanceof ApiError) ||
      error.controlOutcome !== REMOTE_CONTROL_OUTCOMES.notDispatched ||
      ![REMOTE_ERROR_CODES.staleState, REMOTE_ERROR_CODES.staleClaudeRevision].some(
        (reason) => reason === (error.reason ?? error.code),
      )
    )
      throw error;
    const revision = await refreshRevision().catch(() => undefined);
    if (revision === undefined || !stillCurrent()) throw error;
    return attempt(revision);
  }
}

export function matchesPendingSettingsReceipt(
  result: Extract<ControlReceipt, { found: true }>,
  entry: PendingControl,
) {
  if (
    !isLegacyPreparedReceipt(result, entry.requestId) &&
    ((result.runtimeBootId &&
      entry.runtimeBootId &&
      result.runtimeBootId !== entry.runtimeBootId) ||
      (result.expectedRevision != null &&
        entry.expectedRevision !== undefined &&
        result.expectedRevision !== entry.expectedRevision))
  )
    return false;
  return (
    result.status !== "accepted" ||
    (!!entry.sessionId && matchesSettingsAck(result.ack, entry.requestId, entry.sessionId))
  );
}

export function canActDuringRecovery(
  action: SessionAction,
  state: SessionCapabilities | undefined,
  live: Live | undefined,
  access?: Access | null,
) {
  return action === "fork"
    ? state?.features["recovery-fork"]?.available === true
    : action === "queue-delete" && canDeleteLockedQueue(live, state, access);
}

export function sessionActionConnectionReady(
  action: SessionAction,
  state: {
    online: boolean;
    controlReady: boolean;
    capabilities?: SessionCapabilities;
    live?: Live;
    access?: Access | null;
  },
) {
  return (
    action === "inspect" ||
    action === "resume" ||
    (state.online &&
      (state.controlReady ||
        action === "fork" ||
        canActDuringRecovery(action, state.capabilities, state.live, state.access)))
  );
}

export function isModelRefusalReason(reason: string | undefined): boolean {
  return (
    reason === "unsupported-model" ||
    reason === "unsupported-effort" ||
    reason === "account-restricted" ||
    reason === "model-unverified"
  );
}

export function settingsNoticeGroup(
  fields: Partial<SessionActionBody>,
): "model" | "permissions" | "settings" {
  const model = ["model", "effort", "serviceTierId", "restoreDefaults"].some((key) =>
    Object.hasOwn(fields, key),
  );
  const permission = ["policyId", "permissionMode", "mode"].some((key) =>
    Object.hasOwn(fields, key),
  );
  return model === permission ? "settings" : model ? "model" : "permissions";
}

export type SettingsFeedback = {
  scope: string;
  sessionId: string;
  requestId?: string;
  target: ReturnType<typeof settingsNoticeGroup>;
  modelDraftWrite?: boolean;
  status: "writing" | "uncertain" | "notDispatched";
  reason?: string;
};

export function settleSettingsWriteAfterLeaving(
  proof: SettingsWriteProof,
  modelDraftWrite: boolean,
) {
  if (!modelDraftWrite || proof.status === "unknown") return;
  if (proof.status === "not-dispatched") throw proof.error;
  return proof.result;
}

export function describeSettingsWrite(
  action: SessionAction,
  fields: Partial<SessionActionBody>,
  scope: string,
  sessionId: string,
  requestId: string,
  modelDraftWrite: boolean,
) {
  return {
    scope,
    sessionId,
    requestId,
    modelDraftWrite,
    target: action === "open-model-picker" ? ("model" as const) : settingsNoticeGroup(fields),
  };
}

export function closeSettingsWriteFeedback(
  previous: SettingsFeedback | undefined,
  scope: string,
  sessionId: string,
  requestId: string,
) {
  return previous?.scope === scope &&
    previous.sessionId === sessionId &&
    previous.requestId === requestId &&
    previous.status === "writing"
    ? undefined
    : previous;
}

export function settleSessionInputReceipt(
  client: WebClient,
  access: Access | undefined,
  catalog: readonly ConversationSessionSummary[],
  entry: PendingControl,
  result: Extract<ControlReceipt, { found: true }>,
) {
  if (!isSessionInputControl(entry.kind)) return true;
  if (isLegacyPreparedReceipt(result, entry.requestId))
    return !findSourceSessionInput(client, entry.requestId);
  const retiredUnknown =
    result.status === "unknown" && result.ack?.recovery === "orphaned-claude-command";
  if (
    result.status !== REMOTE_CONTROL_OUTCOMES.notDispatched &&
    result.status !== "accepted" &&
    !retiredUnknown
  )
    return false;
  if (
    !entry.sessionId ||
    result.requestId !== entry.requestId ||
    result.sessionId !== entry.sessionId ||
    result.operation !== entry.kind ||
    (result.ack?.requestId !== undefined && result.ack.requestId !== entry.requestId) ||
    (result.ack?.sessionId !== undefined && result.ack.sessionId !== entry.sessionId)
  )
    return false;
  const current = catalog.find(({ id }) => id === entry.sessionId);
  const ack = result.ack as
    | (NonNullable<typeof result.ack> & {
        controlOutcome?: string;
        executionMode?: string;
        runtimeBootId?: string | null;
        completed?: boolean;
      })
    | undefined;
  const expectedExecutionModes: Record<string, readonly string[]> = {
    antigravity: ["acp-managed", "antigravity-acp-managed"],
    "claude-code": ["claude-managed", "claude-follower"],
    codex: ["codex-managed", "codex-follower"],
    devin: ["devin-print"],
    "deepseek-harness": ["managed-resume", "dsh-follower"],
  };
  const executionModes = current ? expectedExecutionModes[current.agent] : undefined;
  if (
    !current ||
    (current.workspace_id !== undefined &&
      result.workspaceId !== undefined &&
      result.workspaceId !== current.workspace_id) ||
    (entry.workspaceId !== undefined &&
      result.workspaceId !== undefined &&
      result.workspaceId !== entry.workspaceId) ||
    (executionModes &&
      typeof result.executionMode === "string" &&
      !executionModes.includes(result.executionMode)) ||
    (ack?.executionMode && (!executionModes || !executionModes.includes(ack.executionMode))) ||
    (ack?.runtimeBootId !== undefined && ack.runtimeBootId !== result.runtimeBootId) ||
    (ack?.controlOutcome !== undefined && ack.controlOutcome !== result.status) ||
    (result.status === REMOTE_CONTROL_OUTCOMES.notDispatched &&
      (ack?.accepted === true || ack?.completed === true || ack?.queuedSubmission !== undefined))
  )
    return false;
  const evidence = {
    action: result.operation ?? undefined,
    runtime: result.runtimeBootId ?? undefined,
    revision: result.expectedRevision ?? undefined,
  };
  if (!matchesSourceSessionInputReceipt(client, current, access, entry.requestId, evidence))
    return false;
  sessionDegradationMemory(client).settleInput(
    client,
    current,
    access,
    entry.requestId,
    result.status === "accepted"
      ? { kind: "accepted" }
      : result.status === REMOTE_CONTROL_OUTCOMES.notDispatched &&
          !isLegacyPreparedReceipt(result, entry.requestId)
        ? { kind: "refused", reason: receiptRefusalReason(result, current?.agent) }
        : undefined,
    evidence,
  );
  return true;
}

export function sessionInputReceiptPresentation(
  entry: PendingControl,
  result: Extract<ControlReceipt, { found: true }>,
  draft: { onRefused?: () => void; text: string } | undefined,
  currentText: string,
) {
  const notice: ControlNotice | undefined =
    result.status === "unknown"
      ? undefined
      : result.status === "accepted"
        ? "accepted"
        : "notDispatched";
  return {
    notice,
    source: entry.kind !== "create" ? entry.kind : undefined,
    clearDraft: result.status === "accepted" && !!draft?.text && currentText === draft.text,
    restored:
      result.status === REMOTE_CONTROL_OUTCOMES.notDispatched && !currentText && !draft?.onRefused
        ? draft?.text
        : undefined,
    // A receipt confirms admission, never resolves native approvals.
    receipt:
      result.status === "accepted" &&
      !(entry.kind === "send" && isQueuedSendAcknowledgement(result.ack))
        ? {
            sessionId: result.sessionId,
            requestId: entry.requestId,
            turnId: result.turnId ?? undefined,
            observedActive: entry.kind !== "send",
          }
        : undefined,
  };
}

export function receiptRefusalReason(
  result: Extract<ControlReceipt, { found: true }>,
  agent: string | undefined,
) {
  if (
    result.status === REMOTE_CONTROL_OUTCOMES.notDispatched &&
    !isLegacyPreparedReceipt(result, result.requestId)
  )
    return sessionControlRefusalReason(agent, result.ack?.reason, result.ack?.error);
}

export function settleWebSettingsFeedback(
  previous: SettingsFeedback | undefined,
  result: Extract<ControlReceipt, { found: true }>,
  scope: string,
  sessionId: string,
  reason: string | undefined,
): SettingsFeedback | undefined {
  if (previous?.requestId && previous.requestId !== result.requestId) return previous;
  if (result.status !== REMOTE_CONTROL_OUTCOMES.notDispatched) return;
  return {
    scope,
    sessionId,
    requestId: result.requestId,
    target: previous?.sessionId === sessionId ? previous.target : "settings",
    status: "notDispatched",
    reason,
  };
}

export function reconciledSettingsFeedback(
  previous: SettingsFeedback | undefined,
  input: {
    scope: string;
    sessionId: string;
    desktop: boolean;
    pendingRequestId?: string;
    resolvedRequestId?: string;
    refusal?: string;
    awaitsReceiptResponse: (requestId: string) => boolean;
  },
): SettingsFeedback | undefined {
  const {
    scope,
    sessionId,
    desktop,
    pendingRequestId,
    resolvedRequestId,
    refusal,
    awaitsReceiptResponse,
  } = input;
  const scoped = previous?.scope === scope && previous.sessionId === sessionId;
  if (pendingRequestId !== undefined) {
    if (
      scoped &&
      ((previous.status === "uncertain" && previous.requestId === pendingRequestId) ||
        (previous.status === "writing" &&
          previous.requestId &&
          awaitsReceiptResponse(previous.requestId)))
    )
      return previous;
    return {
      scope,
      sessionId,
      requestId: pendingRequestId,
      target: desktop && scoped ? previous.target : "settings",
      status: "uncertain",
    };
  }
  if (scoped && previous.requestId && previous.requestId !== resolvedRequestId) return previous;
  return refusal
    ? {
        scope,
        sessionId,
        requestId: resolvedRequestId,
        target: scoped ? previous.target : "settings",
        status: "notDispatched",
        reason: refusal,
      }
    : undefined;
}

export function dispatchSessionAction(
  client: WebClient,
  agent: string | undefined,
  action: SessionAction,
  body: SessionActionBody,
): Promise<SessionActionResult> {
  if (
    sessionQueuePanel(agent)?.surface === "basic" &&
    ["queue-add", "queue-update", "queue-delete", "queue-pause", "queue-resume"].includes(action)
  ) {
    return client.request<SessionActionResult>("managed/action", {
      ...body,
      operation: action,
      agent,
    });
  }
  const managed = managedAgentOf(agent);
  if (!managed) return Promise.reject(new ApiError(409, "operation_unavailable", "not-dispatched"));
  return client.sessionAction(action, body, managed);
}

export async function readPendingControlReceipt(client: WebClient, entry: PendingControl) {
  const receipt = await client.receipt(entry.requestId).catch((error: unknown) => {
    // Access loss is a session error. An unavailable settings receipt can be read again.
    if (
      !isSessionSettingsAction(entry.kind) ||
      (error instanceof ApiError && [401, 403].includes(error.status))
    )
      throw error;
    return undefined;
  });
  if (!receipt?.found) return;
  if (
    entry.kind === "queue-resume" &&
    receipt.recovery === undefined &&
    ((entry.runtimeBootId &&
      receipt.runtimeBootId &&
      entry.runtimeBootId !== receipt.runtimeBootId) ||
      (entry.workspaceId && receipt.workspaceId && entry.workspaceId !== receipt.workspaceId) ||
      (receipt.ack?.requestId && receipt.ack.requestId !== entry.requestId) ||
      (receipt.ack?.sessionId && receipt.ack.sessionId !== entry.sessionId))
  )
    return;
  if (settledReceipt(receipt, entry)) return receipt;
  // Retirement releases this client's fence but does not establish what the command did.
  if (
    receipt.status === "unknown" &&
    receipt.requestId === entry.requestId &&
    receipt.sessionId === entry.sessionId &&
    receipt.operation === entry.kind &&
    receipt.executionMode === "claude-managed" &&
    receipt.completionObserved === false &&
    receipt.ack?.recovery === "orphaned-claude-command" &&
    receipt.ack.accepted === false &&
    receipt.ack.completed === false
  )
    return receipt;
}

export async function reconcileControlReceipt(
  client: WebClient,
  scope: string,
  entry: PendingControl,
  current: () => boolean,
  record?: ReturnType<typeof useInteractionOutcomes>["record"],
) {
  const result = await readPendingControlReceipt(client, entry).catch((error: unknown) => {
    if (
      !entry.interaction ||
      (error instanceof ApiError && (error.status === 401 || error.status === 403))
    )
      throw error;
    return undefined;
  });
  if (!result && !entry.interaction) return;
  // Continue or a late original response may have settled the entry during the read.
  if (!current() || !readPending(scope).some((item) => item.requestId === entry.requestId)) return;
  if (!entry.interaction) return result;
  if (
    !result ||
    (result.status !== "accepted" && result.status !== REMOTE_CONTROL_OUTCOMES.notDispatched) ||
    (result.sessionId != null && result.sessionId !== entry.sessionId) ||
    (result.operation != null && result.operation !== entry.kind) ||
    (result.turnId != null && result.turnId !== entry.interaction.turnId) ||
    (entry.runtimeBootId &&
      "runtimeBootId" in result &&
      result.runtimeBootId &&
      result.runtimeBootId !== entry.runtimeBootId)
  ) {
    record?.(entry, "unconfirmed");
    return;
  }
  forgetPending(scope, entry.requestId, result.status);
  return result;
}

export function completedForkReceipt(
  receipt: Extract<ControlReceipt, { found: true }>,
  entry: SessionControlPending,
  runtimeBootId?: string,
) {
  if (
    isLegacyPreparedReceipt(receipt, entry.requestId) ||
    receipt.ack?.accepted !== true ||
    receipt.ack.completed !== true ||
    receipt.ack.requestId !== entry.requestId ||
    typeof receipt.ack.sessionId !== "string" ||
    !receipt.ack.sessionId ||
    receipt.ack.sessionId === entry.sessionId ||
    (runtimeBootId !== undefined && receipt.runtimeBootId !== runtimeBootId)
  )
    return undefined;
  return receipt.ack.sessionId;
}

type SettingsWriteProof =
  | { status: "accepted"; result: SessionActionResult }
  | { status: "not-dispatched"; reasons: (string | undefined)[]; error: ApiError }
  | { status: "unknown"; error: unknown };

/** A missing response can trigger a receipt read. The mutation is never replayed. */
export async function verifySettingsWrite({
  client,
  action,
  body,
  runtimeBootId,
  perform,
  stillCurrent,
  allowReceiptWithoutRuntime = false,
}: {
  client: WebClient;
  action: SessionAction;
  body: SessionActionBody;
  runtimeBootId?: string;
  perform: (body: SessionActionBody) => Promise<SessionActionResult>;
  stillCurrent: () => boolean;
  /** Compatibility with desktop hosts whose stored receipts lack runtime metadata. */
  allowReceiptWithoutRuntime?: boolean;
}): Promise<SettingsWriteProof> {
  const { requestId, sessionId, expectedRevision } = body;
  let failure: unknown;
  try {
    const result = await perform(body);
    if (matchesSettingsAck(result, requestId, sessionId, runtimeBootId))
      return { status: "accepted", result };
    failure = new ApiError(502, "outcome_unknown", "unknown");
  } catch (error) {
    if (error instanceof ApiError && error.controlOutcome === "not-dispatched")
      return { status: "not-dispatched", reasons: [error.code], error };
    failure = error;
  }
  if (!stillCurrent()) return { status: "unknown", error: failure };
  const receipt = await client.receipt(requestId).catch(() => undefined);
  if (!receipt?.found) return { status: "unknown", error: failure };
  if (isLegacyPreparedReceipt(receipt, requestId))
    return {
      status: "not-dispatched",
      reasons: [],
      error: new ApiError(409, "request-interrupted", "not-dispatched"),
    };
  if (
    (runtimeBootId !== undefined &&
      receipt.runtimeBootId !== runtimeBootId &&
      !(allowReceiptWithoutRuntime && !receipt.runtimeBootId)) ||
    (receipt.expectedRevision != null && receipt.expectedRevision !== expectedRevision)
  )
    return { status: "unknown", error: failure };
  const status = settledReceipt(receipt, { requestId, sessionId, kind: action });
  if (status === "accepted" && matchesSettingsAck(receipt.ack, requestId, sessionId))
    return { status, result: receipt.ack };
  if (status === "not-dispatched") {
    const reason = receipt.ack?.reason ?? receipt.ack?.error;
    return {
      status,
      reasons: [receipt.ack?.reason, receipt.ack?.error],
      error: new ApiError(409, reason ?? "request_failed", "not-dispatched"),
    };
  }
  return { status: "unknown", error: failure };
}

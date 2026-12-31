import type { ControlEvidenceCheck } from "./conversation/sessions/session-send-admission";
import type { SessionStopAdmission } from "./conversation/sessions/session-send-admission";
import { useEffect, useMemo, useState, type RefObject } from "react";
import {
  ApiError,
  isClaudeCommandRefusal,
  isDshCommandRefusal,
  managedAgentOf,
  needsDurableReceipt,
  parseClaudeSlashCommand,
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES,
  sessionProviderDeclaration,
  type Access,
  type Approval,
  type ConversationEvent,
  type ControlReceipt,
  type ConversationEventPage,
  type ConversationSessionSummary,
  type ClaudeCommandRefusal,
  type Decision,
  type DshCommandRefusal,
  type Live,
  type ResolvedHistoryReference,
  type SessionCapabilities,
  type SessionActionBody,
  type SessionActionResult,
  type UserQuestionRequest,
  type WebClient,
} from "@agentkib/web-client";
import { isValidMessage, publishSessionInvalidation } from "@agentkib/conversation-state";
import { sessionMessageLimit } from "@agentkib/web-client";
import {
  isWorkspaceResumeSend,
  type WorkspaceResumeIntent,
  type WorkspaceResumeTickets,
} from "./agents/codex/workspace-resume";
import { sameAccessScope } from "./conversation/sessions/session-online-degradation";
import { canSubmitGoalDraft } from "./session-composer-capabilities";
import { capabilityAccessBinding } from "./use-session-capabilities";
import { answerRequestBody } from "./interaction-model";
import type {
  InteractionIdentity,
  InteractionOperation,
  InteractionOutcome,
} from "./interaction-outcomes";
import {
  matchesControlWorkspace,
  readBeforeSend,
  refreshRefusedSend,
  retryBusyRead,
  type SessionRefresh,
} from "./session-read-retry";
import {
  hostAdmitsManagedSend,
  isUnexecutedStaleControl,
  sameModelSendState,
  sessionControlAvailability,
  sessionStopCapabilityAllows,
} from "./agents/session-turn-controls";
import {
  matchingSendSettings,
  sameRetrySendSettings,
  settingsRevisionForSend,
  type CommittedSettings,
} from "./composer-model-draft";
import { correlateSendPreviews } from "./send-preview-correlation";
import type {
  SendDraftContext,
  useRefusedSends,
  useSendDraftRegistration,
} from "./session-send-drafts";
import {
  assertAcceptedSend,
  explainRefusedStructuredSend,
  isHostQueuedSend,
  type SendAcknowledgement,
  type SendDraftRefusal,
} from "./session-send-recovery";
import {
  claimSourceSessionInput,
  type SourceSessionInputClaim,
} from "./session-continuation-drafts";
import {
  classifyInteractionRefusal,
  trackSessionInput,
  type ControlNotice,
} from "./conversation/sessions/session-control-notice";
export {
  classifyInteractionRefusal,
  retryDraftItems,
  trackSessionInput,
  type ControlNotice,
  type InteractionRefusalCardState,
} from "./conversation/sessions/session-control-notice";
import type {
  ActiveControlReceipt,
  LastControlReceipt,
  SessionControlPending,
} from "./conversation/sessions/session-controller-types";
export type { SessionControlPending } from "./conversation/sessions/session-controller-types";
export interface OutcomeDraftItems {
  continuationInput?: SourceSessionInputClaim;
  resourceSelections: readonly symbol[];
  historyReferences: readonly ResolvedHistoryReference[];
}

export interface OutcomeDraftPayload extends OutcomeDraftItems {
  attachmentIds: readonly string[];
  onRefused?: () => void;
}

export interface PendingSend {
  text: string;
  requestId?: string;
  /** Retains the mounted message bubble when an unexecuted request gets a new ID. */
  presentationId?: string;
  afterEventId?: string;
  /** Earlier sends at the same boundary, newest first. */
  precedingRequestIds?: readonly string[];
  sending?: boolean;
  recover?: () => void;
  attachmentNames?: readonly string[];
  attachmentFiles?: readonly File[];
}
export type PendingSendPreview = PendingSend & {
  requestId: string;
  nativeMessageId?: string;
};

/** The control call a notice came from; the interaction card shows its own outcomes. */
export type ControlKind = "send" | "stop" | "approve" | "answer";
import { sessionDegradationEntry, type DegradedWriteRefusal } from "./agents/session-degradation";
import { DEVIN_TURN_REASONS } from "./devin-terminal";
const modelRefusalReasons = [
  "unsupported-model",
  "unsupported-effort",
  "account-restricted",
] as const;
type ModelRefusal = (typeof modelRefusalReasons)[number];
export function isModelRefusalReason(value: unknown): value is ModelRefusal {
  return modelRefusalReasons.some((reason) => reason === value);
}
type CodexSettingsRecoveryReason =
  | ModelRefusal
  | "native-model-unconfirmed"
  | "native-effort-unconfirmed"
  | "codex-desktop-ipc-unavailable";
type ClaudeSettingsReason = "claude-model-unsupported" | "claude-effort-unsupported";
type AttachmentRefusal =
  | "model-images-unsupported"
  | "attachment-invalid"
  | "attachment-changed"
  | "attachment-unavailable"
  | "invalid_attachment_image";
const attachmentRefusals: ReadonlySet<string> = new Set<AttachmentRefusal>([
  "model-images-unsupported",
  "attachment-invalid",
  "attachment-changed",
  "attachment-unavailable",
  "invalid_attachment_image",
]);
type DshCommandReason = DshCommandRefusal | "dsh-command-unavailable";
type DevinRefusal =
  | "devin-login-required"
  | "devin-workspace-untrusted"
  | "devin-cli-unavailable"
  | "devin-cli-update-required"
  | "devin-run-failed"
  | "unsupported_permission_mode"
  | "unsupported-service-tier"
  | "devin-session-not-found"
  | "session-open-elsewhere"
  | "attachments-unsupported";

export type NotDispatchedReason =
  | DegradedWriteRefusal
  | CodexSettingsRecoveryReason
  | ClaudeCommandRefusal
  | ClaudeSettingsReason
  | AttachmentRefusal
  | SendDraftRefusal
  | DshCommandReason
  | DevinRefusal;

function modelRefusal(reasons: (string | undefined)[]): ModelRefusal | undefined {
  if (reasons.includes("account-restricted")) return "account-restricted";
  if (reasons.includes("unsupported-model") || reasons.includes("unsupported_model"))
    return "unsupported-model";
  if (reasons.includes("unsupported-effort") || reasons.includes("unsupported_effort"))
    return "unsupported-effort";
}

export function sessionControlRefusalReason(
  agent: string | undefined,
  ...reasons: (string | undefined)[]
): NotDispatchedReason | undefined {
  const image = reasons.find(
    (reason): reason is AttachmentRefusal => !!reason && attachmentRefusals.has(reason),
  );
  if (image) return image;
  const degradation = sessionDegradationEntry(agent);
  if (degradation) return degradation.refusal(reasons);
  if (agent === "claude-code") {
    const refusal = reasons.find(isClaudeCommandRefusal);
    if (refusal) return refusal;
    const model = modelRefusal(reasons);
    if (model === "unsupported-model") return "claude-model-unsupported";
    if (model === "unsupported-effort") return "claude-effort-unsupported";
    return;
  }
  if (agent === "deepseek-harness")
    return reasons.find(
      (reason): reason is DshCommandReason =>
        isDshCommandRefusal(reason) || reason === "dsh-command-unavailable",
    );
  if (agent === "devin")
    return (
      modelRefusal(reasons) ??
      reasons.find(
        (reason): reason is DevinRefusal => !!reason && DEVIN_TURN_REASONS.includes(reason),
      )
    );
  if (agent !== "codex") return;
  return reasons.find(
    (reason): reason is CodexSettingsRecoveryReason =>
      reason === "unsupported-model" ||
      reason === "account-restricted" ||
      reason === "unsupported-effort" ||
      reason === "native-model-unconfirmed" ||
      reason === "native-effort-unconfirmed" ||
      reason === "codex-desktop-ipc-unavailable",
  );
}

export function isQueuedSendAcknowledgement(
  value: SendAcknowledgement | null | undefined,
): boolean {
  return (
    isHostQueuedSend(value) ||
    value?.status === "waiting-for-owner" ||
    value?.reason === "codex-waiting-for-owner"
  );
}

type SendPreviewEntry = {
  scope: string;
  sessionId: string;
  preview: PendingSendPreview;
  verified?: boolean;
};

/** A dispatch receipt is independent of the native transcript reaching the renderer. */
export function useSendPreviews(
  sessionId: string,
  scope: string | undefined,
  events: readonly ConversationEvent[] = [],
) {
  const [entries, setEntries] = useState<SendPreviewEntry[]>([]);
  const [pendingSend, setPendingSend] = useState<PendingSend & { sessionId: string }>();
  const read = (scope: string | undefined, sessionId: string) =>
    scope
      ? entries
          .filter((entry) => entry.scope === scope && entry.sessionId === sessionId)
          .map((entry) => entry.preview)
      : [];
  const previews = useMemo(() => read(scope, sessionId), [entries, scope, sessionId]);
  const correlation = useMemo(() => correlateSendPreviews(previews, events), [previews, events]);
  useEffect(() => {
    if (!correlation.nativeIds.size) return;
    setEntries((current) => {
      const changes = current.some(
        (entry) =>
          entry.scope === scope &&
          entry.sessionId === sessionId &&
          !entry.verified &&
          correlation.nativeIds.has(entry.preview.requestId),
      );
      if (!changes) return current;
      const marked = current.map((entry) =>
        entry.scope === scope &&
        entry.sessionId === sessionId &&
        correlation.nativeIds.has(entry.preview.requestId)
          ? { ...entry, verified: true, preview: { ...entry.preview, attachmentFiles: undefined } }
          : entry,
      );
      const keep = new Set(
        marked
          .filter((entry) => !entry.verified)
          .flatMap((entry) => entry.preview.precedingRequestIds ?? []),
      );
      // Retain a short tail across reconnects, plus metadata that still anchors another send.
      const discard = new Set(
        marked
          .filter((entry) => entry.verified && !keep.has(entry.preview.requestId))
          .slice(0, -24),
      );
      return marked.filter((entry) => !discard.has(entry));
    });
  }, [scope, sessionId, correlation]);
  const put = (scope: string, sessionId: string, preview: PendingSendPreview) =>
    setEntries((current) => {
      const index = current.findIndex(
        (item) =>
          item.scope === scope &&
          item.sessionId === sessionId &&
          item.preview.requestId === preview.requestId,
      );
      if (index < 0) return [...current, { scope, sessionId, preview }];
      return current.map((item, at) =>
        at === index
          ? {
              ...item,
              preview: {
                ...item.preview,
                ...preview,
                ...(item.verified && { attachmentFiles: undefined }),
              },
            }
          : item,
      );
    });
  const replaceRequest = (scope: string, id: string, previous: string, next: PendingSendPreview) =>
    setEntries((current) =>
      current.map((entry) =>
        entry.scope === scope && entry.sessionId === id && entry.preview.requestId === previous
          ? { ...entry, preview: next }
          : entry,
      ),
    );
  const acknowledge = (
    scope: string,
    sessionId: string,
    requestId: string,
    nativeMessageId: string | null,
  ) =>
    setEntries((current) => {
      const entry = current.find(
        (item) =>
          item.scope === scope &&
          item.sessionId === sessionId &&
          item.preview.requestId === requestId,
      );
      if (!entry) return current;
      return nativeMessageId === null
        ? current.filter((item) => item !== entry)
        : current.map((item) =>
            item !== entry
              ? item
              : { ...item, preview: { ...item.preview, nativeMessageId, sending: false } },
          );
    });
  const drop = (requestId: string, scope: string | undefined, sessionId: string) =>
    setEntries((current) =>
      current.filter(
        (item) =>
          item.scope !== scope ||
          item.sessionId !== sessionId ||
          item.preview.requestId !== requestId,
      ),
    );
  const settleReceipt = (
    scope: string,
    entry: SessionControlPending,
    result: Extract<ControlReceipt, { found: true }>,
    client?: WebClient,
  ) => {
    if (!entry.sessionId || entry.kind !== "send") return;
    if (result.status === REMOTE_CONTROL_OUTCOMES.notDispatched)
      drop(entry.requestId, scope, entry.sessionId);
    else if (result.status === "accepted" && isHostQueuedSend(result.ack)) {
      drop(entry.requestId, scope, entry.sessionId);
      setPendingSend((pending) =>
        pending?.sessionId === entry.sessionId && pending?.requestId === entry.requestId
          ? undefined
          : pending,
      );
      if (client) publishSessionInvalidation(client, entry.sessionId, ["queue"]);
    } else if (result.ack?.nativeMessageId !== undefined)
      acknowledge(scope, entry.sessionId, entry.requestId, result.ack.nativeMessageId);
  };
  const visible = entries.flatMap((entry) =>
    entry.scope === scope && entry.sessionId === sessionId && !entry.verified
      ? [entry.preview]
      : [],
  );
  const settledPending = entries.some(
    (entry) =>
      entry.scope === scope &&
      entry.sessionId === sessionId &&
      entry.verified &&
      entry.preview.requestId === pendingSend?.requestId,
  );
  return {
    put,
    replaceRequest,
    drop,
    read,
    acknowledge,
    settleReceipt,
    pendingSend: settledPending ? undefined : pendingSend,
    setPendingSend,
    projection: {
      pendingMessagePreviews: visible.length ? visible : undefined,
      sendPreviewCorrelation: correlation,
    },
  };
}

/** Other writes are exclusive. A send and one stop may overlap. */
export type SessionMutation = boolean | "send" | "send-and-stop";

interface SessionControlContext<Pending extends SessionControlPending> {
  client: WebClient;
  committedModel: RefObject<CommittedSettings | undefined>;
  access?: Access;
  live?: Live;
  online: boolean;
  controlReady: boolean;
  selected: string;
  capabilities?: SessionCapabilities;
  message: string;
  messageValue: RefObject<string>;
  sendDraftVersion: ReturnType<typeof useSendDraftRegistration>["sendDraftVersion"];
  sendPreviews: Pick<
    ReturnType<typeof useSendPreviews>,
    "put" | "drop" | "read" | "acknowledge" | "replaceRequest"
  >;
  keepRefusedSend: ReturnType<typeof useRefusedSends>["keep"];
  sessions: ConversationSessionSummary[];
  page?: ConversationEventPage;
  accessRef: RefObject<Access | undefined>;
  liveValue: RefObject<Live | undefined>;
  controlReadyRef: RefObject<boolean>;
  isPresentationRefresh: () => boolean;
  captureControlEvidence: () => ControlEvidenceCheck;
  stopAdmission: SessionStopAdmission;
  controlReconciliationPending: RefObject<AbortController | undefined>;
  historyReferencesValue: RefObject<ResolvedHistoryReference[]>;
  generation: RefObject<number>;
  selection: RefObject<string>;
  readinessEpoch: RefObject<number>;
  refreshRequired: RefObject<boolean>;
  streamReady: RefObject<boolean>;
  catalogSessions: RefObject<ConversationSessionSummary[]>;
  excludedIds: RefObject<ReadonlySet<string>>;
  mutating: RefObject<SessionMutation>;
  activeReceipts: RefObject<Map<string, ActiveControlReceipt>>;
  durableScope: RefObject<string | undefined>;
  durablePending: RefObject<Pending[]>;
  receipt: RefObject<LastControlReceipt | undefined>;
  verifyCapabilities: () => Promise<SessionCapabilities | undefined>;
  blocksOutcome: (sessionId: string, kind: ControlKind | "queue-add") => boolean;
  hasWriteRefusal: (kind: ControlKind | "queue-add") => boolean;
  interactionOutcome: (
    kind: InteractionOperation,
    item: InteractionIdentity,
  ) => InteractionOutcome | undefined;
  recordInteractionOutcome: (
    entry: SessionControlPending & { interaction?: InteractionIdentity },
    status: "accepted",
  ) => void;
  keepOutcomeDraft: (
    sessionId: string,
    requestId: string,
    scope: string,
    text?: string,
    payload?: OutcomeDraftPayload,
    preview?: PendingSendPreview,
  ) => void;
  detachOutcomeDraft: (
    sessionId: string,
    requestId: string,
    acceptedAttachments?: readonly string[],
  ) => void;
  settleResources: (submitted: readonly symbol[] | undefined) => void;
  setBusy: (busy: SessionMutation) => void;
  setNotice: (
    notice?: ControlNotice,
    reason?: NotDispatchedReason,
    source?: ControlKind | "queue-add",
  ) => void;
  setControlReady: (ready: boolean) => void;
  setPendingSend: (pending?: PendingSend & { sessionId: string }) => void;
  setMessage: (message: string) => void;
  setHistoryReferences: (references: ResolvedHistoryReference[]) => void;
  setModal: (modal: undefined) => void;
  refresh: SessionRefresh;
  fail: (error: unknown, generation?: number) => void;
  validHistoryMessage: (
    message: string,
    references: readonly ResolvedHistoryReference[],
    attachments: boolean,
    limit: number,
  ) => boolean;
  forgetPending: (scope: string, requestId: string) => void;
  rememberPending: (
    scope: string,
    pending: {
      requestId: string;
      sessionId: string;
      kind: ControlKind | "queue-add";
      runtimeBootId?: string;
      interaction?: InteractionIdentity;
    },
  ) => void;
  readPending: (scope: string) => Pending[];
}

function matchesManagedClaudeApproval(previous: Live, next: Live, approval: Approval) {
  return (
    next.sessionId === previous.sessionId &&
    next.executionMode === "claude-managed" &&
    next.executionLocation === "agentkib" &&
    next.runtimeBootId === previous.runtimeBootId &&
    next.turnId === approval.turnId &&
    (next.status === "waiting-approval" || next.status === "waiting-input") &&
    (next.execution == null || next.execution.owner === "agentkib") &&
    !next.ownershipReason &&
    !next.reconciliation &&
    !next.cancelling &&
    next.approvals?.some((item) => JSON.stringify(item) === JSON.stringify(approval))
  );
}

/** Keep the observed revision from the click and anchor the preview at handoff. */
export async function sendAfterSteerTurn(
  control: ReturnType<typeof createSessionControl>,
  fields: Partial<SessionActionBody>,
  draftItems: OutcomeDraftItems | undefined,
  message: string,
  presentation: {
    take?: () => SendDraftContext;
    afterEventId?: string;
    continuationInput?: SourceSessionInputClaim;
  },
): Promise<(SessionActionResult & { sentAfterSteer: true }) | undefined> {
  const sent = await control("send", undefined, undefined, undefined, undefined, {
    continuationInput: presentation.continuationInput,
    attachmentIds: fields.attachmentIds,
    resourceIds: fields.resourceIds,
    resourceSelections: draftItems?.resourceSelections,
    draft: {
      message: message.trim() === fields.text ? message : (fields.text ?? ""),
      references: [...(draftItems?.historyReferences ?? [])],
      take: presentation.take,
      previewAnchor: { afterEventId: presentation.afterEventId },
      preserveText: false,
    },
  });
  return sent ? { accepted: true, sentAfterSteer: true } : undefined;
}

export function createSessionControl<Pending extends SessionControlPending>({
  client,
  committedModel,
  access,
  live,
  online,
  controlReady,
  selected,
  capabilities,
  message,
  messageValue,
  sendDraftVersion,
  sendPreviews,
  keepRefusedSend,
  sessions,
  page,
  accessRef,
  liveValue,
  controlReadyRef,
  isPresentationRefresh,
  captureControlEvidence,
  stopAdmission,
  controlReconciliationPending,
  historyReferencesValue,
  generation,
  selection,
  readinessEpoch,
  refreshRequired,
  streamReady,
  catalogSessions,
  excludedIds,
  mutating,
  activeReceipts,
  durableScope,
  durablePending,
  receipt,
  verifyCapabilities,
  blocksOutcome,
  hasWriteRefusal,
  interactionOutcome,
  recordInteractionOutcome,
  keepOutcomeDraft,
  detachOutcomeDraft,
  settleResources,
  setBusy,
  setNotice,
  setControlReady,
  setPendingSend,
  setMessage,
  setHistoryReferences,
  setModal,
  refresh,
  fail,
  validHistoryMessage,
  forgetPending,
  rememberPending,
  readPending,
}: SessionControlContext<Pending>) {
  return async function control(
    kind: "send" | "stop" | "approve" | "answer",
    approval?: Approval,
    decision?: Decision,
    question?: UserQuestionRequest,
    answers?: Record<string, string[]>,
    extra?: {
      continuationInput?: SourceSessionInputClaim;
      attachmentIds?: string[];
      resourceIds?: string[];
      resourceSelections?: readonly symbol[];
      requiresGoal?: boolean;
      nativeDecision?: unknown;
      admissionAtClick?: ControlEvidenceCheck;
      confirmWorkspaceResume?: (
        intent: WorkspaceResumeIntent,
        stillCurrent: () => boolean,
      ) => Promise<WorkspaceResumeTickets | undefined>;
      answerNotes?: Record<string, string>;
      /**
       * A slash command sent as a message of its own. The draft, its
       * attachments and history quotes stay as they are.
       */
      command?: string;
      /**
       * A message AgentKib wrote in place of the draft (Codex `/review`, `/init`). It is sent
       * without attachments or history quotes, and clears the draft like any send.
       */
      prompt?: string;
      draft?: {
        message: string;
        references: ResolvedHistoryReference[];
        take?: () => SendDraftContext;
        preserveText: boolean;
        previewAnchor?: { afterEventId?: string };
        settingsRefused?: boolean;
      };
    },
  ) {
    const settingsRefused = kind === "send" && extra?.draft?.settingsRefused === true;
    const hostAdmission = kind === "send" && hostAdmitsManagedSend(access, live);
    const foregroundSend = kind === "send" && !hostAdmission && isPresentationRefresh();
    const currentAccess = accessRef.current;
    const currentEvidence = extra?.admissionAtClick ?? captureControlEvidence();
    const stopWhileSending = kind === "stop" && mutating.current === "send";
    const stop = kind === "stop" ? stopAdmission.capture(live, durablePending.current) : undefined;
    if (
      (!settingsRefused && mutating.current && !stopWhileSending) ||
      !access ||
      !live ||
      !online ||
      (kind !== "stop" && !hostAdmission && (!controlReady || !controlReadyRef.current)) ||
      (kind === "send" &&
        (!currentEvidence({ send: !extra?.confirmWorkspaceResume && !settingsRefused }) ||
          !matchesControlWorkspace(catalogSessions.current, live) ||
          live.sessionId !== selected ||
          !currentAccess?.device?.send ||
          currentAccess.protocolVersion !== 2 ||
          !currentAccess.experimentalEnabled ||
          !sameAccessScope(access, currentAccess))) ||
      excludedIds.current.has(selected) ||
      selection.current !== selected ||
      blocksOutcome(selected, kind) ||
      hasWriteRefusal(kind)
    )
      return;
    const command = kind === "send" ? extra?.command : undefined;
    const prompt = kind === "send" && command === undefined ? extra?.prompt : undefined;
    const registeredDraft = sendDraftVersion.current?.draft;
    const submittedMessage = extra?.draft?.message ?? message;
    const text = command ?? prompt ?? submittedMessage.trim();
    const historyReferences =
      command === undefined && prompt === undefined
        ? (extra?.draft?.references ?? historyReferencesValue.current)
        : [];
    const messageLimit = sessionMessageLimit(
      access.messageTextLimitBytes,
      live.messageTextLimitBytes,
    );
    if (
      kind === "send" &&
      ((!hostAdmission && live.activity === "compacting") ||
        (command !== undefined
          ? !command.startsWith("/") ||
            !isValidMessage(command, false, messageLimit) ||
            !!extra?.attachmentIds?.length ||
            !!extra?.resourceIds?.length
          : prompt !== undefined
            ? !isValidMessage(prompt, false, messageLimit) ||
              !!extra?.attachmentIds?.length ||
              !!extra?.resourceIds?.length
            : !validHistoryMessage(
                submittedMessage,
                historyReferences,
                !!extra?.attachmentIds?.length,
                messageLimit,
              )))
    )
      return;
    const device = (hostAdmission ? currentAccess : access)?.device;
    if (
      extra?.attachmentIds?.length &&
      (!device?.attachments || !capabilities?.features.attachments?.available)
    )
      return;
    if (
      extra?.resourceIds?.length &&
      (device?.accessMode !== "full" ||
        !(capabilities?.features as Record<string, { available?: boolean } | undefined> | undefined)
          ?.context?.available)
    )
      return;
    if (extra?.requiresGoal && !canSubmitGoalDraft(capabilities)) return;
    if (
      extra?.nativeDecision !== undefined &&
      (!access.device?.extendedApproval ||
        !approval?.decisionOptions?.some(
          (option) => JSON.stringify(option.decision) === JSON.stringify(extra.nativeDecision),
        ))
    )
      return;
    if (
      kind === "stop" &&
      (!stop ||
        !sameAccessScope(access, currentAccess) ||
        live.stopEnabled !== true ||
        !sessionStopCapabilityAllows(
          live,
          capabilities,
          selected,
          sessionProviderDeclaration(
            catalogSessions.current.find((item) => item.id === selected)?.agent,
          ),
        ))
    ) {
      setNotice("notDispatched", undefined, "stop");
      return;
    }
    if (
      kind === "answer" &&
      (!question ||
        !access.experimentalEnabled ||
        !access.device?.send ||
        !question.supported ||
        !live.questions?.some((current) => JSON.stringify(current) === JSON.stringify(question)))
    )
      return;
    // A stable request ID does not mean the command/scope shown on the card
    // is still current. Require the exact reviewed projection.
    if (
      kind === "approve" &&
      (!approval ||
        !live.approvals.some((current) => JSON.stringify(current) === JSON.stringify(approval)))
    )
      return;
    const card =
      kind === "approve" || kind === "answer"
        ? { kind, item: kind === "approve" ? approval! : question! }
        : undefined;
    if (card && interactionOutcome(card.kind, card.item)) return;
    const g = generation.current;
    const id = selected;
    const sentSession = sessions.find((session) => session.id === id);
    const sentWorkspaceId = sentSession?.workspace_id ?? undefined;
    const currentDirectoryBinding = () =>
      catalogSessions.current.some(
        (row) =>
          row.id === id &&
          row.agent === sentSession?.agent &&
          row.workspace_id === sentWorkspaceId &&
          row.availability === "readable",
      );
    const composerAtSend = sendDraftVersion.current;
    const presentationId = crypto.randomUUID();
    let requestId = presentationId;
    const sendFields = {
      text,
      ...(historyReferences.length
        ? { historyReferences: historyReferences.map((item) => item.reference) }
        : {}),
      ...(extra?.attachmentIds?.length ? { attachmentIds: extra.attachmentIds } : {}),
      ...(extra?.resourceIds?.length ? { resourceIds: extra.resourceIds } : {}),
    };
    const accessBinding = capabilityAccessBinding(access);
    let workspaceResumeTickets: WorkspaceResumeTickets | undefined;
    if (kind === "send" && !settingsRefused && extra?.confirmWorkspaceResume) {
      const stillCurrent = () => {
        const current = liveValue.current;
        return (
          g === generation.current &&
          selection.current === id &&
          !mutating.current &&
          currentEvidence() &&
          !excludedIds.current.has(id) &&
          controlReadyRef.current &&
          streamReady.current &&
          !refreshRequired.current &&
          capabilityAccessBinding(accessRef.current) === accessBinding &&
          accessRef.current?.device?.send === true &&
          isWorkspaceResumeSend(current) &&
          sameModelSendState(live, current) &&
          current.revision === live.revision
        );
      };
      if (!stillCurrent()) return;
      try {
        workspaceResumeTickets = await extra.confirmWorkspaceResume(
          {
            operation: "send",
            sessionId: id,
            requestId,
            expectedRevision: live.revision,
            ...sendFields,
          },
          stillCurrent,
        );
      } catch {
        if (stillCurrent()) setNotice("notDispatched", undefined, "send");
        return;
      }
      if (!stillCurrent() || !workspaceResumeTickets?.[id]) return;
    }
    const source = catalogSessions.current.find((session) => session.id === selected);
    const continuationInput =
      extra?.continuationInput ??
      (kind === "send" && !settingsRefused && source
        ? claimSourceSessionInput(client, source, access, {
            text: submittedMessage,
            files: registeredDraft?.peekFiles?.() ?? [],
            references: historyReferences,
          })
        : undefined);
    if (
      kind === "send" &&
      !settingsRefused &&
      sessionDegradationEntry(source?.agent) &&
      !continuationInput
    )
      return;
    if (!settingsRefused) {
      mutating.current =
        kind === "send" ? "send" : mutating.current === "send" ? "send-and-stop" : true;
      setBusy(mutating.current);
      setNotice(undefined);
      readinessEpoch.current++;
    }
    const preview =
      kind === "send" &&
      managedAgentOf(catalogSessions.current.find((item) => item.id === id)?.agent ?? "")
        ? { text, ...(extra?.draft?.previewAnchor ?? { afterEventId: page?.events.at(-1)?.id }) }
        : undefined;
    // Managed Claude assigns the direct send request ID to the original user message.
    // A host that doesn't prove this binding only gets the existing short-lived preview.
    const durableReceipt = needsDurableReceipt(
      sessions.find((session) => session.id === id)?.agent,
      live.executionMode,
    );
    const scope = durableReceipt ? durableScope.current : undefined;
    const pending = {
      sessionId: id,
      kind,
      ...(card
        ? {
            interaction: { requestId: card.item.requestId, turnId: card.item.turnId },
            ...(live.runtimeBootId ? { runtimeBootId: live.runtimeBootId } : {}),
          }
        : {}),
    };
    const identifiedPreview =
      preview && live.executionMode === "claude-managed" && command === undefined
        ? {
            ...preview,
            precedingRequestIds: sendPreviews
              .read(scope, id)
              ?.filter((earlier) => earlier.afterEventId === preview.afterEventId)
              .map((earlier) => earlier.requestId)
              .reverse(),
          }
        : undefined;
    // Claude can rewrite a native slash command and assign a different UUID.
    const canRetainPreview = prompt !== undefined || !parseClaudeSlashCommand(text);
    const detachInput = !!identifiedPreview || settingsRefused;
    const setDraftText = (value: string) => {
      messageValue.current = value;
      setMessage(value);
    };
    const removeSubmittedText = () => {
      const current = messageValue.current;
      if (!extra?.draft || current === submittedMessage) setDraftText("");
      else if (extra.draft.preserveText && submittedMessage && current.startsWith(submittedMessage))
        setDraftText(current.slice(submittedMessage.length).trimStart());
      setHistoryReferences(
        extra?.draft
          ? historyReferencesValue.current.filter(
              (reference) => !historyReferences.includes(reference),
            )
          : [],
      );
    };
    const takeContext = extra?.draft?.take ?? registeredDraft?.take;
    const clearAcceptedEditor = () => {
      if (selection.current !== id || generation.current !== g) return;
      takeContext?.();
      removeSubmittedText();
    };
    const context = detachInput ? takeContext?.() : undefined;
    const restoreUnconfirmedDraft = () => {
      if (g !== generation.current || selection.current !== id) return;
      if (context) {
        if (registeredDraft) registeredDraft.restore(context);
        else if (!context.restore()) return;
      }
      if (!messageValue.current) setDraftText(submittedMessage);
      if (!historyReferencesValue.current.length && historyReferences.length)
        setHistoryReferences(historyReferences);
    };
    const draftSnapshot =
      kind === "send" && !detachInput ? composerAtSend?.draft?.snapshot?.() : undefined;
    if (detachInput) removeSubmittedText();
    const refusedPreview = identifiedPreview ?? (settingsRefused && preview ? preview : undefined);
    const handleRefusal = refusedPreview
      ? () =>
          keepRefusedSend(
            id,
            { ...refusedPreview, text: submittedMessage || text, requestId },
            historyReferences,
            context,
            sentWorkspaceId,
          )
      : undefined;
    if (settingsRefused) {
      handleRefusal?.();
      return;
    }
    const previewForRequest = (sending: boolean) =>
      identifiedPreview && {
        ...identifiedPreview,
        requestId,
        ...(requestId !== presentationId && { presentationId }),
        sending,
        attachmentNames: context?.attachmentNames,
        attachmentFiles: context?.attachmentFiles,
      };
    const sendingPreview = previewForRequest(true);
    if (scope && sendingPreview && canRetainPreview) sendPreviews.put(scope, id, sendingPreview);
    if (preview) setPendingSend({ sessionId: id, ...(sendingPreview ?? preview) });
    let enteredTransport = false;
    let sendRefusal: SendDraftRefusal | undefined;
    let refusedWorkspaceId: string | undefined;
    const keepDraftAfterRefusal = () => {
      if (handleRefusal) {
        handleRefusal();
      } else if (sentWorkspaceId && sendRefusal) {
        const listed = catalogSessions.current.find((row) => row.id === id);
        const latest = liveValue.current;
        const moved =
          (listed?.workspace_id != null && listed.workspace_id !== sentWorkspaceId) ||
          (latest?.sessionId === id &&
            latest.workspaceId != null &&
            latest.workspaceId !== sentWorkspaceId) ||
          (refusedWorkspaceId !== undefined && refusedWorkspaceId !== sentWorkspaceId);
        if (moved) {
          if (
            g === generation.current &&
            selection.current === id &&
            !extra?.draft?.preserveText &&
            messageValue.current === submittedMessage &&
            historyReferences.length === historyReferencesValue.current.length &&
            historyReferences.every(
              (reference, i) => reference === historyReferencesValue.current[i],
            )
          ) {
            if (sendDraftVersion.current === composerAtSend) takeContext?.();
            removeSubmittedText();
          }
          keepRefusedSend(
            id,
            { ...preview, text: submittedMessage || text, requestId },
            historyReferences,
            draftSnapshot,
            sentWorkspaceId,
          );
        }
      }
    };
    try {
      if (
        !hostAdmission &&
        (extra?.attachmentIds?.length || extra?.resourceIds?.length || extra?.requiresGoal)
      ) {
        const checked = await verifyCapabilities();
        if (
          g !== generation.current ||
          selection.current !== id ||
          capabilityAccessBinding(accessRef.current) !== accessBinding ||
          refreshRequired.current ||
          !streamReady.current ||
          blocksOutcome(id, kind) ||
          (extra.attachmentIds?.length && !checked?.features.attachments?.available) ||
          (extra.resourceIds?.length && !checked?.features.context?.available) ||
          (extra.requiresGoal && !canSubmitGoalDraft(checked))
        ) {
          if (!detachInput && blocksOutcome(id, kind)) {
            if (g === generation.current && selection.current === id) {
              refreshRequired.current = true;
              setControlReady(false);
              setNotice("uncertain", undefined, kind);
            }
            return;
          }
          throw new ApiError(409, "session-state-unavailable", "not-dispatched");
        }
      }
      let expectedRevision = stop?.revision ?? live.revision;
      let sentState = live,
        departed = false;
      // Compatibility: Preserve the client preflight when the host does not admit the send.
      if (
        !hostAdmission &&
        kind === "send" &&
        !workspaceResumeTickets &&
        (live.executionMode === "claude-managed" || extra?.draft || foregroundSend)
      ) {
        const admissionRefused = () =>
          new ApiError(409, "session-state-unavailable", "not-dispatched");
        // A transcript may show the completed reply before its host control frame arrives.
        const requiresRead = live.executionMode === "claude-managed";
        let joinedReconciliation = false;
        const host = requiresRead
          ? await readBeforeSend(async (signal) => {
              const state = await retryBusyRead(() => client.live(id, signal), signal);
              // A control-change notification can arrive just after the settings receipt.
              // Join its read for this visit before treating the temporary fence as a refusal.
              while (g === generation.current && selection.current === id && !signal.aborted) {
                const pending = controlReconciliationPending.current;
                // A released fence left in the ref must not spin or enable sending.
                if (!pending || pending.signal.aborted) break;
                joinedReconciliation = true;
                // A newer snapshot can prove readiness before the obsolete read responds.
                const settled = AbortSignal.any([pending.signal, signal]);
                await new Promise<void>((resolve) =>
                  settled.addEventListener("abort", () => resolve(), { once: true }),
                );
              }
              return state;
            })
          : liveValue.current;
        const sameVisit = g === generation.current && selection.current === id;
        const streamed = sameVisit ? liveValue.current : undefined;
        if (
          (host && !sameModelSendState(live, host)) ||
          (streamed && !sameModelSendState(live, streamed)) ||
          excludedIds.current.has(id) ||
          capabilityAccessBinding(accessRef.current) !== accessBinding ||
          accessRef.current?.historySearchScope !== access.historySearchScope
        )
          throw admissionRefused();
        // A control fence can change sendability without advancing the revision.
        const latest =
          streamed &&
          host &&
          (streamed.revision > host.revision ||
            (joinedReconciliation && streamed.revision === host.revision))
            ? streamed
            : host;
        const observed = latest ?? streamed;
        const { canSend } = sessionControlAvailability({
          ready: sameVisit
            ? controlReadyRef.current &&
              !controlReconciliationPending.current &&
              streamReady.current &&
              !refreshRequired.current
            : controlReady,
          access: accessRef.current,
          live: observed ?? live,
          capabilities,
          selected: id,
          provider: sessionProviderDeclaration(
            catalogSessions.current.find((item) => item.id === id)?.agent,
          ),
          canWriteSend: !blocksOutcome(id, kind),
          canWriteStop: false,
        });
        if (
          !canSend ||
          (observed &&
            (observed.revision < live.revision ||
              !matchingSendSettings(live, observed, committedModel.current, g, !!extra?.draft)))
        )
          throw admissionRefused();
        if (latest) {
          departed = requiresRead && !sameVisit && currentEvidence({ send: true, departed: true });
          sentState = latest;
          expectedRevision =
            settingsRevisionForSend(committedModel.current, latest, g) ?? latest.revision;
        }
      }
      const attempt = async () => {
        if (stop && !stop.begin(requestId))
          throw new ApiError(409, "session-state-unavailable", "not-dispatched");
        if (
          kind === "send" &&
          (!currentEvidence({ send: !workspaceResumeTickets, departed }) ||
            !matchesControlWorkspace(catalogSessions.current, sentState) ||
            (sentSession && !currentDirectoryBinding()))
        )
          throw new ApiError(409, "session-state-unavailable", "not-dispatched");
        if (hasWriteRefusal(kind))
          throw new ApiError(409, "session-state-unavailable", "not-dispatched");
        if (durableReceipt) {
          try {
            if (!scope) throw new Error("missing_device_scope");
            activeReceipts.current.set(requestId, { scope, generation: g, bootId: access.bootId });
            rememberPending(scope, { ...pending, kind, requestId });
            if (kind === "send")
              keepOutcomeDraft(
                id,
                requestId,
                scope,
                command === undefined ? submittedMessage || text : undefined,
                {
                  attachmentIds: extra?.attachmentIds ? [...extra.attachmentIds] : [],
                  resourceSelections: extra?.resourceSelections ?? [],
                  historyReferences,
                  onRefused: handleRefusal,
                },
                kind === "send" ? previewForRequest(true) : undefined,
              );
            durablePending.current = readPending(scope);
          } catch {
            throw new ApiError(409, "pending_storage_unavailable", "not-dispatched");
          }
        }
        enteredTransport = true;
        return trackSessionInput(
          client,
          kind === "send" && source && sessionDegradationEntry(source.agent)
            ? {
                current: source,
                afterAccepted: clearAcceptedEditor,
                action: "send",
                access,
                requestId,
                observed: { revision: expectedRevision, runtimeBootId: sentState.runtimeBootId },
                draft: {
                  text: submittedMessage,
                  references: historyReferences,
                  files: registeredDraft?.peekFiles?.() ?? [],
                },
              }
            : undefined,
          accessRef,
          catalogSessions,
          sessionControlRefusalReason,
          () =>
            client.request<SendAcknowledgement>(kind, {
              sessionId: id,
              requestId,
              bootId: access.bootId,
              expectedRevision,
              ...(kind === "send"
                ? {
                    ...sendFields,
                    // Compatibility: Omit queue opt-in unless the host advertises it.
                    ...(!foregroundSend && access.sendQueueVersion === 1 && { allowQueue: true }),
                    ...(workspaceResumeTickets && { workspaceResumeTickets }),
                  }
                : kind === "stop"
                  ? { turnId: stop!.turnId }
                  : kind === "approve"
                    ? {
                        turnId: approval!.turnId,
                        approvalId: approval!.requestId,
                        ...(extra?.nativeDecision !== undefined
                          ? { nativeDecision: extra.nativeDecision }
                          : { decision }),
                      }
                    : answerRequestBody(
                        question!,
                        answers!,
                        { sessionId: id, bootId: access.bootId, expectedRevision: live.revision },
                        requestId,
                        access.answerNotesVersion === 1 ? extra?.answerNotes : undefined,
                      )),
            }),
          continuationInput,
        );
      };
      const sameSendWorkspace = (state: Live | undefined) =>
        state?.workspaceId === undefined || state.workspaceId === sentWorkspaceId;
      const sameAccess = (value: Access | undefined) => sameAccessScope(access, value);
      const stillCurrent = () =>
        g === generation.current &&
        selection.current === id &&
        durableScope.current === scope &&
        !!sentSession &&
        !excludedIds.current.has(id) &&
        sameAccess(accessRef.current) &&
        (kind !== "send" ||
          (currentEvidence() &&
            sameSendWorkspace(sentState) &&
            sameSendWorkspace(liveValue.current))) &&
        currentDirectoryBinding();
      const sameState = (next: Live) =>
        sameModelSendState(sentState, next) &&
        sentState.transcriptTurnId === next.transcriptTurnId &&
        sameRetrySendSettings(sentState, next);
      const plainSendRecovery =
        kind === "send" &&
        !hostAdmission &&
        sentState.status === "idle" &&
        command === undefined &&
        prompt === undefined &&
        !text.startsWith("/") &&
        !workspaceResumeTickets &&
        !extra?.requiresGoal;
      const approvalToRetry =
        kind === "approve" &&
        approval?.supported &&
        (decision === "allow" || decision === "deny") &&
        approval.availableDecisions.includes(decision) &&
        extra?.nativeDecision === undefined
          ? approval
          : undefined;
      const result = await attempt().catch(async (error: unknown) => {
        const previous = requestId;
        if (
          plainSendRecovery &&
          scope &&
          !hasWriteRefusal(kind) &&
          isUnexecutedStaleControl(error, false)
        ) {
          // Only a write-time, click-bound workspace condition can authorize a second submission.
          sendRefusal = "send-workspace-unverified";
          if (
            stillCurrent() &&
            (sendFields.attachmentIds?.length || sendFields.historyReferences?.length)
          ) {
            const checked = await readBeforeSend(async (signal) => {
              const [currentAccess, next] = await Promise.all([
                client.access(signal),
                client.live(id, signal),
              ]);
              return { currentAccess, next };
            }).catch(() => undefined);
            refusedWorkspaceId = checked?.next.workspaceId ?? undefined;
            if (checked && sameAccess(checked.currentAccess) && sameSendWorkspace(checked.next)) {
              sendRefusal =
                (await explainRefusedStructuredSend({
                  sent: sentState,
                  next: checked.next,
                  access: checked.currentAccess,
                  agent: sentSession?.agent,
                  revision: expectedRevision,
                  input: sendFields,
                  stillCurrent: () => stillCurrent() && !blocksOutcome(id, kind),
                  observedLive: () => liveValue.current,
                  queueBlocked: () => blocksOutcome(id, "queue-add"),
                  readCapabilities: (agent, signal) =>
                    client.sessionCapabilities(id, agent, signal),
                  readQueue: (agent, signal) => client.sessionQueue(id, agent, signal),
                })) ?? sendRefusal;
            }
          }
          throw error;
        }
        if (
          (kind !== "send" && !approvalToRetry) ||
          !scope ||
          sentState.executionMode !== "claude-managed" ||
          (!hostAdmission && !sentState.runtimeBootId) ||
          !stillCurrent() ||
          !isUnexecutedStaleControl(error, hostAdmission)
        )
          throw error;
        // Refresh the grants and current interaction before any second write. V1 sends
        // retain the observed revision so the host can detect unseen semantic changes.
        const checked = await readBeforeSend(async (signal) => {
          const [currentAccess, next] = await Promise.all([
            client.access(signal),
            client.live(id, signal),
          ]);
          return { currentAccess, next };
        }).catch(() => undefined);
        if (
          !checked ||
          !sameAccess(checked.currentAccess) ||
          !stillCurrent() ||
          (kind === "send" && !sameSendWorkspace(checked.next)) ||
          blocksOutcome(id, kind)
        )
          throw error;
        const streamed = liveValue.current;
        if (approvalToRetry) {
          const { next, currentAccess } = checked;
          if (
            currentAccess.device?.approve !== true ||
            sentState.sessionId !== id ||
            !Number.isSafeInteger(next.revision) ||
            next.revision <= expectedRevision ||
            !matchesManagedClaudeApproval(sentState, sentState, approvalToRetry) ||
            !matchesManagedClaudeApproval(sentState, next, approvalToRetry) ||
            (streamed &&
              (streamed.runtimeBootId !== sentState.runtimeBootId ||
                (streamed.revision >= next.revision &&
                  !matchesManagedClaudeApproval(sentState, streamed, approvalToRetry))))
          )
            throw error;
        } else if (hostAdmission) {
          const { next, currentAccess } = checked;
          const readyToRetry =
            next.status === "idle" ||
            (next.status !== "running" && next.reconciliation?.phase === "reconciling");
          if (!hostAdmitsManagedSend(currentAccess, next) || next.sessionId !== id || !readyToRetry)
            throw error;
        } else if (
          !sameState(checked.next) ||
          (streamed &&
            (streamed.runtimeBootId !== sentState.runtimeBootId ||
              (streamed.revision >= checked.next.revision && !sameState(streamed)))) ||
          checked.next.ownershipReason ||
          !checked.next.sendEnabled ||
          checked.next.status !== "idle" ||
          checked.next.activity === "compacting" ||
          checked.next.approvals.length ||
          checked.next.questions?.length ||
          !Number.isSafeInteger(checked.next.revision) ||
          checked.next.revision < expectedRevision
        )
          throw error;
        try {
          forgetPending(scope, previous);
        } catch {
          throw error;
        }
        activeReceipts.current.delete(previous);
        requestId = crypto.randomUUID();
        if (!hostAdmission) expectedRevision = checked.next.revision;
        const nextPreview = previewForRequest(true);
        if (nextPreview) {
          if (canRetainPreview) sendPreviews.replaceRequest(scope, id, previous, nextPreview);
          setPendingSend({ ...nextPreview, sessionId: id });
        }
        return attempt();
      });
      if (kind === "send") assertAcceptedSend(result, sentState, id, requestId, sentWorkspaceId);
      if (scope) {
        if (card && scope === durableScope.current && accessRef.current?.bootId === access.bootId)
          recordInteractionOutcome({ ...pending, requestId }, "accepted");
        forgetPending(scope, requestId);
        if (durableScope.current === scope) durablePending.current = readPending(scope);
      }
      const acceptedPreview = previewForRequest(false);
      const hostQueued = kind === "send" && isHostQueuedSend(result);
      if (hostQueued) publishSessionInvalidation(client, id, ["queue"]);
      if (kind === "send" && (hostQueued || result?.nativeMessageId === null)) {
        if (scope) sendPreviews.acknowledge(scope, id, requestId, null);
        if (g === generation.current) setPendingSend(undefined);
      } else if (scope && acceptedPreview && canRetainPreview) {
        sendPreviews.put(scope, id, {
          ...acceptedPreview,
          ...(typeof result?.nativeMessageId === "string" && {
            nativeMessageId: result.nativeMessageId,
          }),
        });
      }
      if (g !== generation.current) {
        if (
          kind === "send" &&
          !detachInput &&
          extra?.attachmentIds?.length &&
          (!scope || scope === durableScope.current) &&
          sameAccess(accessRef.current)
        )
          detachOutcomeDraft(id, requestId, extra.attachmentIds);
        return;
      }
      // An accepted queue entry owns no native turn yet. The current owner may run its own turns.
      receipt.current =
        kind === "send" && (hostQueued || isQueuedSendAcknowledgement(result))
          ? undefined
          : {
              sessionId: id,
              requestId,
              turnId:
                kind === "send"
                  ? undefined
                  : kind === "stop"
                    ? live.turnId
                    : kind === "answer"
                      ? question!.turnId
                      : approval!.turnId,
              // A current native interaction already establishes an active turn,
              // even if the owner uses an unfamiliar waiting-status label.
              observedActive: kind !== "send",
            };
      setNotice("accepted", undefined, hostQueued ? "queue-add" : kind);
      if (kind === "send" && command === undefined && !detachInput) {
        settleResources(extra?.resourceSelections);
        if (!continuationInput) clearAcceptedEditor();
      }
      setModal(undefined);
      await refresh();
      return true;
    } catch (e) {
      activeReceipts.current.delete(requestId);
      const interactionRefusal =
        card && !(e instanceof ApiError && e.code === REMOTE_ERROR_CODES.accessEnded)
          ? classifyInteractionRefusal(e)
          : undefined;
      const interactionStale =
        interactionRefusal === "expired" || interactionRefusal === "handled-elsewhere"
          ? interactionRefusal
          : undefined;
      const refused =
        (e instanceof ApiError && e.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched) ||
        interactionStale !== undefined;
      if (refused && stop) stopAdmission.refuse(id, requestId);
      if (refused) sendPreviews.drop(requestId, scope, id);
      else {
        const uncertainPreview = previewForRequest(false);
        if (scope && uncertainPreview && canRetainPreview)
          sendPreviews.put(scope, id, uncertainPreview);
      }
      if (
        refused &&
        !sendRefusal &&
        !(e instanceof ApiError && e.code === REMOTE_ERROR_CODES.accessEnded)
      )
        handleRefusal?.();
      if (scope && refused) {
        try {
          forgetPending(scope, requestId);
          if (durableScope.current === scope) durablePending.current = readPending(scope);
        } catch {
          /* Keep the durable fence if browser storage could not be updated. */
        }
      }
      if (g === generation.current) {
        if (e instanceof ApiError && e.code === REMOTE_ERROR_CODES.accessEnded) {
          fail(e, g);
        } else {
          setControlReady(false);
          refreshRequired.current = true;
          if (interactionStale) {
            setNotice(
              interactionStale === "handled-elsewhere"
                ? "interactionHandledElsewhere"
                : "interactionExpired",
              undefined,
              kind,
            );
            if (enteredTransport) await refresh();
            else void refresh().catch((error) => fail(error, g));
          } else if (refused) {
            setNotice(
              "notDispatched",
              sendRefusal ??
                sessionControlRefusalReason(
                  catalogSessions.current.find((session) => session.id === id)?.agent,
                  e instanceof ApiError ? e.reason : undefined,
                  e instanceof ApiError ? e.code : undefined,
                ),
              kind,
            );
            // A local refusal has already settled. A recovery read may itself be blocked.
            const recover = kind === "send" ? () => refreshRefusedSend(refresh) : refresh;
            if (enteredTransport) await recover();
            else void recover().catch((error) => fail(error, g));
          } else {
            restoreUnconfirmedDraft();
            if (!card || !scope) setNotice("uncertain", undefined, kind);
            await refresh();
          }
        }
      }
      if (
        sendRefusal &&
        refused &&
        !(e instanceof ApiError && e.code === REMOTE_ERROR_CODES.accessEnded)
      ) {
        keepDraftAfterRefusal();
        if (g === generation.current && !hasWriteRefusal(kind))
          setNotice("notDispatched", sendRefusal, kind);
      }
    } finally {
      continuationInput?.finish();
      activeReceipts.current.delete(requestId);
      if (kind === "send" && g === generation.current) setPendingSend(undefined);
      mutating.current =
        mutating.current === "send-and-stop" ? (kind === "send" ? true : "send") : false;
      setBusy(mutating.current);
    }
  };
}

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  ApiError,
  isClaudeCommandRefusal,
  isDshCommandRefusal,
  isLiveSessionAgent,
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
  type UserQuestionRequest,
  type WebClient,
} from "@agentkib/web-client";
import { isValidMessage } from "@agentkib/conversation-state";
import { sessionMessageLimit } from "@agentkib/web-client";
import { canSubmitGoalDraft } from "./session-composer-capabilities";
import { capabilityAccessBinding } from "./use-session-capabilities";
import { answerRequestBody } from "./interaction-model";
import type {
  InteractionIdentity,
  InteractionOperation,
  InteractionOutcome,
} from "./interaction-outcomes";
import { DEVIN_TURN_REASONS } from "./devin-terminal";
import { sessionStopCapabilityAllows } from "./agents/session-turn-controls";
import { correlateSendPreviews } from "./send-preview-correlation";
import { retryBusyRead } from "./session-read-retry";

export interface OutcomeDraftItems {
  resourceSelections: readonly symbol[];
  historyReferences: readonly ResolvedHistoryReference[];
}

export interface OutcomeDraftPayload extends OutcomeDraftItems {
  attachmentIds: readonly string[];
}

export interface PendingSend {
  text: string;
  requestId?: string;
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

export type ControlNotice = "accepted" | "uncertain" | "notDispatched";
/** The control call a notice came from; the interaction card shows its own outcomes. */
export type ControlKind = "send" | "stop" | "approve" | "answer";
type CodexSettingsRecoveryReason =
  | "unsupported-model"
  | "unsupported-effort"
  | "native-model-unconfirmed"
  | "native-effort-unconfirmed"
  | "codex-desktop-ipc-unavailable";
/** A model or effort Claude Code does not offer; worded apart from Codex's unsent message. */
type ClaudeSettingsReason = "claude-model-unsupported" | "claude-effort-unsupported";
/** An image the agent refused, explained the same way for every agent that takes images. */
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
/** A slash command DeepSeek Harness did not run: refused here, or no longer in its registry. */
type DshCommandReason = DshCommandRefusal | "dsh-command-unavailable";
/** A reason a rejected request is explained with instead of the generic notice. */
export type NotDispatchedReason =
  | CodexSettingsRecoveryReason
  | ClaudeCommandRefusal
  | ClaudeSettingsReason
  | AttachmentRefusal
  | DshCommandReason
  | DevinRefusal;
/** Devin CLI's own refusals, explained under its composer (`DEVIN_TURN_REASONS`). */
type DevinRefusal =
  | "devin-login-required"
  | "devin-workspace-untrusted"
  | "devin-cli-unavailable"
  | "devin-cli-update-required"
  | "devin-run-failed"
  | "devin-session-not-found"
  | "session-open-elsewhere"
  | "attachments-unsupported";
export function sessionControlRefusalReason(
  agent: string | undefined,
  ...reasons: (string | undefined)[]
): NotDispatchedReason | undefined {
  const image = reasons.find(
    (reason): reason is AttachmentRefusal => !!reason && attachmentRefusals.has(reason),
  );
  if (image) return image;
  if (agent === "claude-code") {
    // A slash command Claude Code was not sent; the host names which rule refused it.
    const refusal = reasons.find(isClaudeCommandRefusal);
    if (refusal) return refusal;
    // The Service checks a settings request first and answers `unsupported_model`; the backend
    // checks again and names the same rejection `unsupported-model`.
    if (reasons.some((reason) => reason === "unsupported-model" || reason === "unsupported_model"))
      return "claude-model-unsupported";
    if (
      reasons.some((reason) => reason === "unsupported-effort" || reason === "unsupported_effort")
    )
      return "claude-effort-unsupported";
    return;
  }
  if (agent === "deepseek-harness")
    return reasons.find(
      (reason): reason is DshCommandReason =>
        isDshCommandRefusal(reason) || reason === "dsh-command-unavailable",
    );
  if (agent === "devin")
    return reasons.find(
      (reason): reason is DevinRefusal => !!reason && DEVIN_TURN_REASONS.includes(reason),
    );
  if (agent !== "codex") return;
  return reasons.find(
    (reason): reason is CodexSettingsRecoveryReason =>
      reason === "unsupported-model" ||
      reason === "unsupported-effort" ||
      reason === "native-model-unconfirmed" ||
      reason === "native-effort-unconfirmed" ||
      reason === "codex-desktop-ipc-unavailable",
  );
}
export function isWaitingForOwnerAcknowledgement(
  value: { status?: string; reason?: string } | null | undefined,
): boolean {
  return value?.status === "waiting-for-owner" || value?.reason === "codex-waiting-for-owner";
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

export interface SessionControlPending {
  requestId: string;
  sessionId?: string;
  kind: string;
}

interface ActiveControlReceipt {
  scope: string;
  generation: number;
  bootId?: string;
}

interface LastControlReceipt {
  sessionId: string;
  requestId: string;
  turnId?: string;
  observedActive: boolean;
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
  ) => {
    if (!entry.sessionId || entry.kind !== "send") return;
    if (result.status === REMOTE_CONTROL_OUTCOMES.notDispatched)
      drop(entry.requestId, scope, entry.sessionId);
    else if (result.ack?.nativeMessageId !== undefined)
      acknowledge(scope, entry.sessionId, entry.requestId, result.ack.nativeMessageId);
  };
  return {
    put,
    drop,
    read,
    acknowledge,
    settleReceipt,
    pendingSend,
    setPendingSend,
    projection: {
      pendingMessagePreviews: previews.length ? previews : undefined,
      sendPreviewCorrelation: correlation,
    },
  };
}

type ComposerSendDraft = {
  hasContext: boolean;
  take: () => { restore: () => void; attachmentNames: string[]; attachmentFiles: File[] };
};

export function useSendDraftRegistration() {
  const sendDraftVersion = useRef<{ draft?: ComposerSendDraft }>(undefined);
  const registerSendDraft = useCallback((draft?: ComposerSendDraft) => {
    const version = { draft };
    sendDraftVersion.current = version;
    return () => {
      if (sendDraftVersion.current === version) sendDraftVersion.current = undefined;
    };
  }, []);
  return { sendDraftVersion, registerSendDraft };
}

function sendSettingsBinding(live: Live) {
  return JSON.stringify([
    live.model,
    live.permission,
    live.settings?.current,
    live.settings?.selected,
    live.settings?.writeScope,
    live.settings?.applicationStatus,
  ]);
}

function sameIdleSender(previous: Live, next?: Live): next is Live {
  return (
    !!next &&
    next.sessionId === previous.sessionId &&
    next.status === "idle" &&
    next.sendEnabled === true &&
    next.activity !== "compacting" &&
    !next.ownershipReason &&
    !next.ownerWait &&
    next.settings?.applicationStatus !== "unknown" &&
    next.turnId === previous.turnId &&
    next.transcriptTurnId === previous.transcriptTurnId &&
    next.runtimeBootId === previous.runtimeBootId &&
    next.executionMode === previous.executionMode &&
    next.connectionGeneration === previous.connectionGeneration &&
    next.executionLocation === previous.executionLocation &&
    next.execution?.owner === previous.execution?.owner &&
    next.queueAppendScope === previous.queueAppendScope &&
    sendSettingsBinding(next) === sendSettingsBinding(previous)
  );
}

interface SessionControlContext<Pending extends SessionControlPending> {
  client: WebClient;
  access?: Access;
  live?: Live;
  online: boolean;
  controlReady: boolean;
  selected: string;
  capabilities?: SessionCapabilities;
  message: string;
  messageValue: RefObject<string>;
  sendDraftVersion: ReturnType<typeof useSendDraftRegistration>["sendDraftVersion"];
  sendPreviews: Pick<ReturnType<typeof useSendPreviews>, "put" | "drop" | "read" | "acknowledge">;
  sessions: ConversationSessionSummary[];
  page?: ConversationEventPage;
  accessRef: RefObject<Access | undefined>;
  liveValue: RefObject<Live | undefined>;
  historyReferencesValue: RefObject<ResolvedHistoryReference[]>;
  generation: RefObject<number>;
  selection: RefObject<string>;
  readinessEpoch: RefObject<number>;
  refreshRequired: RefObject<boolean>;
  streamReady: RefObject<boolean>;
  catalogSessions: RefObject<ConversationSessionSummary[]>;
  excludedIds: RefObject<ReadonlySet<string>>;
  mutating: RefObject<boolean>;
  activeReceipts: RefObject<Map<string, ActiveControlReceipt>>;
  durableScope: RefObject<string | undefined>;
  durablePending: RefObject<Pending[]>;
  receipt: RefObject<LastControlReceipt | undefined>;
  verifyCapabilities: () => Promise<SessionCapabilities | undefined>;
  syncAccess: (stillCurrent: () => boolean) => Promise<Access | undefined>;
  blocksOutcome: (sessionId: string, kind: ControlKind) => boolean;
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
  detachOutcomeDraft: (sessionId: string, requestId: string) => void;
  settleResources: (submitted: readonly symbol[] | undefined) => void;
  setBusy: (busy: boolean) => void;
  setNotice: (notice?: ControlNotice, reason?: NotDispatchedReason, source?: ControlKind) => void;
  setControlReady: (ready: boolean) => void;
  setPendingSend: (pending?: PendingSend & { sessionId: string }) => void;
  setMessage: (message: string) => void;
  setHistoryReferences: (references: ResolvedHistoryReference[]) => void;
  setModal: (modal: undefined) => void;
  refresh: () => Promise<void>;
  fail: (error: unknown, generation?: number) => void;
  historyMessageText: (message: string, references: readonly ResolvedHistoryReference[]) => string;
  forgetPending: (scope: string, requestId: string) => void;
  rememberPending: (
    scope: string,
    pending: {
      requestId: string;
      sessionId: string;
      kind: ControlKind;
      runtimeBootId?: string;
      interaction?: InteractionIdentity;
    },
  ) => void;
  readPending: (scope: string) => Pending[];
}

export function createSessionControl<Pending extends SessionControlPending>({
  client,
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
  sessions,
  page,
  accessRef,
  liveValue,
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
  syncAccess,
  blocksOutcome,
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
  historyMessageText,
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
      attachmentIds?: string[];
      resourceIds?: string[];
      resourceSelections?: readonly symbol[];
      requiresGoal?: boolean;
      nativeDecision?: unknown;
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
    },
  ) {
    if (
      mutating.current ||
      !access ||
      !live ||
      !online ||
      !controlReady ||
      excludedIds.current.has(selected) ||
      selection.current !== selected ||
      blocksOutcome(selected, kind)
    )
      return;
    const command = kind === "send" ? extra?.command : undefined;
    const prompt = kind === "send" && command === undefined ? extra?.prompt : undefined;
    const text = command ?? prompt ?? message.trim();
    const historyReferences =
      command === undefined && prompt === undefined ? historyReferencesValue.current : [];
    const messageLimit = sessionMessageLimit(
      access.messageTextLimitBytes,
      live.messageTextLimitBytes,
    );
    if (
      kind === "send" &&
      (live.activity === "compacting" ||
        (command !== undefined
          ? !command.startsWith("/") ||
            !isValidMessage(command, false, messageLimit) ||
            !!extra?.attachmentIds?.length ||
            !!extra?.resourceIds?.length
          : prompt !== undefined
            ? !isValidMessage(prompt, false, messageLimit) ||
              !!extra?.attachmentIds?.length ||
              !!extra?.resourceIds?.length
            : !isValidMessage(
                historyMessageText(message, historyReferences),
                !!extra?.attachmentIds?.length,
                messageLimit,
              )))
    )
      return;
    if (
      extra?.attachmentIds?.length &&
      (!access.device?.attachments || !capabilities?.features.attachments?.available)
    )
      return;
    if (
      extra?.resourceIds?.length &&
      (access.device?.accessMode !== "full" ||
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
      (!access.experimentalEnabled ||
        !access.device?.send ||
        live.stopEnabled !== true ||
        !sessionStopCapabilityAllows(
          live,
          capabilities,
          selected,
          sessionProviderDeclaration(
            catalogSessions.current.find((item) => item.id === selected)?.agent,
          ),
        ) ||
        !live.turnId)
    )
      return;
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
    mutating.current = true;
    setBusy(true);
    setNotice(undefined);
    readinessEpoch.current++;
    const g = generation.current,
      id = selected;
    let requestId = crypto.randomUUID();
    const preview =
      kind === "send" &&
      managedAgentOf(catalogSessions.current.find((item) => item.id === id)?.agent ?? "")
        ? { text, afterEventId: page?.events.at(-1)?.id }
        : undefined;
    // Managed Claude assigns the direct send request ID to the original user message.
    // A host that doesn't prove this binding only gets the existing short-lived preview.
    const durableReceipt = needsDurableReceipt(
      sessions.find((session) => session.id === id)?.agent,
      live.executionMode,
    );
    const deviceScope = durableScope.current;
    const scope = durableReceipt ? deviceScope : undefined;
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
    const detachInput = !!identifiedPreview;
    const submittedDraftVersion = sendDraftVersion.current;
    const setDraftText = (value: string) => {
      messageValue.current = value;
      setMessage(value);
    };
    const context = detachInput ? submittedDraftVersion?.draft?.take() : undefined;
    if (detachInput) {
      setDraftText("");
      setHistoryReferences([]);
    }
    const sameDraftContext = () =>
      sendDraftVersion.current === submittedDraftVersion ||
      (context !== undefined && sendDraftVersion.current?.draft?.hasContext === false);
    const restoreDraft = () => {
      if (
        generation.current !== g ||
        selection.current !== id ||
        capabilityAccessBinding(accessRef.current) !== capabilityAccessBinding(access) ||
        messageValue.current ||
        historyReferencesValue.current.length ||
        (sendDraftVersion.current?.draft?.hasContext &&
          sendDraftVersion.current !== submittedDraftVersion)
      )
        return false;
      context?.restore();
      setHistoryReferences(historyReferences);
      setDraftText(message || text);
      sendPreviews.drop(requestId, scope, id);
      setPendingSend(undefined);
      return true;
    };
    let keepRefusedPreview = false;
    const previewForRequest = (sending: boolean) =>
      identifiedPreview && {
        ...identifiedPreview,
        requestId,
        sending,
        attachmentNames: context?.attachmentNames,
        attachmentFiles: context?.attachmentFiles,
      };
    function showPendingSend() {
      const projected = previewForRequest(true);
      if (scope && projected && canRetainPreview) sendPreviews.put(scope, id, projected);
      if (preview) setPendingSend({ sessionId: id, ...(projected ?? preview) });
    }
    showPendingSend();
    const attachmentIds = [...(extra?.attachmentIds ?? [])];
    const resourceIds = [...(extra?.resourceIds ?? [])];
    const session = catalogSessions.current.find((item) => item.id === id);
    const accessBinding = capabilityAccessBinding(access);
    const sameReferences = () => {
      const current = historyReferencesValue.current;
      return (
        historyReferences.length === current.length &&
        historyReferences.every((item, index) => item === current[index])
      );
    };
    const stillCurrent = () =>
      generation.current === g &&
      selection.current === id &&
      durableScope.current === deviceScope &&
      !excludedIds.current.has(id) &&
      !blocksOutcome(id, kind) &&
      streamReady.current &&
      !refreshRequired.current &&
      capabilityAccessBinding(accessRef.current) === accessBinding &&
      accessRef.current?.historySearchScope === access.historySearchScope &&
      accessRef.current?.messageTextLimitBytes === access.messageTextLimitBytes &&
      messageValue.current === (detachInput ? "" : message) &&
      (detachInput
        ? !historyReferencesValue.current.length
        : command !== undefined || prompt !== undefined || sameReferences()) &&
      sameDraftContext() &&
      sameIdleSender(live, liveValue.current);
    const sameWorkspace = (rows: readonly ConversationSessionSummary[]) =>
      !!session &&
      rows.some(
        (row) =>
          row.id === id &&
          row.agent === session.agent &&
          row.workspace_id === session.workspace_id &&
          row.availability === "readable",
      );

    const refreshSendRevision = async () => {
      const agent = session?.agent;
      if (
        access.status !== "approved" ||
        !access.device?.send ||
        !live.runtimeBootId ||
        !live.executionMode ||
        !isLiveSessionAgent(agent) ||
        !sameIdleSender(live, live)
      )
        return;
      if (!stillCurrent() || !sameWorkspace(catalogSessions.current)) return;
      const verified = await syncAccess(stillCurrent);
      if (!verified || !stillCurrent()) return;
      const [catalog, checked] = await Promise.all([
        retryBusyRead(() => client.catalog()),
        retryBusyRead(() => client.sessionCapabilities(id, agent)),
      ]);
      if (
        !stillCurrent() ||
        !sameWorkspace(catalog.sessions) ||
        checked?.sessionId !== id ||
        checked.executionMode !== live.executionMode ||
        checked.status !== "idle" ||
        (checked.execution && checked.execution.owner !== live.execution?.owner) ||
        !checked.features.send?.available ||
        (attachmentIds.length && !checked.features.attachments?.available) ||
        (resourceIds.length && !checked.features.context?.available) ||
        (extra?.requiresGoal && !canSubmitGoalDraft(checked))
      )
        return;
      const next = await retryBusyRead(() => client.live(id));
      const current = liveValue.current;
      if (
        stillCurrent() &&
        sameWorkspace(catalogSessions.current) &&
        sameIdleSender(live, next) &&
        next.messageTextLimitBytes === live.messageTextLimitBytes &&
        Number.isSafeInteger(next.revision) &&
        next.revision !== live.revision &&
        (current?.revision === live.revision || (current && current.revision <= next.revision))
      )
        return next.revision;
    };
    const finishPending = () => {
      if (!scope) return;
      forgetPending(scope, requestId);
      if (durableScope.current === scope) durablePending.current = readPending(scope);
    };
    try {
      if (extra?.attachmentIds?.length || extra?.resourceIds?.length || extra?.requiresGoal) {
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
          if (blocksOutcome(id, kind)) {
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
      const attempt = async (expectedRevision: number) => {
        if (durableReceipt) {
          try {
            if (!scope) throw new Error("missing_device_scope");
            activeReceipts.current.set(requestId, { scope, generation: g, bootId: access.bootId });
            rememberPending(scope, { ...pending, requestId });
            if (kind === "send")
              keepOutcomeDraft(
                id,
                requestId,
                scope,
                command === undefined ? message || text : undefined,
                {
                  attachmentIds,
                  resourceSelections: extra?.resourceSelections ?? [],
                  historyReferences,
                },
                identifiedPreview && { ...identifiedPreview, requestId },
              );
            durablePending.current = readPending(scope);
          } catch {
            throw new ApiError(409, "pending_storage_unavailable", "not-dispatched");
          }
        }
        return client.request<{
          status?: string;
          reason?: string;
          nativeMessageId?: string | null;
        }>(kind, {
          sessionId: id,
          requestId,
          bootId: access.bootId,
          expectedRevision,
          ...(kind === "send"
            ? {
                text,
                ...(historyReferences.length
                  ? { historyReferences: historyReferences.map((item) => item.reference) }
                  : {}),
                ...(attachmentIds.length ? { attachmentIds } : {}),
                ...(resourceIds.length ? { resourceIds } : {}),
              }
            : kind === "stop"
              ? { turnId: live.turnId }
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
        });
      };
      const result = await attempt(live.revision).catch(async (error: unknown) => {
        if (
          kind !== "send" ||
          !(error instanceof ApiError) ||
          error.controlOutcome !== REMOTE_CONTROL_OUTCOMES.notDispatched ||
          error.unregisteredReason ||
          (error.reason ?? error.code) !== REMOTE_ERROR_CODES.staleState
        )
          throw error;
        const revision = await refreshSendRevision().catch(() => undefined);
        if (revision === undefined || !stillCurrent() || !sameWorkspace(catalogSessions.current))
          throw error;
        try {
          finishPending();
        } catch {
          throw error;
        }
        activeReceipts.current.delete(requestId);
        sendPreviews.drop(requestId, scope, id);
        requestId = crypto.randomUUID();
        showPendingSend();
        return attempt(revision);
      });
      if (scope) {
        if (card && scope === durableScope.current && accessRef.current?.bootId === access.bootId)
          recordInteractionOutcome({ ...pending, requestId }, "accepted");
        finishPending();
      }
      const acceptedPreview = previewForRequest(false);
      if (kind === "send" && result?.nativeMessageId === null) {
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
      if (g !== generation.current) return;
      // An accepted queue entry owns no native turn yet. The current owner may run its own turns.
      receipt.current =
        kind === "send" && isWaitingForOwnerAcknowledgement(result)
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
      setNotice("accepted", undefined, kind);
      if (kind === "send" && command === undefined && !detachInput) {
        settleResources(extra?.resourceSelections);
        setMessage("");
        setHistoryReferences([]);
      }
      setModal(undefined);
      await refresh();
      return true;
    } catch (e) {
      activeReceipts.current.delete(requestId);
      const refused = e instanceof ApiError && e.controlOutcome === "not-dispatched";
      if (refused) sendPreviews.drop(requestId, scope, id);
      else {
        const uncertainPreview = previewForRequest(false);
        if (scope && uncertainPreview && canRetainPreview)
          sendPreviews.put(scope, id, uncertainPreview);
      }
      if (scope && refused) {
        try {
          finishPending();
        } catch {
          /* Keep the durable fence if browser storage could not be updated. */
        }
      }
      if (g === generation.current) {
        if (e instanceof ApiError && e.code === "access_ended") {
          fail(e, g);
        } else {
          setControlReady(false);
          refreshRequired.current = true;
          if (e instanceof ApiError && e.controlOutcome === "not-dispatched") {
            if (identifiedPreview && !restoreDraft()) {
              keepRefusedPreview = true;
              const refusedPreview = {
                ...previewForRequest(false)!,
                recover: () => {
                  if (restoreDraft()) setNotice("notDispatched", undefined, "send");
                },
              };
              if (scope) sendPreviews.put(scope, id, refusedPreview);
              setPendingSend({ ...refusedPreview, sessionId: id });
            }
            setNotice(
              "notDispatched",
              sessionControlRefusalReason(
                catalogSessions.current.find((session) => session.id === id)?.agent,
                e.reason,
                e.code,
              ),
              kind,
            );
            await refresh();
          } else {
            if (!card || !scope) setNotice("uncertain", undefined, kind);
            if (scope && kind === "send" && command === undefined && !detachInput)
              detachOutcomeDraft(id, requestId);
            await refresh();
          }
        }
      }
    } finally {
      activeReceipts.current.delete(requestId);
      if (g === generation.current && !keepRefusedPreview) setPendingSend(undefined);
      mutating.current = false;
      setBusy(false);
    }
  };
}

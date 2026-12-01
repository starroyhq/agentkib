import { useCallback, useRef, useState, type RefObject } from "react";
import {
  ApiError,
  isClaudeCommandRefusal,
  isDshCommandRefusal,
  managedAgentOf,
  needsDurableReceipt,
  sessionProviderDeclaration,
  type Access,
  type Approval,
  type ConversationEventPage,
  type ConversationSessionSummary,
  type ClaudeCommandRefusal,
  type Decision,
  type DshCommandRefusal,
  type Live,
  type ResolvedHistoryReference,
  type SessionCapabilities,
  type SessionResource,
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

export interface OutcomeDraftItems {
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
  afterEventId?: string;
  /** Earlier sends at the same boundary, newest first. */
  precedingRequestIds?: readonly string[];
  sending?: boolean;
  recover?: () => void;
  attachmentNames?: readonly string[];
}
export type PendingSendPreview = PendingSend & { requestId: string };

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

type SendDraftContext = {
  attachmentNames: string[];
  attachmentFiles: File[];
  resources: SessionResource[];
  restore: () => boolean;
};
type ComposerSendDraft = {
  hasContext: boolean;
  take: () => SendDraftContext;
  restore: (context: SendDraftContext) => void;
  focus: () => void;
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

export function useRefusedSends(client: WebClient, selected: string, access?: Access) {
  const [entries, setEntries] = useState<
    { client: WebClient; sessionId: string; binding: string; preview: PendingSendPreview }[]
  >([]);
  const remove = (requestId: string) =>
    setEntries((current) => current.filter(({ preview }) => preview.requestId !== requestId));
  const keep = (
    sessionId: string,
    binding: string,
    preview: PendingSendPreview,
    restore: (focus: boolean) => boolean,
  ) => {
    if (restore(false)) return;
    setEntries((current) =>
      current.some((entry) => entry.preview.requestId === preview.requestId)
        ? current
        : [
            ...current,
            {
              client,
              sessionId,
              binding,
              preview: {
                ...preview,
                recover: () => {
                  if (restore(true)) remove(preview.requestId);
                },
              },
            },
          ],
    );
  };
  const reset = useCallback(() => setEntries([]), []);
  const binding = capabilityAccessBinding(access);
  const previews = entries.flatMap((entry) =>
    entry.client === client && entry.sessionId === selected && entry.binding === binding
      ? [entry.preview]
      : [],
  );
  return { keep, reset, previews };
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
  keepRefusedSend: ReturnType<typeof useRefusedSends>["keep"];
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
  blocksOutcome: (sessionId: string, kind: ControlKind) => boolean;
  interactionOutcome: (
    kind: InteractionOperation,
    item: InteractionIdentity,
  ) => InteractionOutcome | undefined;
  recordInteractionOutcome: (
    entry: SessionControlPending & { interaction?: InteractionIdentity },
    status: "accepted",
  ) => void;
  inputPreviews: (
    entries: readonly Pending[],
    scope: string | undefined,
  ) => PendingSendPreview[] | undefined;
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
  keepRefusedSend,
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
  blocksOutcome,
  interactionOutcome,
  recordInteractionOutcome,
  inputPreviews,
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
    const requestId = crypto.randomUUID();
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
    const scope = durableReceipt ? durableScope.current : undefined;
    const pending = {
      requestId,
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
            requestId,
            precedingRequestIds: inputPreviews(
              durablePending.current.filter((entry) => entry.sessionId === id),
              scope,
            )
              ?.filter((earlier) => earlier.afterEventId === preview.afterEventId)
              .map((earlier) => earlier.requestId)
              .reverse(),
          }
        : undefined;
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
    const accessBinding = capabilityAccessBinding(access);
    const restoreDraft = (focus: boolean) => {
      if (
        selection.current !== id ||
        excludedIds.current.has(id) ||
        capabilityAccessBinding(accessRef.current) !== accessBinding
      )
        return false;
      const composer = sendDraftVersion.current?.draft;
      if (
        messageValue.current ||
        historyReferencesValue.current.length ||
        composer?.hasContext ||
        (context && !composer)
      ) {
        if (focus) composer?.focus();
        return false;
      }
      if (context) composer?.restore(context);
      setHistoryReferences(historyReferences);
      setDraftText(message || text);
      if (focus) composer?.focus();
      setNotice("notDispatched", undefined, "send");
      return true;
    };
    const handleRefusal = identifiedPreview
      ? () => {
          if (capabilityAccessBinding(accessRef.current) !== accessBinding) return;
          keepRefusedSend(
            id,
            accessBinding,
            { ...identifiedPreview, attachmentNames: context?.attachmentNames },
            restoreDraft,
          );
        }
      : undefined;
    if (preview)
      setPendingSend({
        sessionId: id,
        ...(identifiedPreview
          ? { ...identifiedPreview, sending: true, attachmentNames: context?.attachmentNames }
          : preview),
      });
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
      if (durableReceipt) {
        try {
          if (!scope) throw new Error("missing_device_scope");
          activeReceipts.current.set(requestId, { scope, generation: g, bootId: access.bootId });
          rememberPending(scope, pending);
          if (kind === "send")
            keepOutcomeDraft(
              id,
              requestId,
              scope,
              command === undefined ? message || text : undefined,
              {
                attachmentIds: extra?.attachmentIds ? [...extra.attachmentIds] : [],
                resourceSelections: extra?.resourceSelections ?? [],
                historyReferences,
                onRefused: handleRefusal,
              },
              identifiedPreview,
            );
          durablePending.current = readPending(scope);
        } catch {
          throw new ApiError(409, "pending_storage_unavailable", "not-dispatched");
        }
      }
      const result = await client.request<{ status?: string; reason?: string }>(kind, {
        sessionId: id,
        requestId,
        bootId: access.bootId,
        expectedRevision: live.revision,
        ...(kind === "send"
          ? {
              text,
              ...(historyReferences.length
                ? { historyReferences: historyReferences.map((item) => item.reference) }
                : {}),
              ...(extra?.attachmentIds?.length ? { attachmentIds: extra.attachmentIds } : {}),
              ...(extra?.resourceIds?.length ? { resourceIds: extra.resourceIds } : {}),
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
      if (scope) {
        if (card && scope === durableScope.current && accessRef.current?.bootId === access.bootId)
          recordInteractionOutcome(pending, "accepted");
        forgetPending(scope, requestId);
        if (durableScope.current === scope) durablePending.current = readPending(scope);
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
      if (refused && e.code !== "access_ended") handleRefusal?.();
      if (scope && refused) {
        try {
          forgetPending(scope, requestId);
          if (durableScope.current === scope) durablePending.current = readPending(scope);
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
          if (refused) {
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
      if (g === generation.current) setPendingSend(undefined);
      mutating.current = false;
      setBusy(false);
    }
  };
}

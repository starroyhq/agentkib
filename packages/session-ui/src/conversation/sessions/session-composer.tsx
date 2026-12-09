import { pendingScope } from "./pending-controls";
import {
  sessionMessageLimit,
  sessionProviderDeclaration,
  type Live,
  type ConversationEventPage,
  type ResolvedHistoryReference,
} from "@agentkib/web-client";
import { AlertTriangle } from "lucide-react";
import {
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ComponentType,
  type ReactNode,
} from "react";
import { isWriterUnconfirmed } from "../../agents/claude-code/session-reconcile";
import type { WriterLockDraft } from "../../agents/claude-code/writer-lock-draft";
import { sessionApprovalRuntime } from "../../agents/session-approvals";
import {
  composerPanelShortcut,
  planSlashOption,
  resolveSessionCommands,
  type AgentKibPanel,
} from "../../agents/session-commands";
import {
  sessionContinuationRegistration,
  sessionResumeCommandLoader,
} from "../../agents/session-continuation";
import {
  queueAccessGranted,
  queueActionGranted,
  registeredRunningSteer,
  registeredSessionQueue,
} from "../../agents/session-queue";
import {
  hostAdmitsManagedSend,
  sessionControlAvailability,
  sessionStopCapabilityAllows,
} from "../../agents/session-turn-controls";
import { sessionTurnNotice } from "../../agents/session-turn-notice";
import { sessionDegradationEntry } from "../../agents/session-degradation";
import {
  SessionDegradationSlot,
  type ComposerDegradation,
} from "../../agents/session-degradation-slot";
import {
  isWorkspaceResumeSend,
  type WorkspaceResumeIntent,
} from "../../agents/codex/workspace-resume";
import { commandPrompt } from "../../command-prompts";
import {
  ComposerAttachmentStrip,
  composerAttachmentCopy,
  type ComposerAttachmentCardItem,
} from "../../composer-attachments";
import { useDelayedBusy } from "../../delayed-busy";
import { sessionTurnStatus } from "../../session-turn-status";
import { settingsTurnLocked } from "../../session-settings-access";
import type { ContextUsageHandle } from "../../context-usage-indicator";
import type { InteractionLocale } from "../../interaction-model";
import { parseGoalDraft, useNewSessionGoalDraft } from "../../new-session-draft";
import { composerDraftUnavailableReason } from "../../session-composer-access";
import { existingSessionComposerCapabilities } from "../../session-composer-capabilities";
import {
  ComposerPrimaryAction,
  ComposerPrimaryStatus,
  SessionComposerInput,
} from "../../session-composer-input";
import { SessionComposerToolbar } from "../../session-composer-toolbar";
import { SessionContextUsageGauge } from "../../session-context-usage-gauge";
import { sessionContinuationCopy } from "../../session-continuation";
import type { createSessionControl, OutcomeDraftItems } from "../../session-control";
import type { useRefusedSends, useSendDraftRegistration } from "../../session-send-drafts";
import { resolveSessionProvider, sessionProviderControlsDisabled } from "../../session-provider";
import { useSessionPlatform } from "../../session-platform";
import { slashPlanQuery, stripSlashPlan, useSlashCommandMenu } from "../../slash-commands";
import { composerAttachmentDraftKey, useComposerAttachments } from "../../use-composer-attachments";
import {
  claimSourceSessionInput,
  readRejectedSessionDraft,
  updateRejectedSessionDraft,
  useSourceSessionInputBlocked,
} from "../../session-continuation-drafts";
import { HistoryReferenceChips } from "../history/history-search-controls";
import { validHistoryMessage } from "../history/history-reference-model";
import type { DetachedOutcomeDraft } from "./outcome-drafts";
import {
  emptyResourceDraft,
  resourceSelection,
  type useSessionResourceDraft,
} from "./session-resource-draft";
import {
  alternateFollowUpShortcut,
  matchesAlternateFollowUpShortcut,
  runningSendAction,
} from "../preferences/send-while-running";
import { useSendWhileRunningSetting } from "../preferences/send-while-running-provider";
import type {
  SessionComposerControlsProps,
  ComposerControlsHandle,
  ComposerPlanState,
} from "./session-composer-controls";
import { sessionCopyForSurface, sessionReason } from "./session-copy";
import { composerLayoutCopy, composerSettingsStatus } from "./composer-layout-copy";
import {
  continuationResources,
  type ContinuationComposerDraft,
  type MoveForkAttachments,
} from "./continuation-draft";
import { InlineQueueRecoveryContext, SessionSendQueue } from "./dsh-queue";
import {
  isQueueResumable,
  sessionStopPausesQueue,
  useStopToResumeGuard,
  type InlineQueueSnapshot,
} from "./inline-queue-state";
import { sessionAgentCopy } from "./session-agent-copy";
import { takeNewSessionDraft } from "./new-session-draft";
import { SessionReadOnly } from "./session-read-only";
import type { SessionPanels } from "./session-panels";
import { SessionOutcomeAction, type SessionOutcomeControls } from "./session-outcome-action";

type ComposerSession = SessionComposerControlsProps["session"] &
  SessionOutcomeControls & {
    page?: ConversationEventPage;
    historyReferences?: ResolvedHistoryReference[];
    setHistoryReferences?: (references: ResolvedHistoryReference[]) => void;
    t: Readonly<Record<string, string>>;
    message: string;
    setMessage: (message: string) => void;
    control: ReturnType<typeof createSessionControl>;
    canSend: boolean;
    canStop: boolean;
    detachedOutcomeDraft?: DetachedOutcomeDraft;
    consumeDetachedOutcomeDraft?: (draft: DetachedOutcomeDraft) => void;
    resourceDraft?: ReturnType<typeof useSessionResourceDraft>;
    attachmentDrafts?: Parameters<typeof useComposerAttachments>[0]["retainedDrafts"];
    recoveredInput?: string;
    registerSendDraft?: ReturnType<typeof useSendDraftRegistration>["registerSendDraft"];
    keepRefusedSend?: ReturnType<typeof useRefusedSends>["keep"];
    checkContinuation?: () => unknown;
    forkContinuation?: (
      draft?: ContinuationComposerDraft,
      moveAttachments?: MoveForkAttachments,
    ) => Promise<string | undefined>;
    takeContinuationDraft?: (id: string) => ContinuationComposerDraft | undefined;
  };

type ComposerDisplay = {
  label: string;
  reason: string;
  tone: "warning" | "active" | "muted";
  loading?: boolean;
  offline?: boolean;
  continuation?:
    | "idle"
    | "starting"
    | "running"
    | "terminal"
    | "terminal-watch"
    | "busy"
    | "codex"
    | "dsh"
    | "dsh-observed"
    | "status-unknown"
    | "view-only";
};

type ComposerPanels = Pick<
  SessionPanels,
  "statusOutsideComposer" | "setFilesOpen" | "setActionsOpen"
>;

export type SessionComposerProps = {
  session: ComposerSession;
  panels?: ComposerPanels | null;
  display: ComposerDisplay;
  connectionStatusInBanner?: boolean;
  connectionNoticeInToolbar?: boolean;
  writeLockLabel?: string;
  renderWriteLock?: (
    draft?: WriterLockDraft,
    fork?: () => Promise<string | undefined>,
  ) => ReactNode;
  retryRef?: { current: (() => Promise<unknown> | void) | null };
  degradation?: ComposerDegradation;
  Controls: ComponentType<SessionComposerControlsProps>;
  TurnNotice: ComponentType<{
    live?: Live;
    locale: InteractionLocale;
    surface?: "desktop" | "web";
  }>;
  ContextUsage?: ComponentType<ComponentProps<typeof SessionContextUsageGauge>>;
};

/** A notice floating above the composer. Opaque: the conversation scrolls behind it. */
const floatingNotice =
  "pointer-events-auto rounded-lg border px-3 py-2 text-xs leading-5 shadow-sm";

export function SessionComposer({
  session,
  panels,
  display,
  connectionStatusInBanner = false,
  connectionNoticeInToolbar = false,
  writeLockLabel,
  renderWriteLock,
  retryRef,
  degradation,
  Controls,
  TurnNotice,
  ContextUsage = SessionContextUsageGauge,
}: SessionComposerProps) {
  const {
    kind: surface,
    components,
    controls: platformControls,
    copy: platformCopy,
    notifications,
    desktop,
  } = useSessionPlatform();
  const { Button, SessionDialog } = components;
  const commandOwner = platformControls.commandSurface === "local-owner";
  const restrictedPlan = platformControls.restrictedComposer === "attachments-and-plan";
  const {
    historyReferences = [],
    setHistoryReferences,
    selected,
    current,
    live,
    client,
    access,
    locale,
    t,
    message,
    setMessage,
    control,
    runSessionAction,
    controlReady,
    capabilities,
    canSend: sessionCanSend,
    canStop: sessionCanStop,
    busy,
    online,
    notice,
    settingsOnlyBlocked,
  } = session;
  const providerDisabled = sessionProviderControlsDisabled(
    access,
    current?.id === selected ? current.agent : undefined,
    live?.sessionId === selected && live.reason
      ? live.reason
      : capabilities?.sessionId === selected
        ? capabilities.reason
        : undefined,
  );
  const confirmWorkspaceResume = desktop?.confirmWorkspaceResume;
  const workspaceResume =
    !sessionCanSend &&
    !!confirmWorkspaceResume &&
    isWorkspaceResumeSend(live) &&
    sessionControlAvailability({
      ready: online && controlReady && !busy,
      access,
      live: { ...live, sendEnabled: true },
      capabilities,
      selected,
      provider: sessionProviderDeclaration(current?.id === selected ? current.agent : undefined),
      canWriteSend: !settingsOnlyBlocked && !session.blocksOutcome?.("send"),
      canWriteStop: false,
    }).canSend;
  const degradedReadOnly = degradation?.state.kind === "replacement";
  const degradedWriteBlocked = degradedReadOnly || degradation?.state.kind === "refused";
  const canSend = (sessionCanSend || workspaceResume) && !providerDisabled && !degradedWriteBlocked;
  const canStop = sessionCanStop && !providerDisabled && !degradedWriteBlocked;
  const directSendReady = controlReady || hostAdmitsManagedSend(access, live);
  // U118: Unknown outcomes never lock the composer input, send button, or attachments.
  const sendOutcomePending = false;
  const reason = (code?: string | null) =>
    sessionReason(locale, code ?? undefined, surface, platformCopy.unavailableReason).text;
  const isClaude = current?.agent === "claude-code";
  const isCodex = current?.agent === "codex";
  const resume = sessionContinuationRegistration(
    current?.id === selected ? current.agent : undefined,
  );
  const loadResumeCommand = sessionResumeCommandLoader(
    current?.id === selected ? current.agent : undefined,
    { local: surface === "desktop" },
  );
  const continuation = sessionContinuationCopy(locale);
  const copy = sessionCopyForSurface(locale, surface);
  const layout = composerLayoutCopy[locale];
  const connectionReasonShown =
    connectionNoticeInToolbar || (display.offline && panels?.statusOutsideComposer);
  const provider = resolveSessionProvider(current, capabilities);
  const terminalInteraction =
    online &&
    current?.id === selected &&
    live?.sessionId === selected &&
    (display.continuation === "terminal" || display.continuation === "terminal-watch")
      ? sessionApprovalRuntime(live, provider?.connection?.kind)?.observedText?.(
          live,
          selected,
          locale,
          surface,
        )
      : undefined;
  const separatePlan = provider && "create" in provider && provider.create.planMode === "mode";
  const composerValue = message;
  const setComposerText = setMessage;
  const [submitted, setSubmitted] = useState(false);
  const submitPending = useRef(false);
  const [waitingForSettings, setWaitingForSettings] = useState(false);
  const [queueSnapshot, setQueueSnapshot] = useState<InlineQueueSnapshot>();
  const [queueReload, setQueueReload] = useState(0);
  const [resumingQueue, setResumingQueue] = useState(false);
  const resumingQueueRef = useRef(false);
  const draftEdits = useRef(0);
  const pendingAcceptedCleanup = useRef(false);
  const lastSendAction = useRef<"send" | "steer" | "queue-add">("send");
  const { getMode: getFollowUpPreference } = useSendWhileRunningSetting();
  const followUpPreference = getFollowUpPreference();
  const [error, setError] = useState("");
  const { resources, setResources } = session.resourceDraft ?? emptyResourceDraft;
  const workspaceId = current?.workspace_id;
  const draftAuthority = useMemo(
    () => ({ client, bootId: access?.bootId, deviceId: access?.device?.id, workspaceId }),
    [client, access?.bootId, access?.device?.id, workspaceId],
  );
  const {
    value: startupGoal,
    load: loadStartupGoal,
    confirmFirstMessage,
    stage: stageGoal,
    handled: startupGoalHandled,
    discard: discardStartupGoal,
  } = useNewSessionGoalDraft(selected, draftAuthority);
  const fileInput = useRef<HTMLInputElement>(null);
  const composerRoot = useRef<HTMLDivElement>(null);
  const [addMenuScope, setAddMenuScope] = useState<string>();
  const firstMessage = useRef<{ sessionId: string; text: string; shown?: boolean }>(undefined);
  const generation = useRef(0);
  const uploadPermission = !!(
    !providerDisabled &&
    access?.device?.attachments &&
    capabilities?.sessionId === selected &&
    capabilities.features.attachments?.available
  );
  // DeepSeek Harness runs a message naming one of its commands itself; the host refuses the
  // ones that need full access to a device without it, so the menu leaves them out.
  const fullAccess = access?.device?.accessMode === "full";
  const addActionsScope = JSON.stringify([
    selected,
    access?.bootId,
    access?.device?.id,
    live?.connectionGeneration,
  ]);
  const compacting = live?.sessionId === selected && live.activity === "compacting";
  const settingsTurnActive = !!sessionTurnStatus(selected, live, current?.externalTurn);
  const showLimitedPlan =
    restrictedPlan && separatePlan === true && !fullAccess && current?.id === selected;
  const limitedSettings =
    showLimitedPlan && capabilities?.sessionId === selected
      ? capabilities.features.settings
      : undefined;
  // Restricted devices can receive the native mode in a live snapshot without its own session ID.
  const observedSettings =
    live?.sessionId === selected &&
    (!live.settings?.sessionId || live.settings.sessionId === selected)
      ? live.settings
      : undefined;
  // Older restricted hosts do not expose a mode directory. The settings action verifies this on write.
  const offeredModes =
    observedSettings?.options?.collaborationModes?.map((item) => item.id) ??
    (["default", "plan"] as const);
  const limitedPlanOn =
    (observedSettings?.selected?.mode ?? observedSettings?.current?.mode) === "plan";
  const nextMode = limitedPlanOn ? "default" : "plan";
  const canChangeLimitedPlan = !!(
    showLimitedPlan &&
    limitedSettings?.available &&
    offeredModes.includes("plan") &&
    access?.status === "approved" &&
    access.experimentalEnabled &&
    access.device &&
    access.device.settings !== false &&
    live?.sessionId === selected &&
    offeredModes.includes(nextMode) &&
    online &&
    controlReady &&
    !busy &&
    !submitted &&
    !settingsTurnLocked(
      "settings",
      { mode: nextMode },
      live,
      capabilities,
      observedSettings,
      settingsTurnActive,
    ) &&
    session.settingsNotice?.status !== "writing"
  );
  const changeLimitedPlan = () => {
    if (canChangeLimitedPlan) void runSessionAction("settings", { mode: nextMode });
  };
  const settingsNotice =
    showLimitedPlan &&
    (session.settingsNotice?.target ?? session.settingsNotice?.group) === "permissions"
      ? session.settingsNotice
      : undefined;
  const planWriteStatus = composerSettingsStatus(settingsNotice, reason, t.notDispatched);
  const planWriting = settingsNotice?.status === "writing";
  const canChooseAttachments = uploadPermission && !busy && !submitted;
  const canOpenAddMenu = canChooseAttachments || canChangeLimitedPlan;
  const commandProvider =
    current?.id === selected ? sessionProviderDeclaration(current.agent) : undefined;
  const slotsGranted = fullAccess && access?.device?.advancedControl === true;
  const composerCapabilities = existingSessionComposerCapabilities({
    access,
    agent: current?.agent,
    currentId: current?.id,
    capabilities,
    sessionId: selected,
    legacyReads: isCodex && typeof client.sessionCapabilities !== "function",
  });
  const canUploadDraft = uploadPermission && !busy && !submitted && !sendOutcomePending;
  const draftKey = (id: string, workspace: string | undefined) =>
    composerAttachmentDraftKey(id, workspace, access);
  const attachmentDraftKey =
    session.attachmentDrafts && current?.id === selected
      ? draftKey(selected, workspaceId)
      : undefined;
  const {
    uploads,
    add,
    remove,
    removeByIds: removeUploadsByIds,
    retry: retryAttachment,
    keepUnavailable,
    clear: clearUploads,
    moveToFork,
    restoreSubmitted,
    preview,
    setPreviewKey,
    unavailablePreview,
  } = useComposerAttachments({
    client,
    sessionId: selected,
    authority: draftAuthority,
    granted: access?.device?.attachments === true,
    canUpload: canUploadDraft,
    copy,
    onError: setError,
    retainedDrafts: session.attachmentDrafts,
    retainedKey: attachmentDraftKey,
    readRetainedFiles: () =>
      current?.id === selected
        ? readRejectedSessionDraft(client, current, access)?.files
        : undefined,
    recoveredInput: session.recoveredInput,
    onRetainedFilesChanged: (files) => {
      if (current?.id !== selected) return;
      updateRejectedSessionDraft(client, current, access, { files });
    },
  });
  const draftUnknown = false;
  const draftReady =
    online &&
    !busy &&
    !submitted &&
    !degradedWriteBlocked &&
    !draftUnknown &&
    current?.id === selected &&
    capabilities?.sessionId === selected;
  const localSettings = composerCapabilities.reservesModelSlot;
  const localGoal =
    slotsGranted && (composerCapabilities.goalReadable || composerCapabilities.goalDraftOffered);
  const feature = composerCapabilities.feature;
  const commands = resolveSessionCommands({
    provider: commandProvider,
    selected,
    capabilities,
    canSend: canSend && directSendReady && !settingsOnlyBlocked,
    canReadNativeCommands:
      canSend || (access?.status === "approved" && access.device?.send === true),
    localOwner: commandOwner,
    fullAccess,
    model: localSettings,
    goal: localGoal,
    locale,
    fallbackLabel: current?.agent,
    modelDisabledReason: reason(composerCapabilities.settingsReadReason),
    goalDisabledReason: reason(feature("goal")?.reason ?? feature("goal-draft")?.reason),
    nativeDisabledReason: reason(feature("send")?.reason ?? capabilities?.reason),
    canRun: (action) =>
      !settingsOnlyBlocked &&
      !session.blocksOutcome?.(action) &&
      ((action === "goal-set" && localGoal && composerCapabilities.goalDraftOffered) ||
        ((action === "send" ? directSendReady && canSend : controlReady) &&
          feature(action)?.available === true)),
    actionDisabledReason: (action) => reason(feature(action)?.reason),
  });
  // A refused command keeps its draft; the explanation goes once the draft changes.
  const [commandNotice, setCommandNotice] = useState<{ draft: string; reason: string }>();
  // A command typed without an argument opens AgentKib's control for it, as a button would.
  const controls = useRef<ComposerControlsHandle>(null);
  const limitedUsage = useRef<ContextUsageHandle>(null);
  // Plan shortcuts use the same readiness as the visible plan control.
  const [reportedPlan, setPlanState] = useState<ComposerPlanState>({
    on: false,
    available: false,
  });
  const planState = fullAccess ? reportedPlan : { on: false, available: false };
  const planOption = useMemo(() => planSlashOption(locale), [locale]);
  const slash = useSlashCommandMenu({
    value: composerValue,
    options: commands.options,
    enabled: commands.enabled && draftReady,
    copy: { label: commands.label, empty: commands.empty },
    plan:
      commandProvider?.composer &&
      "plan" in commandProvider.composer &&
      commandProvider.composer.plan &&
      planState.available
        ? {
            option: planOption,
            query: slashPlanQuery,
            strip: stripSlashPlan,
            enter: () => controls.current?.plan() ?? false,
          }
        : undefined,
    onChoose: setMessage,
  });
  const openPanel = (panel: AgentKibPanel, command?: string) => {
    if (panel === "settings") {
      const target =
        command === "permissions"
          ? "permissions"
          : command === "status"
            ? "usage"
            : command === "effort"
              ? "effort"
              : "models";
      if (target === "usage" && limitedUsage.current) {
        limitedUsage.current.open();
        return true;
      }
      return controls.current?.open(target) ?? false;
    }
    if (panel === "goal") return controls.current?.open(panel) ?? false;
    if (!panels) return false;
    if (panel === "files") panels.setFilesOpen(true);
    else panels.setActionsOpen(true);
    return true;
  };
  useEffect(() => {
    if (!restrictedPlan) setAddMenuScope(undefined);
    setSubmitted(false);
    setWaitingForSettings(false);
    setResumingQueue(false);
    resumingQueueRef.current = false;
    firstMessage.current = undefined;
    submitPending.current = false;
    pendingAcceptedCleanup.current = false;
    setError("");
    setCommandNotice(undefined);
    return () => {
      generation.current++;
    };
  }, [selected, setComposerText, draftAuthority, restrictedPlan]);
  useEffect(() => {
    if (!restrictedPlan && (!canChooseAttachments || fullAccess)) setAddMenuScope(undefined);
  }, [restrictedPlan, canChooseAttachments, fullAccess]);
  useEffect(() => {
    if (!access?.device || slotsGranted) return;
    discardStartupGoal();
  }, [access?.device?.id, slotsGranted, discardStartupGoal]);
  useEffect(() => {
    if (submitPending.current || (!submitted && !pendingAcceptedCleanup.current)) return;
    if (notice === "accepted" && !session.blocksOutcome) {
      pendingAcceptedCleanup.current = false;
      clearUploads();
      setHistoryReferences?.([]);
      setMessage("");
      setSubmitted(false);
    } else if (notice === "notDispatched") {
      pendingAcceptedCleanup.current = false;
      setSubmitted(false);
    } else if (notice === "uncertain") {
      setSubmitted(false);
    }
  }, [notice, submitted, setMessage, setHistoryReferences, clearUploads, session.blocksOutcome]);
  const detachedDraft =
    session.detachedOutcomeDraft?.sessionId === selected ? session.detachedOutcomeDraft : undefined;
  const { consumeDetachedOutcomeDraft } = session;
  useLayoutEffect(() => {
    if (!detachedDraft) return;
    if (session.attachmentDrafts && (!attachmentDraftKey || !access?.device?.attachments)) return;
    removeUploadsByIds(detachedDraft.attachmentIds);
    consumeDetachedOutcomeDraft?.(detachedDraft);
  }, [
    access?.device?.attachments,
    attachmentDraftKey,
    consumeDetachedOutcomeDraft,
    detachedDraft,
    removeUploadsByIds,
    session.attachmentDrafts,
  ]);
  useEffect(() => {
    if (!online || !controlReady || busy || submitted || capabilities?.sessionId !== selected)
      return;
    const draft = session.takeContinuationDraft?.(selected);
    if (!draft) return;
    setResources(continuationResources(draft.resources));
    if (!draft.files.length) return;
    if (uploadPermission) void add(draft.files);
    else {
      keepUnavailable(draft.files);
      setError(reason(capabilities.features.attachments?.reason));
    }
  }, [
    selected,
    online,
    controlReady,
    capabilities?.sessionId,
    uploadPermission,
    busy,
    submitted,
    session.takeContinuationDraft,
    setResources,
  ]);
  // A session just started from the new-session composer brings its first message. It goes out
  // once, as soon as this session can take it; a failed upload, a send that cannot go now or an
  // edit leaves it here as the draft.
  useEffect(() => {
    if (!online || !controlReady || busy || submitted || capabilities?.sessionId !== selected)
      return;
    const manualScope = access?.device?.id
      ? pendingScope(client?.origin ?? "", access.device.id)
      : undefined;
    const draft = takeNewSessionDraft(selected, Date.now(), manualScope);
    if (!draft) return;
    setMessage(draft.text);
    setResources(draft.resources ?? []);
    loadStartupGoal(draft, draft.send);
    const hasMessage = !!draft.text.trim() || draft.files.length > 0;
    firstMessage.current =
      draft.send && hasMessage ? { sessionId: selected, text: draft.text } : undefined;
    if (!draft.files.length) return;
    if (uploadPermission) void add(draft.files);
    else {
      firstMessage.current = undefined;
      keepUnavailable(draft.files);
      setError(
        sessionReason(
          locale,
          capabilities.features.attachments?.reason,
          "desktop",
          platformCopy.unavailableReason,
        ).text,
      );
    }
  }, [
    loadStartupGoal,
    access?.device?.id,
    client,
    selected,
    online,
    controlReady,
    capabilities?.sessionId,
    uploadPermission,
    busy,
    submitted,
    setMessage,
  ]);
  const draftReason = composerDraftUnavailableReason(selected, capabilities, access?.device, {
    attachments: uploads.length > 0,
    references: resources.length > 0,
    goal: !!startupGoal,
  });
  const ready =
    !draftReason &&
    uploads.every((item) => !!item.result) &&
    resources.every((item) => item.available);
  const readOnlyTerminalWait =
    surface === "web" &&
    live?.executionMode === "claude-follower" &&
    (live.status === "awaiting-approval" || live.status === "waiting-input");
  const attachmentIds = uploads.flatMap((item) => (item.result ? [item.result.id] : []));
  const readyResources = resources.filter((item) => item.available);
  const resourceIds = readyResources.map((item) => item.id);
  const resourceSelections = readyResources.map((item) => item[resourceSelection]);
  const resumeDraftKey = workspaceResume
    ? JSON.stringify([
        message,
        attachmentIds,
        resourceIds,
        historyReferences.map(({ reference }) => reference),
      ])
    : undefined;
  const currentResumeDraft = useRef(resumeDraftKey);
  currentResumeDraft.current = resumeDraftKey;
  const { registerSendDraft } = session;
  const detachDirect = !!registerSendDraft && live?.executionMode === "claude-managed";
  const snapshotSendDraft = () => {
    const visit = generation.current;
    return {
      attachmentNames: uploads.map(({ name }) => name),
      attachmentFiles: uploads.flatMap(({ file }) => (file ? [file] : [])),
      resources,
      restore: () => {
        if (visit !== generation.current) return false;
        restoreSubmitted();
        return true;
      },
    };
  };
  const takeSendDraft = () => {
    const context = snapshotSendDraft();
    removeUploadsByIds(attachmentIds);
    session.resourceDraft?.settleResources(resourceSelections);
    return context;
  };
  useLayoutEffect(
    () =>
      registerSendDraft?.({
        hasContext: !!(uploads.length || resources.length || startupGoal),
        peekFiles: () => snapshotSendDraft().attachmentFiles,
        snapshot: snapshotSendDraft,
        take: takeSendDraft,
        restore: (context) => {
          if (!context.restore() && context.attachmentFiles.length) {
            if (canUploadDraft) add(context.attachmentFiles);
            else keepUnavailable(context.attachmentFiles);
          }
          setResources(context.resources);
        },
        focus: () => composerRoot.current?.querySelector("textarea")?.focus(),
      }),
    [registerSendDraft, selected, draftAuthority, uploads, resources, startupGoal, canUploadDraft],
  );
  const latestMessage = useRef(message);
  latestMessage.current = message;
  const draft = composerValue;
  const limit = sessionMessageLimit(access?.messageTextLimitBytes, live?.messageTextLimitBytes);
  const occupiedDraft = useSourceSessionInputBlocked(client, current, access, {
    text: message,
    files: snapshotSendDraft().attachmentFiles,
    references: historyReferences,
  });
  const valid =
    ready &&
    !occupiedDraft &&
    validHistoryMessage(draft, historyReferences, attachmentIds.length > 0, limit);
  const queuePanel =
    current?.id === selected
      ? registeredSessionQueue(
          current.agent,
          provider,
          live?.sessionId === selected ? live.executionMode : undefined,
        )
      : undefined;
  const turnNotice = sessionTurnNotice({
    current,
    selected,
    live,
    refused: notice === "notDispatched" ? session.noticeReason : undefined,
  });
  const RegisteredTurnNotice = turnNotice?.Component;
  const serialQueue = queuePanel?.surface === "managed" && queuePanel.serial;
  const [heldQueueSession, setHeldQueueSession] = useState<string>();
  const queueHeld = serialQueue && heldQueueSession === selected;
  const queueDraftAllowed =
    !serialQueue ||
    (!!draft.trim() && !historyReferences.length && !attachmentIds.length && !resourceIds.length);
  const queueCapabilities = capabilities?.sessionId === selected ? capabilities : undefined;
  const queueAdd = queueCapabilities?.features["queue-add"];
  const steer = queueCapabilities?.features.steer;
  const steerOffered = current?.id === selected && registeredRunningSteer(provider);
  const steerReady = steerOffered && queueAccessGranted(access) && steer?.available === true;
  const queueAddReady =
    queueDraftAllowed &&
    queueActionGranted(queuePanel, "add", access) &&
    queueAdd?.available === true;
  const resourceNeedsMessage =
    resourceIds.length > 0 && !draft.trim() && !attachmentIds.length && !historyReferences.length;
  const [promptForMessage, setPromptForMessage] = useState(false);
  useEffect(() => {
    setPromptForMessage(false);
  }, [draft, resourceNeedsMessage, selected]);
  const panelShortcut = composerPanelShortcut(draft, localSettings, localGoal);
  const decision = commands.parse(draft);
  const localCommandReady =
    !providerDisabled &&
    draftReady &&
    !attachmentIds.length &&
    !resourceIds.length &&
    !historyReferences.length &&
    (!!panelShortcut ||
      (!settingsOnlyBlocked &&
        !!decision &&
        ((localSettings &&
          composerCapabilities.settingsWritable &&
          (decision.localControl === "model" || decision.localControl === "effort") &&
          (!decision.args || controlReady)) ||
          (localGoal &&
            decision.localControl === "goal" &&
            (controlReady ||
              (composerCapabilities.goalDraftOffered &&
                composerCapabilities.feature("goal-set")?.available !== true))))));
  async function send(action: "send" | "steer" | "queue-add") {
    if (degradedWriteBlocked) return;
    if (
      providerDisabled ||
      !valid ||
      readOnlyTerminalWait ||
      (action === "queue-add" && !queueAddReady) ||
      (action === "steer" && !steerReady) ||
      (action !== "send" && followUpRequired && !hasCurrentFollowUpPreference()) ||
      session.blocksOutcome?.(action) ||
      (startupGoal && action !== "send") ||
      !online ||
      (settingsOnlyBlocked && !(action === "send" && panelShortcut && localCommandReady)) ||
      draftUnknown ||
      busy ||
      submitted ||
      submitPending.current ||
      (live?.activity === "compacting" && action !== "queue-add")
    )
      return;
    // Client command actions use a standalone send. Refusals keep the user's draft.
    const plain =
      action === "send" &&
      !attachmentIds.length &&
      !resourceIds.length &&
      !historyReferences.length;
    const panel = plain
      ? panelShortcut
        ? panelShortcut === "goal"
          ? "goal"
          : "settings"
        : decision?.panel
      : null;
    if (panel && openPanel(panel, panelShortcut ?? decision?.command)) {
      setCommandNotice(undefined);
      setMessage("");
      return;
    }
    if (plain && panelShortcut) return;
    const mapped = plain ? decision?.action : undefined;
    if (mapped && session.blocksOutcome?.(mapped.action)) return;
    if (
      mapped?.action === "goal-set" &&
      draftReady &&
      localGoal &&
      composerCapabilities.goalDraftOffered &&
      composerCapabilities.feature("goal-set")?.available !== true
    ) {
      const goalDraft = parseGoalDraft(mapped.fields.objective, "");
      if (!goalDraft) {
        if (decision?.invalidGoalReason)
          setCommandNotice({ draft, reason: decision.invalidGoalReason });
        return;
      }
      stageGoal(goalDraft);
      setCommandNotice(undefined);
      setMessage("");
      return;
    }
    const direct = action === "send" && (!mapped || mapped.action === "send");
    if (direct ? !directSendReady || !canSend : !controlReady) return;
    const refusal = decision?.refusal;
    if (refusal && !(mapped && feature(mapped.action)?.available)) {
      setCommandNotice({
        draft,
        reason: decision.refusalReason ?? refusal,
      });
      return;
    }
    // `/plan <message>` keeps the message for the turn that runs in Plan mode.
    const keptDraft = mapped && "draft" in mapped ? mapped.draft : undefined;
    setCommandNotice(undefined);
    lastSendAction.current = action;
    const requestGeneration = generation.current;
    const continuationInput =
      (action === "send" || action === "queue-add") && current?.id === selected && access && !mapped
        ? claimSourceSessionInput(client, current, access, {
            text: message,
            files: snapshotSendDraft().attachmentFiles,
            references: historyReferences,
          })
        : undefined;
    if (
      action === "send" &&
      current?.id === selected &&
      sessionDegradationEntry(current.agent) &&
      !mapped &&
      !continuationInput
    )
      return;
    const draftArgs: [] | [OutcomeDraftItems] =
      continuationInput || resourceIds.length || historyReferences.length
        ? [{ resourceSelections, historyReferences, continuationInput }]
        : [];
    const detached = detachDirect && action === "send" && (!mapped || mapped.action === "send");
    submitPending.current = true;
    const editAtClick = draftEdits.current;
    const resumeConsent =
      workspaceResume && confirmWorkspaceResume
        ? {
            confirmWorkspaceResume: (intent: WorkspaceResumeIntent, stillCurrent: () => boolean) =>
              confirmWorkspaceResume(
                intent,
                [{ id: selected }],
                locale,
                () =>
                  stillCurrent() &&
                  generation.current === requestGeneration &&
                  draftEdits.current === editAtClick &&
                  currentResumeDraft.current === resumeDraftKey,
              ),
          }
        : undefined;
    try {
      const settings =
        action === "send" && (!mapped || mapped.action === "send")
          ? controls.current?.flushModelDraft?.()
          : undefined;
      let settingsRefused = false;
      if (settings) {
        setWaitingForSettings(true);
        const context = snapshotSendDraft();
        settingsRefused = !(await settings);
        if (requestGeneration !== generation.current) {
          session.keepRefusedSend?.(
            selected,
            {
              requestId: crypto.randomUUID(),
              text: message,
              afterEventId: session.page?.events.at(-1)?.id,
            },
            historyReferences,
            context,
            workspaceId ?? undefined,
          );
          return;
        }
        setWaitingForSettings(false);
      }
      const preserveText = draftEdits.current !== editAtClick || latestMessage.current !== message;
      if (settingsRefused && !preserveText) return;
      const sendDraft = settings
        ? {
            draft: {
              message,
              references: historyReferences,
              take: takeSendDraft,
              preserveText,
              ...(settingsRefused && { settingsRefused: true }),
            },
          }
        : undefined;
      setSubmitted(!settingsRefused && !detached);
      // `/review` and `/init` go out as a message AgentKib writes, in the reader's language.
      const result =
        mapped?.action === "send"
          ? await control("send", undefined, undefined, undefined, undefined, {
              prompt: commandPrompt(locale, mapped.prompt),
              ...resumeConsent,
              ...sendDraft,
            })
          : mapped
            ? await runSessionAction(mapped.action, "fields" in mapped ? mapped.fields : undefined)
            : action === "send"
              ? await control("send", undefined, undefined, undefined, undefined, {
                  attachmentIds,
                  continuationInput,
                  ...resumeConsent,
                  ...sendDraft,
                  ...(startupGoal ? { requiresGoal: true } : {}),
                  ...(resourceIds.length ? { resourceIds, resourceSelections } : {}),
                })
              : await runSessionAction(
                  action,
                  {
                    text: draft.trim(),
                    ...(historyReferences.length
                      ? { historyReferences: historyReferences.map((item) => item.reference) }
                      : {}),
                    ...(attachmentIds.length ? { attachmentIds } : {}),
                    ...(resourceIds.length ? { resourceIds } : {}),
                    ...(action === "steer" ? { turnId: live?.turnId } : {}),
                  },
                  ...draftArgs,
                );
      if (result && requestGeneration === generation.current) {
        pendingAcceptedCleanup.current = false;
        if (action === "send" && !mapped) confirmFirstMessage(live?.revision);
        if (
          !detached &&
          !(typeof result === "object" && "sentAfterSteer" in result) &&
          (!continuationInput || continuationInput.ownsEditor())
        ) {
          if (settings) removeUploadsByIds(attachmentIds);
          else {
            clearUploads();
            setHistoryReferences?.([]);
            setComposerText("");
            setMessage(keptDraft ?? "");
          }
        }
        setSubmitted(false);
      } else if (
        !result &&
        !continuationInput &&
        !settings &&
        !detached &&
        !resumeConsent &&
        requestGeneration === generation.current
      ) {
        pendingAcceptedCleanup.current = true;
      }
    } finally {
      continuationInput?.finish();
      if (requestGeneration === generation.current) {
        submitPending.current = false;
        setWaitingForSettings(false);
        setSubmitted(false);
      }
    }
  }
  const running =
    live?.sessionId === selected &&
    live.status === "running" &&
    display.continuation !== "dsh-observed";
  const connectionToastId = useId();
  const connectionFailure =
    !canSend && !running && !compacting && display.reason === reason("codex-connection-failed");
  useEffect(() => {
    if (!connectionFailure) return;
    notifications.error(display.reason, { id: connectionToastId });
    return () => {
      notifications.dismiss(connectionToastId);
    };
  }, [connectionFailure, connectionToastId, display.reason, notifications, selected]);
  const canSubmit =
    online && directSendReady && canSend && !settingsOnlyBlocked && !readOnlyTerminalWait;
  const canAdvanced = !!(
    !providerDisabled &&
    !degradedWriteBlocked &&
    access?.device?.advancedControl &&
    controlReady &&
    online &&
    !busy &&
    !settingsOnlyBlocked
  );
  // A provider without steering has just one follow-up action. A temporarily
  // unavailable action keeps its meaning. A steer can hand off to send if its turn ends
  // during preflight and the host supports semantic send admission.
  const serialTurn = serialQueue && online ? sessionTurnStatus(selected, live) : undefined;
  const followUp = running || compacting || !!serialTurn;
  const hasCurrentFollowUpPreference = () =>
    followUpPreference !== undefined && getFollowUpPreference() === followUpPreference;
  const runningAction = runningSendAction((steerOffered && followUpPreference) || "queue");
  // The shortcut also replaces the old menu for explicitly adding to an idle serial queue.
  const alternateAction =
    followUp && steerOffered
      ? runningSendAction(followUpPreference === "steer" ? "queue" : "steer")
      : "queue-add";
  const canSendFollowUp =
    canAdvanced && !startupGoal && !draftUnknown && valid && !submitted && !readOnlyTerminalWait;
  const canFollowUp = (action: "queue-add" | "steer") =>
    canSendFollowUp &&
    !session.blocksOutcome?.(action) &&
    (action === "queue-add" ? queueAddReady : !compacting && steerReady);
  const followUpRequired = followUp || queueHeld || (serialQueue && !canSubmit);
  const checkingFollowUp = followUpRequired && steerOffered && followUpPreference === undefined;
  const runningReady =
    !localCommandReady && followUpRequired && !checkingFollowUp && canFollowUp(runningAction);
  const directReady = localCommandReady || (!followUpRequired && canSubmit);
  const canPromptForMessage =
    resourceNeedsMessage && ready && directReady && !draftUnknown && !busy && !submitted;
  const runningLabel = runningAction === "steer" ? copy.steer : copy.queueAdd;
  const alternateLabel = alternateAction === "steer" ? copy.steer : copy.queueAdd;
  const runningTitle =
    followUp && steerOffered && canFollowUp(alternateAction)
      ? locale === "en-US"
        ? `${runningLabel} (${alternateFollowUpShortcut(desktop?.isMacOS)} ${alternateLabel})`
        : `${runningLabel}（${alternateFollowUpShortcut(desktop?.isMacOS)} ${alternateLabel}）`
      : runningLabel;
  const stopAllowed =
    canStop &&
    live?.sessionId === selected &&
    sessionStopCapabilityAllows(
      live,
      capabilities,
      selected,
      sessionProviderDeclaration(current?.agent),
    );
  // Manual compaction may have no turn to stop.
  const serialStopTarget = serialTurn?.kind === "compacting" ? !!serialTurn.turnId : !!serialTurn;
  const stopping = !localCommandReady && !runningReady && (stopAllowed || serialStopTarget);
  const sendTarget = !localCommandReady && followUpRequired ? runningAction : "send";
  useEffect(() => {
    const first = firstMessage.current;
    if (!first) return;
    // The draft reaches the composer a render after it is taken; only a change after that is an edit.
    if (composerValue === first.text) first.shown = true;
    if (first.sessionId !== selected || (first.shown && composerValue !== first.text) || error) {
      firstMessage.current = undefined;
      return;
    }
    if (
      !first.shown ||
      !ready ||
      !valid ||
      !canSubmit ||
      followUp ||
      submitted ||
      submitPending.current
    )
      return;
    if (!directReady && !runningReady) return;
    firstMessage.current = undefined;
    void send(sendTarget);
  });
  const retrySendAction = useRef<() => Promise<unknown> | void>(() => undefined);
  useEffect(() => {
    retrySendAction.current = () => {
      const target =
        lastSendAction.current !== "send" && followUp ? lastSendAction.current : sendTarget;
      return send(target);
    };
  });
  useEffect(() => {
    if (!retryRef) return;
    retryRef.current = () => retrySendAction.current();
    return () => {
      retryRef.current = null;
    };
  }, [retryRef]);
  const sendActions = ["send", "steer", "queue-add"] as const;
  const showSending = useDelayedBusy(submitted);
  const showResuming = useDelayedBusy(resumingQueue);
  const selectedLive = live?.sessionId === selected ? live : undefined;
  const stopPausesQueue = sessionStopPausesQueue(capabilities, selected);
  const activeQueueSnapshot = queueSnapshot?.sessionId === selected ? queueSnapshot : undefined;
  const queueResumable =
    stopPausesQueue &&
    !providerDisabled &&
    isQueueResumable({
      sessionId: selected,
      access,
      live: selectedLive,
      capabilities,
      queue: activeQueueSnapshot?.queue,
      queueActionAllowed:
        queuePanel?.surface === "managed" && queueActionGranted(queuePanel, "resume", access),
      readError: Boolean(activeQueueSnapshot?.error),
    });
  const isReadOnlyReplacement =
    !renderWriteLock &&
    !!resume?.loadResumeCommand &&
    display.continuation === "view-only" &&
    !workspaceResume &&
    !composerCapabilities.settingsReadable &&
    !composerCapabilities.resourcesReadable &&
    !localGoal &&
    !uploads.length &&
    !resources.length &&
    !startupGoal;
  const composerRendered = !renderWriteLock && !isReadOnlyReplacement;
  const reportInlineRecovery = useContext(InlineQueueRecoveryContext);
  const composerOwnsQueueRecovery =
    stopPausesQueue &&
    composerRendered &&
    (queueResumable ||
      Boolean(activeQueueSnapshot?.retryRead && activeQueueSnapshot.hasPendingItems));
  useLayoutEffect(() => {
    if (!composerOwnsQueueRecovery || !reportInlineRecovery) return;
    reportInlineRecovery(selected);
    return () => reportInlineRecovery(undefined);
  }, [composerOwnsQueueRecovery, reportInlineRecovery, selected]);

  const draftEmpty =
    !draft.trim() &&
    uploads.length === 0 &&
    resources.length === 0 &&
    historyReferences.length === 0;
  const sessionStatus =
    selectedLive?.status ??
    (capabilities?.sessionId === selected ? capabilities.status : undefined);
  const sessionIdle =
    !followUp &&
    sessionStatus === "idle" &&
    !isWriterUnconfirmed(selectedLive, capabilities, selected);
  const showResumePrimary =
    stopPausesQueue && sessionIdle && draftEmpty && !stopping && !writeLockLabel && queueResumable;
  const {
    cooling: resumeCooling,
    arm: armStopGuard,
    disarm: disarmStopGuard,
  } = useStopToResumeGuard({
    sessionId: selected,
    showResume: showResumePrimary,
    draftEmpty,
  });
  const resumeActionDisabled =
    !online ||
    !controlReady ||
    busy ||
    submitted ||
    resumingQueue ||
    !access?.experimentalEnabled ||
    !!session.blocksOutcome?.("queue-resume");
  async function resumeQueue() {
    if (resumeActionDisabled || resumeCooling || resumingQueueRef.current) return;
    resumingQueueRef.current = true;
    setResumingQueue(true);
    const requestGeneration = generation.current;
    try {
      if (await runSessionAction("queue-resume")) {
        if (requestGeneration === generation.current) setQueueReload((value) => value + 1);
      }
    } finally {
      resumingQueueRef.current = false;
      if (requestGeneration === generation.current) setResumingQueue(false);
    }
  }
  const standardPrimaryAction = stopping ? (
    <ComposerPrimaryAction
      kind="stop"
      label={t.stop}
      disabled={!stopAllowed}
      loading={serialTurn?.kind === "cancelling"}
      onStop={() => {
        if (stopPausesQueue && draftEmpty) armStopGuard();
        void control("stop");
      }}
    />
  ) : writeLockLabel ? (
    <ComposerPrimaryStatus label={writeLockLabel} />
  ) : showResumePrimary ? (
    <ComposerPrimaryAction
      kind="resume"
      label={sessionAgentCopy[locale].resumeQueueAction}
      cooling={resumeCooling}
      loading={showResuming}
      disabled={resumeActionDisabled}
      onResume={() => void resumeQueue()}
    />
  ) : (
    <ComposerPrimaryAction
      label={
        runningReady || (!checkingFollowUp && queueHeld && !localCommandReady && !!draft.trim())
          ? runningLabel
          : t.send
      }
      title={runningReady ? runningTitle : undefined}
      loading={waitingForSettings || showSending}
      disabled={
        (!directReady && !runningReady) || !valid || busy || submitted || sendOutcomePending
      }
    />
  );
  const primaryAction = (
    <>
      <SessionOutcomeAction session={session} actions={["settings", "open-model-picker"]} />
      <SessionOutcomeAction session={session} actions={["approve", "answer"]} />
      <SessionOutcomeAction session={session} actions={["stop"]} />
      {standardPrimaryAction}
    </>
  );
  if (isReadOnlyReplacement) {
    return (
      <SessionReadOnly
        session={session}
        reason={connectionReasonShown ? undefined : display.reason}
        local={surface === "desktop"}
      />
    );
  }
  const composer = (
    <div
      ref={composerRoot}
      hidden={!!renderWriteLock}
      className={renderWriteLock ? "hidden" : "space-y-2"}
    >
      <SessionComposerInput
        editorContextKey={selected}
        onSubmit={() => {
          if (canPromptForMessage) setPromptForMessage(true);
          else if (directReady) void send("send");
          else if (runningReady) void send(runningAction);
        }}
        editor={{
          id: "message",
          "aria-label": t.message,
          value: composerValue,
          onChange: (event) => {
            draftEdits.current++;
            if (event.currentTarget.value.trim()) disarmStopGuard();
            setMessage(event.currentTarget.value);
          },
          placeholder: planState.on
            ? copy.planPlaceholder
            : serialTurn || queueHeld
              ? copy.queuePlaceholder
              : resume?.continuationPlaceholder
                ? continuation.placeholder
                : t.message,
          onFocus: () => {
            if (resume?.refreshOccupancy) void session.checkContinuation?.();
          },
          readOnly: sendOutcomePending,
          disabled:
            providerDisabled || (!detachDirect && busy && !settingsOnlyBlocked) || submitted,
          ...slash.inputProps,
        }}
        onEditorKeyDown={(event, composing) => {
          if (slash.onKeyDown(event, composing)) return true;
          if (
            (!followUp && !serialQueue) ||
            composing ||
            event.nativeEvent.isComposing ||
            event.nativeEvent.keyCode === 229 ||
            !matchesAlternateFollowUpShortcut(event)
          )
            return false;
          event.preventDefault();
          if (!event.repeat && canFollowUp(alternateAction)) void send(alternateAction);
          return true;
        }}
        canSubmitFromKeyboard={() =>
          (canPromptForMessage || ((directReady || runningReady) && valid)) &&
          !submitPending.current
        }
        attachments={{
          inputRef: fileInput,
          label: copy.attachment,
          disabled: !uploadPermission || busy || submitted || sendOutcomePending,
          scope: addActionsScope,
          onFiles: (files) => {
            if (files.length) disarmStopGuard();
            void add(files);
          },
        }}
        readClipboardFiles={desktop?.readClipboardFiles}
        beforeEditor={
          uploads.length > 0 ? (
            <ComposerAttachmentStrip
              items={uploads.map((item): ComposerAttachmentCardItem => ({
                key: item.key,
                name: item.name,
                file: item.file,
                previewUrl: item.previewUrl,
                uploading: !item.failed && !item.result,
                percent: item.percent,
                failed: item.failed,
              }))}
              copy={{
                listLabel: composerAttachmentCopy(locale).listLabel,
                preview: copy.previewAttachment,
                uploading: copy.uploading,
                uploadFailed: copy.uploadFailed,
                retry: layout.retry,
                remove: (name) => `${copy.remove}: ${name}`,
              }}
              removeDisabled={busy || submitted || sendOutcomePending}
              retryDisabled={!canChooseAttachments}
              onPreview={(item) => setPreviewKey(item.key)}
              onPreviewError={(item) => unavailablePreview(item.key)}
              onRetry={(item) => {
                const target = uploads.find((entry) => entry.key === item.key);
                if (target) retryAttachment(target);
              }}
              onRemove={(item) => {
                const target = uploads.find((entry) => entry.key === item.key);
                if (target) void remove(target);
              }}
            />
          ) : undefined
        }
        afterEditor={
          <>
            {slash.menu}
            <HistoryReferenceChips
              access={access}
              locale={locale}
              references={historyReferences}
              message={message}
              disabled={busy}
              onRemove={(item) =>
                setHistoryReferences?.(historyReferences.filter((entry) => entry !== item))
              }
            />
            {preview?.previewUrl && (
              <SessionDialog
                title={`${copy.previewAttachment}: ${preview.name}`}
                closeLabel={copy.close}
                onClose={() => setPreviewKey(undefined)}
              >
                <img
                  src={preview.previewUrl}
                  alt={preview.name}
                  className="mx-auto max-h-[65dvh] max-w-full object-contain"
                  onError={() => unavailablePreview(preview.key)}
                />
              </SessionDialog>
            )}
          </>
        }
        toolbar={
          <ComposerToolbarContents spaced={surface === "desktop"}>
            {access?.device?.accessMode === "full" && (
              <Controls
                session={session}
                composerCapabilities={composerCapabilities}
                controlsRef={controls}
                onPlan={setPlanState}
                resources={resources}
                setResources={setResources}
                openPhoneFiles={() => fileInput.current?.click()}
                disabled={providerDisabled || degradedWriteBlocked || busy || submitted || !online}
                action={primaryAction}
                startupGoal={startupGoal}
                onStageGoal={stageGoal}
                onStartupGoalHandled={startupGoalHandled}
                onStartupGoalDiscarded={discardStartupGoal}
              />
            )}
            {access?.device?.accessMode !== "full" && (
              <SessionComposerToolbar
                locale={locale}
                add={{
                  label: copy.addContext,
                  disabled: !canOpenAddMenu,
                  saving: planWriting && !limitedPlanOn,
                  open: canOpenAddMenu && addMenuScope === addActionsScope,
                  onOpenChange: (open) => setAddMenuScope(open ? addActionsScope : undefined),
                  attachment: {
                    disabled: !canChooseAttachments,
                    onPick: () => fileInput.current?.click(),
                  },
                  plan: showLimitedPlan
                    ? {
                        active: limitedPlanOn,
                        disabled: !canChangeLimitedPlan,
                        onToggle: changeLimitedPlan,
                      }
                    : undefined,
                }}
                plan={
                  showLimitedPlan && limitedPlanOn
                    ? {
                        disabled: !canChangeLimitedPlan,
                        saving: planWriting,
                        onRemove: changeLimitedPlan,
                      }
                    : undefined
                }
                usage={
                  <ContextUsage
                    session={session}
                    surface={surface}
                    usageRef={restrictedPlan ? limitedUsage : undefined}
                  />
                }
                action={primaryAction}
              />
            )}
          </ComposerToolbarContents>
        }
      />
      {/* These come and go. Floating above the composer, they never move it. */}
      <div className="pointer-events-none absolute inset-x-0 bottom-full z-10 mb-2 flex flex-col gap-2">
        {terminalInteraction && (
          <p role="status" className={`${floatingNotice} bg-background text-muted-foreground`}>
            {terminalInteraction}
          </p>
        )}
        {resources.some((item) => !item.available) && (
          <p role="status" className={`${floatingNotice} bg-background text-muted-foreground`}>
            {copy.resourceRemoved}
          </p>
        )}
        {resourceNeedsMessage && promptForMessage && (
          <p role="status" className={`${floatingNotice} bg-background text-muted-foreground`}>
            {layout.resourceNeedsMessage}
          </p>
        )}
        {planWriteStatus && !session.blocksOutcome?.("settings") && (
          <div
            role="alert"
            className={`${floatingNotice} flex items-center justify-between gap-2 bg-background text-destructive-text`}
          >
            <span>{planWriteStatus}</span>
            {settingsNotice?.status === "notDispatched" && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!canChangeLimitedPlan}
                onClick={changeLimitedPlan}
              >
                {layout.retry}
              </Button>
            )}
          </div>
        )}
        {error && (
          <p role="alert" className={`${floatingNotice} bg-background text-destructive-text`}>
            {error}
          </p>
        )}
        {commandNotice?.draft === draft && (
          <p role="status" className={`${floatingNotice} bg-background text-muted-foreground`}>
            {reason(commandNotice.reason)}
          </p>
        )}
        {/* A reason with nothing to do is not shown: the disabled controls say enough (U16). */}
      </div>
    </div>
  );
  // Hide the same mounted editor so attachments and the caret survive the write lock.
  return (
    <div className="relative w-full max-w-3xl shrink-0 self-center space-y-2">
      {!renderWriteLock && provider && !("controls" in provider) && (
        <TurnNotice live={live} locale={locale} surface={surface} />
      )}
      {!renderWriteLock && !degradation && turnNotice && RegisteredTurnNotice && (
        <RegisteredTurnNotice
          key={selected}
          reason={turnNotice.reason}
          reasonCopy={(locale, code, surface) =>
            sessionReason(locale, code, surface, platformCopy.unavailableReason)
          }
          locale={locale}
          sessionId={surface === "desktop" ? selected : undefined}
        />
      )}
      {!degradedReadOnly && queuePanel?.surface === "managed" && (
        <SessionSendQueue
          session={session}
          key={JSON.stringify([selected, access?.bootId, access?.device?.id])}
          agent={queuePanel.agent}
          composerLocked={
            !!renderWriteLock || degradedWriteBlocked || degradation?.state.kind === "outcome"
          }
          onQueueHeld={setHeldQueueSession}
          reloadSignal={queueReload}
          onSnapshotChange={setQueueSnapshot}
        />
      )}
      {renderWriteLock?.(
        {
          text: composerValue,
          items: [
            ...uploads.map(({ name }) => name),
            ...resources.map(({ name }) => name),
            ...historyReferences.map(({ content }) => content),
          ],
        },
        session.forkContinuation &&
          (() =>
            session.forkContinuation!(undefined, (id, workspace) =>
              moveToFork(draftKey(id, workspace)),
            )),
      )}
      {degradation && degradation.state.kind !== "outcome" && (
        <div className={degradedReadOnly ? undefined : "absolute inset-x-0 bottom-full z-10 mb-2"}>
          <SessionDegradationSlot
            degradation={
              !degradation.rejectedDrafts?.length && uploads.some(({ file }) => !file)
                ? { ...degradation, openNewSession: undefined }
                : degradation
            }
            draft={{
              text: composerValue,
              files: uploads.flatMap(({ file }) => (file ? [file] : [])),
              references: historyReferences,
            }}
          />
        </div>
      )}
      {!degradedReadOnly && composer}
    </div>
  );
}

function ComposerToolbarContents({ spaced, children }: { spaced: boolean; children: ReactNode }) {
  return spaced ? <div className="space-y-2">{children}</div> : children;
}

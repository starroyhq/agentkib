import {
  useQueueResumeFeedback,
  type QueueResumeHold,
  type QueueResumeObservation,
} from "./queue-resume-feedback";
import type { ControlEvidenceCheck } from "./session-send-admission";
import {
  publishSessionInvalidation,
  subscribeSessionInvalidation,
} from "@agentkib/conversation-state";
import { nextQueueObservationOrder } from "./queue-read-order";
import type { SessionQueue } from "@agentkib/web-client";
import { sessionMessageLimit } from "@agentkib/web-client";
import {
  isLiveSessionAgent,
  managedAgentOf,
  sessionProviderCapabilities,
  sessionProviderDeclaration,
  type ConversationSessionSummary,
  type ConversationHistoryFailure,
  type ResolvedHistoryReference,
  type SessionAction,
  type SessionProviderCapabilities,
} from "@agentkib/web-client";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ComponentType,
  type ReactNode,
} from "react";
import type { SessionArtifactBrowserProps } from "../../artifact-browser";
import { ArtifactWorkspace } from "../../artifact-panel";
import { artifactCopy } from "../../artifact-copy";
import { loadInlineFileImage } from "../../inline-file-image";
import { useSessionActivitySelection } from "../../session-activities";
import { SessionActivitySidebar } from "../../session-activity-sidebar";
import { extractProjectAgentFailure } from "../../project-agent-reasons";
import { sessionComposerSurface } from "../../session-composer-access";
import { SessionDetail, type SessionDetailProps } from "../../session-detail";
import { SessionPlanProgressPanel } from "../../session-plan-progress";
import { CompactionLiveBanner } from "../../compaction-live-banner";
import {
  createCompactionAttributionEpisode,
  findAttributedCompactionBoundary,
  resolveCompactionLiveBannerState,
  type CompactionAttributionEpisode,
} from "../../compaction-visibility";
import { useSessionContextUsage } from "../../session-context-usage";
import { refreshRefusedSend, type SessionRefresh } from "../../session-read-retry";
import {
  BasicSessionComposer,
  SessionDetailComposerNotices,
  SessionDetailReadOnlyFooter,
  noticeHandledExternally,
} from "../../session-detail-composer";
import { useDelayedBusy } from "../../delayed-busy";
import {
  DelegationPausedSlot,
  isDelegationPaused,
  SessionDetailHeader,
} from "../../session-detail-header";
import { SessionStatusSlot } from "../../session-status-slot";
import { presentHistoryFailure, presentReasonCode } from "../../reason-code-presentation";
import { useSessionDetailReadState } from "../../session-detail-read-state";
import { SessionInteractionDock } from "../../session-interaction-dock";
import { useTranscriptPanelLinks } from "./use-transcript-panel-links";
import { sessionApprovalRuntime } from "../../agents/session-approvals";
import {
  sessionDegradationEntry,
  type SessionWritePresentation,
} from "../../agents/session-degradation";
import {
  SessionDegradationSlot,
  type ComposerDegradation,
} from "../../agents/session-degradation-slot";
import {
  readConfirmedSessionInput,
  useConfirmedSessionInputs,
  type ContinueInNewSession,
} from "../../session-continuation-drafts";
import {
  queueItemOutstanding,
  registeredSessionQueue,
  sessionQueueNeedsResume,
} from "../../agents/session-queue";
import {
  claudeComposerWriteLock,
  writerCleanupRestartRequired,
} from "../../agents/claude-code/session-reconcile";
import { ComposerPrimaryStatus } from "../../session-composer-input";
import { useSessionPlatform } from "../../session-platform";
import { resolveSessionProvider } from "../../session-provider";
import { canResumeManualPause } from "./queue-pause-recovery";
import { supportsDelegationResume } from "./delegation-resume";
import { useReaderDelegationResume } from "./delegation-resume-reader";
import { projectAgentCopy, projectAgentPauseDetail } from "../../project-agent-copy";
import { projectAgentReasonPhrase } from "../../project-agent-reasons";
import type { SessionTranscriptProps } from "../../session-transcript";
import { WorkerDisplayNameProvider, type WorkerDisplaySession } from "../../worker-display-name";
import type { MessageReceiptPhase } from "../../message-actions";
import { HistoryReferenceChips } from "../history/history-search-controls";
import { validHistoryMessage } from "../history/history-reference-model";
import { webLayoutCopy } from "./web-layout-copy";
import { SessionOutcomeAction, type SessionOutcomeControls } from "./session-outcome-action";
import { isSessionInputControl } from "./pending-controls";
import type { SessionWriteRefusal } from "./session-control-notice";
import type { ProjectAgentPanelClient } from "./project-agent-panel";
import { matchesQueueRead, queueWriteGrant } from "./queue-write-grant";
import {
  CompactionComposerSubmitContext,
  InlineQueueRecoveryContext,
  InlineQueueSnapshotContext,
  type CompactionComposerSubmitReport,
} from "./inline-queue-context";
import { QueueReadBoundary, useQueueReadAccess, useQueueReadBoundary } from "./queue-read-access";
import { sessionAgentCopy } from "./session-agent-copy";
import {
  isNonRetryableQueueReadError,
  sessionStopPausesQueue,
  type InlineQueueSnapshot,
} from "./inline-queue-state";
import type { SessionComposerProps } from "./session-composer";
import {
  isSessionCodexFollowUnavailable,
  latestSessionSchedule,
  showsPausedSessionQueue,
  SessionUnavailableSlot,
} from "./session-unavailable-slot";
import {
  toUnknownPreservationProjection,
  type UnknownPreservationProjection,
} from "../../agents/antigravity/unknown-preservation-adapter";
import type { SessionDegradationDraft } from "../../agents/session-degradation";

type PreservedPendingMessage = {
  requestId?: string;
  attachmentFiles?: readonly File[];
};

function continuationForPreservedDraft(
  projection: UnknownPreservationProjection | undefined,
  pending: PreservedPendingMessage | undefined,
  historyReferences: readonly ResolvedHistoryReference[],
): { available: boolean; draft?: SessionDegradationDraft } | undefined {
  const draft = projection?.draft;
  if (!draft) return undefined;
  const attachments = draft.items.filter((item) => item.kind === "attachment");
  const references = draft.items.filter((item) => item.kind === "reference");
  const files = Array.from(pending?.attachmentFiles ?? []);
  if (attachments.length) {
    if (!projection.requestId || pending?.requestId !== projection.requestId) {
      return { available: false };
    }
    if (
      files.length !== attachments.length ||
      attachments.some(
        (item) =>
          item.hash ||
          item.version ||
          !files.some(
            (file) =>
              file.name === item.label &&
              (!item.mime || file.type === item.mime) &&
              (item.size === undefined || file.size === item.size),
          ),
      )
    ) {
      return { available: false };
    }
  }
  if (references.length) {
    if (
      historyReferences.length !== references.length ||
      references.some(
        (item) =>
          item.version ||
          !historyReferences.some(
            (reference) =>
              reference.reference.recordId === item.id &&
              reference.content === item.label &&
              (!item.hash || reference.reference.contentHash === item.hash),
          ),
      )
    ) {
      return { available: false };
    }
  }
  return {
    available: true,
    draft: { text: draft.text, files, references: references.length ? historyReferences : [] },
  };
}

const codexTurnStartRejected = {
  "en-US": "Codex could not start the turn.",
  "zh-CN": "Codex 无法开始本轮。",
  "zh-Hant": "Codex 無法開始這一輪。",
  "ja-JP": "Codex がターンを開始できませんでした。",
};

const queuedSendLabel = {
  "en-US": "Queued",
  "zh-CN": "已排队",
  "zh-Hant": "已加入佇列",
  "ja-JP": "キューに追加済み",
};

type ReadState = Parameters<typeof useSessionDetailReadState>[0];
type InteractionState = ComponentProps<typeof SessionInteractionDock>["session"];
type History = SessionDetailProps["history"];
type ReaderSession = ReadState["session"] &
  InteractionState &
  SessionOutcomeControls &
  SessionArtifactBrowserProps["session"] & {
    t: SessionDetailProps["labels"] &
      Omit<ComponentProps<typeof BasicSessionComposer>["labels"], "addContext"> &
      Readonly<Record<string, string>>;
    historyReferences?: readonly ResolvedHistoryReference[];
    setHistoryReferences: (references: ResolvedHistoryReference[]) => void;
    sessions?: ConversationSessionSummary[];
    workspaces?: readonly { id: string; name: string }[];
    choose?: (sessionId: string) => Promise<void> | void;
    displaySessionTitle?: (title: string | null | undefined, untitled: string) => string;
    sourceTitle: (id: string) => string | undefined;
    earlier?: History["loadEarlier"];
    historyDetailTurnId?: string;
    loadingEarlier?: boolean;
    historyPaginationReady?: boolean;
    canSend: boolean;
    stopVisible?: boolean;
    captureControlEvidence?: () => ControlEvidenceCheck;
    message: string;
    setMessage: (value: string) => void;
    control: (action: "send" | "stop") => unknown;
    runSessionAction?: (action: SessionAction) => Promise<unknown>;
    canRetryNotDispatchedAction?: boolean;
    retryNotDispatchedAction?: () => Promise<unknown>;
    blocksOutcome?: (action: SessionAction) => boolean;
    refresh: SessionRefresh;
    forkContinuation?: SessionComposerProps["session"]["forkContinuation"];
    liveContentVersion?: number;
    historySearchOpen: boolean;
    historyFailure?: ConversationHistoryFailure;
    pendingSend?: NonNullable<History["pending"]> & { sessionId: string };
    pendingMessagePreviews?: History["pendingMessagePreviews"];
    sendPreviewCorrelation?: History["sendPreviewCorrelation"];
    actionUnavailableReason?: string | null;
    queueResumeObservation?: QueueResumeObservation;
    queueResumeHold?: QueueResumeHold;
    clearQueueResumeNotice?: (observation: QueueResumeObservation) => void;
    writeRefusal?: SessionWriteRefusal;
    retainedWriteState?: SessionWritePresentation;
    writeEvidenceVerified?: boolean;
    readingPosition?: SessionDetailProps["readingPosition"];
  };

export type ReaderContextUsageProps = {
  source?: SessionProviderCapabilities["contextUsage"];
  capacity?: number;
};

type SessionReaderProps = {
  session: ReaderSession;
  projectAgentClient?: Pick<ProjectAgentPanelClient, "projectAgent" | "manageProjectAgent">;
  agent: string;
  addContextLabel: string;
  explainReason: (reason: string) => string;
  panels?: {
    filesOpen: boolean;
    setFilesOpen: (open: boolean) => void;
    actionsOpen: boolean;
    setActionsOpen: (open: boolean) => void;
    terminalOpen?: boolean;
  } | null;
  banner?: { title: string; body: string } | null;
  composerBanner: boolean;
  connectionNoticeInToolbar?: boolean;
  displayLive?: History["turnLive"];
  localAuthority?: ReadState["localAuthority"];
  imageLoader?: History["imageLoader"];
  mediaLoader?: History["mediaLoader"];
  queue: { list?: ReactNode; action?: ReactNode };
  agentMark?: SessionTranscriptProps["agentMark"];
  onOpenSession?: SessionTranscriptProps["onOpenSession"];
  onContinueInNewSession?: ContinueInNewSession;
  displaySessions?: readonly WorkerDisplaySession[];
  Transcript?: ComponentType<SessionTranscriptProps>;
  Operations: ComponentType<{ open: boolean; onOpenChange: (open: boolean) => void }>;
  Composer: ComponentType<
    Pick<
      SessionComposerProps,
      | "connectionStatusInBanner"
      | "connectionNoticeInToolbar"
      | "writeLockLabel"
      | "retryRef"
      | "renderWriteLock"
      | "degradation"
      | "unknownPreservation"
      | "onUnknownNewIntent"
      | "onUnknownRecheck"
    >
  >;
  ContextUsage: ComponentType<ReaderContextUsageProps>;
};

export function SessionReader(props: SessionReaderProps) {
  const boundary = useQueueReadBoundary(props.session);
  return (
    <QueueReadBoundary value={boundary}>
      <SessionReaderContent {...props} />
    </QueueReadBoundary>
  );
}

function SessionReaderContent({
  session,
  projectAgentClient,
  agent,
  addContextLabel,
  explainReason,
  panels,
  banner,
  composerBanner,
  connectionNoticeInToolbar,
  displayLive,
  localAuthority,
  imageLoader,
  mediaLoader,
  queue,
  agentMark,
  onOpenSession,
  onContinueInNewSession,
  displaySessions,
  Transcript,
  Operations,
  Composer,
  ContextUsage,
}: SessionReaderProps) {
  const platform = useSessionPlatform();
  const { kind, preview, desktop, notifications } = platform;
  const {
    historyReferences = [],
    t,
    access,
    selected,
    current,
    online,
    scroll,
    page,
    busy,
    earlier,
    historyDetailTurnId,
    loadingEarlier,
    locale,
    live,
    notice,
    noticeReason,
    canSend,
    canStop,
    stopVisible,
    message,
    setMessage,
    control,
    liveContentVersion,
    client,
  } = session;
  const filesOpen = panels?.filesOpen ?? false;
  const setFilesOpen = panels?.setFilesOpen;
  const { selected: selectedActivity, select: selectActivity } =
    useSessionActivitySelection() ?? {};
  const fileScope = JSON.stringify([
    session.origin,
    access?.bootId,
    access?.device?.id,
    access?.historySearchScope,
    current?.workspace_id,
    selected,
  ]);
  const canOpenFile =
    !!setFilesOpen &&
    !!access?.device?.files &&
    online &&
    current?.id === selected &&
    !!current.workspace_id;
  const setTranscriptPanelOpen = useCallback(
    (open: boolean) => {
      if (open) selectActivity?.(undefined);
      setFilesOpen?.(open);
    },
    [selectActivity, setFilesOpen],
  );
  const { openFile, openWeb, fileReference, linkRequest, canPreviewWeb } = useTranscriptPanelLinks({
    platform,
    access,
    locale,
    scope: fileScope,
    online,
    canOpenFile,
    filesOpen,
    setFilesOpen: setFilesOpen ? setTranscriptPanelOpen : undefined,
  });
  const inlineArtifactScope = imageLoader?.inlineArtifactScope;
  const fileLinks = useMemo(() => {
    if (!canOpenFile) return;
    const workspaceId = current.workspace_id;
    const localAction = !session.origin && desktop?.artifactAction;
    const canLoadInline =
      preview.bundledArtifactHost && (!session.origin || session.origin === window.location.origin);
    return {
      open: openFile,
      reveal: localAction
        ? (reference: string) => {
            void localAction({ action: "reveal", sessionId: selected, reference }).catch(() =>
              notifications.error(artifactCopy(locale, kind).unavailable),
            );
          }
        : undefined,
      inlineImage:
        canLoadInline && inlineArtifactScope
          ? {
              scope: inlineArtifactScope.key,
              load: (path: string, signal: AbortSignal) =>
                loadInlineFileImage(
                  client,
                  workspaceId,
                  selected,
                  path,
                  signal,
                  inlineArtifactScope,
                ),
            }
          : undefined,
    };
  }, [
    canOpenFile,
    current?.workspace_id,
    session.origin,
    desktop?.artifactAction,
    preview.bundledArtifactHost,
    openFile,
    selected,
    locale,
    kind,
    notifications,
    inlineArtifactScope,
    client,
  ]);
  const selectedLive = live?.sessionId === selected ? live : undefined;
  const selectedSettings =
    selectedLive?.settings?.sessionId === selected ? selectedLive.settings : undefined;
  const contextUsageSource =
    selectedSettings?.provider?.contextUsage ??
    sessionProviderCapabilities(current?.agent)?.contextUsage;
  const contextLimit =
    contextUsageSource === "last-request" &&
    selectedSettings?.applicationStatus !== "pending" &&
    selectedSettings?.applicationStatus !== "unknown"
      ? selectedSettings?.current.maxContextTokens
      : undefined;
  const showReadOnlyUsage =
    contextUsageSource === "last-request"
      ? (selectedLive?.usage ?? selectedSettings?.usage)?.historical === true ||
        (contextLimit !== undefined && Number.isSafeInteger(contextLimit) && contextLimit > 0)
      : contextUsageSource === "live" || current?.agent === "antigravity";

  const inlineBanner =
    !connectionNoticeInToolbar && !composerBanner ? (banner ?? undefined) : undefined;
  const readObservation = useSessionDetailReadState({
    session,
    localAuthority,
    blocked:
      !!session.modal ||
      session.historySearchOpen ||
      !!panels?.filesOpen ||
      !!panels?.actionsOpen ||
      !!panels?.terminalOpen,
  });
  const forkSource = current?.forked_from_session_id
    ? session.sessions?.find((item) => item.id === current.forked_from_session_id)
    : undefined;
  const pendingMessage =
    session.pendingSend?.sessionId === selected ? session.pendingSend : undefined;
  const turnStartError =
    !pendingMessage &&
    (!notice ||
      (notice === "accepted" && session.noticeSource !== "queue-add") ||
      (notice === "notDispatched" && session.noticeSource === "send" && !noticeReason))
      ? selectedLive?.turnStartError
      : null;
  const queueAgent = managedAgentOf(current?.agent);
  const queueSchedule = latestSessionSchedule(selected, selectedLive, session.capabilities);
  const acceptedQueueAppend = notice === "accepted" && session.noticeSource === "queue-add";
  const probeQueue = registeredSessionQueue(queueAgent ?? undefined);
  const probeAcceptedQueue = acceptedQueueAppend && probeQueue?.serial;
  const {
    scope: queueScope,
    generation: queueGeneration,
    blocked: queueBlocked,
  } = useQueueReadAccess(
    session,
    access?.status === "approved" && access.device?.advancedControl === true,
    probeQueue?.readBindingRefusals,
  );
  const [queueEpoch, setQueueEpoch] = useState(0);
  const [inlineQueueSnapshot, setInlineQueueSnapshot] = useState<InlineQueueSnapshot>();
  const p31 = sessionStopPausesQueue(session.capabilities, selected);
  const composerSurface = access ? sessionComposerSurface(current, access) : "history";
  const inlineReadsQueue = p31 && composerSurface === "managed";
  const queueProbeKey =
    online &&
    !queueBlocked &&
    access?.status === "approved" &&
    access?.device?.advancedControl &&
    queueAgent &&
    (probeAcceptedQueue ||
      (!inlineReadsQueue &&
        (session.queueResumeHold ||
          session.noticeSource === "queue-resume" ||
          showsPausedSessionQueue(queueSchedule, selectedLive))))
      ? JSON.stringify([queueSchedule?.revision, probeAcceptedQueue, queueEpoch])
      : undefined;
  const queueProbe = useMemo(
    () =>
      queueProbeKey
        ? { scope: queueScope, key: queueProbeKey, generation: queueGeneration }
        : undefined,
    [queueScope, queueProbeKey, queueGeneration],
  );
  const [queueEvidence, setQueueEvidence] = useState<{
    probe: NonNullable<typeof queueProbe>;
    queue?: SessionQueue;
    grant?: ReturnType<typeof queueWriteGrant>;
    present?: boolean;
    paused?: boolean;
    error?: boolean;
  }>();
  const [inlineQueueRecovery, setInlineQueueRecovery] = useState<string>();
  const [compactionSubmitReport, setCompactionSubmitReport] =
    useState<CompactionComposerSubmitReport>();
  const reportCompactionSubmit = useCallback((next: CompactionComposerSubmitReport | undefined) => {
    setCompactionSubmitReport((prev) => {
      if (prev === next) return prev;
      if (!prev || !next) return next;
      if (
        prev.sessionId === next.sessionId &&
        prev.state.mode === next.state.mode &&
        (prev.state.mode !== "queue-alternate" ||
          (next.state.mode === "queue-alternate" && prev.state.shortcut === next.state.shortcut))
      ) {
        return prev;
      }
      return next;
    });
  }, []);
  const activeQueueProbe = useRef<AbortController>(undefined);
  const probingQueue = !!queueProbe;
  useLayoutEffect(() => {
    if (!client || !probingQueue) return;
    return subscribeSessionInvalidation(client, (id, domains) => {
      if (
        queueScope.readCurrent(queueGeneration) &&
        (!id || id === selected) &&
        (domains.includes("queue") || domains.includes("receipts"))
      ) {
        activeQueueProbe.current?.abort();
        setQueueEpoch((epoch) => epoch + 1);
      }
    });
  }, [client, selected, probingQueue, queueScope, queueGeneration]);
  const currentQueueEvidence =
    queueProbe && queueEvidence?.probe === queueProbe ? queueEvidence : undefined;
  const queueResumeFeedback = useQueueResumeFeedback({
    session,
    live: selectedLive,
    schedule: queueSchedule,
    grant: inlineQueueSnapshot?.writeGrant ?? currentQueueEvidence?.grant,
  });
  useLayoutEffect(() => {
    if (!queueProbe || !queueAgent || !queueScope.readCurrent(queueGeneration)) return;
    const abort = (activeQueueProbe.current = new AbortController());
    const started = nextQueueObservationOrder();
    void client.sessionQueue?.(selected, queueAgent, abort.signal).then(
      (queue) => {
        if (abort.signal.aborted || !queueScope.readCurrent(queueGeneration, started)) return;
        if (!matchesQueueRead(queue, selected)) {
          queueScope.invalidateQueue();
          setQueueEvidence({ probe: queueProbe, error: true });
          return;
        }
        setQueueEvidence({
          probe: queueProbe,
          queue,
          grant: queueWriteGrant(
            queueScope,
            selected,
            queueGeneration,
            started,
            abort.signal,
            queue,
          ),
          present: queue.data.some(queueItemOutstanding),
          paused: sessionQueueNeedsResume(queue),
        });
      },
      (reason) => {
        if (abort.signal.aborted || !queueScope.readCurrent(queueGeneration)) return;
        if (queueScope.rejectQueueRead(reason, started, probeQueue?.readBindingRefusals)) return;
        if (p31 || isNonRetryableQueueReadError(reason))
          setQueueEvidence({ probe: queueProbe, error: true });
      },
    );
    return () => abort.abort();
  }, [
    client,
    queueAgent,
    selected,
    queueProbe,
    p31,
    queueScope,
    queueGeneration,
    probeQueue?.readBindingRefusals,
  ]);
  const queuedNotice = acceptedQueueAppend
    ? (currentQueueEvidence?.paused ?? showsPausedSessionQueue(queueSchedule, selectedLive))
      ? `${queuedSendLabel[locale]} · ${sessionAgentCopy[locale].sessionQueuePaused}`
      : queuedSendLabel[locale]
    : undefined;
  const retrySendRef = useRef<(() => Promise<unknown> | void) | null>(null);
  // Kept per session: another session never shows this one's failure or busy resume.
  const [delegationStates, setDelegationStates] = useState<
    Readonly<Record<string, { busy: boolean; failure?: string }>>
  >({});
  // A lost connection to the computer, after this page had it: Slot A says so until it returns.
  const wasOnline = useRef(false);
  if (online) wasOnline.current = true;
  const connectionLost = useDelayedBusy(!online && wasOnline.current, 2000);
  const rejectedDrafts = useConfirmedSessionInputs(client, current, access);
  const observedContextUsage = useSessionContextUsage(
    {
      selected: selected ?? "",
      current,
      client,
      access,
      live,
      online,
    },
    { source: contextUsageSource },
  );
  const compactionScopeKey = JSON.stringify([
    selected ?? "",
    current?.workspace_id,
    access?.bootId,
    access?.device?.id,
  ]);
  const isCompacting = selectedLive?.activity === "compacting";
  const awaitingCompactionUsage =
    !isCompacting &&
    (observedContextUsage.afterCompaction ||
      (observedContextUsage.usage?.reason === "compaction-completed" &&
        observedContextUsage.state !== "ready"));
  const compactionAttributionRef = useRef<
    | {
        scopeKey: string;
        wasCompacting: boolean;
        episode?: CompactionAttributionEpisode;
      }
    | undefined
  >(undefined);
  if (compactionAttributionRef.current?.scopeKey !== compactionScopeKey) {
    compactionAttributionRef.current = {
      scopeKey: compactionScopeKey,
      wasCompacting: false,
      episode: undefined,
    };
  }
  const compactionTracker = compactionAttributionRef.current;
  if (isCompacting && !compactionTracker.wasCompacting) {
    compactionTracker.episode = createCompactionAttributionEpisode(
      compactionScopeKey,
      page?.events,
    );
  } else if (!isCompacting && !awaitingCompactionUsage) {
    compactionTracker.episode = undefined;
  }
  compactionTracker.wasCompacting = isCompacting;
  const attributedBoundaryId = findAttributedCompactionBoundary(
    page?.events,
    compactionTracker.episode,
  );
  if (compactionTracker.episode && attributedBoundaryId) {
    compactionTracker.episode.attributedBoundaryId = attributedBoundaryId;
  }
  const pauseFollowForJumpRef = useRef<(() => void) | null>(null);
  const jumpToCompactionBoundary = useCallback(
    (eventId: string) => {
      const viewport = scroll.current;
      if (!viewport) return;
      const escaped =
        typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(eventId)
          : eventId.replace(/["\\]/g, "\\$&");
      const target = viewport.querySelector<HTMLElement>(`[data-compaction-anchor="${escaped}"]`);
      if (!target) return;
      pauseFollowForJumpRef.current?.();
      const reducedMotion =
        typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
      const top = Math.max(
        0,
        viewport.scrollTop +
          target.getBoundingClientRect().top -
          viewport.getBoundingClientRect().top -
          24,
      );
      if (typeof viewport.scrollTo === "function") {
        viewport.scrollTo({
          top,
          behavior: reducedMotion ? "auto" : "smooth",
        });
      } else {
        viewport.scrollTop = top;
      }
    },
    [scroll],
  );
  const orchestration = current?.id === selected ? current.orchestration : undefined;
  const leadPause =
    orchestration?.role === "lead" && orchestration.paused ? orchestration : undefined;
  const hideDelegationResume = !canResumeManualPause(leadPause);
  // The host also checks all delegation workspaces and the Lead's approval scope.
  const device = access?.device;
  const mayResumeDelegation =
    !hideDelegationResume &&
    online &&
    access?.status === "approved" &&
    (kind === "desktop" ||
      (device?.accessMode === "full" &&
        device.send === true &&
        device.manage === true &&
        device.advancedControl === true));
  const delegationState = delegationStates[selected] ?? { busy: false };
  const delegationResume = useReaderDelegationResume({
    client: projectAgentClient ?? client,
    sessionId: selected,
    locale,
    scope: JSON.stringify([fileScope, selectedLive?.runtimeBootId]),
    allowed: mayResumeDelegation,
    hostSupportsResume: supportsDelegationResume(kind, access?.projectAgentResumeGuardVersion),
    memberCount: leadPause?.workers,
    paired: kind === "web",
    mayApprove: device?.approve === true,
    workspaces: session.workspaces,
  });
  if (!access || !selected) return null;
  const resumeDelegation = () => {
    const target = selected;
    if (!delegationResume.canSubmit || delegationStates[target]?.busy) return;
    const update = (next: { busy: boolean; failure?: string }) =>
      setDelegationStates((states) => ({ ...states, [target]: next }));
    update({ busy: true });
    void delegationResume.resume().then(
      (result) => {
        update({
          busy: false,
          ...(result.outcome === "changed" && {
            failure: projectAgentCopy(locale).resumeStateChanged,
          }),
        });
        if (result.outcome === "superseded") return;
        return session.refresh(true, true);
      },
      (error: unknown) => {
        const failure = extractProjectAgentFailure(error, locale);
        update({
          busy: false,
          failure:
            failure.code === "stale_state"
              ? projectAgentCopy(locale).resumeStateChanged
              : failure.phrase,
        });
        if (failure.code === "stale_state" || failure.outcomeUnknown)
          return session.refresh(true, true);
      },
    );
  };
  const sessionProvider = resolveSessionProvider(
    current?.id === selected ? current : undefined,
    session.capabilities,
  );
  const delegationPaused =
    sessionProvider?.projectAgent?.lead === true && isDelegationPaused(current);
  const sendOutcomes = session.selectedOutcomes?.filter(
    (outcome) => outcome.sessionId === selected && isSessionInputControl(outcome.kind),
  );
  const liveProjection = selectedLive as Record<string, unknown> | undefined;
  const selectedCapabilities =
    session.capabilities?.sessionId === selected ? session.capabilities : undefined;
  const unknownSupportTier = (selectedCapabilities as { supportTier?: unknown } | undefined)
    ?.supportTier;
  const antigravityUnknownSurface =
    sessionProviderDeclaration(current?.agent)?.connection?.kind === "acp";
  const currentSendRequestIds = new Set(
    sendOutcomes
      ?.filter((outcome) => outcome.kind === "send")
      .map((outcome) => outcome.requestId)
      .filter((requestId): requestId is string => typeof requestId === "string"),
  );
  const durableUnknownCandidates =
    antigravityUnknownSurface &&
    (unknownSupportTier === undefined || unknownSupportTier === "shallow")
      ? (page?.events ?? [])
          .flatMap((event) => (event.worker_dispatch ? [event.worker_dispatch] : []))
          .filter(
            (dispatch) =>
              dispatch?.direction === "sent" &&
              dispatch.operation === "send" &&
              dispatch.status === "unknown" &&
              typeof dispatch.preservationState === "string",
          )
      : [];
  const durableUnknown =
    durableUnknownCandidates.find(
      (dispatch) =>
        dispatch.direction === "sent" &&
        typeof dispatch.requestId === "string" &&
        currentSendRequestIds.has(dispatch.requestId),
    ) ??
    (currentSendRequestIds.size === 0 && durableUnknownCandidates.length === 1
      ? durableUnknownCandidates[0]
      : undefined);
  const unknownPreservation = toUnknownPreservationProjection(
    durableUnknown ??
      (antigravityUnknownSurface &&
      (unknownSupportTier === undefined || unknownSupportTier === "shallow") &&
      liveProjection?.preservationState
        ? {
            ...liveProjection,
          }
        : undefined),
  );
  const continuation = continuationForPreservedDraft(
    unknownPreservation,
    unknownPreservation?.requestId
      ? pendingMessage?.requestId === unknownPreservation.requestId
        ? pendingMessage
        : session.pendingMessagePreviews?.find(
            (preview) => preview.requestId === unknownPreservation.requestId,
          )
      : undefined,
    historyReferences,
  );
  const unknownPreservationForRender = unknownPreservation
    ? { ...unknownPreservation, continuationAvailable: continuation?.available ?? true }
    : undefined;
  const onUnknownNewIntent =
    unknownPreservationForRender?.draft && continuation?.available && onContinueInNewSession
      ? () => onContinueInNewSession(continuation.draft!, unknownPreservationForRender.requestId)
      : undefined;
  const onUnknownRecheck = unknownPreservation?.recheckAvailable
    ? () => void session.refresh(true, true)
    : undefined;
  const degradation = sessionDegradationEntry(current?.agent);
  const capabilitiesLoading = (session as { capabilitiesLoading?: boolean }).capabilitiesLoading;
  const selectedSupportTier = (selectedCapabilities as { supportTier?: string } | undefined)
    ?.supportTier;
  const shallowUiBlocked =
    !!degradation &&
    (selectedSupportTier === "shallow" ||
      (selectedCapabilities === undefined && capabilitiesLoading !== undefined));
  const degradationInput = {
    ...session,
    retainedLive: displayLive,
    waitingForSendOutcome:
      !!sendOutcomes?.length ||
      (session.pendingSend?.sessionId === selected && session.pendingSend.sending === true),
    hasSendOutcome: sendOutcomes?.some((outcome) => session.canContinueOutcome?.(outcome) === true),
  };
  const degraded = degradation?.resolve(degradationInput);
  const rejectedRequestId = session.writeRefusal?.requestId;
  const rejectedDraftFallback =
    degraded?.kind === "refused" && rejectedRequestId && current
      ? readConfirmedSessionInput(client, current, access, rejectedRequestId)
      : undefined;
  const refusalDraftsVisible = degraded?.kind === "refused" || !!session.writeRefusal;
  const visibleRejectedDrafts = !refusalDraftsVisible
    ? []
    : rejectedDrafts.length || !rejectedRequestId || !rejectedDraftFallback
      ? rejectedDrafts
      : [{ requestId: rejectedRequestId, draft: rejectedDraftFallback }];
  const sendOutcome = degradation?.sendOutcome(degradationInput);
  const degradationCopy = degradation?.copy[locale];
  const canContinue =
    online && !sendOutcome && (degraded?.kind !== "replacement" || !degraded.awaitingEvidence);
  const openNewSession = canContinue && !session.writeRefusal ? onContinueInNewSession : undefined;
  const openRejectedDraft = canContinue ? onContinueInNewSession : undefined;
  const degradedComposer: ComposerDegradation | undefined =
    degraded && degradationCopy && (degraded.kind !== "usage" || composerSurface === "managed")
      ? {
          state: degraded,
          copy: degradationCopy,
          rejectedDrafts: visibleRejectedDrafts,
          openNewSession,
          openRejectedDraft,
        }
      : undefined;
  const shallowReplacement =
    degradedComposer?.state.kind === "replacement" &&
    current?.id === selected &&
    (selectedSupportTier === "shallow" ||
      (selectedCapabilities === undefined && capabilitiesLoading !== undefined));
  const cachedHistory =
    current?.id === selected && !!degradation && page?.warnings.includes("history.warning.partial");
  const protectedHistoryMissing =
    degraded?.kind === "replacement" &&
    degraded.label === "stopped" &&
    !page?.events.length &&
    cachedHistory;
  const coldHistory = protectedHistoryMissing || (cachedHistory && !page?.events.length);
  const writerRestart = writerCleanupRestartRequired(
    selected,
    access,
    selectedLive,
    session.capabilities,
  );
  const readOnlyDuringRestart =
    writerRestart && !access.device?.send ? (
      <SessionDetailReadOnlyFooter message={t.readOnly} />
    ) : undefined;
  const writeLockLabel = claudeComposerWriteLock(
    selected,
    access,
    locale,
    selectedLive,
    session.capabilities,
    !!session.forkContinuation,
  );
  const compactionBanner = resolveCompactionLiveBannerState({
    online,
    suppressed:
      writerRestart ||
      degraded?.kind === "replacement" ||
      degraded?.kind === "refused" ||
      Boolean(writeLockLabel),
    compacting: isCompacting,
    afterCompaction: observedContextUsage.afterCompaction,
    usageReason: observedContextUsage.usage?.reason,
    usageState: observedContextUsage.state,
    composerEditable: composerSurface === "managed" || composerSurface === "basic",
    queueSubmit:
      composerSurface === "managed" && compactionSubmitReport?.sessionId === selected
        ? compactionSubmitReport.state
        : undefined,
    queueAddSupported:
      composerSurface === "managed" &&
      access.device?.advancedControl === true &&
      session.capabilities?.sessionId === selected &&
      session.capabilities.features["queue-add"]?.available === true,
    attributedBoundaryEventId: attributedBoundaryId,
  });
  const codexFollowUnavailable = isSessionCodexFollowUnavailable({
    sessionId: selected,
    live: selectedLive,
    capabilities: session.capabilities,
    notice,
    noticeReason,
    actionUnavailableReason: session.actionUnavailableReason,
  });
  const noticeExternallyHandled = noticeHandledExternally({
    agent: current?.agent,
    accessMode: access.device?.accessMode,
    live: selectedLive,
    notice,
    noticeSource: session.noticeSource,
    noticeReason,
    hasSeparateBanner: !!banner,
  });
  const draftKept =
    noticeReason === "queue-text-only" ||
    noticeReason === "paused-queue-text-only" ||
    noticeReason === "send-workspace-unverified";
  const slotNotDispatched =
    !degraded &&
    !pendingMessage?.recover &&
    !turnStartError &&
    !codexFollowUnavailable &&
    notice === "notDispatched" &&
    noticeReason !== "antigravity-acp-disabled" &&
    !draftKept &&
    !noticeExternallyHandled &&
    !queueResumeFeedback.superseded;
  const refusalReason = draftKept ? noticeReason : session.actionUnavailableReason || noticeReason;
  const inlineQueueOwnsRecovery = inlineQueueRecovery === selected;
  const slotNotDispatchedIsQueueResume = session.noticeSource === "queue-resume";
  const slotNotDispatchedIsSend =
    session.noticeSource === "send" ||
    session.noticeSource === "steer" ||
    session.noticeSource === "queue-add";
  const slotNotDispatchedText =
    slotNotDispatched && slotNotDispatchedIsQueueResume && inlineQueueOwnsRecovery
      ? undefined
      : slotNotDispatched && refusalReason
        ? explainReason(refusalReason)
        : slotNotDispatched && slotNotDispatchedIsSend
          ? t.notDispatched
          : undefined;
  const retryNotDispatched =
    slotNotDispatched && slotNotDispatchedIsQueueResume
      ? undefined
      : slotNotDispatched && session.canRetryNotDispatchedAction && session.retryNotDispatchedAction
        ? async () => {
            await session.retryNotDispatchedAction?.();
          }
        : slotNotDispatched &&
            (session.noticeSource === "send" ||
              session.actionUnavailableReason === "steer-turn-ended")
          ? async () => {
              if (!session.canSend) await refreshRefusedSend(session.refresh);
              else if (composerSurface === "managed") await retrySendRef.current?.();
              else if (composerSurface === "basic") await control("send");
            }
          : undefined;
  const messageReceiptPhases = new Map<string, MessageReceiptPhase>();
  for (const outcome of session.selectedOutcomes ?? []) {
    if (outcome.sessionId === selected && isSessionInputControl(outcome.kind)) {
      messageReceiptPhases.set(
        outcome.requestId,
        session.canContinueOutcome?.(outcome) === true ? "unconfirmed" : "checking",
      );
    }
  }
  for (const preview of [
    ...(session.pendingMessagePreviews ?? []),
    ...(pendingMessage ? [pendingMessage] : []),
  ])
    if (preview.sending && preview.requestId)
      messageReceiptPhases.set(preview.requestId, "sending");
  for (const [requestId, nativeId] of session.sendPreviewCorrelation?.nativeIds ?? []) {
    const phase = messageReceiptPhases.get(requestId);
    if (phase) messageReceiptPhases.set(nativeId, phase);
  }
  const outcomeInThread =
    session.pendingMessagePreviews?.some(
      ({ requestId }) => requestId && messageReceiptPhases.get(requestId) === "unconfirmed",
    ) ||
    (pendingMessage?.requestId &&
      messageReceiptPhases.get(pendingMessage.requestId) === "unconfirmed") ||
    page?.events.some(({ id }) => messageReceiptPhases.get(id) === "unconfirmed");
  const unavailableSlot: NonNullable<SessionComposerProps["renderWriteLock"]> = (draft, fork) => (
    <SessionUnavailableSlot
      draft={draft}
      sessionId={selected}
      access={access}
      live={selectedLive}
      capabilities={session.capabilities}
      client={client}
      online={online}
      controlReady={session.controlReady}
      queueSnapshot={inlineQueueSnapshot}
      queue={currentQueueEvidence?.queue}
      queueGrant={currentQueueEvidence?.grant ?? null}
      hasPendingQueue={currentQueueEvidence?.present ?? (p31 ? false : undefined)}
      queueReadError={queueBlocked || currentQueueEvidence?.error}
      queueWriteAllowed={
        !queueBlocked && current?.id === selected && current.availability !== "metadata-only"
      }
      inlineQueueRecovery={inlineQueueRecovery === selected}
      busy={busy}
      locale={locale}
      notice={notice}
      noticeReason={noticeReason}
      actionUnavailableReason={session.actionUnavailableReason}
      queueResumeRefusal={queueResumeFeedback.refusal}
      queueResumedDuringTurn={queueResumeFeedback.waitingForOriginalTurn}
      notDispatchedText={slotNotDispatchedText}
      notDispatchedActionKind={
        slotNotDispatchedIsQueueResume
          ? "queue-resume"
          : slotNotDispatchedIsSend
            ? "send"
            : "control"
      }
      showNotDispatched={slotNotDispatched}
      onRetrySend={retryNotDispatched}
      blocksOutcome={session.blocksOutcome}
      revision={selectedLive?.revision}
      fork={
        fork
          ? async () => {
              const child = await fork();
              if (child) onOpenSession?.(child);
            }
          : session.forkContinuation
      }
      refresh={() => session.refresh(true, true)}
      recheckQueue={async () => {
        await session.refresh(true, true);
        publishSessionInvalidation(client, selected, ["queue"]);
      }}
      runSessionAction={session.runSessionAction}
    />
  );
  return (
    <WorkerDisplayNameProvider
      sessions={displaySessions ?? session.sessions ?? []}
      leadId={selected}
      untitled={t.untitled}
      displayTitle={session.displaySessionTitle}
    >
      <ArtifactWorkspace
        onOpenFile={fileLinks}
        onOpenWeb={openWeb}
        canPreviewWeb={canPreviewWeb}
        webPreviewOpen={Boolean(linkRequest && !selectedActivity)}
        browser={
          <SessionActivitySidebar
            session={session}
            key={selected}
            open={filesOpen}
            onOpenChange={setFilesOpen}
            reference={fileReference}
            linkRequest={linkRequest}
          />
        }
      >
        <SessionDetail
          layout={kind}
          sessionId={selected}
          locale={locale}
          labels={t}
          jumpLabel={webLayoutCopy[locale].jumpToLatest}
          viewportRef={scroll}
          jumpPauseRef={pauseFollowForJumpRef}
          readingPosition={session.readingPosition}
          sourceJumpEnabled
          agentMark={agentMark}
          onOpenSession={onOpenSession ?? session.choose}
          Transcript={Transcript}
          quote={
            composerSurface !== "history" &&
            !writerRestart &&
            !writeLockLabel &&
            !shallowUiBlocked &&
            degraded?.kind !== "replacement" &&
            degraded?.kind !== "refused"
              ? {
                  agentLabel: agent,
                  message,
                  onChangeMessage: setMessage,
                }
              : undefined
          }
          history={{
            page,
            live: selectedLive,
            observesTerminalQuestions:
              !!selectedLive &&
              sessionApprovalRuntime(
                selectedLive,
                resolveSessionProvider(current, session.capabilities)?.connection?.kind,
              )?.owner === "terminal",
            turnLive: displayLive,
            online,
            externalTurn: current?.id === selected ? current.externalTurn : undefined,
            liveContentVersion,
            pending: pendingMessage,
            pendingMessagePreviews: session.pendingMessagePreviews,
            sendPreviewCorrelation: session.sendPreviewCorrelation,
            messageReceiptPhases,
            detailTurnId: historyDetailTurnId,
            loadingEarlier: busy || loadingEarlier,
            paginationReady: session.historyPaginationReady,
            loadEarlier: earlier,
            onRetryHistory: () => void session.refresh(true, true),
            imageLoader,
            mediaLoader,
            readObservation,
            eventAddress: session.eventAddress,
            unavailable:
              coldHistory && degradationCopy ? (
                <SessionDegradationSlot
                  degradation={{
                    copy: degradationCopy,
                    state: { kind: "replacement", label: "viewOnly" },
                    openNewSession:
                      composerSurface === "history" &&
                      !message &&
                      !historyReferences.length &&
                      online &&
                      !sendOutcome
                        ? openNewSession
                        : undefined,
                    rejectedDrafts,
                    openRejectedDraft:
                      composerSurface === "history" ? openRejectedDraft : undefined,
                  }}
                  label={
                    protectedHistoryMissing
                      ? degradationCopy.cold
                      : (
                          presentHistoryFailure(session.historyFailure, locale) ??
                          presentReasonCode("history-source-unavailable", locale)
                        ).phrase
                  }
                  draft={{ text: "", files: [], references: [] }}
                />
              ) : undefined,
            localCacheOnly:
              cachedHistory && !!page?.events.length ? degradationCopy?.cached : undefined,
          }}
          operations={
            <Operations
              key={`operations-${selected}`}
              open={panels?.actionsOpen ?? false}
              onOpenChange={(open) => panels?.setActionsOpen(open)}
            />
          }
          statusBar={
            // One Slot A at a time: a lost connection outranks a paused delegation.
            connectionLost ? (
              <SessionStatusSlot
                slot="A"
                tone="amber"
                busy
                busyImmediate
                className="mx-auto w-full max-w-3xl"
                label={webLayoutCopy[locale].connectionLost}
              />
            ) : delegationPaused ? (
              <DelegationPausedSlot
                key={delegationResume.key}
                locale={locale}
                delegation={{
                  onResume: delegationResume.canSubmit ? resumeDelegation : undefined,
                  hideResume: hideDelegationResume || delegationResume.requiresHostUpdate,
                  busy: delegationState.busy,
                  scopeDetails: delegationResume.scopeDetails,
                  detail: [
                    delegationState.failure,
                    !delegationState.failure && delegationResume.outcomeUnknown
                      ? projectAgentReasonPhrase(locale, "control-outcome-unconfirmed")
                      : undefined,
                    delegationResume.requiresHostUpdate
                      ? projectAgentCopy(locale).resumeUpgradeHost
                      : undefined,
                    leadPause?.reason && hideDelegationResume
                      ? projectAgentPauseDetail(
                          projectAgentCopy(locale),
                          leadPause.reason,
                          leadPause.requiresUser,
                        )
                      : undefined,
                  ]
                    .filter(Boolean)
                    .join(" "),
                }}
              />
            ) : delegationState.failure ? (
              <SessionStatusSlot slot="A" tone="amber" label={delegationState.failure} />
            ) : undefined
          }
          beforeTranscript={
            <SessionDetailHeader
              locale={locale}
              session={current}
              forkTitle={
                forkSource
                  ? session.sourceTitle(forkSource.id)
                  : kind === "desktop"
                    ? t.untitled
                    : undefined
              }
              banner={inlineBanner}
              executionMode={selectedLive?.executionMode}
              workspaceResumeRestriction={selectedLive?.workspaceResumeRestriction}
            />
          }
          composer={
            <div className="relative flex flex-col gap-2">
              {!writerRestart && !degraded && (
                <div className="pointer-events-none absolute inset-x-0 bottom-full z-10 mb-2 flex flex-col gap-2 empty:hidden [&>*]:pointer-events-auto">
                  {unavailableSlot()}
                </div>
              )}
              <SessionDetailComposerNotices
                agent={current?.agent}
                accessMode={access.device?.accessMode}
                banner={
                  !writerRestart && composerBanner && !session.pendingSend
                    ? banner?.body
                    : undefined
                }
                interactions={
                  shallowUiBlocked ? undefined : (
                    <SessionInteractionDock
                      session={session}
                      agent={agent}
                      explainReason={explainReason}
                      history={page?.events}
                      surface={kind}
                    />
                  )
                }
                live={selectedLive}
                notice={
                  writerRestart || degraded || queueResumeFeedback.superseded
                    ? undefined
                    : turnStartError
                      ? "notDispatched"
                      : codexFollowUnavailable && notice === "notDispatched"
                        ? undefined
                        : slotNotDispatched || notice === "uncertain"
                          ? undefined
                          : notice
                }
                noticeSource={session.noticeSource}
                noticeReason={turnStartError?.reason ?? noticeReason}
                noticeText={
                  queuedNotice ??
                  (turnStartError
                    ? [codexTurnStartRejected[locale], turnStartError.message]
                        .filter(Boolean)
                        .join(" ")
                    : notice === "notDispatched" && refusalReason
                      ? explainReason(refusalReason)
                      : notice === "notDispatched" ||
                          notice === "uncertain" ||
                          notice === "accepted"
                        ? t[notice]
                        : undefined)
                }
                hasSeparateBanner={!!banner}
              />
              {kind === "desktop" && online && (
                <SessionPlanProgressPanel key={selected} live={selectedLive} locale={locale} />
              )}
              {sendOutcome?.send && !outcomeInThread && (
                <p
                  role="status"
                  className="mx-auto w-full max-w-3xl rounded-lg bg-background px-3 py-2 text-xs"
                >
                  {degradationCopy?.outcomeSend}
                </p>
              )}
              {compactionBanner && (
                <CompactionLiveBanner
                  state={compactionBanner}
                  locale={locale}
                  onJumpToBoundary={jumpToCompactionBoundary}
                />
              )}
              {composerSurface === "managed" || shallowReplacement ? (
                <InlineQueueRecoveryContext value={setInlineQueueRecovery}>
                  <InlineQueueSnapshotContext value={setInlineQueueSnapshot}>
                    <CompactionComposerSubmitContext value={reportCompactionSubmit}>
                      <Composer
                        connectionStatusInBanner={!!banner && !composerBanner}
                        connectionNoticeInToolbar={connectionNoticeInToolbar}
                        writeLockLabel={writeLockLabel}
                        degradation={degradedComposer}
                        unknownPreservation={unknownPreservationForRender}
                        onUnknownNewIntent={onUnknownNewIntent}
                        onUnknownRecheck={onUnknownRecheck}
                        renderWriteLock={
                          writerRestart
                            ? (draft, fork) => readOnlyDuringRestart ?? unavailableSlot(draft, fork)
                            : undefined
                        }
                        retryRef={retrySendRef}
                        key={selected}
                      />
                    </CompactionComposerSubmitContext>
                  </InlineQueueSnapshotContext>
                </InlineQueueRecoveryContext>
              ) : degradedComposer?.state.kind === "replacement" ? (
                <SessionDegradationSlot
                  degradation={degradedComposer}
                  draft={{ text: message, files: [], references: historyReferences }}
                />
              ) : writerRestart ? (
                (readOnlyDuringRestart ?? unavailableSlot())
              ) : composerSurface === "basic" ? (
                <BasicSessionComposer
                  key={selected}
                  sessionId={selected}
                  locale={locale}
                  labels={{ ...t, addContext: addContextLabel }}
                  value={message}
                  busy={busy}
                  canSend={
                    online &&
                    !busy &&
                    canSend &&
                    selectedLive?.activity !== "compacting" &&
                    validHistoryMessage(
                      message,
                      historyReferences,
                      false,
                      sessionMessageLimit(
                        access?.messageTextLimitBytes,
                        selectedLive?.messageTextLimitBytes,
                      ),
                    )
                  }
                  canStop={canStop}
                  stopVisible={stopVisible}
                  onChange={setMessage}
                  onSend={async () => control("send")}
                  onStop={() => void control("stop")}
                  primaryAction={(action) => (
                    <>
                      <SessionOutcomeAction
                        session={session}
                        actions={
                          stopVisible
                            ? ["send", "approve", "answer"]
                            : ["stop", "approve", "answer"]
                        }
                      />
                      {stopVisible ? (
                        action
                      ) : writeLockLabel ? (
                        <ComposerPrimaryStatus label={writeLockLabel} />
                      ) : (
                        <SessionOutcomeAction
                          session={session}
                          actions={["send"]}
                          fallback={action}
                        />
                      )}
                    </>
                  )}
                  beforeComposer={
                    <InlineQueueRecoveryContext value={setInlineQueueRecovery}>
                      {queue.list}
                    </InlineQueueRecoveryContext>
                  }
                  actions={queue.action}
                  references={
                    <HistoryReferenceChips
                      access={access}
                      locale={locale}
                      references={historyReferences}
                      message={message}
                      disabled={busy}
                      onRemove={(item) =>
                        session.setHistoryReferences(
                          historyReferences.filter((entry) => entry !== item),
                        )
                      }
                    />
                  }
                  contextUsage={<ContextUsage />}
                />
              ) : (
                <SessionDetailReadOnlyFooter
                  contextUsage={
                    access.protocolVersion === 2 &&
                    access.device?.accessMode === "full" &&
                    access.device.advancedControl &&
                    showReadOnlyUsage && (
                      <ContextUsage source={contextUsageSource} capacity={contextLimit} />
                    )
                  }
                  message={
                    isLiveSessionAgent(current?.agent) &&
                    access.experimentalEnabled &&
                    access.device?.approve
                      ? t.noSendPermission
                      : access.protocolVersion !== 2
                        ? t.lanIncompatible
                        : t.readOnly
                  }
                />
              )}
            </div>
          }
        />
      </ArtifactWorkspace>
    </WorkerDisplayNameProvider>
  );
}

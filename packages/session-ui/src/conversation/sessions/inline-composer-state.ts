import { useContext, useLayoutEffect } from "react";
import {
  projectPublicHistoryText,
  sessionMessageFits,
  type ResolvedHistoryReference,
  type SessionSchedule,
} from "@agentkib/web-client";
import { historyMessageText, referencesWithinBudget } from "../history/history-reference-model";
import { historyReferenceUnavailable } from "../history/history-reference-validity";
import {
  CompactionComposerSubmitContext,
  InlineQueueRecoveryContext,
} from "./inline-queue-context";
import { bindQueueAction } from "./queue-write-grant";
import { useComposerQueueResume } from "./queue-pause-generation";
import {
  latestSessionSchedule,
  queueResumeWriteBlocked,
  resolveComposerQueueResume,
  useStopToResumeGuard,
  type InlineQueueSnapshot,
} from "./inline-queue-state";
import {
  resolveComposerSendState,
  type ComposerSendPresentation,
  type ComposerSendStateInput,
  type QueuePauseEvidence,
} from "./composer-send-state";
import { composerSendStateCopy } from "./composer-send-state-copy";
import { alternateFollowUpShortcut } from "../preferences/send-while-running";
import type { InteractionLocale } from "../../interaction-model";
import type { PendingSend, PendingSendPreview } from "../../session-control";

type QueuePanel = Parameters<typeof resolveComposerQueueResume>[0]["queuePanel"];
type ResumeInput = Parameters<typeof resolveComposerQueueResume>[0];

export function isReadOnlyComposerReplacement({
  renderWriteLock,
  hasResumeCommand,
  viewOnly,
  hasWorkspaceResume,
  settingsReadable,
  resourcesReadable,
  hasLocalGoal,
  hasUploads,
  hasResources,
  hasStartupGoal,
}: {
  renderWriteLock: unknown;
  hasResumeCommand: boolean;
  viewOnly: boolean;
  hasWorkspaceResume: boolean;
  settingsReadable: boolean;
  resourcesReadable: boolean;
  hasLocalGoal: boolean;
  hasUploads: boolean;
  hasResources: boolean;
  hasStartupGoal: boolean;
}) {
  return (
    !renderWriteLock &&
    hasResumeCommand &&
    viewOnly &&
    !hasWorkspaceResume &&
    !settingsReadable &&
    !resourcesReadable &&
    !hasLocalGoal &&
    !hasUploads &&
    !hasResources &&
    !hasStartupGoal
  );
}

/**
 * Separates confirmed-paused, confirmed-active, and unverified (re-reading or failed read
 * without independent schedule confirmation) queue evidence so stale/failed reads never
 * regress into "automatic execution" promises (F1b).
 */
export function resolveQueuePauseEvidence({
  selectedSchedule,
  activeSnapshot,
}: {
  selectedSchedule?: SessionSchedule;
  activeSnapshot?: InlineQueueSnapshot;
}): QueuePauseEvidence {
  if (selectedSchedule?.paused === false || selectedSchedule?.reason === "released") {
    return "active";
  }
  if (selectedSchedule?.paused === true) {
    return "paused";
  }
  if (activeSnapshot?.fresh && !activeSnapshot.error && activeSnapshot.queue) {
    return activeSnapshot.queue.paused === true || activeSnapshot.queue.requiresResume === true
      ? "paused"
      : "active";
  }
  if (activeSnapshot?.error || (activeSnapshot && !activeSnapshot.fresh && activeSnapshot.queue)) {
    return "unverified";
  }
  return "active";
}

export function isComposerDraftEmpty({
  draft,
  uploads,
  resources,
  historyReferences,
}: {
  draft: string;
  uploads: readonly unknown[];
  resources: readonly unknown[];
  historyReferences: readonly unknown[];
}) {
  return !draft.trim() && !uploads.length && !resources.length && !historyReferences.length;
}

export function useInlineComposerState({
  sessionId,
  access,
  live,
  capabilities,
  queuePanel,
  queueSnapshot,
  providerDisabled,
  composerRendered,
  followUp,
  stopping,
  draftEmpty,
  writeLockLabel,
  online,
  controlReady,
  busy,
  submitted,
  experimentalEnabled,
  blocksQueueResume,
  runSessionAction,
  compactionQueue,
}: {
  sessionId: string;
  access?: ResumeInput["access"];
  live?: ResumeInput["live"];
  capabilities?: ResumeInput["capabilities"];
  queuePanel?: QueuePanel;
  queueSnapshot?: InlineQueueSnapshot;
  providerDisabled: boolean;
  composerRendered: boolean;
  followUp: boolean;
  stopping: boolean;
  draftEmpty: boolean;
  writeLockLabel?: string;
  online: boolean;
  controlReady: boolean;
  busy: boolean;
  submitted: boolean;
  experimentalEnabled: boolean;
  blocksQueueResume: boolean;
  runSessionAction: (
    action: "queue-resume",
    fields?: ReturnType<typeof bindQueueAction>,
  ) => Promise<unknown>;
  compactionQueue?: {
    compacting: boolean;
    readonly: boolean;
    eligible: boolean;
    localCommandReady: boolean;
    runningAction: "queue-add" | "steer";
    alternateAction: "queue-add" | "steer";
    alternateShortcut: string;
  };
}) {
  const {
    stopPausesQueue,
    composerOwnsQueueRecovery,
    showResumePrimary,
    snapshotFresh,
    settledWithoutResume,
    activeSnapshot,
  } = resolveComposerQueueResume({
    sessionId,
    access,
    live,
    capabilities,
    queuePanel,
    queueSnapshot,
    providerDisabled,
    composerRendered,
    followUp,
    stopping,
    draftEmpty,
    writeLockLabel,
  });
  const reportInlineRecovery = useContext(InlineQueueRecoveryContext);
  useLayoutEffect(() => {
    if (!composerOwnsQueueRecovery || !reportInlineRecovery) return;
    reportInlineRecovery(sessionId);
    return () => reportInlineRecovery(undefined);
  }, [composerOwnsQueueRecovery, reportInlineRecovery, sessionId]);
  const reportCompactionSubmit = useContext(CompactionComposerSubmitContext);
  const compactionMode:
    | "queue-primary"
    | "queue-alternate"
    | "unavailable"
    | "readonly"
    | undefined = !compactionQueue?.compacting
    ? undefined
    : compactionQueue.readonly
      ? "readonly"
      : !compactionQueue.eligible || compactionQueue.localCommandReady
        ? "unavailable"
        : compactionQueue.runningAction === "queue-add"
          ? "queue-primary"
          : compactionQueue.alternateAction === "queue-add"
            ? "queue-alternate"
            : "unavailable";
  const compactionShortcut =
    compactionMode === "queue-alternate" ? compactionQueue?.alternateShortcut : undefined;
  useLayoutEffect(() => {
    if (!reportCompactionSubmit || !compactionMode) return;
    reportCompactionSubmit({
      sessionId,
      state:
        compactionMode === "queue-alternate"
          ? { mode: "queue-alternate", shortcut: compactionShortcut ?? "" }
          : { mode: compactionMode },
    });
    return () => reportCompactionSubmit(undefined);
  }, [compactionMode, compactionShortcut, reportCompactionSubmit, sessionId]);
  const {
    cooling: resumeCooling,
    arm: armStopGuard,
    disarm: disarmStopGuard,
  } = useStopToResumeGuard({
    sessionId,
    activeTurn: followUp || stopping,
    showResume: showResumePrimary,
    settledWithoutResume,
    draftEmpty,
    snapshotReadVersion: activeSnapshot?.readVersion,
  });
  const { pauseGeneration, resumeActionDisabled, resumeQueue, resumingQueue, queueReload } =
    useComposerQueueResume({
      sessionId,
      access,
      live,
      capabilities,
      queue: activeSnapshot?.fresh && !activeSnapshot.error ? activeSnapshot.queue : undefined,
      shown: showResumePrimary,
      cooling: resumeCooling,
      disabled:
        !online ||
        !controlReady ||
        !snapshotFresh ||
        busy ||
        submitted ||
        !experimentalEnabled ||
        blocksQueueResume,
      isQueueReadCurrent: activeSnapshot?.isCurrent,
      runSessionAction: (action) => {
        const fields = bindQueueAction(action, activeSnapshot?.writeGrant);
        return fields ? runSessionAction(action, fields) : runSessionAction(action);
      },
    });
  const selectedLive = live?.sessionId === sessionId ? live : undefined;
  const selectedSchedule = latestSessionSchedule(sessionId, selectedLive, capabilities);
  const freshQueue =
    activeSnapshot?.fresh && !activeSnapshot.error ? activeSnapshot.queue : undefined;
  const queuePauseState = resolveQueuePauseEvidence({ selectedSchedule, activeSnapshot });
  const queuePaused = queuePauseState === "paused";
  const queuePendingCount = freshQueue
    ? freshQueue.data.filter((item) => item.status !== "dispatched").length
    : 0;
  return {
    stopPausesQueue,
    composerOwnsQueueRecovery,
    showResumePrimary,
    snapshotFresh,
    activeSnapshot,
    queuePaused,
    queuePauseState,
    queuePendingCount,
    resumeCooling,
    armStopGuard,
    disarmStopGuard,
    pauseGeneration,
    resumeActionDisabled,
    resumeQueue,
    resumingQueue,
    queueReload,
  };
}

export function deriveInlineComposerSendState(
  input: Omit<
    ComposerSendStateInput,
    | "draftTooLong"
    | "hasUploadingAttachments"
    | "hasFailedAttachments"
    | "hasUnavailableResources"
    | "hasInvalidHistoryReferences"
  > & {
    draft: string;
    historyReferences: readonly ResolvedHistoryReference[];
    limitBytes: number;
    uploads: readonly { failed?: boolean; result?: unknown }[];
    resources: readonly { available: boolean }[];
  },
): ComposerSendPresentation {
  const { draft, historyReferences, limitBytes, uploads, resources, ...rest } = input;
  const hasInvalidHistoryReferences = historyReferences.some(
    (item) => historyReferenceUnavailable(item) || !projectPublicHistoryText(item).referenceable,
  );
  const combinedText = historyMessageText(draft, historyReferences);
  const exceedsReferencesBudget =
    historyReferences.length > 0 && !referencesWithinBudget(historyReferences);
  const exceedsMessageBudget =
    combinedText.length > 0 && !sessionMessageFits(combinedText, limitBytes);
  const draftTooLong =
    !hasInvalidHistoryReferences && (exceedsReferencesBudget || exceedsMessageBudget);
  return resolveComposerSendState({
    ...rest,
    draftTooLong,
    hasUploadingAttachments: uploads.some((item) => !item.failed && !item.result),
    hasFailedAttachments: uploads.some((item) => Boolean(item.failed)),
    hasUnavailableResources: resources.some((item) => !item.available),
    hasInvalidHistoryReferences,
  });
}

export function resolveRunningActionCopy({
  locale,
  queuePaused,
  queuePauseState,
  runningAction,
  alternateAction,
  alternateAvailable,
  isMacOS,
  queueAddLabel: baseQueueAddLabel,
  steerLabel,
}: {
  locale: InteractionLocale;
  queuePaused: boolean;
  queuePauseState?: QueuePauseEvidence;
  runningAction: "queue-add" | "steer";
  alternateAction: "queue-add" | "steer";
  alternateAvailable: boolean;
  isMacOS?: boolean;
  queueAddLabel: string;
  steerLabel: string;
}) {
  const resolvedPauseState: QueuePauseEvidence =
    queuePauseState ?? (queuePaused ? "paused" : "active");
  const queueAddLabel =
    resolvedPauseState === "paused"
      ? composerSendStateCopy[locale].queueAddPaused
      : resolvedPauseState === "unverified"
        ? composerSendStateCopy[locale].queueAddUnverified
        : baseQueueAddLabel;
  const runningLabel = runningAction === "steer" ? steerLabel : queueAddLabel;
  const alternateLabel = alternateAction === "steer" ? steerLabel : queueAddLabel;
  const runningTitle = alternateAvailable
    ? locale === "en-US"
      ? `${runningLabel} (${alternateFollowUpShortcut(isMacOS)} ${alternateLabel})`
      : `${runningLabel}（${alternateFollowUpShortcut(isMacOS)} ${alternateLabel}）`
    : runningLabel;
  return { runningLabel, alternateLabel, runningTitle };
}

export function resolveDetachedSendFlight({
  selected,
  detachDirect,
  busy,
  settingsOnlyBlocked,
  pendingSend,
  pendingMessagePreviews,
}: {
  selected: string;
  detachDirect: boolean;
  busy: boolean;
  settingsOnlyBlocked?: boolean;
  pendingSend?: PendingSend & { sessionId: string };
  pendingMessagePreviews?: readonly PendingSendPreview[];
}) {
  const selectedPendingSend = pendingSend?.sessionId === selected ? pendingSend : undefined;
  const hasSendingPreview = Boolean(pendingMessagePreviews?.some((item) => item.sending === true));
  const inFlightSend =
    selectedPendingSend?.sending === true ||
    Boolean(detachDirect && busy && !settingsOnlyBlocked && hasSendingPreview);
  const sendReceiptInTranscript = Boolean(
    (selectedPendingSend?.requestId &&
      pendingMessagePreviews?.some(
        (item) => item.requestId === selectedPendingSend.requestId && item.sending === true,
      )) ||
    (!selectedPendingSend && hasSendingPreview),
  );
  return { inFlightSend, sendReceiptInTranscript };
}

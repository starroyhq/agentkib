import { useContext, useLayoutEffect } from "react";
import type { Live, SessionCapabilities } from "@agentkib/web-client";
import { InlineQueueRecoveryContext } from "./inline-queue-context";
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
} from "./composer-send-state";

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
  const queuePaused =
    selectedSchedule?.paused !== false &&
    selectedSchedule?.reason !== "released" &&
    Boolean(
      selectedSchedule?.paused === true ||
      freshQueue?.paused === true ||
      freshQueue?.requiresResume === true,
    );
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
    "draftTooLong" | "hasUploadingAttachments" | "hasFailedAttachments" | "hasUnavailableResources"
  > & {
    draft: string;
    limitBytes: number;
    uploads: readonly { failed?: boolean; result?: unknown }[];
    resources: readonly { available: boolean }[];
  },
): ComposerSendPresentation {
  const { draft, limitBytes, uploads, resources, ...rest } = input;
  const trimmed = draft.trim();
  const draftTooLong =
    trimmed.length > 0 && new TextEncoder().encode(trimmed).byteLength > limitBytes;
  return resolveComposerSendState({
    ...rest,
    draftTooLong,
    hasUploadingAttachments: uploads.some((item) => !item.failed && !item.result),
    hasFailedAttachments: uploads.some((item) => Boolean(item.failed)),
    hasUnavailableResources: resources.some((item) => !item.available),
  });
}

export type InlineComposerQueueMeta = {
  live?: Live;
  capabilities?: SessionCapabilities;
};

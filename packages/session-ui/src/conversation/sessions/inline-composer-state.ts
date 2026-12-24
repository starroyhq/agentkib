import { useContext, useLayoutEffect } from "react";
import {
  CompactionComposerSubmitContext,
  InlineQueueRecoveryContext,
} from "./inline-queue-context";
import { bindQueueAction } from "./queue-write-grant";
import { useComposerQueueResume } from "./queue-pause-generation";
import {
  queueResumeWriteBlocked,
  resolveComposerQueueResume,
  useStopToResumeGuard,
  type InlineQueueSnapshot,
} from "./inline-queue-state";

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
  return {
    stopPausesQueue,
    composerOwnsQueueRecovery,
    showResumePrimary,
    snapshotFresh,
    activeSnapshot,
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

import type { queueWriteGrant } from "./queue-write-grant";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError,
  REMOTE_ERROR_CODES,
  type Access,
  type Live,
  type SessionCapabilities,
  type SessionQueue,
  type SessionSchedule,
} from "@agentkib/web-client";
import {
  canReadSessionQueue,
  queueItemOutstanding,
  queueResumeAccessGranted,
  type registeredSessionQueue,
} from "../../agents/session-queue";

/** A live end-of-pause supersedes any retained capability projection. */
export function latestSessionSchedule(
  sessionId: string,
  live?: Live,
  capabilities?: SessionCapabilities,
): SessionSchedule | undefined {
  const current = live?.sessionId === sessionId ? live.schedule : undefined;
  const granted = capabilities?.sessionId === sessionId ? capabilities.schedule : undefined;
  if (current?.paused === false) return current;
  if (!current || (granted && granted.revision > current.revision)) return granted;
  return current;
}

let queueReadSequence = 0;

/** A settled queue read must remain ordered even when its reader remounts. */
export function nextInlineQueueReadVersion() {
  return ++queueReadSequence;
}

const queueWriteRefusals = new Set([
  "control-outcome-unconfirmed",
  "session-read-only",
  "session-open-elsewhere",
  "session-unavailable",
  "control_preflight_rejected",
]);

export function queueResumeWriteBlocked(...reasons: (string | null | undefined)[]) {
  return reasons.some((reason) => reason != null && queueWriteRefusals.has(reason));
}

/** Host capability key declared when person-triggered stop pauses the session host queue. */
export const STOP_PAUSES_QUEUE_FEATURE = "stop-pauses-queue" as const;

/** Cooldown duration (ms) guarding the in-place ■ → ▶ transition after a user clicks Stop. */
export const STOP_TO_RESUME_GUARD_MS = 800;

export interface InlineQueueSnapshot {
  sessionId: string;
  bootId?: string;
  deviceId?: string;
  runtimeBootId?: string;
  queue?: SessionQueue;
  hasPendingItems: boolean;
  error?: string;
  fresh: boolean;
  retryRead: boolean;
  /** Monotonic read sequence from SessionSendQueue; undefined when unsequenced. */
  readVersion?: number;
  /** Checked again at dispatch, including invalidations before the next render. */
  isCurrent?: () => boolean;
  writeGrant?: ReturnType<typeof queueWriteGrant>;
}

export interface QueueResumableInput {
  sessionId: string;
  access?: Access | null;
  live?: Live;
  capabilities?: SessionCapabilities;
  /** Loaded queue snapshot when available (from SessionSendQueue). */
  queue?: SessionQueue;
  /**
   * Pending-item probe when `queue` snapshot is not provided directly.
   * `undefined` preserves Slot B's assumption until disproved (`hasPendingQueue !== false`).
   */
  hasPendingQueue?: boolean;
  /** Provider-level action grant check (for example, serial queues require `device.send`). */
  queueActionAllowed?: boolean;
  /** True when the latest queue read errored so inline state is stale. */
  readError?: boolean;
  /** Require `access.experimentalEnabled === true` (false keeps older-host disabled UI intact). */
  requireExperimental?: boolean;
}

/** Queue read errors that will not clear on retry (`409 queue_too_large`, `401`, `403`). */
export function isNonRetryableQueueReadError(reason: unknown): boolean {
  return (
    reason instanceof ApiError &&
    (reason.code === "queue_too_large" || reason.status === 401 || reason.status === 403)
  );
}

/**
 * Returns true only when the host explicitly advertises `features["stop-pauses-queue"].available === true`
 * for the target session. Omitted, false, or stale capabilities retain the existing standalone controls.
 */
export function sessionStopPausesQueue(
  capabilities?: SessionCapabilities,
  sessionId?: string,
): boolean {
  if (!capabilities) return false;
  if (sessionId !== undefined && capabilities.sessionId !== sessionId) return false;
  const features = capabilities.features as Partial<
    Record<string, { available: boolean; reason?: string }>
  >;
  return features[STOP_PAUSES_QUEUE_FEATURE]?.available === true;
}

/**
 * Single shared resumability predicate used across the inline queue card, composer primary action,
 * and Slot B deduplication so all three views always agree.
 */
export function isQueueResumable({
  sessionId,
  access,
  live,
  capabilities,
  queue,
  hasPendingQueue,
  queueActionAllowed = true,
  readError = false,
  requireExperimental = true,
}: QueueResumableInput): boolean {
  if (readError || !queueActionAllowed) return false;
  if (
    access?.status !== "approved" ||
    access.device?.advancedControl !== true ||
    (requireExperimental && access.experimentalEnabled !== true)
  ) {
    return false;
  }
  if (capabilities?.sessionId !== sessionId) return false;
  const list = capabilities.features["queue-list"];
  if (list?.available === false && list.reason === REMOTE_ERROR_CODES.sessionReleased) return false;
  if (capabilities.features["queue-resume"]?.available !== true) return false;

  const selectedLive = live?.sessionId === sessionId ? live : undefined;
  const schedule = latestSessionSchedule(sessionId, selectedLive, capabilities);
  if (
    schedule?.paused === false ||
    schedule?.requiresReconcile === true ||
    queueResumeWriteBlocked(
      selectedLive?.reason,
      selectedLive?.sendDisabledReason,
      capabilities.reason,
      capabilities.features.send?.reason,
    ) ||
    schedule?.reason === "released" ||
    selectedLive?.state?.lease.reason === "takeover-unconfirmed" ||
    (schedule?.reason === "usage-limit" && selectedLive?.usageLimit?.continueAt != null)
  ) {
    return false;
  }

  const snapshotPaused = queue?.paused === true || queue?.requiresResume === true;
  if (!snapshotPaused && schedule?.paused !== true) return false;

  if (queue) {
    return (
      queue.data.some(queueItemOutstanding) || schedule?.reason === "scheduled-input-unconfirmed"
    );
  }
  return hasPendingQueue !== false || schedule?.reason === "scheduled-input-unconfirmed";
}

/**
 * Manages the 800ms ■ → ▶ anti-misclick cooldown window.
 * Arms only when the user explicitly clicks Stop, starts the full 800ms countdown at the exact
 * moment ▶ becomes visible, and resets immediately on session switch, draft edit, or unmount.
 */
export function useStopToResumeGuard({
  sessionId,
  activeTurn,
  showResume,
  settledWithoutResume,
  draftEmpty,
  snapshotReadVersion,
}: {
  sessionId: string;
  activeTurn: boolean;
  showResume: boolean;
  settledWithoutResume: boolean;
  draftEmpty: boolean;
  snapshotReadVersion?: number;
}) {
  const tokenRef = useRef(0);
  const latestReadVersionRef = useRef(snapshotReadVersion);
  latestReadVersionRef.current = snapshotReadVersion;
  const [guard, setGuard] = useState<{
    sessionId: string;
    token: number;
    minReadVersion?: number;
  }>();
  const [tracked, setTracked] = useState({
    sessionId,
    activeTurn,
    showResume,
    settledWithoutResume,
    draftEmpty,
    snapshotReadVersion,
  });
  if (
    tracked.sessionId !== sessionId ||
    tracked.activeTurn !== activeTurn ||
    tracked.showResume !== showResume ||
    tracked.settledWithoutResume !== settledWithoutResume ||
    tracked.draftEmpty !== draftEmpty ||
    tracked.snapshotReadVersion !== snapshotReadVersion
  ) {
    const leftResume = tracked.showResume && !showResume;
    const startedNewTurn = !tracked.activeTurn && activeTurn;
    const postStopReadSettled =
      guard?.minReadVersion === undefined ||
      snapshotReadVersion === undefined ||
      snapshotReadVersion >= guard.minReadVersion;
    const settledIdleWithoutResume =
      !activeTurn && !showResume && settledWithoutResume && postStopReadSettled;
    setTracked({
      sessionId,
      activeTurn,
      showResume,
      settledWithoutResume,
      draftEmpty,
      snapshotReadVersion,
    });
    if (
      guard &&
      (tracked.sessionId !== sessionId ||
        !draftEmpty ||
        leftResume ||
        startedNewTurn ||
        settledIdleWithoutResume)
    ) {
      setGuard(undefined);
    } else if (
      guard &&
      activeTurn &&
      snapshotReadVersion !== undefined &&
      guard.minReadVersion !== undefined &&
      snapshotReadVersion >= guard.minReadVersion
    ) {
      // Reads completed while the stopped turn is still active remain pre-idle snapshots.
      setGuard({ ...guard, minReadVersion: snapshotReadVersion + 1 });
    }
  }
  const activeGuard = guard?.sessionId === sessionId ? guard : undefined;
  const cooling = Boolean(activeGuard && showResume && draftEmpty);

  useEffect(() => {
    if (!activeGuard || !showResume || !draftEmpty) return;
    const { token } = activeGuard;
    const timer = window.setTimeout(() => {
      setGuard((current) => (current?.token === token ? undefined : current));
    }, STOP_TO_RESUME_GUARD_MS);
    return () => window.clearTimeout(timer);
  }, [activeGuard, showResume, draftEmpty]);

  const arm = useCallback(() => {
    tokenRef.current += 1;
    const baseVersion = latestReadVersionRef.current;
    setGuard({
      sessionId,
      token: tokenRef.current,
      minReadVersion: baseVersion !== undefined ? baseVersion + 1 : undefined,
    });
  }, [sessionId]);

  const disarm = useCallback(() => {
    setGuard(undefined);
  }, []);

  return { cooling, arm, disarm };
}

/** Derives all composer inline-queue recovery flags from one shared projection. */
export function resolveComposerQueueResume({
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
}: {
  sessionId: string;
  access?: Access | null;
  live?: Live;
  capabilities?: SessionCapabilities;
  queuePanel?: ReturnType<typeof registeredSessionQueue>;
  queueSnapshot?: InlineQueueSnapshot;
  providerDisabled: boolean;
  composerRendered: boolean;
  followUp: boolean;
  stopping: boolean;
  draftEmpty: boolean;
  writeLockLabel?: string;
}) {
  const selectedLive = live?.sessionId === sessionId ? live : undefined;
  const selectedSchedule = latestSessionSchedule(sessionId, selectedLive, capabilities);
  const stopPausesQueue = sessionStopPausesQueue(capabilities, sessionId);
  const activeSnapshot =
    queueSnapshot?.sessionId === sessionId &&
    queueSnapshot.bootId === access?.bootId &&
    queueSnapshot.deviceId === access?.device?.id &&
    queueSnapshot.runtimeBootId === selectedLive?.runtimeBootId
      ? queueSnapshot
      : undefined;
  const queueReadableNow =
    queuePanel?.surface === "managed" &&
    canReadSessionQueue(queuePanel, sessionId, capabilities, access);
  const snapshotFresh = !queueReadableNow || activeSnapshot?.fresh === true;
  const hasConfirmedSnapshot =
    Boolean(activeSnapshot?.queue) || selectedSchedule?.reason === "scheduled-input-unconfirmed";
  const pauseReason = selectedSchedule?.paused === true ? selectedSchedule.reason : undefined;
  const honestPause =
    pauseReason === "usage-limit" ||
    pauseReason === "authorization-changed" ||
    pauseReason === "control-outcome-unconfirmed" ||
    pauseReason === "scheduled-input-unconfirmed";
  const queueResumable =
    !honestPause &&
    stopPausesQueue &&
    !providerDisabled &&
    composerRendered &&
    isQueueResumable({
      sessionId,
      access,
      live: selectedLive,
      capabilities,
      queue: activeSnapshot?.queue,
      queueActionAllowed: queueResumeAccessGranted(queuePanel, access),
      readError: Boolean(activeSnapshot?.error),
    });
  const composerOwnsQueueRecovery =
    stopPausesQueue &&
    composerRendered &&
    (queueResumable ||
      Boolean(activeSnapshot?.error) ||
      Boolean(activeSnapshot?.retryRead) ||
      (queueReadableNow && !snapshotFresh));
  const showResumePrimary =
    stopPausesQueue &&
    !followUp &&
    selectedLive?.status === "idle" &&
    selectedLive.turnId == null &&
    draftEmpty &&
    !stopping &&
    !writeLockLabel &&
    queueResumable &&
    hasConfirmedSnapshot;
  const autoContinueBlocked =
    selectedSchedule?.reason === "usage-limit" && selectedLive?.usageLimit?.continueAt != null;
  const queuePaused =
    !autoContinueBlocked &&
    selectedSchedule?.reason !== "released" &&
    !selectedSchedule?.requiresReconcile &&
    selectedLive?.state?.lease.reason !== "takeover-unconfirmed" &&
    Boolean(
      selectedSchedule?.paused === true ||
      activeSnapshot?.queue?.paused === true ||
      activeSnapshot?.queue?.requiresResume === true,
    );
  const queueNeedsResume =
    queuePaused &&
    (!queueReadableNow ||
      activeSnapshot?.hasPendingItems === true ||
      selectedSchedule?.reason === "scheduled-input-unconfirmed");
  const settledWithoutResume =
    !queueNeedsResume &&
    (!queueReadableNow || Boolean(activeSnapshot?.fresh && !activeSnapshot.error));
  return {
    stopPausesQueue,
    composerOwnsQueueRecovery,
    showResumePrimary,
    snapshotFresh,
    settledWithoutResume,
    activeSnapshot,
  };
}

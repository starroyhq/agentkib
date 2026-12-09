import { useCallback, useEffect, useRef, useState } from "react";
import type { Access, Live, SessionCapabilities, SessionQueue } from "@agentkib/web-client";
import { latestSessionSchedule } from "./session-unavailable-slot";

/** Host capability key declared when person-triggered stop pauses the session host queue. */
export const STOP_PAUSES_QUEUE_FEATURE = "stop-pauses-queue" as const;

/** Cooldown duration (ms) guarding the in-place ■ → ▶ transition after a user clicks Stop. */
export const STOP_TO_RESUME_GUARD_MS = 800;

export interface InlineQueueSnapshot {
  sessionId: string;
  queue?: SessionQueue;
  hasPendingItems: boolean;
  error?: string;
  fresh: boolean;
  retryRead: boolean;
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
}: QueueResumableInput): boolean {
  if (readError || !queueActionAllowed) return false;
  if (
    access?.status !== "approved" ||
    access.device?.advancedControl !== true ||
    access.experimentalEnabled !== true
  ) {
    return false;
  }
  if (capabilities?.sessionId !== sessionId) return false;
  if (capabilities.features["queue-resume"]?.available !== true) return false;

  const selectedLive = live?.sessionId === sessionId ? live : undefined;
  const schedule = latestSessionSchedule(sessionId, selectedLive, capabilities);
  if (
    schedule?.requiresReconcile === true ||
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
      queue.data.some((item) => item.status !== "dispatched") ||
      schedule?.reason === "scheduled-input-unconfirmed"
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
  showResume,
  draftEmpty,
}: {
  sessionId: string;
  showResume: boolean;
  draftEmpty: boolean;
}) {
  const tokenRef = useRef(0);
  const [guard, setGuard] = useState<{ sessionId: string; token: number }>();
  const [tracked, setTracked] = useState({ sessionId, showResume, draftEmpty });
  if (
    tracked.sessionId !== sessionId ||
    tracked.showResume !== showResume ||
    tracked.draftEmpty !== draftEmpty
  ) {
    const leftResume = tracked.showResume && !showResume;
    setTracked({ sessionId, showResume, draftEmpty });
    if (guard && (tracked.sessionId !== sessionId || !draftEmpty || leftResume)) {
      setGuard(undefined);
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
    setGuard({ sessionId, token: tokenRef.current });
  }, [sessionId]);

  const disarm = useCallback(() => {
    setGuard(undefined);
  }, []);

  return { cooling, arm, disarm };
}

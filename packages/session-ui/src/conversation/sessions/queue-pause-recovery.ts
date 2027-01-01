import type { SessionQueue, SessionSchedule } from "@agentkib/web-client";

/** Pause flags and action capabilities do not distinguish manual holds from host refusals. */
export function canResumeManualPause(pause?: {
  paused: boolean;
  reason?: string | null;
  requiresReconcile?: boolean;
  recovering?: boolean;
}) {
  return (
    pause?.paused === true &&
    pause.reason === "user-paused" &&
    !pause.requiresReconcile &&
    !pause.recovering
  );
}

export function queuePauseReason(
  sessionId: string,
  schedule: SessionSchedule | undefined,
  queue: SessionQueue | undefined,
  personStopPausesQueue: boolean,
) {
  if (schedule?.reason === "released") return undefined;
  if (schedule?.requiresReconcile || queue?.unconfirmedItemIds?.length) return "unconfirmed";
  if (schedule?.paused === false) return undefined;
  const queuePaused = queue?.paused === true || queue?.requiresResume === true;
  if (!schedule?.paused && !queuePaused) return undefined;

  // Compatibility: Older queue responses omit the top-level pause reason.
  const queueReason = queuePaused && queue?.sessionId === sessionId ? queue.reason : undefined;
  const manual = (reason?: string | null) =>
    reason === "user-paused" || (reason === "cancelled" && personStopPausesQueue);
  // Either source can veto a normal resume. A queue-only reason needs a session-bound read.
  const reason =
    [schedule?.reason, queueReason].find((value) => value && !manual(value)) ??
    schedule?.reason ??
    queueReason;
  if (manual(reason)) return "manual";
  switch (reason) {
    case "restart-confirmation-required":
      return "restart";
    case "usage-limit":
      return "quota";
    case "authorization-changed":
    case "authorization-revoked":
    case "authorization-ended":
      return "authorization";
    case "control-outcome-unconfirmed":
    case "scheduled-input-unconfirmed":
    case "scheduled-outcome-unknown":
      return "unconfirmed";
    default:
      return "unverified";
  }
}

export type QueueResumeIntent = "manual" | "restart";

const resumeRefusals = {
  stale_state: "stale",
  "revision-conflict": "stale",
  "authorization-changed": "authorization",
  "authorization-revoked": "authorization",
  "authorization-ended": "authorization",
  workspace_not_authorized: "authorization",
  access_ended: "authorization",
  access_changed: "authorization",
  "usage-limit": "quota",
  "control-outcome-unconfirmed": "unconfirmed",
  "scheduled-input-unconfirmed": "unconfirmed",
  "session-busy": "turn",
  "turn-active": "turn",
  "lead-turn-active": "turn",
} as const;

export type QueueResumeRefusalCode = keyof typeof resumeRefusals;

export function isQueueResumeRefusal(reason: string): reason is QueueResumeRefusalCode {
  return Object.hasOwn(resumeRefusals, reason);
}

export function queueResumeRefusal(reason?: string | null) {
  return reason && isQueueResumeRefusal(reason) ? resumeRefusals[reason] : undefined;
}

export type QueueRecoveryReason =
  | Exclude<ReturnType<typeof queuePauseReason>, "manual" | undefined>
  | NonNullable<ReturnType<typeof queueResumeRefusal>>;

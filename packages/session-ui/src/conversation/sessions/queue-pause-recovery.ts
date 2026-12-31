import type { SessionSchedule } from "@agentkib/web-client";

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

export function queuePauseReason(schedule?: SessionSchedule, snapshotPaused = false) {
  if (schedule?.paused === false || schedule?.reason === "released") return undefined;
  if (schedule?.requiresReconcile) return "unconfirmed";
  if (!schedule?.paused && !snapshotPaused) return undefined;
  switch (schedule?.reason) {
    case "user-paused":
      return "manual";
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

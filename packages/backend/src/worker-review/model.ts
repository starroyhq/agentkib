import type { Lead } from "../orchestration-registry";

export type ReviewRole = "author" | "reviewer";

export type ReviewParticipant = {
  laneId: string;
  sessionId: string;
  workspaceId: string;
  label?: string;
  agent?: string;
};

export type ReviewRequest = {
  leadId: string;
  workspaceId: string;
  reviewer: ReviewParticipant;
  author: ReviewParticipant;
  subject: string;
  text: string;
  first?: ReviewRole;
  reviewText?: string;
  head?: string;
  maxRounds?: 2 | 3;
};

export type ReviewStopReason =
  | "user-paused"
  | "authorization-changed"
  | "auto-turn-limit"
  | "lead-paused";

export function reviewLeadPause(
  lead: Pick<Lead, "paused" | "reason">,
): ReviewStopReason | undefined {
  if (!lead.paused || lead.reason === "usage-limit" || lead.reason === "auto-turn-limit") return;
  return lead.reason === "user-paused" || lead.reason === "authorization-changed"
    ? lead.reason
    : "lead-paused";
}

export type ReviewDelivery = {
  /** Stable for the step. Attempts change only after a verified not-dispatched receipt. */
  id: string;
  requestId: string;
  text: string;
  attempt: number;
  retryCount?: number;
  refusalReason?: string;
  status: "pending" | "dispatching" | "unknown" | "queued" | "running";
  nextAt: number;
  refusedAt?: number;
  queuedAt?: number;
  /** Start of the stall window, restarted when an execution hold clears. */
  runningAt?: number;
  /** Uncertainty begins when the claim is durably recorded, before any native input. */
  dispatchedAt?: number;
  /** Device scoped by the host when this attempt was claimed. */
  deviceId?: string;
};

export type ReviewConclusion = {
  round: number;
  role: ReviewRole;
  turnKey: string;
  result: "approve" | "changes" | "ready" | "fixed" | "escalate" | "head-changed" | "closed";
  head?: string;
  count?: number;
  ref?: string;
  note?: string;
};

export type ReviewFinish =
  | "approved"
  | "not-converged"
  | "cancelled"
  | "closed"
  | "head-changed"
  | "escalated"
  | "no-verdict"
  | "turn-failed"
  | "stopped"
  | "delivery-failed"
  | "delivery-unconfirmed"
  | "not-started"
  | "participant-removed"
  | "participant-limited"
  | "expired";

export type WorkerReview = {
  exchange: string;
  leadId: string;
  workspaceId: string;
  participants: Readonly<Record<ReviewRole, ReviewParticipant>>;
  subject: string;
  maxRounds: 2 | 3;
  reviewText?: string;
  head?: string;
  round: number;
  waitingFor: ReviewRole;
  revision: number;
  createdAt: number;
  updatedAt: number;
  conclusions: readonly ReviewConclusion[];
  briefShortened?: true;
  previousShortened?: true;
  delivery: ReviewDelivery;
  hold?: ReviewStopReason | "participant-usage-limit";
  /** Start of the current step's quota hold, even if a user pause takes display precedence. */
  quotaHeldAt?: number;
  finishedAt?: number;
  outcome?: ReviewFinish;
  /** Persisted with the closing transition. The report sink deduplicates by this ID. */
  terminalReport?: { id: string; text: string; urgent: boolean; delivered?: true };
};

export const REVIEW_STALL_MS = 30 * 60_000;
export const REVIEW_EXPIRY_MS = 24 * 60 * 60_000;

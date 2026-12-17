import { createHash, randomBytes } from "node:crypto";
import { sanitizeSessionText } from "../session-handoff";
import {
  bindWorkerReviewReply,
  formatWorkerReviewMessage,
  formatWorkerReviewReport,
  MAX_REVIEW_TASK,
  readWorkerReviewReply,
  type WorkerReviewReply,
  type WorkerReviewVerdict,
} from "./messages";
import type {
  ReviewDelivery,
  ReviewFinish,
  ReviewParticipant,
  ReviewRequest,
  ReviewRole,
  ReviewStopReason,
  WorkerReview,
} from "./model";

/** Receipt IDs include the lead namespace, even when two leads have the same exchange label. */
export function reviewRequestId(
  review: Pick<WorkerReview, "leadId" | "exchange">,
  role: ReviewRole,
  round: number,
  attempt = 0,
) {
  const digest = createHash("sha256")
    .update(JSON.stringify(["worker-review", review.leadId, review.exchange, role, round, attempt]))
    .digest();
  digest[6] = (digest[6]! & 0x0f) | 0x80;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = digest.toString("hex", 0, 16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function hasCurrentReviewAttempt(review: WorkerReview): boolean {
  const { id, requestId, attempt } = review.delivery;
  return (
    Number.isSafeInteger(attempt) &&
    attempt >= 0 &&
    id === reviewRequestId(review, review.waitingFor, review.round) &&
    requestId ===
      (attempt === 0 ? id : reviewRequestId(review, review.waitingFor, review.round, attempt))
  );
}

function messageFor(
  review: Pick<WorkerReview, "exchange" | "leadId" | "subject" | "head">,
  role: ReviewRole,
  round: number,
  now: number,
  text?: string,
  previous?: { verdict: WorkerReviewVerdict; reply: string },
): Pick<WorkerReview, "delivery" | "briefShortened" | "previousShortened"> {
  const id = reviewRequestId(review, role, round);
  const message = formatWorkerReviewMessage({
    exchange: review.exchange,
    subject: review.subject,
    head: review.head,
    role,
    round,
    text,
    previous,
  });
  const delivery: ReviewDelivery = {
    id,
    requestId: id,
    text: message.text,
    attempt: 0,
    status: "pending",
    nextAt: now,
  };
  return {
    delivery,
    ...(message.briefShortened && { briefShortened: true }),
    ...(message.previousShortened && { previousShortened: true }),
  };
}

export function isReviewParticipant(expected: ReviewParticipant, actual: ReviewParticipant) {
  return (
    actual.laneId === expected.laneId &&
    actual.sessionId === expected.sessionId &&
    actual.workspaceId === expected.workspaceId
  );
}

/** `members` comes from the current lead registration, not the tool input. */
export function createWorkerReview(
  request: ReviewRequest,
  members: readonly ReviewParticipant[],
  now: number,
  exchange = `x-${randomBytes(4).toString("hex")}`,
): WorkerReview {
  const { leadId, workspaceId, reviewer, author, subject, text, reviewText, head } = request;
  const { first = "reviewer", maxRounds = 3 } = request;
  const sanitizedSubject = sanitizeSessionText(subject.trim(), { value: 0 });
  if (
    !sanitizedSubject.trim() ||
    subject.length > 200 ||
    !text.trim() ||
    text.length > MAX_REVIEW_TASK ||
    (reviewText !== undefined && reviewText.length > MAX_REVIEW_TASK) ||
    (head !== undefined &&
      (!head.trim() ||
        head.length > 64 ||
        /[\p{Cc}\p{Zl}\p{Zp}]/u.test(head) ||
        sanitizeSessionText(head, { value: 0 }) !== head)) ||
    (first !== "author" && first !== "reviewer") ||
    (maxRounds !== 2 && maxRounds !== 3) ||
    !/^x-[a-f0-9]{8}$/.test(exchange)
  )
    throw new Error("invalid-worker-review");
  const sanitizedReviewText =
    first === "author" && reviewText ? sanitizeSessionText(reviewText, { value: 0 }) : undefined;
  if (sanitizedReviewText && sanitizedReviewText.length > MAX_REVIEW_TASK)
    throw new Error("invalid-worker-review");
  const currentReviewer = members.find((member) => isReviewParticipant(reviewer, member));
  const currentAuthor = members.find((member) => isReviewParticipant(author, member));
  if (
    !currentReviewer ||
    !currentAuthor ||
    reviewer.laneId === author.laneId ||
    reviewer.sessionId === author.sessionId
  )
    throw new Error("worker-review-participant-unavailable");

  const round = first === "author" ? 0 : 1;
  const identity = { leadId, exchange, subject: sanitizedSubject.slice(0, 200), head };
  return {
    ...identity,
    workspaceId,
    participants: { reviewer: { ...currentReviewer }, author: { ...currentAuthor } },
    ...(sanitizedReviewText ? { reviewText: sanitizedReviewText } : {}),
    maxRounds,
    waitingFor: first,
    round,
    revision: 0,
    createdAt: now,
    updatedAt: now,
    conclusions: [],
    ...messageFor(identity, first, round, now, text),
  };
}

type FinishOptions = {
  reply?: string;
  reason?: string;
  receivedHead?: string;
  ordinaryReport?: true;
};

export function quotaHoldStartedAt(review: WorkerReview): number | undefined {
  // Compatibility: A quota hold can predate its persisted start time.
  return (
    review.quotaHeldAt ?? (review.hold === "participant-usage-limit" ? review.updatedAt : undefined)
  );
}

export function holdForParticipantQuota(
  review: WorkerReview,
  now: number,
  delivery = review.delivery,
  pause?: ReviewStopReason,
): WorkerReview {
  const hold = pause ?? "participant-usage-limit";
  if (review.hold === hold && review.quotaHeldAt !== undefined && delivery === review.delivery)
    return review;
  return {
    ...review,
    hold,
    quotaHeldAt: quotaHoldStartedAt(review) ?? now,
    delivery,
    revision: review.revision + 1,
  };
}

export function finishWorkerReview(
  review: WorkerReview,
  outcome: ReviewFinish,
  now: number,
  options: FinishOptions = {},
): WorkerReview {
  if (review.finishedAt !== undefined) return review;
  const reviewer = review.participants.reviewer;
  const author = review.participants.author;
  const terminalReport =
    outcome === "cancelled" || options.ordinaryReport
      ? undefined
      : {
          id: reviewRequestId(review, "reviewer", -1),
          urgent: outcome === "escalated",
          text: formatWorkerReviewReport({
            reviewer: reviewer.label ?? reviewer.laneId,
            author: author.label ?? author.laneId,
            agent: reviewer.agent,
            subject: review.subject,
            outcome,
            rounds: review.round,
            head: review.head,
            receivedHead: options.receivedHead,
            verdicts: review.conclusions,
            reply: options.reply,
            reason: options.reason,
            briefShortened: review.briefShortened,
            previousShortened: review.previousShortened,
          }),
        };
  return {
    ...review,
    delivery: { ...review.delivery, text: "" },
    reviewText: undefined,
    hold: undefined,
    quotaHeldAt: undefined,
    revision: review.revision + 1,
    updatedAt: now,
    finishedAt: now,
    outcome,
    terminalReport,
  };
}

export function observeWorkerReviewStart(
  review: WorkerReview,
  laneId: string,
  requestId: string,
  now: number,
  continuation = false,
): WorkerReview {
  if (
    review.finishedAt !== undefined ||
    review.participants[review.waitingFor].laneId !== laneId ||
    (continuation
      ? review.delivery.status !== "running" || quotaHoldStartedAt(review) === undefined
      : review.delivery.requestId !== requestId ||
        review.delivery.status === "pending" ||
        review.delivery.status === "running")
  )
    return review;
  return {
    ...review,
    revision: review.revision + 1,
    updatedAt: now,
    hold: review.hold === "participant-usage-limit" ? undefined : review.hold,
    quotaHeldAt: undefined,
    delivery: { ...review.delivery, status: "running", runningAt: now, text: "" },
  };
}

export type ReviewTurnEnd = {
  laneId: string;
  turnKey: string;
  requestIds: readonly string[];
  status: "completed" | "failed" | "stopped";
  reply: string;
  parsed?: WorkerReviewReply;
  alsoDirectTask?: boolean;
};

export type ReviewTurnTransition = {
  review: WorkerReview;
  report: "ordinary" | "suppress" | "annotate";
  observation: "advanced" | "finished" | "unrelated" | "duplicate" | "late";
};

function matchesReviewHead(expected: string, received: string | undefined): boolean {
  if (expected === received) return true;
  if (!received || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(received)) return false;
  const pin = expected.toLowerCase();
  const hash = received.toLowerCase();
  return /^[0-9a-f]{7,39}$/.test(pin) ? hash.startsWith(pin) : hash === pin;
}

/** The adapter writes the conclusion and the next message together, before dispatching it. */
export function observeWorkerReviewEnd(
  review: WorkerReview,
  turn: ReviewTurnEnd,
  now: number,
): ReviewTurnTransition {
  const role = review.waitingFor;
  const { exchange, round } = review;
  const unchanged = (observation: "unrelated" | "duplicate" | "late"): ReviewTurnTransition => ({
    review,
    observation,
    report: observation === "unrelated" || turn.alsoDirectTask ? "ordinary" : "suppress",
  });
  if (
    review.conclusions.some(
      (item) =>
        item.turnKey === turn.turnKey && review.participants[item.role].laneId === turn.laneId,
    )
  )
    return unchanged("duplicate");
  if (review.finishedAt !== undefined) return unchanged("unrelated");
  const fromAuthor = review.participants.author.laneId === turn.laneId;
  if (!fromAuthor && review.participants.reviewer.laneId !== turn.laneId)
    return unchanged("unrelated");
  const replyBlock =
    turn.status === "completed" ? (turn.parsed ?? readWorkerReviewReply(turn.reply)) : undefined;
  const block = replyBlock?.verdict;
  if (block?.exchange === exchange) {
    if (block.round < round) return unchanged("late");
    const sender = fromAuthor ? "author" : "reviewer";
    if (review.conclusions.some((item) => item.role === sender && item.round === block.round))
      return unchanged("duplicate");
  }
  if (review.participants[role].laneId !== turn.laneId || review.delivery.status === "pending")
    return unchanged("unrelated");
  const connected = turn.requestIds.includes(review.delivery.requestId);
  const requiresHead =
    role === "reviewer" &&
    review.head !== undefined &&
    (block?.result === "approve" || block?.result === "changes");
  const parsed =
    requiresHead && !block?.head
      ? undefined
      : bindWorkerReviewReply(replyBlock, { exchange, round, role });
  if (!connected && !parsed) return unchanged("unrelated");

  const finished = (
    next: WorkerReview,
    outcome: ReviewFinish,
    options?: FinishOptions,
  ): ReviewTurnTransition => ({
    review: finishWorkerReview(next, outcome, now, options),
    report: options?.ordinaryReport ? "annotate" : turn.alsoDirectTask ? "ordinary" : "suppress",
    observation: "finished",
  });
  if (turn.status === "failed") return finished(review, "turn-failed", { ordinaryReport: true });
  if (turn.status === "stopped") return finished(review, "stopped", { ordinaryReport: true });
  if (!parsed) return finished(review, "no-verdict", { ordinaryReport: true });

  const { verdict, reply } = parsed;
  const { result, head, count, ref, note, reason } = verdict;
  const next = {
    ...review,
    conclusions: [
      ...review.conclusions,
      { round, role, turnKey: turn.turnKey, result, head, count, ref, note },
    ],
  };
  if (result === "closed") return finished(next, "closed", { reply });
  if (result === "escalate") return finished(next, "escalated", { reply, reason });
  if (
    result === "head-changed" ||
    (role === "reviewer" && review.head !== undefined && !matchesReviewHead(review.head, head))
  )
    return finished(next, "head-changed", { reply, receivedHead: head });
  if (result === "approve")
    return finished({ ...next, head: head ?? next.head }, "approved", { reply });
  if (result === "changes" && round === review.maxRounds)
    return finished(next, "not-converged", { reply });

  const waitingFor = role === "reviewer" ? "author" : "reviewer";
  const nextRound = role === "author" ? round + 1 : round;
  const withHead = { ...next, head: head ?? review.head };
  return {
    review: {
      ...withHead,
      revision: review.revision + 1,
      updatedAt: now,
      waitingFor,
      round: nextRound,
      reviewText: undefined,
      hold: review.hold === "participant-usage-limit" ? undefined : review.hold,
      quotaHeldAt: undefined,
      ...messageFor(
        withHead,
        waitingFor,
        nextRound,
        now,
        round === 0 ? review.reviewText : undefined,
        { verdict, reply },
      ),
    },
    report: turn.alsoDirectTask ? "ordinary" : "suppress",
    observation: "advanced",
  };
}

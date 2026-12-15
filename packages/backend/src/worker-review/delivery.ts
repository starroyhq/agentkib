import { parseRemoteErrorCode, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { DatabaseSync } from "node:sqlite";
import { withWorkerReviewSendTrace } from "../control-delivery-trace";
import { reportRetryDelay } from "../report-delivery";
import type { WorkerReviewLedger } from "./ledger";
import {
  REVIEW_EXPIRY_MS,
  REVIEW_STALL_MS,
  type ReviewDelivery,
  type ReviewFinish,
  type ReviewParticipant,
  type ReviewStopReason,
  type WorkerReview,
} from "./model";
import {
  finishWorkerReview,
  hasCurrentReviewAttempt,
  holdForParticipantQuota,
  quotaHoldStartedAt,
  reviewRequestId,
} from "./state";

export type ReviewPreflight =
  | {
      state: "ready";
      busy: boolean;
      idle?: true;
      deviceId?: string;
      pause?: ReviewStopReason | "lead-usage-limit";
    }
  | { state: "removed" | "waiting-limit" }
  | { state: "refused"; reason: string };

export type ReviewDispatch =
  | { outcome: "accepted" | "unknown" }
  | { outcome: "not-dispatched"; reason: string };

type ConfirmReceipt = (db: DatabaseSync) => boolean;
export type ReviewReceipt = (
  | { status: "missing" | "pending" | "accepted" | "unconfirmed" | "blocked" }
  | { status: "not-dispatched"; reason: string }
) & { confirm?: ConfirmReceipt };

type ReviewReport = NonNullable<WorkerReview["terminalReport"]>;
type ReviewStore = Pick<WorkerReviewLedger, "active" | "replace" | "unreported" | "prune">;

export type ReviewDeliveryOptions = {
  /** Check both pinned participants against the lead's current membership and authorization. */
  preflight(review: WorkerReview, participant: ReviewParticipant): Promise<ReviewPreflight>;
  /** Revalidate admission before the native write, including after async permission checks. */
  dispatch(
    review: WorkerReview,
    participant: ReviewParticipant,
    placement: "send" | "queue",
  ): Promise<ReviewDispatch>;
  /** Match the exact attempt. `blocked` means the original authority or attempt no longer holds. */
  readReceipt(review: WorkerReview, participant: ReviewParticipant): Promise<ReviewReceipt>;
  /** Enqueue using report.id as the idempotency key, including across host generations. */
  report(review: WorkerReview, report: ReviewReport): Promise<void>;
  now?(): number;
};

const fixedRefusal = (reason: string) =>
  parseRemoteErrorCode(reason) ?? REMOTE_ERROR_CODES.workerActionFailed;

/** Delivery attempts and terminal reports are committed before their external effects. */
export class WorkerReviewDeliveryPump {
  #pending?: Promise<void>;
  #wake = false;
  #nextPruneAt = 0;

  constructor(
    private readonly store: ReviewStore,
    private readonly options: ReviewDeliveryOptions,
  ) {}

  run(): Promise<void> {
    this.#wake = true;
    this.#pending ??= Promise.resolve()
      .then(async () => {
        while (this.#wake) {
          this.#wake = false;
          await this.#drain();
        }
      })
      .finally(() => {
        this.#pending = undefined;
      });
    return this.#pending;
  }

  #now() {
    return this.options.now?.() ?? Date.now();
  }

  async #drain() {
    for (const review of this.store.active()) {
      if (review.delivery.status === "pending")
        await withWorkerReviewSendTrace(review.delivery.requestId, () => this.#advance(review));
      else await this.#advance(review);
    }
    for (const review of this.store.unreported()) {
      const report = review.terminalReport;
      if (!report || report.delivered) continue;
      try {
        await this.options.report(review, report);
      } catch {
        // The sink may have committed before losing its response. Retry the very same ID.
        continue;
      }
      this.store.replace(review, {
        ...review,
        revision: review.revision + 1,
        terminalReport: { ...report, delivered: true },
      });
    }
    const now = this.#now();
    if (now >= this.#nextPruneAt) {
      this.store.prune(now);
      this.#nextPruneAt = now + 60 * 60_000;
    }
  }

  async #advance(review: WorkerReview) {
    if (!hasCurrentReviewAttempt(review)) return;
    const participant = review.participants[review.waitingFor];
    const { delivery: original } = review;
    const now = this.#now();
    const expiresAt = review.updatedAt + REVIEW_EXPIRY_MS;
    const uncertain = original.status === "dispatching" || original.status === "unknown";
    if (uncertain) {
      // Older dispatch claims may only have the timestamp of the last state transition.
      const deadline = Math.min(
        expiresAt,
        (original.dispatchedAt ?? review.updatedAt) + REVIEW_STALL_MS,
      );
      if (Math.min(original.nextAt, deadline) <= now)
        await this.#reconcile(review, participant, deadline);
      return;
    }
    const quotaHeld = quotaHoldStartedAt(review) !== undefined;
    if (!quotaHeld && expiresAt <= now) return this.#finish(review, "expired");
    if (original.status === "pending" && original.nextAt > now) return;
    let gate: ReviewPreflight;
    try {
      gate = await this.options.preflight(review, participant);
    } catch {
      if (!quotaHeld && original.status === "pending") this.#defer(review, original);
      return;
    }
    if (gate.state === "removed") return this.#finish(review, "participant-removed");
    if (
      gate.state === "waiting-limit" ||
      (gate.state === "refused" && gate.reason === REMOTE_ERROR_CODES.workerUsageLimited)
    )
      return this.#holdQuota(review);
    if (gate.state === "ready" && gate.pause !== undefined && gate.pause !== "lead-usage-limit")
      return this.#hold(review, gate.pause);
    if (gate.state === "refused") {
      if (!quotaHeld && original.status === "pending") this.#refuse(review, gate.reason, false);
      return;
    }
    if (gate.state !== "ready") return;
    const resumed = this.#replaceHold(review, undefined);
    if (!resumed) return;
    review = resumed;
    const { delivery } = review;
    if (review.updatedAt + REVIEW_EXPIRY_MS <= now) return this.#finish(review, "expired");
    if (
      delivery.status === "queued" &&
      !gate.busy &&
      now - (delivery.queuedAt ?? now) >= REVIEW_STALL_MS
    )
      return this.#finish(review, "not-started");
    if (delivery.status === "running") {
      // The start transition also stamped updatedAt before runningAt was recorded.
      const runningAt = review.delivery.runningAt ?? review.updatedAt;
      if (gate.idle && now - runningAt >= REVIEW_STALL_MS) this.#finish(review, "no-verdict");
      return;
    }
    if (delivery.status !== "pending") return;
    if (delivery.refusedAt !== undefined && now - delivery.refusedAt >= REVIEW_STALL_MS)
      return this.#finish(review, "delivery-failed", delivery.refusalReason);
    const dispatchedAt = this.#now();
    const claim: WorkerReview = {
      ...review,
      revision: review.revision + 1,
      updatedAt: delivery.refusedAt === undefined ? dispatchedAt : review.updatedAt,
      delivery: { ...delivery, status: "dispatching", dispatchedAt, deviceId: gate.deviceId },
    };
    if (!this.store.replace(review, claim)) return;
    let result: ReviewDispatch;
    try {
      result = await this.options.dispatch(claim, participant, gate.busy ? "queue" : "send");
    } catch {
      result = { outcome: "unknown" };
    }
    if (result.outcome === "accepted") return this.#accept(claim);
    if (result.outcome !== "not-dispatched")
      return this.#defer(claim, { ...claim.delivery, status: "unknown" });
    const receipt = await this.#readReceipt(claim, participant);
    if (receipt.status === "blocked") return;
    if (receipt.status === "accepted") return this.#accept(claim, receipt.confirm);
    if (receipt.status === "unconfirmed")
      return this.#finish(claim, "delivery-unconfirmed", undefined, receipt.confirm);
    if (receipt.status === "pending")
      return this.#defer(claim, { ...claim.delivery, status: "unknown" });
    const verified = receipt.status === "not-dispatched";
    this.#refuse(claim, verified ? receipt.reason : result.reason, verified, receipt.confirm);
  }

  async #readReceipt(review: WorkerReview, participant: ReviewParticipant): Promise<ReviewReceipt> {
    try {
      return await this.options.readReceipt(review, participant);
    } catch {
      return { status: "pending" } as const;
    }
  }

  async #reconcile(review: WorkerReview, participant: ReviewParticipant, deadline: number) {
    const receipt = await this.#readReceipt(review, participant);
    if (receipt.status === "blocked") return;
    if (receipt.status === "accepted") return this.#accept(review, receipt.confirm);
    if (receipt.status === "not-dispatched")
      return this.#refuse(review, receipt.reason, true, receipt.confirm);
    if (receipt.status === "unconfirmed" || this.#now() >= deadline)
      return this.#finish(review, "delivery-unconfirmed", undefined, receipt.confirm);
    this.#defer(review, { ...review.delivery, status: "unknown" });
  }

  #accept(review: WorkerReview, confirm?: ConfirmReceipt) {
    const now = this.#now();
    this.#replaceDelivery(
      review,
      {
        ...review.delivery,
        status: "queued",
        queuedAt: now,
        refusedAt: undefined,
        refusalReason: undefined,
        text: "",
      },
      now,
      confirm,
    );
  }

  #refuse(review: WorkerReview, reason: string, verified: boolean, confirm?: ConfirmReceipt) {
    const now = this.#now();
    const refusalReason = fixedRefusal(reason);
    const attempt = review.delivery.attempt + (verified ? 1 : 0);
    const pending: ReviewDelivery = {
      ...review.delivery,
      status: "pending",
      dispatchedAt: undefined,
      attempt,
      requestId: verified
        ? reviewRequestId(review, review.waitingFor, review.round, attempt)
        : review.delivery.requestId,
      refusalReason,
    };
    if (refusalReason === REMOTE_ERROR_CODES.workerUsageLimited)
      return this.#holdQuota(review, { ...pending, nextAt: now + reportRetryDelay(1) }, confirm);
    const refusedAt = pending.refusedAt ?? now;
    if (now - refusedAt >= REVIEW_STALL_MS)
      return this.#finish(review, "delivery-failed", refusalReason, confirm);
    this.#defer(review, { ...pending, refusedAt }, confirm);
  }

  #defer(review: WorkerReview, delivery: ReviewDelivery, confirm?: ConfirmReceipt) {
    const retryCount = (delivery.retryCount ?? 0) + 1;
    const nextAt = this.#now() + reportRetryDelay(retryCount);
    this.#replaceDelivery(
      review,
      {
        ...delivery,
        retryCount,
        nextAt:
          delivery.status === "pending" && delivery.refusedAt !== undefined
            ? Math.min(nextAt, delivery.refusedAt + REVIEW_STALL_MS)
            : nextAt,
      },
      review.updatedAt,
      confirm,
    );
  }

  #replaceDelivery(
    review: WorkerReview,
    delivery: ReviewDelivery,
    updatedAt = review.updatedAt,
    confirm?: ConfirmReceipt,
  ) {
    this.store.replace(
      review,
      { ...review, revision: review.revision + 1, delivery, updatedAt },
      confirm,
    );
  }

  #hold(review: WorkerReview, hold: NonNullable<WorkerReview["hold"]>) {
    this.#replaceHold(review, hold);
  }

  #holdQuota(review: WorkerReview, delivery?: ReviewDelivery, confirm?: ConfirmReceipt) {
    const next = holdForParticipantQuota(review, this.#now(), delivery);
    if (next !== review) this.store.replace(review, next, confirm);
  }

  #replaceHold(review: WorkerReview, hold: WorkerReview["hold"]) {
    const quotaHeldAt = quotaHoldStartedAt(review);
    if (hold === review.hold && (hold !== undefined || quotaHeldAt === undefined)) return review;
    const now = this.#now();
    const released = hold === undefined && quotaHeldAt !== undefined;
    const extend = (time: number) =>
      time + (released ? Math.max(0, now - Math.max(time, quotaHeldAt)) : 0);
    const { queuedAt, refusedAt } = review.delivery;
    const delivery =
      hold !== undefined
        ? review.delivery
        : {
            ...review.delivery,
            ...(review.delivery.status === "running" && { runningAt: now }),
            ...(queuedAt !== undefined && { queuedAt: extend(queuedAt) }),
            ...(refusedAt !== undefined && { refusedAt: extend(refusedAt) }),
            ...(review.delivery.refusalReason === REMOTE_ERROR_CODES.workerUsageLimited && {
              refusalReason: undefined,
            }),
          };
    const next = {
      ...review,
      delivery,
      hold,
      quotaHeldAt: hold === undefined ? undefined : quotaHeldAt,
      updatedAt: extend(review.updatedAt),
      revision: review.revision + 1,
    };
    return this.store.replace(review, next) ? next : undefined;
  }

  #finish(review: WorkerReview, outcome: ReviewFinish, reason?: string, confirm?: ConfirmReceipt) {
    const next = finishWorkerReview(review, outcome, this.#now(), { reason });
    if (outcome === "delivery-failed" && reason) next.delivery.refusalReason = fixedRefusal(reason);
    this.store.replace(review, next, confirm);
  }
}

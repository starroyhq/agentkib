import { parseRemoteErrorCode, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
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
import { finishWorkerReview, reviewRequestId } from "./state";

export type ReviewPreflight =
  | {
      state: "ready";
      busy: boolean;
      idle?: true;
      deviceId?: string;
      pause?: ReviewStopReason | "lead-usage-limit";
    }
  | { state: "removed" | "limited" | "waiting-limit" }
  | { state: "refused"; reason: string };

export type ReviewDispatch =
  | { outcome: "accepted" | "unknown" }
  | { outcome: "not-dispatched"; reason: string };

export type ReviewReceipt =
  | { status: "missing" | "pending" | "accepted" | "unconfirmed" }
  | { status: "not-dispatched"; reason: string };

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
  /** Match the exact request, device and session. `unconfirmed` means reconciliation retired it. */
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
    for (const review of this.store.active()) await this.#advance(review);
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
    const participant = review.participants[review.waitingFor];
    const delivery = review.delivery;
    const now = this.#now();
    const expiresAt = review.updatedAt + REVIEW_EXPIRY_MS;
    const uncertain = delivery.status === "dispatching" || delivery.status === "unknown";
    if (uncertain) {
      // Older dispatch claims may only have the timestamp of the last state transition.
      const deadline = Math.min(
        expiresAt,
        (delivery.dispatchedAt ?? review.updatedAt) + REVIEW_STALL_MS,
      );
      if (Math.min(delivery.nextAt, deadline) <= now)
        await this.#reconcile(review, participant, deadline);
      return;
    }
    if (expiresAt <= now) return this.#finish(review, "expired");
    if (delivery.status === "pending" && delivery.nextAt > now) return;
    let gate: ReviewPreflight;
    try {
      gate = await this.options.preflight(review, participant);
    } catch {
      if (delivery.status === "pending") this.#defer(review, delivery);
      return;
    }
    if (gate.state === "removed") return this.#finish(review, "participant-removed");
    if (gate.state === "limited") return this.#finish(review, "participant-limited");
    if (gate.state === "waiting-limit") return this.#hold(review, "participant-usage-limit");
    if (gate.state === "ready" && gate.pause !== undefined && gate.pause !== "lead-usage-limit")
      return this.#hold(review, gate.pause);
    if (gate.state === "refused") {
      if (delivery.status === "pending") this.#refuse(review, gate.reason, false);
      return;
    }
    if (gate.state !== "ready") return;
    const resumed = this.#replaceHold(review, undefined);
    if (!resumed) return;
    review = resumed;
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
    if (receipt.status === "accepted") return this.#accept(claim);
    if (receipt.status === "unconfirmed") return this.#finish(claim, "delivery-unconfirmed");
    if (receipt.status === "pending")
      return this.#defer(claim, { ...claim.delivery, status: "unknown" });
    const verified = receipt.status === "not-dispatched";
    this.#refuse(claim, verified ? receipt.reason : result.reason, verified);
  }

  async #readReceipt(review: WorkerReview, participant: ReviewParticipant) {
    try {
      return await this.options.readReceipt(review, participant);
    } catch {
      return { status: "pending" } as const;
    }
  }

  async #reconcile(review: WorkerReview, participant: ReviewParticipant, deadline: number) {
    const receipt = await this.#readReceipt(review, participant);
    if (receipt.status === "accepted") return this.#accept(review);
    if (receipt.status === "not-dispatched") return this.#refuse(review, receipt.reason, true);
    if (receipt.status === "unconfirmed" || this.#now() >= deadline)
      return this.#finish(review, "delivery-unconfirmed");
    this.#defer(review, { ...review.delivery, status: "unknown" });
  }

  #accept(review: WorkerReview) {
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
    );
  }

  #refuse(review: WorkerReview, reason: string, verified: boolean) {
    const now = this.#now();
    const refusalReason = fixedRefusal(reason);
    const refusedAt = review.delivery.refusedAt ?? now;
    if (now - refusedAt >= REVIEW_STALL_MS)
      return this.#finish(review, "delivery-failed", refusalReason);
    const attempt = review.delivery.attempt + (verified ? 1 : 0);
    this.#defer(review, {
      ...review.delivery,
      status: "pending",
      dispatchedAt: undefined,
      attempt,
      requestId: verified
        ? reviewRequestId(review, review.waitingFor, review.round, attempt)
        : review.delivery.requestId,
      refusedAt,
      refusalReason,
    });
  }

  #defer(review: WorkerReview, delivery: ReviewDelivery) {
    const retryCount = (delivery.retryCount ?? 0) + 1;
    const nextAt = this.#now() + reportRetryDelay(retryCount);
    this.#replaceDelivery(review, {
      ...delivery,
      retryCount,
      nextAt:
        delivery.status === "pending" && delivery.refusedAt !== undefined
          ? Math.min(nextAt, delivery.refusedAt + REVIEW_STALL_MS)
          : nextAt,
    });
  }

  #replaceDelivery(review: WorkerReview, delivery: ReviewDelivery, updatedAt = review.updatedAt) {
    this.store.replace(review, { ...review, revision: review.revision + 1, delivery, updatedAt });
  }

  #hold(review: WorkerReview, hold: NonNullable<WorkerReview["hold"]>) {
    this.#replaceHold(review, hold);
  }

  #replaceHold(review: WorkerReview, hold: WorkerReview["hold"]) {
    if (hold === review.hold) return review;
    const delivery =
      hold === undefined && review.delivery.status === "running"
        ? { ...review.delivery, runningAt: this.#now() }
        : review.delivery;
    const next = { ...review, delivery, hold, revision: review.revision + 1 };
    return this.store.replace(review, next) ? next : undefined;
  }

  #finish(review: WorkerReview, outcome: ReviewFinish, reason?: string) {
    const next = finishWorkerReview(review, outcome, this.#now(), { reason });
    if (outcome === "delivery-failed" && reason) next.delivery.refusalReason = fixedRefusal(reason);
    this.store.replace(review, next);
  }
}

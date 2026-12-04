// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  WorkerReviewDeliveryPump,
  type ReviewDeliveryOptions,
} from "../../../packages/backend/src/worker-review/delivery";
import {
  REVIEW_EXPIRY_MS,
  REVIEW_STALL_MS,
  type WorkerReview,
} from "../../../packages/backend/src/worker-review/model";
import {
  createWorkerReview,
  finishWorkerReview,
  holdForParticipantQuota,
  observeWorkerReviewEnd,
  observeWorkerReviewStart,
  reviewRequestId,
} from "../../../packages/backend/src/worker-review/state";

const author = { laneId: "writer", sessionId: "session-a", workspaceId: "workspace" };
const reviewer = { laneId: "reviewer", sessionId: "session-b", workspaceId: "workspace" };
const now = 100;
const firstReview = () =>
  createWorkerReview(
    {
      leadId: "lead",
      workspaceId: "workspace",
      author,
      reviewer,
      subject: "fixture",
      text: "review this",
    },
    [author, reviewer],
    now,
    "x-00000000",
  );

function fixture(initial = firstReview()) {
  let latest = structuredClone(initial);
  let time = now;
  const store = {
    active: () => (latest.finishedAt === undefined ? [structuredClone(latest)] : []),
    unreported: () =>
      latest.terminalReport && !latest.terminalReport.delivered ? [structuredClone(latest)] : [],
    prune: vi.fn(),
    replace: (previous: WorkerReview, next: WorkerReview) => {
      if (previous.revision !== latest.revision || next.revision !== latest.revision + 1)
        return false;
      latest = structuredClone(next);
      return true;
    },
  };
  const options = {
    preflight: vi
      .fn<ReviewDeliveryOptions["preflight"]>()
      .mockResolvedValue({ state: "ready", busy: false }),
    dispatch: vi.fn<ReviewDeliveryOptions["dispatch"]>().mockResolvedValue({ outcome: "accepted" }),
    readReceipt: vi
      .fn<ReviewDeliveryOptions["readReceipt"]>()
      .mockResolvedValue({ status: "missing" }),
    report: vi.fn<ReviewDeliveryOptions["report"]>().mockResolvedValue(undefined),
    now: () => time,
  };
  const complete = (turnKey: string, verdict: Record<string, unknown>) => {
    const current = structuredClone(latest);
    const block = JSON.stringify({ exchange: current.exchange, round: current.round, ...verdict });
    const result = observeWorkerReviewEnd(
      current,
      {
        laneId: current.participants[current.waitingFor].laneId,
        turnKey,
        requestIds: [current.delivery.requestId],
        status: "completed",
        reply: `Review reply\n\n\`\`\`agentkib\n${block}\n\`\`\``,
      },
      time,
    );
    expect(store.replace(current, result.review)).toBe(true);
    return result;
  };
  return {
    store,
    options,
    complete,
    start: () => new WorkerReviewDeliveryPump(store, options),
    advance: (ms: number) => (time += ms),
    current: () => structuredClone(latest),
  };
}

describe("Worker review delivery", () => {
  it("persists the claim before sending a pending step recovered after restart", async () => {
    const initial = firstReview();
    const f = fixture(initial);
    f.options.preflight.mockResolvedValue({ state: "ready", busy: true });
    f.options.dispatch.mockImplementation(async (claimed) => {
      expect(f.current()).toEqual(claimed);
      expect(claimed.delivery).toMatchObject({
        status: "dispatching",
        requestId: initial.delivery.id,
      });
      return { outcome: "accepted" };
    });

    const pump = f.start();
    await Promise.all([pump.run(), pump.run()]);
    expect(f.options.dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      reviewer,
      "queue",
    );
    expect(f.current().delivery.status).toBe("queued");
    await f.start().run();
    expect(f.options.dispatch).toHaveBeenCalledTimes(1);
  });

  it.each(["user-paused", "authorization-changed", "auto-turn-limit"] as const)(
    "records an in-flight verdict while %s and dispatches the saved follow-up once after resuming",
    async (pause) => {
      const f = fixture();
      const pump = f.start();
      await pump.run();
      const queued = f.current();
      const running = observeWorkerReviewStart(queued, reviewer.laneId, queued.delivery.id, now);
      expect(f.store.replace(queued, running)).toBe(true);

      f.options.preflight.mockResolvedValue({ state: "ready", busy: false, pause });
      await pump.run();
      expect(f.current().hold).toBe(pause);
      const result = f.complete("review-during-pause", {
        result: "changes",
        count: 1,
        head: "original-head",
      });
      expect(result).toMatchObject({ observation: "advanced", report: "suppress" });
      await pump.run();
      expect(f.current()).toMatchObject({
        hold: pause,
        waitingFor: "author",
        conclusions: [{ result: "changes", count: 1 }],
        delivery: { requestId: result.review.delivery.id, status: "pending" },
      });
      expect(f.options.dispatch).toHaveBeenCalledTimes(1);
      expect(f.options.report).not.toHaveBeenCalled();

      f.options.preflight.mockResolvedValue({
        state: "ready",
        busy: false,
        pause: "lead-usage-limit",
      });
      await pump.run();
      await pump.run();
      expect(f.current().hold).toBeUndefined();
      expect(
        f.options.dispatch.mock.calls.map(([review, participant, placement]) => [
          review.delivery.requestId,
          participant.laneId,
          placement,
        ]),
      ).toEqual([
        [queued.delivery.id, reviewer.laneId, "send"],
        [result.review.delivery.id, author.laneId, "send"],
      ]);

      expect(f.complete("author-fix", { result: "fixed", head: "fixed-head" }).report).toBe(
        "suppress",
      );
      await pump.run();
      expect(f.options.dispatch.mock.calls[2]).toEqual([
        expect.objectContaining({ waitingFor: "reviewer", round: 2, head: "fixed-head" }),
        reviewer,
        "send",
      ]);
      expect(f.options.report).not.toHaveBeenCalled();
      f.complete("review-approval", { result: "approve", head: "fixed-head" });
      await pump.run();
      await pump.run();
      expect(f.options.report).toHaveBeenCalledTimes(1);
      expect(f.current()).toMatchObject({
        outcome: "approved",
        terminalReport: { delivered: true },
      });
    },
  );

  it("does not record an acceptance over a native start that occurred during dispatch", async () => {
    const f = fixture();
    f.options.dispatch.mockImplementation(async (claimed) => {
      const started = observeWorkerReviewStart(
        claimed,
        reviewer.laneId,
        claimed.delivery.requestId,
        now + 1,
      );
      expect(f.store.replace(claimed, started)).toBe(true);
      return { outcome: "accepted" };
    });
    await f.start().run();
    expect(f.current().delivery.status).toBe("running");
  });

  it("checks the original receipt when another pump runs while the claim is in flight", async () => {
    const initial = firstReview();
    const f = fixture(initial);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<{ outcome: "unknown" }>();
    f.options.dispatch.mockImplementationOnce(async () => {
      entered.resolve();
      return release.promise;
    });
    const dispatching = f.start().run();
    await entered.promise;
    const claim = f.current();
    expect(claim.delivery.status).toBe("dispatching");
    try {
      await f.start().run();
      expect(f.options.readReceipt).toHaveBeenCalledExactlyOnceWith(claim, reviewer);
      expect(f.options.dispatch).toHaveBeenCalledTimes(1);
      expect(f.current().delivery.status).toBe("unknown");
    } finally {
      release.resolve({ outcome: "unknown" });
      await dispatching;
    }

    f.options.readReceipt.mockResolvedValue({ status: "accepted" });
    f.advance(29 * 60_000);
    await f.start().run();
    expect(f.options.dispatch).toHaveBeenCalledTimes(1);
    expect(f.current().delivery).toMatchObject({
      requestId: initial.delivery.id,
      status: "queued",
    });
  });

  it.each(["missing", "pending"] as const)(
    "ends an unknown delivery with a %s receipt at the dispatch deadline",
    async (status) => {
      const f = fixture();
      f.options.dispatch.mockResolvedValue({ outcome: "unknown" });
      f.options.readReceipt.mockResolvedValue({ status });
      const pump = f.start();
      await pump.run();
      f.advance(REVIEW_STALL_MS - 1);
      await pump.run();
      expect(f.current().delivery).toMatchObject({ status: "unknown", dispatchedAt: now });
      expect(f.current().finishedAt).toBeUndefined();
      expect(f.current().delivery.nextAt).toBeGreaterThan(now + REVIEW_STALL_MS);

      f.advance(1);
      await pump.run();
      await pump.run();
      expect(f.options.dispatch).toHaveBeenCalledTimes(1);
      expect(f.options.readReceipt).toHaveBeenCalledTimes(2);
      expect(f.options.report).toHaveBeenCalledTimes(1);
      expect(f.current()).toMatchObject({
        outcome: "delivery-unconfirmed",
        terminalReport: { delivered: true },
      });
    },
  );

  it("continues an unknown delivery upon observing the original native start without resending", async () => {
    const f = fixture();
    const pump = f.start();
    f.options.dispatch.mockResolvedValue({ outcome: "unknown" });
    await pump.run();
    f.advance(20_000);
    await pump.run();
    const unknown = f.current();
    const requestId = unknown.delivery.requestId;
    expect(unknown.delivery.status).toBe("unknown");
    expect(f.options.readReceipt).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ delivery: expect.objectContaining({ requestId }) }),
      reviewer,
    );
    expect(observeWorkerReviewStart(unknown, reviewer.laneId, "unrelated", now + 20_000)).toBe(
      unknown,
    );
    const running = observeWorkerReviewStart(unknown, reviewer.laneId, requestId, now + 20_000);
    expect(f.store.replace(unknown, running)).toBe(true);
    f.complete("review-started-after-timeout", { result: "approve" });
    await pump.run();
    await pump.run();
    expect(f.options.dispatch).toHaveBeenCalledTimes(1);
    expect(f.options.report).toHaveBeenCalledTimes(1);
    expect(f.current()).toMatchObject({ outcome: "approved", terminalReport: { delivered: true } });
  });

  it("waits for a pending receipt even when the dispatch response said not dispatched", async () => {
    const f = fixture();
    f.options.dispatch.mockResolvedValue({ outcome: "not-dispatched", reason: "worker-running" });
    f.options.readReceipt.mockResolvedValue({ status: "pending" });
    const pump = f.start();
    await pump.run();
    expect(f.current().delivery.status).toBe("unknown");
    f.advance(20_000);
    await pump.run();
    expect(f.options.dispatch).toHaveBeenCalledTimes(1);
    expect(f.options.readReceipt).toHaveBeenCalledTimes(2);
  });

  it("backs off a known refusal and changes attempt IDs only with a matching durable receipt", async () => {
    const initial = firstReview();
    const f = fixture(initial);
    const refusal = { outcome: "not-dispatched", reason: "worker-running" } as const;
    f.options.dispatch.mockResolvedValueOnce(refusal).mockResolvedValueOnce(refusal);
    f.options.readReceipt.mockResolvedValueOnce({ status: "missing" }).mockResolvedValueOnce({
      status: "not-dispatched",
      reason: "worker-running",
    });
    const pump = f.start();
    await pump.run();
    expect(f.current().delivery).toMatchObject({
      requestId: initial.delivery.id,
      attempt: 0,
      nextAt: now + 20_000,
    });
    f.advance(19_999);
    await pump.run();
    expect(f.options.dispatch).toHaveBeenCalledTimes(1);

    f.advance(1);
    await pump.run();
    expect(f.options.dispatch.mock.calls[1]?.[0].delivery.requestId).toBe(initial.delivery.id);
    const retryId = reviewRequestId(initial, "reviewer", initial.round, 1);
    expect(f.current().delivery).toMatchObject({
      id: initial.delivery.id,
      requestId: retryId,
      attempt: 1,
      nextAt: now + 60_000,
    });
    f.advance(40_000);
    await pump.run();
    expect(f.options.dispatch.mock.calls[2]?.[0].delivery.requestId).toBe(retryId);
    expect(f.current().delivery.status).toBe("queued");
  });

  it("ends a repeatedly refused delivery at the 30-minute deadline", async () => {
    const f = fixture();
    f.options.dispatch.mockResolvedValue({ outcome: "not-dispatched", reason: "worker-running" });
    await f.start().run();
    f.advance(REVIEW_STALL_MS);
    await f.start().run();
    expect(f.options.dispatch).toHaveBeenCalledTimes(1);
    expect(f.current().outcome).toBe("delivery-failed");
    expect(f.current().terminalReport?.text).toContain("worker-running");
  });

  it("never resends after an exception and retries an uncertain terminal report with the same ID", async () => {
    const f = fixture();
    f.options.dispatch.mockRejectedValueOnce(new Error("reply disconnected"));
    const inbox = new Map<string, string>();
    f.options.report.mockImplementation(async (_, report) => {
      if (inbox.has(report.id)) return;
      inbox.set(report.id, report.text);
      throw new Error("report committed, acknowledgement lost");
    });
    await f.start().run();
    expect(f.current().delivery.status).toBe("unknown");
    f.options.readReceipt.mockResolvedValue({ status: "unconfirmed" });
    f.advance(20_000);
    await f.start().run();
    expect(f.current().outcome).toBe("delivery-unconfirmed");
    expect(f.current().terminalReport?.delivered).toBeUndefined();
    await f.start().run();
    await f.start().run();
    expect(f.options.dispatch).toHaveBeenCalledTimes(1);
    expect(f.options.report).toHaveBeenCalledTimes(2);
    expect(inbox.size).toBe(1);
    expect(f.current().terminalReport?.delivered).toBe(true);
  });

  it("keeps a queued step while its receiver is busy and ends it if idle without a native start", async () => {
    const f = fixture();
    f.options.preflight.mockResolvedValue({ state: "ready", busy: true });
    const pump = f.start();
    await pump.run();
    f.advance(REVIEW_STALL_MS);
    await pump.run();
    expect(f.current().finishedAt).toBeUndefined();
    f.options.preflight.mockResolvedValue({ state: "ready", busy: false });
    await pump.run();
    expect(f.current().outcome).toBe("not-started");
    expect(f.options.dispatch).toHaveBeenCalledTimes(1);
  });

  it("holds for automatic participant limit recovery and closes if a participant is removed", async () => {
    const f = fixture();
    const pump = f.start();
    f.options.preflight.mockResolvedValue({ state: "waiting-limit" });
    await pump.run();
    expect(f.current().hold).toBe("participant-usage-limit");
    expect(f.options.dispatch).not.toHaveBeenCalled();
    f.options.preflight.mockResolvedValue({ state: "removed" });
    await pump.run();
    expect(f.current().outcome).toBe("participant-removed");
    expect(f.options.dispatch).not.toHaveBeenCalled();
  });

  it("keeps an accepted queued review through a weekly hold without dispatching it again", async () => {
    const f = fixture();
    await f.start().run();
    const originalRequest = f.current().delivery.requestId;
    f.advance(REVIEW_STALL_MS / 2);
    f.options.preflight.mockResolvedValue({ state: "waiting-limit" });
    await f.start().run();
    f.advance(REVIEW_EXPIRY_MS * 7);
    // A failed live read is not recovery evidence.
    f.options.preflight.mockResolvedValue({ state: "refused", reason: "worker-state-unavailable" });
    await f.start().run();
    expect(f.current()).toMatchObject({
      hold: "participant-usage-limit",
      delivery: { requestId: originalRequest, status: "queued" },
    });
    expect(f.options.report).not.toHaveBeenCalled();
    f.options.preflight.mockResolvedValue({ state: "ready", busy: false, idle: true });
    await f.start().run();
    expect(f.current().delivery.status).toBe("queued");
    expect(f.current().hold).toBeUndefined();
    expect(f.current().finishedAt).toBeUndefined();
    f.advance(REVIEW_STALL_MS / 2);
    await f.start().run();
    expect(f.current().outcome).toBe("not-started");
    expect(f.options.dispatch).toHaveBeenCalledTimes(1);
    expect(f.options.report).toHaveBeenCalledOnce();
  });

  it("preserves a pending step and its earlier refusal time through a legacy quota hold", async () => {
    const review = firstReview();
    const heldAt = now + REVIEW_STALL_MS / 2;
    review.updatedAt = heldAt;
    review.hold = "participant-usage-limit";
    review.delivery.refusedAt = now;
    const f = fixture(review);
    const pump = f.start();
    f.advance(REVIEW_EXPIRY_MS * 2);
    f.options.preflight.mockResolvedValue({ state: "refused", reason: "worker-state-unavailable" });
    await pump.run();
    expect(f.current()).toEqual(review);
    expect(f.options.dispatch).not.toHaveBeenCalled();
    expect(f.options.report).not.toHaveBeenCalled();

    const releaseAt = f.advance(1);
    f.options.preflight.mockResolvedValue({ state: "ready", busy: false, idle: true });
    await pump.run();
    expect(f.current()).toMatchObject({
      delivery: {
        status: "queued",
        requestId: review.delivery.requestId,
      },
    });
    expect(f.current().hold).toBeUndefined();
    expect(f.current().quotaHeldAt).toBeUndefined();
    expect(f.options.dispatch).toHaveBeenCalledOnce();
    expect(f.options.dispatch.mock.calls[0]?.[0].delivery.refusedAt).toBe(
      releaseAt - (heldAt - now),
    );
  });

  it("settles only the quota hold when a queued step starts under a user pause", () => {
    const initial = firstReview();
    const review: WorkerReview = {
      ...initial,
      hold: "user-paused",
      quotaHeldAt: now,
      delivery: { ...initial.delivery, status: "queued" },
    };
    expect(observeWorkerReviewStart(review, reviewer.laneId, "different-request", now + 1)).toBe(
      review,
    );
    const running = observeWorkerReviewStart(
      review,
      reviewer.laneId,
      review.delivery.requestId,
      now + 1,
    );
    expect(running).toMatchObject({
      hold: "user-paused",
      delivery: { status: "running", requestId: review.delivery.requestId, runningAt: now + 1 },
    });
    expect(running.quotaHeldAt).toBeUndefined();
  });

  it("shows the same quota wait after a user pauses and resumes", async () => {
    const f = fixture();
    const pump = f.start();
    f.options.preflight.mockResolvedValue({ state: "waiting-limit" });
    await pump.run();
    const initialHold = f.current().quotaHeldAt;
    expect(initialHold).toBe(now);

    f.advance(1000);
    f.options.preflight.mockResolvedValue({ state: "ready", busy: false, pause: "user-paused" });
    await pump.run();
    expect(f.current()).toMatchObject({ hold: "user-paused", quotaHeldAt: initialHold });

    const held = f.current();
    expect(
      holdForParticipantQuota(
        held,
        now + 1001,
        { ...held.delivery, nextAt: now + 1002 },
        "user-paused",
      ),
    ).toMatchObject({ hold: "user-paused", quotaHeldAt: initialHold });

    f.advance(REVIEW_EXPIRY_MS * 2);
    f.options.preflight.mockResolvedValue({ state: "waiting-limit" });
    await pump.run();
    expect(f.current()).toMatchObject({
      hold: "participant-usage-limit",
      quotaHeldAt: initialHold,
    });
    expect(f.options.dispatch).not.toHaveBeenCalled();
  });

  it("clears a participant's quota hold when a verdict advances the exchange", async () => {
    const initial = firstReview();
    const f = fixture(
      observeWorkerReviewStart(
        { ...initial, delivery: { ...initial.delivery, status: "queued" } },
        reviewer.laneId,
        initial.delivery.requestId,
        now,
      ),
    );
    const pump = f.start();
    f.options.preflight.mockResolvedValue({ state: "waiting-limit" });
    await pump.run();
    expect(f.current()).toMatchObject({ hold: "participant-usage-limit", quotaHeldAt: now });
    f.complete("completed-turn", { result: "changes", count: 1 });
    expect(f.current()).toMatchObject({ waitingFor: "author", delivery: { status: "pending" } });
    expect(f.current().hold).toBeUndefined();
    expect(f.current().quotaHeldAt).toBeUndefined();
    f.options.preflight.mockResolvedValue({ state: "ready", busy: false, idle: true });
    await pump.run();
    expect(f.options.dispatch.mock.calls[0]?.[1]).toEqual(author);
  });

  it.each([false, true])(
    "suspends an explicit last-moment limit refusal and respects the receipt (verified: %s)",
    async (verified) => {
      const review = firstReview();
      const f = fixture(review);
      f.options.dispatch.mockResolvedValueOnce({
        outcome: "not-dispatched",
        reason: "worker-usage-limited",
      });
      if (verified) {
        f.options.readReceipt.mockResolvedValue({
          status: "not-dispatched",
          reason: "worker-usage-limited",
        });
      }
      await f.start().run();
      expect(f.current()).toMatchObject({
        hold: "participant-usage-limit",
        delivery: { status: "pending", attempt: verified ? 1 : 0 },
      });
      const retry = f.current().delivery.requestId;
      expect(retry).toBe(
        verified ? reviewRequestId(review, "reviewer", 1, 1) : review.delivery.requestId,
      );
      f.advance(REVIEW_EXPIRY_MS * 2);
      f.options.preflight.mockResolvedValue({ state: "waiting-limit" });
      await f.start().run();
      expect(f.options.dispatch).toHaveBeenCalledTimes(1);
      expect(f.options.report).not.toHaveBeenCalled();
      f.options.preflight.mockResolvedValue({ state: "ready", busy: false, idle: true });
      await f.start().run();
      expect(f.options.dispatch.mock.calls[1]?.[0].delivery.requestId).toBe(retry);
      expect(f.current().delivery.status).toBe("queued");
    },
  );

  it("settles an unknown receipt on its original deadline even during a quota hold", async () => {
    const initial = firstReview();
    initial.delivery.status = "dispatching";
    initial.hold = "participant-usage-limit";
    initial.quotaHeldAt = now;
    const f = fixture(initial);
    f.advance(REVIEW_STALL_MS);
    await f.start().run();
    expect(f.current().outcome).toBe("delivery-unconfirmed");
    expect(f.options.readReceipt).toHaveBeenCalledExactlyOnceWith(initial, reviewer);
    expect(f.options.preflight).not.toHaveBeenCalled();
    expect(f.options.dispatch).not.toHaveBeenCalled();
  });

  it("does not send after a concurrent terminal transition wins its claim", async () => {
    const f = fixture();
    f.options.preflight.mockImplementation(async (review) => {
      expect(f.store.replace(review, finishWorkerReview(review, "cancelled", now))).toBe(true);
      return { state: "ready", busy: false };
    });
    await f.start().run();
    expect(f.current().outcome).toBe("cancelled");
    expect(f.options.dispatch).not.toHaveBeenCalled();
    expect(f.options.report).not.toHaveBeenCalled();
  });
});

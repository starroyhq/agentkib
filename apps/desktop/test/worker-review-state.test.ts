// @vitest-environment node
import { describe, expect, it } from "vitest";
import { MAX_TEXT } from "../../../packages/backend/src/orchestration-tools";
import { workerTaskWithRole } from "../../../packages/backend/src/orchestration-worker-role";
import type {
  ReviewRequest,
  WorkerReview,
} from "../../../packages/backend/src/worker-review/model";
import {
  createWorkerReview,
  finishWorkerReview,
  observeWorkerReviewEnd,
  observeWorkerReviewStart,
} from "../../../packages/backend/src/worker-review/state";

const author = { laneId: "author", sessionId: "worker-a", workspaceId: "workspace" };
const reviewer = { laneId: "reviewer", sessionId: "worker-b", workspaceId: "workspace" };
const members = [author, reviewer];
const request: ReviewRequest = {
  author,
  reviewer,
  leadId: "lead",
  workspaceId: "workspace",
  subject: "Review subject",
  text: "Review the proposed change",
  head: "head-one",
};

const open = (overrides: Partial<ReviewRequest> = {}, exchange = "x-8855ade1") =>
  createWorkerReview({ ...request, ...overrides }, members, 1, exchange);

function started(review: WorkerReview, now = review.updatedAt + 1) {
  const queued = { ...review, delivery: { ...review.delivery, status: "queued" as const } };
  return observeWorkerReviewStart(
    queued,
    review.participants[review.waitingFor].laneId,
    review.delivery.requestId,
    now,
  );
}

function verdict(review: WorkerReview, fields: Record<string, unknown>) {
  return `A review reply\n\n\`\`\`agentkib\n${JSON.stringify({ exchange: review.exchange, round: review.round, ...fields })}\n\`\`\``;
}

function closeTurn(
  review: WorkerReview,
  reply: string,
  options: Partial<Parameters<typeof observeWorkerReviewEnd>[1]> = {},
) {
  return observeWorkerReviewEnd(
    review,
    {
      laneId: review.participants[review.waitingFor].laneId,
      turnKey: `turn-${review.waitingFor}-${review.round}`,
      requestIds: [review.delivery.requestId],
      status: "completed",
      reply,
      ...options,
    },
    review.updatedAt + 1,
  );
}

describe("Worker review state", () => {
  it("routes changes, a fix and approval, with one terminal report", () => {
    const first = started(open());
    const changes = closeTurn(
      first,
      verdict(first, { result: "changes", head: "head-one", count: 2, ref: "review.md" }),
    );
    expect(changes).toMatchObject({
      observation: "advanced",
      report: "suppress",
      review: { waitingFor: "author", round: 1 },
    });
    expect(changes.review.terminalReport).toBeUndefined();
    expect(changes.review.delivery.text).toContain("review.md");
    const fixing = started(changes.review);
    const fixed = closeTurn(fixing, verdict(fixing, { result: "fixed", head: "head-two" }));
    expect(fixed).toMatchObject({
      observation: "advanced",
      report: "suppress",
      review: { waitingFor: "reviewer", round: 2, head: "head-two" },
    });
    expect(fixed.review.terminalReport).toBeUndefined();
    const checking = started(fixed.review);
    const approvalReply = verdict(checking, { result: "approve", head: "head-two" });
    const approved = closeTurn(checking, approvalReply);
    expect(approved).toMatchObject({
      observation: "finished",
      report: "suppress",
      review: { outcome: "approved", terminalReport: { urgent: false } },
    });
    expect(approved.review.terminalReport?.text).toContain("approved after 2 rounds");
    expect(approved.review.terminalReport?.text).toContain("review.md");
    expect(approved.review.terminalReport?.text).not.toContain(
      "A previous worker result was shortened",
    );
    expect(
      new Set([
        first.delivery.id,
        fixing.delivery.id,
        checking.delivery.id,
        approved.review.terminalReport?.id,
      ]).size,
    ).toBe(4);
    expect(closeTurn(approved.review, approvalReply)).toMatchObject({
      observation: "duplicate",
      review: approved.review,
    });
  });

  it("starts with the author when requested and stops at the third review", () => {
    const preparing = started(open({ first: "author", reviewText: "Check edge cases" }));
    expect(preparing.round).toBe(0);
    let checking = closeTurn(
      preparing,
      verdict(preparing, { result: "ready", head: "ready-head" }),
    ).review;
    expect(checking.delivery.text).toContain("Check edge cases");
    for (const round of [1, 2, 3]) {
      expect(checking.round).toBe(round);
      checking = started(checking);
      const change = closeTurn(
        checking,
        verdict(checking, { result: "changes", count: 1, head: checking.head }),
      );
      if (round === 3) {
        expect(change.review).toMatchObject({ outcome: "not-converged", delivery: { text: "" } });
      } else {
        const fixing = started(change.review);
        checking = closeTurn(
          fixing,
          verdict(fixing, { result: "fixed", head: `fix-${round}` }),
        ).review;
      }
    }
  });

  it("delivers the entire review brief before quoting a long author reply", () => {
    const reviewText = "审".repeat(11_976) + "Verify the boundary too.";
    const preparing = started(open({ first: "author", reviewText }));
    const checking = closeTurn(
      preparing,
      "Prepared this change. ".padEnd(4_000, "a") +
        verdict(preparing, { result: "ready", head: "ready-head", ref: "review-evidence.md" }),
    ).review;
    const message = checking.delivery.text;
    const dispatch = workerTaskWithRole(message, {
      label: '"'.repeat(48),
      description: "r".repeat(1_200),
      updatedAt: "2026-12-02T00:00:00Z",
      updatedBy: "user",
    });

    expect(reviewText).toHaveLength(12_000);
    expect(message.includes(reviewText)).toBe(true);
    expect(message).toContain('ready · head ready-head · evidence "review-evidence.md"');
    expect(message).toContain("Prepared this change.");
    expect(message).toContain("[Previous worker result shortened]");
    expect(dispatch.length).toBeLessThanOrEqual(MAX_TEXT);
    expect(message).toMatch(/"result":"approve","head":"ready-head"\}\n```$/);

    const reviewing = started(checking);
    const changes = closeTurn(
      reviewing,
      verdict(reviewing, { result: "changes", head: "ready-head", count: 1 }),
    );
    const fixing = started(changes.review);
    const fixed = closeTurn(fixing, verdict(fixing, { result: "fixed", head: "new-head" }));
    const verifying = started(fixed.review);
    const approved = closeTurn(
      verifying,
      verdict(verifying, { result: "approve", head: "new-head" }),
    );
    expect(approved.review.terminalReport?.text).toContain(
      "A previous worker result was shortened",
    );
  });

  it("reports a shortened brief after subsequent rounds without clipping", () => {
    const head = "\ud800".repeat(64);
    const preparing = started(
      open({ first: "author", subject: '"'.repeat(200), reviewText: "x".repeat(12_000) }),
    );
    const checking = closeTurn(preparing, verdict(preparing, { result: "ready", head })).review;
    expect(checking.delivery.text).toContain("[Review brief shortened]");

    const fixing = closeTurn(
      started(checking),
      verdict(checking, { result: "changes", head, count: 1 }),
    ).review;
    const verifying = closeTurn(
      started(fixing),
      verdict(fixing, { result: "fixed", head: "new-head" }),
    ).review;
    expect(verifying.delivery.text).toContain('Expected head: "new-head"');
    expect(verifying.delivery.text).not.toContain("[Review brief shortened]");
    const approved = closeTurn(
      started(verifying),
      verdict(verifying, { result: "approve", head: "new-head" }),
    );
    expect(approved.review.terminalReport?.text).toContain(
      "The Project Agent's review brief was shortened to fit.",
    );
  });

  it("handles duplicate live and backfill turns, repeated conclusions and late replies", () => {
    const checking = started(open());
    const changes = verdict(checking, { result: "changes", count: 1, head: "head-one" });
    const first = closeTurn(checking, changes);
    const repeat = (review: WorkerReview, turnKey: string) =>
      closeTurn(review, changes, {
        laneId: reviewer.laneId,
        turnKey,
        requestIds: [checking.delivery.requestId],
      });
    expect(repeat(first.review, "turn-reviewer-1").observation).toBe("duplicate");
    expect(repeat(first.review, "different-turn").observation).toBe("duplicate");
    const fixing = started(first.review);
    const waiting = closeTurn(
      fixing,
      verdict(fixing, { result: "fixed", head: "head-two" }),
    ).review;
    expect(repeat(waiting, "different-turn")).toMatchObject({
      observation: "late",
      review: waiting,
    });
  });

  it("annotates a related turn without a verdict or a failed or stopped turn", () => {
    const checking = started(open());
    for (const [status, outcome] of [
      ["completed", "no-verdict"],
      ["failed", "turn-failed"],
      ["stopped", "stopped"],
    ] as const) {
      const result = closeTurn(checking, "Normal turn without a verdict", { status });
      expect(result).toMatchObject({ report: "annotate", review: { outcome } });
      expect(result.review.terminalReport).toBeUndefined();
    }
    expect(closeTurn(checking, "An unrelated task", { requestIds: [] })).toMatchObject({
      report: "ordinary",
      observation: "unrelated",
      review: checking,
    });
  });

  it("matches the awaited role and distinguishes separate exchanges on one Worker", () => {
    const left = started(open({}, "x-8855ade1"));
    const right = started(open({}, "x-8855ade2"));
    const leftReply = verdict(left, { result: "approve", head: "head-one" });
    const rightReply = verdict(right, { result: "approve", head: "head-one" });
    expect(left.delivery.requestId).not.toBe(right.delivery.requestId);
    expect(closeTurn(right, leftReply, { requestIds: [left.delivery.requestId] })).toMatchObject({
      observation: "unrelated",
      review: right,
    });
    expect(closeTurn(left, rightReply, { requestIds: [right.delivery.requestId] })).toMatchObject({
      observation: "unrelated",
      review: left,
    });
    expect(closeTurn(left, leftReply, { laneId: author.laneId })).toMatchObject({
      observation: "unrelated",
      review: left,
    });
    const leftTurn = closeTurn(left, leftReply, {
      turnKey: "left-native-turn",
      requestIds: [],
      alsoDirectTask: true,
    });
    const rightTurn = closeTurn(right, rightReply, { turnKey: "right-native-turn" });
    expect(leftTurn).toMatchObject({
      observation: "finished",
      report: "ordinary",
      review: {
        exchange: left.exchange,
        outcome: "approved",
        conclusions: [{ turnKey: "left-native-turn" }],
      },
    });
    expect(rightTurn).toMatchObject({
      observation: "finished",
      report: "suppress",
      review: {
        exchange: right.exchange,
        outcome: "approved",
        conclusions: [{ turnKey: "right-native-turn" }],
      },
    });
    expect(leftTurn.review.terminalReport?.id).not.toBe(rightTurn.review.terminalReport?.id);
  });

  it("ends on a mismatching head, escalates immediately, and stays quiet on cancellation", () => {
    const checking = started(open());
    const moved = closeTurn(
      checking,
      verdict(checking, { result: "approve", head: "someone-else" }),
    );
    expect(moved.review.outcome).toBe("head-changed");
    expect(moved.review.terminalReport?.text).toContain("someone-else");
    const escalation = closeTurn(
      checking,
      verdict(checking, { result: "escalate", reason: "needs-user" }),
    );
    expect(escalation.review).toMatchObject({
      outcome: "escalated",
      terminalReport: { urgent: true },
    });
    expect(escalation.review.terminalReport?.text).toContain("needs-user");
    expect(finishWorkerReview(checking, "cancelled", 4).terminalReport).toBeUndefined();
  });

  const sha1 = "abcdef0123456789".repeat(3).slice(0, 40);
  const sha256 = "fedcba9876543210".repeat(4);

  it.each([
    [sha1.slice(0, 9), sha1],
    [sha256.slice(0, 7), sha256],
    [sha1, sha1.toUpperCase()],
    [sha1, sha1],
  ])("approves a pinned Git head when the full hash matches (%s)", (expected, head) => {
    const checking = started(open({ head: expected }));
    const result = closeTurn(checking, verdict(checking, { result: "approve", head }));
    expect(result).toMatchObject({
      observation: "finished",
      report: "suppress",
      review: { outcome: "approved", head, conclusions: [{ head }] },
    });
  });

  it("advances a changes verdict and pins its matching full hash for the next step", () => {
    const checking = started(open({ head: sha1.slice(0, 7).toUpperCase() }));
    const result = closeTurn(
      checking,
      verdict(checking, { result: "changes", count: 1, head: sha1 }),
    );
    expect(result).toMatchObject({
      observation: "advanced",
      review: { waitingFor: "author", head: sha1 },
    });
    expect(result.review.delivery.text).toContain(sha1);
    expect(result.review.terminalReport).toBeUndefined();
  });

  it.each([
    [sha1.slice(0, 9), "f" + sha1.slice(1)],
    [sha1, sha1.slice(0, 9)],
    [sha1, sha1.slice(0, -1) + "f"],
    [sha1.slice(0, 6), sha1],
    [sha1.slice(0, 9), sha1.slice(0, 12)],
    [sha1, sha1 + "f".repeat(24)],
    ["release", "release-candidate"],
  ])("treats distinct or unconfirmed heads as changed (%s, %s)", (expected, received) => {
    const checking = started(open({ head: expected }));
    const result = closeTurn(checking, verdict(checking, { result: "approve", head: received }));
    expect(result.review.outcome).toBe("head-changed");
  });

  it("honors an explicit head-changed verdict even when its hash matches the pin", () => {
    const checking = started(open({ head: sha1.slice(0, 9) }));
    const result = closeTurn(checking, verdict(checking, { result: "head-changed", head: sha1 }));
    expect(result.review.outcome).toBe("head-changed");
  });

  it("pins both participants to lead membership and rejects a changed workspace", () => {
    expect(() => open({ author: reviewer })).toThrow("worker-review-participant-unavailable");
    expect(() => open({ author: { ...author, workspaceId: "moved" } })).toThrow(
      "worker-review-participant-unavailable",
    );
    expect(() => open({ reviewer: { ...reviewer, laneId: "other-lead" } })).toThrow(
      "worker-review-participant-unavailable",
    );
  });
});

import { describe, expect, it } from "vitest";
import { classifyWorkerReceipt } from "../../../packages/backend/src/orchestration/worker-receipt-evidence";

const attempt = {
  requestId: "origin",
  sessionId: "worker",
  workspaceId: "origin-workspace",
  runtimeBootId: "original-boot",
  deviceId: "desk",
  executionMode: "antigravity-acp-managed",
  operation: "send",
} as const;
const accepted = {
  accepted: true,
  completed: false,
  requestId: attempt.requestId,
  sessionId: attempt.sessionId,
  runtimeBootId: attempt.runtimeBootId,
};
const rejected = { ...accepted, accepted: false, controlOutcome: "not-dispatched" };
const item = { sessionId: attempt.sessionId, id: "work-item" };
const queuedSubmission = {
  id: item.id,
  requestId: "execution",
  clientUserMessageId: attempt.requestId,
  status: "pending",
};
const enqueued = { ...accepted, controlOutcome: "accepted", queuedSubmission };

describe("original Worker operation receipt evidence", () => {
  it("accepts the native acknowledgement without a controlOutcome", () => {
    expect(classifyWorkerReceipt(attempt, accepted, { status: "sent" })).toBe("accepted");
    expect(classifyWorkerReceipt(attempt, rejected, { status: "not-dispatched" })).toBe(
      "not-dispatched",
    );
  });

  it("cannot deny a dispatch with an independently registered start", () => {
    expect(classifyWorkerReceipt(attempt, rejected, { status: "unknown", started: true })).toBe(
      "unknown",
    );
  });

  it("requires the native queue turn and revision to match the admitted request", () => {
    const nativeAttempt = {
      ...attempt,
      operation: "queue-add" as const,
      executionMode: "codex-managed",
      turnId: "turn-1",
      expectedRevision: 7,
    };
    const nativeAck = {
      ...accepted,
      executionMode: nativeAttempt.executionMode,
      turnId: nativeAttempt.turnId,
      expectedRevision: nativeAttempt.expectedRevision,
      controlOutcome: "accepted",
      status: "queued",
    };
    const dispatch = { status: "queued", nativeQueue: true };
    expect(classifyWorkerReceipt(nativeAttempt, nativeAck, dispatch)).toBe("accepted");
    expect(
      classifyWorkerReceipt(nativeAttempt, { ...nativeAck, turnId: "turn-other" }, dispatch),
    ).toBe("unknown");
    expect(
      classifyWorkerReceipt(
        nativeAttempt,
        { ...nativeAck, expectedRevision: nativeAttempt.expectedRevision + 1 },
        dispatch,
      ),
    ).toBe("unknown");
  });

  it.each([
    ["a reported delivery", rejected, "sent"],
    ["a refusal", accepted, "not-dispatched"],
    ["a queue placement", accepted, "queued"],
    ["a cancelled acknowledgement", { ...accepted, status: "cancelled" }, "sent"],
    ["an explicit failure reason", { ...accepted, reason: "session-open-elsewhere" }, "sent"],
    ["an unearned enqueue", enqueued, "sent"],
    ["an empty result", {}, "not-dispatched"],
    ["a cleared result", null, "not-dispatched"],
    ["an explicit unknown", { ...rejected, outcome: "unknown" }, "not-dispatched"],
    ["a foreign request", { ...rejected, requestId: "other" }, "not-dispatched"],
    ["a foreign worker", { ...rejected, sessionId: "other" }, "not-dispatched"],
    ["a foreign workspace", { ...rejected, workspaceId: "other" }, "not-dispatched"],
    ["a foreign device", { ...rejected, deviceId: "other" }, "not-dispatched"],
    ["a foreign operation", { ...rejected, operation: "queue-add" }, "not-dispatched"],
    ["a foreign runtime", { ...rejected, runtimeBootId: "other" }, "not-dispatched"],
  ])("preserves unknown when the direct receipt is opposed by %s", (_label, ack, status) => {
    expect(classifyWorkerReceipt(attempt, ack, { status })).toBe("unknown");
  });

  it.each(["queued", "sent", "not-dispatched", "unknown"])(
    "keeps the original enqueue accepted when the mapped work execution is %s",
    (status) => {
      expect(
        classifyWorkerReceipt({ ...attempt, operation: "queue-add" }, enqueued, { status, item }),
      ).toBe("accepted");
    },
  );

  it.each([
    ["a denied admission with a retained work item", rejected, item],
    ["a missing work item", enqueued, undefined],
    ["a differently mapped item", enqueued, { ...item, id: "other" }],
    ["a differently mapped Worker", enqueued, { ...item, sessionId: "other" }],
    [
      "a different origin",
      { ...enqueued, queuedSubmission: { ...queuedSubmission, clientUserMessageId: "other" } },
      item,
    ],
    [
      "the origin as execution",
      { ...enqueued, queuedSubmission: { ...queuedSubmission, requestId: attempt.requestId } },
      item,
    ],
    [
      "the work item as execution",
      { ...enqueued, queuedSubmission: { ...queuedSubmission, requestId: item.id } },
      item,
    ],
  ])("keeps the enqueue unknown with %s", (_label, ack, mapped) => {
    expect(
      classifyWorkerReceipt({ ...attempt, operation: "queue-add" }, ack, {
        status: "not-dispatched",
        item: mapped,
      }),
    ).toBe("unknown");
  });
});

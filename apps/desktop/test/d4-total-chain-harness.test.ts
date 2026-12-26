import { describe, expect, it } from "vitest";
import { D4ChainRecorder, type D4ObservationWindow } from "./fixtures/d4-chain-recorder";

const rootEvidence = {
  serialQueueBound: "queue-root-1",
  physicalRoot: "physical-root-1",
  workerDispatchCard: "dispatch-card-1",
  leadTransferRevision: "lead-1",
};

function direct(
  recorder: D4ChainRecorder,
  id = "intent-1",
  settlementStatus: "committed" | "rolled-back" | "unknown" = "committed",
) {
  const intent = recorder.recordIntent({ intentId: id, action: "direct-send", payload: "hello" });
  const root = recorder.recordRoot(intent, { rootId: `root-${id}`, evidence: rootEvidence });
  const request = recorder.recordRequest(root, {
    requestId: `request-${id}`,
    payloadHash: intent.payloadHash!,
  });
  const frame = recorder.recordNativeFrame(request, {
    requestId: request.requestId!,
    frameId: `frame-${id}`,
    payloadHash: intent.payloadHash!,
  });
  const receipt = recorder.recordReceipt(frame, {
    requestId: request.requestId!,
    frameId: frame.frameId,
    payloadHash: intent.payloadHash!,
    status: settlementStatus === "unknown" ? "unknown" : "accepted",
  });
  if (settlementStatus !== "unknown")
    recorder.recordSettlement(receipt, { requestId: request.requestId!, status: settlementStatus });
  return { intent, root, request, frame, receipt };
}

describe("D4 total chain recorder", () => {
  it("accepts a direct chain and reports a serializable event list", () => {
    const recorder = new D4ChainRecorder();
    const { intent } = direct(recorder);
    const report = recorder.assertChain(intent.intentId, { terminal: "success" });
    expect(report.ok).toBe(true);
    expect(report.events.map(({ node }) => node)).toEqual([
      "intent",
      "d-root",
      "request",
      "native-frame",
      "receipt",
      "settlement",
    ]);
    expect(JSON.parse(JSON.stringify(report.events))).toHaveLength(6);
  });

  it("keeps explicit queue admission separate from dispatch", () => {
    const recorder = new D4ChainRecorder();
    const intent = recorder.recordIntent({
      intentId: "queued",
      action: "queue-add",
      payload: "queued",
    });
    const root = recorder.recordRoot(intent, { rootId: "root-queued", evidence: rootEvidence });
    const admission = recorder.recordQueueAdmission(root, {
      queueItemId: "item-1",
      originRequestId: "origin-1",
      edition: "edition-1",
    });
    recorder.recordQueueItem(admission, { queueItemId: "item-1", edition: "edition-1" });
    expect(recorder.assertChain("queued", { terminal: "queued", action: "queue-add" }).ok).toBe(
      true,
    );

    const attempt = recorder.recordDispatchAttempt(admission, {
      attemptId: "attempt-1",
      requestId: "request-queued",
      payloadHash: intent.payloadHash!,
    });
    const frame = recorder.recordNativeFrame(attempt, {
      requestId: "request-queued",
      frameId: "frame-queued",
      payloadHash: intent.payloadHash!,
    });
    const receipt = recorder.recordReceipt(frame, {
      requestId: "request-queued",
      frameId: "frame-queued",
      payloadHash: intent.payloadHash!,
      status: "accepted",
    });
    recorder.recordSettlement(receipt, {
      requestId: "request-queued",
      queueItemId: "item-1",
      status: "committed",
    });
    expect(recorder.assertChain("queued", { terminal: "success" }).ok).toBe(true);
  });

  it.each([
    [
      "missing root",
      (recorder: D4ChainRecorder) =>
        recorder.recordIntent({ intentId: "broken", action: "direct-send" }),
      "d-root",
    ],
    [
      "missing native frame",
      (recorder: D4ChainRecorder) => {
        const intent = recorder.recordIntent({ intentId: "broken", action: "direct-send" });
        const root = recorder.recordRoot(intent, { rootId: "root-broken", evidence: rootEvidence });
        const request = recorder.recordRequest(root, {
          requestId: "request-broken",
          payloadHash: intent.payloadHash!,
        });
        recorder.recordReceipt(request, { requestId: request.requestId!, status: "unknown" });
      },
      "native-frame",
    ],
  ] as const)("reports the first missing node for %s", (_name, build, node) => {
    const recorder = new D4ChainRecorder();
    build(recorder);
    const report = recorder.assertChain("broken", { terminal: "unknown" });
    expect(report.ok).toBe(false);
    expect(report.firstBrokenNode).toBe(node);
    expect(report.missing).toContain(node);
  });

  it.each([
    "serialQueueBound",
    "physicalRoot",
    "workerDispatchCard",
    "leadTransferRevision",
  ] as const)("reports missing root evidence %s without fabricating proof", (field) => {
    const recorder = new D4ChainRecorder();
    const intent = recorder.recordIntent({
      intentId: "mismatch",
      action: "direct-send",
      payload: "hello",
    });
    const root = recorder.recordRoot(intent, {
      rootId: "root-mismatch",
      evidence: { ...rootEvidence, [field]: "" },
    });
    const request = recorder.recordRequest(root, {
      requestId: "request-a",
      payloadHash: intent.payloadHash!,
    });
    const frame = recorder.recordNativeFrame(request, {
      requestId: "request-a",
      frameId: "frame-a",
      payloadHash: intent.payloadHash!,
    });
    const receipt = recorder.recordReceipt(frame, {
      requestId: "request-b",
      frameId: "frame-a",
      payloadHash: intent.payloadHash!,
      status: "accepted",
    });
    recorder.recordSettlement(receipt, { requestId: "request-b", status: "committed" });
    const report = recorder.assertChain("mismatch", { terminal: "success" });
    expect(report.ok).toBe(false);
    expect(report.firstBrokenNode).toBe("d-root");
    expect(report.mismatches.map(({ field: mismatchField }) => mismatchField)).toEqual(
      expect.arrayContaining([`evidence.${field}`, "requestId"]),
    );
  });

  it.each(
    ["read-to-bind", "bind-to-first-write", "first-write-to-commit", "commit-to-receipt"].flatMap(
      (window) =>
        ["rolled-back", "unknown", "committed"].map((status) => [window, status] as const),
    ),
  )("keeps observation window %s distinct for %s settlement", (window, status) => {
    const recorder = new D4ChainRecorder();
    const intent = recorder.recordIntent({
      intentId: `${window}-${status}`,
      action: "direct-send",
      payload: "hello",
    });
    const root = recorder.recordRoot(intent, {
      rootId: `root-${window}-${status}`,
      evidence: rootEvidence,
    });
    recorder.recordObservationWindow(intent, window as D4ObservationWindow, "binding-changed");
    const request = recorder.recordRequest(root, {
      requestId: `request-${window}-${status}`,
      payloadHash: intent.payloadHash!,
    });
    const frame = recorder.recordNativeFrame(request, {
      requestId: request.requestId!,
      frameId: `frame-${window}-${status}`,
      payloadHash: intent.payloadHash!,
    });
    const receipt = recorder.recordReceipt(frame, {
      requestId: request.requestId!,
      frameId: frame.frameId,
      payloadHash: intent.payloadHash!,
      status: status === "unknown" ? "unknown" : "accepted",
    });
    if (status !== "unknown")
      recorder.recordSettlement(receipt, { requestId: request.requestId!, status });
    expect(
      recorder.assertChain(intent.intentId, {
        terminal:
          status === "committed" ? "success" : status === "rolled-back" ? "rollback" : "unknown",
      }).ok,
    ).toBe(true);
    expect(receipt.status).toBe(status === "unknown" ? "unknown" : "accepted");
    expect(recorder.events(intent.intentId).some((event) => event.window === window)).toBe(true);
  });

  it("keeps observation windows and manual hold separate from production proof", () => {
    const recorder = new D4ChainRecorder();
    const intent = recorder.recordIntent({ intentId: "hold", action: "retry" });
    for (const window of [
      "read-to-bind",
      "bind-to-first-write",
      "first-write-to-commit",
      "commit-to-receipt",
    ] as D4ObservationWindow[])
      recorder.recordObservationWindow(intent, window, "binding-changed");
    recorder.recordManualHold(intent, "production-fact-unlinked");
    const report = recorder.assertChain(intent.intentId, { terminal: "manual-hold" });
    expect(report.ok).toBe(true);
    expect(report.events.filter(({ window }) => window)).toHaveLength(4);
    expect(report.events.some(({ status }) => status === "manual-hold")).toBe(true);
  });

  it("isolates interleaved intents and rejects a duplicate native frame", () => {
    const recorder = new D4ChainRecorder();
    const first = direct(recorder, "first");
    direct(recorder, "second");
    const duplicate = recorder.recordNativeFrame(first.request, {
      requestId: first.request.requestId!,
      frameId: "frame-duplicate",
      payloadHash: first.intent.payloadHash!,
    });
    expect(duplicate.intentId).toBe("first");
    const report = recorder.assertChain("first", { terminal: "success" });
    expect(report.ok).toBe(false);
    expect(report.mismatches).toEqual(
      expect.arrayContaining([expect.objectContaining({ node: "native-frame", field: "count" })]),
    );
    expect(recorder.assertChain("second", { terminal: "success" }).ok).toBe(true);
  });
});

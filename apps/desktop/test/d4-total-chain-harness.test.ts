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
  const identity = {
    requestId: `request-${id}`,
    runtimeBootId: `boot-${id}`,
    deviceId: `device-${id}`,
    workspaceId: `workspace-${id}`,
    executionMode: "antigravity-acp-managed",
  };
  recorder.recordPreparedClaim(intent, identity);
  const root = recorder.recordRoot(intent, { rootId: `root-${id}`, evidence: rootEvidence });
  const request = recorder.recordRequest(root, {
    ...identity,
    payloadHash: intent.payloadHash!,
  });
  const frame = recorder.recordNativeFrame(request, {
    ...identity,
    frameId: `frame-${id}`,
    payloadHash: intent.payloadHash!,
  });
  const receipt = recorder.recordReceipt(frame, {
    ...identity,
    frameId: frame.frameId,
    payloadHash: intent.payloadHash!,
    status: settlementStatus === "unknown" ? "unknown" : "accepted",
  });
  if (settlementStatus !== "unknown")
    recorder.recordSettlement(receipt, { ...identity, status: settlementStatus });
  return { intent, root, request, frame, receipt };
}

function queued(
  recorder: D4ChainRecorder,
  id: string,
  action: "queue-add" | "queue-dispatch" = "queue-add",
  itemEdition = "edition-1",
) {
  const intent = recorder.recordIntent({ intentId: id, action, payload: "queued" });
  const identity = {
    requestId: `origin-${id}`,
    runtimeBootId: `boot-${id}`,
    deviceId: `device-${id}`,
    workspaceId: `workspace-${id}`,
    executionMode: "antigravity-acp-managed",
  };
  recorder.recordPreparedClaim(intent, identity);
  const root = recorder.recordRoot(intent, { rootId: `root-${id}`, evidence: rootEvidence });
  const admission = recorder.recordQueueAdmission(root, {
    queueItemId: `item-${id}`,
    originRequestId: `origin-${id}`,
    edition: "edition-1",
    ...identity,
  });
  const item = recorder.recordQueueItem(admission, {
    queueItemId: `item-${id}`,
    edition: itemEdition,
    ...identity,
  });
  return { intent, root, admission, item };
}

describe("D4 total chain recorder", () => {
  it("records a prepared claim before launch without reordering the facts", () => {
    const recorder = new D4ChainRecorder();
    const intent = recorder.recordIntent({
      intentId: "claim-before-launch",
      action: "direct-send",
      payload: "claimed",
    });
    const claim = recorder.recordPreparedClaim(intent, {
      requestId: "request-claim-before-launch",
      runtimeBootId: "boot-1",
      deviceId: "device-1",
      workspaceId: "workspace-1",
      executionMode: "antigravity-acp-managed",
    });
    const claimIdentity = {
      runtimeBootId: claim.runtimeBootId!,
      deviceId: claim.deviceId!,
      workspaceId: claim.workspaceId!,
      executionMode: claim.executionMode!,
    };
    const root = recorder.recordRoot(intent, {
      rootId: "root-claim-before-launch",
      evidence: rootEvidence,
    });
    const request = recorder.recordRequest(root, {
      requestId: claim.requestId!,
      payloadHash: intent.payloadHash!,
      ...claimIdentity,
    });
    const frame = recorder.recordNativeFrame(request, {
      requestId: request.requestId!,
      frameId: "frame-claim-before-launch",
      payloadHash: intent.payloadHash!,
      ...claimIdentity,
    });
    const receipt = recorder.recordReceipt(frame, {
      requestId: request.requestId!,
      frameId: frame.frameId,
      payloadHash: intent.payloadHash!,
      status: "accepted",
      ...claimIdentity,
    });
    recorder.recordSettlement(receipt, {
      requestId: request.requestId!,
      status: "committed",
      ...claimIdentity,
    });
    expect(recorder.assertChain(intent.intentId, { terminal: "success" }).ok).toBe(true);
    expect(recorder.events(intent.intentId).map(({ node, phase }) => [node, phase])).toEqual([
      ["intent", "intent"],
      ["prepared-claim", "prepared-claim"],
      ["d-root", "launch"],
      ["request", "request"],
      ["native-frame", "native-frame"],
      ["receipt", "receipt"],
      ["settlement", "settlement"],
    ]);
  });

  it("does not synthesize missing prepared-claim identity", () => {
    const recorder = new D4ChainRecorder();
    const intent = recorder.recordIntent({
      intentId: "claim-missing-identity",
      action: "direct-send",
      payload: "missing identity",
    });
    recorder.recordPreparedClaim(intent, {
      runtimeBootId: "boot-1",
      deviceId: "device-1",
    });
    const root = recorder.recordRoot(intent, {
      rootId: "root-claim-missing-identity",
      evidence: rootEvidence,
    });
    const request = recorder.recordRequest(root, {
      requestId: "request-claim-missing-identity",
      payloadHash: intent.payloadHash!,
    });
    const frame = recorder.recordNativeFrame(request, {
      requestId: request.requestId!,
      frameId: "frame-claim-missing-identity",
      payloadHash: intent.payloadHash!,
    });
    const receipt = recorder.recordReceipt(frame, {
      requestId: request.requestId!,
      frameId: frame.frameId,
      payloadHash: intent.payloadHash!,
      status: "accepted",
    });
    recorder.recordSettlement(receipt, {
      requestId: request.requestId!,
      status: "committed",
    });
    const report = recorder.assertChain(intent.intentId, { terminal: "success" });
    expect(report.ok).toBe(false);
    expect(report.firstBrokenNode).toBe("prepared-claim");
    expect(report.mismatches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ node: "prepared-claim", field: "requestId" }),
        expect.objectContaining({ node: "prepared-claim", field: "workspaceId" }),
        expect.objectContaining({ node: "prepared-claim", field: "executionMode" }),
      ]),
    );
  });

  it("breaks a successful chain when the prepared claim node is removed", () => {
    const recorder = new D4ChainRecorder();
    const intent = recorder.recordIntent({ intentId: "claim-removed", action: "direct-send" });
    const root = recorder.recordRoot(intent, {
      rootId: "root-claim-removed",
      evidence: rootEvidence,
    });
    const request = recorder.recordRequest(root, {
      requestId: "request-claim-removed",
      payloadHash: intent.payloadHash!,
    });
    const frame = recorder.recordNativeFrame(request, {
      requestId: request.requestId!,
      frameId: "frame-claim-removed",
      payloadHash: intent.payloadHash!,
    });
    const receipt = recorder.recordReceipt(frame, {
      requestId: request.requestId!,
      frameId: frame.frameId,
      payloadHash: intent.payloadHash!,
      status: "accepted",
    });
    recorder.recordSettlement(receipt, { requestId: request.requestId!, status: "committed" });
    const report = recorder.assertChain(intent.intentId, { terminal: "success" });
    expect(report.ok).toBe(false);
    expect(report.firstBrokenNode).toBe("prepared-claim");
    expect(report.missing).toContain("prepared-claim");
  });

  it("binds claim identity to the request and later runtime/device facts", () => {
    const recorder = new D4ChainRecorder();
    const intent = recorder.recordIntent({ intentId: "claim-identity", action: "direct-send" });
    recorder.recordPreparedClaim(intent, {
      requestId: "claim-request",
      runtimeBootId: "claim-boot",
      deviceId: "claim-device",
      workspaceId: "claim-workspace",
      executionMode: "antigravity-acp-managed",
    });
    const root = recorder.recordRoot(intent, {
      rootId: "root-claim-identity",
      evidence: rootEvidence,
    });
    const request = recorder.recordRequest(root, {
      requestId: "different-request",
      payloadHash: intent.payloadHash!,
      runtimeBootId: "different-boot",
      deviceId: "different-device",
      workspaceId: "claim-workspace",
      executionMode: "antigravity-acp-managed",
    });
    const frame = recorder.recordNativeFrame(request, {
      requestId: request.requestId!,
      frameId: "frame-claim-identity",
      payloadHash: intent.payloadHash!,
    });
    const receipt = recorder.recordReceipt(frame, {
      requestId: request.requestId!,
      frameId: frame.frameId,
      payloadHash: intent.payloadHash!,
      status: "accepted",
    });
    recorder.recordSettlement(receipt, { requestId: request.requestId!, status: "committed" });
    const report = recorder.assertChain(intent.intentId, { terminal: "success" });
    expect(report.ok).toBe(false);
    expect(report.mismatches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ node: "prepared-claim", field: "requestId" }),
        expect.objectContaining({ node: "request", field: "runtimeBootId" }),
        expect.objectContaining({ node: "request", field: "deviceId" }),
      ]),
    );
  });

  it.each(["native-frame", "receipt", "settlement"] as const)(
    "breaks when %s drops a claim identity field",
    (missingNode) => {
      const recorder = new D4ChainRecorder();
      const intent = recorder.recordIntent({
        intentId: `missing-${missingNode}`,
        action: "direct-send",
      });
      const identity = {
        runtimeBootId: "boot-missing-node",
        deviceId: "device-missing-node",
        workspaceId: "workspace-missing-node",
        executionMode: "antigravity-acp-managed",
      };
      recorder.recordPreparedClaim(intent, { requestId: "request-missing-node", ...identity });
      const root = recorder.recordRoot(intent, {
        rootId: `root-missing-${missingNode}`,
        evidence: rootEvidence,
      });
      const request = recorder.recordRequest(root, {
        requestId: "request-missing-node",
        payloadHash: intent.payloadHash!,
        ...identity,
      });
      const frame = recorder.recordNativeFrame(request, {
        requestId: request.requestId!,
        frameId: "frame-missing-node",
        payloadHash: intent.payloadHash!,
        ...(missingNode === "native-frame" ? {} : identity),
      });
      const receipt = recorder.recordReceipt(frame, {
        requestId: request.requestId!,
        frameId: frame.frameId,
        payloadHash: intent.payloadHash!,
        status: "accepted",
        ...(missingNode === "receipt" ? {} : identity),
      });
      recorder.recordSettlement(receipt, {
        requestId: request.requestId!,
        status: "committed",
        ...(missingNode === "settlement" ? {} : identity),
      });
      const report = recorder.assertChain(intent.intentId, { terminal: "success" });
      expect(report.ok).toBe(false);
      expect(report.mismatches).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ node: missingNode, field: "runtimeBootId" }),
        ]),
      );
    },
  );

  it("breaks a queued chain when queue node identity is absent", () => {
    const recorder = new D4ChainRecorder();
    const intent = recorder.recordIntent({ intentId: "queue-identity", action: "queue-add" });
    const identity = {
      runtimeBootId: "boot-queue-identity",
      deviceId: "device-queue-identity",
      workspaceId: "workspace-queue-identity",
      executionMode: "antigravity-acp-managed",
    };
    recorder.recordPreparedClaim(intent, { requestId: "origin-queue-identity", ...identity });
    const root = recorder.recordRoot(intent, {
      rootId: "root-queue-identity",
      evidence: rootEvidence,
    });
    const admission = recorder.recordQueueAdmission(root, {
      queueItemId: "item-queue-identity",
      originRequestId: "origin-queue-identity",
      edition: "edition-1",
    });
    recorder.recordQueueItem(admission, {
      queueItemId: "item-queue-identity",
      edition: "edition-1",
      ...identity,
    });
    const report = recorder.assertChain(intent.intentId, { terminal: "queued" });
    expect(report.ok).toBe(false);
    expect(report.mismatches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ node: "queue-admission", field: "runtimeBootId" }),
      ]),
    );
  });

  it("accepts a direct chain and reports a serializable event list", () => {
    const recorder = new D4ChainRecorder();
    const { intent } = direct(recorder);
    const report = recorder.assertChain(intent.intentId, { terminal: "success" });
    expect(report.ok).toBe(true);
    expect(report.events.map(({ node }) => node)).toEqual([
      "intent",
      "prepared-claim",
      "d-root",
      "request",
      "native-frame",
      "receipt",
      "settlement",
    ]);
    expect(JSON.parse(JSON.stringify(report.events))).toHaveLength(7);
  });

  it("keeps explicit queue admission separate from dispatch", () => {
    const recorder = new D4ChainRecorder();
    const intent = recorder.recordIntent({
      intentId: "queued",
      action: "queue-add",
      payload: "queued",
    });
    recorder.recordPreparedClaim(intent, {
      requestId: "origin-1",
      runtimeBootId: "boot-queued",
      deviceId: "device-queued",
      workspaceId: "workspace-queued",
      executionMode: "antigravity-acp-managed",
    });
    const root = recorder.recordRoot(intent, { rootId: "root-queued", evidence: rootEvidence });
    const admission = recorder.recordQueueAdmission(root, {
      queueItemId: "item-1",
      originRequestId: "origin-1",
      edition: "edition-1",
      runtimeBootId: "boot-queued",
      deviceId: "device-queued",
      workspaceId: "workspace-queued",
      executionMode: "antigravity-acp-managed",
    });
    recorder.recordQueueItem(admission, {
      queueItemId: "item-1",
      edition: "edition-1",
      runtimeBootId: "boot-queued",
      deviceId: "device-queued",
      workspaceId: "workspace-queued",
      executionMode: "antigravity-acp-managed",
    });
    expect(recorder.assertChain("queued", { terminal: "queued", action: "queue-add" }).ok).toBe(
      true,
    );

    const dispatchIntent = recorder.recordIntent({
      intentId: "dispatched",
      action: "queue-dispatch",
      payload: "queued",
    });
    recorder.recordPreparedClaim(dispatchIntent, {
      requestId: "request-queued",
      runtimeBootId: "boot-dispatched",
      deviceId: "device-dispatched",
      workspaceId: "workspace-dispatched",
      executionMode: "antigravity-acp-managed",
    });
    const dispatchIdentity = {
      runtimeBootId: "boot-dispatched",
      deviceId: "device-dispatched",
      workspaceId: "workspace-dispatched",
      executionMode: "antigravity-acp-managed",
    };
    const dispatchRoot = recorder.recordRoot(dispatchIntent, {
      rootId: "root-dispatched",
      evidence: rootEvidence,
    });
    const dispatchAdmission = recorder.recordQueueAdmission(dispatchRoot, {
      queueItemId: "item-dispatched",
      originRequestId: "origin-dispatched",
      edition: "edition-1",
      ...dispatchIdentity,
    });
    recorder.recordQueueItem(dispatchAdmission, {
      queueItemId: "item-dispatched",
      edition: "edition-1",
      ...dispatchIdentity,
    });
    const attempt = recorder.recordDispatchAttempt(dispatchAdmission, {
      attemptId: "attempt-1",
      requestId: "request-queued",
      payloadHash: dispatchIntent.payloadHash!,
      ...dispatchIdentity,
    });
    const frame = recorder.recordNativeFrame(attempt, {
      requestId: "request-queued",
      frameId: "frame-queued",
      payloadHash: dispatchIntent.payloadHash!,
      ...dispatchIdentity,
    });
    const receipt = recorder.recordReceipt(frame, {
      requestId: "request-queued",
      frameId: "frame-queued",
      payloadHash: dispatchIntent.payloadHash!,
      status: "accepted",
      ...dispatchIdentity,
    });
    recorder.recordSettlement(receipt, {
      requestId: "request-queued",
      queueItemId: "item-dispatched",
      status: "committed",
      ...dispatchIdentity,
    });
    expect(
      recorder.assertChain("dispatched", { terminal: "success", action: "queue-dispatch" }).ok,
    ).toBe(true);
  });

  it("rejects a receipt recorded before its request and native frame", () => {
    const recorder = new D4ChainRecorder();
    const intent = recorder.recordIntent({ intentId: "receipt-first", action: "direct-send" });
    const root = recorder.recordRoot(intent, {
      rootId: "root-receipt-first",
      evidence: rootEvidence,
    });
    recorder.recordReceipt(root, {
      requestId: "request-receipt-first",
      frameId: "frame-receipt-first",
      status: "accepted",
    });
    const request = recorder.recordRequest(root, {
      requestId: "request-receipt-first",
      payloadHash: intent.payloadHash!,
    });
    recorder.recordNativeFrame(request, {
      requestId: request.requestId!,
      frameId: "frame-receipt-first",
      payloadHash: intent.payloadHash!,
    });
    const report = recorder.assertChain(intent.intentId, { terminal: "unknown" });
    expect(report.ok).toBe(false);
    expect(report.firstBrokenNode).toBe("receipt");
    expect(report.mismatches).toEqual(
      expect.arrayContaining([expect.objectContaining({ node: "receipt", field: "sequence" })]),
    );
  });

  it("rejects a queue item whose identifiers diverge across admission and dispatch", () => {
    const recorder = new D4ChainRecorder();
    const intent = recorder.recordIntent({ intentId: "queue-item-mismatch", action: "queue-add" });
    const identity = {
      runtimeBootId: "boot-queue-item-mismatch",
      deviceId: "device-queue-item-mismatch",
      workspaceId: "workspace-queue-item-mismatch",
      executionMode: "antigravity-acp-managed",
    };
    recorder.recordPreparedClaim(intent, { requestId: "origin-a", ...identity });
    const root = recorder.recordRoot(intent, {
      rootId: "root-queue-item-mismatch",
      evidence: rootEvidence,
    });
    const admission = recorder.recordQueueAdmission(root, {
      queueItemId: "item-a",
      originRequestId: "origin-a",
      edition: "edition-a",
      ...identity,
    });
    recorder.recordQueueItem(admission, {
      queueItemId: "item-b",
      edition: "edition-a",
      ...identity,
    });
    const report = recorder.assertChain(intent.intentId, { terminal: "queued" });
    expect(report.ok).toBe(false);
    expect(report.firstBrokenNode).toBe("queue-item");
    expect(report.mismatches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ node: "queue-item", field: "queueItemId" }),
      ]),
    );
  });

  it("does not let queue-dispatch finish at the queued state", () => {
    const recorder = new D4ChainRecorder();
    const { intent } = queued(recorder, "dispatch-stopped", "queue-dispatch");
    const report = recorder.assertChain(intent.intentId, {
      terminal: "queued",
      action: "queue-dispatch",
    });
    expect(report.ok).toBe(false);
    expect(report.firstBrokenNode).toBe("dispatch-attempt");
    expect(report.mismatches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ node: "dispatch-attempt", field: "terminal" }),
      ]),
    );
  });

  it("rejects native output mixed into an enqueue-only chain", () => {
    const recorder = new D4ChainRecorder();
    const { intent, root } = queued(recorder, "enqueue-with-frame");
    const frame = recorder.recordNativeFrame(root, {
      requestId: "request-enqueue-with-frame",
      frameId: "frame-enqueue-with-frame",
      payloadHash: intent.payloadHash!,
    });
    recorder.recordReceipt(frame, {
      requestId: "request-enqueue-with-frame",
      frameId: "frame-enqueue-with-frame",
      payloadHash: intent.payloadHash!,
      status: "accepted",
    });
    const report = recorder.assertChain(intent.intentId, { terminal: "queued" });
    expect(report.ok).toBe(false);
    expect(report.firstBrokenNode).toBe("native-frame");
    expect(report.mismatches).toEqual(
      expect.arrayContaining([expect.objectContaining({ node: "native-frame", field: "branch" })]),
    );
  });

  it("rejects a direct chain mixed with a queue item", () => {
    const recorder = new D4ChainRecorder();
    const { intent, root } = direct(recorder, "direct-with-item");
    recorder.recordQueueItem(
      { ...root, queueItemId: "item-direct-with-item", originRequestId: "origin-direct-with-item" },
      {
        queueItemId: "item-direct-with-item",
        edition: "edition-1",
        runtimeBootId: "boot-direct-with-item",
        deviceId: "device-direct-with-item",
        workspaceId: "workspace-direct-with-item",
        executionMode: "antigravity-acp-managed",
      },
    );
    const report = recorder.assertChain(intent.intentId, { terminal: "success" });
    expect(report.ok).toBe(false);
    expect(report.firstBrokenNode).toBe("queue-admission");
    expect(report.mismatches).toEqual(
      expect.arrayContaining([expect.objectContaining({ node: "request", field: "branch" })]),
    );
  });

  it("rejects a second intent node with the same intentId", () => {
    const recorder = new D4ChainRecorder();
    const first = recorder.recordIntent({ intentId: "duplicate-intent", action: "direct-send" });
    recorder.recordIntent({ intentId: "duplicate-intent", action: "direct-send" });
    const root = recorder.recordRoot(first, {
      rootId: "root-duplicate-intent",
      evidence: rootEvidence,
    });
    const request = recorder.recordRequest(root, {
      requestId: "request-duplicate-intent",
      payloadHash: first.payloadHash!,
    });
    const frame = recorder.recordNativeFrame(request, {
      requestId: "request-duplicate-intent",
      frameId: "frame-duplicate-intent",
      payloadHash: first.payloadHash!,
    });
    const receipt = recorder.recordReceipt(frame, {
      requestId: "request-duplicate-intent",
      frameId: "frame-duplicate-intent",
      payloadHash: first.payloadHash!,
      status: "accepted",
    });
    recorder.recordSettlement(receipt, {
      requestId: "request-duplicate-intent",
      status: "committed",
    });
    const report = recorder.assertChain(first.intentId, { terminal: "success" });
    expect(report.ok).toBe(false);
    expect(report.firstBrokenNode).toBe("intent");
    expect(report.mismatches).toEqual(
      expect.arrayContaining([expect.objectContaining({ node: "intent", field: "count" })]),
    );
  });

  it("rejects missing payload hashes on later chain nodes", () => {
    const recorder = new D4ChainRecorder();
    const intent = recorder.recordIntent({ intentId: "missing-payload", action: "direct-send" });
    const root = recorder.recordRoot(intent, {
      rootId: "root-missing-payload",
      evidence: rootEvidence,
    });
    const request = recorder.recordRequest(root, {
      requestId: "request-missing-payload",
      payloadHash: "",
    });
    const frame = recorder.recordNativeFrame(request, {
      requestId: "request-missing-payload",
      frameId: "frame-missing-payload",
      payloadHash: "",
    });
    const receipt = recorder.recordReceipt(frame, {
      requestId: "request-missing-payload",
      frameId: "frame-missing-payload",
      payloadHash: "",
      status: "accepted",
    });
    recorder.recordSettlement(receipt, {
      requestId: "request-missing-payload",
      status: "committed",
    });
    const report = recorder.assertChain(intent.intentId, { terminal: "success" });
    expect(report.ok).toBe(false);
    expect(report.firstBrokenNode).toBe("request");
    expect(report.mismatches).toEqual(
      expect.arrayContaining([expect.objectContaining({ node: "request", field: "payloadHash" })]),
    );
  });

  it("rejects a committed settlement after an unknown receipt", () => {
    const recorder = new D4ChainRecorder();
    const { intent, frame, receipt } = direct(recorder, "unknown-committed", "unknown");
    recorder.recordSettlement(receipt, {
      requestId: frame.requestId!,
      status: "committed",
      runtimeBootId: frame.runtimeBootId,
      deviceId: frame.deviceId,
      workspaceId: frame.workspaceId,
      executionMode: frame.executionMode,
    });
    const report = recorder.assertChain(intent.intentId, { terminal: "success" });
    expect(report.ok).toBe(false);
    expect(report.firstBrokenNode).toBe("receipt");
    expect(report.mismatches).toEqual(
      expect.arrayContaining([expect.objectContaining({ node: "receipt", field: "status" })]),
    );
  });

  it("rejects an edition change between queue admission and queue item", () => {
    const recorder = new D4ChainRecorder();
    const { intent } = queued(recorder, "edition-change", "queue-add", "edition-2");
    const report = recorder.assertChain(intent.intentId, { terminal: "queued" });
    expect(report.ok).toBe(false);
    expect(report.firstBrokenNode).toBe("queue-item");
    expect(report.mismatches).toEqual(
      expect.arrayContaining([expect.objectContaining({ node: "queue-item", field: "edition" })]),
    );
  });

  it("rejects a queue admission without an origin request identifier", () => {
    const recorder = new D4ChainRecorder();
    const intent = recorder.recordIntent({ intentId: "empty-origin", action: "queue-add" });
    const identity = {
      runtimeBootId: "boot-empty-origin",
      deviceId: "device-empty-origin",
      workspaceId: "workspace-empty-origin",
      executionMode: "antigravity-acp-managed",
    };
    recorder.recordPreparedClaim(intent, { requestId: "origin-empty-origin", ...identity });
    const root = recorder.recordRoot(intent, {
      rootId: "root-empty-origin",
      evidence: rootEvidence,
    });
    const admission = recorder.recordQueueAdmission(root, {
      queueItemId: "item-empty-origin",
      originRequestId: "",
      edition: "edition-1",
      ...identity,
    });
    recorder.recordQueueItem(admission, {
      queueItemId: "item-empty-origin",
      edition: "edition-1",
      ...identity,
    });
    const report = recorder.assertChain(intent.intentId, { terminal: "queued" });
    expect(report.ok).toBe(false);
    expect(report.firstBrokenNode).toBe("queue-admission");
    expect(report.mismatches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ node: "queue-admission", field: "originRequestId" }),
      ]),
    );
  });

  it("rejects a dispatch attempt without an attempt identifier", () => {
    const recorder = new D4ChainRecorder();
    const intent = recorder.recordIntent({ intentId: "empty-attempt", action: "queue-dispatch" });
    const identity = {
      runtimeBootId: "boot-empty-attempt",
      deviceId: "device-empty-attempt",
      workspaceId: "workspace-empty-attempt",
      executionMode: "antigravity-acp-managed",
    };
    recorder.recordPreparedClaim(intent, { requestId: "request-empty-attempt", ...identity });
    const root = recorder.recordRoot(intent, {
      rootId: "root-empty-attempt",
      evidence: rootEvidence,
    });
    const admission = recorder.recordQueueAdmission(root, {
      queueItemId: "item-empty-attempt",
      originRequestId: "origin-empty-attempt",
      edition: "edition-1",
      ...identity,
    });
    recorder.recordQueueItem(admission, {
      queueItemId: "item-empty-attempt",
      edition: "edition-1",
      ...identity,
    });
    const attempt = recorder.recordDispatchAttempt(admission, {
      attemptId: "",
      requestId: "request-empty-attempt",
      payloadHash: intent.payloadHash!,
      ...identity,
    });
    const frame = recorder.recordNativeFrame(attempt, {
      requestId: "request-empty-attempt",
      frameId: "frame-empty-attempt",
      payloadHash: intent.payloadHash!,
      ...identity,
    });
    const receipt = recorder.recordReceipt(frame, {
      requestId: "request-empty-attempt",
      frameId: "frame-empty-attempt",
      payloadHash: intent.payloadHash!,
      status: "accepted",
      ...identity,
    });
    recorder.recordSettlement(receipt, {
      requestId: "request-empty-attempt",
      queueItemId: "item-empty-attempt",
      status: "committed",
      ...identity,
    });
    const report = recorder.assertChain(intent.intentId, { terminal: "success" });
    expect(report.ok).toBe(false);
    expect(report.firstBrokenNode).toBe("dispatch-attempt");
    expect(report.mismatches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ node: "dispatch-attempt", field: "attemptId" }),
      ]),
    );
  });

  it("rejects queue settlement without a queue item identifier", () => {
    const recorder = new D4ChainRecorder();
    const intent = recorder.recordIntent({
      intentId: "settlement-without-item",
      action: "queue-dispatch",
    });
    const identity = {
      runtimeBootId: "boot-settlement-without-item",
      deviceId: "device-settlement-without-item",
      workspaceId: "workspace-settlement-without-item",
      executionMode: "antigravity-acp-managed",
    };
    recorder.recordPreparedClaim(intent, {
      requestId: "request-settlement-without-item",
      ...identity,
    });
    const root = recorder.recordRoot(intent, {
      rootId: "root-settlement-without-item",
      evidence: rootEvidence,
    });
    const admission = recorder.recordQueueAdmission(root, {
      queueItemId: "item-settlement-without-item",
      originRequestId: "origin-settlement-without-item",
      edition: "edition-1",
      ...identity,
    });
    recorder.recordQueueItem(admission, {
      queueItemId: "item-settlement-without-item",
      edition: "edition-1",
      ...identity,
    });
    const attempt = recorder.recordDispatchAttempt(admission, {
      attemptId: "attempt-settlement-without-item",
      requestId: "request-settlement-without-item",
      payloadHash: intent.payloadHash!,
      ...identity,
    });
    const frame = recorder.recordNativeFrame(attempt, {
      requestId: "request-settlement-without-item",
      frameId: "frame-settlement-without-item",
      payloadHash: intent.payloadHash!,
      ...identity,
    });
    const receipt = recorder.recordReceipt(frame, {
      requestId: "request-settlement-without-item",
      frameId: "frame-settlement-without-item",
      payloadHash: intent.payloadHash!,
      status: "accepted",
      ...identity,
    });
    recorder.recordSettlement(receipt, {
      requestId: "request-settlement-without-item",
      status: "committed",
      ...identity,
    });
    const report = recorder.assertChain(intent.intentId, { terminal: "success" });
    expect(report.ok).toBe(false);
    expect(report.firstBrokenNode).toBe("settlement");
    expect(report.mismatches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ node: "settlement", field: "queueItemId" }),
      ]),
    );
  });

  it("rejects a queue item recorded before its admission", () => {
    const recorder = new D4ChainRecorder();
    const intent = recorder.recordIntent({
      intentId: "item-before-admission",
      action: "queue-add",
    });
    const identity = {
      runtimeBootId: "boot-item-before-admission",
      deviceId: "device-item-before-admission",
      workspaceId: "workspace-item-before-admission",
      executionMode: "antigravity-acp-managed",
    };
    recorder.recordPreparedClaim(intent, { requestId: "origin-before-admission", ...identity });
    const root = recorder.recordRoot(intent, {
      rootId: "root-item-before-admission",
      evidence: rootEvidence,
    });
    const item = recorder.recordQueueItem(
      { ...root, queueItemId: "item-before-admission", originRequestId: "origin-before-admission" },
      { queueItemId: "item-before-admission", edition: "edition-1", ...identity },
    );
    recorder.recordQueueAdmission(root, {
      queueItemId: item.queueItemId!,
      originRequestId: item.originRequestId!,
      edition: "edition-1",
      ...identity,
    });
    const report = recorder.assertChain(intent.intentId, { terminal: "queued" });
    expect(report.ok).toBe(false);
    expect(report.firstBrokenNode).toBe("queue-item");
    expect(report.mismatches).toEqual(
      expect.arrayContaining([expect.objectContaining({ node: "queue-item", field: "sequence" })]),
    );
  });

  it("rejects settlement recorded before its receipt", () => {
    const recorder = new D4ChainRecorder();
    const intent = recorder.recordIntent({
      intentId: "settlement-before-receipt",
      action: "direct-send",
    });
    const root = recorder.recordRoot(intent, {
      rootId: "root-settlement-before-receipt",
      evidence: rootEvidence,
    });
    const request = recorder.recordRequest(root, {
      requestId: "request-settlement-before-receipt",
      payloadHash: intent.payloadHash!,
    });
    const frame = recorder.recordNativeFrame(request, {
      requestId: "request-settlement-before-receipt",
      frameId: "frame-settlement-before-receipt",
      payloadHash: intent.payloadHash!,
    });
    recorder.recordSettlement(frame, {
      requestId: "request-settlement-before-receipt",
      status: "committed",
    });
    recorder.recordReceipt(frame, {
      requestId: "request-settlement-before-receipt",
      frameId: "frame-settlement-before-receipt",
      payloadHash: intent.payloadHash!,
      status: "accepted",
    });
    const report = recorder.assertChain(intent.intentId, { terminal: "success" });
    expect(report.ok).toBe(false);
    expect(report.firstBrokenNode).toBe("settlement");
    expect(report.mismatches).toEqual(
      expect.arrayContaining([expect.objectContaining({ node: "settlement", field: "sequence" })]),
    );
  });

  it("rejects a receipt tied to a different native frame", () => {
    const recorder = new D4ChainRecorder();
    const intent = recorder.recordIntent({ intentId: "frame-mismatch", action: "direct-send" });
    const root = recorder.recordRoot(intent, {
      rootId: "root-frame-mismatch",
      evidence: rootEvidence,
    });
    const request = recorder.recordRequest(root, {
      requestId: "request-frame-mismatch",
      payloadHash: intent.payloadHash!,
    });
    const frame = recorder.recordNativeFrame(request, {
      requestId: request.requestId!,
      frameId: "frame-a",
      payloadHash: intent.payloadHash!,
    });
    const receipt = recorder.recordReceipt(frame, {
      requestId: request.requestId!,
      frameId: "frame-b",
      payloadHash: intent.payloadHash!,
      status: "accepted",
    });
    recorder.recordSettlement(receipt, { requestId: request.requestId!, status: "committed" });
    const report = recorder.assertChain(intent.intentId, { terminal: "success" });
    expect(report.ok).toBe(false);
    expect(report.firstBrokenNode).toBe("receipt");
    expect(report.mismatches).toEqual(
      expect.arrayContaining([expect.objectContaining({ node: "receipt", field: "frameId" })]),
    );
  });

  it("rejects duplicate receipts instead of silently using the first one", () => {
    const recorder = new D4ChainRecorder();
    const { intent, frame, receipt } = direct(recorder, "duplicate-receipt");
    recorder.recordReceipt(frame, {
      requestId: receipt.requestId!,
      frameId: frame.frameId,
      payloadHash: intent.payloadHash!,
      status: "accepted",
    });
    const report = recorder.assertChain(intent.intentId, { terminal: "success" });
    expect(report.ok).toBe(false);
    expect(report.firstBrokenNode).toBe("receipt");
    expect(report.mismatches).toEqual(
      expect.arrayContaining([expect.objectContaining({ node: "receipt", field: "count" })]),
    );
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
    recorder.recordPreparedClaim(intent, {
      requestId: `request-${window}-${status}`,
      runtimeBootId: `boot-${window}-${status}`,
      deviceId: `device-${window}-${status}`,
      workspaceId: `workspace-${window}-${status}`,
      executionMode: "antigravity-acp-managed",
    });
    const windowIdentity = {
      runtimeBootId: `boot-${window}-${status}`,
      deviceId: `device-${window}-${status}`,
      workspaceId: `workspace-${window}-${status}`,
      executionMode: "antigravity-acp-managed",
    };
    const root = recorder.recordRoot(intent, {
      rootId: `root-${window}-${status}`,
      evidence: rootEvidence,
    });
    recorder.recordObservationWindow(intent, window as D4ObservationWindow, "binding-changed");
    const request = recorder.recordRequest(root, {
      requestId: `request-${window}-${status}`,
      payloadHash: intent.payloadHash!,
      ...windowIdentity,
    });
    const frame = recorder.recordNativeFrame(request, {
      requestId: request.requestId!,
      frameId: `frame-${window}-${status}`,
      payloadHash: intent.payloadHash!,
      ...windowIdentity,
    });
    const receipt = recorder.recordReceipt(frame, {
      requestId: request.requestId!,
      frameId: frame.frameId,
      payloadHash: intent.payloadHash!,
      status: status === "unknown" ? "unknown" : "accepted",
      ...windowIdentity,
    });
    if (status !== "unknown")
      recorder.recordSettlement(receipt, {
        requestId: request.requestId!,
        status,
        ...windowIdentity,
      });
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

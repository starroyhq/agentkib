import { describe, expect, it } from "vitest";
import {
  AntigravityD4ChainAdapter,
  type AntigravityD4Root,
} from "./fixtures/antigravity-d4-chain-adapter";
import { D4ChainRecorder } from "./fixtures/d4-chain-recorder";

const root: AntigravityD4Root = {
  rootId: "agy-root-1",
  serialQueueBound: "agy-serial-bound-1",
  physicalRoot: "agy-db-identity-1",
  workerDispatchCard: "agy-card-1",
  leadTransferRevision: "lead-rev-1",
  workspaceId: "workspace-1",
  runtimeBootId: "boot-1",
  deviceId: "device-1",
};

function identity(requestId: string, overrides: Partial<typeof root> = {}) {
  return { requestId, ...root, executionMode: "antigravity-acp-managed", ...overrides };
}

function healthy(status: "accepted" | "unknown" = "accepted") {
  const adapter = new AntigravityD4ChainAdapter();
  adapter.beginIntent({ intentId: "agy-intent-1", prompt: "hello" });
  adapter.observePreparedClaim({
    requestId: "agy-request-1",
    runtimeBootId: root.runtimeBootId,
    deviceId: root.deviceId,
    workspaceId: root.workspaceId,
    executionMode: "antigravity-acp-managed",
  });
  adapter.observeLaunch(root);
  adapter.observeHandshake(identity("agy-request-1"));
  adapter.observeSession({ ...identity("agy-request-1"), nativeId: "agy-native-1" });
  adapter.observePrompt({ ...identity("agy-request-1"), frameId: "agy-frame-1" });
  adapter.observeReceipt({ ...identity("agy-request-1"), frameId: "agy-frame-1", status });
  adapter.observeSettlement({
    ...identity("agy-request-1"),
    status: status === "accepted" ? "committed" : "unknown",
  });
  return adapter;
}

describe("Antigravity D4 chain adapter", () => {
  it("maps launch, handshake, session, prompt, receipt and settlement to one D4 chain", () => {
    const adapter = healthy();
    const report = adapter.assertSixGateChain({ terminal: "success" });
    expect(report.ok).toBe(true);
    expect(adapter.gateEvents().map((event) => event.gate)).toEqual([
      "launch",
      "handshake",
      "session",
      "prompt",
      "receipt",
      "settlement",
    ]);
    expect(report.events.map(({ node }) => node)).toEqual([
      "intent",
      "prepared-claim",
      "d-root",
      "request",
      "native-frame",
      "receipt",
      "settlement",
    ]);
  });

  it("accepts the #1256 first-write evidence envelope without inventing a request", () => {
    const adapter = new AntigravityD4ChainAdapter();
    adapter.beginIntent({ intentId: "first-write", prompt: "hello" });
    adapter.observePreparedClaim({
      requestId: "first-write-request",
      runtimeBootId: root.runtimeBootId,
      deviceId: root.deviceId,
      workspaceId: root.workspaceId,
      executionMode: "antigravity-acp-managed",
    });
    adapter.observeLaunch(root);
    adapter.observeFirstWrite({
      source: "antigravity-first-write",
      requestId: "first-write-request",
      nativeId: "first-write-native",
      ...identity("first-write-request"),
    });
    adapter.observePrompt({ ...identity("first-write-request"), frameId: "first-write-frame" });
    adapter.observeReceipt({
      ...identity("first-write-request"),
      frameId: "first-write-frame",
      status: "accepted",
    });
    adapter.observeSettlement({ ...identity("first-write-request"), status: "committed" });
    expect(adapter.assertSixGateChain({ terminal: "success" }).ok).toBe(true);
  });

  it("rejects a late receipt before the prompt frame", () => {
    const adapter = new AntigravityD4ChainAdapter();
    adapter.beginIntent({ intentId: "late-receipt", prompt: "hello" });
    adapter.observePreparedClaim({
      requestId: "late-request",
      runtimeBootId: root.runtimeBootId,
      deviceId: root.deviceId,
      workspaceId: root.workspaceId,
      executionMode: "antigravity-acp-managed",
    });
    adapter.observeLaunch(root);
    adapter.observeHandshake(identity("late-request"));
    adapter.observeSession({ ...identity("late-request"), nativeId: "late-native" });
    adapter.observeReceipt({
      ...identity("late-request"),
      frameId: "late-frame",
      status: "accepted",
    });
    adapter.observePrompt({ ...identity("late-request"), frameId: "late-frame" });
    adapter.observeSettlement({ ...identity("late-request"), status: "committed" });
    const report = adapter.assertSixGateChain({ terminal: "success" });
    expect(report.ok).toBe(false);
    expect(report.firstBrokenNode).toBe("native-frame");
    expect(report.mismatches).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: "sequence" })]),
    );
  });

  it.each([
    ["physical-root-swap", { physicalRoot: "agy-db-identity-2" }],
    ["wrong-frame", { frameId: "other-frame" }],
    ["contradictory-settlement", { settlementStatus: "unknown" as const }],
  ])("returns a precise failure for %s", (_name, mutation) => {
    const adapter = healthy();
    if ("physicalRoot" in mutation) {
      adapter.observeReceipt({
        ...identity("agy-request-1", { physicalRoot: mutation.physicalRoot }),
        frameId: "agy-frame-2",
        status: "accepted",
      });
    } else if ("frameId" in mutation) {
      const broken = healthy();
      broken.observeReceipt({
        ...identity("agy-request-1"),
        frameId: mutation.frameId,
        status: "accepted",
      });
      const report = broken.assertSixGateChain({ terminal: "success" });
      expect(report.ok).toBe(false);
      expect(report.firstBrokenNode).toBe("receipt");
      return;
    } else {
      const unknown = healthy("unknown");
      unknown.observeSettlement({ ...identity("agy-request-1"), status: "committed" });
      const report = unknown.assertSixGateChain({ terminal: "unknown" });
      expect(report.ok).toBe(false);
      expect(report.firstBrokenNode).toBe("settlement");
      return;
    }
    const report = adapter.assertSixGateChain({ terminal: "success" });
    expect(report.ok).toBe(false);
    expect(report.firstBrokenNode).toBe("receipt");
  });

  it("rejects a second settlement, which is the permit double-consumption witness", () => {
    const adapter = healthy();
    adapter.observeSettlement({ ...identity("agy-request-1"), status: "committed" });
    const report = adapter.assertSixGateChain({ terminal: "success" });
    expect(report.ok).toBe(false);
    expect(report.firstBrokenNode).toBe("settlement");
    expect(report.mismatches).toEqual(
      expect.arrayContaining([expect.objectContaining({ node: "settlement", field: "count" })]),
    );
  });

  it("keeps an unknown receipt without manufacturing settlement", () => {
    const adapter = healthy("unknown");
    const report = adapter.assertSixGateChain({ terminal: "unknown" });
    expect(report.ok).toBe(true);
    expect(report.events.some((event) => event.node === "settlement")).toBe(false);
  });

  it("rejects a request-id or runtime generation mismatch across AGY gates", () => {
    const adapter = new AntigravityD4ChainAdapter();
    adapter.beginIntent({ intentId: "identity-mismatch", prompt: "hello" });
    adapter.observePreparedClaim({
      requestId: "request-a",
      runtimeBootId: root.runtimeBootId,
      deviceId: root.deviceId,
      workspaceId: root.workspaceId,
      executionMode: "antigravity-acp-managed",
    });
    adapter.observeLaunch(root);
    adapter.observeHandshake(identity("request-a", { runtimeBootId: "boot-other" }));
    adapter.observeSession({ ...identity("request-b"), nativeId: "native-1" });
    adapter.observePrompt({ ...identity("request-b"), frameId: "frame-1" });
    adapter.observeReceipt({ ...identity("request-b"), frameId: "frame-1", status: "accepted" });
    adapter.observeSettlement({ ...identity("request-b"), status: "committed" });
    const report = adapter.assertSixGateChain({ terminal: "success" });
    expect(report.ok).toBe(false);
    expect(report.firstBrokenNode).toBe("request");
    expect(report.gateMismatches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ gate: "handshake", field: "runtimeBootId" }),
        expect.objectContaining({ gate: "session", field: "requestId" }),
      ]),
    );
  });

  it("holds a missing receipt without creating receipt or settlement nodes", () => {
    const adapter = new AntigravityD4ChainAdapter();
    adapter.beginIntent({ intentId: "missing-receipt", prompt: "hello" });
    adapter.observePreparedClaim({
      requestId: "missing-receipt-request",
      runtimeBootId: root.runtimeBootId,
      deviceId: root.deviceId,
      workspaceId: root.workspaceId,
      executionMode: "antigravity-acp-managed",
    });
    adapter.observeLaunch(root);
    adapter.observeHandshake(identity("missing-receipt-request"));
    adapter.observeSession({
      ...identity("missing-receipt-request"),
      nativeId: "missing-receipt-native",
    });
    adapter.observePrompt({
      ...identity("missing-receipt-request"),
      frameId: "missing-receipt-frame",
    });
    adapter.observeReceipt({ ...identity("missing-receipt-request") });
    const report = adapter.assertSixGateChain({ terminal: "unknown" });
    expect(report.ok).toBe(false);
    expect(report.firstBrokenNode).toBe("receipt");
    expect(report.reason).toContain("manual-hold");
    expect(report.events.some((event) => event.node === "receipt")).toBe(false);
    expect(report.events.some((event) => event.node === "settlement")).toBe(false);
  });

  it("closes every recorder write method after manual-hold", () => {
    const recorder = new D4ChainRecorder();
    const intent = recorder.recordIntent({ intentId: "held", action: "direct-send", payload: "x" });
    recorder.recordManualHold(intent, "production-fact-unlinked");
    expect(() =>
      recorder.recordIntent({ intentId: "new", action: "direct-send", payload: "x" }),
    ).toThrow(/manual-hold/);
    expect(() => recorder.recordRoot(intent, { rootId: "r", evidence: {} })).toThrow(/manual-hold/);
    expect(() =>
      recorder.recordQueueAdmission(intent, {
        queueItemId: "q",
        originRequestId: "o",
        edition: "e",
      }),
    ).toThrow(/manual-hold/);
    expect(() => recorder.recordQueueItem(intent, { queueItemId: "q", edition: "e" })).toThrow(
      /manual-hold/,
    );
    expect(() => recorder.recordRequest(intent, { requestId: "r", payloadHash: "p" })).toThrow(
      /manual-hold/,
    );
    expect(() =>
      recorder.recordDispatchAttempt(intent, {
        attemptId: "a",
        requestId: "r",
        payloadHash: "p",
      }),
    ).toThrow(/manual-hold/);
    expect(() =>
      recorder.recordNativeFrame(intent, {
        requestId: "r",
        frameId: "f",
        payloadHash: "p",
      }),
    ).toThrow(/manual-hold/);
    expect(() =>
      recorder.recordReceipt(intent, {
        requestId: "r",
        frameId: "f",
        payloadHash: "p",
        status: "accepted",
      }),
    ).toThrow(/manual-hold/);
    expect(() =>
      recorder.recordSettlement(intent, { requestId: "r", status: "committed" }),
    ).toThrow(/manual-hold/);
    expect(() => recorder.recordObservationWindow(intent, "read-to-bind", "changed")).toThrow(
      /manual-hold/,
    );
  });

  it("does not replace the first root evidence after manual-hold", () => {
    const adapter = new AntigravityD4ChainAdapter();
    adapter.beginIntent({ intentId: "held-root", prompt: "hello" });
    adapter.observeLaunch(root);
    adapter.recordManualHold("root-fact-unlinked");
    adapter.observeLaunch({ ...root, rootId: "replacement-root", physicalRoot: "other-db" });
    expect(adapter.gateEvents().map((event) => event.rootId)).toEqual([root.rootId, undefined]);
    expect(adapter.gateEvents()[0]?.physicalRoot).toBe(root.physicalRoot);
    expect(adapter.assertSixGateChain({ terminal: "manual-hold" }).reason).toContain("manual-hold");
  });
});

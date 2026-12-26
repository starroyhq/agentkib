import { describe, expect, it } from "vitest";
import {
  AntigravityD4ChainAdapter,
  type AntigravityD4Root,
} from "./fixtures/antigravity-d4-chain-adapter";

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

function healthy(status: "accepted" | "unknown" = "accepted") {
  const adapter = new AntigravityD4ChainAdapter();
  adapter.beginIntent({ intentId: "agy-intent-1", prompt: "hello" });
  adapter.observeLaunch(root);
  adapter.observeHandshake({ requestId: "agy-request-1", physicalRoot: root.physicalRoot });
  adapter.observeSession({ nativeId: "agy-native-1", physicalRoot: root.physicalRoot });
  adapter.observePrompt({ frameId: "agy-frame-1", physicalRoot: root.physicalRoot });
  adapter.observeReceipt({
    frameId: "agy-frame-1",
    status,
    physicalRoot: root.physicalRoot,
  });
  adapter.observeSettlement({
    status: status === "accepted" ? "committed" : "unknown",
    physicalRoot: root.physicalRoot,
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
    adapter.observeLaunch(root);
    adapter.observeFirstWrite({
      source: "antigravity-first-write",
      requestId: "first-write-request",
      nativeId: "first-write-native",
      rootId: root.rootId,
      workspaceId: root.workspaceId,
      runtimeBootId: root.runtimeBootId,
      deviceId: root.deviceId,
      physicalRoot: root.physicalRoot,
      serialQueueBound: root.serialQueueBound,
      workerDispatchCard: root.workerDispatchCard,
      leadTransferRevision: root.leadTransferRevision,
    });
    adapter.observePrompt({ frameId: "first-write-frame", physicalRoot: root.physicalRoot });
    adapter.observeReceipt({
      frameId: "first-write-frame",
      status: "accepted",
      physicalRoot: root.physicalRoot,
    });
    adapter.observeSettlement({ status: "committed", physicalRoot: root.physicalRoot });
    expect(adapter.assertSixGateChain({ terminal: "success" }).ok).toBe(true);
  });

  it("rejects a late receipt before the prompt frame", () => {
    const adapter = new AntigravityD4ChainAdapter();
    adapter.beginIntent({ intentId: "late-receipt", prompt: "hello" });
    adapter.observeLaunch(root);
    adapter.observeHandshake({ requestId: "late-request", physicalRoot: root.physicalRoot });
    adapter.observeSession({ nativeId: "late-native", physicalRoot: root.physicalRoot });
    adapter.observeReceipt({
      frameId: "late-frame",
      status: "accepted",
      physicalRoot: root.physicalRoot,
    });
    adapter.observePrompt({ frameId: "late-frame", physicalRoot: root.physicalRoot });
    adapter.observeSettlement({ status: "committed", physicalRoot: root.physicalRoot });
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
        frameId: "agy-frame-2",
        status: "accepted",
        physicalRoot: mutation.physicalRoot,
      });
    } else if ("frameId" in mutation) {
      const broken = healthy();
      broken.observeReceipt({
        frameId: mutation.frameId,
        status: "accepted",
        physicalRoot: root.physicalRoot,
      });
      const report = broken.assertSixGateChain({ terminal: "success" });
      expect(report.ok).toBe(false);
      expect(report.firstBrokenNode).toBe("receipt");
      return;
    } else {
      const unknown = healthy("unknown");
      unknown.observeSettlement({ status: "committed", physicalRoot: root.physicalRoot });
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
    adapter.observeSettlement({ status: "committed", physicalRoot: root.physicalRoot });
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
    adapter.observeLaunch(root);
    adapter.observeHandshake({
      requestId: "request-a",
      runtimeBootId: "boot-other",
      physicalRoot: root.physicalRoot,
    });
    adapter.observeSession({
      nativeId: "native-1",
      requestId: "request-b",
      physicalRoot: root.physicalRoot,
    });
    adapter.observePrompt({
      requestId: "request-b",
      frameId: "frame-1",
      physicalRoot: root.physicalRoot,
    });
    adapter.observeReceipt({
      requestId: "request-b",
      frameId: "frame-1",
      status: "accepted",
      physicalRoot: root.physicalRoot,
    });
    adapter.observeSettlement({ status: "committed", physicalRoot: root.physicalRoot });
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
    adapter.observeLaunch(root);
    adapter.observeHandshake({
      requestId: "missing-receipt-request",
      physicalRoot: root.physicalRoot,
    });
    adapter.observeSession({ nativeId: "missing-receipt-native", physicalRoot: root.physicalRoot });
    adapter.observePrompt({ frameId: "missing-receipt-frame", physicalRoot: root.physicalRoot });
    adapter.observeReceipt({ physicalRoot: root.physicalRoot });
    const report = adapter.assertSixGateChain({ terminal: "unknown" });
    expect(report.ok).toBe(false);
    expect(report.firstBrokenNode).toBe("receipt");
    expect(report.reason).toContain("manual-hold");
    expect(report.events.some((event) => event.node === "receipt")).toBe(false);
    expect(report.events.some((event) => event.node === "settlement")).toBe(false);
  });
});

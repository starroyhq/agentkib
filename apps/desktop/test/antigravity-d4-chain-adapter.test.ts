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
});

// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ANTIGRAVITY_EXECUTION_MODE,
  canSettleAntigravitySend,
  hasAntigravityRecoveryFence,
} from "../../../packages/backend/src/agents/antigravity/recovery-ledger";
import {
  bindWorkerReportMessage,
  rememberWorkerReport,
} from "../../../packages/backend/src/worker-report-ledger";
import {
  claimManagedCommand,
  dispatchManagedCommand,
} from "../../../packages/backend/src/managed-ledger";
import {
  controlReceiptFingerprint,
  stableJson,
} from "../../../packages/backend/src/sessions/control-receipts";

const deviceId = "desktop-local";
const identity = {
  sessionId: "agy-session",
  nativeId: "native-session",
  bindingHostId: "binding-epoch",
  slotId: "slot-a",
  leaseEpoch: 3,
};

describe("Antigravity recovery ledger proof", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function fixture() {
    const dataDir = mkdtempSync(path.join(tmpdir(), "ak-agy-recovery-ledger-"));
    roots.push(dataDir);
    const requestId = randomUUID();
    const request = { operation: "send", sessionId: identity.sessionId, requestId, deviceId };
    const evidence = {
      ...request,
      executionMode: ANTIGRAVITY_EXECUTION_MODE,
      nativeId: identity.nativeId,
      agyLease: {
        bindingHostId: identity.bindingHostId,
        slotId: identity.slotId,
        leaseEpoch: identity.leaseEpoch,
      },
    };
    claimManagedCommand(
      dataDir,
      requestId,
      identity.sessionId,
      controlReceiptFingerprint(stableJson(request)),
      deviceId,
      evidence,
    );
    dispatchManagedCommand(dataDir, requestId);
    return { dataDir, requestId, evidence };
  }

  it("keeps an unknown send fenced until its exact native message is anchored", () => {
    const f = fixture();
    expect(hasAntigravityRecoveryFence(f.dataDir, identity)).toBe(false);
    expect(canSettleAntigravitySend(f.dataDir, identity, f.requestId)).toBe(false);

    const text = "[AgentKib report] exact send";
    rememberWorkerReport(f.dataDir, identity.sessionId, {
      reportId: "report-1",
      text,
      parts: [],
    });
    bindWorkerReportMessage(
      f.dataDir,
      identity.sessionId,
      { type: "request", id: f.requestId },
      ["report-1"],
      text,
    );
    bindWorkerReportMessage(
      f.dataDir,
      identity.sessionId,
      { type: "native-message", id: "native-message-1" },
      ["report-1"],
      text,
    );
    expect(canSettleAntigravitySend(f.dataDir, identity, f.requestId)).toBe(true);
  });

  it("does not settle a receipt after the lease identity changes", () => {
    const f = fixture();
    const text = "[AgentKib report] wrong lease";
    rememberWorkerReport(f.dataDir, identity.sessionId, { reportId: "report-1", text, parts: [] });
    bindWorkerReportMessage(
      f.dataDir,
      identity.sessionId,
      { type: "request", id: f.requestId },
      ["report-1"],
      text,
    );
    bindWorkerReportMessage(
      f.dataDir,
      identity.sessionId,
      { type: "native-message", id: "native-message-1" },
      ["report-1"],
      text,
    );
    expect(
      canSettleAntigravitySend(
        f.dataDir,
        { ...identity, leaseEpoch: identity.leaseEpoch + 1 },
        f.requestId,
      ),
    ).toBe(false);
  });

  it("does not settle a legacy unknown command without a lease proof", () => {
    const f = fixture();
    const requestId = randomUUID();
    const request = { operation: "send", sessionId: identity.sessionId, requestId, deviceId };
    claimManagedCommand(
      f.dataDir,
      requestId,
      identity.sessionId,
      controlReceiptFingerprint(stableJson(request)),
      deviceId,
      { ...request, executionMode: ANTIGRAVITY_EXECUTION_MODE, nativeId: identity.nativeId },
    );
    dispatchManagedCommand(f.dataDir, requestId);
    expect(canSettleAntigravitySend(f.dataDir, identity, requestId)).toBe(false);
  });
});

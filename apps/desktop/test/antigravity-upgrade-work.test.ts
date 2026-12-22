// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
} from "../../../packages/backend/src/managed-ledger";
import {
  antigravityUpgradeBlocker,
  hasAntigravityUpgradeWork,
} from "../../../packages/backend/src/agents/antigravity/upgrade-work";
import type { ManagedBinding } from "../../../packages/backend/src/sessions/managed-binding-record";

function fixture() {
  const dataDir = mkdtempSync(path.join(tmpdir(), "ak-agy-upgrade-work-"));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  const binding: ManagedBinding = {
    sessionId: "worker-session",
    nativeId: "native-session",
    workspaceId: "workspace",
    slotId: "shared-slot",
    provider: "antigravity",
    hostId: "binding-host",
    createdAt: 1,
    retiredAt: null,
    verifiedCwd: dataDir,
    workspaceRoot: dataDir,
    storageScope: "shared-slot",
    ownershipMode: "agentkib-managed",
  };
  const host = { dataDir, runtimeBootId: "current-boot" };
  return { dataDir, binding, host };
}

function command(f: ReturnType<typeof fixture>, result?: Record<string, unknown>) {
  const requestId = randomUUID();
  const evidence = {
    operation: "send",
    executionMode: "antigravity-acp-managed",
    runtimeBootId: "old-boot",
    workspaceId: f.binding.workspaceId,
    nativeId: f.binding.nativeId,
    agyLease: { bindingHostId: f.binding.hostId, slotId: f.binding.slotId, leaseEpoch: 1 },
  };
  expect(
    claimManagedCommand(f.dataDir, requestId, f.binding.sessionId, requestId, "device", evidence),
  ).toBeNull();
  dispatchManagedCommand(f.dataDir, requestId);
  if (result) finishManagedCommand(f.dataDir, requestId, result);
  return requestId;
}

it("keeps an old dispatched command isolated", () => {
  const f = fixture();
  command(f);
  expect(hasAntigravityUpgradeWork(f.host, f.binding)).toBe(true);
});

it.each([
  { accepted: false, completed: false, controlOutcome: "not-dispatched" },
  { accepted: true, completed: true, controlOutcome: "accepted" },
])("admits an old command with a durable terminal result", (result) => {
  const f = fixture();
  command(f, result);
  expect(hasAntigravityUpgradeWork(f.host, f.binding)).toBe(false);
});

it("keeps an old command with a different lease identity isolated", async () => {
  const f = fixture();
  command(f, { accepted: false, completed: false, controlOutcome: "not-dispatched" });
  const { openManagedLedger } = await import("../../../packages/backend/src/managed-ledger");
  const db = openManagedLedger(f.dataDir, true)!;
  try {
    db.prepare(
      "UPDATE managed_commands SET evidence=json_set(evidence,'$.agyLease.slotId','other-slot')",
    ).run();
  } finally {
    db.close();
  }
  expect(hasAntigravityUpgradeWork(f.host, f.binding)).toBe(true);
});

it("keeps an old accepted-but-incomplete command isolated", () => {
  const f = fixture();
  command(f, { accepted: true, completed: false, controlOutcome: "accepted" });
  expect(hasAntigravityUpgradeWork(f.host, f.binding)).toBe(true);
});

it("keeps an old create without a physical session identity isolated", () => {
  const f = fixture();
  const requestId = randomUUID();
  const evidence = {
    operation: "create",
    executionMode: "antigravity-acp-managed",
    runtimeBootId: "old-boot",
    workspaceId: f.binding.workspaceId,
  };
  expect(
    claimManagedCommand(
      f.dataDir,
      requestId,
      `antigravity-create:${requestId}`,
      requestId,
      "device",
      evidence,
    ),
  ).toBeNull();
  dispatchManagedCommand(f.dataDir, requestId);
  expect(hasAntigravityUpgradeWork(f.host, f.binding)).toBe(true);
});

it("does not treat a current-boot command as upgrade work", () => {
  const f = fixture();
  const requestId = randomUUID();
  const evidence = {
    operation: "send",
    executionMode: "antigravity-acp-managed",
    runtimeBootId: f.host.runtimeBootId,
    workspaceId: f.binding.workspaceId,
    nativeId: f.binding.nativeId,
    agyLease: { bindingHostId: f.binding.hostId, slotId: f.binding.slotId, leaseEpoch: 1 },
  };
  expect(
    claimManagedCommand(f.dataDir, requestId, f.binding.sessionId, requestId, "device", evidence),
  ).toBeNull();
  dispatchManagedCommand(f.dataDir, requestId);
  expect(hasAntigravityUpgradeWork(f.host, f.binding)).toBe(false);
});

it.each(["exact", "wrong boot", "wrong target", "wrong request", "native start"] as const)(
  "admits only a verified zero-write claim across boots (%s)",
  (proof) => {
    const f = fixture();
    const requestId = randomUUID();
    const evidence = {
      operation: "send",
      executionMode: "antigravity-acp-managed",
      runtimeBootId: "old-boot",
      workspaceId: f.binding.workspaceId,
      ...(proof === "native start" && { turnId: "native-turn" }),
    };
    expect(
      claimManagedCommand(f.dataDir, requestId, f.binding.sessionId, requestId, "device", evidence),
    ).toBeNull();
    finishManagedCommand(f.dataDir, requestId, {
      requestId: proof === "wrong request" ? randomUUID() : requestId,
      sessionId: proof === "wrong target" ? "other-target" : f.binding.sessionId,
      runtimeBootId: proof === "wrong boot" ? "other-boot" : evidence.runtimeBootId,
      accepted: false,
      completed: false,
      controlOutcome: "not-dispatched",
    });
    expect(hasAntigravityUpgradeWork(f.host, f.binding)).toBe(proof !== "exact");
  },
);

it("identifies the original unresolved request and recomputes after it settles", () => {
  const f = fixture();
  const id = command(f);
  expect(antigravityUpgradeBlocker(f.host, f.binding)).toEqual({
    reason: "old-outcome-unconfirmed",
    blockingRequestId: id,
  });
  expect(antigravityUpgradeBlocker(f.host, f.binding)).toEqual({
    reason: "old-outcome-unconfirmed",
    blockingRequestId: id,
  });
  finishManagedCommand(f.dataDir, id, {
    accepted: false,
    completed: false,
    controlOutcome: "not-dispatched",
  });
  expect(antigravityUpgradeBlocker(f.host, f.binding)).toBeNull();
});

it("does not expose an unbound create request in the worker's diagnostics", () => {
  const f = fixture();
  const id = randomUUID();
  claimManagedCommand(f.dataDir, id, `antigravity-create:${id}`, id, "device", {
    operation: "create",
    executionMode: "antigravity-acp-managed",
    runtimeBootId: "old-boot",
    workspaceId: f.binding.workspaceId,
  });
  dispatchManagedCommand(f.dataDir, id);
  expect(antigravityUpgradeBlocker(f.host, f.binding)).toEqual({
    reason: "old-outcome-unconfirmed",
  });
});

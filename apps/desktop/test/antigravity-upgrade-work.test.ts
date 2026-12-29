// @vitest-environment node
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
  openManagedLedger,
} from "../../../packages/backend/src/managed-ledger";
import {
  antigravityUpgradeBlocker,
  hasAntigravityUpgradeWork,
} from "../../../packages/backend/src/agents/antigravity/upgrade-work";
import { readAntigravityUpgradeBlockers } from "../../../packages/backend/src/agents/antigravity/upgrade-blocker-evidence";
import { registerSharedManagedBinding } from "../../../packages/backend/src/sessions/managed-bindings";
import {
  activateSharedSlotLease,
  beginSharedSlotLease,
} from "../../../packages/backend/src/sessions/shared-slot-leases";

function fixture() {
  const dataDir = realpathSync(mkdtempSync(path.join(tmpdir(), "ak-agy-upgrade-work-")));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  const slotId = "shared-slot",
    bindingHostId = "binding-host",
    hostInstanceId = "fixture-instance";
  const intent = beginSharedSlotLease(
    dataDir,
    { authBase: dataDir, slotId, bindingHostId, hostInstanceId },
    1,
  );
  if (intent.status !== "reserved") throw Error("fixture lease unavailable");
  expect(
    activateSharedSlotLease(
      dataDir,
      intent.lease,
      { pid: 100, pgid: 100, startTime: "fixture" },
      2,
    ),
  ).toBe(true);
  const created = registerSharedManagedBinding(
    dataDir,
    {
      sessionId: "worker-session",
      nativeId: "native-session",
      workspaceId: "workspace",
      slotId,
      provider: "antigravity",
      hostId: bindingHostId,
      verifiedCwd: dataDir,
      workspaceRoot: dataDir,
      storageScope: "shared-slot",
      ownershipMode: "agentkib-managed",
    },
    intent.lease,
    3,
  );
  if (created.status !== "created") throw Error("fixture binding unavailable");
  const binding = created.binding;
  const agyLease = {
    bindingHostId,
    slotId,
    hostInstanceId,
    leaseEpoch: intent.lease.leaseEpoch,
    bindingCreatedAt: binding.createdAt,
  };
  const host = { dataDir, runtimeBootId: "current-boot" };
  return { dataDir, binding, host, agyLease };
}

function command(f: ReturnType<typeof fixture>, result?: Record<string, unknown>) {
  const requestId = randomUUID();
  const evidence = {
    operation: "send",
    requestId,
    sessionId: f.binding.sessionId,
    deviceId: "device",
    fingerprint: requestId,
    executionMode: "antigravity-acp-managed",
    runtimeBootId: "old-boot",
    workspaceId: f.binding.workspaceId,
    nativeId: f.binding.nativeId,
    agyLease: f.agyLease,
    ...(result?.accepted === true &&
      result.completed === true && {
        cliDatabaseIdentity: "fixture-original",
        agyPromptTerminal: { rpcId: "42", outcome: "completed", at: 100 },
      }),
  };
  expect(
    claimManagedCommand(
      f.dataDir,
      requestId,
      f.binding.sessionId,
      requestId,
      "device",
      evidence,
      result?.accepted === true && result.completed === true
        ? {
            version: 1,
            operation: "send",
            intentId: requestId,
            requestId,
            attemptId: requestId,
            fingerprint: requestId,
            sessionId: f.binding.sessionId,
            workspaceId: f.binding.workspaceId,
            deviceId: "device",
            runtimeBootId: evidence.runtimeBootId,
            targetIdentity: {
              sessionId: f.binding.sessionId,
              workspaceId: f.binding.workspaceId,
              deviceId: "device",
              runtimeBootId: evidence.runtimeBootId,
              nativeId: f.binding.nativeId,
              physicalLibraryIdentity: "fixture-original",
              leaseGeneration: {
                bindingHostId: f.agyLease.bindingHostId,
                slotId: f.agyLease.slotId,
                leaseEpoch: f.agyLease.leaseEpoch,
              },
            },
            source: "antigravity-managed-control",
            productionEntry: "session-provider.control",
            observedAt: 100,
          }
        : undefined,
    ),
  ).toBeNull();
  dispatchManagedCommand(f.dataDir, requestId);
  if (result)
    finishManagedCommand(f.dataDir, requestId, {
      requestId,
      sessionId: f.binding.sessionId,
      runtimeBootId: evidence.runtimeBootId,
      ...(result.accepted === true && result.completed === true && { completionObserved: true }),
      ...result,
    });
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

it("keeps an old command with a different lease identity isolated", () => {
  const f = fixture();
  command(f, { accepted: false, completed: false, controlOutcome: "not-dispatched" });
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

it("admits only the exact live claim and keeps an unaccounted same-boot attempt isolated", () => {
  const f = fixture();
  const requestId = randomUUID();
  const evidence = {
    operation: "send",
    executionMode: "antigravity-acp-managed",
    runtimeBootId: f.host.runtimeBootId,
    workspaceId: f.binding.workspaceId,
    nativeId: f.binding.nativeId,
    agyLease: f.agyLease,
  };
  expect(
    claimManagedCommand(f.dataDir, requestId, f.binding.sessionId, requestId, "device", evidence),
  ).toBeNull();
  dispatchManagedCommand(f.dataDir, requestId);
  expect(hasAntigravityUpgradeWork(f.host, f.binding)).toBe(true);
  expect(
    antigravityUpgradeBlocker(f.host, f.binding, {
      requestId,
      sessionId: f.binding.sessionId,
      fingerprint: requestId,
      deviceId: "device",
      evidence,
    }),
  ).toBeNull();
  expect(
    antigravityUpgradeBlocker(f.host, f.binding, {
      requestId,
      sessionId: f.binding.sessionId,
      fingerprint: "another-claim",
      deviceId: "device",
      evidence,
    }),
  ).not.toBeNull();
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

it.each([
  { queuedSubmission: { status: "pending" } },
  { status: "queued" },
  { status: "unknown" },
  { deviceId: "some-other-device" },
  { operation: "settings" },
  { workspaceId: "another-workspace" },
  { expectedRevision: 99 },
  { nativeRequestId: "claimed-native-request" },
  { executionMode: "devin-print" },
  { completionObserved: true },
])("does not promote a contradicted zero-write receipt into upgrade permission (%j)", (fields) => {
  const f = fixture();
  const requestId = command(f, {
    accepted: false,
    completed: false,
    controlOutcome: "not-dispatched",
    ...fields,
  });
  expect(antigravityUpgradeBlocker(f.host, f.binding)).toEqual({
    reason: "old-outcome-unconfirmed",
    blockingRequestId: requestId,
  });
  expect(
    readAntigravityUpgradeBlockers(f.host, f.binding, { receiptDeviceId: "device" }, { requestId }),
  ).toMatchObject({
    status: "readable",
    blockers: [{ acceptance: "possibly-dispatched", receiptRequestId: requestId }],
  });
});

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
    requestId: id,
    sessionId: f.binding.sessionId,
    runtimeBootId: "old-boot",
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

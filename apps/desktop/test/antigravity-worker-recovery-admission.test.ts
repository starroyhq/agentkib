// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  claimManagedCommand,
  finishManagedCommand,
  openManagedLedger,
} from "../../../packages/backend/src/managed-ledger";
import {
  projectLocalWorkerRecovery,
  recheckLocalWorker,
} from "../../../packages/backend/src/orchestration/cold-worker-recovery";
import { resolvedLeadDeletions } from "../../../packages/backend/src/orchestration/deleted-leads";
import type { LaneHost } from "../../../packages/backend/src/orchestration/lane-host";
import {
  defaultLeadScope,
  LeadRegistry,
  type Lane,
} from "../../../packages/backend/src/orchestration-registry";
import { OrchestrationService } from "../../../packages/backend/src/orchestration-service";
import { PROJECT_AGENT_LOCAL_OWNER } from "../../../packages/backend/src/orchestration-request";

const leadId = "lead";
const workspaceId = "workspace";
const originalDevice = "paired-original-device";
const scope = { sessionId: leadId, deviceId: PROJECT_AGENT_LOCAL_OWNER };
const blocked = { status: "blocked", blocker: { reason: "old-binding-unverified" } } as const;
type Check = NonNullable<NonNullable<LaneHost["workerRecovery"]>["antigravity"]>;

function fixture(count = 1, owner = scope.deviceId) {
  const dataDir = mkdtempSync(path.join(tmpdir(), "ak-worker-recovery-admission-"));
  const registry = new LeadRegistry(dataDir, "boot");
  const lead = registry.create({
    sessionId: leadId,
    deviceId: owner,
    createdAt: new Date().toISOString(),
    scope: defaultLeadScope([workspaceId]),
    paused: false,
    reason: null,
  });
  const workers = Array.from({ length: count }, (_, index): Lane => ({
    id: randomUUID(),
    name: `worker-${index + 1}`,
    sessionId: `worker-session-${index + 1}`,
    agent: "antigravity",
    workspaceId,
    policyId: null,
    title: null,
    createdAt: lead.createdAt,
    reportedTurns: [],
    lastReport: null,
  }));
  registry.update(leadId, (record) => (record.lanes = workers));
  const state = { leadIndexed: true, enabled: true };
  const check = vi.fn<Check>(async () => blocked);
  const enabledFor = { antigravity: () => state.enabled } as Readonly<
    Record<string, () => boolean>
  >;
  const lanes: LaneHost = {
    antigravityAcpEnabled: true,
    projectAgentPlatform: "darwin",
    providerEnabled: (agent) => enabledFor[agent ?? ""]?.() ?? true,
    session: (id) => {
      if (id === leadId)
        return state.leadIndexed ? { agent: "codex", workspaceId, title: null } : null;
      return workers.some(({ sessionId }) => sessionId === id)
        ? { agent: "antigravity", workspaceId, title: null }
        : null;
    },
    live: async () => ({ status: "idle", sendEnabled: true, stopEnabled: false }),
    events: async () => [],
    workspaces: () => [{ id: workspaceId, name: "Fixture" }],
    control: vi.fn(),
    workerRecovery: { antigravity: check },
  };
  const service = new OrchestrationService(dataDir, "boot", lanes, () => false);
  onTestFinished(async () => {
    await service.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const context = {
    registry,
    lanes,
    closed: () => false,
    enabledLead: () => true,
    restarting: () => false,
    inAssignedWorkspace: () => true,
  };
  function confirmDelete(createdAt = lead.createdAt) {
    state.leadIndexed = false;
    const requestId = randomUUID();
    claimManagedCommand(dataDir, requestId, leadId, requestId, scope.deviceId, {
      operation: "delete",
      projectAgentLeadCreatedAt: createdAt,
    });
    finishManagedCommand(dataDir, requestId, {
      sessionId: leadId,
      requestId,
      accepted: true,
      completed: true,
      deleted: true,
      controlOutcome: "accepted",
    });
    if (createdAt !== lead.createdAt) {
      const db = openManagedLedger(dataDir)!;
      try {
        db.prepare(
          "UPDATE managed_commands SET evidence=json_set(evidence,'$.projectAgentLeadCreatedAt',?) WHERE request_id=?",
        ).run(createdAt, requestId);
      } finally {
        db.close();
      }
    }
  }
  const project = () => projectLocalWorkerRecovery(service, scope, () => service.overview(leadId));
  return { lead, workers, check, registry, state, context, service, project, confirmDelete };
}

it("checks the actual idle overview for a cold blocked worker", async () => {
  const f = fixture();
  const result = await f.project();
  expect(result?.workers).toMatchObject([
    { recoveryRecheck: true, recoveryEvidence: blocked, status: "unavailable" },
  ]);
  expect(f.check).toHaveBeenCalledOnce();
});

it("leaves healthy resident and known non-shared idle workers available", async () => {
  const f = fixture(2);
  f.check.mockImplementation(async (sessionId) =>
    sessionId === f.workers[0]!.sessionId
      ? { status: "verified", attachment: "resident" }
      : { status: "blocked", blocker: { reason: "binding-unverified" } },
  );
  const result = await f.project();
  expect(result?.workers).toMatchObject([{ status: "idle" }, { status: "idle" }]);
  for (const row of result?.workers as object[]) expect(row).not.toHaveProperty("recoveryRecheck");
});

it("keeps the row of a disabled provider without recheck authority", async () => {
  const f = fixture();
  f.state.enabled = false;
  const result = await f.project();
  expect(result?.workers).toMatchObject([{ sessionId: f.workers[0]!.sessionId }]);
  expect((result?.workers as object[])[0]).not.toHaveProperty("recoveryRecheck");
  expect(f.check).not.toHaveBeenCalled();
});

it("does not attach a reassigned worker's authority to an in-flight old overview", async () => {
  const f = fixture();
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  f.context.lanes.live = async () => {
    entered.resolve();
    await released.promise;
    return { status: "unavailable" };
  };
  const old = f.project();
  expect(
    await Promise.race([entered.promise.then(() => "started"), old.then(() => "returned")]),
  ).toBe("started");
  f.registry.update(leadId, (lead) => {
    lead.lanes = lead.lanes.map((lane) => ({ ...lane, id: randomUUID() }));
  });
  released.resolve();
  expect((await old)?.workers).toEqual([]);
  expect(f.check).not.toHaveBeenCalled();
  expect((await f.project())?.workers).toMatchObject([{ recoveryRecheck: true }]);
});

it.each(["remove", "revoke", "delete"] as const)(
  "withdraws prior results when the assignment changes before batch delivery (%s)",
  async (change) => {
    const f = fixture(2);
    f.context.lanes.live = async () => ({ status: "unavailable" });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    f.check.mockImplementation(async (sessionId) => {
      if (sessionId === f.workers[1]!.sessionId) {
        entered.resolve();
        await release.promise;
      }
      return blocked;
    });
    const projected = f.project();
    expect(
      await Promise.race([entered.promise.then(() => "started"), projected.then(() => "returned")]),
    ).toBe("started");
    if (change === "remove")
      f.registry.update(leadId, (lead) => (lead.lanes = lead.lanes.slice(1)));
    if (change === "revoke") f.service.invalidateDevice(scope.deviceId);
    if (change === "delete") f.confirmDelete();
    release.resolve();
    const result = await projected;
    if (change === "remove")
      expect(result?.workers).toMatchObject([
        { sessionId: f.workers[1]!.sessionId, recoveryRecheck: true },
      ]);
    else expect(result).toBeNull();
  },
);

it("keeps the local takeover card available after the original device is revoked", async () => {
  const f = fixture(1, originalDevice);
  const blockingRequestId = randomUUID();
  f.check.mockResolvedValue({ ...blocked, blocker: { ...blocked.blocker, blockingRequestId } });
  expect((await f.project())?.workers).toMatchObject([
    { recoveryEvidence: { blocker: { blockingRequestId } } },
  ]);
  f.check.mockClear();
  f.service.invalidateDevice(originalDevice);
  const overview = await f.project();
  expect(overview).toMatchObject({
    sessionId: leadId,
    paused: true,
    reason: "authorization-changed",
    scope: expect.any(Object),
    workers: [{ sessionId: f.workers[0]!.sessionId }],
  });
  expect(JSON.stringify(overview)).not.toContain(blockingRequestId);
  const [row] = overview?.workers as object[];
  for (const field of ["recoveryRecheck", "recoveryScope", "recoveryEvidence"])
    expect(row).not.toHaveProperty(field);
  await expect(recheckLocalWorker(f.context, scope, f.workers[0]!.sessionId)).rejects.toThrow(
    "worker-not-assigned",
  );
  expect(f.check).not.toHaveBeenCalled();
  expect(f.registry.observeLead(leadId)).toMatchObject({
    deviceId: originalDevice,
    paused: true,
  });

  expect(f.service.resume(leadId, scope.deviceId)).toMatchObject({
    deviceId: scope.deviceId,
    paused: false,
    reason: null,
  });
  expect((await f.project())?.workers).toMatchObject([{ recoveryRecheck: true }]);
});

it.each(["takeover", "delete"] as const)(
  "withdraws an in-flight local takeover card if the paused delegation changes (%s)",
  async (change) => {
    const f = fixture(1, originalDevice);
    f.service.invalidateDevice(originalDevice);
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    f.context.lanes.live = async () => {
      entered.resolve();
      await released.promise;
      return { status: "unavailable" };
    };
    const pending = f.project();
    expect(
      await Promise.race([entered.promise.then(() => "started"), pending.then(() => "returned")]),
    ).toBe("started");
    if (change === "takeover") f.service.resume(leadId, scope.deviceId);
    else f.confirmDelete();
    released.resolve();
    expect(await pending).toBeNull();
    expect(f.check).not.toHaveBeenCalled();
  },
);

it("rejects explicit recheck and projection after a confirmed deletion", async () => {
  const f = fixture();
  f.confirmDelete();
  await expect(recheckLocalWorker(f.context, scope, f.workers[0]!.sessionId)).rejects.toThrow(
    "worker-not-assigned",
  );
  expect(f.check).not.toHaveBeenCalled();
  expect(await f.project()).toBeNull();
});

it.each([true, false])(
  "checks the deletion receipt generation without reading other lead fields (matches: %s)",
  (matches) => {
    const f = fixture();
    f.confirmDelete(matches ? f.lead.createdAt : "2000-01-01T00:00:00.000Z");
    const candidate = {
      sessionId: f.lead.sessionId,
      createdAt: f.lead.createdAt,
      get lanes() {
        throw new Error("Deletion receipt lookup read unrelated lead fields");
      },
    };

    const database = openManagedLedger(f.registry.dataDir)!;
    try {
      expect(resolvedLeadDeletions(database, [candidate])).toEqual(
        new Set(matches ? [candidate.sessionId] : []),
      );
    } finally {
      database.close();
    }
  },
);

it("does not consult recovery evidence from maintenance scans", async () => {
  const f = fixture();
  await f.service.catchUp();
  expect(f.check).not.toHaveBeenCalled();
});

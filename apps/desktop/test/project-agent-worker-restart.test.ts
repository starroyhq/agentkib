import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
  openManagedLedger,
} from "../../../packages/backend/src/managed-ledger";
import { delegatedAcpRestartHost } from "../../../packages/backend/src/managed/effect-handoff";
import { withInternalLeadCallerWait } from "../../../packages/backend/src/orchestration/caller-wait";
import { readControlReceipt } from "../../../packages/backend/src/control-receipt";
import {
  pendingWorkerRestartLeases,
  retireWorkerRestartLease,
} from "../../../packages/backend/src/orchestration-worker-restart-recovery";
import {
  OrchestrationService,
  type LaneHost,
  type WorkerRestartRequest,
  type WorkerRestartResult,
} from "../../../packages/backend/src/orchestration-service";

const owner = { sessionId: "lead", deviceId: "desktop-local", workspaceId: "workspace" };
const worker = "worker";
const hour = 60 * 60_000;
const now = Date.parse("2026-11-21T00:00:00Z");
const accepted: WorkerRestartResult = { accepted: true, controlOutcome: "accepted" };

let dataDir: string;
const services: OrchestrationService[] = [];
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "agentkib-worker-restart-"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
});

afterEach(async () => {
  for (const service of services.splice(0)) await service.close();
  vi.useRealTimers();
  rmSync(dataDir, { recursive: true, force: true });
});

function fixture(agent = "codex", reconcileWorkerRestart?: LaneHost["reconcileWorkerRestart"]) {
  const live: Record<string, unknown> = {
    executionLocation: "agentkib",
    workspaceId: owner.workspaceId,
    runtimeBootId: "worker-boot",
    revision: 12,
    status: "running",
    turnId: "turn",
  };
  const restart = vi.fn<NonNullable<LaneHost["restart"]>>(async (_request, beforeDispatch) => {
    beforeDispatch();
    return accepted;
  });
  const sent = vi.fn(() => false);
  const readLive = vi.fn(async () => live);
  const host: LaneHost = {
    antigravityAcpEnabled: agent === "antigravity",
    projectAgentPlatform: "darwin",
    restart,
    reconcileWorkerRestart,
    live: readLive,
    control: async () => {
      throw new Error("unexpected ordinary session control");
    },
    events: async () => [],
    session: (id) => ({
      agent: id === owner.sessionId ? "claude-code" : agent,
      workspaceId: owner.workspaceId,
      title: null,
    }),
    managed: async () => true,
    workspaces: () => [{ id: owner.workspaceId, name: "Workspace" }],
  };
  const open = (boot = "boot-1") => {
    const service = new OrchestrationService(
      dataDir,
      boot,
      host,
      (id) => id === owner.sessionId,
      sent,
    );
    services.push(service);
    return service;
  };
  return { open, live, readLive, restart, sent };
}

async function assign(service: OrchestrationService) {
  await service.assignWorkers({ ...owner, workers: [worker] });
}

async function restart(service: OrchestrationService, name = "worker-1") {
  const result = await withInternalLeadCallerWait((callerWait) =>
    service.call(owner.sessionId, "worker_restart", { worker: name }, { callerWait }),
  );
  return JSON.parse(result.text);
}

describe("Project Agent Worker restart", () => {
  it.each(["codex", "claude-code", "devin", "antigravity"])(
    "binds a supported %s restart to the assigned session, revision and device",
    async (agent) => {
      const f = fixture(agent);
      const service = f.open();
      await assign(service);
      const reply = await restart(service);
      expect(reply).toMatchObject({ accepted: true, requestId: expect.any(String) });
      expect(f.restart.mock.calls[0]?.[3]).toEqual(
        delegatedAcpRestartHost(agent) ? expect.any(Object) : undefined,
      );
      expect(f.restart.mock.calls[0]?.[0]).toEqual({
        ...owner,
        sessionId: worker,
        requestId: reply.requestId,
        runtimeBootId: "worker-boot",
        expectedRevision: 12,
        turnId: "turn",
        experimentalEnabled: true,
      });
      expect(service.status(owner.sessionId)?.records).toContainEqual(
        expect.objectContaining({
          kind: "restart",
          requestId: reply.requestId,
          outcome: "accepted",
        }),
      );
      expect(f.sent).toHaveBeenCalledExactlyOnceWith(
        owner.sessionId,
        owner.deviceId,
        expect.stringContaining("restart action accepted"),
        expect.any(Function),
        expect.stringMatching(/^[a-f0-9-]{36}$/),
        { count: 1, since: now, sourceLaneIds: [service.status(owner.sessionId)!.lanes[0]!.id] },
      );
    },
  );

  it.each(["devin", "antigravity"])(
    "refuses %s restart without the original Lead waiter",
    async (agent) => {
      const f = fixture(agent);
      const service = f.open();
      await assign(service);
      const reply = await service.call(owner.sessionId, "worker_restart", { worker: "worker-1" });
      expect(JSON.parse(reply.text)).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "lead-unavailable",
      });
      expect(f.restart).not.toHaveBeenCalled();
    },
  );

  it("does not dispatch a restart for an AgentKib-run DeepSeek Harness Worker", async () => {
    const f = fixture("deepseek-harness");
    const service = f.open();
    await assign(service);
    expect(await restart(service)).toEqual({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "worker-restart-unsupported",
    });
    expect(f.restart).not.toHaveBeenCalled();
  });

  it.each(["worker-restart-not-ready", "worker-restart-native-input-pending"])(
    "returns the Claude restart refusal %s without dispatching",
    async (reason) => {
      const f = fixture("claude-code");
      const service = f.open();
      await assign(service);
      f.restart.mockResolvedValueOnce({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason,
      });
      const reply = await restart(service);
      expect(reply).toEqual({
        accepted: false,
        controlOutcome: "not-dispatched",
        requestId: expect.any(String),
        reason,
      });
      expect(f.restart).toHaveBeenCalledOnce();
      expect(f.restart.mock.calls[0]?.[0].requestId).toBe(reply.requestId);
      expect(service.status(owner.sessionId)?.records.some(({ kind }) => kind === "restart")).toBe(
        false,
      );
      expect(f.sent).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["claude-code", "terminal", "claude-follower"],
    ["codex", "external", "codex-follower"],
    ["deepseek-harness", "external", "dsh-follower"],
    ["devin", "external", "devin-managed"],
    ["antigravity", "external", "acp-managed"],
  ])("leaves the %s %s Worker to the user and reports only once", async (agent, location, mode) => {
    const f = fixture(agent);
    const service = f.open();
    await assign(service);
    f.live.executionLocation = location;
    f.live.executionMode = mode;
    expect(await restart(service)).toEqual({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "worker-restart-user-only",
    });
    expect(await restart(service)).toEqual({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "worker-restart-user-only",
    });
    expect(f.restart).not.toHaveBeenCalled();
    expect(f.sent).toHaveBeenCalledExactlyOnceWith(
      owner.sessionId,
      owner.deviceId,
      expect.stringContaining("requires user action"),
      expect.any(Function),
      expect.stringMatching(/^[a-f0-9-]{36}$/),
      { count: 1, since: now, sourceLaneIds: [service.status(owner.sessionId)!.lanes[0]!.id] },
    );
  });

  it("rejects an unassigned name, a moved workspace and paused delegation", async () => {
    const f = fixture();
    const service = f.open();
    await assign(service);
    expect(await restart(service, "worker-2")).toMatchObject({ reason: "worker-not-assigned" });
    f.live.workspaceId = "other";
    expect(await restart(service)).toMatchObject({ reason: "workspace-not-allowed" });
    f.live.workspaceId = owner.workspaceId;
    service.pause(owner.sessionId);
    expect(await restart(service)).toMatchObject({ reason: "delegation-paused" });
    expect(f.restart).not.toHaveBeenCalled();
  });

  it("rechecks delegation before dispatch and never consumes an attempt on refusal", async () => {
    const f = fixture();
    const service = f.open();
    await assign(service);
    f.restart.mockImplementationOnce(async (_request, beforeDispatch) => {
      service.pause(owner.sessionId);
      beforeDispatch();
      throw new Error("unexpected dispatch");
    });
    expect(await restart(service)).toMatchObject({ reason: "delegation-paused" });
    expect(service.status(owner.sessionId)?.records.some(({ kind }) => kind === "restart")).toBe(
      false,
    );
    service.resume(owner.sessionId, owner.deviceId);
    for (let i = 0; i < 3; i++) expect(await restart(service)).toMatchObject({ accepted: true });
  });

  it.each(["auto-turn-limit", "restart-confirmation-required"])(
    "keeps a revoked device paused after a user message during %s",
    async (reason) => {
      const f = fixture();
      const service = f.open();
      await assign(service);
      service.pause(owner.sessionId, reason);
      service.invalidateDevice(owner.deviceId);
      service.userSpoke(owner.sessionId);
      expect(await restart(service)).toMatchObject({
        reason: "delegation-paused",
        why: "authorization-changed",
      });
      expect(f.restart).not.toHaveBeenCalled();
    },
  );

  it("does not dispatch a second restart while the first waits for its receipt", async () => {
    const f = fixture();
    const service = f.open();
    await assign(service);
    let finish!: (result: WorkerRestartResult) => void;
    f.restart.mockImplementationOnce(async (_request, beforeDispatch) => {
      beforeDispatch();
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const first = restart(service);
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    expect(await restart(service)).toMatchObject({ reason: "worker-restart-in-progress" });
    finish(accepted);
    expect(await first).toMatchObject({ accepted: true });
    expect(f.restart).toHaveBeenCalledTimes(1);
  });

  it("enforces a rolling three-attempt budget across reassignment and host restart", async () => {
    const f = fixture();
    const original = f.open();
    await assign(original);
    for (let i = 0; i < 3; i++) {
      vi.setSystemTime(now + i * 60_000);
      expect(await restart(original)).toMatchObject({ accepted: true });
    }
    original.removeWorker(owner.sessionId, worker);
    await assign(original);
    await original.close();

    const restored = f.open("boot-2");
    restored.resume(owner.sessionId, owner.deviceId);
    vi.setSystemTime(now + hour - 1);
    const limited = {
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "worker-restart-rate-limit",
      retryAt: now + hour,
    };
    expect(await restart(restored)).toEqual(limited);
    expect(await restart(restored)).toEqual(limited);
    expect(f.restart).toHaveBeenCalledTimes(3);
    expect(f.sent.mock.calls).toHaveLength(4);
    expect(f.sent).toHaveBeenLastCalledWith(
      owner.sessionId,
      owner.deviceId,
      expect.stringContaining("Requires user action"),
      expect.any(Function),
      expect.stringMatching(/^[a-f0-9-]{36}$/),
      {
        count: 1,
        since: now + hour - 1,
        sourceLaneIds: [restored.status(owner.sessionId)!.lanes[0]!.id],
      },
    );
    vi.setSystemTime(now + hour);
    expect(await restart(restored)).toMatchObject({ accepted: true });
  });

  it("keeps the original unknown restart result if report bookkeeping fails", async () => {
    const f = fixture();
    const service = f.open();
    await assign(service);
    const update = vi.spyOn(service.registry, "update");
    f.restart.mockImplementationOnce(async () => {
      update.mockImplementationOnce(() => {
        throw new Error("fixture report write failed");
      });
      return {
        accepted: false,
        controlOutcome: "unknown",
        reason: "control-outcome-unconfirmed",
        requestId: "original-unconfirmed-restart",
      };
    });
    try {
      expect(await restart(service)).toEqual({
        accepted: false,
        controlOutcome: "unknown",
        outcome: "unknown",
        reason: "control-outcome-unconfirmed",
        requestId: "original-unconfirmed-restart",
      });
      expect(f.restart).toHaveBeenCalledTimes(1);
    } finally {
      update.mockRestore();
    }
  });

  it("blocks new restart dispatches until the ambiguous native receipt is settled", async () => {
    const f = fixture();
    const original = f.open();
    await assign(original);
    let prior!: WorkerRestartRequest;
    f.restart.mockImplementationOnce(async (request, beforeDispatch) => {
      prior = request;
      claimManagedCommand(
        dataDir,
        request.requestId,
        request.sessionId,
        "restart",
        request.deviceId,
        {
          operation: "worker-restart",
          executionMode: "codex-managed",
          runtimeBootId: request.runtimeBootId,
          workspaceId: request.workspaceId,
        },
      );
      beforeDispatch();
      return { accepted: false, controlOutcome: "unknown", reason: "control-outcome-unconfirmed" };
    });
    expect(await restart(original)).toMatchObject({
      outcome: "unknown",
      requestId: prior.requestId,
    });
    await original.close();

    const restored = f.open("boot-2");
    restored.resume(owner.sessionId, owner.deviceId);
    expect(await restart(restored)).toEqual({
      accepted: false,
      controlOutcome: "unknown",
      reason: "worker-restart-outcome-unknown",
      outcome: "unknown",
      requestId: prior.requestId,
    });
    expect(f.restart).toHaveBeenCalledTimes(1);
    dispatchManagedCommand(dataDir, prior.requestId);
    expect(await restart(restored)).toMatchObject({
      outcome: "unknown",
      requestId: prior.requestId,
    });
    expect(f.restart).toHaveBeenCalledTimes(1);
    finishManagedCommand(dataDir, prior.requestId, accepted);
    expect(await restart(restored)).toMatchObject({ accepted: true });
    expect(f.restart).toHaveBeenCalledTimes(2);
  });

  it.each([
    { kind: "accepted", status: "accepted", result: accepted },
    {
      kind: "not-dispatched",
      status: "not-dispatched",
      result: { accepted: false, controlOutcome: "not-dispatched" },
    },
    {
      kind: "native Codex acceptance",
      status: "accepted",
      result: { accepted: true, completed: true },
    },
  ])(
    "clears the reservation for a settled $kind receipt without retrying",
    async ({ result, status }) => {
      const reconcile = vi.fn(async () => false);
      const f = fixture("codex", reconcile);
      const original = f.open();
      await assign(original);
      let prior!: WorkerRestartRequest;
      f.restart.mockImplementationOnce(async (request, beforeDispatch) => {
        prior = request;
        claimManagedCommand(
          dataDir,
          request.requestId,
          request.sessionId,
          "restart",
          request.deviceId,
          {
            operation: "worker-restart",
            workspaceId: request.workspaceId,
            runtimeBootId: request.runtimeBootId,
            executionMode: "codex-managed",
          },
        );
        beforeDispatch();
        dispatchManagedCommand(dataDir, request.requestId);
        return {
          accepted: false,
          controlOutcome: "unknown",
          reason: "control-outcome-unconfirmed",
        };
      });
      expect(await restart(original)).toMatchObject({ controlOutcome: "unknown" });
      await original.close();
      finishManagedCommand(dataDir, prior.requestId, result);
      const binding = { requestId: prior.requestId, deviceId: prior.deviceId };
      const receipt = readControlReceipt(dataDir, binding);
      expect(receipt).toMatchObject({ status, ack: result });
      const restored = f.open("fresh-boot");
      expect(pendingWorkerRestartLeases(dataDir)).toMatchObject([
        { requestId: prior.requestId, phase: "resolved" },
      ]);
      await restored.catchUp();
      expect(restored.registry.workerRestartWindow(worker).pending).toBeNull();
      expect(readControlReceipt(dataDir, binding)).toEqual(receipt);
      expect(reconcile).not.toHaveBeenCalled();
      expect(f.restart).toHaveBeenCalledTimes(1);
    },
  );

  it("automatically releases an abandoned reservation without replaying or rewriting its terminal unknown", async () => {
    let writerActive = true;
    const f = fixture(
      "codex",
      async (lease) => !writerActive && retireWorkerRestartLease(dataDir, lease),
    );
    const original = f.open();
    await assign(original);
    let prior!: WorkerRestartRequest;
    f.restart.mockImplementationOnce(async (request, beforeDispatch) => {
      prior = request;
      claimManagedCommand(
        dataDir,
        request.requestId,
        request.sessionId,
        "restart",
        request.deviceId,
        {
          operation: "worker-restart",
          workspaceId: request.workspaceId,
          runtimeBootId: request.runtimeBootId,
          executionMode: "codex-managed",
        },
      );
      beforeDispatch();
      dispatchManagedCommand(dataDir, request.requestId);
      const result = {
        accepted: false,
        controlOutcome: "unknown",
        reason: "control-outcome-unconfirmed",
      } as const;
      finishManagedCommand(dataDir, request.requestId, result);
      return result;
    });
    expect(await restart(original)).toMatchObject({ controlOutcome: "unknown" });
    const binding = { requestId: prior.requestId, deviceId: prior.deviceId };
    const receipt = readControlReceipt(dataDir, binding);
    await original.close();

    const restored = f.open("fresh-boot");
    restored.resume(owner.sessionId, owner.deviceId);
    await restored.catchUp();
    expect(restored.registry.workerRestartWindow(worker).pending?.requestId).toBe(prior.requestId);
    expect(await restart(restored)).toMatchObject({ reason: "worker-restart-outcome-unknown" });
    writerActive = false;
    await restored.catchUp();
    expect(restored.registry.workerRestartWindow(worker).pending).toBeNull();
    expect(readControlReceipt(dataDir, binding)).toEqual(receipt);
    expect(f.restart).toHaveBeenCalledTimes(1);

    // The two additional explicit attempts use new IDs. The abandoned attempt still counts.
    for (let count = 0; count < 2; count++)
      expect(await restart(restored)).toMatchObject({
        accepted: true,
        requestId: expect.not.stringMatching(prior.requestId),
      });
    expect(await restart(restored)).toMatchObject({ reason: "worker-restart-rate-limit" });
    expect(f.restart).toHaveBeenCalledTimes(3);
  });

  it("settles a previous-boot restart claim that was never reserved or dispatched", async () => {
    let writerReleased = false;
    const reconcile = vi.fn<NonNullable<LaneHost["reconcileWorkerRestart"]>>(
      async (lease) => writerReleased && retireWorkerRestartLease(dataDir, lease),
    );
    const f = fixture("claude-code", reconcile);
    const original = f.open();
    await assign(original);
    const binding = {
      requestId: "28390f10-b681-4119-872a-e55abdaf3778",
      deviceId: owner.deviceId,
    };
    claimManagedCommand(dataDir, binding.requestId, worker, "restart", binding.deviceId, {
      operation: "worker-restart",
      workspaceId: owner.workspaceId,
      runtimeBootId: "boot-1",
      executionMode: "claude-managed",
    });
    expect(original.registry.workerRestartWindow(worker).pending).toBeNull();
    await original.catchUp();
    expect(reconcile).not.toHaveBeenCalled();
    await original.close();

    const restored = f.open("boot-2");
    restored.resume(owner.sessionId, owner.deviceId);
    await restored.catchUp();
    expect(reconcile).toHaveBeenCalledWith(
      expect.objectContaining({
        ...binding,
        phase: "prepared",
        runtimeBootId: "boot-1",
        orphanedAtBootId: "boot-2",
      }),
    );
    expect(readControlReceipt(dataDir, binding)).toMatchObject({ status: "unknown", ack: null });

    writerReleased = true;
    await restored.catchUp();
    expect(readControlReceipt(dataDir, binding)).toMatchObject({
      status: "not-dispatched",
      ack: { reason: "request-interrupted", requestId: binding.requestId },
    });
    expect(f.restart).not.toHaveBeenCalled();
    expect(restored.registry.workerRestartWindow(worker)).toEqual({ pending: null, retryAt: null });
    for (let count = 0; count < 3; count++)
      expect(await restart(restored)).toMatchObject({ accepted: true });
    expect(await restart(restored)).toMatchObject({ reason: "worker-restart-rate-limit" });
  });

  it("keeps a prepared claim when a reservation appears during recovery", async () => {
    const binding = {
      requestId: "50ba1dc6-bccc-444e-9167-76f08e0283e3",
      deviceId: owner.deviceId,
    };
    const reconcile = vi.fn<NonNullable<LaneHost["reconcileWorkerRestart"]>>(async (lease) => {
      expect(lease.orphanedAtBootId).toBe("boot-2");
      service.registry.reserveWorkerRestart(
        owner.sessionId,
        lane,
        binding.deviceId,
        binding.requestId,
      );
      return retireWorkerRestartLease(dataDir, lease);
    });
    const f = fixture("claude-code", reconcile);
    const service = f.open("boot-2");
    await assign(service);
    const lane = service.status(owner.sessionId)!.lanes[0]!;
    claimManagedCommand(dataDir, binding.requestId, worker, "restart", binding.deviceId, {
      operation: "worker-restart",
      workspaceId: owner.workspaceId,
      runtimeBootId: "boot-1",
      executionMode: "claude-managed",
    });
    await service.catchUp();
    expect(reconcile).toHaveBeenCalledOnce();
    expect(service.registry.workerRestartWindow(worker).pending).toEqual(binding);
    expect(readControlReceipt(dataDir, binding)).toMatchObject({ status: "unknown", ack: null });
    expect(f.restart).not.toHaveBeenCalled();
  });

  it("still observes assigned Workers when the restart ledger query fails", async () => {
    const reconcile = vi.fn(async () => false);
    const f = fixture("claude-code", reconcile);
    const service = f.open();
    await assign(service);
    const ledger = openManagedLedger(dataDir)!;
    try {
      ledger.exec("CREATE TABLE orchestration_worker_restarts (request_id TEXT PRIMARY KEY)");
    } finally {
      ledger.close();
    }
    f.readLive.mockClear();
    await service.catchUp();
    expect(f.readLive.mock.calls.length).toBeGreaterThan(0);
    expect(reconcile).not.toHaveBeenCalled();
  });
});

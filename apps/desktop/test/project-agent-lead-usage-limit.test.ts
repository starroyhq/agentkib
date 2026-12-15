import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LeadReportNotDispatched,
  MessageLeadReports,
} from "../../../packages/backend/src/message-lead-reports";
import {
  OrchestrationService,
  type LaneHost,
} from "../../../packages/backend/src/orchestration-service";

const owner = { sessionId: "lead", deviceId: "desktop-local", workspaceId: "workspace" };
const worker = "worker";
const start = new Date("2026-11-21T00:00:00.000Z");

let directory: string;
const services: OrchestrationService[] = [];
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "agentkib-lead-limit-"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start);
});

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.close()));
  vi.useRealTimers();
  rmSync(directory, { recursive: true, force: true });
});

type LimitSignal = OrchestrationService["leadLimited"];
type ProviderUsage = NonNullable<LaneHost["leadUsage"]>;

function harness(
  agent: "codex" | "deepseek-harness" | "claude-code" | "devin",
  initialLive: Record<string, unknown>,
  limited: LimitSignal = () => false,
  sendReport: OrchestrationService["sendReport"] = () => false,
  leadUsage?: ProviderUsage,
) {
  let readLead = async () => initialLive;
  const readUsage = vi.fn<ProviderUsage>(leadUsage);
  const resumeDueUsageLimit = vi.fn();
  const delivered = vi.fn(sendReport);
  const control = vi.fn(async () => ({ accepted: true }));
  const lanes: LaneHost = {
    control,
    live: async (id) =>
      id === owner.sessionId
        ? readLead()
        : {
            status: "idle",
            executionMode: "codex-managed",
            sendEnabled: true,
            runtimeBootId: "worker-boot",
            revision: 1,
            workspaceId: owner.workspaceId,
          },
    events: async () => [],
    session: (id) => ({
      agent: id === owner.sessionId ? agent : "codex",
      workspaceId: owner.workspaceId,
      title: null,
    }),
    managed: async () => true,
    leadUsage: readUsage,
    resumeDueUsageLimit,
    workspaces: () => [{ id: owner.workspaceId, name: "Workspace" }],
  };
  function open(bootId: string) {
    const service = new OrchestrationService(
      directory,
      bootId,
      lanes,
      (id) => id === owner.sessionId,
      delivered,
      () => 0,
      limited,
    );
    services.push(service);
    return service;
  }
  return {
    open,
    delivered,
    control,
    leadUsage: readUsage,
    resumeDueUsageLimit,
    read: (next: () => Promise<Record<string, unknown>>) => {
      readLead = next;
    },
  };
}

async function prepare(service: OrchestrationService) {
  service.designate({ ...owner, scope: {} });
  await service.assignWorkers({ ...owner, workers: [worker] });
}

function report(service: OrchestrationService, turnId: string, reply: string) {
  return service.laneTurnEnded(worker, turnId, "completed", null, undefined, reply);
}

const codexIdle = { status: "idle", executionMode: "codex-managed", sendEnabled: true };
const armed = {
  ...codexIdle,
  usageLimit: {
    kind: "weekly",
    resetsAt: start.getTime() + 60_000,
    continueAt: start.getTime() + 90_000,
    manual: null,
  },
};
const cleared = { ...codexIdle, usageLimit: null };

describe("a Project Agent at its own usage limit", () => {
  it("rechecks a provider quota hold without changing the lead or delivering reports", async () => {
    const runtime = harness("devin", { status: "idle", executionMode: "devin-print" });
    const service = runtime.open("boot");
    await prepare(service);
    runtime.leadUsage.mockReturnValue("manual");
    service.usageChanged(owner.sessionId);
    await report(service, "first", "Keep this report.");
    service.registry.update(owner.sessionId, (lead) => {
      lead.autoTurns = 3;
    });
    const held = service.status(owner.sessionId);
    expect(held).toMatchObject({ paused: true, reason: "usage-limit", autoTurns: 3 });

    expect(() => service.resume(owner.sessionId, "paired-device", ["other-workspace"])).toThrow(
      REMOTE_ERROR_CODES.workspaceNotAuthorized,
    );
    expect(runtime.resumeDueUsageLimit).not.toHaveBeenCalled();
    service.resume(owner.sessionId, "paired-device", [owner.workspaceId]);
    expect(service.status(owner.sessionId)).toEqual(held);
    expect(runtime.resumeDueUsageLimit).toHaveBeenCalledExactlyOnceWith(owner.sessionId);
    expect(runtime.delivered).not.toHaveBeenCalled();

    const resumed = Promise.withResolvers<void>();
    vi.spyOn(service, "delegationChanged").mockImplementation(() => {
      if (service.registry.get(owner.sessionId)?.reason === null) resumed.resolve();
    });
    runtime.leadUsage.mockReturnValue("cleared");
    service.resume(owner.sessionId, "paired-device", [owner.workspaceId]);
    await resumed.promise;
    expect(service.status(owner.sessionId)).toMatchObject({
      deviceId: owner.deviceId,
      paused: false,
      reason: null,
    });
    expect(service.status(owner.sessionId)?.autoTurns).toBeGreaterThanOrEqual(3);
    expect(
      service.status(owner.sessionId)?.records.filter(({ kind }) => kind === "resume"),
    ).toEqual([expect.objectContaining({ outcome: "usage-limit-reset" })]);
  });

  it("reopens an explicit delegation pause while preserving a separate quota hold", async () => {
    const runtime = harness("devin", { status: "idle", executionMode: "devin-print" });
    const service = runtime.open("boot");
    await prepare(service);
    service.pause(owner.sessionId);
    runtime.leadUsage.mockReturnValue("manual");
    service.usageChanged(owner.sessionId);
    await report(service, "first", "Keep this report.");

    service.resume(owner.sessionId, "paired-device", [owner.workspaceId]);
    expect(service.status(owner.sessionId)).toMatchObject({
      deviceId: "paired-device",
      paused: true,
      reason: "usage-limit",
    });
    expect(runtime.delivered).not.toHaveBeenCalled();
  });

  it.each([
    ["send", "checking", true],
    ["queue-add", "manual", true],
    ["send", "manual", false],
  ] as const)(
    "keeps the remaining provider quota after a user's %s (%s, resumable: %s)",
    async (operation, evidence, resumable) => {
      let usage: ReturnType<ProviderUsage> = "unrestricted";
      const runtime = harness("devin", { status: "idle" }, undefined, undefined, () => usage);
      const service = runtime.open("boot");
      await prepare(service);
      usage = "manual";
      service.usageChanged(owner.sessionId);
      service.laneControlled(owner.sessionId, "stop", true);
      if (!resumable) service.pause(owner.sessionId);
      expect(service.status(owner.sessionId)?.reason).toBe("user-paused");

      usage = evidence;
      service.laneControlled(owner.sessionId, operation);
      expect(
        JSON.parse(
          (
            await service.call(owner.sessionId, "worker_send", {
              worker: "worker-1",
              text: "New work",
            })
          ).text,
        ),
      ).toMatchObject({ accepted: false, reason: "delegation-paused" });
      expect(runtime.control).not.toHaveBeenCalled();
      expect(service.status(owner.sessionId)).toMatchObject({
        paused: true,
        reason: resumable ? "usage-limit" : "user-paused",
      });
    },
  );

  it("settles the provider quota with no reports after the catch-up completes", async () => {
    let usage: ReturnType<ProviderUsage> = "unrestricted";
    const runtime = harness("devin", { status: "idle" }, undefined, undefined, () => usage);
    const service = runtime.open("boot");
    await prepare(service);
    usage = "manual";
    service.usageChanged(owner.sessionId);
    expect(service.status(owner.sessionId)?.reason).toBe("usage-limit");
    await service.limitEnded(owner.sessionId);
    expect(service.status(owner.sessionId)?.reason).toBe("usage-limit");

    usage = "cleared";
    await service.limitEnded(owner.sessionId);
    expect(service.status(owner.sessionId)).toMatchObject({ paused: false, reason: null });
    expect(runtime.delivered).not.toHaveBeenCalled();
  });

  it("keeps delegation paused until a terminal lead accepts the held reports", async () => {
    let limited = true;
    const accepted = Promise.withResolvers<boolean>();
    const runtime = harness(
      "claude-code",
      {
        status: "idle",
        executionMode: "claude-follower",
        executionLocation: "terminal",
        terminalSend: true,
      },
      () => limited,
      () => accepted.promise,
    );
    const service = runtime.open("boot");
    await prepare(service);
    await report(service, "first", "Done.");
    limited = false;
    service.limitEnded(owner.sessionId);
    await vi.waitFor(() => expect(runtime.delivered).toHaveBeenCalledTimes(1));
    expect(service.status(owner.sessionId)).toMatchObject({ paused: true, reason: "usage-limit" });
    expect(service.roles().get(owner.sessionId)).toHaveProperty("recovering", true);
    expect(
      JSON.parse(
        (
          await service.call(owner.sessionId, "worker_send", {
            worker: "worker-1",
            text: "New work",
          })
        ).text,
      ),
    ).toMatchObject({ accepted: false, reason: "delegation-paused" });
    accepted.resolve(false);
    await vi.waitFor(() => expect(service.status(owner.sessionId)?.paused).toBe(false));
  });

  it("rechecks a terminal that reconnects without an explicit limit-ended callback", async () => {
    let limited = true;
    const terminal = {
      status: "idle",
      executionMode: "claude-follower",
      executionLocation: "terminal",
      terminalSend: true,
    };
    const runtime = harness("claude-code", terminal, () => limited);
    const service = runtime.open("boot");
    await prepare(service);
    await report(service, "first", "Done.");
    limited = false;
    await service.catchUp();
    expect(runtime.delivered).not.toHaveBeenCalled();
    runtime.read(async () => ({ ...terminal, leadReportsPaused: false }));
    await service.catchUp();
    expect(runtime.delivered).toHaveBeenCalledTimes(1);
    expect(service.status(owner.sessionId)?.paused).toBe(false);
  });

  it.each([
    [new LeadReportNotDispatched("session-unavailable"), "route", "session-unavailable"],
    [new Error("private fixture error"), "confirmation", "outcome-unknown"],
  ])(
    "backs off and retries the same report without pausing delegation",
    async (error, phase, code) => {
      let attempt = 0;
      const runtime = harness(
        "codex",
        cleared,
        () => false,
        () => {
          if (++attempt === 1) throw error;
          return false;
        },
      );
      const service = runtime.open("boot");
      await prepare(service);
      await report(service, "first", "Private report body.");
      const pending = service.status(owner.sessionId)!;
      expect(pending).toMatchObject({ paused: false, reason: null });
      const [entry] = pending.reportDeliveries!;
      const diagnostic = pending.records.find((item) => item.kind === "report-delivery");
      expect(diagnostic).toMatchObject({
        requestId: entry!.reportId,
        outcome: "retrying",
        reportFailure: { phase, code },
      });
      expect(JSON.stringify(diagnostic)).not.toContain("private");
      expect(JSON.stringify(diagnostic)).not.toContain("Private");
      expect(
        JSON.parse(
          (
            await service.call(owner.sessionId, "worker_send", {
              worker: "worker-1",
              text: "Continue the work",
            })
          ).text,
        ),
      ).toMatchObject({ accepted: true });
      await report(service, "second", "The next report can pass.");
      expect(runtime.delivered.mock.calls[1]?.[2]).toContain("The next report can pass.");
      await service.catchUp(entry!.retryAt! - 1);
      expect(runtime.delivered).toHaveBeenCalledTimes(2);
      await service.catchUp(entry!.retryAt!);
      expect(runtime.delivered.mock.calls.map((call) => call[4])).toEqual([
        entry!.reportId,
        expect.not.stringMatching(entry!.reportId),
        entry!.reportId,
      ]);
      expect(service.status(owner.sessionId)).toMatchObject({
        paused: false,
        reason: null,
        autoTurns: 2,
        reportDeliveries: [],
      });
    },
  );

  it("delivers large held reports in complete batches", async () => {
    const runtime = harness("codex", cleared);
    const service = runtime.open("boot");
    await prepare(service);
    service.pause(owner.sessionId);
    const reports = ["a", "b", "c"].map((letter) => letter.repeat(9_000));
    service.registry.update(owner.sessionId, (lead) => {
      lead.pendingReports = reports;
    });
    service.resume(owner.sessionId, owner.deviceId);
    expect(runtime.delivered.mock.calls.map((call) => call[2])).toEqual(reports);
    expect(new Set(runtime.delivered.mock.calls.map((call) => call[4])).size).toBe(reports.length);
  });

  it.each(["user-paused", "authorization-changed"])(
    "leaves %s in place when an in-flight report settles",
    async (reason) => {
      let limited = true;
      const accepted = Promise.withResolvers<boolean>();
      const runtime = harness(
        "codex",
        cleared,
        () => limited,
        () => accepted.promise,
      );
      const service = runtime.open("boot");
      await prepare(service);
      await report(service, "first", "Done.");
      limited = false;
      service.limitEnded(owner.sessionId);
      await vi.waitFor(() => expect(runtime.delivered).toHaveBeenCalledTimes(1));
      service.pause(owner.sessionId, reason);
      accepted.resolve(false);
      await service.catchUp();
      expect(service.status(owner.sessionId)).toMatchObject({ paused: true, reason });
    },
  );

  it("retries an unconfirmed batch with its original ID after restart without blocking newer reports", async () => {
    let attempt = 0;
    const runtime = harness(
      "codex",
      cleared,
      () => false,
      () => {
        if (++attempt === 1) throw new LeadReportNotDispatched("session-unavailable");
        if (attempt === 2) throw new Error("control-outcome-unconfirmed");
        return false;
      },
    );
    const service = runtime.open("boot");
    await prepare(service);
    await report(service, "first", "Check the outcome.");
    const [unsent] = service.status(owner.sessionId)!.reportDeliveries!;
    await service.catchUp(unsent!.retryAt!);
    const [waiting] = service.status(owner.sessionId)!.reportDeliveries!;
    await report(service, "second", "Newer report.");
    expect(runtime.delivered.mock.calls.slice(0, 2).map((call) => call[4])).toEqual([
      waiting!.reportId,
      waiting!.reportId,
    ]);
    expect(runtime.delivered.mock.calls[2]?.[4]).not.toBe(waiting!.reportId);
    expect(runtime.delivered.mock.calls[2]?.[2]).toContain("Newer report.");
    await service.close();
    const restored = runtime.open("new-boot");
    expect(restored.status(owner.sessionId)).toMatchObject({ paused: false, reason: null });
    await restored.catchUp(waiting!.retryAt!);
    expect(runtime.delivered).toHaveBeenCalledTimes(4);
    expect(runtime.delivered.mock.calls[3]?.[4]).toBe(waiting!.reportId);
    expect(runtime.delivered.mock.calls[3]?.[2]).toContain("Check the outcome.");
    expect(restored.status(owner.sessionId)).toMatchObject({
      paused: false,
      reason: null,
      reportDeliveries: [],
    });
  });

  it("holds all Codex reports and releases them once when polling confirms the reset", async () => {
    let limited = true;
    const runtime = harness("codex", armed, () => limited);
    const service = runtime.open("boot");
    await prepare(service);
    await report(service, "first", "First worker reply.");
    await report(service, "second", "Second worker reply.");
    expect(service.status(owner.sessionId)).toMatchObject({
      paused: true,
      reason: "usage-limit",
      autoTurns: 0,
      pendingReports: [expect.any(String), expect.any(String)],
    });
    expect(runtime.delivered).not.toHaveBeenCalled();

    await service.catchUp();
    expect(service.roles().get(owner.sessionId)).not.toHaveProperty("requiresUser");
    runtime.read(async () => ({
      ...armed,
      usageLimit: { ...armed.usageLimit, continueAt: null, manual: "cancelled" },
    }));
    await service.catchUp();
    expect(service.roles().get(owner.sessionId)).toMatchObject({ requiresUser: true });

    vi.setSystemTime(start.getTime() + 120_000);
    limited = false;
    runtime.read(async () => ({
      ...cleared,
      status: "unsupported",
      sendEnabled: false,
      reason: "codex-not-connected",
    }));
    await service.catchUp();
    expect(runtime.delivered).not.toHaveBeenCalled();
    runtime.read(async () => cleared);
    await service.catchUp();
    service.limitEnded(owner.sessionId);
    await service.catchUp();

    expect(runtime.delivered).toHaveBeenCalledExactlyOnceWith(
      owner.sessionId,
      owner.deviceId,
      expect.stringMatching(/First worker reply\.[\s\S]*Second worker reply\./),
      expect.any(Function),
      expect.any(String),
      {
        count: 2,
        since: start.getTime(),
        sourceLaneIds: [service.status(owner.sessionId)!.lanes[0]!.id],
      },
    );
    expect(service.status(owner.sessionId)).toMatchObject({
      paused: false,
      reason: null,
      autoTurns: 1,
      pendingReports: [],
    });
  });

  it("deduplicates a Codex limitEnded callback during a live read", async () => {
    let limited = true;
    const runtime = harness("codex", armed, () => limited);
    const service = runtime.open("boot");
    await prepare(service);
    await report(service, "first", "Done.");

    limited = false;
    runtime.read(async () => {
      service.limitEnded(owner.sessionId);
      return cleared;
    });
    await service.catchUp();
    expect(runtime.delivered).toHaveBeenCalledTimes(1);
    expect(
      service.status(owner.sessionId)?.records.filter((record) => record.kind === "resume"),
    ).toHaveLength(1);
  });

  it("saves a Codex report that would displace a native continue in flight", async () => {
    const continuing = {
      ...armed,
      status: "running",
      usageLimit: { ...armed.usageLimit, continueAt: null },
    };
    let live: Record<string, unknown> = continuing;
    const control = vi.fn(async () => ({ accepted: true }));
    const transport = new MessageLeadReports({
      live: async () => live,
      control,
      queue: async () => null,
      receipt: () => ({ found: false }),
    });
    // The fast quota callback is false while the native continue is in flight.
    const runtime = harness("codex", continuing, () => false, transport.send.bind(transport));
    const service = runtime.open("boot");
    await prepare(service);
    await report(service, "first", "Done.");
    await vi.waitFor(() => expect(service.status(owner.sessionId)?.reason).toBe("usage-limit"));
    expect(control).not.toHaveBeenCalled();
    await service.catchUp();
    expect(service.roles().get(owner.sessionId)).not.toHaveProperty("requiresUser");

    live = cleared;
    runtime.read(async () => live);
    service.limitEnded(owner.sessionId);
    await vi.waitFor(() => expect(control).toHaveBeenCalledTimes(1));
    await service.catchUp();
    expect(control).toHaveBeenCalledTimes(1);
  });

  it("recovers a restored Codex deadline without requiring user action", async () => {
    let limited = true;
    const runtime = harness("codex", armed, () => limited);
    const before = runtime.open("boot");
    await prepare(before);
    await report(before, "first", "Done.");
    await before.close();

    const restored = runtime.open("new-boot");
    await restored.catchUp();
    expect(runtime.delivered).not.toHaveBeenCalled();
    expect(restored.roles().get(owner.sessionId)).not.toHaveProperty("requiresUser");
    limited = false;
    runtime.read(async () => cleared);
    await restored.catchUp();
    await restored.catchUp();
    expect(runtime.delivered).toHaveBeenCalledTimes(1);
  });

  it("preserves the usage-limit reason and retains an unkeyed in-flight batch without replaying it", async () => {
    let limited = true;
    const accepted = Promise.withResolvers<boolean>();
    const runtime = harness(
      "codex",
      armed,
      () => limited,
      () => accepted.promise,
    );
    const before = runtime.open("boot");
    await prepare(before);
    before.registry.update(owner.sessionId, (lead) => {
      lead.paused = true;
      lead.reason = "usage-limit";
      lead.deliveringReports = ["in-flight batch"];
      lead.pendingReports = ["newer batch"];
    });

    const restored = runtime.open("after-crash");
    await restored.catchUp();
    expect(runtime.delivered).not.toHaveBeenCalled();
    expect(restored.status(owner.sessionId)).toMatchObject({
      paused: true,
      reason: "usage-limit",
      legacyUnconfirmedReports: ["in-flight batch"],
      pendingReports: ["newer batch"],
      records: expect.arrayContaining([
        expect.objectContaining({
          kind: "report-delivery",
          outcome: "retained",
          reportFailure: { phase: "confirmation", code: "legacy-outcome-unknown" },
        }),
      ]),
    });
    limited = false;
    runtime.read(async () => cleared);
    restored.userSpoke(owner.sessionId);
    const recovery = restored.catchUp();
    await vi.waitFor(() => expect(runtime.delivered).toHaveBeenCalledTimes(1));
    expect(restored.roles().get(owner.sessionId)).toHaveProperty("recovering", true);
    expect(restored.roles().get(owner.sessionId)).not.toHaveProperty("requiresUser");
    accepted.resolve(false);
    await recovery;
    expect(runtime.delivered.mock.calls[0]?.[2]).toBe("newer batch");
    await vi.waitFor(() =>
      expect(restored.status(owner.sessionId)).toMatchObject({ paused: false, reason: null }),
    );
  });

  it("keeps held reports out of a device that lost access", async () => {
    let limited = true;
    const runtime = harness("codex", armed, () => limited);
    const service = runtime.open("boot");
    await prepare(service);
    await report(service, "first", "Done.");
    service.invalidateDevice(owner.deviceId);

    limited = false;
    runtime.read(async () => cleared);
    await service.catchUp();
    service.limitEnded(owner.sessionId);
    service.userSpoke(owner.sessionId);
    expect(runtime.delivered).not.toHaveBeenCalled();
    expect(service.status(owner.sessionId)).toMatchObject({
      paused: true,
      reason: "authorization-changed",
      pendingReports: [expect.any(String)],
    });
  });

  it.each(["message", "panel"] as const)("retries a DSH hold once on a user %s", async (action) => {
    const runtime = harness(
      "deepseek-harness",
      { status: "idle", executionMode: "dsh-follower" },
      () => "manual-resume",
    );
    const service = runtime.open("boot");
    await prepare(service);
    await report(service, "first", "First worker reply.");
    await report(service, "second", "Second worker reply.");
    expect(service.roles().get(owner.sessionId)).toMatchObject({
      paused: true,
      reason: "usage-limit",
      requiresUser: true,
    });
    expect(service.status(owner.sessionId)?.autoTurns).toBe(0);

    vi.setSystemTime(start.getTime() + 3_600_000);
    await service.catchUp();
    await service.catchUp();
    expect(runtime.delivered).not.toHaveBeenCalled();

    if (action === "message") {
      runtime.read(async () => ({
        status: "running",
        executionMode: "dsh-follower",
        sendEnabled: false,
        queueEnabled: false,
      }));
      service.userSpoke(owner.sessionId);
      await service.catchUp();
      expect(runtime.delivered).not.toHaveBeenCalled();
      runtime.read(async () => ({
        status: "running",
        executionMode: "dsh-follower",
        sendEnabled: false,
        queueEnabled: true,
      }));
    } else {
      service.resume(owner.sessionId, "phone-1", [owner.workspaceId], owner.workspaceId);
    }
    await service.catchUp();
    expect(runtime.delivered).toHaveBeenCalledExactlyOnceWith(
      owner.sessionId,
      action === "message" ? owner.deviceId : "phone-1",
      expect.stringMatching(/First worker reply\.[\s\S]*Second worker reply\./),
      expect.any(Function),
      expect.any(String),
      {
        count: 2,
        since: start.getTime(),
        sourceLaneIds: [service.status(owner.sessionId)!.lanes[0]!.id],
      },
    );
    expect(service.status(owner.sessionId)).toMatchObject({
      paused: false,
      reason: null,
      autoTurns: 1,
      pendingReports: [],
    });
    await report(service, "third", "A new report.");
    expect(runtime.delivered).toHaveBeenCalledTimes(1);
    expect(service.status(owner.sessionId)?.reason).toBe("usage-limit");
  });

  it("leaves a managed Claude Code lead's report on its existing transport queue", async () => {
    const runtime = harness(
      "claude-code",
      { ...armed, executionMode: "claude-managed" },
      () => false,
      () => true,
    );
    const service = runtime.open("boot");
    await prepare(service);
    await report(service, "first", "Done.");
    await service.catchUp();

    expect(runtime.delivered).toHaveBeenCalledTimes(1);
    expect(service.status(owner.sessionId)).toMatchObject({
      paused: false,
      reason: null,
      autoTurns: 0,
      pendingReports: [],
    });
  });
});

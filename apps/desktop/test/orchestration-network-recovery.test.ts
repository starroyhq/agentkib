// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  OrchestrationService,
  type LaneHost,
} from "../../../packages/backend/src/orchestration-service";
import { watchHostRouteRecovery } from "../../../packages/backend/src/orchestration/worker-network-recovery";

afterEach(() => vi.useRealTimers());

it("signals only a confirmed host route restoration, without resetting on startup or loss", async () => {
  vi.useFakeTimers();
  const recover = vi.fn();
  const route = vi
    .fn<() => Promise<boolean | undefined>>()
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(false)
    .mockRejectedValueOnce(new Error("fixture has no route observation"))
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(true)
    .mockResolvedValue(true);
  const stop = watchHostRouteRecovery(route, recover);
  try {
    await vi.advanceTimersByTimeAsync(3_999);
    expect(route).toHaveBeenCalledTimes(4);
    expect(recover).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(recover).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(recover).toHaveBeenCalledTimes(1);
  } finally {
    stop();
  }
});

it("does not infer that an initially unknown host route was lost", async () => {
  vi.useFakeTimers();
  const recover = vi.fn();
  const route = vi
    .fn<() => Promise<boolean | undefined>>()
    .mockResolvedValueOnce(undefined)
    .mockResolvedValue(true);
  const stop = watchHostRouteRecovery(route, recover);
  try {
    await vi.advanceTimersByTimeAsync(2_000);
    expect(route).toHaveBeenCalledTimes(3);
    expect(recover).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

it("shares an in-flight route read and retires late results on close", async () => {
  vi.useFakeTimers();
  const recover = vi.fn();
  const pending = Promise.withResolvers<boolean>();
  const route = vi
    .fn<() => Promise<boolean | undefined>>()
    .mockResolvedValueOnce(false)
    .mockReturnValue(pending.promise);
  const stop = watchHostRouteRecovery(route, recover);
  try {
    await vi.advanceTimersByTimeAsync(5_000);
    expect(route).toHaveBeenCalledTimes(2);
    stop();
    pending.resolve(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(route).toHaveBeenCalledTimes(2);
    expect(recover).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

it("reobserves a backed-off AGY slot immediately when the host route returns", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  let monotonic = 0;
  using clock = vi.spyOn(performance, "now").mockImplementation(() => monotonic);
  const root = mkdtempSync(path.join(tmpdir(), "agentkib-worker-network-test-"));
  let route = false;
  const control = vi.fn(async () => ({}));
  const blocked = vi.fn(async (sessionId: string) => ({
    sessionId,
    status: "unsupported",
    reason: "session-open-elsewhere",
  }));
  const readRoute = vi.fn(async () => route);
  const lanes: LaneHost = {
    projectAgentPlatform: "darwin",
    antigravityAcpEnabled: true,
    watchNetwork: (recovered) => watchHostRouteRecovery(readRoute, recovered),
    control,
    events: async () => [],
    session: (id) => ({
      agent: id === "lead" ? "claude-code" : "antigravity",
      workspaceId: "workspace",
      title: null,
    }),
    live: blocked,
    observe: blocked,
    projectAgentRole: async () => ({ executionSide: "agentkib" }),
    workspaces: () => [{ id: "workspace", name: "Fixture" }],
  };
  const service = new OrchestrationService(
    root,
    "boot",
    lanes,
    (id) => id === "lead",
    () => false,
  );
  try {
    await service.assignWorkers({
      sessionId: "lead",
      deviceId: "desktop-local",
      workspaceId: "workspace",
      workers: ["worker"],
    });
    for (const time of [
      0, 1_000, 3_000, 7_000, 15_000, 31_000, 63_000, 127_000, 255_000, 511_000,
    ]) {
      monotonic = time;
      await service.overview("lead");
    }
    const sampleCount = blocked.mock.calls.length;
    expect(sampleCount).toBeGreaterThan(1);
    monotonic = 512_000;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(readRoute).toHaveBeenCalled();
    expect(blocked).toHaveBeenCalledTimes(sampleCount);
    expect(await service.overview("lead")).toMatchObject({
      workers: [{ status: "unavailable", admissionRetryAt: Date.now() + 299_000 }],
    });
    route = true;
    monotonic = 513_000;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(blocked).toHaveBeenCalledTimes(sampleCount + 1);
    expect(await service.overview("lead")).toMatchObject({
      workers: [{ status: "unavailable", admissionRetryAt: Date.now() + 1_000 }],
    });
    expect(control).not.toHaveBeenCalled();
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

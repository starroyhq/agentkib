import { afterEach, describe, expect, it, vi } from "vitest";
import { ElectronRefreshCoordinator, type QuotaScheduleState } from "./refresh-coordinator";
import { RUNTIME_METHODS as M } from "../generated/runtime-protocol";
import { REMOTE_ERROR_CODES, REMOTE_ERROR_CONTRACT } from "@agentkib/runtime-protocol";
import type { RefreshReceipt } from "../../src/core/types";
import {
  RuntimeRequestError,
  RuntimeUnavailableError,
  type DesktopRuntimeHost,
} from "./runtime-host";

const snapshot = { freshness: "stale", providers: [] };
const quotaReceipt = {
  kind: "quota",
  disposition: "queued",
  request_id: "runtime-quota",
  status: { kind: "quota", state: "succeeded" },
} satisfies RefreshReceipt;

function queueFull() {
  return new RuntimeRequestError({
    code: REMOTE_ERROR_CONTRACT.rpcApplicationFailure.ipc.rpcCode,
    message: "RPC application failure",
    data: { detail: REMOTE_ERROR_CODES.queueFull, stage: "not-dispatched" },
  });
}

const coordinators: ElectronRefreshCoordinator[] = [];
afterEach(() => {
  coordinators.forEach((item) => item.stop());
  coordinators.length = 0;
  vi.useRealTimers();
});
function setup(saved?: QuotaScheduleState, missingCache = false) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-09T00:00:00Z"));
  const state = {
    visible: true,
    enabled: true,
    quota: true,
    failQuota: false,
    quotaReceipt: quotaReceipt as RefreshReceipt,
    busyQuotaReads: 0,
    noCache: missingCache,
    failLocal: false,
  };
  const request = vi.fn(async (method: string): Promise<unknown> => {
    if (method === M.runtimeInfo)
      return { local_auto_refresh_enabled: state.enabled, quota_auto_refresh_enabled: state.quota };
    if (method === M.discoveryReport)
      return state.noCache ? undefined : { finished_at: new Date().toISOString() };
    if (method === M.insightsStatus)
      return state.noCache ? {} : { refreshed_at: new Date().toISOString() };
    if (method === M.quotaCollectorStatus) return { last_success_at: "2026-09-09T00:00:00Z" };
    if (method === M.quotaSnapshot) {
      if (state.busyQuotaReads > 0) {
        state.busyQuotaReads -= 1;
        throw queueFull();
      }
      return snapshot;
    }
    if (method === M.listRemoteGateways) return [];
    if (state.failLocal && (method === M.refreshDiscovery || method === M.refreshInsights))
      throw new Error("read failed");
    if (method === M.refreshQuota) {
      if (state.failQuota) throw new Error("all providers failed");
      return state.quotaReceipt;
    }
    return undefined;
  });
  const save = vi.fn(async (_state: QuotaScheduleState) => undefined);
  const onQuotaSnapshot = vi.fn();
  const onStatus = vi.fn();
  const coordinator = new ElectronRefreshCoordinator({
    runtime: () => ({ request }) as unknown as DesktopRuntimeHost,
    isMainWindowVisible: () => state.visible,
    onStatus,
    onQuotaSnapshot,
    loadQuotaSchedule: async () => saved,
    saveQuotaSchedule: save,
  });
  coordinators.push(coordinator);
  coordinator.start();
  return { coordinator, request, state, save, onQuotaSnapshot, onStatus };
}
const calls = (request: ReturnType<typeof vi.fn>, method: string) =>
  request.mock.calls.filter(([value]) => value === method).length;
const doctorRuns = (request: ReturnType<typeof vi.fn>) =>
  request.mock.calls
    .filter(([value]) => value === M.refreshDoctorSummaries)
    .map(([, params]) => params);

it("allows manual refresh in a secondary window and schedules again when it becomes primary", async () => {
  const { coordinator, request } = setup(undefined, true);
  coordinator.setAutomaticEnabled(false);
  await vi.advanceTimersByTimeAsync(31_000);
  expect(calls(request, M.refreshDiscovery)).toBe(0);
  expect(doctorRuns(request)).toEqual([]);
  await coordinator.request("doctor", true);
  expect(doctorRuns(request)).toEqual([{}]);
  coordinator.setAutomaticEnabled(true);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(calls(request, M.refreshDiscovery)).toBeGreaterThan(0);
});

describe("workspace diagnostics refresh", () => {
  it("checks outdated workspaces shortly after startup and every workspace on a manual refresh", async () => {
    const { coordinator, request } = setup();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(doctorRuns(request)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(doctorRuns(request)).toEqual([{ maxAgeMs: 30 * 60_000 }]);
    await coordinator.request("doctor", true);
    expect(doctorRuns(request)).toEqual([{ maxAgeMs: 30 * 60_000 }, {}]);
  });

  it("checks newly discovered workspaces after discovery", async () => {
    const { coordinator, request } = setup();
    await vi.advanceTimersByTimeAsync(0);
    await coordinator.request("discovery", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(doctorRuns(request)).toEqual([{ maxAgeMs: 30 * 60_000 }]);
  });

  it("leaves diagnostics alone while the window is hidden", async () => {
    const { request, state } = setup();
    state.visible = false;
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(doctorRuns(request)).toEqual([]);
  });

  it("makes queued automatic diagnostics check every workspace when a forced refresh arrives", async () => {
    const { coordinator, request } = setup();
    await vi.advanceTimersByTimeAsync(0);
    let release!: () => void;
    request.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const blocking = coordinator.request("storage", true);
    await vi.advanceTimersByTimeAsync(0);
    const queued = coordinator.request("doctor", false, true);
    expect((await coordinator.request("doctor", true)).disposition).toBe("already-running");
    release();
    await blocking;
    await queued;
    expect(doctorRuns(request)).toEqual([{}]);
  });
});

describe("energy-aware refresh scheduling", () => {
  it("refreshes quota while a workspace refresh occupies the global lane", async () => {
    const { coordinator, request, state } = setup();
    await vi.advanceTimersByTimeAsync(0);
    state.enabled = false;
    let finish!: () => void;
    request.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const discovery = coordinator.request("discovery", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls(request, M.refreshDiscovery)).toBe(1);
    await coordinator.request("quota", true);
    expect(calls(request, M.refreshQuota)).toBe(1);
    expect(coordinator.statuses().find((job) => job.kind === "discovery")?.state).toBe("running");
    finish();
    await discovery;
  });

  it("forwards provider-scoped quota refresh without waiting on another provider", async () => {
    const { coordinator, request } = setup();
    await vi.advanceTimersByTimeAsync(0);
    let finish!: (value: RefreshReceipt) => void;
    request.mockImplementationOnce(
      () =>
        new Promise<RefreshReceipt>((resolve) => {
          finish = resolve;
        }),
    );
    const all = coordinator.request("quota", true);
    await vi.advanceTimersByTimeAsync(0);
    await coordinator.requestQuota("codex");
    expect(request).toHaveBeenCalledWith(M.refreshQuota, { provider: "codex" });
    finish(quotaReceipt);
    await all;
  });

  it.each([undefined, "codex"])(
    "returns the completed quota refresh before retrying its busy snapshot (provider=%s)",
    async (provider) => {
      const { coordinator, request, state, save, onQuotaSnapshot } = setup();
      await vi.advanceTimersByTimeAsync(0);
      state.busyQuotaReads = 2;

      const receipt = await coordinator.requestQuota(provider);
      if (provider) {
        expect(receipt).toBe(quotaReceipt);
      } else {
        expect(receipt).toMatchObject({
          disposition: "queued",
          status: { state: "succeeded", next_allowed_at: undefined },
        });
        expect(save).toHaveBeenLastCalledWith(
          expect.objectContaining({ failures: 0, nextAllowedAt: undefined }),
        );
      }
      expect(calls(request, M.quotaSnapshot)).toBe(1);
      expect(onQuotaSnapshot).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(149);
      expect(calls(request, M.quotaSnapshot)).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls(request, M.quotaSnapshot)).toBe(2);
      await vi.advanceTimersByTimeAsync(299);
      expect(calls(request, M.quotaSnapshot)).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls(request, M.quotaSnapshot)).toBe(3);
      expect(onQuotaSnapshot).toHaveBeenCalledExactlyOnceWith(snapshot);
      expect(calls(request, M.refreshQuota)).toBe(1);
    },
  );

  it("keeps quota success and stops retrying when the snapshot stays busy", async () => {
    const { coordinator, request, state, save, onQuotaSnapshot } = setup();
    await vi.advanceTimersByTimeAsync(0);
    state.busyQuotaReads = 4;

    await expect(coordinator.requestQuota()).resolves.toMatchObject({
      status: { state: "succeeded" },
    });
    await vi.advanceTimersByTimeAsync(2_000);

    expect(calls(request, M.quotaSnapshot)).toBe(3);
    expect(calls(request, M.refreshQuota)).toBe(1);
    expect(onQuotaSnapshot).not.toHaveBeenCalled();
    expect(save).toHaveBeenLastCalledWith(
      expect.objectContaining({ failures: 0, nextAllowedAt: undefined }),
    );
  });

  it("records discovery contention using the fixed reason for the status view", async () => {
    const { coordinator, request } = setup();
    await vi.advanceTimersByTimeAsync(0);
    const busy = queueFull();
    request.mockRejectedValueOnce(busy);

    await expect(coordinator.request("discovery", true)).rejects.toBe(busy);
    expect(coordinator.statuses().find((status) => status.kind === "discovery")).toMatchObject({
      state: "failed",
      error: REMOTE_ERROR_CODES.queueFull,
      next_allowed_at: expect.any(String),
    });
  });

  it.each([
    { state: "failed", completed: 0, disposition: "queued" },
    { state: "backoff", completed: 0, disposition: "backoff" },
    { state: "succeeded", completed: 1, disposition: "queued" },
  ] as const)("preserves aggregate quota $state and its progress", async (result) => {
    const { coordinator, request, state, save, onStatus } = setup({
      failures: 0,
      lastAttemptAt: "2026-09-08T23:50:00.000Z",
    });
    await vi.advanceTimersByTimeAsync(0);
    const deadline = result.completed === 0 ? "2026-09-09T00:02:00.000Z" : undefined;
    const actual = {
      kind: "quota" as const,
      state: result.state,
      progress_current: result.completed,
      progress_total: 2,
      error: result.state === "failed" ? "Native quota read failed" : undefined,
      next_allowed_at: deadline,
    };
    state.quotaReceipt = { ...quotaReceipt, disposition: result.disposition, status: actual };
    const reply = await coordinator.requestQuota();
    expect(reply).toMatchObject({ disposition: result.disposition, status: actual });
    expect(onStatus).toHaveBeenLastCalledWith(expect.objectContaining(actual));
    expect(coordinator.statuses().find((job) => job.kind === "quota")).toMatchObject(actual);
    expect(save.mock.calls.at(-1)?.[0]).toMatchObject({
      failures: result.state === "failed" ? 1 : 0,
      lastAttemptAt:
        result.state === "backoff" ? "2026-09-08T23:50:00.000Z" : "2026-09-09T00:00:00.000Z",
      nextAllowedAt: deadline,
    });
    if (deadline) {
      await expect(coordinator.requestQuota(undefined, false)).resolves.toMatchObject({
        disposition: "backoff",
        status: { next_allowed_at: deadline, progress_current: 0 },
      });
      expect(calls(request, M.refreshQuota)).toBe(1);
    }
  });

  it("preserves genuine backoff when a forced retry loses the runtime", async () => {
    const { coordinator, request, state } = setup();
    await vi.advanceTimersByTimeAsync(0);
    state.failQuota = true;
    await expect(coordinator.request("quota", true)).rejects.toThrow("all providers failed");
    const deadline = coordinator.statuses().find((job) => job.kind === "quota")?.next_allowed_at;
    request.mockRejectedValueOnce(new RuntimeUnavailableError(new Error("runtime exited")));
    await expect(coordinator.request("quota", true)).rejects.toThrow("runtime exited");
    expect(coordinator.statuses().find((job) => job.kind === "quota")?.next_allowed_at).toBe(
      deadline,
    );
  });
  it.each(["discovery", "quota"] as const)(
    "retries %s after a runtime outage without provider backoff",
    async (kind) => {
      const { coordinator, request, state } = setup(undefined, true);
      await vi.advanceTimersByTimeAsync(0);
      state.enabled = false;
      let reject!: (error: Error) => void;
      request.mockImplementationOnce(
        () =>
          new Promise((_, fail) => {
            reject = fail;
          }),
      );
      const attempt = coordinator.request(kind, true);
      const rejected = expect(attempt).rejects.toThrow("runtime exited");
      await vi.advanceTimersByTimeAsync(0);
      coordinator.setRuntimeAvailable(false);
      reject(new RuntimeUnavailableError(new Error("runtime exited")));
      await rejected;
      expect(
        coordinator.statuses().find((job) => job.kind === kind)?.next_allowed_at,
      ).toBeUndefined();
      coordinator.setRuntimeAvailable(true);
      // Quota's authoritative last success is now old enough, but the failed
      // transport attempt must not impose a new attempt interval.
      if (kind === "quota") vi.setSystemTime(new Date("2026-09-09T00:06:00Z"));
      await vi.advanceTimersByTimeAsync(2100);
      const method = {
        discovery: M.refreshDiscovery,
        quota: M.refreshQuota,
      }[kind];
      expect(calls(request, method)).toBe(2);
    },
  );
  it("refreshes foreground workspace discovery at the 15-minute interval", async () => {
    const { request } = setup();
    await vi.advanceTimersByTimeAsync(14 * 60_000);
    expect(calls(request, M.refreshDiscovery)).toBe(0);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(calls(request, M.refreshDiscovery)).toBe(1);
  });
  it("keeps discovery scheduled and runs insights only on direct request", async () => {
    const { coordinator, request } = setup(undefined, true);
    await vi.advanceTimersByTimeAsync(35 * 60_000);
    coordinator.activityChanged();
    await vi.advanceTimersByTimeAsync(2_000);
    coordinator.setSuspended(true);
    coordinator.setSuspended(false);
    await vi.advanceTimersByTimeAsync(2_000);
    await coordinator.requestAll(true);

    expect(calls(request, M.refreshDiscovery)).toBeGreaterThan(0);
    expect(calls(request, M.refreshInsights)).toBe(0);

    await coordinator.request("insights");
    expect(calls(request, M.refreshInsights)).toBe(1);
  });
  it("honors both failed-quota backoff and the background minimum after runtime recovery", async () => {
    const { coordinator, request, state } = setup();
    await vi.advanceTimersByTimeAsync(0);
    state.failQuota = true;
    await expect(coordinator.request("quota", true)).rejects.toThrow();
    state.visible = false;
    coordinator.setRuntimeAvailable(false);
    coordinator.setRuntimeAvailable(true);
    await vi.advanceTimersByTimeAsync(14 * 60_000);
    expect(calls(request, M.refreshQuota)).toBe(1);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(calls(request, M.refreshQuota)).toBe(2);
  });

  it("initializes a missing local cache once even when auto refresh is off, without retrying failures", async () => {
    const { request, state } = setup(undefined, true);
    state.noCache = true;
    state.enabled = false;
    state.failLocal = true;
    await vi.advanceTimersByTimeAsync(35 * 60_000);
    expect(calls(request, M.refreshDiscovery)).toBe(1);
    expect(calls(request, M.refreshInsights)).toBe(0);
  });
  it.each([false, true])(
    "upgrades queued automatic work for manual requests (force=%s)",
    async (force) => {
      const { coordinator, request, state } = setup();
      await vi.advanceTimersByTimeAsync(0);
      let release!: () => void;
      request.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      const blocking = coordinator.request("storage", true);
      await vi.advanceTimersByTimeAsync(0);
      const queued = coordinator.request("discovery", false, true);
      state.visible = false;
      expect((await coordinator.request("discovery", force)).disposition).toBe("already-running");
      release();
      await blocking;
      await queued;
      expect(calls(request, M.refreshDiscovery)).toBe(1);
    },
  );

  it("does not let stale quota bypass five minutes; hidden quota waits fifteen minutes", async () => {
    const { request, state } = setup();
    await vi.advanceTimersByTimeAsync(181_000);
    expect(calls(request, M.refreshQuota)).toBe(0);
    state.visible = false;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(calls(request, M.refreshQuota)).toBe(0);
    await vi.advanceTimersByTimeAsync(121_000);
    expect(calls(request, M.refreshQuota)).toBe(1);
  });
  it("pauses local refresh hidden or disabled and merges delayed window checks", async () => {
    const { coordinator, request, state } = setup();
    state.visible = false;
    await vi.advanceTimersByTimeAsync(31 * 60_000);
    expect(calls(request, M.refreshDiscovery)).toBe(0);
    expect(calls(request, M.refreshInsights)).toBe(0);
    state.visible = true;
    state.enabled = false;
    coordinator.activityChanged();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls(request, M.refreshInsights)).toBe(0);
    state.enabled = true;
    coordinator.activityChanged();
    coordinator.activityChanged();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(calls(request, M.refreshInsights)).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls(request, M.refreshInsights)).toBe(0);
    expect(calls(request, M.refreshDiscovery)).toBe(1);
  });
  it("stops timers during suspension while allowing explicit manual refresh", async () => {
    const { coordinator, request } = setup();
    await vi.advanceTimersByTimeAsync(31_000);
    coordinator.setSuspended(true);
    request.mockClear();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(request).not.toHaveBeenCalled();
    await coordinator.request("insights", true);
    expect(calls(request, M.refreshInsights)).toBe(1);
    coordinator.setSuspended(false);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(calls(request, M.refreshDiscovery)).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls(request, M.refreshDiscovery)).toBe(1);
  });
  it("keeps one scheduler per kind when suspended and resumed before startup finishes", async () => {
    const { coordinator } = setup();
    // start() 的初始化还在等 runtime；此时挂起再恢复，恢复和初始化完成都会调度。
    coordinator.setSuspended(true);
    coordinator.setSuspended(false);
    await vi.advanceTimersByTimeAsync(31_000);
    // 四类定时任务各一个 interval（其余一次性计时器都已触发完）。
    expect(vi.getTimerCount()).toBe(4);
  });
  it("restores backoff and last attempt across coordinator restarts", async () => {
    const { coordinator, request, state, save } = setup({
      failures: 2,
      lastAttemptAt: "2026-09-09T00:00:00Z",
      nextAllowedAt: "2026-09-09T00:30:00Z",
    });
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    expect(calls(request, M.refreshQuota)).toBe(0);
    state.failQuota = true;
    await expect(coordinator.request("quota", true)).rejects.toThrow("all providers failed");
    expect(save.mock.calls.at(-1)?.[0]).toMatchObject({
      failures: 3,
      nextAllowedAt: "2026-09-09T00:46:00.000Z",
    });
  });
  it("rechecks queued automatic work before it starts and deduplicates manual requests", async () => {
    const { coordinator, request, state } = setup();
    await vi.advanceTimersByTimeAsync(0);
    let release!: () => void;
    request.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const blocking = coordinator.request("storage", true);
    await vi.advanceTimersByTimeAsync(0);
    const queued = coordinator.request("discovery", false, true);
    expect((await coordinator.request("discovery", false, true)).disposition).toBe(
      "already-running",
    );
    state.visible = false;
    release();
    await blocking;
    await queued;
    expect(calls(request, M.refreshDiscovery)).toBe(0);
  });
});

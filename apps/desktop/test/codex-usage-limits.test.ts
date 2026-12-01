import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CODEX_ACCOUNT_LIMIT_METHOD,
  CODEX_ACCOUNT_LIMIT_PARAMS,
  CodexUsageLimits,
} from "../../../packages/backend/src/agents/codex/usage-limits";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

async function fixture(userDelegationPaused = () => false) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "agentkib-codex-usage-limits-"));
  const publishLimit = vi.fn();
  const controlSession = vi.fn(async () => ({ accepted: true }));
  const limits = new CodexUsageLimits({
    dataDir,
    runtimeBootId: "boot",
    isShuttingDown: () => false,
    userDelegationPaused,
    readLive: async () => ({ status: "idle" }),
    controlSession,
    publishLimit,
    limitEnded: () => undefined,
    home: () => dataDir,
    readAccountLimit: async () => ({}),
    reloadIdleRunner: async () => undefined,
  });
  cleanup.push(async () => {
    vi.useRealTimers();
    limits.stopTimers();
    await rm(dataDir, { recursive: true, force: true });
  });
  const hit = (turnId: string) => {
    const quota = Promise.withResolvers<unknown>();
    const request = vi.fn(() => quota.promise);
    limits.onTurnCompleted(
      "session",
      { request },
      { turnId, message: turnId },
      {
        id: turnId,
        status: "failed",
      },
    );
    expect(request).toHaveBeenCalledExactlyOnceWith(
      CODEX_ACCOUNT_LIMIT_METHOD,
      CODEX_ACCOUNT_LIMIT_PARAMS,
    );
    return (resetsAt: number) =>
      quota.resolve({
        rateLimits: {
          secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt },
        },
      });
  };
  const userSend = (deviceId: string) =>
    limits.beforeControl(
      {
        operation: "send",
        sessionId: "session",
        requestId: randomUUID(),
        deviceId,
        runtimeBootId: "boot",
        expectedRevision: 12,
      },
      false,
    );
  const live = () => limits.projectLive("session", { executionMode: "codex-managed" });
  return { limits, hit, publishLimit, userSend, live, controlSession };
}

describe("Codex quota reads after a terminal usage-limit error", () => {
  it("retains a due quota continuation until the user's delegation resumes", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    let paused = true;
    const { limits, hit, controlSession } = await fixture(() => paused);
    hit("first")(Math.ceil(Date.now() / 1000) + 1);
    await setImmediate();
    const due = limits.view("session")!.continueAt!;
    await vi.advanceTimersByTimeAsync(due - Date.now() + 60_000);
    expect(controlSession).not.toHaveBeenCalled();
    expect(limits.view("session")?.continueAt).toBe(due);
    paused = false;
    limits.resumeDueUsageLimit("session");
    await vi.advanceTimersByTimeAsync(1);
    expect(controlSession).toHaveBeenCalledTimes(1);
  });

  it("holds the session before the account read supplies a reset time", async () => {
    const { limits, hit, live, publishLimit } = await fixture();
    const resolveQuota = hit("first");
    expect(limits.isLimited("session")).toBe(true);
    expect(live()).toMatchObject({ usageLimit: null });
    await expect(limits.refreshWorker("session")).resolves.toBe(false);
    expect(publishLimit).not.toHaveBeenCalled();
    const resetSeconds = Math.ceil(Date.now() / 1_000) + 86_400;
    resolveQuota(resetSeconds);
    await setImmediate();
    expect(publishLimit).toHaveBeenCalledExactlyOnceWith(
      "session",
      expect.objectContaining({ kind: "weekly", resetsAt: resetSeconds * 1_000 }),
    );
    expect(live()).toMatchObject({ usageLimit: { resetsAt: resetSeconds * 1_000 } });
  });

  it("does not put the hold back after the person's send takes over", async () => {
    const { limits, hit, publishLimit, userSend } = await fixture();
    const resolveQuota = hit("first");
    userSend("desktop-local");
    resolveQuota(Math.ceil(Date.now() / 1_000) + 86_400);
    await setImmediate();
    expect(limits.isLimited("session")).toBe(false);
    expect(publishLimit).not.toHaveBeenCalled();
  });

  it("retains the limit but does not arm a continue after the sending device was revoked", async () => {
    const { limits, hit, userSend } = await fixture();
    userSend("paired-device");
    const resolveQuota = hit("first");
    limits.invalidateDevice("paired-device");
    const resetSeconds = Math.ceil(Date.now() / 1_000) + 3_600;
    resolveQuota(resetSeconds);
    await setImmediate();
    expect(limits.isLimited("session")).toBe(true);
    expect(limits.view("session")).toMatchObject({
      resetsAt: resetSeconds * 1_000,
      continueAt: null,
      manual: "cancelled",
    });
  });

  it("keeps the newest hold when an earlier quota read resolves later", async () => {
    const { limits, hit, publishLimit } = await fixture();
    const resolveEarlier = hit("first");
    const resolveLatest = hit("second");
    const resetSeconds = Math.ceil(Date.now() / 1_000) + 86_400;
    resolveLatest(resetSeconds);
    await setImmediate();
    resolveEarlier(resetSeconds + 120);
    await setImmediate();
    expect(limits.view("session")).toMatchObject({
      message: "second",
      resetsAt: resetSeconds * 1_000,
    });
    expect(publishLimit).toHaveBeenCalledTimes(1);
  });
});

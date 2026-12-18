import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CODEX_ACCOUNT_LIMIT_METHOD,
  CODEX_ACCOUNT_LIMIT_PARAMS,
  CODEX_ACCOUNT_SESSIONS_METHOD,
  CodexUsageLimits,
} from "../../../packages/backend/src/agents/codex/usage-limits";
import { readManagedUsageLimit } from "../../../packages/backend/src/managed-ledger";
import * as ledger from "../../../packages/backend/src/managed-ledger";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanup.splice(0)) await close();
});

function account(userId: string, workspaceId = "workspace", sessionId = "login") {
  return {
    activeSessionId: sessionId,
    sessions: [
      {
        sessionId,
        isActive: true,
        userId,
        selectedWorkspaceAccountId: workspaceId,
      },
    ],
  };
}

async function fixture(
  withAccount = false,
  options: Partial<ConstructorParameters<typeof CodexUsageLimits>[0]> = {},
) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "agentkib-codex-usage-limits-"));
  const publishLimit = vi.fn();
  const controlSession = vi.fn(async () => ({ accepted: true }));
  const readAccountLimit = vi.fn(async () => ({ ordinaryUsageAllowed: true }));
  const readAccount = vi.fn(async () => account("fixture-original"));
  const open = (runtimeBootId = "boot") =>
    new CodexUsageLimits({
      dataDir,
      runtimeBootId,
      isShuttingDown: () => false,
      readLive: async () => ({ status: "idle", runtimeBootId, revision: 9 }),
      controlSession,
      publishLimit,
      limitEnded: () => undefined,
      home: () => dataDir,
      readAccountLimit,
      ...(withAccount && {
        readAccount,
        accountSalt: () => "fixture-local-salt",
        readColdLeadQuota: async (id: string) => {
          const readIdentity = options.readAccount ?? readAccount;
          const readQuota = options.readAccountLimit ?? readAccountLimit;
          const before = await readIdentity(id);
          const quota = await readQuota(id);
          const after = await readIdentity(id);
          return { before, quota, after };
        },
      }),
      reloadIdleRunner: async () => undefined,
      ...options,
    });
  const limits = open();
  cleanup.push(async () => {
    vi.useRealTimers();
    limits.stopTimers();
    await rm(dataDir, { recursive: true, force: true });
  });
  const hit = (turnId: string, owner = limits) => {
    const quota = Promise.withResolvers<unknown>();
    const request = vi.fn((method: string) =>
      method === CODEX_ACCOUNT_SESSIONS_METHOD ? readAccount() : quota.promise,
    );
    owner.onTurnCompleted(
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
  return {
    dataDir,
    limits,
    open,
    hit,
    publishLimit,
    userSend,
    live,
    controlSession,
    nextPublication: () =>
      new Promise<void>((resolve) => {
        publishLimit.mockImplementationOnce(() => resolve());
      }),
    readAccountLimit,
    readAccount,
  };
}

describe("Codex quota reads after a terminal usage-limit error", () => {
  it("requires both a fresh quota reply and a confirmed account for an empty cold lead", async () => {
    const noAccount = await fixture(false);
    await expect(noAccount.limits.refreshWorker("session", "cold-lead")).resolves.toBe(false);
    const current = await fixture(true);
    await expect(current.limits.refreshWorker("session", "cold-lead")).resolves.toBe(true);
    expect(current.readAccount).toHaveBeenCalledTimes(2);
    expect(current.readAccountLimit).toHaveBeenCalledTimes(1);
    expect(current.controlSession).not.toHaveBeenCalled();
  });

  it("discards a positive cold lead read overtaken by a credential change", async () => {
    const started = Promise.withResolvers<void>();
    const quota = Promise.withResolvers<{ ordinaryUsageAllowed: boolean }>();
    const current = await fixture(true, {
      readAccountLimit: () => {
        started.resolve();
        return quota.promise;
      },
    });
    const result = current.limits.refreshWorker("session", "cold-lead");
    await started.promise;
    await writeFile(path.join(current.dataDir, "auth.json"), "{}");
    quota.resolve({ ordinaryUsageAllowed: true });
    await expect(result).resolves.toBe(false);
    expect(current.controlSession).not.toHaveBeenCalled();
  });

  it.each([
    ["wrong workspace", "other-workspace"],
    ["empty quota account", ""],
    ["unknown quota account shape", {}],
  ])("keeps a cold lead paused when quota has %s", async (_label, accountId) => {
    const current = await fixture(true, {
      readAccountLimit: async () => ({ ordinaryUsageAllowed: true, accountId }),
    });
    await expect(current.limits.refreshWorker("session", "cold-lead")).resolves.toBe(false);
    expect(current.controlSession).not.toHaveBeenCalled();
  });

  it.each([
    ["no account field on an older CLI", {}],
    ["null account field", { accountId: null }],
    ["matching workspace account", { accountId: "workspace" }],
  ])("accepts ordinary usage when stable account evidence has %s", async (_label, extra) => {
    const current = await fixture(true, {
      readAccountLimit: async () => ({ ordinaryUsageAllowed: true, ...extra }),
    });
    await expect(current.limits.refreshWorker("session", "cold-lead")).resolves.toBe(true);
    expect(current.readAccount).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["blank active session", account("user", "workspace", " ")],
    ["empty user", account("")],
    ["blank workspace account", account("user", "  ")],
  ])("rejects a cold quota check with a %s", async (_label, identity) => {
    const current = await fixture(true, { readAccount: async () => identity });
    await expect(current.limits.refreshWorker("session", "cold-lead")).resolves.toBe(false);
  });

  it.each([
    ["session", account("fixture-original", "workspace", "new-login")],
    ["user", account("different-user")],
    ["workspace", account("fixture-original", "changed-workspace")],
  ])("does not use a quota read spanning a change of %s", async (_label, newAccount) => {
    const readAccount = vi
      .fn()
      .mockResolvedValueOnce(account("fixture-original"))
      .mockResolvedValueOnce(newAccount);
    const current = await fixture(true, { readAccount });
    await expect(current.limits.refreshWorker("session", "cold-lead")).resolves.toBe(false);
  });

  it.each([
    ["account switch", "unknown", false],
    ["unspecified update", undefined, false],
    ["routing discovery", "workspaceRoutingReady", true],
  ])(
    "binds a pending cold check across a native %s notification",
    async (_label, reason, allowed) => {
      const started = Promise.withResolvers<void>();
      const quota = Promise.withResolvers<{ ordinaryUsageAllowed: boolean }>();
      const current = await fixture(true, {
        readAccountLimit: () => {
          started.resolve();
          return quota.promise;
        },
      });
      const result = current.limits.refreshWorker("session", "cold-lead");
      await started.promise;
      current.limits.observeAccountUpdate(reason);
      quota.resolve({ ordinaryUsageAllowed: true });
      await expect(result).resolves.toBe(allowed);
      if (!allowed)
        await expect(current.limits.refreshWorker("session", "cold-lead")).resolves.toBe(true);
    },
  );

  it("keeps a cold lead paused through an incomplete or quota-blocked account response", async () => {
    for (const quota of [{}, { ordinaryUsageAllowed: false }]) {
      const current = await fixture(true, { readAccountLimit: async () => quota });
      await expect(current.limits.refreshWorker("session", "cold-lead")).resolves.toBe(false);
      expect(current.controlSession).not.toHaveBeenCalled();
    }
  });

  it("distinguishes a pending quota read from a recovered account for collaboration", async () => {
    const { limits, hit, live } = await fixture();
    const resolve = hit("first");
    expect(live()).not.toHaveProperty("usageLimitPending");
    const workerLive = () =>
      limits.projectLive("session", { executionMode: "codex-managed" }, true);
    expect(workerLive()).toMatchObject({ usageLimit: null, usageLimitPending: true });
    await expect(limits.refreshWorker("session")).resolves.toBe(false);
    resolve(Math.ceil(Date.now() / 1000) + 60);
    await setImmediate();
    expect(workerLive()).toMatchObject({ usageLimit: { kind: "weekly" } });
    expect(workerLive()).not.toHaveProperty("usageLimitPending");
  });

  it("keeps the preceding sender while a hosted add is unresolved and cancels a revoked start", async () => {
    const f = await fixture();
    f.userSend("device-a");
    const requestId = randomUUID();
    const stage = f.limits.hostQueueAttempt(
      {
        operation: "send",
        sessionId: "session",
        requestId,
        deviceId: "device-b",
        runtimeBootId: "boot",
        expectedRevision: 12,
      },
      true,
      () => {},
    );
    stage.beforeWrite();
    const complete = async (turnId: string) => {
      const published = Promise.withResolvers<void>();
      f.publishLimit.mockImplementationOnce(() => published.resolve());
      f.hit(turnId)(Math.ceil(Date.now() / 1000) + 60);
      await published.promise;
      return readManagedUsageLimit(f.dataDir, "session")?.limit;
    };
    // A terminal from the previous turn can arrive after add and before the queued start.
    expect(await complete("turn-a")).toMatchObject({ deviceId: "device-a", manual: null });
    // An unrelated echoed request must never claim the staged device.
    f.limits.observeHostQueueStart("session", "different-request", "turn-a");
    f.limits.invalidateDevice("device-b");
    expect(readManagedUsageLimit(f.dataDir, "session")?.limit).toMatchObject({
      deviceId: "device-a",
      continueAt: expect.any(Number),
    });
    f.limits.observeHostQueueStart("session", requestId, "turn-b");
    expect(await complete("turn-b")).toMatchObject({
      deviceId: "device-b",
      manual: "cancelled",
      continueAt: null,
    });
  });

  it("uses a restricted local hosted permit for the continue until a restart requires confirmation", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const f = await fixture();
    f.userSend("desktop-local");
    const stage = f.limits.hostQueueAttempt(
      {
        operation: "send",
        sessionId: "session",
        requestId: randomUUID(),
        deviceId: "desktop-local",
        runtimeBootId: "boot",
        expectedRevision: 12,
      },
      true,
      () => {},
    );
    stage.beforeWrite();
    stage.started("hosted-turn");
    const published = Promise.withResolvers<void>();
    f.publishLimit.mockImplementationOnce(() => published.resolve());
    f.hit("hosted-turn")(Math.ceil(Date.now() / 1000) + 1);
    await published.promise;
    const due = f.limits.view("session")?.continueAt;
    expect(due).toEqual(expect.any(Number));
    expect(readManagedUsageLimit(f.dataDir, "session")?.limit).toMatchObject({
      deviceId: "desktop-local",
      continueAt: null,
      manual: "restarted",
    });
    const restored = f.open("next-boot");
    expect(restored.view("session")).toMatchObject({ continueAt: null, manual: "restarted" });
    await vi.advanceTimersByTimeAsync(due! - Date.now() + 1);
    expect(f.controlSession).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ deviceId: "desktop-local", operation: "send" }),
      true,
    );
  });

  it("retains a due quota continuation until the user's delegation resumes", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    let paused = true;
    const { limits, hit, controlSession } = await fixture(false, {
      userDelegationPaused: () => paused,
    });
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

  it("retires a restored deadline missed by 31 minutes unless a usage-limited goal can resume", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const f = await fixture();
    f.hit("first")(Math.ceil(Date.now() / 1_000) + 1);
    await setImmediate();
    const due = f.limits.view("session")!.continueAt!;
    f.limits.stopTimers();
    vi.setSystemTime(due + 31 * 60_000);
    const later = f.open("replacement");
    try {
      later.view("session");
      await vi.advanceTimersByTimeAsync(1);
      expect(f.controlSession).not.toHaveBeenCalled();
      expect(f.readAccountLimit).not.toHaveBeenCalled();
      expect(readManagedUsageLimit(f.dataDir, "session")?.limit).toMatchObject({
        manual: "stale",
        continueAt: null,
      });
    } finally {
      later.stopTimers();
    }
  });

  it.each(["deleted", "archived", "used in old version"] as const)(
    "clears a restored Codex hold when the session is %s",
    async (what) => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const target = vi.fn<
        NonNullable<ConstructorParameters<typeof CodexUsageLimits>[0]["target"]>
      >(() => ({ stored: { archived: false }, indexed: null }));
      const endedTurns = vi.fn(async () => [
        {
          turnId: "new",
          outcome: "completed" as const,
          startedAt: new Date(Date.now() - 1_000).toISOString(),
          endedAt: new Date().toISOString(),
        },
      ]);
      const f = await fixture(false, {
        target,
        ...(what === "used in old version" && { endedTurns }),
      });
      f.hit("first")(Math.ceil(Date.now() / 1_000) + 1);
      await setImmediate();
      const due = f.limits.view("session")!.continueAt!;
      f.limits.stopTimers();
      if (what === "archived")
        target.mockReturnValue({ stored: { archived: true }, indexed: null });
      if (what === "deleted") target.mockReturnValue({ stored: null, indexed: null });
      vi.setSystemTime(due);
      const later = f.open("replacement");
      try {
        later.view("session");
        await vi.advanceTimersByTimeAsync(1);
        expect(readManagedUsageLimit(f.dataDir, "session")).toBeNull();
        expect(f.controlSession).not.toHaveBeenCalled();
      } finally {
        later.stopTimers();
      }
    },
  );

  it("rechecks a restored quota with backoff without rewriting every probe, then retires the hold", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const readAccountLimit = vi.fn(async () => ({ ordinaryUsageAllowed: false }));
    const live = { status: "idle", goal: { status: "usageLimited" } };
    const f = await fixture(false, { readAccountLimit, readLive: async () => live });
    f.hit("first")(Math.ceil(Date.now() / 1_000) + 1);
    await setImmediate();
    const due = f.limits.view("session")!.continueAt!;
    f.limits.stopTimers();
    vi.setSystemTime(due);
    const later = f.open("replacement");
    const save = vi.spyOn(ledger, "saveManagedUsageLimit");
    try {
      later.view("session");
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(readAccountLimit).toHaveBeenCalledTimes(5);
      expect(save).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      expect(save).toHaveBeenCalledTimes(2);
      expect(later.view("session")).toMatchObject({ manual: "stale", continueAt: null });
      expect(f.controlSession).not.toHaveBeenCalled();
    } finally {
      later.stopTimers();
      save.mockRestore();
    }
  });

  it("retains the original deadline and attempt count after restart", async () => {
    const { limits, open, hit } = await fixture();
    const resetSeconds = Math.ceil(Date.now() / 1_000) + 3_600;
    hit("first")(resetSeconds);
    await setImmediate();
    const held = limits.view("session");
    expect(held).toMatchObject({ resetsAt: resetSeconds * 1000, autoContinues: 0, manual: null });
    limits.stopTimers();
    const restarted = open("next-boot");
    try {
      expect(restarted.view("session")).toEqual(held);
    } finally {
      restarted.stopTimers();
    }
  });

  it("recognizes a replacement account after restart without dispatching or exposing its identity", async () => {
    const f = await fixture(true);
    const seconds = Math.ceil(Date.now() / 1000);
    f.hit("first")(seconds + 3600);
    await setImmediate();
    const persisted = readManagedUsageLimit(f.dataDir, "session")?.limit;
    expect(persisted?.accountKey).toMatch(/^[a-f0-9]{64}$/);
    expect(f.limits.view("session")).not.toHaveProperty("accountKey");
    f.limits.stopTimers();
    const restarted = f.open("next-boot");
    try {
      f.readAccount.mockResolvedValue(account("fixture-replacement"));
      restarted.observeAccount();
      await setImmediate();
      expect(f.readAccountLimit).toHaveBeenCalledTimes(1);
      expect(restarted.view("session")).toBeNull();
      expect(f.controlSession).not.toHaveBeenCalled();
      expect(readManagedUsageLimit(f.dataDir, "session")).toBeNull();
    } finally {
      restarted.stopTimers();
    }
  });

  it("waits for the replacement account proof before consuming a restored hold", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const limitEnded = vi.fn();
    const f = await fixture(true, { limitEnded });
    f.hit("first")(Math.ceil(Date.now() / 1000) + 1);
    await setImmediate();
    const due = f.limits.view("session")!.continueAt!;
    f.limits.stopTimers();
    const identity = Promise.withResolvers<ReturnType<typeof account>>();
    f.readAccount.mockReturnValue(identity.promise);
    const restarted = f.open("replacement");
    try {
      restarted.observeAccount();
      await vi.advanceTimersByTimeAsync(due - Date.now());
      expect(f.controlSession).not.toHaveBeenCalled();
      identity.resolve(account("fixture-replacement"));
      await vi.advanceTimersByTimeAsync(1);
      expect(f.controlSession).not.toHaveBeenCalled();
      expect(readManagedUsageLimit(f.dataDir, "session")).toBeNull();
      expect(limitEnded).toHaveBeenCalledExactlyOnceWith("session");
    } finally {
      identity.resolve(account("fixture-replacement"));
      restarted.stopTimers();
    }
  });

  it("keeps a known account's restored hold until that account is confirmed again", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const f = await fixture(true);
    f.hit("first")(Math.ceil(Date.now() / 1000) + 1);
    await setImmediate();
    const due = f.limits.view("session")!.continueAt!;
    f.limits.stopTimers();
    f.readAccount.mockRejectedValueOnce(new Error("account evidence unavailable"));
    const restarted = f.open("replacement");
    try {
      restarted.view("session");
      await vi.advanceTimersByTimeAsync(due - Date.now());
      expect(f.controlSession).not.toHaveBeenCalled();
      expect(readManagedUsageLimit(f.dataDir, "session")?.limit.continueAt).toBe(due);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.controlSession).toHaveBeenCalledOnce();
      expect(readManagedUsageLimit(f.dataDir, "session")?.limit.continueAt).toBeNull();
    } finally {
      restarted.stopTimers();
    }
  });

  it.each([1, 2])("retires a restored hold if native history read %s keeps failing", async (at) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const endedTurns = vi.fn(async () => {
      if (at === 2 && endedTurns.mock.calls.length % 2 === 1) return [];
      throw new Error("unreadable native history");
    });
    const f = await fixture(false, {
      endedTurns,
      readLive: async () => ({ status: "idle", goal: { status: "usageLimited" } }),
    });
    f.hit("first")(Math.ceil(Date.now() / 1000) + 1);
    await setImmediate();
    const due = f.limits.view("session")!.continueAt!;
    f.limits.stopTimers();
    vi.setSystemTime(due);
    const restarted = f.open("replacement");
    try {
      restarted.view("session");
      await vi.advanceTimersByTimeAsync(25 * 60 * 60_000);
      expect(f.controlSession).not.toHaveBeenCalled();
      expect(readManagedUsageLimit(f.dataDir, "session")?.limit).toMatchObject({
        manual: "stale",
        continueAt: null,
      });
      expect(endedTurns.mock.calls.length).toBeLessThan(120);
    } finally {
      restarted.stopTimers();
    }
  });

  it("checks the current account before a restored automatic send and consumes the deadline once", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { limits, open, hit, readAccountLimit, controlSession } = await fixture();
    hit("first")(Math.ceil(Date.now() / 1000) + 1);
    await setImmediate();
    const time = limits.view("session")!.continueAt!;
    limits.stopTimers();
    readAccountLimit.mockResolvedValueOnce({ ordinaryUsageAllowed: false });
    const restarted = open("new-boot");
    try {
      restarted.view("session");
      await vi.advanceTimersByTimeAsync(time - Date.now());
      expect(readAccountLimit).toHaveBeenCalledTimes(1);
      expect(controlSession).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(controlSession).toHaveBeenCalledTimes(1);
      expect(controlSession).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: "send",
          runtimeBootId: "new-boot",
          expectedRevision: 9,
        }),
        false,
      );
      restarted.stopTimers();
      const afterDispatch = open("another-boot");
      try {
        expect(afterDispatch.view("session")).toMatchObject({ continueAt: null, manual: "stale" });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(controlSession).toHaveBeenCalledTimes(1);
      } finally {
        afterDispatch.stopTimers();
      }
    } finally {
      restarted.stopTimers();
    }
  });

  it("holds the session before the account read supplies a reset time", async () => {
    const { limits, hit, live, publishLimit } = await fixture();
    const resolveQuota = hit("first");
    expect(limits.isLimited("session")).toBe(true);
    expect(() => limits.assertQueueAdmission("session")).toThrow("worker-usage-limited");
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

  it("keeps a due hold and retries after a ledger write fails without dispatching", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { limits, hit, controlSession } = await fixture();
    hit("first")(Math.ceil(Date.now() / 1000) + 1);
    await setImmediate();
    const original = limits.view("session")!;
    const save = vi.spyOn(ledger, "saveManagedUsageLimit").mockImplementationOnce(() => {
      throw new Error("database is busy");
    });
    try {
      await vi.advanceTimersByTimeAsync(original.continueAt! - Date.now());
      expect(controlSession).not.toHaveBeenCalled();
      expect(limits.view("session")).toEqual(original);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(controlSession).toHaveBeenCalledTimes(1);
    } finally {
      save.mockRestore();
    }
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

  it.each(["manual cancellation", "authorization revoked during the read"] as const)(
    "keeps a Codex quota hold cancelled when another native turn reaches the limit (%s)",
    async (cause) => {
      const { dataDir, limits, open, hit, userSend, nextPublication } = await fixture();
      userSend("paired-device");
      const reset = Math.ceil(Date.now() / 1000) + 600;
      const first = hit("first");
      if (cause === "manual cancellation") {
        const published = nextPublication();
        first(reset);
        await published;
        const requestId = randomUUID();
        expect(
          limits.cancel(
            {
              operation: "usage-limit-cancel",
              sessionId: "session",
              requestId,
              deviceId: "paired-device",
              runtimeBootId: "boot",
              expectedRevision: 9,
            },
            { workspace_id: "workspace" },
            requestId,
          ),
        ).toMatchObject({ accepted: true });
      } else {
        limits.invalidateDevice("paired-device");
      }

      const second = hit("native-successor");
      const paused = { continueAt: null, manual: "cancelled" };
      expect(readManagedUsageLimit(dataDir, "session")?.limit).toMatchObject(paused);
      const restarted = open("next-boot");
      try {
        expect(restarted.view("session")).toMatchObject(paused);
      } finally {
        restarted.stopTimers();
      }
      const published = nextPublication();
      second(reset + 60);
      first(reset);
      await published;
      expect(limits.view("session")).toMatchObject({ ...paused, resetsAt: (reset + 60) * 1_000 });

      userSend("desktop-local");
      const next = nextPublication();
      hit("user-started")(reset + 120);
      await next;
      expect(limits.view("session")).toMatchObject({
        manual: null,
        resetsAt: (reset + 120) * 1_000,
      });
      expect(limits.view("session")?.continueAt).toBeGreaterThan((reset + 120) * 1_000);
    },
  );

  it("persists a device revocation during a quota read before the next boot sees any turns", async () => {
    const { dataDir, limits, open, hit, userSend, nextPublication, publishLimit, controlSession } =
      await fixture();
    userSend("paired-device");
    hit("first");
    limits.invalidateDevice("paired-device");
    limits.stopTimers();
    expect(publishLimit).not.toHaveBeenCalled();
    const cancelled = { continueAt: null, manual: "cancelled" };
    expect(readManagedUsageLimit(dataDir, "session")?.limit).toMatchObject(cancelled);

    const restarted = open("next-boot");
    try {
      expect(restarted.view("session")).toMatchObject(cancelled);
      const published = nextPublication();
      const reset = Math.ceil(Date.now() / 1000) + 600;
      hit("native-successor", restarted)(reset);
      await published;
      expect(restarted.view("session")).toMatchObject({ ...cancelled, resetsAt: reset * 1000 });
      expect(readManagedUsageLimit(dataDir, "session")?.limit).toMatchObject(cancelled);
      expect(controlSession).not.toHaveBeenCalled();
    } finally {
      restarted.stopTimers();
    }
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

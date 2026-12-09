import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { REMOTE_ERROR_CONTRACT, schedulesMayBeReady } from "@agentkib/runtime-protocol";
import { RuntimeRequestError } from "../runtime-host";
import {
  ClaudeHostScheduler,
  type ClaudeScheduledSession,
  type ClaudeScheduleAuthority,
} from "./claude-scheduler";
import { createWebControlState, HOSTED_ORIGIN, WebAccessService } from "./service";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.useRealTimers();
});

function useScheduleClock() {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
}

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture(agent?: ClaudeScheduledSession["agent"], deviceId = "phone") {
  const session: ClaudeScheduledSession = {
    sessionId: "session",
    ...(agent && { agent }),
    workspaceId: "workspace",
    runtimeBootId: "runtime",
    revision: 7,
    paused: false,
    next: {
      itemId: "work",
      requestId: "request",
      deviceId,
      kind: "queue",
      requiresAttachments: true,
    },
  };
  const invoke = vi.fn(async (input: unknown): Promise<unknown> => {
    const value = input as Record<string, unknown>;
    if (value.operation === "schedule-list") return { sessions: [structuredClone(session)] };
    if (value.operation === "schedule-prepare")
      return { accepted: true, permitId: "permit", expectedRevision: 8, runtimeBootId: "runtime" };
    return { accepted: true };
  });
  const authority: ClaudeScheduleAuthority = {
    owns: (id) => id === deviceId,
    authorize: vi.fn(async () => {}),
    reserve: vi.fn(() => true),
    release: vi.fn(),
    settled: vi.fn(async () => {}),
  };
  const scheduler = new ClaudeHostScheduler(invoke);
  const unregister = scheduler.register(authority);
  cleanups.push(unregister);
  return {
    session,
    invoke,
    authority,
    scheduler,
    unregister,
    operations: () =>
      invoke.mock.calls.map(([value]) => (value as Record<string, unknown>).operation),
  };
}

describe("idle host scheduling", () => {
  function idle() {
    useScheduleClock();
    const f = fixture();
    f.session.next = null;
    return {
      ...f,
      scans: () => f.operations().filter((operation) => operation === "schedule-list").length,
    };
  }

  it("checks 100 empty queues 20 times over ten minutes", async () => {
    const f = idle();
    f.invoke.mockResolvedValue({
      sessions: Array.from({ length: 100 }, (_, i) => ({
        ...f.session,
        sessionId: String(i),
      })),
    });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(f.scans()).toBe(20);
  });

  it("starts on the first idle event and coalesces 100 idle events across one second", async () => {
    const f = idle();
    const starts: number[] = [];
    f.invoke.mockImplementation(async () => {
      starts.push(performance.now());
      return { sessions: [] };
    });
    for (let index = 0; index < 100; index++) {
      if (schedulesMayBeReady("state", { status: "idle" })) f.scheduler.wake();
      if (index === 0) expect(starts).toEqual([0]);
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(starts).toEqual([0, 250, 500, 750, 1_000]);
    await vi.advanceTimersByTimeAsync(249);
    expect(f.scans()).toBe(5);
  });

  it.each([
    ["enqueue", "invalidate", { domains: ["queue"] }],
    ["ready", "state", { status: "idle" }],
    ["resume", "invalidate", { domains: ["queue", "receipts"] }],
  ] as const)("wakes for the runtime %s event", async (_name, type, payload) => {
    const f = idle();
    await vi.advanceTimersByTimeAsync(1_250);
    if (schedulesMayBeReady(type, payload)) f.scheduler.wake();
    expect(f.scans()).toBe(2);
  });

  it("wakes immediately after waking the computer", async () => {
    const f = idle();
    await vi.advanceTimersByTimeAsync(1_250);
    f.scheduler.wake();
    expect(f.scans()).toBe(2);
  });

  it("wakes immediately on a device authorization change", async () => {
    const f = idle();
    await vi.advanceTimersByTimeAsync(1_250);
    f.scheduler.authorizationChanged("phone");
    expect(f.scans()).toBe(2);
  });

  it("coalesces wakeups during a scan and checks once more after it settles", async () => {
    const f = idle();
    let resolve!: (result: { sessions: [] }) => void;
    const read = new Promise<{ sessions: [] }>((done) => (resolve = done));
    f.invoke.mockImplementationOnce(() => read);
    const first = f.scheduler.tick();
    f.scheduler.wake();
    f.scheduler.wake();
    expect(f.scans()).toBe(1);
    resolve({ sessions: [] });
    await first;
    await vi.advanceTimersByTimeAsync(249);
    expect(f.scans()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.scans()).toBe(2);
  });

  it("wakes at the quota deadline without waiting for the fallback scan", async () => {
    const f = idle();
    const continueAt = Date.now() + 10_000;
    Object.assign(f.session, { paused: true, continueAt });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(f.scans()).toBe(1);
    expect(f.operations()).not.toContain("schedule-continue");
    await vi.advanceTimersByTimeAsync(1);
    expect(f.operations()).toContain("schedule-continue");
  });

  it("finds durable work on the next fallback scan when its wake is lost", async () => {
    const f = idle();
    await vi.advanceTimersByTimeAsync(1_000);
    f.session.pending = true;
    await vi.advanceTimersByTimeAsync(29_999);
    expect(f.scans()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.scans()).toBe(2);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(f.scans()).toBe(5);
  });

  it.each(["skipped", "serialQueueUnavailable", "rejected"] as const)(
    "retries an incomplete schedule list in one second (%s)",
    async (failure) => {
      const f = idle();
      await vi.advanceTimersByTimeAsync(1_250);
      if (failure === "rejected") f.invoke.mockRejectedValueOnce(new Error("database is locked"));
      else f.invoke.mockResolvedValueOnce({ sessions: [], [failure]: true });
      f.scheduler.wake();
      await vi.advanceTimersByTimeAsync(999);
      expect(f.scans()).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.scans()).toBe(3);
    },
  );

  it("immediately checks due quota work when elected primary", async () => {
    const f = idle();
    f.scheduler.setSharedRuntimePrimary(false);
    Object.assign(f.session, { paused: true, continueAt: Date.now() });
    await vi.advanceTimersByTimeAsync(1_250);
    expect(f.operations()).toEqual(["schedule-list"]);
    f.scheduler.setSharedRuntimePrimary(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.operations()).toEqual(["schedule-list", "schedule-list", "schedule-continue"]);
  });

  it("keeps one-second scans while an item is already dispatchable", async () => {
    useScheduleClock();
    const f = fixture();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.operations().filter((operation) => operation === "schedule-list")).toHaveLength(5);
  });
});
describe("shared Claude host scheduler", () => {
  it("authorizes the original device before prepare and again immediately before dispatch", async () => {
    const f = fixture();
    await f.scheduler.tick();
    expect(f.operations()).toEqual(["schedule-list", "schedule-prepare", "schedule-dispatch"]);
    expect(f.authority.authorize).toHaveBeenCalledTimes(2);
    expect(f.invoke).toHaveBeenLastCalledWith(
      expect.objectContaining({
        deviceId: "phone",
        expectedRevision: 8,
        permitId: "permit",
        requestId: "request",
      }),
    );
    expect(f.authority.release).toHaveBeenCalledWith("session");
  });
  it.each([
    [false, true],
    [true, false],
  ])("dispatches a Codex wait with the fresh restriction (%s to %s)", async (before, after) => {
    const f = fixture("codex");
    const authorize = vi
      .mocked(f.authority.authorize)
      .mockResolvedValueOnce({ restrictNativePolicy: before })
      .mockResolvedValueOnce({ restrictNativePolicy: after });
    await f.scheduler.tick();
    expect(f.operations()).toEqual(["schedule-list", "schedule-prepare", "schedule-dispatch"]);
    expect(authorize.mock.calls).toEqual([[f.session], [f.session]]);
    expect(authorize.mock.invocationCallOrder[0]!).toBeLessThan(
      f.invoke.mock.invocationCallOrder[1]!,
    );
    expect(f.invoke.mock.invocationCallOrder[1]!).toBeLessThan(
      authorize.mock.invocationCallOrder[1]!,
    );
    expect(authorize.mock.invocationCallOrder[1]!).toBeLessThan(
      f.invoke.mock.invocationCallOrder[2]!,
    );
    expect(f.invoke).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        operation: "schedule-prepare",
        agent: "codex",
        expectedRevision: 7,
        itemId: "work",
        deviceId: "phone",
      }),
    );
    expect(f.invoke).toHaveBeenLastCalledWith({
      operation: "schedule-dispatch",
      agent: "codex",
      sessionId: "session",
      itemId: "work",
      deviceId: "phone",
      requestId: "request",
      expectedRevision: 8,
      runtimeBootId: "runtime",
      permitId: "permit",
      restrictNativePolicy: after,
    });
  });

  it("invalidates a prepared Codex permit when fresh authorization is denied", async () => {
    const f = fixture("codex");
    const trace = vi.fn();
    f.authority.trace = trace;
    vi.mocked(f.authority.authorize)
      .mockResolvedValueOnce({ restrictNativePolicy: false })
      .mockRejectedValueOnce(new Error("Codex send grant revoked"));
    await f.scheduler.tick();
    expect(f.operations()).toEqual(["schedule-list", "schedule-prepare", "schedule-pause"]);
    expect(f.invoke).toHaveBeenLastCalledWith(
      expect.objectContaining({
        operation: "schedule-pause",
        agent: "codex",
        itemId: "work",
        reason: "authorization-or-prepare-failed",
      }),
    );
    expect(f.authority.release).toHaveBeenCalledExactlyOnceWith("session");
    expect(trace).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ agent: "codex", stage: "pre-send", result: "transient" }),
    );
    expect(trace.mock.calls[0]?.[0]).not.toHaveProperty("paused");
  });

  it("fences a Codex device epoch change after its permit is prepared", async () => {
    const f = fixture("codex");
    let startAuthorize!: () => void;
    const started = new Promise<void>((resolve) => {
      startAuthorize = resolve;
    });
    let verify!: (policy: { restrictNativePolicy: boolean }) => void;
    const verified = new Promise<{ restrictNativePolicy: boolean }>((resolve) => {
      verify = resolve;
    });
    vi.mocked(f.authority.authorize)
      .mockResolvedValueOnce({ restrictNativePolicy: false })
      .mockImplementationOnce(() => {
        startAuthorize();
        return verified;
      });
    const tick = f.scheduler.tick();
    await started;
    expect(f.operations()).toEqual(["schedule-list", "schedule-prepare"]);
    await f.scheduler.invalidate("phone", "access-downgraded");
    verify({ restrictNativePolicy: false });
    await tick;
    expect(f.operations()).not.toContain("schedule-dispatch");
    expect(f.operations()).toContain("schedule-invalidate");
    expect(f.invoke).toHaveBeenLastCalledWith(
      expect.objectContaining({
        operation: "schedule-pause",
        agent: "codex",
        itemId: "work",
        reason: "authorization-changed",
      }),
    );
  });

  it("keeps ready Codex waits on host shutdown", async () => {
    const f = fixture("codex");
    vi.mocked(f.authority.reserve).mockReturnValue(false);
    await f.scheduler.tick();
    await f.scheduler.invalidate("phone", "application-quit");
    await f.scheduler.tick();
    expect(f.invoke).toHaveBeenCalledWith({
      operation: "schedule-invalidate",
      deviceId: "phone",
      quitting: true,
    });
    expect(f.operations()).not.toContain("schedule-pause");
    expect(f.operations()).not.toContain("schedule-dispatch");
  });

  it("schedules a verified LAN Codex wait with a send-only device grant", async () => {
    const root = await mkdtemp(join(tmpdir(), "ak-lan-codex-scheduler-"));
    const f = fixture("codex");
    f.unregister();
    f.session.next!.requiresAttachments = false;
    const address = "192.168.20.10";
    const port = 1422;
    const workspaces = [{ id: "workspace", name: "Workspace", path: root }];
    const catalog = vi.fn(async () => ({
      sessions: [{ id: "session", agent: "codex", workspace_id: "workspace" }],
      workspaces,
    }));
    const control = createWebControlState();
    const service = new WebAccessService({
      mode: "lan",
      addresses: () => [{ name: "test", address }],
      dataDir: root,
      staticDir: root,
      workspaceRequest: async () => workspaces,
      sessionRequest: async ({ host }) =>
        host.request.operation === "catalog" ? catalog() : f.invoke(host.request),
      enableSerialSessionScheduler: true,
      verifiedCodex: true,
      sharedControl: control,
    });
    const listen = vi.spyOn(Server.prototype, "listen").mockImplementation(function (
      this: Server,
      ...input: unknown[]
    ) {
      const ready = input.at(-1);
      if (typeof ready === "function") ready();
      return this;
    } as typeof Server.prototype.listen);
    try {
      await writeFile(
        join(root, "web-access.json"),
        JSON.stringify({
          config: {
            enabled: true,
            port,
            externalOrigin: HOSTED_ORIGIN,
            experimentalEnabled: true,
            lanAddress: address,
            allowPlaintext: true,
          },
          credentials: [
            {
              hash: "a".repeat(64),
              expiresAt: Date.now() + 60_000,
              binding: `${HOSTED_ORIGIN}|http://${address}:${port}`,
              device: { id: "phone", name: "LAN phone", send: true, approve: false },
            },
          ],
        }),
      );
      await service.initialize();
      await control.claudeScheduler!.tick();
      expect(catalog).toHaveBeenCalledTimes(2);
      expect(f.operations()).toEqual(["schedule-list", "schedule-prepare", "schedule-dispatch"]);
      expect(f.invoke).toHaveBeenLastCalledWith(
        expect.objectContaining({
          operation: "schedule-dispatch",
          agent: "codex",
          deviceId: "phone",
          restrictNativePolicy: true,
        }),
      );
    } finally {
      listen.mockRestore();
      await service.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["scheduler", "remote request", "startup"] as const)(
    "ends an expired pairing when discovered by %s",
    async (discovery) => {
      const root = await mkdtemp(join(tmpdir(), "ak-expired-pairing-"));
      const listener = createServer();
      await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
      const port = (listener.address() as { port: number }).port;
      await new Promise<void>((resolve) => listener.close(() => resolve()));
      const f = fixture();
      f.unregister();
      f.session.next!.requiresAttachments = false;
      const control = createWebControlState();
      const service = new WebAccessService({
        dataDir: root,
        staticDir: root,
        workspaceRequest: async () => [{ id: "workspace", name: "Workspace", path: root }],
        claudeManagedRequest: f.invoke,
        enableClaudeScheduler: true,
        verifiedClaudeManaged: true,
        sharedControl: control,
      });
      service.setSharedRuntimePrimary(true);
      const expiresAt = Date.now() + 60_000;
      const ended = {
        operation: "schedule-invalidate",
        deviceId: "phone",
        authorizationSource: "pairing-ended",
      };
      const file = join(root, "web-access.json");
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
      try {
        await writeFile(
          file,
          JSON.stringify({
            config: { enabled: true, port, externalOrigin: "", experimentalEnabled: false },
            credentials: [
              {
                hash: "a".repeat(64),
                expiresAt,
                device: {
                  id: "phone",
                  name: "Phone",
                  accessMode: "full",
                  send: true,
                  approve: true,
                  advancedControl: true,
                },
              },
              {
                hash: "b".repeat(64),
                expiresAt: expiresAt + 60_000,
                device: { id: "other-phone", name: "Other phone", send: true, approve: true },
              },
            ],
          }),
        );
        if (discovery === "startup") {
          vi.setSystemTime(expiresAt);
          f.invoke.mockRejectedValueOnce(new Error("runtime_unavailable"));
        }
        await service.initialize();
        const scheduler = control.claudeScheduler!;
        if (discovery !== "startup") {
          await scheduler.tick();
          expect(f.operations()).toEqual([
            "schedule-list",
            "schedule-prepare",
            "schedule-dispatch",
          ]);
          f.invoke.mockClear();
          vi.setSystemTime(expiresAt);
        }
        if (discovery === "remote request") {
          const response = await fetch(`http://127.0.0.1:${port}/api/web/v1/access`, {
            signal: AbortSignal.timeout(3000),
          });
          expect(response.status).toBe(200);
          await response.json();
          expect(f.operations()).toEqual(["schedule-invalidate", "schedule-pause"]);
          expect(f.invoke).toHaveBeenNthCalledWith(1, ended);
        }
        await scheduler.tick();
        expect(
          f.invoke.mock.calls.filter(
            ([request]) => (request as { operation: string }).operation === "schedule-invalidate",
          ),
        ).toEqual(discovery === "startup" ? [[ended], [ended]] : [[ended]]);
        expect(f.operations()).not.toContain("schedule-prepare");
        expect(f.operations()).not.toContain("schedule-dispatch");
        expect(f.invoke).toHaveBeenCalledWith(
          expect.objectContaining({
            operation: "schedule-pause",
            deviceId: "phone",
            reason: "authorization-revoked",
          }),
        );
        // The administrative queue serializes persistence, independent of dispatch.
        expect((await service.request({ operation: "status" })).devices).toMatchObject([
          { id: "other-phone" },
        ]);
        const saved = JSON.parse(await readFile(file, "utf8"));
        expect(
          saved.credentials.map(({ device }: { device: { id: string } }) => device.id),
        ).toEqual(["other-phone"]);
      } finally {
        await service.dispose();
        vi.useRealTimers();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(["fails", "stalls"] as const)(
    "retries a confirmed pairing end even if schedule-list still %s",
    async (list) => {
      const f = fixture();
      let runtimeReady = false;
      let delivered = false;
      let finishList!: (value: unknown) => void;
      const pendingList = new Promise((resolve) => {
        finishList = resolve;
      });
      f.invoke.mockImplementation(async (input) => {
        const { operation } = input as Record<string, unknown>;
        if (operation === "schedule-list") {
          if (list === "fails") throw new Error("catalog unavailable");
          return pendingList;
        }
        if (operation === "schedule-invalidate") {
          if (!runtimeReady) throw new Error("runtime unavailable");
          delivered = true;
        }
        return { ok: true };
      });

      await f.scheduler.invalidate("phone", "pairing-ended");
      const firstTick = f.scheduler.tick();
      if (list === "fails") await firstTick;
      else await Promise.resolve();
      expect(delivered).toBe(false);

      runtimeReady = true;
      const retry = f.scheduler.tick();
      try {
        if (list === "stalls") expect(retry).toBe(firstTick);
        expect(delivered).toBe(true);
        expect(f.invoke).toHaveBeenCalledWith({
          operation: "schedule-invalidate",
          deviceId: "phone",
          authorizationSource: "pairing-ended",
        });
      } finally {
        finishList({ sessions: [] });
        await retry;
      }
      const notifications = () =>
        f.operations().filter((operation) => operation === "schedule-invalidate").length;
      expect(notifications()).toBe(3);
      await f.scheduler.tick();
      expect(notifications()).toBe(3);
    },
  );

  it("keeps dispatching other devices while only one pairing-end notification is in flight", async () => {
    const f = fixture("codex", "active-phone");
    const expired = structuredClone(f.session);
    expired.sessionId = "expired";
    expired.next!.deviceId = "expired-phone";
    let finishNotification!: (value: unknown) => void;
    const pendingNotification = new Promise((resolve) => {
      finishNotification = resolve;
    });
    let notifications = 0;
    f.invoke.mockImplementation(async (input) => {
      const value = input as Record<string, unknown>;
      if (value.operation === "schedule-invalidate") {
        if (++notifications === 1) throw new Error("runtime unavailable");
        return pendingNotification;
      }
      if (value.operation === "schedule-list") return { sessions: [expired, f.session] };
      if (value.operation === "schedule-prepare")
        return {
          accepted: true,
          permitId: "permit",
          expectedRevision: 8,
          runtimeBootId: "runtime",
        };
      return { accepted: true };
    });

    await f.scheduler.invalidate("expired-phone", "pairing-ended");
    const tick = f.scheduler.tick();
    try {
      await expect.poll(() => f.operations().at(-1)).toBe("schedule-dispatch");
      await tick;
      await f.scheduler.tick();
      expect(notifications).toBe(2);
      expect(f.invoke).toHaveBeenCalledWith(
        expect.objectContaining({ operation: "schedule-dispatch", deviceId: "active-phone" }),
      );
      expect(f.invoke).not.toHaveBeenCalledWith(
        expect.objectContaining({ operation: "schedule-pause", deviceId: "expired-phone" }),
      );
    } finally {
      finishNotification({ ok: true });
      await tick;
    }
  });

  it("keeps scheduling ordinary work after a queued report loses authorization", async () => {
    const f = fixture("devin");
    const invoke = f.invoke.getMockImplementation()!;
    f.invoke.mockImplementation(async (input) =>
      (input as { operation: string }).operation === "schedule-dispatch"
        ? {
            accepted: false,
            completed: true,
            controlOutcome: "not-dispatched",
            reason: "access_changed",
          }
        : invoke(input),
    );
    await f.scheduler.tick();
    expect(f.operations()).toEqual(["schedule-list", "schedule-prepare", "schedule-dispatch"]);
  });

  it("coalesces ticks and fences a revoke that races the asynchronous native handshake", async () => {
    const f = fixture();
    let ready!: () => void;
    let prepare!: (value: unknown) => void;
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    f.invoke.mockImplementation(async (input) => {
      const value = input as Record<string, unknown>;
      if (value.operation === "schedule-list") return { sessions: [f.session] };
      if (value.operation === "schedule-prepare") {
        ready();
        return new Promise((resolve) => {
          prepare = resolve;
        });
      }
      return { accepted: true };
    });
    const tick = f.scheduler.tick();
    expect(f.scheduler.tick()).toBe(tick);
    await started;
    await f.scheduler.invalidate("phone", "access-downgraded");
    prepare({ accepted: true, permitId: "permit", expectedRevision: 8, runtimeBootId: "runtime" });
    await tick;
    expect(f.operations()).not.toContain("schedule-dispatch");
    expect(f.operations()).toContain("schedule-invalidate");
    expect(f.operations()).toContain("schedule-pause");
  });
  it("tells the backend when the host stops because the app quits", async () => {
    const f = fixture();
    await f.scheduler.invalidate("phone", "device-revoked");
    await f.scheduler.invalidate("phone", "application-quit");
    expect(
      f.invoke.mock.calls
        .map(([value]) => value as Record<string, unknown>)
        .filter((value) => value.operation === "schedule-invalidate"),
    ).toEqual([
      {
        operation: "schedule-invalidate",
        deviceId: "phone",
        authorizationSource: "device-revoked",
      },
      { operation: "schedule-invalidate", deviceId: "phone", quitting: true },
    ]);
  });
  it("does not invalidate either synthetic local identity as a paired device", async () => {
    const f = fixture();
    await f.scheduler.invalidate("agentkib-local-owner", "device-revoked");
    await f.scheduler.invalidate("desktop-local", "access-downgraded");
    expect(f.operations()).toEqual([]);
  });
  it.each([1, 2])(
    "pauses a Claude item after workspace authorization check %d refuses",
    async (check) => {
      useScheduleClock();
      const f = fixture();
      const reason = REMOTE_ERROR_CONTRACT.workspaceNotAuthorized.code;
      const trace = vi.fn();
      f.authority.trace = trace;
      const authorize = vi.mocked(f.authority.authorize);
      if (check === 2) authorize.mockResolvedValueOnce(undefined);
      authorize.mockRejectedValue(new Error(reason));
      const invoke = f.invoke.getMockImplementation()!;
      f.invoke.mockImplementation(async (input) => {
        const { operation } = input as { operation: string };
        if (operation === "schedule-recover") return { status: "not-dispatched" };
        if (operation === "schedule-pause-refusal") {
          expect(trace).not.toHaveBeenCalled();
          f.session.paused = true;
          return { accepted: true };
        }
        return invoke(input);
      });

      await f.scheduler.tick();
      expect(f.operations()).toEqual([
        "schedule-list",
        ...(check === 2 ? ["schedule-prepare", "schedule-recover"] : []),
        "schedule-pause-refusal",
      ]);
      if (check === 2)
        expect(f.invoke).toHaveBeenCalledWith(
          expect.objectContaining({
            operation: "schedule-recover",
            permitId: "permit",
            itemId: "work",
            requestId: "request",
          }),
        );
      expect(f.invoke).toHaveBeenLastCalledWith({
        operation: "schedule-pause-refusal",
        sessionId: "session",
        runtimeBootId: "runtime",
        itemId: "work",
        requestId: "request",
        deviceId: "phone",
        reason,
      });
      expect(trace).toHaveBeenCalledTimes(1);
      expect(trace).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "schedule-result",
          agent: "claude-code",
          stage: check === 1 ? "eligibility" : "pre-send",
          result: "user-action",
          reason,
          paused: true,
        }),
      );
      f.scheduler.authorizationChanged();
      vi.setSystemTime(Date.now() + 600_000);
      await f.scheduler.tick();
      expect(authorize).toHaveBeenCalledTimes(check);
    },
  );

  it("keeps recovering the exact Claude permit after a workspace refusal and an unavailable lookup", async () => {
    const f = fixture();
    const trace = vi.fn();
    f.authority.trace = trace;
    const authorize = vi.mocked(f.authority.authorize);
    authorize.mockResolvedValueOnce(undefined);
    authorize.mockRejectedValue(new Error(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized.code));
    const invoke = f.invoke.getMockImplementation()!;
    const recover = vi
      .fn()
      .mockResolvedValueOnce({ status: "unavailable" })
      .mockResolvedValueOnce({ status: "unknown" });
    f.invoke.mockImplementation(async (input) =>
      (input as { operation: string }).operation === "schedule-recover"
        ? recover(input)
        : invoke(input),
    );

    await f.scheduler.tick();
    expect(f.operations()).toEqual(["schedule-list", "schedule-prepare", "schedule-recover"]);
    expect(trace).not.toHaveBeenCalled();
    await f.scheduler.tick();
    expect(recover).toHaveBeenCalledTimes(2);
    expect(recover.mock.calls[1]).toEqual(recover.mock.calls[0]);
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(f.operations()).not.toContain("schedule-dispatch");
    expect(f.operations()).not.toContain("schedule-pause-refusal");
    expect(trace).toHaveBeenCalledTimes(1);
    expect(trace).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: "pre-send",
        reason: REMOTE_ERROR_CONTRACT.workspaceNotAuthorized.code,
        paused: false,
      }),
    );
  });

  it.each([false, true])(
    "checks an unavailable workspace refusal against the current grant (changed: %s)",
    async (changed) => {
      useScheduleClock();
      const f = fixture();
      const authorize = vi.mocked(f.authority.authorize);
      authorize.mockResolvedValueOnce(undefined);
      authorize.mockRejectedValueOnce(new Error(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized.code));
      const invoke = f.invoke.getMockImplementation()!;
      const recover = vi
        .fn()
        .mockResolvedValueOnce({ status: "unavailable" })
        .mockResolvedValueOnce({ status: "not-dispatched" });
      f.invoke.mockImplementation(async (input) =>
        (input as { operation: string }).operation === "schedule-recover"
          ? recover(input)
          : invoke(input),
      );

      await f.scheduler.tick();
      if (changed) f.scheduler.authorizationChanged();
      await f.scheduler.tick();
      expect(recover).toHaveBeenCalledTimes(2);
      expect(recover.mock.calls[1]).toEqual(recover.mock.calls[0]);
      expect(f.operations()).not.toContain("schedule-dispatch");
      expect(f.operations().includes("schedule-pause-refusal")).toBe(!changed);
      if (changed) {
        vi.setSystemTime(Date.now() + 4_999);
        await f.scheduler.tick();
        expect(authorize).toHaveBeenCalledTimes(2);
        vi.setSystemTime(Date.now() + 1);
        await f.scheduler.tick();
        expect(authorize).toHaveBeenCalledTimes(4);
        expect(
          f.operations().filter((operation) => operation === "schedule-dispatch"),
        ).toHaveLength(1);
      }
    },
  );

  it.each(["workspace grant", "replacement authority"] as const)(
    "backs off a late workspace refusal after a %s change",
    async (change) => {
      useScheduleClock();
      const f = fixture();
      const authorize = vi.mocked(f.authority.authorize);
      authorize.mockResolvedValueOnce(undefined);
      authorize.mockRejectedValueOnce(new Error(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized.code));
      const lookupStarted = deferred<void>();
      const lookup = deferred<{ status: "not-dispatched" }>();
      const settled = deferred<void>();
      f.authority.trace = vi.fn(() => settled.resolve());
      const invoke = f.invoke.getMockImplementation()!;
      f.invoke.mockImplementation(async (input) => {
        if ((input as { operation: string }).operation === "schedule-recover") {
          lookupStarted.resolve();
          return lookup.promise;
        }
        return invoke(input);
      });

      const scan = f.scheduler.tick();
      await lookupStarted.promise;
      await vi.advanceTimersByTimeAsync(20_000);
      await scan;
      await f.scheduler.tick();
      const newAuthorize = vi.fn(async () => {});
      if (change === "replacement authority") {
        f.unregister();
        cleanups.push(f.scheduler.register({ ...f.authority, authorize: newAuthorize }));
      } else f.scheduler.authorizationChanged("phone");
      lookup.resolve({ status: "not-dispatched" });
      await settled.promise;
      expect(f.operations()).not.toContain("schedule-pause-refusal");
      expect(f.operations()).not.toContain("schedule-dispatch");
      expect(f.operations().filter((operation) => operation === "schedule-recover")).toHaveLength(
        1,
      );

      vi.setSystemTime(Date.now() + 4_999);
      await f.scheduler.tick();
      expect(authorize).toHaveBeenCalledTimes(2);
      expect(newAuthorize).not.toHaveBeenCalled();
      vi.setSystemTime(Date.now() + 1);
      await f.scheduler.tick();
      expect(f.operations().filter((operation) => operation === "schedule-dispatch")).toHaveLength(
        1,
      );
    },
  );

  it.each(["schedule-prepare", "schedule-dispatch"])(
    "does not pause a Claude item on a workspace refusal from %s",
    async (refusedOperation) => {
      const f = fixture();
      const invoke = f.invoke.getMockImplementation()!;
      f.invoke.mockImplementation(async (input) => {
        const { operation } = input as { operation: string };
        if (operation === refusedOperation)
          throw new Error(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized.code);
        if (operation === "schedule-recover") return { status: "not-dispatched" };
        return invoke(input);
      });

      await f.scheduler.tick();
      expect(f.operations()).toEqual(
        refusedOperation === "schedule-prepare"
          ? ["schedule-list", "schedule-prepare"]
          : ["schedule-list", "schedule-prepare", "schedule-dispatch", "schedule-recover"],
      );
    },
  );

  it("keeps the Claude item fenced while a late recovery's pause is pending", async () => {
    useScheduleClock();
    const f = fixture();
    const authorize = vi.mocked(f.authority.authorize);
    authorize.mockResolvedValueOnce(undefined);
    authorize.mockRejectedValueOnce(new Error(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized.code));
    const lookupStarted = deferred<void>();
    const lookup = deferred<{ status: "not-dispatched" }>();
    const pauseStarted = deferred<void>();
    const pause = deferred<{ accepted: true }>();
    const settled = deferred<void>();
    f.authority.trace = vi.fn(() => settled.resolve());
    const invoke = f.invoke.getMockImplementation()!;
    f.invoke.mockImplementation(async (input) => {
      const { operation } = input as { operation: string };
      if (operation === "schedule-recover") {
        lookupStarted.resolve();
        return lookup.promise;
      }
      if (operation === "schedule-pause-refusal") {
        pauseStarted.resolve();
        return pause.promise;
      }
      return invoke(input);
    });

    const scan = f.scheduler.tick();
    await lookupStarted.promise;
    await vi.advanceTimersByTimeAsync(20_000);
    await scan;
    lookup.resolve({ status: "not-dispatched" });
    await pauseStarted.promise;
    await f.scheduler.tick();
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(f.operations().filter((operation) => operation === "schedule-prepare")).toHaveLength(1);
    expect(f.operations()).not.toContain("schedule-dispatch");

    f.session.paused = true;
    pause.resolve({ accepted: true });
    await settled.promise;
    expect(f.authority.trace).toHaveBeenCalledWith(expect.objectContaining({ paused: true }));
  });

  it("backs off authorization failures and wakes only for a relevant grant change", async () => {
    useScheduleClock();
    const f = fixture();
    const authorize = vi
      .mocked(f.authority.authorize)
      .mockRejectedValue(new Error("attachment denied"));
    await f.scheduler.tick();
    for (let i = 0; i < 4; i++) {
      vi.setSystemTime(Date.now() + 1_000);
      await f.scheduler.tick();
    }
    expect(authorize).toHaveBeenCalledOnce();
    expect(f.operations()).toEqual(Array(5).fill("schedule-list"));
    expect(f.authority.release).toHaveBeenCalledOnce();

    f.scheduler.authorizationChanged("other-device");
    await f.scheduler.tick();
    expect(authorize).toHaveBeenCalledOnce();
    f.scheduler.authorizationChanged();
    await f.scheduler.tick();
    expect(authorize).toHaveBeenCalledOnce();
    authorize.mockResolvedValue(undefined);
    const before = f.operations().length;
    f.scheduler.authorizationChanged("phone");
    await f.scheduler.tick();
    expect(f.operations().slice(before)).toEqual([
      "schedule-list",
      "schedule-prepare",
      "schedule-dispatch",
    ]);
    expect(authorize).toHaveBeenCalledTimes(3);
  });

  it("retains owner-wait prepare backoff through unrelated changes and an incomplete list", async () => {
    useScheduleClock();
    const f = fixture("codex");
    const invoke = f.invoke.getMockImplementation()!;
    let omitted = false;
    const prepare = vi.fn(() => ({ accepted: false }));
    f.invoke.mockImplementation(async (input) => {
      const { operation } = input as { operation: string };
      if (operation === "schedule-prepare") return prepare();
      if (operation === "schedule-list" && omitted) return { sessions: [], skipped: true };
      return invoke(input);
    });
    await f.scheduler.tick();
    omitted = true;
    await f.scheduler.tick();
    omitted = false;
    f.session.revision++;
    f.scheduler.authorizationChanged();
    vi.setSystemTime(Date.now() + 4_999);
    await f.scheduler.tick();
    expect(prepare).toHaveBeenCalledOnce();
    vi.setSystemTime(Date.now() + 1);
    await f.scheduler.tick();
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(f.operations()).not.toContain("schedule-dispatch");
    expect(f.operations()).not.toContain("schedule-pause");
  });

  it("leaves admission to waiting users even when scheduled work is due", async () => {
    const f = fixture("devin");
    const waiters = vi.fn(() => true);
    f.authority.hasWaitingUsers = waiters;
    await f.scheduler.tick();
    expect(f.authority.reserve).not.toHaveBeenCalled();
    expect(f.operations()).toEqual(["schedule-list"]);
    waiters.mockReturnValue(false);
    await f.scheduler.tick();
    expect(f.operations().slice(1)).toEqual([
      "schedule-list",
      "schedule-prepare",
      "schedule-dispatch",
    ]);
  });

  it.each(["edited work", "confirmed settings or manual resume"])(
    "clears a refusal after %s without treating a revision as an edit",
    async (change) => {
      useScheduleClock();
      const f = fixture("antigravity");
      const invoke = f.invoke.getMockImplementation()!;
      f.invoke.mockImplementation(async (input) =>
        (input as { operation: string }).operation === "schedule-dispatch"
          ? { accepted: false, controlOutcome: "not-dispatched", reason: "session-busy" }
          : invoke(input),
      );
      await f.scheduler.tick();
      f.session.revision++;
      f.session.next!.requestId = "rotated";
      await f.scheduler.tick();
      expect(f.operations().filter((op) => op === "schedule-prepare")).toHaveLength(1);
      if (change === "edited work") f.session.next!.originRequestId = "edited";
      else f.scheduler.sessionWorkChanged(f.session.sessionId);
      await f.scheduler.tick();
      expect(f.operations().filter((op) => op === "schedule-prepare")).toHaveLength(2);
    },
  );

  it("coalesces a grant change during an in-flight authorization into one fresh attempt", async () => {
    useScheduleClock();
    const f = fixture();
    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    let rejectFirstGrant!: (error: Error) => void;
    const firstGrant = new Promise<void>((_, reject) => {
      rejectFirstGrant = reject;
    });
    const authorize = vi.mocked(f.authority.authorize).mockImplementationOnce(() => {
      signalStarted();
      return firstGrant;
    });
    const tick = f.scheduler.tick();
    await started;
    f.scheduler.authorizationChanged("phone");
    f.scheduler.authorizationChanged("phone");
    rejectFirstGrant(new Error("previous grant denied"));
    await tick;
    await f.scheduler.tick();
    expect(f.operations()).toEqual([
      "schedule-list",
      "schedule-list",
      "schedule-prepare",
      "schedule-dispatch",
    ]);
    expect(authorize).toHaveBeenCalledTimes(3);
  });

  it("fences its unused Claude permit when the second authorization fails", async () => {
    useScheduleClock();
    const f = fixture();
    const invoke = f.invoke.getMockImplementation()!;
    f.invoke.mockImplementation((input) =>
      (input as { operation: string }).operation === "schedule-recover"
        ? Promise.resolve({ status: "not-dispatched" })
        : invoke(input),
    );
    vi.mocked(f.authority.authorize)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("attachment denied"));
    await f.scheduler.tick();
    expect(f.operations()).toEqual(["schedule-list", "schedule-prepare", "schedule-recover"]);
    expect(f.invoke).toHaveBeenLastCalledWith(
      expect.objectContaining({ permitId: "permit", requestId: "request" }),
    );
    await f.scheduler.tick();
    expect(f.operations()).toHaveLength(4);
    f.scheduler.authorizationChanged("phone");
    await f.scheduler.tick();
    expect(f.operations().slice(4)).toEqual([
      "schedule-list",
      "schedule-prepare",
      "schedule-dispatch",
    ]);
  });

  it("caps the exponential retry delay even as revision and request ID change", async () => {
    useScheduleClock();
    const f = fixture(undefined, "agentkib-local-owner");
    const initialTime = Date.now();
    const attempts: number[] = [];
    const invoke = f.invoke.getMockImplementation()!;
    f.invoke.mockImplementation(async (input) => {
      if ((input as { operation: string }).operation !== "schedule-prepare") return invoke(input);
      attempts.push(Date.now() - initialTime);
      f.session.revision += 2;
      f.session.next!.requestId = `request-${attempts.length}`;
      throw new Error("temporary prepare failure");
    });
    await f.scheduler.tick();
    const due = [0, 5_000, 15_000, 35_000, 75_000, 155_000, 275_000, 395_000];
    for (const [index, time] of due.entries()) {
      if (index === 0) continue;
      vi.setSystemTime(initialTime + time - 1);
      await f.scheduler.tick();
      expect(attempts).toHaveLength(index);
      vi.setSystemTime(initialTime + time);
      await f.scheduler.tick();
      expect(attempts).toEqual(due.slice(0, index + 1));
    }
    expect(f.operations()).not.toContain("schedule-pause");
    expect(f.operations()).not.toContain("schedule-dispatch");
  });

  it("wakes on handback without dispatching a released session", async () => {
    useScheduleClock();
    const f = fixture();
    let released = false;
    const invoke = f.invoke.getMockImplementation()!;
    f.invoke.mockImplementation((input) =>
      released && (input as { operation: string }).operation === "schedule-list"
        ? Promise.resolve({ sessions: [] })
        : invoke(input),
    );
    vi.mocked(f.authority.authorize).mockRejectedValueOnce(
      new Error("temporary authorization failure"),
    );
    await f.scheduler.tick();
    released = true;
    f.scheduler.sessionReleased("session");
    await f.scheduler.tick();
    expect(f.operations()).toEqual(["schedule-list", "schedule-list"]);
    released = false;
    await f.scheduler.tick();
    expect(f.operations().slice(2)).toEqual([
      "schedule-list",
      "schedule-prepare",
      "schedule-dispatch",
    ]);
  });
  it("does not pause or invalidate the local queue when a prepare loses its reply", async () => {
    const f = fixture(undefined, "agentkib-local-owner");
    const invoke = f.invoke.getMockImplementation()!;
    f.invoke.mockImplementation(async (input) => {
      if ((input as { operation: string }).operation === "schedule-prepare")
        throw new Error("runtime request timed out");
      return invoke(input);
    });

    await f.scheduler.tick();

    expect(f.operations()).toEqual(["schedule-list", "schedule-prepare"]);
    expect(f.authority.release).toHaveBeenCalledExactlyOnceWith("session");
  });

  it.each(["schedule-permit-unavailable", "stale-Claude-revision"])(
    "looks up %s before backing off an undispatched item",
    async (reason) => {
      useScheduleClock();
      const f = fixture(undefined, "agentkib-local-owner");
      const invoke = f.invoke.getMockImplementation()!;
      let first = true;
      f.invoke.mockImplementation(async (input) => {
        const { operation } = input as { operation: string };
        if (operation === "schedule-dispatch" && first) {
          first = false;
          throw new Error(reason);
        }
        if (operation === "schedule-recover") return { status: "not-dispatched" };
        return invoke(input);
      });

      await f.scheduler.tick();
      expect(f.operations()).toEqual([
        "schedule-list",
        "schedule-prepare",
        "schedule-dispatch",
        "schedule-recover",
      ]);
      expect(f.invoke).toHaveBeenLastCalledWith({
        operation: "schedule-recover",
        sessionId: "session",
        itemId: "work",
        requestId: "request",
        deviceId: "agentkib-local-owner",
        runtimeBootId: "runtime",
        permitId: "permit",
      });

      vi.setSystemTime(Date.now() + 4_999);
      await f.scheduler.tick();
      expect(f.operations().slice(4)).toEqual(["schedule-list"]);
      vi.setSystemTime(Date.now() + 1);
      await f.scheduler.tick();
      expect(f.operations().slice(5)).toEqual([
        "schedule-list",
        "schedule-prepare",
        "schedule-dispatch",
      ]);
      expect(f.authority.authorize).toHaveBeenCalledTimes(4);
    },
  );

  it.each(["not-dispatched", "dispatched", "unknown"] as const)(
    "checks the same request after the 20-second host timeout (%s)",
    async (status) => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      try {
        const f = fixture();
        const invoke = f.invoke.getMockImplementation()!;
        let start!: () => void;
        let finish!: (reply: unknown) => void;
        const started = new Promise<void>((resolve) => {
          start = resolve;
        });
        const delayed = new Promise<unknown>((resolve) => {
          finish = resolve;
        });
        f.invoke.mockImplementation(async (input) => {
          const { operation } = input as { operation: string };
          if (operation === "schedule-dispatch" && f.session.next?.requestId === "request") {
            start();
            return delayed;
          }
          if (operation === "schedule-recover") {
            if (status === "dispatched") f.session.next = null;
            if (status === "unknown") f.session.paused = true;
            return { status };
          }
          return invoke(input);
        });

        const tick = f.scheduler.tick();
        await started;
        await vi.advanceTimersByTimeAsync(19_999);
        expect(f.operations().at(-1)).toBe("schedule-dispatch");
        await vi.advanceTimersByTimeAsync(1);
        await tick;
        expect(f.invoke).toHaveBeenLastCalledWith(
          expect.objectContaining({ operation: "schedule-recover", requestId: "request" }),
        );

        // A delayed original reply has no effect on the verified outcome.
        finish({ accepted: status === "dispatched" });
        if (status === "not-dispatched") {
          f.session.next!.requestId = "verified-next-attempt";
          vi.setSystemTime(Date.now() + 5_000);
        }
        await f.scheduler.tick();
        expect(f.operations()).not.toContain("schedule-pause");
        expect(
          f.operations().filter((operation) => operation === "schedule-dispatch"),
        ).toHaveLength(status === "not-dispatched" ? 2 : 1);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("retries a lost recovery lookup, not the potentially dispatched input", async () => {
    useScheduleClock();
    const f = fixture();
    const invoke = f.invoke.getMockImplementation()!;
    let lookupCount = 0;
    f.invoke.mockImplementation(async (input) => {
      const { operation } = input as { operation: string };
      if (operation === "schedule-dispatch" && lookupCount === 0) throw new Error("response lost");
      if (operation === "schedule-recover") {
        if (++lookupCount === 1) throw new Error("runtime unavailable");
        return { status: "not-dispatched" };
      }
      return invoke(input);
    });

    await f.scheduler.tick();
    await f.scheduler.tick();
    expect(f.operations()).toEqual([
      "schedule-list",
      "schedule-prepare",
      "schedule-dispatch",
      "schedule-recover",
      "schedule-recover",
      "schedule-list",
    ]);
    vi.setSystemTime(Date.now() + 5_000);
    await f.scheduler.tick();
    expect(f.operations().slice(6)).toEqual([
      "schedule-list",
      "schedule-prepare",
      "schedule-dispatch",
    ]);
  });

  it("retains one underlying lookup when the host deadline stops waiting for it", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const f = fixture();
      const invoke = f.invoke.getMockImplementation()!;
      let startLookup!: () => void;
      let finishLookup!: (status: unknown) => void;
      const lookupStarted = new Promise<void>((resolve) => {
        startLookup = resolve;
      });
      const response = new Promise<unknown>((resolve) => {
        finishLookup = resolve;
      });
      f.invoke.mockImplementation(async (input) => {
        const { operation } = input as { operation: string };
        if (operation === "schedule-dispatch" && !f.operations().includes("schedule-recover"))
          throw new Error("response lost");
        if (operation === "schedule-recover") {
          startLookup();
          return response;
        }
        return invoke(input);
      });

      const tick = f.scheduler.tick();
      await lookupStarted;
      await vi.advanceTimersByTimeAsync(20_000);
      await tick;
      await f.scheduler.tick();
      expect(f.operations()).toEqual([
        "schedule-list",
        "schedule-prepare",
        "schedule-dispatch",
        "schedule-recover",
        "schedule-list",
      ]);

      const actualLookup = f.invoke.mock.results[3]!.value;
      finishLookup({ status: "not-dispatched" });
      await actualLookup;
      vi.setSystemTime(Date.now() + 5_000);
      await f.scheduler.tick();
      expect(f.operations().slice(5)).toEqual([
        "schedule-list",
        "schedule-prepare",
        "schedule-dispatch",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("schedules an unrelated session while the original receipt lookup is pending", async () => {
    const f = fixture();
    const another = structuredClone(f.session);
    another.sessionId = "another";
    const invoke = f.invoke.getMockImplementation()!;
    let startAnother!: () => void;
    let finishLookup!: (status: unknown) => void;
    const anotherStarted = new Promise<void>((resolve) => {
      startAnother = resolve;
    });
    const pendingLookup = new Promise<unknown>((resolve) => {
      finishLookup = resolve;
    });
    f.invoke.mockImplementation(async (input) => {
      const { operation, sessionId } = input as { operation: string; sessionId?: string };
      if (operation === "schedule-list") return { sessions: [f.session, another] };
      if (operation === "schedule-recover") return pendingLookup;
      if (operation === "schedule-dispatch") {
        if (sessionId === "session") throw new Error("response lost");
        startAnother();
      }
      return invoke(input);
    });

    const tick = f.scheduler.tick();
    await anotherStarted;
    expect(f.operations()).toEqual([
      "schedule-list",
      "schedule-prepare",
      "schedule-dispatch",
      "schedule-recover",
      "schedule-prepare",
      "schedule-dispatch",
    ]);
    finishLookup({ status: "unknown" });
    await tick;
  });

  it.each(["prepare", "dispatch"] as const)(
    "sends the person's next serial item after Worker removal during %s",
    async (stage) => {
      useScheduleClock();
      const f = fixture("devin");
      const invoke = f.invoke.getMockImplementation()!;
      const personal = { ...f.session.next!, itemId: "personal", requestId: "personal-request" };
      f.invoke.mockImplementation(async (input) => {
        const { operation, itemId } = input as { operation: string; itemId?: string };
        if (operation !== `schedule-${stage}` || itemId !== "work") return invoke(input);
        f.session.next = personal;
        if (stage === "prepare")
          throw new RuntimeRequestError({
            code: REMOTE_ERROR_CONTRACT.rpcApplicationFailure.ipc.rpcCode,
            message: "AgentKib command failed",
            data: { detail: "stale-schedule-item" },
          });
        return { accepted: false, controlOutcome: "not-dispatched", reason: "worker-removed" };
      });

      await f.scheduler.tick();
      await f.scheduler.tick();

      expect(f.operations()).toEqual([
        "schedule-list",
        "schedule-prepare",
        ...(stage === "dispatch" ? ["schedule-dispatch"] : []),
        "schedule-list",
        "schedule-prepare",
        "schedule-dispatch",
      ]);
      const sent = f.invoke.mock.calls
        .map(([input]) => input as { operation: string; requestId?: string; deviceId?: string })
        .filter(({ operation }) => operation === "schedule-dispatch")
        .map(({ requestId, deviceId }) => ({ requestId, deviceId }));
      expect(sent).toEqual([
        ...(stage === "dispatch" ? [{ requestId: "request", deviceId: "phone" }] : []),
        { requestId: "personal-request", deviceId: "phone" },
      ]);
    },
  );

  it.each([
    ["codex", true],
    ["devin", false],
    ["antigravity", false],
    ["deepseek-harness", false],
  ] as const)(
    "does not ask the host to pause the %s queue for one held delegation",
    async (agent, hostQueue) => {
      useScheduleClock();
      const f = fixture(agent);
      if (hostQueue) f.session.hostQueue = true;
      const invoke = f.invoke.getMockImplementation()!;
      f.invoke.mockImplementation(async (input) => {
        const { operation, itemId } = input as { operation: string; itemId?: string };
        if (operation !== "schedule-dispatch" || itemId !== "work") return invoke(input);
        f.session.next = { ...f.session.next!, itemId: "personal", requestId: "personal-request" };
        return {
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: "delegation-paused",
          schedulePaused: false,
        };
      });
      await f.scheduler.tick();
      await f.scheduler.tick();
      expect(f.operations()).toEqual([
        "schedule-list",
        "schedule-prepare",
        "schedule-dispatch",
        "schedule-list",
        "schedule-prepare",
        "schedule-dispatch",
      ]);
      expect(f.invoke).toHaveBeenLastCalledWith(
        expect.objectContaining({ operation: "schedule-dispatch", requestId: "personal-request" }),
      );
    },
  );

  it("backs off a definitely unsent serial queue item while retaining the same head", async () => {
    useScheduleClock();
    const f = fixture("deepseek-harness");
    const invoke = f.invoke.getMockImplementation()!;
    let refusals = 0;
    f.invoke.mockImplementation(async (input) => {
      if ((input as { operation: string }).operation === "schedule-dispatch" && refusals < 2) {
        f.session.next!.requestId = `attempt-${++refusals}`;
        return {
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: "worker-busy",
        };
      }
      return invoke(input);
    });
    const sends = () =>
      f.invoke.mock.calls
        .map(([input]) => input as Record<string, unknown>)
        .filter(({ operation }) => operation === "schedule-dispatch");
    await f.scheduler.tick();
    for (const [index, delay] of [5_000, 10_000].entries()) {
      vi.setSystemTime(Date.now() + delay - 1);
      await f.scheduler.tick();
      expect(sends()).toHaveLength(index + 1);
      vi.setSystemTime(Date.now() + 1);
      await f.scheduler.tick();
      expect(sends()).toHaveLength(index + 2);
    }
    expect(sends()).toMatchObject([
      { itemId: "work", requestId: "request" },
      { itemId: "work", requestId: "attempt-1" },
      { itemId: "work", requestId: "attempt-2" },
    ]);
  });

  it("records the phase and evidence of each attempt without copying queue identities", async () => {
    useScheduleClock();
    const f = fixture("devin");
    const trace = vi.fn();
    Object.assign(f.authority, { trace });
    const lock = {
      stage: "pre-send",
      facts: {
        currentWriter: false,
        localExiting: true,
        processAlive: true,
        devinProcess: true,
        processStartedBeforeLock: true,
      },
    };
    const invoke = f.invoke.getMockImplementation()!;
    let prepareFailed = false;
    f.invoke.mockImplementation(async (input) => {
      const { operation } = input as Record<string, unknown>;
      if (operation === "schedule-prepare" && !prepareFailed) {
        prepareFailed = true;
        return { accepted: false, reason: "session-busy" };
      }
      if (operation === "schedule-dispatch")
        return {
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: "session-unavailable",
          scheduleLock: lock,
        };
      return invoke(input);
    });

    await f.scheduler.tick();
    vi.setSystemTime(Date.now() + 5_000);
    await f.scheduler.tick();

    expect(trace.mock.calls).toEqual([
      [
        {
          kind: "schedule-result",
          agent: "devin",
          itemKind: "queue",
          itemFingerprint: expect.stringMatching(/^[0-9a-f]{16}$/),
          attempt: 1,
          stage: "eligibility",
          result: "transient",
          reason: "session-busy",
          paused: false,
          durationMs: expect.any(Number),
        },
      ],
      [
        {
          kind: "schedule-result",
          agent: "devin",
          itemKind: "queue",
          itemFingerprint: trace.mock.calls[0]?.[0].itemFingerprint,
          attempt: 2,
          stage: "pre-send",
          result: "transient",
          reason: "session-unavailable",
          paused: false,
          lock: lock.facts,
          durationMs: expect.any(Number),
        },
      ],
    ]);
  });

  it("retains the existing unknown dispatch pause for the other schedulers", async () => {
    const f = fixture("codex");
    const invoke = f.invoke.getMockImplementation()!;
    f.invoke.mockImplementation(async (input) => {
      if ((input as { operation: string }).operation === "schedule-dispatch")
        throw new Error("response lost");
      return invoke(input);
    });

    await f.scheduler.tick();
    expect(f.operations()).toEqual([
      "schedule-list",
      "schedule-prepare",
      "schedule-dispatch",
      "schedule-pause",
    ]);
    expect(f.invoke).toHaveBeenLastCalledWith(
      expect.objectContaining({ operation: "schedule-pause", reason: "scheduled-outcome-unknown" }),
    );
  });
  it("respects restart pause and human command admission", async () => {
    const f = fixture();
    f.session.paused = true;
    await f.scheduler.tick();
    expect(f.operations()).toEqual(["schedule-list"]);
    f.session.paused = false;
    vi.mocked(f.authority.reserve).mockReturnValue(false);
    await f.scheduler.tick();
    expect(f.operations()).toEqual(["schedule-list", "schedule-list"]);
  });

  it("dispatches a newly queued item on a fallback scan after an empty list", async () => {
    useScheduleClock();
    const f = fixture();
    f.invoke.mockResolvedValueOnce({ sessions: [] });
    await f.scheduler.tick();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(f.operations()).toEqual(["schedule-list"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.operations()).toEqual([
      "schedule-list",
      "schedule-list",
      "schedule-prepare",
      "schedule-dispatch",
    ]);
  });

  it("settles receipts when the native turn no longer presents runnable work", async () => {
    const f = fixture();
    await f.scheduler.tick();
    vi.mocked(f.authority.settled).mockClear();
    f.session.next = null;
    await f.scheduler.tick();
    expect(f.authority.settled).toHaveBeenCalledWith("session");
  });

  it("still checks previously observed attachment receipts when an empty Claude queue is omitted", async () => {
    const f = fixture();
    await f.scheduler.tick();
    const settled = vi.mocked(f.authority.settled);
    settled.mockClear();
    f.invoke.mockClear().mockResolvedValueOnce({ sessions: [] });
    await f.scheduler.tick();
    expect(f.operations()).toEqual(["schedule-list"]);
    expect(settled).toHaveBeenCalledExactlyOnceWith("session");

    settled.mockClear();
    vi.spyOn(f.authority, "owns").mockReturnValue(false);
    f.invoke.mockResolvedValueOnce({ sessions: [] });
    await f.scheduler.tick();
    expect(settled).not.toHaveBeenCalled();

    vi.mocked(f.authority.owns).mockReturnValue(true);
    settled.mockResolvedValueOnce(true);
    f.invoke.mockResolvedValueOnce({ sessions: [] });
    await f.scheduler.tick();
    expect(settled).toHaveBeenCalledExactlyOnceWith("session");

    settled.mockClear();
    f.invoke.mockResolvedValueOnce({ sessions: [] });
    await f.scheduler.tick();
    expect(settled).not.toHaveBeenCalled();
  });

  it("leaves another desktop's browser work to the authorized desktop", async () => {
    const f = fixture();
    f.scheduler.setSharedRuntimePrimary(false);
    f.session.next!.deviceId = "other-phone";
    await f.scheduler.tick();
    expect(f.operations()).toEqual(["schedule-list"]);

    f.session.next!.deviceId = "phone";
    await f.scheduler.tick();
    expect(f.operations().slice(1)).toEqual([
      "schedule-list",
      "schedule-prepare",
      "schedule-dispatch",
    ]);
  });

  it("waits for a transport that has temporarily lost its scheduling authority", async () => {
    const f = fixture();
    f.authority.owns = () => false;
    await f.scheduler.tick();
    expect(f.operations()).toEqual(["schedule-list"]);
    f.authority.owns = (id) => id === "phone";
    await f.scheduler.tick();
    expect(f.operations()).toEqual([
      "schedule-list",
      "schedule-list",
      "schedule-prepare",
      "schedule-dispatch",
    ]);
  });

  it("pauses work first observed after its pairing was revoked", async () => {
    const f = fixture();
    f.authority.owns = () => false;
    await f.scheduler.invalidate("phone", "device-revoked");
    await f.scheduler.tick();
    expect(f.operations()).toEqual(["schedule-invalidate", "schedule-list", "schedule-pause"]);
    expect(f.invoke).toHaveBeenLastCalledWith(
      expect.objectContaining({ operation: "schedule-pause", reason: "authorization-revoked" }),
    );
  });

  it("leaves a prepared permit to expire when a replacement desktop takes over", async () => {
    const f = fixture();
    f.scheduler.setSharedRuntimePrimary(true);
    let resolvePrepare!: (value: unknown) => void;
    f.invoke.mockImplementation(async (input) => {
      const { operation } = input as Record<string, unknown>;
      if (operation === "schedule-list") return { sessions: [f.session] };
      if (operation === "schedule-prepare")
        return new Promise((resolve) => {
          resolvePrepare = resolve;
        });
      return { accepted: true };
    });
    const tick = f.scheduler.tick();
    await expect.poll(() => f.operations().at(-1)).toBe("schedule-prepare");
    f.authority.owns = () => false;
    f.scheduler.setSharedRuntimePrimary(false);
    resolvePrepare({
      accepted: true,
      permitId: "permit",
      expectedRevision: 8,
      runtimeBootId: "runtime",
    });
    await tick;
    expect(f.operations()).toEqual(["schedule-list", "schedule-prepare"]);
    expect(f.authority.release).toHaveBeenCalledWith("session");
  });

  it("lets only the primary desktop queue a due usage-limit continuation", async () => {
    const f = fixture();
    Object.assign(f.session, { paused: true, continueAt: Date.now(), next: null });
    f.scheduler.setSharedRuntimePrimary(false);
    await f.scheduler.tick();
    expect(f.operations()).toEqual(["schedule-list"]);
    f.scheduler.setSharedRuntimePrimary(true);
    await f.scheduler.tick();
    expect(f.operations().slice(1)).toEqual(["schedule-list", "schedule-continue"]);
  });

  it("moves local scheduling to the elected Web service without pausing the shared queue", async () => {
    const root = await mkdtemp(join(tmpdir(), "ak-shared-scheduler-"));
    const f = fixture();
    f.unregister();
    f.session.next!.deviceId = "agentkib-local-owner";
    f.session.next!.requiresAttachments = false;
    const traceRequest = vi.fn();
    const make = (profile: string, primary: boolean) => {
      const control = createWebControlState();
      const service = new WebAccessService({
        dataDir: join(root, profile),
        staticDir: root,
        runtimeRequest: async () => ({}),
        workspaceRequest: async () => [{ id: "workspace", name: "Workspace", path: root }],
        claudeManagedRequest: f.invoke,
        receiptRequest: async ({ requestId }) => ({ found: false, requestId }),
        traceRequest,
        enableClaudeScheduler: true,
        verifiedClaudeManaged: true,
        sharedControl: control,
      });
      service.setSharedRuntimePrimary(primary);
      return { service, scheduler: control.claudeScheduler! };
    };
    const first = make("formal", true);
    const second = make("dev", false);
    try {
      await first.service.initialize();
      await second.service.initialize();
      await second.scheduler.tick();
      expect(f.operations()).toEqual(["schedule-list"]);
      const invoke = f.invoke.getMockImplementation()!;
      let releasePrepare!: () => void;
      const paused = new Promise<void>((resolve) => {
        releasePrepare = resolve;
      });
      f.invoke.mockImplementation(async (input) => {
        if ((input as { operation: string }).operation === "schedule-prepare") await paused;
        return invoke(input);
      });
      const tick = first.scheduler.tick();
      try {
        await expect.poll(() => f.operations().at(-1)).toBe("schedule-prepare");
        const refused = await first.service.localClaude({
          operation: "send",
          sessionId: "another-session",
          requestId: "blocked-send",
          text: "private-prompt",
        });
        expect(refused).toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
          error: "operation_busy",
        });
        expect(refused).not.toHaveProperty("lockHolder");
        expect(traceRequest).toHaveBeenCalledWith(
          expect.objectContaining({
            operation: "send",
            reason: "operation_busy",
            lockHolder: { operation: "schedule-dispatch", startedAt: expect.any(Number) },
          }),
        );
      } finally {
        releasePrepare();
        await tick;
      }
      expect(f.operations().slice(1)).toEqual([
        "schedule-list",
        "schedule-prepare",
        "schedule-dispatch",
      ]);

      first.service.setSharedRuntimePrimary(false);
      second.service.setSharedRuntimePrimary(true);
      await first.service.dispose();
      await second.scheduler.tick();
      expect(f.operations().slice(4)).toEqual([
        "schedule-list",
        "schedule-prepare",
        "schedule-dispatch",
      ]);
    } finally {
      await Promise.all([first.service.dispose(), second.service.dispose()]);
      await rm(root, { recursive: true, force: true });
    }
  });
});

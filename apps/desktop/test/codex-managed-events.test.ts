import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  CodexAppServerError,
  CodexAppServerTimeout,
} from "../../../packages/backend/src/agents/codex/codex-app-server";
import { CodexSessionProvider } from "../../../packages/backend/src/agents/codex/session-provider";
import {
  openManagedLedger,
  readManagedRecord,
  readUnknownManagedCommands,
  saveManagedRecord,
} from "../../../packages/backend/src/managed-ledger";
import {
  accountBlocking,
  withAccountLaunch,
} from "../../../packages/backend/src/sessions/account-blocking";
import { ManagedCodexEventBridge } from "../../../packages/backend/src/agents/codex/managed-codex-event-bridge";
import { WebReadRequests } from "../../../packages/backend/src/web-read";
import { cleanups, fixture, nativeId } from "./fixtures/codex-auto-continue";

function codexOrderingActivity(root: string) {
  const database = openManagedLedger(root);
  try {
    if (
      !database
        ?.prepare("SELECT 1 FROM sqlite_master WHERE name='managed_session_activity_v1'")
        .get()
    )
      return;
    return database.prepare("SELECT activity_ms, kind FROM managed_session_activity_v1").get();
  } finally {
    database?.close();
  }
}

it.each(["reply", "notification"] as const)(
  "records Codex ordering activity from a native open confirmed by %s, steer, and terminal exactly once",
  async (opening) => {
    const f = fixture();
    f.leave();
    vi.useFakeTimers({ toFake: ["Date"] });
    const base = Date.UTC(2026, 11, 15, 4);
    const at = (second: number) => base + second * 1000;
    const activity = () => codexOrderingActivity(f.root);

    if (opening === "notification")
      f.intercept((method, _params, server) => {
        if (method === "turn/start")
          server.emit("notification", {
            method: "turn/started",
            params: { threadId: nativeId, turn: { id: "new-turn", status: "inProgress" } },
          });
      });
    vi.setSystemTime(at(1));
    expect(await f.send()).toMatchObject({ accepted: true });
    const server = f.servers.at(-1)!;
    const live = await f.live();
    expect(live).toMatchObject({ turnId: "new-turn", status: "running" });
    expect.soft(activity()).toEqual({ activity_ms: at(1), kind: 2 });
    const requestId = randomUUID();
    const completeItem = (item: object, threadId = nativeId) =>
      server.emit("notification", {
        method: "item/completed",
        params: { threadId, turnId: "new-turn", item },
      });

    vi.setSystemTime(at(2));
    completeItem({ id: "first-user-item", type: "userMessage", content: [] });
    await f.live();
    expect.soft(activity()).toEqual({ activity_ms: at(1), kind: 2 });
    expect(await f.sendWithState(await f.live(), { operation: "queue-add" })).toMatchObject({
      accepted: true,
    });
    expect.soft(activity()).toEqual({ activity_ms: at(1), kind: 2 });

    vi.setSystemTime(at(3));
    expect(
      await f.sendWithState(await f.live(), { operation: "steer", requestId, turnId: "new-turn" }),
    ).toMatchObject({ accepted: true });
    expect.soft(activity()).toEqual({ activity_ms: at(1), kind: 2 });

    vi.setSystemTime(at(4));
    const steer = { id: "steer-item", clientId: requestId, type: "userMessage", content: [] };
    completeItem(steer, randomUUID());
    await f.live();
    expect.soft(activity()).toEqual({ activity_ms: at(1), kind: 2 });
    if (opening === "notification") {
      server.emit("notification", {
        method: "item/started",
        params: { threadId: nativeId, turnId: "new-turn", item: steer },
      });
      await f.live();
      expect.soft(activity()).toEqual({ activity_ms: at(1), kind: 2 });
      const { clientId: _clientId, ...nativeItem } = steer;
      completeItem(nativeItem);
    } else completeItem(steer);
    await f.live();
    expect.soft(activity()).toEqual({ activity_ms: at(4), kind: 3 });

    vi.setSystemTime(at(5));
    completeItem(steer);
    completeItem({
      id: "native-preview",
      type: "agentMessage",
      phase: "commentary",
      text: "Working",
    });
    await f.live();
    expect.soft(activity()).toEqual({ activity_ms: at(4), kind: 3 });

    vi.setSystemTime(at(7));
    server.complete({ completedAt: at(6) / 1000 });
    expect(await f.live()).toMatchObject({ status: "idle" });
    expect.soft(activity()).toEqual({ activity_ms: at(6), kind: 7 });
    vi.setSystemTime(at(8));
    server.complete({ completedAt: at(6) / 1000 });
    await f.live();
    expect(activity()).toEqual({ activity_ms: at(6), kind: 7 });

    vi.setSystemTime(at(9));
    expect(await f.sendWithState(await f.live(), { operation: "compact" })).toMatchObject({
      accepted: true,
    });
    expect(await f.live()).toMatchObject({ turnId: "compact-turn" });
    expect.soft(activity()).toEqual({ activity_ms: at(6), kind: 7 });
    vi.setSystemTime(at(10));
    server.complete({ id: "compact-turn", completedAt: at(10) / 1000 });
    expect(await f.live()).toMatchObject({ status: "idle" });
    expect(activity()).toEqual({ activity_ms: at(6), kind: 7 });
  },
);

it.each(["notification", "RPC reply", "notification during a new turn"] as const)(
  "does not count a settled Codex turn when it reappears through a %s after warm recovery",
  async (source) => {
    const f = fixture(true);
    f.leave();
    vi.useFakeTimers({ toFake: ["Date"] });
    const base = Date.UTC(2026, 11, 15, 4);
    const at = (seconds: number) => base + seconds * 1000;
    let web = f.web;
    const live = async () =>
      (await web.request({
        operation: "live",
        sessionId: f.summary.id,
        experimentalEnabled: true,
      })) as Awaited<ReturnType<typeof f.live>>;
    const start = async (turnId: string) => {
      f.intercept((method) =>
        method === "turn/start" ? { turn: { id: turnId, status: "inProgress" } } : undefined,
      );
      const state = await live();
      return web.managedControl({
        operation: "send",
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: state.runtimeBootId,
        expectedRevision: state.revision,
        experimentalEnabled: true,
        text: "Continue",
      });
    };
    const emit = (method: string, params: Record<string, unknown>) =>
      f.servers.at(-1)!.emit("notification", { method, params: { threadId: nativeId, ...params } });

    vi.setSystemTime(at(1));
    expect(await start("old")).toMatchObject({ accepted: true });
    emit("item/completed", {
      turnId: "old",
      item: { id: "old-reply", type: "agentMessage", text: "already settled" },
    });
    await live();
    vi.setSystemTime(at(2));
    f.servers.at(-1)!.complete({ id: "old" });
    expect(await live()).toMatchObject({ status: "idle" });

    vi.setSystemTime(at(3));
    expect(await start("latest-before-recovery")).toMatchObject({ accepted: true });
    vi.setSystemTime(at(4));
    f.servers.at(-1)!.complete({ id: "latest-before-recovery" });
    expect(await live()).toMatchObject({ status: "idle" });
    await f.web.closeAsync();
    f.setReadTurns([{ id: "latest-before-recovery", status: "completed", items: [] }]);
    web = new WebReadRequests(
      f.store,
      f.readers,
      f.root,
      () => 0n,
      { HOME: f.root, CODEX_HOME: f.home, PATH: f.bin },
      undefined,
      () => false,
      undefined,
      vi.fn(),
    );
    cleanups.push(() => web.closeAsync());

    vi.setSystemTime(at(5));
    const beforeUnverified = f.methods.length;
    expect(await start("fresh")).toMatchObject({
      accepted: false,
      reason: "model-unverified",
      controlOutcome: "not-dispatched",
    });
    expect(f.methods.slice(beforeUnverified)).not.toContain("thread/resume");
    expect(f.methods.slice(beforeUnverified)).not.toContain("turn/start");
    const state = await live();
    expect(
      await web.managedControl({
        operation: "settings",
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: state.runtimeBootId,
        expectedRevision: state.revision,
        experimentalEnabled: true,
        model: "model-a",
      }),
    ).toMatchObject({ accepted: true });
    expect(await start("fresh")).toMatchObject({ accepted: true });
    expect(codexOrderingActivity(f.root)).toEqual({ activity_ms: at(5), kind: 2 });
    if (source === "notification during a new turn") {
      f.intercept((method) => (method === "turn/steer" ? { turnId: "fresh" } : undefined));
      const steerRequestId = randomUUID();
      const state = await live();
      expect(
        await web.managedControl({
          operation: "steer",
          sessionId: f.summary.id,
          requestId: steerRequestId,
          deviceId: "fixture",
          runtimeBootId: state.runtimeBootId,
          expectedRevision: state.revision,
          experimentalEnabled: true,
          turnId: "fresh",
          text: "Continue",
        }),
      ).toMatchObject({ accepted: true });
      const input = { id: "interleaved-steer", type: "userMessage", content: [] };
      emit("item/started", { turnId: "fresh", item: { ...input, clientId: steerRequestId } });
      await live();
      vi.setSystemTime(at(6));
      emit("turn/started", { turn: { id: "old", status: "inProgress" } });
      emit("item/completed", { turnId: "old", item: { id: "old-reply", type: "agentMessage" } });
      f.servers.at(-1)!.complete({ id: "old" });
      await live();
      expect(codexOrderingActivity(f.root)).toEqual({ activity_ms: at(5), kind: 2 });
      vi.setSystemTime(at(7));
      emit("turn/started", { turn: { id: "fresh", status: "inProgress" } });
      await live();
      expect.soft(codexOrderingActivity(f.root)).toEqual({ activity_ms: at(5), kind: 2 });
      emit("item/completed", { turnId: "fresh", item: input });
      await live();
      expect(codexOrderingActivity(f.root)).toEqual({ activity_ms: at(7), kind: 3 });
      return;
    }
    vi.setSystemTime(at(6));
    f.servers.at(-1)!.complete({ id: "fresh" });
    expect(await live()).toMatchObject({ status: "idle" });
    expect(codexOrderingActivity(f.root)).toEqual({ activity_ms: at(6), kind: 7 });

    vi.setSystemTime(at(7));
    if (source === "notification")
      emit("turn/started", { turn: { id: "old", status: "inProgress" } });
    else await start("old");
    await live();
    expect.soft(codexOrderingActivity(f.root)).toEqual({ activity_ms: at(6), kind: 7 });
    vi.setSystemTime(at(8));
    f.servers.at(-1)!.complete({ id: "old" });
    await live();
    expect(codexOrderingActivity(f.root)).toEqual({ activity_ms: at(6), kind: 7 });
  },
);

it("records a verified Codex steer beyond 64 delayed steer receipts", async () => {
  const f = fixture();
  f.leave();
  vi.useFakeTimers({ toFake: ["Date"] });
  const base = Date.UTC(2026, 11, 15, 4);
  vi.setSystemTime(base);
  expect(await f.send()).toMatchObject({ accepted: true });
  const server = f.servers.at(-1)!;
  const delayed: string[] = [];
  for (let i = 1; i <= 66; i++) {
    const requestId = randomUUID();
    expect(
      await f.sendWithState(await f.live(), {
        operation: "steer",
        requestId,
        turnId: "new-turn",
      }),
    ).toMatchObject({ accepted: true });
    if (i > 64) delayed.push(requestId);
  }
  const [first, second] = delayed;
  expect(codexOrderingActivity(f.root)).toEqual({ activity_ms: base, kind: 2 });
  const input = { id: "delayed-steer", type: "userMessage", content: [] };
  const started = (id: string, clientId: string) =>
    server.emit("notification", {
      method: "item/started",
      params: { threadId: nativeId, turnId: "new-turn", item: { ...input, id, clientId } },
    });
  const complete = (id: string, clientId?: string) =>
    server.emit("notification", {
      method: "item/completed",
      params: { threadId: nativeId, turnId: "new-turn", item: { ...input, id, clientId } },
    });

  vi.setSystemTime(base + 1_000);
  started(input.id, first);
  await f.live();
  expect(codexOrderingActivity(f.root)).toEqual({ activity_ms: base, kind: 2 });
  complete(input.id);
  await f.live();
  expect.soft(codexOrderingActivity(f.root)).toEqual({ activity_ms: base + 1_000, kind: 3 });
  vi.setSystemTime(base + 2_000);
  complete(input.id, first);
  complete("different-native-id", first);
  complete("unknown-request", randomUUID());
  await f.live();
  expect(codexOrderingActivity(f.root)).toEqual({ activity_ms: base + 1_000, kind: 3 });

  vi.setSystemTime(base + 3_000);
  complete("verified-without-prior-item-start", second);
  await f.live();
  expect(codexOrderingActivity(f.root)).toEqual({ activity_ms: base + 3_000, kind: 3 });
});

describe("Codex manual compaction", () => {
  async function compact(f: ReturnType<typeof fixture>) {
    const state = await f.live();
    return f.web.managedControl({
      operation: "compact",
      sessionId: f.summary.id,
      requestId: randomUUID(),
      deviceId: "fixture",
      runtimeBootId: state.runtimeBootId,
      expectedRevision: state.revision,
      experimentalEnabled: true,
    });
  }
  const capabilities = (f: ReturnType<typeof fixture>) =>
    f.web.managedQuery({
      operation: "capabilities",
      sessionId: f.summary.id,
      experimentalEnabled: true,
    }) as Promise<{ features: Record<string, { available: boolean; reason?: string }> }>;

  it.each(["send", "compact"])(
    "blocks account launch from resident %s dispatch through the first turn and releases on completion",
    async (operation) => {
      const f = fixture();
      const provider = f.web.codexSessionProvider() as CodexSessionProvider;
      expect(await f.send()).toMatchObject({ accepted: true });
      const server = f.servers.at(-1)!;
      server.complete();
      expect(await f.live()).toMatchObject({ status: "idle" });
      expect(accountBlocking(provider)).toBeUndefined();
      const dispatched = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<unknown>();
      const turn = { id: "second-turn", status: "inProgress" };
      const method = operation === "compact" ? "thread/compact/start" : "turn/start";
      f.intercept((request, _, owner) => {
        if (request !== method) return;
        expect(owner).toBe(server);
        dispatched.resolve();
        return reply.promise;
      });
      const send = operation === "compact" ? compact(f) : f.send();
      await dispatched.promise;
      const busy = { reason: "running-turn", count: 1 };
      expect.soft(accountBlocking(provider)).toEqual(busy);
      expect([...provider.runningSessionIds()]).toEqual([]);
      const launch = vi.fn(async () => undefined);
      await expect
        .soft(withAccountLaunch(provider, () => true, launch))
        .rejects.toThrow("running-turn");
      expect.soft(launch).not.toHaveBeenCalled();
      if (operation === "compact") {
        // The RPC replies before the native turn begins. Observe the first bridge
        // drain inside that interval without depending on the duration of the gap.
        const drained = Promise.withResolvers<void>();
        const { flush } = ManagedCodexEventBridge.prototype;
        const spy = vi
          .spyOn(ManagedCodexEventBridge.prototype, "flush")
          .mockImplementationOnce(async function (this: ManagedCodexEventBridge) {
            await flush.call(this);
            drained.resolve();
          });
        reply.resolve({});
        await drained.promise;
        spy.mockRestore();
        expect.soft(accountBlocking(provider)).toEqual(busy);
        server.emit("notification", {
          method: "turn/started",
          params: { threadId: nativeId, turn },
        });
      } else reply.resolve({ turn });
      expect(await send).toMatchObject({ accepted: true });
      expect(accountBlocking(provider)).toEqual(busy);
      expect([...provider.runningSessionIds()]).toEqual([f.summary.id]);
      server.complete({ id: turn.id });
      expect(await f.live()).toMatchObject({ status: "idle" });
      expect(accountBlocking(provider)).toBeUndefined();
    },
  );

  it.each([true, false])(
    "distinguishes explicit refusal (%s) from uncertain dispatch at login",
    async (refused) => {
      const f = fixture();
      const provider = f.web.codexSessionProvider() as CodexSessionProvider;
      f.setTurnFailure(
        refused ? new CodexAppServerError({ code: -32602 }) : new CodexAppServerTimeout(),
      );
      expect(await f.send()).toMatchObject({
        controlOutcome: refused ? "not-dispatched" : "unknown",
      });
      expect(accountBlocking(provider)).toEqual(
        refused ? undefined : { reason: "running-turn", count: 1 },
      );
      expect([...provider.runningSessionIds()]).toEqual([]);
    },
  );

  it("blocks login while an unresolved steer still belongs to the connected turn", async () => {
    const f = fixture(true);
    const provider = f.web.codexSessionProvider();
    expect(await f.send()).toMatchObject({ accepted: true });
    const server = f.servers.at(-1)!;
    f.intercept((method) => (method === "turn/steer" ? new CodexAppServerTimeout() : undefined));
    expect(await f.send({ operation: "steer", turnId: "new-turn", text: "More" })).toMatchObject({
      controlOutcome: "unknown",
    });
    const emitText = (delta: string) =>
      server.emit("notification", {
        method: "item/agentMessage/delta",
        params: { threadId: nativeId, turnId: "new-turn", delta },
      });
    emitText("Before");
    expect(await f.live()).toMatchObject({
      status: "outcome-unknown",
      turnId: "new-turn",
      streamText: "Before",
    });
    const launch = vi.fn(async () => undefined);
    await expect
      .soft(withAccountLaunch(provider, () => true, launch))
      .rejects.toThrow("running-turn");
    expect.soft(launch).not.toHaveBeenCalled();
    expect([...provider.runningSessionIds!()]).toEqual([]);
    emitText("After");
    expect(await f.live()).toMatchObject({ turnId: "new-turn", streamText: "BeforeAfter" });
    server.complete({ id: "new-turn" });
    expect(await f.live()).toMatchObject({ status: "idle", turnId: null });
    expect(accountBlocking(provider)).toBeUndefined();
  });

  it("starts Codex's compaction and returns once its turn runs", async () => {
    const f = fixture();
    // Like send, it starts the runner for a session that has none.
    expect((await capabilities(f)).features.compact).toEqual({ available: true });
    expect(await compact(f)).toMatchObject({ accepted: true, completed: false });
    expect(f.requests.find(({ method }) => method === "thread/compact/start")?.params).toEqual({
      threadId: nativeId,
    });
    // Nothing can be sent between the reply and the compaction's turn.
    expect(await f.live()).toMatchObject({
      status: "running",
      turnId: "compact-turn",
      sendEnabled: false,
    });
    expect((await capabilities(f)).features.compact).toMatchObject({ available: false });
    f.servers.at(-1)!.emit("notification", {
      method: "turn/completed",
      params: { threadId: nativeId, turn: { id: "compact-turn", status: "completed" } },
    });
    await vi.waitFor(async () =>
      expect((await capabilities(f)).features.compact).toEqual({ available: true }),
    );
    expect(readUnknownManagedCommands(f.root, f.summary.id)).toEqual([]);
  });

  it("is not started while a turn runs", async () => {
    const f = fixture();
    expect(await f.send()).toMatchObject({ accepted: true });
    expect(await compact(f)).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
    });
    expect(f.methods).not.toContain("thread/compact/start");
  });
});

describe("Codex queued messages", () => {
  async function mixedQueue(hosted = ["First hosted", "Second hosted"]) {
    const f = fixture();
    f.setServerUserAgent("agentkib/0.167.0");
    expect(await f.send()).toMatchObject({ accepted: true });
    for (const text of hosted)
      expect(await f.send({ operation: "queue-add", text })).toMatchObject({ accepted: true });
    const native = [{ id: "legacy-native-item" }];
    f.intercept((method) => {
      if (method === "thread/queue/list") return { data: native, nextCursor: null };
    });
    const queue = (limit?: number) =>
      (f.web.codexSessionProvider() as CodexSessionProvider).queue({
        operation: "queue-list",
        sessionId: f.summary.id,
        ...(limit !== undefined && { limit }),
      });
    const { data } = await queue();
    return { f, native, queue, ids: data.map(({ id }) => id as string) };
  }

  it("reorders the hosted suffix without touching the native prefix", async () => {
    const { f, native, queue, ids } = await mixedQueue();
    const [nativeItem, first, second] = ids;
    expect(nativeItem).toBe("legacy-native-item");
    const state = await f.live();
    const requestId = randomUUID();
    const reorder = (queuedSubmissionIds: Array<string | undefined>) =>
      f.sendWithState(state, {
        operation: "queue-reorder",
        text: undefined,
        requestId,
        queuedSubmissionIds,
      });
    const accepted = await reorder([nativeItem, second, first]);
    expect(accepted).toMatchObject({ accepted: true, controlOutcome: "accepted" });
    expect((await queue()).data.map(({ id }) => id)).toEqual([nativeItem, second, first]);

    native.splice(0);
    expect(await reorder([nativeItem, second, first])).toEqual(accepted);
    await expect(reorder(["changed-legacy-item", second, first])).rejects.toThrow(
      "request-id-reused-with-different-input",
    );
    expect(f.methods).not.toContain("thread/queue/reorder");
  });

  it("requires fresh native queue evidence for a reorder during a cold observation", async () => {
    const { f, native, queue, ids } = await mixedQueue();
    const [nativeItem, first, second] = ids;
    const managed = f.servers.at(-1)!;
    managed.complete();
    await managed.close();
    const record = readManagedRecord(f.root, f.summary.id)!;
    saveManagedRecord(f.root, { ...record, released: false });
    const live = await f.live();
    const reachedList = Promise.withResolvers<void>();
    const view = Promise.withResolvers<{ data: typeof native; nextCursor: null }>();
    let nativeReads = 0;
    f.intercept((method) => {
      if (method !== "thread/queue/list") return;
      if (++nativeReads === 1) {
        reachedList.resolve();
        return view.promise;
      }
      return { data: [{ id: "different-native-item" }], nextCursor: null };
    });
    const observed = queue();
    await reachedList.promise;
    const reordered = (f.web.codexSessionProvider() as CodexSessionProvider).control({
      operation: "queue-reorder",
      sessionId: f.summary.id,
      requestId: randomUUID(),
      deviceId: "fixture",
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      queuedSubmissionIds: [nativeItem, second, first],
    });
    const reordering = Promise.resolve(reordered).catch((error: Error) => {
      expect(error.message).toBe("stale-or-disabled-control");
      return { accepted: false };
    });
    view.resolve({ data: native, nextCursor: null });
    const [shown, result] = await Promise.all([observed, reordering]);
    expect(shown.data.map(({ id }) => id)).toEqual(ids);
    expect(nativeReads).toBe(2);
    expect(result).toMatchObject({ accepted: false });
    expect((await queue()).data.map(({ id }) => id)).toEqual([
      "different-native-item",
      first,
      second,
    ]);
  });

  it("projects a truncated mixed queue as incomplete", async () => {
    const { native, queue, ids } = await mixedQueue();
    expect(await queue()).toMatchObject({ complete: true });
    expect(await queue(2)).toMatchObject({
      complete: false,
      data: [{ id: ids[0] }, { id: ids[1] }],
    });

    native.push({ id: "second-legacy-item" });
    expect(await queue(1)).toMatchObject({
      complete: false,
      data: [{ id: ids[0] }],
    });
  });

  it.each([
    { paging: "single page", withHosted: true },
    { paging: "split pages", withHosted: true },
    { paging: "single page", withHosted: false },
    { paging: "split pages", withHosted: false },
  ] as const)(
    "keeps the native front from $paging before the display limit (hosted rows: $withHosted)",
    async ({ paging, withHosted }) => {
      const { f, queue } = await mixedQueue(withHosted ? ["Hosted"] : []);
      const native = [{ id: "native-first" }, { id: "native-second" }, { id: "native-third" }];
      const cursors: unknown[] = [];
      f.intercept((method, params) => {
        if (method !== "thread/queue/list") return;
        cursors.push(params.cursor);
        if (paging === "single page") return { data: native, nextCursor: null };
        return params.cursor === null
          ? { data: native.slice(0, 1), nextCursor: "second-page" }
          : { data: native.slice(1), nextCursor: null };
      });
      expect(await queue(2)).toMatchObject({ data: native.slice(0, 2), complete: false });
      expect(cursors).toEqual(paging === "single page" ? [null] : [null, "second-page"]);
    },
  );

  it("keeps native pagination bounded separately from the merged display limit", async () => {
    const { f, queue, ids } = await mixedQueue(["Hosted"]);
    const native = Array.from({ length: 100 }, (_, index) => ({ id: `legacy-${index}` }));
    const cursors: unknown[] = [];
    f.intercept((method, params) => {
      if (method !== "thread/queue/list") return;
      cursors.push(params.cursor);
      if (params.cursor === null) return { data: native, nextCursor: "overflow-page" };
      if (params.cursor === "overflow-page")
        return { data: [{ id: "overflow" }], nextCursor: "unread-page" };
      throw new Error("Unexpected third native page");
    });
    expect(await queue(1)).toMatchObject({ data: [], complete: false, reason: "queue-too-large" });
    expect(cursors).toEqual([null, "overflow-page"]);

    f.intercept((method) => {
      if (method === "thread/queue/list") return { data: native, nextCursor: null };
    });
    expect(await queue(1)).toMatchObject({ data: [{ id: "legacy-0" }], complete: false });

    native.length = 0;
    expect(await queue(1)).toMatchObject({ data: [{ id: ids[1] }], complete: true });
  });

  it.each(["cross-source move", "truncated desired", "duplicate", "incomplete evidence"])(
    "rejects a mixed reorder with %s before any write",
    async (scenario) => {
      const { f, queue, ids } = await mixedQueue();
      const [nativeItem, first, second] = ids;
      let order = [nativeItem, second, first];
      if (scenario === "cross-source move") order = [second, nativeItem, first];
      if (scenario === "truncated desired") order = [nativeItem, second];
      if (scenario === "duplicate") order = [nativeItem, second, second];
      if (scenario === "incomplete evidence")
        f.intercept((method) => {
          if (method === "thread/queue/list")
            return {
              data: Array.from({ length: 101 }, (_, index) => ({ id: `legacy-${index}` })),
              nextCursor: null,
            };
        });
      expect(
        await f.send({
          operation: "queue-reorder",
          text: undefined,
          queuedSubmissionIds: order,
        }),
      ).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "stale-queue-order",
      });
      expect(f.methods).not.toContain("thread/queue/reorder");
      if (scenario !== "incomplete evidence")
        expect((await queue()).data.map(({ id }) => id)).toEqual(ids);
    },
  );

  it("rejects swapping native items in a mixed reorder before any write", async () => {
    const { f, native, queue, ids } = await mixedQueue();
    const [nativeId, firstHosted, secondHosted] = ids;
    const secondNative = "second-legacy-item";
    native.push({ id: secondNative });
    expect(
      await f.send({
        operation: "queue-reorder",
        text: undefined,
        queuedSubmissionIds: [secondNative, nativeId, secondHosted, firstHosted],
      }),
    ).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "stale-queue-order",
    });
    expect(f.methods).not.toContain("thread/queue/reorder");
    expect((await queue()).data.map(({ id }) => id)).toEqual([
      nativeId,
      secondNative,
      firstHosted,
      secondHosted,
    ]);
  });
});

describe("Codex MCP requests", () => {
  // The approval CLI 0.163.0 asks before a non-read-only MCP tool runs.
  const toolApproval = {
    id: 41,
    method: "mcpServer/elicitation/request",
    params: {
      threadId: nativeId,
      turnId: "new-turn",
      serverName: "stubmcp",
      mode: "form",
      _meta: {
        codex_approval_kind: "mcp_tool_call",
        persist: ["session", "always"],
        tool_title: "Write stub record",
      },
      message: 'Allow the stubmcp MCP server to run tool "write"?',
      requestedSchema: { type: "object", properties: {} },
    },
  };
  async function running(request: Record<string, unknown> = toolApproval) {
    const f = fixture();
    expect(await f.send()).toMatchObject({ accepted: true });
    const server = f.servers.at(-1)!;
    const replies: unknown[] = [];
    (server as unknown as { respond: (id: unknown, result: unknown) => void }).respond = (
      id,
      result,
    ) => {
      replies.push([id, result]);
      server.emit("notification", {
        method: "serverRequest/resolved",
        params: { threadId: nativeId, requestId: id },
      });
    };
    server.emit("serverRequest", request);
    await vi.waitFor(async () => expect((await f.live()).approvals).toHaveLength(1));
    return { f, replies };
  }
  async function approve(
    f: ReturnType<typeof fixture>,
    fields: Record<string, unknown>,
    beforeWorkerDispatch?: () => void,
  ) {
    const state = await f.live();
    return f.web.managedControl(
      {
        operation: "approve",
        sessionId: f.summary.id,
        requestId: randomUUID(),
        deviceId: "fixture",
        runtimeBootId: state.runtimeBootId,
        expectedRevision: state.revision,
        experimentalEnabled: true,
        turnId: "new-turn",
        approvalId: 41,
        ...fields,
      },
      false,
      beforeWorkerDispatch ? { delegated: true, beforeWorkerDispatch } : undefined,
    );
  }

  it("records approval activity only when a native request opens or our resolution is confirmed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const base = Date.UTC(2026, 11, 15, 4);
    const at = (seconds: number) => base + seconds * 1000;
    vi.setSystemTime(at(1));
    const { f, replies } = await running();
    const server = f.servers.at(-1)!;
    const resolved = (id: number) =>
      server.emit("notification", {
        method: "serverRequest/resolved",
        params: { threadId: nativeId, requestId: id },
      });

    vi.setSystemTime(at(2));
    resolved(41);
    expect(await f.live()).toMatchObject({ status: "running", approvals: [] });
    expect(replies).toHaveLength(0);
    expect(codexOrderingActivity(f.root)).toMatchObject({ activity_ms: at(1) });

    vi.setSystemTime(at(3));
    server.emit("serverRequest", { ...toolApproval, id: 42 });
    expect(await f.live()).toMatchObject({ status: "awaiting-approval" });
    expect(codexOrderingActivity(f.root)).toEqual({ activity_ms: at(3), kind: 4 });

    vi.setSystemTime(at(4));
    expect(await approve(f, { decision: "accept", approvalId: 42 })).toMatchObject({
      accepted: true,
    });
    expect(replies).toEqual([[42, { action: "accept", content: {} }]]);
    expect(codexOrderingActivity(f.root)).toEqual({ activity_ms: at(4), kind: 4 });

    vi.setSystemTime(at(5));
    resolved(42);
    await f.live();
    expect(codexOrderingActivity(f.root)).toEqual({ activity_ms: at(4), kind: 4 });
  });

  it.each(["local response", "native resolution"] as const)(
    "records new pending activities after 64 approvals settled by %s in one turn",
    async (settledBy) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const base = Date.UTC(2026, 11, 15, 4);
      vi.setSystemTime(base);
      const { f, replies } = await running({ ...toolApproval, id: 0 });
      const server = f.servers.at(-1)!;
      server.emit("notification", {
        method: "serverRequest/resolved",
        params: { threadId: nativeId, requestId: 0 },
      });
      expect(await f.live()).toMatchObject({ status: "running" });
      const interactions = settledBy === "local response" ? 66 : 258;
      for (let id = 1; id <= interactions; id++) {
        const at = base + id * 2_000;
        vi.setSystemTime(at);
        server.emit("serverRequest", { ...toolApproval, id });
        expect(await f.live()).toMatchObject({ status: "awaiting-approval" });
        if (id === 64 || id === 65 || id === interactions)
          expect.soft(codexOrderingActivity(f.root)).toEqual({ activity_ms: at, kind: 4 });
        vi.setSystemTime(at + 1_000);
        if (settledBy === "native resolution")
          server.emit("notification", {
            method: "serverRequest/resolved",
            params: { threadId: nativeId, requestId: id },
          });
        else
          expect(await approve(f, { decision: "accept", approvalId: id })).toMatchObject({
            accepted: true,
          });
        expect(await f.live()).toMatchObject({ status: "running" });
      }
      const last = {
        activity_ms: base + interactions * 2_000 + (settledBy === "local response" ? 1_000 : 0),
        kind: 4,
      };
      expect(codexOrderingActivity(f.root)).toEqual(last);
      expect(replies).toHaveLength(settledBy === "local response" ? 66 : 0);
      vi.setSystemTime(base + (interactions + 1) * 2_000);
      server.emit("serverRequest", { ...toolApproval, id: 1 });
      await f.live();
      if (settledBy === "local response") {
        expect(await approve(f, { decision: "accept", approvalId: 1 })).toMatchObject({
          accepted: true,
        });
        await f.live();
      }
      expect(codexOrderingActivity(f.root)).toEqual(last);
    },
  );

  it.each([
    ["allow once", { decision: "accept" }, { action: "accept", content: {} }],
    [
      "allow for this session",
      { nativeDecision: { action: "accept", content: {}, _meta: { persist: "session" } } },
      { action: "accept", content: {}, _meta: { persist: "session" } },
    ],
    ["decline", { decision: "decline" }, { action: "decline" }],
    ["cancel the turn", { decision: "cancel" }, { action: "cancel" }],
  ])("answers the MCP tool approval: %s", async (_name, fields, reply) => {
    const { f, replies } = await running();
    expect(await approve(f, fields)).toMatchObject({ accepted: true });
    expect(replies).toEqual([[41, reply]]);
    expect(await f.live()).toMatchObject({ status: "running", approvals: [] });
  });

  it("does not respond to Codex when the final delegation check refuses the decision", async () => {
    const { f, replies } = await running();
    const guard = vi.fn(() => {
      throw new Error("delegation-paused");
    });
    expect(await approve(f, { decision: "accept" }, guard)).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      error: "delegation-paused",
    });
    expect(guard).toHaveBeenCalledOnce();
    expect(replies).toEqual([]);
    const state = await f.live();
    expect(state.approvals).toHaveLength(1);
    expect(await approve(f, { decision: "accept" })).toMatchObject({ accepted: true });
    expect(replies).toHaveLength(1);
  });

  it("does not accept a form it cannot fill in, or always-allow", async () => {
    const { f, replies } = await running({
      ...toolApproval,
      params: {
        ...toolApproval.params,
        _meta: null,
        message: "Pick a color.",
        requestedSchema: { type: "object", properties: { color: { type: "string" } } },
      },
    });
    for (const fields of [
      { decision: "accept" },
      { nativeDecision: { action: "accept", content: {}, _meta: { persist: "always" } } },
    ])
      expect(await approve(f, fields)).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        error: "unsupported-decision",
      });
    expect(replies).toEqual([]);
    expect(await approve(f, { decision: "decline" })).toMatchObject({ accepted: true });
    expect(replies).toEqual([[41, { action: "decline" }]]);
  });
});

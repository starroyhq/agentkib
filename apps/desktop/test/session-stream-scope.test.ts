import { afterEach, expect, it, vi } from "vitest";
import type { SessionStreamEvent } from "@agentkib/runtime-protocol";
import {
  finalizeScopedSubscriptionReply,
  SessionStreamHub,
} from "../../../packages/backend/src/session-stream";

const SESSION = "scoped-session";
const WORKSPACE = "original";
const terminalPayload = { reason: "access-changed", terminal: true };
const current = () => true;

function snapshot(content: string, workspaceId = WORKSPACE) {
  return {
    live: { sessionId: SESSION, status: "idle", workspaceId },
    items: [{ id: "first", kind: "agent-message", content }],
    completeItems: true,
  };
}

let hub: SessionStreamHub | undefined;

function fixture(read: () => Promise<ReturnType<typeof snapshot>>) {
  const events: SessionStreamEvent[] = [];
  const terminated = Promise.withResolvers<SessionStreamEvent>();
  const stream = new SessionStreamHub("runtime", read, (event) => {
    events.push(event);
    if (event.type === "invalidate" && event.payload.terminal === true) terminated.resolve(event);
  });
  hub = stream;
  return { stream, events, terminated: terminated.promise };
}

afterEach(() => {
  hub?.close();
  hub = undefined;
  vi.useRealTimers();
});

it("returns only a terminal frame when attribution changes during the seed read", async () => {
  const reading = Promise.withResolvers<void>();
  const seed = Promise.withResolvers<ReturnType<typeof snapshot>>();
  const read = vi.fn(() => {
    reading.resolve();
    return seed.promise;
  });
  const { stream, events } = fixture(read);
  let currentWorkspace = WORKSPACE;
  const pending = stream.subscribe(SESSION, undefined, {
    workspaceId: WORKSPACE,
    check: async () => currentWorkspace === WORKSPACE,
    current: () => currentWorkspace === WORKSPACE,
  });

  await reading.promise;
  currentWorkspace = "another";
  stream.scopeChanged();
  seed.resolve(snapshot("original workspace data"));
  const response = await pending;
  expect(response.events).toEqual([
    expect.objectContaining({ type: "invalidate", payload: terminalPayload }),
  ]);
  expect(response.cursor).toBe(response.events[0]?.cursor);
  expect(events).toEqual([]);
  expect(stream.hasSubscribers(SESSION)).toBe(false);
  expect(stream.unsubscribe(response.subscriptionId)).toEqual({ removed: false });
});

it("keeps a checked seed when an unrelated version changes during its read", async () => {
  const seed = Promise.withResolvers<ReturnType<typeof snapshot>>();
  const { stream } = fixture(() => seed.promise);
  const check = vi.fn(async () => true);
  const pending = stream.subscribe(SESSION, undefined, {
    workspaceId: WORKSPACE,
    check,
    current,
  });

  stream.scopeChanged();
  seed.resolve(snapshot("same workspace data"));

  expect((await pending).events[0]).toMatchObject({
    type: "snapshot",
    payload: { items: snapshot("same workspace data").items },
  });
  expect(check).toHaveBeenCalledOnce();
});

it.each([false, true])(
  "keeps reconciliation bound to a cold subscription during its scope check (moved: %s)",
  async (moved) => {
    const history = Promise.withResolvers<ReturnType<typeof snapshot>>();
    const checkingScope = Promise.withResolvers<void>();
    const checked = Promise.withResolvers<boolean>();
    const { stream } = fixture(() => history.promise);
    const pending = stream.subscribe(SESSION, undefined, {
      workspaceId: WORKSPACE,
      check: () => {
        checkingScope.resolve();
        return checked.promise;
      },
      current,
    });
    const live = snapshot("").live;
    stream.publish(SESSION, "state", { ...live, reconciliation: { phase: "reconciling" } });
    await checkingScope.promise;
    if (moved) stream.publish(SESSION, "state", { ...live, workspaceId: "another" });
    const reconciliation = { phase: "reconcile-failed", reason: "writer-unconfirmed" };
    stream.publish(SESSION, "state", { ...live, reconciliation });
    stream.publish(SESSION, "invalidate", { domains: ["capabilities"] });
    checked.resolve(true);

    const result = await pending;
    if (moved) {
      expect(result.events).toEqual([
        expect.objectContaining({ type: "invalidate", payload: terminalPayload }),
      ]);
    } else {
      expect(result.events).toMatchObject([
        {
          type: "snapshot",
          payload: { live: { workspaceId: WORKSPACE, reconciliation }, replaceItems: false },
        },
        { type: "invalidate", payload: { domains: ["capabilities"] } },
      ]);
    }
    history.resolve(snapshot("delayed history"));
  },
);

it("discards a seed if the provider moves away and back before it settles", async () => {
  const seed = Promise.withResolvers<ReturnType<typeof snapshot>>();
  const { stream, events } = fixture(() => seed.promise);
  const release = vi.fn();
  const pending = stream.subscribe(SESSION, undefined, {
    workspaceId: WORKSPACE,
    check: async () => true,
    current,
    release,
  });

  stream.publish(SESSION, "state", { workspaceId: "another" });
  stream.publish(SESSION, "state", { workspaceId: WORKSPACE });
  seed.resolve(snapshot("data captured between binding changes"));

  expect((await pending).events).toEqual([
    expect.objectContaining({ type: "invalidate", payload: terminalPayload }),
  ]);
  expect(events).toEqual([]);
  expect(release).toHaveBeenCalledOnce();
});

it("isolates the claimed seed from an earlier unscoped source and replay cursor", async () => {
  const read = vi
    .fn<() => Promise<ReturnType<typeof snapshot>>>()
    .mockResolvedValueOnce(snapshot("earlier workspace"))
    .mockResolvedValueOnce(snapshot("current workspace"));
  const { stream } = fixture(read);
  const unscoped = await stream.subscribe(SESSION);
  stream.publish(SESSION, "item-upsert", { id: "old-only", content: "earlier workspace delta" });
  const scoped = await stream.subscribe(SESSION, unscoped.cursor, {
    workspaceId: WORKSPACE,
    check: async () => true,
    current,
  });

  expect(read).toHaveBeenCalledTimes(2);
  expect(scoped.events).toEqual([
    expect.objectContaining({
      type: "snapshot",
      payload: expect.objectContaining({ items: snapshot("current workspace").items }),
    }),
  ]);
  expect(scoped.events[0]?.epoch).not.toBe(unscoped.events[0]?.epoch);
});

it("stops forwarding while an active subscription is rechecked and terminates it on a move", async () => {
  const { stream, events, terminated } = fixture(async () => snapshot("initial"));
  const checked = Promise.withResolvers<boolean>();
  const check = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(true);
  const unscoped = await stream.subscribe(SESSION);
  const scoped = await stream.subscribe(SESSION, undefined, {
    workspaceId: WORKSPACE,
    check,
    current,
  });
  check.mockReturnValue(checked.promise);

  stream.scopeChanged();
  stream.publish(SESSION, "item-upsert", { id: "during-move", content: "new workspace data" });
  expect(events.map((event) => event.subscriptionId)).toEqual([unscoped.subscriptionId]);
  checked.resolve(false);
  await terminated;
  const scopedEvents = () =>
    events.filter((event) => event.subscriptionId === scoped.subscriptionId);
  expect(scopedEvents()).toEqual([
    expect.objectContaining({ type: "invalidate", payload: terminalPayload }),
  ]);
  stream.publish(SESSION, "state", { status: "idle" });
  expect(scopedEvents()).toHaveLength(1);
  expect(stream.unsubscribe(scoped.subscriptionId)).toEqual({ removed: false });
  expect(stream.unsubscribe(unscoped.subscriptionId)).toEqual({ removed: true });
});

it("refreshes from a trusted snapshot after a pause where live frames were dropped", async () => {
  vi.useFakeTimers();
  const read = vi.fn(async () => snapshot("stable"));
  const { stream, events } = fixture(read);
  const checked = Promise.withResolvers<boolean>();
  const check = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(true);
  const scoped = await stream.subscribe(SESSION, undefined, {
    workspaceId: WORKSPACE,
    check,
    current,
  });
  check.mockReturnValue(checked.promise);

  stream.scopeChanged();
  stream.publish(SESSION, "item-upsert", { id: "unchecked", content: "uncertain data" });
  expect(events).toEqual([]);
  checked.resolve(true);
  await vi.advanceTimersByTimeAsync(250);
  expect(read).toHaveBeenCalledTimes(2);
  expect(events).toEqual([
    expect.objectContaining({
      type: "snapshot",
      subscriptionId: scoped.subscriptionId,
      payload: expect.objectContaining({ items: snapshot("stable").items }),
    }),
  ]);
});

it("discards queued progress and a pre-recheck poll even after restoring delivery", async () => {
  vi.useFakeTimers();
  const started = Promise.withResolvers<void>();
  const oldPoll = Promise.withResolvers<ReturnType<typeof snapshot>>();
  const read = vi
    .fn<() => Promise<ReturnType<typeof snapshot>>>()
    .mockResolvedValueOnce(snapshot("initial"))
    .mockImplementationOnce(() => {
      started.resolve();
      return oldPoll.promise;
    })
    .mockResolvedValue(snapshot("confirmed"));
  const { stream, events } = fixture(read);
  const checked = Promise.withResolvers<boolean>();
  const check = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(true);
  await stream.subscribe(SESSION, undefined, { workspaceId: WORKSPACE, check, current });
  check.mockReturnValue(checked.promise);
  await vi.advanceTimersByTimeAsync(250);
  await started.promise;
  stream.publish(SESSION, "text-delta", {
    itemId: "queued-progress",
    text: "pre-recheck progress",
    offset: 0,
  });

  stream.scopeChanged();
  checked.resolve(true);
  await vi.advanceTimersByTimeAsync(20);
  expect(events).toEqual([]);
  oldPoll.resolve(snapshot("pre-recheck poll"));
  await vi.advanceTimersByTimeAsync(230);
  expect(events).toEqual([
    expect.objectContaining({
      type: "snapshot",
      payload: expect.objectContaining({ items: snapshot("confirmed").items }),
    }),
  ]);
  expect(read).toHaveBeenCalledTimes(3);
});

it("rechecks on the five-second backstop when a move emits no version event", async () => {
  vi.useFakeTimers();
  const { stream, events } = fixture(async () => snapshot("initial"));
  let allowed = true;
  const check = vi.fn(async () => allowed);
  const scoped = await stream.subscribe(SESSION, undefined, {
    workspaceId: WORKSPACE,
    check,
    current,
  });

  await vi.advanceTimersByTimeAsync(4_999);
  expect(check).toHaveBeenCalledTimes(1);
  allowed = false;
  await vi.advanceTimersByTimeAsync(1);
  expect(check).toHaveBeenCalledTimes(2);
  expect(events).toEqual([
    expect.objectContaining({
      type: "invalidate",
      subscriptionId: scoped.subscriptionId,
      payload: terminalPayload,
    }),
  ]);
});

it("fences a scope change between fulfilling the RPC and handing its initial frame to a socket", async () => {
  const { stream } = fixture(async () => snapshot("original workspace data"));
  const checked = Promise.withResolvers<boolean>();
  const check = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(true);
  let bound = true;
  const result = await stream.subscribe(SESSION, undefined, {
    workspaceId: WORKSPACE,
    check,
    current: () => bound,
  });
  const initial = { boot: "runtime", registry: 2, attribution: 3 };
  let stamp = initial;
  const session = { workspaceId: "original", registered: true };
  const value = { scope: { ...initial, session }, result };
  const finalize = () =>
    finalizeScopedSubscriptionReply(value, (seed) => ({
      result: stream.finalizeScopedSubscription(seed),
      stamp,
    }));
  expect(finalize()).toBe(value);
  check.mockReturnValue(checked.promise);

  stamp = { ...initial, registry: 3 };
  stream.scopeChanged();
  expect(finalize()).toMatchObject({ scope: { ...stamp, session }, result });

  bound = false;
  stamp = { ...stamp, registry: 4, attribution: 4 };
  stream.scopeChanged();

  expect(finalize()).toMatchObject({
    scope: { ...stamp, session: { ...session, changed: true } },
    result: { events: [{ type: "invalidate", payload: terminalPayload }] },
  });
  expect(stream.hasSubscribers(SESSION)).toBe(false);
  checked.resolve(false);
});

it("fences a seed whose live workspace disagrees with the admitted workspace", async () => {
  const { stream } = fixture(async () => snapshot("unscoped history", "moved"));
  const scoped = await stream.subscribe(SESSION, undefined, {
    workspaceId: WORKSPACE,
    check: async () => true,
    current,
  });
  expect(scoped.events).toEqual([
    expect.objectContaining({ type: "invalidate", payload: terminalPayload }),
  ]);
  expect(stream.hasSubscribers(SESSION)).toBe(false);
});

it("terminates on a provider's workspace change before indexed scope changes", async () => {
  const { stream, events } = fixture(async () => snapshot("initial"));
  const unscoped = await stream.subscribe(SESSION);
  const check = vi.fn(async () => true);
  const scoped = await stream.subscribe(SESSION, undefined, {
    workspaceId: WORKSPACE,
    check,
    current,
  });
  const live = { workspaceId: "moved", status: "idle", streamText: "new workspace data" };
  stream.publish(SESSION, "state", live);
  stream.publish(SESSION, "state", { workspaceId: WORKSPACE, status: "idle" });

  expect(check).toHaveBeenCalledOnce();
  expect(events.filter((event) => event.subscriptionId === scoped.subscriptionId)).toEqual([
    expect.objectContaining({ type: "invalidate", payload: terminalPayload }),
  ]);
  expect(events.filter((event) => event.subscriptionId === unscoped.subscriptionId)).toMatchObject([
    { type: "state", payload: live },
    { type: "state", payload: { workspaceId: WORKSPACE, status: "idle" } },
  ]);
});

it("terminates if polling observes a changed live workspace", async () => {
  vi.useFakeTimers();
  const read = vi
    .fn<() => Promise<ReturnType<typeof snapshot>>>()
    .mockResolvedValueOnce(snapshot("initial"))
    .mockResolvedValue(snapshot("new workspace data", "moved"));
  const { stream, events } = fixture(read);
  const scoped = await stream.subscribe(SESSION, undefined, {
    workspaceId: WORKSPACE,
    check: async () => true,
    current,
  });

  await vi.advanceTimersByTimeAsync(250);
  expect(events).toEqual([
    expect.objectContaining({
      subscriptionId: scoped.subscriptionId,
      type: "invalidate",
      payload: terminalPayload,
    }),
  ]);
  expect(stream.hasSubscribers(SESSION)).toBe(false);
});

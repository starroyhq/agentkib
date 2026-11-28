import { afterEach, expect, it, vi } from "vitest";
import type { SessionStreamEvent } from "@agentkib/runtime-protocol";
import {
  finalizeScopedSubscriptionReply,
  SessionStreamHub,
} from "../../../packages/backend/src/session-stream";

const SESSION = "scoped-session";
const terminalPayload = { reason: "access-changed", terminal: true };

function snapshot(content: string) {
  return {
    live: { sessionId: SESSION, status: "idle" },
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
  let currentWorkspace = "original";
  const pending = stream.subscribe(SESSION, undefined, {
    check: async () => currentWorkspace === "original",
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

it("isolates the claimed seed from an earlier unscoped source and replay cursor", async () => {
  const read = vi
    .fn<() => Promise<ReturnType<typeof snapshot>>>()
    .mockResolvedValueOnce(snapshot("earlier workspace"))
    .mockResolvedValueOnce(snapshot("current workspace"));
  const { stream } = fixture(read);
  const unscoped = await stream.subscribe(SESSION);
  stream.publish(SESSION, "item-upsert", { id: "old-only", content: "earlier workspace delta" });
  const scoped = await stream.subscribe(SESSION, unscoped.cursor, { check: async () => true });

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
  const scoped = await stream.subscribe(SESSION, undefined, { check });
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
  const scoped = await stream.subscribe(SESSION, undefined, { check });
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

it("rechecks on the five-second backstop when a move emits no version event", async () => {
  vi.useFakeTimers();
  const { stream, events } = fixture(async () => snapshot("initial"));
  let allowed = true;
  const check = vi.fn(async () => allowed);
  const scoped = await stream.subscribe(SESSION, undefined, { check });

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
  const result = await stream.subscribe(SESSION, undefined, { check });
  const value = { scope: { session: { workspaceId: "original", registered: true } }, result };
  const finalize = () =>
    finalizeScopedSubscriptionReply(value, (seed) => stream.finalizeScopedSubscription(seed));
  expect(finalize()).toBe(value);
  check.mockReturnValue(checked.promise);
  stream.scopeChanged();

  expect(finalize()).toMatchObject({
    scope: { session: { workspaceId: "original", registered: true, changed: true } },
    result: { events: [{ type: "invalidate", payload: terminalPayload }] },
  });
  expect(stream.hasSubscribers(SESSION)).toBe(false);
  checked.resolve(false);
});

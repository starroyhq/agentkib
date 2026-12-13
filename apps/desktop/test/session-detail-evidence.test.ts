// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { createConversationStore, type SessionStreamEvent } from "@agentkib/conversation-state";
import { SessionStreamHub } from "../../../packages/backend/src/session-stream";
import { snapshotHistoryFromPage } from "../../../packages/backend/src/session-snapshot-history";

const sid = "synthetic-session";
const live = { sessionId: sid, status: "running", turnId: "t2" };
const scope = "a".repeat(22);
const row = (id: string, key: string, turn = "t1") => ({
  id,
  turn_id: turn,
  kind: "agent-message",
  content: "equal",
  truncated: false,
  timestamp: null,
  block_identity: { scope, message: key.repeat(22), index: 0, kind: "text" },
});
const a = row("a", "a"),
  b = row("b", "b", "t2"),
  x = row("x", "x");
const collision = { ...a, id: b.id, content: "misaddressed" };
const hubs: SessionStreamHub[] = [];
afterEach(() => {
  for (const hub of hubs.splice(0)) hub.close();
  vi.useRealTimers();
});
async function setup(initial: (typeof a & { ephemeral?: boolean })[] = [a, b]) {
  const notify = vi.fn();
  const read = vi.fn(async () => ({
    live,
    items: initial,
    completeItems: false,
    blockSourceScope: scope,
  }));
  const hub = new SessionStreamHub("boot", read, notify, vi.fn());
  hubs.push(hub);
  const start = await hub.subscribe(sid);
  const client = createConversationStore(sid);
  for (const event of start.events) client.dispatch(event as SessionStreamEvent);
  const snapshot = () => {
    for (const [event] of notify.mock.calls) client.dispatch(event);
    notify.mockClear();
    return client.getSnapshot();
  };
  return { read, hub, notify, start, snapshot };
}
it("T1 uses frame sequence for gap detection and a verified full history to position a late block", async () => {
  const { hub, start, notify, snapshot } = await setup([a]);
  hub.publish(sid, "item-upsert", b, live);
  hub.publish(sid, "item-upsert", x, live);
  const gap = createConversationStore(sid);
  gap.dispatch(start.events[0]! as SessionStreamEvent);
  gap.dispatch(notify.mock.calls.at(-1)![0]);
  expect(gap.getSnapshot().resyncRequired).toBe("sequence-gap");
  expect(snapshot().items.map((r) => r.id)).toEqual(["a", "b", "x"]);
  hub.publish(sid, "snapshot", { items: [a, x, b], completeItems: true }, live);
  hub.publish(sid, "snapshot", { items: [a], completeItems: false }, live);
  hub.publish(sid, "item-upsert", row("c", "c", "t2"), live);
  expect(snapshot().items.map((r) => r.id)).toEqual(["a", "x", "b", "c"]);
});
it.each(["upsert", "partial", "complete", "read", "seed"])(
  "T9 quarantines K1@b without retiring K1@a or K2@b (%s)",
  async (mode) => {
    vi.useFakeTimers();
    const { hub, read, snapshot } = await setup(mode === "seed" ? [a, b, collision] : [a, b]);
    if (mode === "upsert") hub.publish(sid, "item-upsert", collision, live);
    if (mode === "partial" || mode === "complete") {
      hub.publish(
        sid,
        "snapshot",
        { items: [collision, x], completeItems: mode === "complete", replaceItemIds: ["a"] },
        live,
      );
      // A fresh subscriber independently reads this same provider page.
      read.mockResolvedValue({
        live,
        items: [collision, x],
        completeItems: mode === "complete",
        blockSourceScope: scope,
      });
    }
    if (mode === "read") {
      read.mockResolvedValue({
        live,
        items: [collision, x],
        completeItems: true,
        blockSourceScope: scope,
      });
      await vi.advanceTimersByTimeAsync(1200);
      expect(read.mock.calls.length).toBeGreaterThan(1);
    }
    const expected = mode === "upsert" || mode === "seed" ? [a, b] : [a, b, x];
    expect(snapshot().items).toMatchObject(expected);
    const second = await hub.subscribe(sid);
    expect(second.events[0]?.payload.items).toMatchObject(expected);
    if (mode !== "seed") {
      hub.publish(sid, "snapshot", { items: [a, x, b], completeItems: true }, live);
      expect(snapshot().items).toMatchObject([a, x, b]);
    }
  },
);
it("T2 replaces only the proved preview when the new address and its removal share a frame", async () => {
  const { hub, snapshot } = await setup([a, b]);
  hub.publish(
    sid,
    "snapshot",
    { items: [{ ...a, id: "native" }, b], replaceItemIds: ["a"], completeItems: true },
    live,
  );
  const rows = snapshot().items;
  expect(rows).toHaveLength(2);
  expect(rows.map(({ block_identity }) => block_identity)).toEqual([
    a.block_identity,
    b.block_identity,
  ]);
});
it.each([[null], [a, undefined]])(
  "T11 does not claim an authoritative empty or partial page after dropping malformed rows (%j)",
  (...events) => {
    const page = snapshotHistoryFromPage(
      { events, next_cursor: null, block_source_scope: scope },
      "",
      sid,
    );
    expect(page.items).toEqual(events.filter(Boolean));
    expect(page.completeItems).toBe(false);
  },
);

it("T9 does not deliver a delta addressed to a different verified preview", async () => {
  vi.useFakeTimers();
  const { hub, snapshot } = await setup([
    { ...a, ephemeral: true },
    { ...b, ephemeral: true },
  ]);
  hub.publish(
    sid,
    "text-delta",
    {
      turnId: a.turn_id,
      itemId: b.id,
      text: "?",
      offset: a.content.length,
      block_identity: a.block_identity,
    },
    live,
  );
  await vi.advanceTimersByTimeAsync(20);
  expect(snapshot().items).toMatchObject([a, b]);
});

it("T11 fences an old opening read across eviction, an empty snapshot and new evidence", async () => {
  vi.useFakeTimers();
  const { hub, read, snapshot } = await setup();
  const opened = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  read.mockImplementationOnce(async () => {
    opened.resolve();
    await ready.promise;
    return { live, items: [a, b], completeItems: true, blockSourceScope: scope };
  });
  const pending = hub.subscribe(sid);
  await opened.promise;
  const large = Array.from({ length: 4097 }, (_, index) => ({
    id: "row-" + index,
    turn_id: "turn-" + index,
    kind: "agent-message",
    content: "sample",
  }));
  hub.publish(sid, "snapshot", { items: large, completeItems: true }, live);
  hub.publish(sid, "snapshot", { items: [], completeItems: true }, live);
  ready.resolve();
  const late = await pending;
  expect(late.events[0]?.payload.items).toEqual([]);
  expect(snapshot().items).toEqual([]);
  hub.publish(sid, "snapshot", { items: [a], completeItems: true }, live);
  expect(snapshot().items).toMatchObject([a]);
});

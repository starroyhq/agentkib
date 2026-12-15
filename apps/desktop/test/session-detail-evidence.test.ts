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
async function setup(initial: Record<string, unknown>[] = [a, b]) {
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

const permutations = [
  [a, b, collision],
  [a, collision, b],
  [b, a, collision],
  [b, collision, a],
  [collision, a, b],
  [collision, b, a],
];
it.each(permutations.map((items, i) => ({ items, i })))(
  "T9 resolves competing addresses before inserting any row, permutation $i",
  async ({ items }) => {
    const { snapshot } = await setup([...items, x]);
    expect(
      snapshot()
        .items.slice()
        .sort((u, v) => u.id.localeCompare(v.id)),
    ).toMatchObject([a, b, x]);
  },
);
it.each(["partial", "complete", "read"])(
  "T9 rejects the competing address even if it arrives first (%s)",
  async (via) => {
    vi.useFakeTimers();
    const { hub, read, snapshot } = await setup([a]);
    const items = [collision, b, x];
    read.mockResolvedValue({ live, items, completeItems: true, blockSourceScope: scope });
    if (via === "read") await vi.advanceTimersByTimeAsync(250);
    else
      hub.publish(
        sid,
        "snapshot",
        { items, completeItems: via === "complete", replaceItemIds: ["a"] },
        live,
      );
    expect(snapshot().items).toMatchObject([a, b, x]);
    expect((await hub.subscribe(sid)).events[0]?.payload.items).toMatchObject([a, b, x]);
    // Initial subscription, one ordinary poll (read case), then a second subscriber.
    expect(read).toHaveBeenCalledTimes(via === "read" ? 3 : 2);
    hub.publish(sid, "snapshot", { items: [x, b], completeItems: true }, live);
    expect(snapshot().items).toMatchObject([x, b]);
  },
);

it("T9 fences an in-flight previous address after a confirmed block moves", async () => {
  const { hub, snapshot, notify } = await setup();
  const moved = { ...b, id: "moved" };
  hub.publish(sid, "snapshot", { items: [a, moved], completeItems: true }, live);
  snapshot();
  hub.publish(sid, "item-upsert", collision, live);
  expect(notify.mock.calls.some(([event]) => event.payload.content === collision.content)).toBe(
    false,
  );
  expect(snapshot().items.map((item) => item.content)).toEqual([a.content, b.content]);
});

it.each(["partial", "upsert", "read"])(
  "T9 explicit null cannot withdraw a confirmed row (%s)",
  async (via) => {
    vi.useFakeTimers();
    const { hub, read, snapshot, notify } = await setup();
    const weak = { ...b, block_identity: null, ephemeral: true, content: "unverified" };
    if (via === "partial")
      hub.publish(sid, "snapshot", { items: [weak], replaceItemIds: ["b"] }, live);
    if (via === "upsert") hub.publish(sid, "item-upsert", weak, live);
    if (via === "read") {
      read.mockResolvedValue({
        live,
        items: [a, weak],
        completeItems: true,
        blockSourceScope: scope,
      });
      await vi.advanceTimersByTimeAsync(1200);
    }
    expect(
      notify.mock.calls.some(([event]) =>
        event.payload.items?.some((r: typeof a) => r.content === weak.content),
      ),
    ).toBe(false);
    expect(snapshot().items).toMatchObject([a, b]);
  },
);

it("T9 explicit null can withdraw the matching preview alone", async () => {
  const { hub, snapshot } = await setup([a, { ...b, ephemeral: true }]);
  hub.publish(sid, "snapshot", { items: [{ ...b, ephemeral: true, block_identity: null }] }, live);
  expect(snapshot().items).toMatchObject([a]);
});

it.each([{}, { kind: "agent-message" }, { ...b, id: " " }, { ...b, kind: "unknown" }])(
  "T11 invalid row in a page or publication cannot authorize removals (%j)",
  async (broken) => {
    const items = [a, broken];
    const page = snapshotHistoryFromPage({ events: items, next_cursor: null }, "", sid);
    expect(page.completeItems).toBe(false);
    expect(page.items).toEqual([a]);
    const { hub, snapshot, notify } = await setup();
    hub.publish(sid, "snapshot", { items, completeItems: true, replaceItemIds: ["b"] }, live);
    for (const [event] of notify.mock.calls)
      expect(event.payload.removedItemIds ?? []).not.toContain("b");
    expect(snapshot().items).toMatchObject([a, b]);
  },
);

it("T9 leaves an unrelated preview alone on a late null from another turn", async () => {
  const preview = { ...b, ephemeral: true };
  const { hub, snapshot } = await setup([a, preview]);
  const late = { ...preview, turn_id: "old", block_identity: null };
  hub.publish(sid, "snapshot", { items: [late] }, live);
  expect(snapshot().items).toMatchObject([a, preview]);
  hub.publish(sid, "item-upsert", late, live);
  expect(snapshot().items).toMatchObject([a, preview]);
});

it("T9 quarantines an unresolvable address without assigning it to its first claimant", async () => {
  const { hub, snapshot } = await setup([b, collision, x]);
  expect(snapshot().items).toMatchObject([x]);
  hub.publish(sid, "snapshot", { items: [a, b, x], completeItems: true }, live);
  expect(snapshot().items).toMatchObject([a, b, x]);
});

it("T9 drops previous address claims when the native source changes", async () => {
  vi.useFakeTimers();
  const { read, notify, hub } = await setup();
  const next = "f".repeat(22);
  const fresh = {
    ...collision,
    block_identity: { ...collision.block_identity, scope: next },
    content: "new generation",
  };
  read.mockResolvedValue({ live, items: [fresh], completeItems: true, blockSourceScope: next });
  await vi.advanceTimersByTimeAsync(250);
  // Clients pin their history source until the replacement history is read.
  // Verify both the host update and the newly subscribed reader.
  expect(notify.mock.lastCall?.[0].payload).toMatchObject({
    items: [fresh],
    blockSourceScope: next,
  });
  const client = createConversationStore(sid);
  const start = await hub.subscribe(sid);
  for (const event of start.events) client.dispatch(event as SessionStreamEvent);
  expect(client.getSnapshot().items).toMatchObject([fresh]);
});

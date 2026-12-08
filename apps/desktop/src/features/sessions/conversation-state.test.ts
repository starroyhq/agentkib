import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  applyHistoryPagination,
  beginHistoryPagination,
  createConversationState,
  createConversationStore,
  createHistoryPagination,
  fileReferenceLines,
  fileReferencePath,
  mergeConversationItems,
  mergeLatestPage,
  mergeNativeCoverage,
  mergeOrderedPersistedHistory,
  recordLatestHistoryPage,
  reduceSessionStreamEvent,
  type ConversationItem,
  type SessionStreamEvent,
} from "@agentkib/conversation-state";
import {
  duplicateConversationBlocks,
  type ConversationBlockIdentity,
} from "@agentkib/runtime-protocol";

describe("file location references", () => {
  it.each([
    ["a.ts#L190-L192", "a.ts", { start: 190, end: 192 }],
    ["a.ts:190-192", "a.ts", { start: 190, end: 192 }],
    ["a.ts:12:3", "a.ts", { start: 12, end: 12 }],
    ["<file:///p/a.ts#L190C2-L192C4>", "file:///p/a.ts", { start: 190, end: 192 }],
    ["a.ts#L0", "a.ts", undefined],
    ["a.ts:0", "a.ts", undefined],
    ["a.ts#L5-L3", "a.ts", undefined],
    ["a.ts:5-3", "a.ts", undefined],
    ["a.ts#L99999999999999999999", "a.ts", undefined],
  ] as const)(
    "parses the location in %s separately from the file path",
    (reference, path, lines) => {
      expect(fileReferencePath(reference)).toBe(path);
      expect(fileReferenceLines(reference)).toEqual(lines);
    },
  );
});

type Live = {
  sessionId: string;
  revision: number;
  status: string;
  streamText?: string;
  reason?: string;
};
const base = {
  protocolVersion: 2 as const,
  subscriptionId: "subscription",
  sessionId: "session",
  runtimeBootId: "boot",
  epoch: "epoch",
};
const snapshot = (seq = 7): Extract<SessionStreamEvent<Live>, { type: "snapshot" }> => ({
  ...base,
  seq,
  cursor: `cursor-${seq}`,
  type: "snapshot",
  payload: { live: { sessionId: "session", revision: 2, status: "running" }, items: [] },
});
const delta = (seq: number, text: string, offset: number): SessionStreamEvent<Live> => ({
  ...base,
  seq,
  cursor: `cursor-${seq}`,
  type: "text-delta",
  payload: { itemId: "reply", turnId: "turn", text, offset },
});
const initial = () =>
  reduceSessionStreamEvent(createConversationState<Live>("session"), snapshot());

it("preserves omitted activities in state patches and clears explicit empty arrays", () => {
  const shared = JSON.parse(
    readFileSync(
      new URL(
        "../../../../../packages/runtime-protocol/test/fixtures/session-activities.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as {
    "claude-code": { live: ActivityLive };
    legacy: { live: ActivityLive };
    statePatches: { type: "state"; payload: Partial<ActivityLive> }[];
  };
  type ActivityLive = Live & Pick<import("@agentkib/web-client").Live, "activities" | "subagents">;
  const envelope = { ...base, sessionId: shared["claude-code"].live.sessionId };
  let state = reduceSessionStreamEvent(createConversationState<ActivityLive>(envelope.sessionId), {
    ...envelope,
    seq: 1,
    cursor: "initial",
    type: "snapshot",
    payload: shared["claude-code"],
  });
  expect(state.live?.activities).toEqual(shared["claude-code"].live.activities);
  const [omitted, cleared] = shared.statePatches;
  state = reduceSessionStreamEvent(state, { ...envelope, ...omitted!, seq: 2, cursor: "omit" });
  expect(state.live?.activities).toEqual(shared["claude-code"].live.activities);
  state = reduceSessionStreamEvent(state, { ...envelope, ...cleared!, seq: 3, cursor: "clear" });
  expect(state.live?.activities).toEqual([]);
  state = reduceSessionStreamEvent(state, {
    ...envelope,
    seq: 4,
    cursor: "legacy",
    type: "snapshot",
    payload: {
      live: {
        ...shared.legacy.live,
        sessionId: envelope.sessionId,
        subagents: { ...shared.legacy.live.subagents!, sessionId: envelope.sessionId },
      },
    },
  });
  expect(state.live?.activities).toBeUndefined();
  expect(state.live?.subagents?.agents).toEqual(shared.legacy.live.subagents?.agents);
});

const blockIdentity = (
  index = 1,
  overrides: Partial<ConversationBlockIdentity> = {},
): ConversationBlockIdentity => ({
  scope: "A".repeat(22),
  message: "B".repeat(22),
  index,
  kind: "text",
  ...overrides,
});

function block(
  id: string,
  identity: ConversationBlockIdentity,
  fields: Partial<ConversationItem> = {},
): ConversationItem {
  return {
    id,
    kind: identity.kind === "text" ? "agent-message" : "tool-summary",
    turn_id: "turn",
    content: "Same synthetic words",
    attachment_count: 0,
    truncated: false,
    block_identity: identity,
    ...fields,
  };
}

describe("stable display blocks", () => {
  it.each(["preview-first", "native-first"] as const)(
    "settles the same text block across different wire IDs (%s)",
    (order) => {
      const identity = blockIdentity();
      const authoritative = block("native-text", identity);
      const preview = block("preview-text", identity, { ephemeral: true, content: "Same" });
      const store = createConversationStore<Live>("session");
      store.dispatch(snapshot());
      const upsert = (seq: number, item: ConversationItem) =>
        store.dispatch({
          ...base,
          seq,
          cursor: `cursor-${seq}`,
          type: "item-upsert",
          payload: item,
        });
      upsert(8, order === "preview-first" ? preview : authoritative);
      upsert(9, order === "preview-first" ? authoritative : preview);
      expect(store.getSnapshot().items).toEqual([authoritative]);

      const late = store.dispatch({
        ...base,
        seq: 10,
        cursor: "cursor-10",
        type: "text-delta",
        payload: {
          itemId: preview.id,
          text: "never replaces confirmed content",
          offset: 128,
          block_identity: identity,
        },
      });
      expect(late.items).toEqual([authoritative]);
      expect(late.cursor).toBe("cursor-10");
      expect(late.resyncRequired).toBeUndefined();

      const carry = snapshot(11);
      store.dispatch({ ...carry, payload: { ...carry.payload, items: [preview] } });
      expect(store.getSnapshot().items).toEqual([authoritative]);
      store.dispatch(snapshot(12));
      upsert(13, preview);
      expect(store.getSnapshot().items).toEqual([]);
      expect(store.getSnapshot().cursor).toBe("cursor-13");
    },
  );

  it("continues a verified delta by block identity while its wire address changes", () => {
    const identity = blockIdentity();
    const store = createConversationStore<Live>("session");
    store.dispatch(snapshot());
    for (const [seq, itemId, offset, text] of [
      [8, "preview-1", 0, "🙂"],
      [9, "preview-2", 2, " context"],
    ] as const)
      store.dispatch({
        ...base,
        seq,
        cursor: `cursor-${seq}`,
        type: "text-delta",
        payload: { itemId, offset, text, block_identity: identity },
      });
    expect(store.getSnapshot().items).toMatchObject([
      { id: "preview-2", content: "🙂 context", block_identity: identity, ephemeral: true },
    ]);
  });

  it("settles a block read through HTTP before its delayed stream delta", () => {
    const identity = blockIdentity();
    const store = createConversationStore<Live>("session");
    store.dispatch(snapshot());
    const notified = vi.fn();
    const unsubscribe = store.subscribe(notified);
    store.rememberNativeBlocks([block("http-native", identity)]);
    expect(notified).not.toHaveBeenCalled();
    expect(store.getSnapshot()).toMatchObject({ items: [], cursor: "cursor-7" });
    const next = store.dispatch({
      ...base,
      seq: 8,
      cursor: "cursor-8",
      type: "text-delta",
      payload: {
        itemId: "delayed-live-preview",
        offset: 128,
        text: "late continuation",
        block_identity: identity,
      },
    });
    expect(next).toMatchObject({ items: [], cursor: "cursor-8" });
    expect(next.resyncRequired).toBeUndefined();
    unsubscribe();
  });

  it("does not give an explicitly unproved preview a place in history", () => {
    const store = createConversationStore<Live>("session");
    const noProof = block("unproved-preview", blockIdentity(), {
      ephemeral: true,
      block_identity: null,
    });
    const native = { ...noProof, id: "native-without-proof", ephemeral: false };
    const initial = snapshot();
    store.dispatch({ ...initial, payload: { ...initial.payload, items: [noProof, native] } });
    const unproved = (seq: number): SessionStreamEvent<Live> => ({
      ...base,
      seq,
      cursor: `cursor-${seq}`,
      type: "text-delta",
      payload: { itemId: noProof.id, text: "unproven", offset: 30, block_identity: null },
    });
    store.dispatch(unproved(8));
    store.dispatch({ ...unproved(9), type: "item-upsert", payload: noProof });
    expect(store.getSnapshot()).toMatchObject({ items: [native], cursor: "cursor-9" });
    expect(store.getSnapshot().resyncRequired).toBeUndefined();
    store.dispatch(delta(10, "old server and terminal", 0));
    expect(store.getSnapshot().items).toMatchObject([native, { id: "reply" }]);
  });

  it("orders proven neighboring blocks without moving unrelated records", () => {
    const first = block("text-0", blockIdentity(0));
    const second = block("tool-1", blockIdentity(1, { kind: "tool-use" }));
    const third = block("text-2", blockIdentity(2));
    const anotherMessage = block("separate-message", blockIdentity(0, { message: "C".repeat(22) }));
    const laterTurn = block("separate-turn", blockIdentity(4), { turn_id: "next-turn" });
    const olderTurn = block("older-turn", blockIdentity(3));
    const rows = mergeConversationItems(
      [],
      [third, first, second, anotherMessage, laterTurn, olderTurn],
    );
    expect(rows).toEqual([first, second, third, anotherMessage, laterTurn, olderTurn]);
    expect(duplicateConversationBlocks(rows)).toBe(0);
    expect(duplicateConversationBlocks([first, { ...first, id: "different-wire-id" }])).toBe(1);
  });

  it("replaces a preview across a history page boundary while preserving raw pagination", () => {
    const identity = blockIdentity(1, { kind: "tool-use" });
    const preview = block("live-tool", identity, { ephemeral: true, tool_status: "running" });
    const native = block("history-tool", identity, { tool_status: "completed" });
    const before = block("before", blockIdentity(0));
    const after = block("after", blockIdentity(2));
    expect(mergeOrderedPersistedHistory([before, preview, after], [native], "older")).toEqual([
      before,
      native,
      after,
    ]);
    expect(
      mergeNativeCoverage([before, native, after], {
        items: [preview],
        authoritativeTurnIds: ["turn"],
        removedTurnIds: [],
      }),
    ).toEqual([native]);
    expect(
      mergeLatestPage(
        { events: [before, preview, after], next_cursor: "earlier", warnings: [] },
        { events: [native, after], next_cursor: "replacement", warnings: [] },
      ),
    ).toEqual({ events: [before, native, after], next_cursor: "earlier", warnings: [] });
  });

  it("drops earlier block state at a native cache generation change", () => {
    const old = block("reused-id", blockIdentity());
    const next = block("reused-id", blockIdentity(1, { scope: "C".repeat(22) }), {
      content: "New transcript",
    });
    const store = createConversationStore<Live>("session");
    const initial = snapshot();
    store.dispatch({ ...initial, payload: { ...initial.payload, items: [old] } });
    const replacement = snapshot(8);
    store.dispatch({
      ...replacement,
      payload: { ...replacement.payload, items: [next], historyCacheEpoch: "replacement" },
    });
    store.dispatch({
      ...initial,
      payload: { ...initial.payload, items: [{ ...old, ephemeral: true }] },
    });
    expect(store.getSnapshot().items).toEqual([next]);
    expect(store.getSnapshot().settledBlocks?.size).toBe(1);
  });

  it("does not let older pagination or an out-of-order latest read retire a current preview", () => {
    const active = blockIdentity(0, { scope: "C".repeat(22) });
    const confirmed = block("current-file-row", active);
    const preview = block("current-file-preview", { ...active, index: 1 }, { ephemeral: true });
    const older = block("older-file-row", blockIdentity());
    const pagination = createHistoryPagination();
    recordLatestHistoryPage(
      pagination,
      { events: [confirmed], next_cursor: "older", warnings: [] },
      5,
    );
    const earlier = { events: [older], warnings: [] };
    const ticket = beginHistoryPagination(pagination, "older")!;
    expect(applyHistoryPagination(pagination, ticket, earlier)).toBe(true);
    recordLatestHistoryPage(pagination, earlier, 4);
    // A refresh overtaken by live delivery may still contribute raw pagination.
    recordLatestHistoryPage(pagination, earlier, 6, false);
    const coverage = {
      items: [preview],
      authoritativeTurnIds: [],
      removedTurnIds: [],
      historyPagination: pagination,
    };
    expect(mergeNativeCoverage([older, confirmed], coverage)).toEqual([older, confirmed, preview]);
  });
});

describe("conversation event state", () => {
  it("applies Unicode deltas to a stable item without changing the control revision", () => {
    const first = reduceSessionStreamEvent(initial(), delta(8, "🙂", 0));
    const second = reduceSessionStreamEvent(first, delta(9, "好", 2));
    expect(second.items).toMatchObject([{ id: "reply", content: "🙂好", turn_id: "turn" }]);
    expect(second.live?.revision).toBe(2);
    const complete: ConversationItem = {
      ...second.items[0],
      message_phase: "final_answer",
    };
    const final = reduceSessionStreamEvent(second, {
      ...base,
      seq: 10,
      cursor: "cursor-10",
      type: "item-upsert",
      payload: complete,
    });
    expect(final.items).toEqual([complete]);
  });

  it("does not advance the acknowledged cursor across missing or conflicting text", () => {
    const first = reduceSessionStreamEvent(initial(), delta(8, "a", 0));
    const gap = reduceSessionStreamEvent(first, delta(10, "c", 2));
    expect(gap).toMatchObject({ seq: 8, cursor: "cursor-8", resyncRequired: "sequence-gap" });
    expect(reduceSessionStreamEvent(gap, delta(9, "b", 1))).toBe(gap);
    const conflict = reduceSessionStreamEvent(first, delta(9, "x", 0));
    expect(conflict).toMatchObject({ seq: 8, resyncRequired: "text-offset-conflict" });
    expect(reduceSessionStreamEvent(first, delta(9, "b", 3)).resyncRequired).toBe(
      "text-offset-gap",
    );
  });

  it("ignores duplicates, previous sessions and a retired runtime epoch", () => {
    const first = reduceSessionStreamEvent(initial(), delta(8, "hello", 0));
    expect(reduceSessionStreamEvent(first, delta(8, "hello", 0))).toBe(first);
    expect(reduceSessionStreamEvent(first, { ...delta(9, "!", 5), sessionId: "other" })).toBe(
      first,
    );
    const reset = reduceSessionStreamEvent(first, {
      ...snapshot(0),
      epoch: "next",
      runtimeBootId: "new",
    });
    expect(reset.items).toEqual([]);
    expect(reduceSessionStreamEvent(reset, snapshot(100))).toBe(reset);
  });

  it("accepts an authoritative resync and de-duplicates overlapping replay by identity", () => {
    const first = reduceSessionStreamEvent(initial(), delta(8, "hello", 0));
    const overlapping = reduceSessionStreamEvent(first, delta(9, "lo!", 3));
    expect(overlapping.items[0].content).toBe("hello!");
    const gap = reduceSessionStreamEvent(overlapping, delta(12, "x", 6));
    const restored = reduceSessionStreamEvent(gap, {
      ...snapshot(12),
      payload: {
        live: { sessionId: "session", status: "idle", revision: 4 },
        items: overlapping.items,
      },
    });
    expect(restored.resyncRequired).toBeUndefined();
    const duplicateText = { ...restored.items[0], id: "another-reply" };
    expect(mergeConversationItems(restored.items, [duplicateText])).toHaveLength(2);
  });

  it("publishes only applied state and clears subscription state on reset", () => {
    const store = createConversationStore<Live>("session");
    const notify = vi.fn();
    const unsubscribe = store.subscribe(notify);
    store.dispatch(snapshot());
    store.dispatch(delta(8, "hello", 0));
    store.dispatch(delta(8, "hello", 0));
    expect(notify).toHaveBeenCalledTimes(2);
    store.reset("next-session");
    expect(store.getSnapshot()).toMatchObject({ sessionId: "next-session", seq: -1, items: [] });
    unsubscribe();
    store.reset();
    expect(notify).toHaveBeenCalledTimes(3);
  });

  it("replaces a control fence without advancing delivery or discarding streamed content", () => {
    const store = createConversationStore<Live>("session");
    store.dispatch({
      ...snapshot(),
      payload: {
        live: {
          sessionId: "session",
          status: "outcome-unknown",
          reason: "control-outcome-unconfirmed",
          revision: 2,
        },
      },
    });
    store.dispatch(delta(8, "answer", 0));
    store.dispatch({
      ...base,
      seq: 9,
      cursor: "cursor-9",
      type: "text-delta",
      payload: { text: "streaming", offset: 0 },
    });
    const before = store.getSnapshot();
    const live = { sessionId: "session", status: "idle", revision: 6 };
    const replaced = store.replaceLive(live);
    expect(replaced).toEqual({ ...before, live });
    expect(replaced.live).not.toHaveProperty("reason");
    expect(replaced.items).toBe(before.items);
    expect(replaced.streamText).toBe("streaming");
    const next = store.dispatch(delta(10, "!", 6));
    expect(next.live?.status).toBe("idle");
    expect(next.items[0].content).toBe("answer!");
  });

  it("retains explicit ephemeral identity until an authoritative replacement", () => {
    const first = reduceSessionStreamEvent(initial(), {
      ...base,
      seq: 8,
      cursor: "cursor-8",
      type: "text-delta",
      payload: { itemId: "temporary", turnId: "turn", text: "same", offset: 0, ephemeral: true },
    });
    expect(first.items[0].ephemeral).toBe(true);
    const replacement = { ...first.items[0], id: "native", ephemeral: false };
    const restored = reduceSessionStreamEvent(first, {
      ...snapshot(9),
      payload: { live: first.live!, items: [replacement], replaceItems: true },
    });
    expect(restored.items).toEqual([replacement]);
  });
});

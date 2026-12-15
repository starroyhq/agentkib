// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ClaudeSubagentState } from "../../../packages/backend/src/agents/claude/claude-subagent-state";

const ms = (second: number) => Date.UTC(2026, 0, 1, 0, 0, second, 123);
const iso = (second: number) => new Date(ms(second)).toISOString();
const first = "toolu_first";
const second = "toolu_second";
let state: ClaudeSubagentState;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(ms(10));
  state = new ClaudeSubagentState();
  state.observe(
    {
      type: "assistant",
      message: {
        content: [first, second].map((id) => ({ type: "tool_use", name: "Agent", id, input: {} })),
      },
    },
    true,
  );
});
afterEach(() => {
  vi.useRealTimers();
});

function stream(parent: string, event: object) {
  state.observe(
    { type: "stream_event", parent_tool_use_id: parent, timestamp: iso(1), event },
    true,
  );
}

function start(parent: string, id: string) {
  stream(parent, { type: "message_start", message: { role: "assistant", id } });
}

function delta(parent: string, text: string, index?: number) {
  stream(parent, { type: "content_block_delta", index, delta: { type: "text_delta", text } });
}

function confirm(parent: string, id: string | undefined, uuid: string, text: string, extra = {}) {
  state.observe(
    {
      type: "assistant",
      parent_tool_use_id: parent,
      uuid,
      message: { id, role: "assistant", content: [{ type: "text", text }] },
      ...extra,
    },
    true,
  );
}

it("fixes an anonymous preview at the first nonempty delta, not at a frame timestamp or refresh", () => {
  delta(first, "");
  expect(state.events(first)).toEqual([]);
  delta(first, "a");
  const preview = state.events(first)![0]!;
  expect(preview).toMatchObject({ content: "a", timestamp: iso(10) });
  vi.setSystemTime(ms(12));
  delta(first, "b");
  expect(state.events(first)).toMatchObject([
    { id: preview.id, content: "ab", timestamp: iso(10) },
  ]);
  vi.setSystemTime(ms(14));
  confirm(first, undefined, "final", "ab");
  expect(state.events(first)).toMatchObject([{ id: "final", content: "ab", timestamp: iso(14) }]);
});

it("keeps the first child clock through a checkpoint and confirmation, then accepts one native correction", () => {
  start(first, "msg_one");
  stream(first, {
    type: "content_block_start",
    index: 0,
    content_block: { type: "text", text: "x" },
  });
  const saved = state.checkpoint();
  vi.setSystemTime(ms(14));
  start(first, "msg_other");
  state.restore(saved);
  delta(first, "y", 0);
  confirm(first, "msg_one", "final", "xy", { apiBlockIndex: 0 });
  expect(state.events(first)).toMatchObject([{ content: "xy", timestamp: iso(10) }]);
  expect(state.events(first)![0]).not.toHaveProperty("ephemeral");
  vi.setSystemTime(ms(16));
  for (const timestamp of [iso(2), null, "invalid", 1e20, iso(30), iso(4)]) {
    confirm(first, "msg_one", "final", "xy", { timestamp, apiBlockIndex: 0 });
    expect(state.events(first)).toMatchObject([{ content: "xy", timestamp: iso(2) }]);
  }
});

it("scopes identical message IDs to the child and keeps an unrelated confirmation separate", () => {
  start(first, "msg_same");
  delta(first, "same", 0);
  vi.setSystemTime(ms(11));
  start(second, "msg_same");
  delta(second, "same", 0);
  vi.setSystemTime(ms(12));
  confirm(first, "msg_different", "other", "same", { apiBlockIndex: 0 });
  vi.setSystemTime(ms(13));
  confirm(second, "msg_same", "final", "same", { apiBlockIndex: 0 });
  confirm(first, "msg_same", "final", "same", { apiBlockIndex: 0 });
  expect(state.events(first)).toMatchObject([
    { content: "same", timestamp: iso(10) },
    { id: "other", content: "same", timestamp: iso(12) },
  ]);
  expect(state.events(second)).toMatchObject([{ content: "same", timestamp: iso(11) }]);
});

it.each([false, true])(
  "keeps block positions and call time for a mixed native row (preview=%s)",
  (preview) => {
    if (preview) {
      start(first, "msg_mixed");
      delta(first, "before", 0);
      delta(first, "after", 2);
    }
    const [head, tail] = state.events(first)!;
    state.observe(
      {
        type: "assistant",
        parent_tool_use_id: first,
        uuid: "row",
        timestamp: iso(4),
        message: {
          id: "msg_mixed",
          role: "assistant",
          content: [
            { type: "text", text: "before" },
            { type: "tool_use", id: "toolu_call", name: "Read", input: {} },
            { type: "text", text: "after" },
          ],
        },
      },
      true,
    );
    state.observe(
      {
        type: "user",
        parent_tool_use_id: first,
        timestamp: iso(9),
        message: { content: [{ type: "tool_result", tool_use_id: "toolu_call" }] },
      },
      true,
    );
    expect(state.events(first)).toMatchObject([
      { id: head?.id ?? "row", content: "before", timestamp: iso(4) },
      { id: "toolu_call", tool_status: "completed", timestamp: iso(4) },
      { id: tail?.id ?? "row:text:2", content: "after", timestamp: iso(4) },
    ]);
  },
);

it("does not take a different message's address or clock on an alias collision", () => {
  confirm(first, "msg_a", "a", "original", { apiBlockIndex: 0 });
  vi.setSystemTime(ms(11));
  confirm(first, "msg_b", "b", "another", { apiBlockIndex: 0 });
  vi.setSystemTime(ms(12));
  confirm(first, "msg_a", "b", "conflict", { apiBlockIndex: 0, timestamp: iso(1) });
  expect(state.events(first)).toMatchObject([
    { id: "a", content: "original", timestamp: iso(10) },
    { id: "b", content: "another", timestamp: iso(11) },
  ]);
});

it("keeps each block at its first address even when its confirmation arrives out of order", () => {
  start(first, "msg_blocks");
  delta(first, "a", 0);
  vi.setSystemTime(ms(11));
  delta(first, "b", 2);
  vi.setSystemTime(ms(12));
  delta(first, "c", 0);
  const previews = state.events(first)!;
  expect(previews).toMatchObject([
    { content: "ac", timestamp: iso(10) },
    { content: "b", timestamp: iso(11) },
  ]);
  confirm(first, "msg_blocks", "final-b", "b", { apiBlockIndex: 2 });
  confirm(first, "msg_blocks", "final-a", "ac", { apiBlockIndex: 0 });
  expect(state.events(first)).toMatchObject([
    { id: previews[0]!.id, content: "ac", timestamp: iso(10) },
    { id: previews[1]!.id, content: "b", timestamp: iso(11) },
  ]);
});

it("retains confirmed text if a second full body conflicts at the same address", () => {
  confirm(first, "msg_one", "a", "first", { apiBlockIndex: 0 });
  vi.setSystemTime(ms(12));
  confirm(first, "msg_one", "a", "different", { apiBlockIndex: 0, timestamp: iso(1) });
  expect(state.events(first)).toMatchObject([{ id: "a", content: "first", timestamp: iso(10) }]);
});

it.each([false, true])(
  "keeps a confirmed row in place when block evidence agrees with its position (head=%s)",
  (withHead) => {
    if (withHead) confirm(first, "msg_blocks", "head", "head", { apiBlockIndex: 0 });
    confirm(first, "msg_blocks", "tail", "tail", { timestamp: iso(2) });
    confirm(first, "msg_other", "other", "other", { apiBlockIndex: 0, timestamp: iso(3) });
    const expected = [...(withHead ? ["head"] : []), "tail", "other"];
    expect(state.events(first)?.map((row) => row.id)).toEqual(expected);

    confirm(first, "msg_blocks", "tail", "tail", { apiBlockIndex: 2, timestamp: iso(2) });

    expect(state.events(first)?.map((row) => row.id)).toEqual(expected);
    expect(state.events(first)?.find((row) => row.id === "tail")?.timestamp).toBe(iso(2));
  },
);

it("uses a later smaller block to move the confirmed row just past that anchor", () => {
  confirm(first, "msg_blocks", "tail", "tail");
  confirm(first, "msg_other", "before", "before", { apiBlockIndex: 0 });
  confirm(first, "msg_blocks", "head", "head", { apiBlockIndex: 0 });
  confirm(first, "msg_other", "after", "after", { apiBlockIndex: 1 });
  confirm(first, "msg_blocks", "tail", "tail", { apiBlockIndex: 2 });
  expect(state.events(first)?.map((row) => row.id)).toEqual(["before", "head", "tail", "after"]);
});

it("does not invent a live observation for an untimed replay", () => {
  confirm(first, "msg_old", "old", "restored", { isReplay: true, timestamp: 1e20 });
  confirm(first, "msg_new", "new", "now");
  expect(state.events(first)).toMatchObject([
    { id: "old", timestamp: null },
    { id: "new", timestamp: iso(10) },
  ]);
});

it.each([false, true])(
  "waits for explicit block evidence before binding a singleton to a preview (head preview=%s)",
  (headPreview) => {
    start(first, "msg_blocks");
    delta(first, "tail", 2);
    const tail = state.events(first)![0]!.id;
    vi.setSystemTime(ms(12));
    if (headPreview) delta(first, "head", 0);
    const head = headPreview ? state.events(first)![0]!.id : "head";
    vi.setSystemTime(ms(15));
    confirm(first, "msg_blocks", "head", "head");
    expect(state.events(first)).toMatchObject([
      ...(headPreview ? [{ id: head, content: "head", timestamp: iso(12), ephemeral: true }] : []),
      { id: tail, content: "tail", timestamp: iso(10), ephemeral: true },
      { id: "head", content: "head", timestamp: iso(15) },
    ]);
    confirm(first, "msg_blocks", "head", "head", { apiBlockIndex: 0, timestamp: iso(3) });
    confirm(first, "msg_blocks", "tail", "tail", { apiBlockIndex: 2, timestamp: iso(4) });
    expect(state.events(first)).toMatchObject([
      { id: head, content: "head", timestamp: iso(3) },
      { id: tail, content: "tail", timestamp: iso(4) },
    ]);
    for (const row of state.events(first)!) expect(row).not.toHaveProperty("ephemeral");
  },
);

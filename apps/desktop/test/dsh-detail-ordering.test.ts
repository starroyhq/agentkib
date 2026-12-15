// @vitest-environment node
// Synthetic characterization only. No CLI, user sessions, sockets or service discovery.
import { EventEmitter } from "node:events";
import { mkdirSync, realpathSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import {
  mergeConversationItems,
  mergeOrderedPersistedHistory,
  removePersistedOverlays,
  mergeNativeCoverage,
  createHistoryPagination,
  beginHistoryPagination,
  applyHistoryPagination,
  normalizeHistoryPage,
  recordLatestHistoryPage,
  historyPaginationCursor,
  type NativeCoverage,
} from "@agentkib/conversation-state";
import { readLocalDshHistory } from "../../../packages/backend/src/agents/dsh/dsh-local-history";
import { dshWorkerDispatchProof } from "../../../packages/backend/src/agents/dsh/worker-dispatch-proof";
import { workerDispatchProof } from "../../../packages/backend/src/orchestration/worker-dispatch-proof";
import {
  DshBridge,
  type DshBridgeOptions,
  dshConversationEvents,
} from "../../../packages/backend/src/agents/dsh/dsh-bridge";
import { createBridge } from "../../../packages/dsh-bridge-plugin/bridge.js";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  SessionTranscript,
  type SessionTranscriptProps,
} from "../../../packages/session-ui/src/session-transcript";

function renderTranscript(events: SessionTranscriptProps["events"], streamText?: string) {
  const html = renderToStaticMarkup(
    createElement(SessionTranscript, {
      events,
      locale: "zh-CN",
      earlierLabel: "older",
      streamText,
      labels: {
        process: "process",
        tools: "tools",
        failed: "failed",
        attachments: "files",
        truncated: "truncated",
        unknownTool: "tool",
      },
    }),
  );
  return {
    roles: Array.from(html.matchAll(/data-message-role="([^"]+)"/g), (m) => m[1]),
    clocks: Array.from(html.matchAll(/<time dateTime="([^"]+)"/gi), (m) => m[1]),
  };
}
const sid = "00000000-0000-4000-8000-000000000001";
const ms = (sec: number) => Date.UTC(2026, 0, 1, 0, 0, sec, 123);
const iso = (sec: number) => new Date(ms(sec)).toISOString();
const encode = (rows: object[]) => rows.map((row) => JSON.stringify(row) + "\n").join("");

const traces = [
  { seq: 1, time: ms(1), type: "turn/start", data: { turn: 1 } },
  { seq: 2, time: ms(5), type: "user/message", data: { source: { kind: "user" }, content: "ask" } },
  { seq: 3, time: ms(2), type: "tool/call", data: { turn: 1, callId: "x", name: "Read" } },
  {
    seq: 4,
    time: ms(4),
    type: "assistant/message",
    data: { turn: 1, message: { content: "between" } },
  },
  {
    seq: 5,
    time: ms(9),
    type: "tool/result",
    data: { turn: 1, message: { toolCallId: "x", content: "ok" } },
  },
  { seq: 6, type: "assistant/message", data: { turn: 1, message: { content: "last" } } },
  { seq: 7, time: ms(10), type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
];
const header = { type: "session", version: 4, id: sid, cwd: "/synthetic", createdAt: ms(0) };
const forClient = (items: ReturnType<typeof dshConversationEvents>) =>
  items.map((e) => ({
    ...e,
    timestamp: e.timestamp ?? undefined,
    content: e.content ?? undefined,
    tool_name: e.tool_name ?? undefined,
    tool_status: e.tool_status ?? undefined,
  }));

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function fixture(events: object[], source: "managed" | "external" | "offline" = "external") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dsh-detail-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const catalog = join(root, "dsh-bridge");
  mkdirSync(catalog);
  writeFileSync(
    join(catalog, "sessions-v1.json"),
    JSON.stringify({
      version: 1,
      sessions: [
        {
          id: sid,
          cwd: header.cwd,
          title: null,
          updatedAt: null,
          parentSessionId: null,
          origin: null,
        },
      ],
    }),
  );
  const ctx = Object.assign(new EventEmitter(), {
    sessionQuery: { observeSession: async () => ({ events, cursor: events.length, header }) },
    appExit: vi.fn(),
  });
  const plugin = createBridge(ctx, {
    roots: [],
    managed: source === "managed" ? { home: root } : undefined,
    stdin: new EventEmitter(),
    dshVersion: "0.2.2-rc.5",
  });
  cleanup.push(() => plugin.close());
  if (source === "offline")
    writeFileSync(
      join(root, "session.v4.jsonl.zstd"),
      zstdCompressSync(Buffer.from(encode([header, ...events]))),
    );
  const read = vi.fn<NonNullable<DshBridgeOptions["localHistory"]>>(
    async (id, _cwd, before, limit) =>
      source === "offline"
        ? readLocalDshHistory(root, id, before, limit)
        : plugin.run({ type: "history", sessionId: id, limit, before }),
  );
  const bridge = new DshBridge({
    dataDir: root,
    bootId: "test",
    pluginDirectory: root,
    sessionId: (id) => id,
    workspaceFor: (cwd) => ({ id: "workspace", path: cwd }),
    sessionsChanged: () => undefined,
    publish: () => undefined,
    localHistory: read,
  });
  cleanup.push(() => bridge.close());
  const query = async (limit: number, cursor: string | null = null) => {
    const page = await bridge.events(sid, cursor, limit);
    return {
      events: forClient(page.events),
      next_cursor: page.next_cursor ?? undefined,
      warnings: page.warnings,
    };
  };
  return { query, read, plugin, ctx };
}

it.each(["external", "managed", "offline"] as const)(
  "keeps the DSH call position and clock across split %s history",
  async (source) => {
    const { query, plugin, ctx } = fixture(traces, source);
    const full = await query(100);
    expect(full.events.map((e) => [e.content, e.timestamp, e.tool_name])).toEqual([
      ["ask", iso(5), undefined],
      ["ok", iso(2), "Read"],
      ["between", iso(4), undefined],
      ["last", undefined, undefined],
    ]);
    const latest = await query(4);
    expect(latest.next_cursor).toBe("dsh-v1:4");
    const earlier = await query(4, latest.next_cursor);
    const merge = mergeConversationItems(
      mergeOrderedPersistedHistory(latest.events, earlier.events, "older"),
      removePersistedOverlays(latest.events, earlier.events),
    );
    expect(merge).toEqual(full.events);
    if (source !== "offline") {
      const agent = { id: sid };
      ctx.emit("agent/status", { agent, status: "running" });
      ctx.emit("session/event", agent, traces[0]);
      ctx.emit("agent/assistant-stream", {
        agent,
        frame: { type: "chunk", time: ms(3), chunk: { type: "text-delta", text: "draft" } },
      });
      const state = plugin.states.get(sid);
      expect(state).toMatchObject({ turn: 1, cursor: 1, streamText: "draft" });
      expect(renderTranscript([], state.streamText)).toEqual({ roles: ["assistant"], clocks: [] });
    }
  },
);

it.each(["external", "offline"] as const)(
  "merges a 100-row %s native snapshot with 50-row pages at the two call positions",
  async (source) => {
    // 103 records. The 100-row snapshot starts on the second tool call.
    const events: object[] = [
      traces[0],
      { ...traces[1], time: ms(2) },
      { ...traces[2], time: ms(3) },
      { seq: 4, time: ms(4), type: "tool/call", data: { turn: 1, callId: "y", name: "List" } },
      traces[4],
      {
        seq: 6,
        time: ms(10),
        type: "tool/result",
        data: { turn: 1, message: { toolCallId: "y", content: "done" } },
      },
      { ...traces[6], time: ms(11) },
    ];
    for (let turn = 2; turn <= 25; turn++) {
      const start = events.length + 1;
      events.push(
        { seq: start, time: ms(start + 11), type: "turn/start", data: { turn } },
        {
          seq: start + 1,
          time: ms(start + 12),
          type: "user/message",
          data: { source: { kind: "user" }, content: "next" },
        },
        {
          seq: start + 2,
          time: ms(start + 13),
          type: "assistant/message",
          data: { turn, message: { content: "ok" } },
        },
        {
          seq: start + 3,
          time: ms(start + 14),
          type: "turn/end",
          data: { turn, reason: { kind: "completed" } },
        },
      );
    }
    const { query } = fixture(events, source);
    const input = await query(100, "dsh-v1:8");
    const stream = await query(100);
    const pagination = createHistoryPagination();
    const coverage: NativeCoverage = {
      items: stream.events,
      removedTurnIds: [],
      authoritativeTurnIds: [],
      preserveItemsOutsideCoverage: true,
      historyPagination: pagination,
    };
    const first = normalizeHistoryPage(coverage, await query(50));
    let cursor = recordLatestHistoryPage(pagination, first);
    let rows = mergeNativeCoverage(first.events, coverage);
    const cursors = [];
    while (cursor) {
      cursors.push(cursor);
      const ticket = beginHistoryPagination(pagination, cursor)!;
      const page = normalizeHistoryPage(coverage, await query(50, cursor));
      expect(applyHistoryPagination(pagination, ticket, page)).toBe(true);
      rows = mergeNativeCoverage(
        mergeConversationItems(
          mergeOrderedPersistedHistory(
            rows,
            page.events,
            "older",
            true,
            ticket.beforeItemIds,
            ticket.afterItemIds,
          ),
          removePersistedOverlays(rows, page.events, true),
        ),
        coverage,
      );
      cursor = historyPaginationCursor(pagination);
    }
    expect(cursors).toEqual(["dsh-v1:54", "dsh-v1:4"]);
    expect(rows).toHaveLength(51);
    expect(rows.slice(0, 3)).toEqual(input.events);
    expect(rows[1]).toMatchObject({
      tool_name: "Read",
      timestamp: iso(3),
      tool_status: "completed",
      content: "ok",
    });
    expect(rows[2]).toMatchObject({
      tool_name: "List",
      timestamp: iso(4),
      tool_status: "completed",
      content: "done",
    });
    expect(renderTranscript(rows.slice(0, 3))).toEqual({
      roles: ["user", "assistant"],
      clocks: [iso(2)],
    });
  },
);

const call = (seq: number, turn = 1, callId = "x") => ({
  seq,
  time: ms(seq),
  kind: "tool-call" as const,
  turn,
  callId,
  name: "Read",
});
const result = (seq: number, turn = 1, callId = "x") => ({
  seq,
  time: ms(seq),
  kind: "tool-result" as const,
  turn,
  callId,
  preview: "out-" + seq,
  isError: false,
  truncated: false,
});
it("keeps two reuses of one DSH call ID separate when the first result arrives last", () => {
  const rows = dshConversationEvents([call(1), call(2, 2), result(3, 2), result(4, 1)]);
  expect(rows.map((row) => [row.turn_id, row.content, row.timestamp])).toEqual([
    ["dsh-turn-1", "out-4", iso(1)],
    ["dsh-turn-2", "out-3", iso(2)],
  ]);
  expect(new Set(rows.map((row) => row.id)).size).toBe(2);
});
it.each(
  [
    [call(1), call(2), result(3)],
    [call(1), result(2), result(3)],
    [call(1, 1, ""), result(2, 1, "")],
    [call(1, 1, " "), result(2, 1, " ")],
    [call(1, 0), result(2, 0)],
    [call(1, NaN), result(2, NaN)],
    [call(1), result(2, 2)],
    [result(1), call(2)],
  ].map((records) => ({ records })),
)("preserves ambiguous tool records independently (%#)", ({ records }) => {
  const rows = dshConversationEvents(records);
  expect(rows).toHaveLength(records.length);
  expect(new Set(rows.map((row) => row.id)).size).toBe(records.length);
  for (const row of rows) {
    if (row.tool_name) expect(row).toMatchObject({ content: null, tool_status: "running" });
    else expect(row.timestamp).toBeNull();
  }
});
it("isolates out-of-range DSH dates without losing neighboring messages", () => {
  const message = (seq: number, time: number) => ({
    kind: "assistant" as const,
    seq,
    turn: 1,
    text: "ok",
    truncated: false,
    interrupted: false,
    time,
  });
  const rows = dshConversationEvents([message(1, ms(5)), message(2, 1e20), message(3, ms(2))]);
  expect(rows.map((row) => row.timestamp)).toEqual([iso(5), null, iso(2)]);
});
it("does not treat a result on the far side of an unresolved gap as a call overlap", async () => {
  const { query } = fixture(traces.slice(0, 5));
  const prior = await query(1, "dsh-v1:4");
  const latest = await query(1);
  expect(latest.events[0]).toMatchObject({ content: "ok", tool_status: "completed" });
  expect(latest.events[0]?.timestamp).toBeUndefined();
  const pagination = createHistoryPagination();
  recordLatestHistoryPage(pagination, prior);
  expect(recordLatestHistoryPage(pagination, latest)).toBe("dsh-v1:5");
  expect((await query(1, latest.next_cursor)).events[0]?.content).toBe("between");
});

it("coalesces a repeated result at one native position even when input is reversed", () => {
  const end = result(2);
  expect(dshConversationEvents([end, call(1), { ...end }])).toMatchObject([
    { tool_name: "Read", content: "out-2", timestamp: iso(1), tool_status: "completed" },
  ]);
});

it.each(["session", "generation", "history revision", "anchor", "unavailable"])(
  "keeps orphan output and the real cursor when the overlap has a different %s",
  async (change) => {
    const { read, query } = fixture([]);
    const output = result(2);
    const page = {
      sessionId: sid,
      cwd: header.cwd,
      createdAt: ms(0),
      cursor: 2,
      records: [output],
      nextBefore: 2,
    };
    read.mockResolvedValueOnce(page).mockResolvedValueOnce(
      change === "unavailable"
        ? null
        : {
            ...page,
            ...(change === "session" && { sessionId: "elsewhere" }),
            ...(change === "generation" && { createdAt: ms(7) }),
            ...(change === "history revision" && { cursor: 3 }),
            records: [call(1), change === "anchor" ? { ...output, preview: "other" } : output],
            nextBefore: null,
          },
    );
    const loaded = await query(1);
    expect(read).toHaveBeenCalledTimes(2);
    expect(loaded.next_cursor).toBe("dsh-v1:2");
    expect(loaded.events).toMatchObject([
      { id: "dsh:2", content: "out-2", timestamp: undefined, tool_name: undefined },
    ]);
  },
);

it("preserves a known call clock through missing and conflicting observations within one source", async () => {
  const { read, query } = fixture([]);
  const sample = (time: number | null, createdAt = ms(0)) => ({
    sessionId: sid,
    cwd: header.cwd,
    createdAt,
    cursor: 2,
    records: [{ ...call(1), time }, result(2)],
    nextBefore: null,
  });
  read
    .mockResolvedValueOnce(sample(ms(1)))
    .mockResolvedValueOnce(sample(null))
    .mockResolvedValueOnce(sample(ms(2)))
    .mockResolvedValueOnce(sample(1e20))
    .mockResolvedValueOnce(sample(null, ms(10)));
  for (let i = 0; i < 4; i++) expect((await query(50)).events[0]?.timestamp).toBe(iso(1));
  expect((await query(50)).events[0]?.timestamp).toBeUndefined();
});

it("does not re-read a full local log or probe a complete tool turn", async () => {
  const local = fixture(traces, "offline");
  await local.query(4);
  expect(local.read).toHaveBeenCalledTimes(1);
  const other = fixture([
    { seq: 0, type: "assistant/message", data: { turn: 2, message: { content: "pre" } } },
    ...traces,
  ]);
  await other.query(7);
  expect(other.read).toHaveBeenCalledTimes(1);
});

it("leaves the middle page open when only the tool result is in a gap", async () => {
  const { query } = fixture(traces);
  const older = await query(1, "dsh-v1:4");
  const latest = await query(2);
  const state = createHistoryPagination();
  recordLatestHistoryPage(state, older);
  const first = recordLatestHistoryPage(state, latest);
  const ticket = beginHistoryPagination(state, first)!;
  const gap = await query(1, first);
  expect(gap.events[0]?.content).toBe("ok");
  expect(applyHistoryPagination(state, ticket, gap)).toBe(true);
  expect(historyPaginationCursor(state)).toBe("dsh-v1:5");
  expect((await query(1, historyPaginationCursor(state))).events[0]?.content).toBe("between");
});

it.each(["external", "offline"] as const)(
  "requires coverage of both ends of a %s turn before accepting a worker result",
  async (source) => {
    const body = JSON.stringify({ requestId: sid, operation: "queue-add" });
    const output = (seq: number, content: string) => ({
      seq,
      time: ms(seq),
      type: "tool/result",
      data: { turn: 1, message: { toolCallId: "x", content } },
    });
    const send = (seq: number) => ({
      seq,
      time: ms(seq),
      type: "tool/call",
      data: { turn: 1, callId: "x", name: "worker_send" },
    });
    const first = { ...traces[2], seq: 1 };
    const gap = Array.from({ length: 98 }, (_, i) => ({ ...traces[3], seq: i + 2 }));
    const clipped = fixture([first, ...gap, send(100), output(101, body)], source);
    const latest = await clipped.query(1);
    expect(latest.next_cursor).toBe("dsh-v1:101");
    expect(clipped.read).toHaveBeenCalledTimes(source === "offline" ? 1 : 2);
    expect(latest.events).toMatchObject([
      { id: "dsh:101", timestamp: undefined, tool_name: undefined, content: body },
    ]);
    const older = fixture([send(1), output(2, body), output(3, "other")], source);
    const prior = await older.query(2, "dsh-v1:3");
    expect(prior.events.map((r) => r.id)).toEqual(["dsh-tool:1", "dsh:2"]);
    for (const row of [...latest.events, ...prior.events])
      expect(workerDispatchProof({ ...row }, dshWorkerDispatchProof)).toBeUndefined();
  },
);

it("keeps dispatch proof for old and new DSH calls and withholds it for conflicting sources", () => {
  const dispatch = { requestId: sid, operation: "queue-add" };
  const sender = { ...call(1), name: "worker_send" };
  const output = { ...result(3), preview: JSON.stringify(dispatch) };
  const [event] = dshConversationEvents([sender, output]);
  expect(workerDispatchProof({ ...event }, dshWorkerDispatchProof)).toEqual(dispatch);
  expect(workerDispatchProof({ ...event, id: "dsh-tool:x" }, dshWorkerDispatchProof)).toEqual(
    dispatch,
  );
  for (const records of [[sender, call(2), output], [sender, { ...output, turn: 2 }], [output]])
    for (const row of dshConversationEvents(records))
      expect(workerDispatchProof({ ...row }, dshWorkerDispatchProof)).toBeUndefined();
});

it("does not attach one questionnaire to conflicting calls", () => {
  const questionnaire = [
    { id: "q", question: "choose", multiSelect: false, options: [], answer: { selected: ["yes"] } },
  ];
  const ask = { ...call(1), name: "ask_user_question", questionnaire };
  const output = { ...result(3), questionnaire };
  const rows = dshConversationEvents([ask, { ...ask, seq: 2 }, output]);
  expect(rows).toHaveLength(3);
  for (const row of rows) expect(row).not.toHaveProperty("questionnaire");
  expect(rows[2]?.content).toBe("out-3");
});

it("distinguishes a missing turn from the preceding tool turn", () => {
  const missing = {
    seq: 4,
    time: ms(4),
    type: "tool/result",
    data: { message: { toolCallId: "x", content: "separate" } },
  };
  const { query } = fixture([...traces.slice(0, 3), missing]);
  return expect(query(10)).resolves.toMatchObject({
    events: [
      { content: "ask" },
      { tool_name: "Read", tool_status: "running" },
      { content: "separate", tool_name: undefined, timestamp: undefined },
    ],
  });
});

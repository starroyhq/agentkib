// @vitest-environment node
import {
  appendFileSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { dshConversationEvents } from "../../../packages/backend/src/agents/dsh/dsh-bridge";
import {
  projectDshHistory,
  readDshProjectionJump,
} from "../../../packages/backend/src/agents/dsh/dsh-history-projection";
import { readLocalDshHistory } from "../../../packages/backend/src/agents/dsh/dsh-local-history";
import * as writer from "../../../packages/backend/src/agents/dsh/dsh-writer";

const nativeId = "native-session";
const sessionId = "bound-session";
let home: string;
let log: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(tmpdir(), "agentkib-dsh-history-projection-")));
  log = path.join(home, "session.v4.jsonl.zstd");
  vi.spyOn(writer, "dshSessionDirectory").mockImplementation(
    (_id, _cwd, directory) => directory ?? null,
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

function input() {
  return {
    home,
    nativeId,
    cwd: home,
    workspace: home,
    workspaceId: "project",
    secret: "test-host",
  };
}

function save(...events: unknown[]) {
  writeFileSync(log, frames({ type: "session", version: 4, id: nativeId, cwd: home }, ...events));
}

function frames(...events: unknown[]) {
  return zstdCompressSync(
    Buffer.from(events.map((event) => JSON.stringify(event) + "\n").join("")),
  );
}

function user(seq: number, text: string) {
  return { seq, type: "user/message", data: { source: { kind: "user" }, content: text } };
}

function call(seq: number, id: string, name: string, args: unknown) {
  return {
    seq,
    type: "tool/call",
    data: { turn: 1, step: 0, callId: id, name, arguments: JSON.stringify(args) },
  };
}

function done(
  seq: number,
  id: string,
  callSeq: number,
  meta?: unknown,
  isError?: boolean,
  text = "Tool output https://ignored.invalid/not-a-provenance-link",
) {
  return {
    seq,
    type: "tool/result",
    sourceEventSeqs: [callSeq],
    data: {
      turn: 1,
      step: 0,
      meta,
      message: {
        role: "tool",
        id: `result-${id}`,
        toolCallId: id,
        source: { kind: "tool", callId: id },
        content: [{ type: "text", text }],
        isError,
      },
    },
  };
}

async function summary() {
  const page = await projectDshHistory({
    ...input(),
    request: { operation: "history-summary", sessionId },
  });
  if (!("changes" in page) || !("sources" in page))
    throw new Error("Expected both summary sections");
  return page;
}

it("projects early successful file operations and structured web sources before normal page clipping", async () => {
  save(
    { seq: 1, type: "turn/start", data: { turn: 1 } },
    user(2, "first prompt"),
    call(3, "edit", "edit", { file_path: "notes.md" }),
    done(4, "edit", 3, {
      diffs: [{ path: "notes.md", oldText: "same\nold\nsame", newText: "same\nnew\nsame" }],
    }),
    call(5, "write", "write", { file_path: "new.txt", content: "one\ntwo\n" }),
    done(6, "write", 5, { path: path.join(home, "new.txt"), operation: "create", diffs: [] }),
    call(7, "replace", "str_replace_editor", {
      command: "str_replace",
      path: "replace.txt",
      old_str: "before",
      new_str: "after",
    }),
    done(8, "replace", 7, undefined, false, "The file replace.txt has been edited successfully."),
    call(9, "patch", "apply_patch", {
      input: "*** Begin Patch\n*** Add File: patch.txt\n+added\n*** End Patch",
    }),
    done(10, "patch", 9, { diffs: [], stopped: false }),
    call(11, "fetch", "web_fetch", { url: "https://example.test/start" }),
    done(12, "fetch", 11, {
      url: "https://user:password@example.test/final?key=secret#marker",
      statusCode: 200,
    }),
    call(13, "search", "web_search", { queries: ["first query", "second query"] }),
    done(14, "search", 13, { sources: [{ url: "https://example.test/source?q=private" }] }),
    { seq: 15, type: "assistant/message", data: { turn: 1, message: { content: "first reply" } } },
    ...Array.from({ length: 110 }, (_, index) => user(16 + index, "later conversation")),
  );
  const nativeRecent = await readLocalDshHistory(home, nativeId, undefined, 100);
  expect(nativeRecent!.records.some(({ seq }) => seq === 2)).toBe(false);
  const result = await summary();
  expect(result.complete).toBe(true);
  expect(result.changes.total).toBe(4);
  expect(
    result.changes.rows
      .flatMap(({ fileRows }) => fileRows)
      .map(({ path, added, removed }) => [path, added, removed]),
  ).toEqual([
    ["notes.md", 1, 1],
    ["new.txt", 2, 0],
    ["replace.txt", 1, 1],
    ["patch.txt", 1, 0],
  ]);
  expect(result.sources.rows).toMatchObject([
    { kind: "link", url: "https://example.test/final", anchor: { eventId: "dsh-tool:fetch" } },
    { kind: "link", url: "https://example.test/source", anchor: { eventId: "dsh-tool:search" } },
    { kind: "search", title: "first query, second query", anchor: { eventId: "dsh-tool:search" } },
  ]);
  const outline = await projectDshHistory({
    ...input(),
    request: { operation: "history-outline", sessionId },
  });
  expect(outline).toHaveProperty(
    "items.0",
    expect.objectContaining({
      eventId: "dsh:2",
      turnId: "dsh-turn-1",
      userPreview: "first prompt",
      assistantPreview: "first reply",
    }),
  );
});

it("omits rejected, unmatched or incompletely settled changes and read-only editor calls", async () => {
  const diff = { diffs: [{ path: "kept-private.txt", oldText: "before", newText: "after" }] };
  save(
    call(1, "error", "edit", { file_path: "kept-private.txt" }),
    done(2, "error", 1, diff, true),
    call(3, "forged", "edit", { file_path: "kept-private.txt" }),
    done(4, "forged", 1, diff),
    call(5, "incomplete", "apply_patch", {
      input: "*** Begin Patch\n*** Add File: kept-private.txt\n+text\n*** End Patch",
    }),
    done(6, "incomplete", 5, { ...diff, stopped: true }),
    call(7, "pending", "write", { file_path: "kept-private.txt", content: "text" }),
    call(8, "view", "str_replace_editor", { command: "view", path: "kept-private.txt" }),
    done(9, "view", 8, diff),
  );
  const result = await summary();
  expect(result.changes.total).toBe(0);
  expect(result.warnings).toContain("edit-result-unverified");
  expect(result.sources.total).toBe(0);
});

it("jumps by the verified native sequence with the same normal page content and checks the bound source", async () => {
  save(
    { seq: 1, type: "turn/start", data: { turn: 1 } },
    user(2, "earlier question"),
    call(3, "fetch", "web_fetch", { url: "https://example.test/reading" }),
    done(4, "fetch", 3, { url: "https://example.test/reading", statusCode: 200 }),
    user(5, "more"),
  );
  const cursor = (await summary()).sources.rows[0]!.anchor!.pageCursor;
  const params = { ...input(), sessionId, cursor, limit: 3 };
  const ordinary = await readLocalDshHistory(home, nativeId, 5, 3);
  expect((await readDshProjectionJump(params)).events).toEqual(
    dshConversationEvents(ordinary!.records),
  );
  appendFileSync(log, frames(user(6, "newest appended content")));
  expect((await readDshProjectionJump(params)).events).toEqual(
    dshConversationEvents(ordinary!.records),
  );
  await expect(readDshProjectionJump({ ...params, workspaceId: "different" })).rejects.toThrow(
    "history-source-stale",
  );
  await expect(readDshProjectionJump({ ...params, cwd: `${home}/other` })).rejects.toThrow(
    "history-source-stale",
  );

  renameSync(log, `${log}.old`);
  save(
    { seq: 1, type: "turn/start", data: { turn: 1 } },
    user(2, "earlier question"),
    call(3, "fetch", "web_fetch", { url: "https://example.test/reading" }),
    done(4, "fetch", 3, { url: "https://example.test/reading", statusCode: 200 }),
  );
  await expect(readDshProjectionJump(params)).rejects.toThrow("history-source-stale");
});

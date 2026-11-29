import {
  appendFileSync,
  mkdtempSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ClaudeStreamBlocks } from "../../../packages/backend/src/agents/claude/claude-block-identity";
import { SessionPaging } from "../../../packages/backend/src/session-paging";

const directories: string[] = [];
const pagers: SessionPaging[] = [];
afterEach(() => {
  for (const paging of pagers.splice(0)) paging.clear();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const nativeId = "00000000-0000-4000-8000-000000000001";
const messageId = "msg_fixture_synthetic";
const text = { type: "text", text: "Synthetic note" };
const tool = { type: "tool_use", id: "toolu_fixture_use", name: "Read", input: {} };
const encode = (...rows: unknown[]) => rows.map((row) => JSON.stringify(row) + "\n").join("");
const assistant = (uuid: string, block: unknown, index: unknown) => ({
  type: "assistant",
  entrypoint: "sdk-cli",
  sessionId: nativeId,
  uuid,
  apiBlockIndex: index,
  message: { role: "assistant", id: messageId, content: [block] },
});
const uuid = (id: number) => `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`;
const stream = (event: object) => ({ type: "stream_event", event, parent_tool_use_id: null });

function setup(rows: unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), "agentkib-claude-blocks-"));
  directories.push(dir);
  const file = join(dir, "transcript.jsonl");
  writeFileSync(file, encode(...rows));
  const paging = new SessionPaging();
  pagers.push(paging);
  const read = (scope = "fixture", path = file, limit = 20, cursor: string | null = null) =>
    paging.readTranscript(path, cursor, limit, "claude-code", {}, true, scope, undefined, nativeId);
  return { dir, file, paging, read };
}

it("uses the original SDK block index and retains the native row order and legacy IDs", async () => {
  const { paging, read } = setup([
    assistant(uuid(2), tool, 2),
    assistant(uuid(3), text, 1),
    assistant(uuid(4), text, undefined),
  ]);
  const { events } = await read();
  expect(events.map(({ id }) => id)).toEqual([tool.id, uuid(3), uuid(4)]);
  expect(events[0]?.block_identity).toMatchObject({ index: 2, kind: "tool-use" });
  expect(events[1]?.block_identity).toMatchObject({ index: 1, kind: "text" });
  expect(events[2]).not.toHaveProperty("block_identity");

  const proof = await paging.claudeBlocks.prove("fixture");
  expect(proof?.scope).toMatch(/^[A-Za-z0-9_-]{22}$/);
  const preview = new ClaudeStreamBlocks();
  const turn = "fixture-turn";
  await preview.observe(
    stream({ type: "message_start", message: { id: messageId, role: "assistant" } }),
    turn,
    () => paging.claudeBlocks.prove("fixture"),
  );
  preview.observe(stream({ type: "content_block_start", index: 1, content_block: text }), turn);
  preview.observe(stream({ type: "content_block_start", index: 2, content_block: tool }), turn);
  const delta = stream({ type: "content_block_delta", index: 1, delta: { type: "text_delta" } });
  expect(preview.textDelta(delta, turn)).toEqual(events[1]?.block_identity);
  const toolConfirm = assistant(uuid(2), tool, undefined);
  expect(preview.confirm(toolConfirm, turn, 0, "tool-use")).toEqual(events[0]?.block_identity);
  expect(preview.confirm(assistant(uuid(3), text, undefined), turn, 0, "text")).toBeUndefined();
  expect(
    preview.confirm(
      { ...toolConfirm, message: { ...toolConfirm.message, id: "msg_other_response" } },
      turn,
      0,
      "tool-use",
    ),
  ).toBeUndefined();
  expect(preview.textDelta({ ...delta, parent_tool_use_id: tool.id }, turn)).toBeNull();
  expect(preview.textDelta(stream({ type: "content_block_delta", index: 7 }), turn)).toBeNull();
});

it("keeps ordinary appends and continued pages in one scope, and rotates on replacement or a separate fork", async () => {
  const { dir, file, paging, read } = setup([
    assistant(uuid(2), text, 0),
    assistant(uuid(3), text, 1),
  ]);
  const initial = await read("fixture", file, 1);
  const identity = initial.events[0]?.block_identity;
  expect(identity?.scope).toEqual(expect.any(String));
  expect(initial.next_cursor).toEqual(expect.any(String));

  const appended = assistant(uuid(4), text, 2);
  appendFileSync(file, encode(appended));
  const continued = await read("fixture", file, 1, initial.next_cursor);
  const afterAppend = await read();
  expect(continued.events[0]?.block_identity?.scope).toBe(identity?.scope);
  expect(afterAppend.events[1]?.block_identity).toEqual(identity);
  expect(afterAppend.events[2]?.block_identity?.scope).toBe(identity?.scope);
  expect((await paging.claudeBlocks.prove("fixture"))?.scope).toBe(identity?.scope);

  const fork = join(dir, "fork.jsonl");
  writeFileSync(fork, encode(appended));
  const forked = await read("fork", fork);
  expect(forked.events[0]?.block_identity?.scope).not.toBe(identity?.scope);
  expect(forked.events[0]?.block_identity?.message).not.toBe(identity?.message);

  renameSync(file, join(dir, "original.jsonl"));
  writeFileSync(file, encode(assistant(uuid(3), { ...text, text: "Different generation" }, 1)));
  expect(await paging.claudeBlocks.prove("fixture")).toBeUndefined();
  const replaced = await read();
  expect(replaced.events[0]?.id).toBe(uuid(3));
  expect(replaced.events[0]?.block_identity?.scope).not.toBe(identity?.scope);
  expect(replaced.events[0]?.block_identity?.message).not.toBe(identity?.message);
  const replacedScope = replaced.events[0]?.block_identity?.scope;
  paging.clear();
  expect(await paging.claudeBlocks.prove("fixture")).toBeUndefined();
  expect((await read()).events[0]?.block_identity?.scope).not.toBe(replacedScope);
});

it("keeps older and ambiguous source rows readable without taking an API identity", async () => {
  const { read } = setup([
    { ...assistant(uuid(2), text, 1), entrypoint: "cli" },
    { ...assistant(uuid(3), text, 1), sessionId: uuid(99) },
    { ...assistant(uuid(4), text, 1), parentToolUseId: tool.id },
    { ...assistant(uuid(5), text, 1), isSidechain: true },
    assistant(uuid(6), text, -1),
    assistant(uuid(7), text, Number.MAX_SAFE_INTEGER + 1),
    {
      ...assistant(uuid(8), text, 1),
      message: { role: "assistant", id: messageId, model: "<synthetic>", content: [text] },
    },
    {
      ...assistant(uuid(9), text, 1),
      message: { role: "assistant", id: messageId, content: [tool, text] },
    },
  ]);
  const { events } = await read();
  expect(events.length).toBeGreaterThan(0);
  expect(events.every((item) => item.block_identity === undefined)).toBe(true);
});

it("retires an active proof when a known same-length rewrite keeps the inode and message ID", async () => {
  const first = assistant(uuid(2), { ...text, text: "Generation A" }, 1);
  const second = assistant(uuid(2), { ...text, text: "Generation B" }, 1);
  const { file, paging, read } = setup([first]);
  const old = (await read()).events[0]?.block_identity;
  expect(old?.scope).toEqual(expect.any(String));
  const preview = new ClaudeStreamBlocks();
  const turn = "fixture-turn";
  await preview.observe(
    stream({ type: "message_start", message: { id: messageId, role: "assistant" } }),
    turn,
    () => paging.claudeBlocks.prove("fixture"),
  );
  preview.observe(stream({ type: "content_block_start", index: 1, content_block: text }), turn);
  const delta = stream({ type: "content_block_delta", index: 1, delta: { type: "text_delta" } });
  expect(preview.textDelta(delta, turn)).toEqual(old);
  expect(preview.confirm(first, turn, 0, "text")).toEqual(old);
  expect(Buffer.byteLength(encode(first))).toBe(Buffer.byteLength(encode(second)));
  writeFileSync(file, encode(second));
  utimesSync(file, 0, 1);
  expect(await paging.claudeBlocks.prove("fixture")).toBeUndefined();
  const replaced = (await read()).events[0];
  expect(replaced?.id).toBe(uuid(2));
  expect(replaced?.block_identity?.scope).not.toBe(old?.scope);
  expect(preview.textDelta(delta, turn)).toBeNull();
  expect(preview.confirm(first, turn, 0, "text")).toBeUndefined();
});

it("marks a temporary text block without a verified file as unconfirmed", async () => {
  const { paging } = setup([]);
  const preview = new ClaudeStreamBlocks();
  const turn = "fixture-turn";
  await preview.observe(
    stream({ type: "message_start", message: { id: messageId, role: "assistant" } }),
    turn,
    () => paging.claudeBlocks.prove("fixture"),
  );
  preview.observe(stream({ type: "content_block_start", index: 1, content_block: text }), turn);
  expect(
    preview.textDelta(
      stream({ type: "content_block_delta", index: 1, delta: { type: "text_delta" } }),
      turn,
    ),
  ).toBeNull();
});

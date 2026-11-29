// @vitest-environment node

import { SESSION_HISTORY_LIMITS, SESSION_MESSAGE_LIMITS } from "@agentkib/runtime-protocol";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { readHermesEvents } from "../../../packages/backend/src/hermes-events";
import type { ConversationEventPage } from "../../../packages/backend/src/session-events";
import { SessionPaging } from "../../../packages/backend/src/session-paging";
import { parseRemoteEvents } from "../src/features/remote/remote-payload";

const { pageBytes } = SESSION_HISTORY_LIMITS;
const { bytes: messageBytes } = SESSION_MESSAGE_LIMITS;
const toolName = "inspect";
const olderMessage = "An older message";
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function fixtureFile(name: string) {
  const directory = mkdtempSync(path.join(tmpdir(), "agentkib-peer-history-page-"));
  directories.push(directory);
  return path.join(directory, name);
}

function fullPageMessages() {
  return Array.from({ length: Math.ceil(pageBytes / messageBytes) }, (_, index) =>
    String(index).padEnd(Math.min(messageBytes, pageBytes - index * messageBytes), "x"),
  );
}

function verifyFullPage(page: ConversationEventPage, messageCount: number) {
  expect(page.events).toHaveLength(messageCount + 1);
  expect(
    page.events.reduce((bytes, event) => bytes + Buffer.byteLength(event.content ?? ""), 0),
  ).toBe(pageBytes);
  const parsed = parseRemoteEvents(page);
  expect(parsed.events.map(({ id }) => id)).toEqual(page.events.map(({ id }) => id));
  expect(parsed.events.at(-1)).toMatchObject({
    kind: "tool-summary",
    tool_name: toolName,
    tool_status: "completed",
  });
  expect(
    parsed.events.reduce((bytes, event) => bytes + Buffer.byteLength(event.content ?? ""), 0),
  ).toBe(pageBytes);
  expect(parsed.warnings).toEqual(page.warnings);
  expect(parsed.next_cursor).toBe(page.next_cursor);
}

it("accepts a full Hermes SQLite page with tool metadata and a cursor to earlier history", () => {
  const file = fixtureFile("state.db");
  const sessionId = "fixture-hermes";
  const messages = fullPageMessages();
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE messages (session_id, role, content, tool_name, status)");
    const insert = db.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?)");
    insert.run(sessionId, "user", olderMessage, null, null);
    for (const [index, message] of messages.entries()) {
      // Hermes fills the remaining budget by clipping the oldest row in the page.
      insert.run(sessionId, "assistant", index === 0 ? `${message}x` : message, null, null);
    }
    insert.run(sessionId, "tool", "", toolName, "completed");
  } finally {
    db.close();
  }

  const page = readHermesEvents(file, sessionId, null, 100);
  expect(page.events[0]?.truncated).toBe(true);
  verifyFullPage(page, messages.length);
  expect(page.next_cursor).toEqual(expect.any(String));
  const older = readHermesEvents(file, sessionId, page.next_cursor, 100);
  expect(parseRemoteEvents(older).events.map(({ content }) => content)).toEqual([olderMessage]);
});

it("accepts a full native transcript page with tool metadata and a parser warning", async () => {
  const file = fixtureFile("rollout.jsonl");
  const messages = fullPageMessages();
  const timestamp = "2026-11-29T00:00:00Z";
  const lines = [
    { type: "session_meta", payload: { id: "fixture-codex", cwd: path.dirname(file) } },
    ...[olderMessage, ...messages].map((message) => ({
      type: "event_msg",
      payload: { type: "agent_message", message },
    })),
    {
      type: "response_item",
      payload: {
        type: "function_call",
        call_id: "fixture-call",
        name: toolName,
        status: "completed",
      },
    },
  ].map((row) => JSON.stringify({ timestamp, ...row }));
  writeFileSync(file, [...lines, "{damaged line"].join("\n") + "\n");

  const paging = new SessionPaging();
  try {
    const page = await paging.readTranscript(file, null, 100, "codex", {}, true);
    expect(page.warnings).toContain("TRANSCRIPT_DAMAGED_LINES");
    verifyFullPage(page, messages.length);
    expect(page.next_cursor).toEqual(expect.any(String));
    const older = await paging.readTranscript(file, page.next_cursor, 100, "codex", {}, true);
    expect(parseRemoteEvents(older).events.map(({ content }) => content)).toEqual([olderMessage]);
  } finally {
    paging.clear();
  }
});

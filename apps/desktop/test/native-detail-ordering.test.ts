// @vitest-environment node
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import {
  DevinManagedRunner,
  type DevinTurnEnd,
} from "../../../packages/backend/src/agents/devin/devin-managed-runner";
import { DevinSessions } from "../../../packages/backend/src/agents/devin/devin-sessions";
import { SessionPaging } from "../../../packages/backend/src/session-paging";
import { fakeDevinAcp } from "./fixtures/fake-devin-acp";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});
function temporaryHome() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "native-order-")));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

const session = "brisk-otter";
const times = [
  "2026-10-01T02:06:00Z",
  "2026-10-01T02:04:00Z",
  "2026-10-01T02:04:00Z",
  "2026-10-01T02:02:00Z",
];
const bodies = ["ProbeQone", "ProbeAone", "ProbeQtwo", "ProbeAtwo"];

function devinHistory() {
  const home = temporaryHome();
  const file = join(home, "sessions.db");
  const db = new DatabaseSync(file);
  cleanup.push(() => db.close());
  db.exec(`
    CREATE TABLE sessions(id TEXT PRIMARY KEY, working_directory TEXT, title TEXT,
      created_at INTEGER, last_activity_at INTEGER, hidden INTEGER, main_chain_id INTEGER);
    CREATE TABLE message_nodes(session_id TEXT, node_id INTEGER, parent_node_id INTEGER,
      chat_message TEXT, created_at INTEGER, metadata TEXT, UNIQUE(session_id, node_id));
  `);
  db.prepare("INSERT INTO sessions VALUES(?,?,?,1,2,0,6)").run(session, home, session);
  const insert = db.prepare("INSERT INTO message_nodes VALUES(?,?,?,?,?,NULL)");
  // Neither insertion order nor node number follows the parent chain.
  const nodes = [21, 7, 12, 6];
  for (const index of [1, 3, 2, 0]) {
    const message = {
      role: index % 2 ? "assistant" : "user",
      content: bodies[index],
      message_id: "msg" + index,
      metadata: { is_user_input: !(index % 2), created_at: index === 3 ? "invalid" : times[index] },
    };
    insert.run(
      session,
      nodes[index]!,
      nodes[index - 1] ?? null,
      JSON.stringify(message),
      index === 3 ? Date.parse(times[index]!) / 1000 : 1,
    );
  }
  const reader = new DevinSessions({ HOME: home }, file);
  const read = (cursor: string | null = null, limit = 100) =>
    reader.events(session, home, cursor, limit);
  return { db, home, read };
}

it("keeps the Devin parent chain across pages with reversed and equal clocks", () => {
  const { read } = devinHistory();
  const latest = read(null, 2);
  const older = read(latest.next_cursor, 2);
  const rows = [...older.events, ...latest.events];
  expect(rows).toEqual(read().events);
  expect(rows.map((row) => row.content)).toEqual(bodies);
  expect(rows.map((row) => row.timestamp)).toEqual(times);
  expect(rows.map((row) => row.turn_id)).toEqual([
    "devin-msg0",
    "devin-msg0",
    "devin-msg2",
    "devin-msg2",
  ]);
});

it.runIf(process.platform !== "win32")(
  "does not report an earlier Devin reply after switching branches and stopping before a new prompt is stored",
  async () => {
    const { db, home, read } = devinHistory();
    expect(read().events.at(-1)?.content).toBe("ProbeAtwo");
    // The sibling of node 7 answers the same first prompt on a different branch.
    db.prepare("INSERT INTO message_nodes VALUES(?,9,21,?,1,NULL)").run(
      session,
      JSON.stringify({
        role: "assistant",
        message_id: "sibling",
        content: "Alternate first answer",
        metadata: { created_at: times[1] },
      }),
    );
    db.prepare("UPDATE sessions SET main_chain_id=9 WHERE id=?").run(session);
    expect(read().events.map((event) => event.content)).toEqual([
      "ProbeQone",
      "Alternate first answer",
    ]);
    const acp = fakeDevinAcp(home);
    acp.turn({ stopReason: "cancelled" });
    const done = Promise.withResolvers<DevinTurnEnd>();
    const runner = new DevinManagedRunner(home, session, {
      executable: () => acp.file,
      environment: { HOME: home, DEVIN_SESSIONS_DIR: home, PATH: process.env.PATH },
      latestItems: async () => read().events.map((event) => ({ ...event })),
      listSessions: async () => [],
      firstUserText: async () => null,
      publish: () => {},
      turnEnded: done.resolve,
    });
    cleanup.push(() => runner.close());
    await runner.send("Stop before the next native write", 0, () => {});
    const end = await done.promise;
    expect(end).toMatchObject({
      outcome: "cancelled",
      historyTurnId: "devin-msg0",
      answerItemId: "devin-sibling",
    });
    expect(end).not.toHaveProperty("observedReplyText");
    expect(end).not.toHaveProperty("observedHistoryTurnId");
    expect(end).not.toHaveProperty("observedAnswerItemId");
  },
);

it("keeps Claude main-thread block order, call time and unknown time across a page split", async () => {
  const file = join(temporaryHome(), "main.jsonl");
  const at = (second: number) => Date.UTC(2026, 0, 1, 0, 0, second, 123);
  const iso = (second: number) => new Date(at(second)).toISOString();
  const row = (key: number, role: string, timestamp: unknown, content: unknown) => ({
    uuid: `00000000-0000-4000-8000-00000000000${key}`,
    type: role,
    timestamp,
    message: { role, content },
  });
  const rows = [
    row(1, "user", iso(5), "ask"),
    row(2, "assistant", at(2), [
      { type: "text", text: "before" },
      { type: "tool_use", name: "Read", id: "toolu_test", input: {} },
      { type: "text", text: "after" },
    ]),
    row(3, "user", iso(9), [{ type: "tool_result", tool_use_id: "toolu_test", content: "ok" }]),
    row(4, "assistant", "invalid", [{ type: "text", text: "last" }]),
    { type: "system", subtype: "turn_duration", durationMs: 1234, timestamp: iso(10) },
  ];
  writeFileSync(file, rows.map((value) => JSON.stringify(value) + "\n").join(""));
  const pager = new SessionPaging();
  cleanup.push(() => pager.clear());
  const get = (limit: number, cursor: string | null = null) =>
    pager.readTranscript(file, cursor, limit, "claude-code", {}, true);
  const all = await get(100);
  const recent = await get(2);
  const older = await get(3, recent.next_cursor);
  expect([...older.events, ...recent.events]).toEqual(all.events);
  expect(
    all.events.map((event) => [
      event.content ?? event.tool_name,
      event.timestamp,
      event.tool_status,
      event.turn_meta?.duration_ms,
    ]),
  ).toEqual([
    ["ask", iso(5), null, undefined],
    ["before", iso(2), null, undefined],
    ["Read", iso(2), "completed", undefined],
    ["after", iso(2), null, undefined],
    ["last", null, null, 1234],
  ]);
});

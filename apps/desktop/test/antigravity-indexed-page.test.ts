// @vitest-environment node
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { readIndexedAntigravityPage } from "../../../packages/backend/src/agents/antigravity/antigravity-indexed-page";

const id = "12345678-1234-1234-1234-123456789abc";
const request = { id, surface: "app" as const, prefix: "fixture-", cursor: null, limit: 10 };
const open = () => {
  const db = new DatabaseSync(":memory:");
  db.exec(
    "CREATE TABLE conversations_fts(conversation_id TEXT, chunk_first_step, chunk_last_step, user_body TEXT, agent_body TEXT, user_step_byte_offsets TEXT, agent_step_byte_offsets TEXT)",
  );
  return db;
};
const dbs: DatabaseSync[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});
function add(
  db: DatabaseSync,
  values: { rowid: string | number; first: string | number; last?: string | number },
) {
  db.prepare(
    "INSERT INTO conversations_fts(rowid,conversation_id,chunk_first_step,chunk_last_step,user_body,agent_body,user_step_byte_offsets,agent_step_byte_offsets) VALUES(?,?,?,?,?,?,?,?)",
  ).run(
    values.rowid,
    id,
    values.first,
    values.last ?? values.first,
    "",
    "reply",
    "[]",
    `[[${values.first},0]]`,
  );
}

describe("Antigravity indexed coordinates", () => {
  it("reads coordinates at the safe integer boundary without rounding", () => {
    const db = open();
    dbs.push(db);
    const boundary = Number.MAX_SAFE_INTEGER;
    add(db, { rowid: 1, first: boundary, last: boundary });
    expect(readIndexedAntigravityPage(db, request).events[0]?.id).toBe(
      `antigravity-local-app-${id}-${boundary}`,
    );
  });

  it.each([
    ["negative", -1, 2],
    ["reversed", 3, 2],
    ["fractional", "1.00000000000000001", "1.00000000000000001"],
    ["beyond safe integer", "9007199254740992", "9007199254740992"],
  ])("rejects %s coordinates", (_label, first, last) => {
    const db = open();
    dbs.push(db);
    add(db, { rowid: 1, first, last });
    expect(() => readIndexedAntigravityPage(db, request)).toThrow(/Invalid Antigravity/);
  });

  it("rejects a physical rowid beyond the safe integer range", () => {
    const db = open();
    dbs.push(db);
    db.exec(
      `INSERT INTO conversations_fts(rowid,conversation_id,chunk_first_step,chunk_last_step,user_body,agent_body,user_step_byte_offsets,agent_step_byte_offsets)
       VALUES(9007199254740992,'${id}',1,1,'','reply','[]','[[1,0]]')`,
    );
    expect(() => readIndexedAntigravityPage(db, request)).toThrow(/Invalid Antigravity/);
  });
});

// @vitest-environment node
import { DatabaseSync, StatementSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  readableAntigravityEntries,
  readIndexedAntigravityPage,
} from "../../../packages/backend/src/agents/antigravity/antigravity-indexed-page";

const fields = [
  "conversation_id",
  "chunk_first_step",
  "chunk_last_step",
  "user_body",
  "agent_body",
  "user_step_byte_offsets",
  "agent_step_byte_offsets",
];
function fixture(fts: boolean) {
  const db = new DatabaseSync(":memory:");
  onTestFinished(() => db.close());
  db.exec(
    fts
      ? `CREATE VIRTUAL TABLE conversations_fts USING fts5(${fields.map((field) => field + " UNINDEXED").join(",")})`
      : `CREATE TABLE conversations_fts(${fields.join(",")})`,
  );
  const insert = db.prepare(
    "INSERT INTO conversations_fts(rowid,conversation_id,chunk_first_step,chunk_last_step,user_body,agent_body,user_step_byte_offsets,agent_step_byte_offsets) VALUES(?,?,?,?,?,?,?,?)",
  );
  const add = (
    row: bigint | number,
    id: string | null,
    first: bigint | number | string,
    last = first,
    body = "fixture",
    offset = first,
  ) => insert.run(row, id, first, last, "", body, "[]", `[[${offset},0]]`);
  return { db, add };
}

const workspaces = (ids: readonly string[]) => new Map(ids.map((id) => [id, ["workspace"]]));

const boundary = BigInt(Number.MAX_SAFE_INTEGER);
const invalidCoordinates = [
  ["first beyond", boundary + 1n, boundary + 1n],
  ["last beyond", 2, boundary + 1n],
  ["first negative", -1, 2],
  ["last negative", 0, -1],
  ["reversed", 3, 2],
  ["fraction", 1, "1.00000000000000001"],
] as const;

it.each(
  [false, true].flatMap((fts) =>
    invalidCoordinates.flatMap(([label, first, last]) =>
      [4, 6, 8].flatMap((rowid) =>
        ["broken", null].map((id) => ({ fts, label, rowid, first, last, id })),
      ),
    ),
  ),
)(
  "isolates $label from first-page proof ($fts, row $rowid, target $id)",
  ({ fts, rowid, first, last, id }) => {
    const { db, add } = fixture(fts);
    add(rowid, id, first, last);
    add(5, "good", 1);
    add(7, "good", boundary, boundary, "newest");
    add(boundary, "second", 0);
    const evidence = readableAntigravityEntries(
      db,
      workspaces(["good", "second", "broken"]),
      "app",
    );
    expect([...evidence.readable].sort()).toEqual(["good", "second"]);
    expect(evidence.invalid).toEqual(new Set(id ? [id] : []));
    expect(evidence.unattributed).toBe(id === null);
    const request = {
      id: "good",
      surface: "app",
      prefix: "fixture-",
      cursor: null,
      limit: 1,
    } as const;
    const page = readIndexedAntigravityPage(db, request, undefined, true);
    expect(page.events.map(({ content }) => content)).toEqual(["newest"]);
    expect(page.next_cursor).toBe("fixture-" + boundary);
    expect(
      readIndexedAntigravityPage(
        db,
        { ...request, cursor: page.next_cursor },
        undefined,
        true,
      ).events.map(({ content }) => content),
    ).toEqual(["fixture"]);
  },
);

it.each([false, true])(
  "bounds rowid before projecting healthy and corrupt rows (FTS %s)",
  (fts) => {
    const { db, add } = fixture(fts);
    add(-1, "good", 0);
    add(boundary, "good", 1);
    // Bindings reject an out-of-range bigint before SQLite can store it. Use a
    // literal here so the reader is tested against the corrupt on-disk value.
    db.exec(
      "INSERT INTO conversations_fts(rowid,conversation_id,chunk_first_step,chunk_last_step,user_body,agent_body,user_step_byte_offsets,agent_step_byte_offsets) VALUES(9007199254740992,'good',2,2,'','fixture','[]','[[2,0]]')",
    );
    const proof = readableAntigravityEntries(db, workspaces(["good"]), "app");
    expect(proof.readable).toEqual(new Set(["good"]));
    expect(proof.invalid).toEqual(new Set(["good"]));
    const history = readIndexedAntigravityPage(
      db,
      { id: "good", surface: "app", prefix: "fixture-", cursor: null, limit: 10 },
      undefined,
      true,
    );
    expect(history.events.map(({ id }) => id)).toEqual(["antigravity-local-app-good-1"]);
  },
);

it.each([false, true])(
  "does not round a stored fractional step into a valid integer (FTS %s)",
  (fts) => {
    const { db, add } = fixture(fts);
    add(1, "fractional-coordinate", 1, "1.00000000000000001");
    add(2, "fractional-offset", 1, 1, "fixture", "1.00000000000000001");
    expect(
      readableAntigravityEntries(
        db,
        workspaces(["fractional-coordinate", "fractional-offset"]),
        "app",
      ).readable,
    ).toEqual(new Set());
  },
);

it.each([false, true])(
  "does not spend targeted lookups on empty summaries before hit targets (FTS %s)",
  (fts) => {
    const { db, add } = fixture(fts);
    const targets = Array.from({ length: 11 }, (_, i) => `target-${i}`);
    const empty = Array.from({ length: 17 }, (_, i) => `empty-${i}`);
    const insert =
      db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?)
    INSERT INTO conversations_fts SELECT ?,i,i,'','fixture','[]','[['||i||',0]]' FROM n`);
    db.exec("BEGIN");
    add(1, targets[0]!, 0);
    for (const id of targets.slice(1)) insert.run(id === targets.at(-1) ? 9_999 : 10_000, id);
    db.exec("COMMIT");
    const prepare = vi.spyOn(db, "prepare");
    const iterate = vi.spyOn(StatementSync.prototype, "iterate");
    onTestFinished(() => {
      iterate.mockRestore();
      prepare.mockRestore();
    });
    const prove = (ids: string[], limit: boolean) => {
      prepare.mockClear();
      iterate.mockClear();
      const proof = readableAntigravityEntries(
        db,
        new Map(ids.map((id) => [id, [id.startsWith("empty-") ? "other" : "work"]])),
        "app",
      );
      const coordinateScans = prepare.mock.calls.filter(([sql]) => sql.includes("LIMIT 100001"));
      expect(coordinateScans).toHaveLength(1);
      const check = prepare.mock.results.find((_, i) =>
        prepare.mock.calls[i]?.[0]?.includes("LIMIT 10001"),
      )?.value;
      expect(iterate.mock.contexts.filter((statement) => statement === check)).toHaveLength(
        limit ? 16 : 0,
      );
      expect(proof.limited).toBe(limit);
      return [...proof.readable].sort();
    };
    expect(prove([...empty, ...targets], false)).toEqual(targets.toSorted());
    insert.run(1, targets.at(-1)!);
    expect(prove([...empty, ...targets], true)).toEqual(targets.toSorted());
    expect(prove([...targets, ...empty].reverse(), true)).toEqual(targets.toSorted());
    db.exec("DELETE FROM conversations_fts WHERE rowid=(SELECT max(rowid) FROM conversations_fts)");
    expect(prove([...empty, ...targets], false)).toEqual(targets.toSorted());
  },
);

import type { DatabaseSync } from "node:sqlite";
import { OpenCodeBindingError } from "./binding-errors";
import { checkedOpenCodeTargetIds, type OpenCodeTargetIds } from "./target-ids";

type Column = readonly [name: string, type: "TEXT" | "INTEGER" | "REAL", notNull?: 1];
const id = ["id", "TEXT"] as const;
const timedData = [
  ["time_created", "INTEGER", 1],
  ["time_updated", "INTEGER", 1],
  ["data", "TEXT", 1],
] as const satisfies readonly Column[];

// These three layouts were observed on the fixed 1.18.32 arm64 release. The
// executable/version and the source-to-copy relation are separate lease evidence.
const tables = [
  {
    name: "session",
    columns: [
      id,
      ["project_id", "TEXT", 1],
      ["workspace_id", "TEXT"],
      ["parent_id", "TEXT"],
      ["slug", "TEXT", 1],
      ["directory", "TEXT", 1],
      ["path", "TEXT"],
      ["title", "TEXT", 1],
      ["version", "TEXT", 1],
      ["share_url", "TEXT"],
      ["summary_additions", "INTEGER"],
      ["summary_deletions", "INTEGER"],
      ["summary_files", "INTEGER"],
      ["summary_diffs", "TEXT"],
      ["metadata", "TEXT"],
      ["cost", "REAL", 1],
      ["tokens_input", "INTEGER", 1],
      ["tokens_output", "INTEGER", 1],
      ["tokens_reasoning", "INTEGER", 1],
      ["tokens_cache_read", "INTEGER", 1],
      ["tokens_cache_write", "INTEGER", 1],
      ["revert", "TEXT"],
      ["permission", "TEXT"],
      ["agent", "TEXT"],
      ["model", "TEXT"],
      ["time_created", "INTEGER", 1],
      ["time_updated", "INTEGER", 1],
      ["time_compacting", "INTEGER"],
      ["time_archived", "INTEGER"],
    ],
    lookup: "SELECT 1 FROM main.session WHERE id = ?",
  },
  {
    name: "message",
    columns: [id, ["session_id", "TEXT", 1], ...timedData],
    lookup: "SELECT 1 FROM main.message WHERE id = ?",
  },
  {
    name: "part",
    columns: [id, ["message_id", "TEXT", 1], ["session_id", "TEXT", 1], ...timedData],
    lookup: "SELECT 1 FROM main.part WHERE id = ?",
  },
] as const satisfies readonly {
  name: string;
  columns: readonly Column[];
  lookup: string;
}[];

function unverified(): never {
  throw new OpenCodeBindingError("physical-target-unverified");
}

function assertLayout(db: DatabaseSync, name: string, expected: readonly Column[]) {
  const table = db
    .prepare("SELECT type, wr, strict FROM pragma_table_list WHERE schema = 'main' AND name = ?")
    .get(name);
  if (table?.type !== "table" || table.wr !== 0 || table.strict !== 0) return unverified();

  const columns = db
    .prepare(
      `SELECT name, type, "notnull" AS required, pk, hidden
     FROM pragma_table_xinfo(?, 'main') ORDER BY cid`,
    )
    .all(name);
  if (
    columns.length !== expected.length ||
    expected.some(([name, type, required = 0], index) => {
      const column = columns[index]!;
      return (
        column.name !== name ||
        column.type !== type ||
        column.required !== required ||
        column.pk !== (index === 0 ? 1 : 0) ||
        column.hidden !== 0
      );
    })
  ) {
    return unverified();
  }

  const [primary] = db
    .prepare(
      `SELECT name FROM pragma_index_list(?, 'main')
     WHERE origin = 'pk' AND "unique" = 1 AND partial = 0`,
    )
    .all(name);
  if (typeof primary?.name !== "string") return unverified();
  const keys = db
    .prepare(
      `SELECT name, coll, "desc" AS descending
     FROM pragma_index_xinfo(?, 'main') WHERE "key" = 1`,
    )
    .all(primary.name);
  if (
    keys.length !== 1 ||
    keys[0]?.name !== "id" ||
    keys[0].coll !== "BINARY" ||
    keys[0].descending !== 0
  ) {
    return unverified();
  }
}

/** Query an already-open, read-only frozen copy. The owning lease verifies the paired bytes. */
export function queryOpenCodeSnapshotOccupancy(
  database: DatabaseSync,
  ids: OpenCodeTargetIds,
): readonly string[] {
  try {
    const { session, messages, parts } = checkedOpenCodeTargetIds(ids);
    const selected = [[session], messages, parts] as const;
    for (const table of tables) assertLayout(database, table.name, table.columns);
    const occupied: string[] = [];
    for (const [index, table] of tables.entries()) {
      const lookup = database.prepare(table.lookup);
      for (const identifier of selected[index]!) {
        if (lookup.get(identifier)) occupied.push(identifier);
      }
    }
    return Object.freeze(occupied);
  } catch {
    return unverified();
  }
}

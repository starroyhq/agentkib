import type { DatabaseSync } from "node:sqlite";

/** Registration only supports the documented keys and has no foreign-key dependencies. */
export function registrationKeysSupported(
  database: DatabaseSync,
  table: string,
  uniqueKeys: number,
) {
  return (
    database
      .prepare('SELECT count(*) AS count FROM pragma_index_list(?) WHERE "unique"=1')
      .get(table)?.count === uniqueKeys &&
    !database.prepare("SELECT 1 FROM pragma_foreign_key_list(?) LIMIT 1").get(table)
  );
}

/** Check the written NULLs and reject mandatory columns outside the INSERT contract. */
export function registrationColumnsWritable(
  database: DatabaseSync,
  table: string,
  inserted: string[],
  writtenNulls: string[] = [],
) {
  const columns = database
    .prepare('SELECT name, "notnull" AS required, hidden FROM pragma_table_xinfo(?)')
    .all(table);
  return (
    writtenNulls.every((name) =>
      columns.some(
        (column) => column.name === name && column.required === 0 && column.hidden === 0,
      ),
    ) &&
    columns.every(
      (column) =>
        column.required === 0 ||
        (typeof column.name === "string" && inserted.includes(column.name)),
    )
  );
}

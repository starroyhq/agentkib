import type { DatabaseSync, StatementSync } from "node:sqlite";

type Connection = {
  epoch: number;
  nextMarker: number;
  insert: StatementSync;
  exists: StatementSync;
  checks: { live: () => boolean; verify: () => void }[];
  savepoints: string[];
  began: boolean;
};

const connections = new WeakMap<DatabaseSync, Connection>();

const sqlToken =
  /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|;|[\w$]+|[^\s]/giu;
const trailingSql = /^(?:\s|;|--[^\n]*|\/\*[\s\S]*?\*\/)*$/u;
const statementPrefix = /^\s*(?:(?:--[^\n]*|\/\*[\s\S]*?\*\/|;)\s*)*/u;

function statementKind(sql: string) {
  return /^\w+/u.exec(sql.replace(statementPrefix, ""))?.[0].toUpperCase();
}

function canMutateRows(kind: string | undefined) {
  return (
    kind === "INSERT" ||
    kind === "UPDATE" ||
    kind === "DELETE" ||
    kind === "REPLACE" ||
    kind === "WITH"
  );
}

function endsEpoch(sql: string): boolean {
  let first = true;
  let rollback = false;
  let multiple = false;
  let create = false;
  let trigger = false;
  let triggerStep = false;
  for (const { 0: token } of sql.matchAll(sqlToken)) {
    if (token.startsWith("--") || token.startsWith("/*")) continue;
    const word = token.toUpperCase();
    if (trigger) {
      if (triggerStep && word === "END") trigger = false;
      triggerStep = word === "BEGIN" || token === ";";
      continue;
    }
    if (create && word !== "TEMP" && word !== "TEMPORARY") {
      trigger = word === "TRIGGER";
      create = false;
      if (trigger) continue;
    }
    if (rollback) {
      if (word === "TRANSACTION") continue;
      if (word !== "TO") return true;
      rollback = false;
    }
    if (token === ";") {
      first = true;
      multiple = true;
      continue;
    }
    if (!first) continue;
    first = false;
    create = word === "CREATE";
    // A standalone SAVEPOINT and RELEASE may open and close the outer
    // transaction without BEGIN/COMMIT. In a batch, a SAVEPOINT after another
    // statement could start a new transaction before the final isTransaction read.
    if (
      word === "BEGIN" ||
      word === "COMMIT" ||
      word === "END" ||
      (multiple && word === "SAVEPOINT")
    )
      return true;
    rollback = word === "ROLLBACK";
  }
  return rollback;
}

/** Observe transaction control on this connection, including prepared statements. */
export function installManagedWriteEpoch(
  database: DatabaseSync,
  refreshGuards: () => boolean,
): void {
  if (connections.has(database)) return;
  if (database.isTransaction) throw new Error("transition-permit-mismatch");
  const exec = database.exec.bind(database);
  const prepare = database.prepare.bind(database);
  exec("CREATE TEMP TABLE IF NOT EXISTS managed_write_markers (id INTEGER PRIMARY KEY)");
  const state: Connection = {
    epoch: 0,
    nextMarker: 0,
    checks: [],
    savepoints: [],
    began: false,
    insert: prepare("INSERT INTO temp.managed_write_markers(id) VALUES(?)"),
    exists: prepare("SELECT 1 FROM temp.managed_write_markers WHERE id=?"),
  };
  let refreshing = false;
  let guardsComplete = false;
  function ensureGuards() {
    if (guardsComplete || refreshing) return;
    refreshing = true;
    try {
      guardsComplete = refreshGuards();
    } catch (error) {
      if (database.isTransaction) {
        state.epoch++;
        state.checks = [];
        state.savepoints = [];
        state.began = false;
        exec("ROLLBACK");
        exec("DELETE FROM temp.managed_write_markers");
      }
      throw error;
    } finally {
      refreshing = false;
    }
  }
  function savepointName(sql: string) {
    const tokens = [...sql.matchAll(sqlToken)]
      .map(([token]) => token)
      .filter((token) => token !== ";" && !token.startsWith("--") && !token.startsWith("/*"));
    const name = tokens.at(-1);
    if (!name) return;
    const quote = name[0];
    const unquoted =
      quote === "["
        ? name.slice(1, -1)
        : quote === '"' || quote === "'" || quote === "`"
          ? name.slice(1, -1).replaceAll(quote + quote, quote)
          : name;
    return unquoted.replace(/[A-Z]/gu, (letter) => letter.toLowerCase());
  }
  function verifyBeforeCommit(sql: string, kind: string | undefined) {
    if (
      kind === "COMMIT" ||
      kind === "END" ||
      (kind === "RELEASE" &&
        !state.began &&
        state.savepoints.length > 0 &&
        state.savepoints.lastIndexOf(savepointName(sql) ?? "") === 0)
    ) {
      for (const check of state.checks) if (check.live()) check.verify();
    }
  }
  function tracked<T>(run: () => T, boundary: boolean, opensWrite = false, sql = "") {
    // Check before running. Even a failed multi-statement exec may have committed
    // its first statement and begun another transaction before reporting failure.
    const previous = database.isTransaction;
    if (boundary) state.epoch++;
    let ran = false;
    try {
      const result = run();
      ran = true;
      return result;
    } finally {
      const current = database.isTransaction;
      if (!boundary && previous !== current) state.epoch++;
      if (!current && (boundary || previous)) {
        state.checks = [];
        state.savepoints = [];
        state.began = false;
        exec("DELETE FROM temp.managed_write_markers");
      }
      if (ran && current) {
        const kind = statementKind(sql);
        if (kind === "BEGIN") state.began = true;
        if (kind === "SAVEPOINT") state.savepoints.push(savepointName(sql)!);
        if (kind === "RELEASE" || kind === "ROLLBACK") {
          const index = state.savepoints.lastIndexOf(savepointName(sql) ?? "");
          if (index >= 0) state.savepoints.length = index + (kind === "ROLLBACK" ? 1 : 0);
        }
      }
      if (!previous && current && opensWrite) ensureGuards();
    }
  }
  function couldOpenWrite(sql: string, kind: string | undefined) {
    if (kind !== "BEGIN") return false;
    const words = sql.matchAll(sqlToken);
    for (const [word] of words) {
      if (/^BEGIN$/iu.test(word)) break;
    }
    for (const [word] of words) {
      if (!word.startsWith("--") && !word.startsWith("/*"))
        return /^(?:IMMEDIATE|EXCLUSIVE)$/iu.test(word);
    }
    return false;
  }
  function execute<T>(run: () => T, sql: string, boundary: boolean, kind = statementKind(sql)): T {
    if (!refreshing && state.checks.length) verifyBeforeCommit(sql, kind);
    if (refreshing || !canMutateRows(kind) || guardsComplete)
      return tracked(run, boundary, couldOpenWrite(sql, kind), sql);
    // An implicit write must use the same schema snapshot as guard refresh.
    // A deferred reader that lost its snapshot will fail SQLite's promotion
    // to writer instead of using the new schema without its triggers.
    const implicit = !database.isTransaction;
    if (implicit) exec("SAVEPOINT managed_guarded_statement");
    try {
      ensureGuards();
      const result = tracked(run, boundary);
      if (implicit) exec("RELEASE managed_guarded_statement");
      return result;
    } catch (error) {
      if (implicit && database.isTransaction) exec("ROLLBACK");
      throw error;
    }
  }
  database.exec = (sql) => {
    if (!database.isTransaction) ensureGuards();
    if (
      refreshing ||
      (guardsComplete &&
        !state.checks.length &&
        !state.savepoints.length &&
        !/\b(?:SAVEPOINT|RELEASE)\b/iu.test(sql))
    ) {
      tracked(() => exec(sql), endsEpoch(sql), false, sql);
      return;
    }
    // With a table still absent, a single batch could create it, start a new
    // transaction or reach a changed schema before the next statement. Let
    // SQLite delimit whole statements (including trigger bodies).
    let remaining = sql;
    while (!trailingSql.test(remaining)) {
      const source = sql.includes(";") ? prepare(remaining).sourceSQL : remaining;
      // Preserve the original batch's epoch semantics, including a new outer
      // savepoint opened after an earlier statement.
      const kind = statementKind(source);
      const boundary = endsEpoch(source) || (kind === "SAVEPOINT" && remaining !== sql);
      execute(() => exec(source), source, boundary, kind);
      remaining = remaining.slice(source.length);
      if (!database.isTransaction) ensureGuards();
    }
  };
  database.prepare = (sql) => {
    if (!database.isTransaction) ensureGuards();
    const statement = prepare(sql);
    const { sourceSQL } = statement;
    const kind = statementKind(sourceSQL);
    const observesTransaction =
      kind === "BEGIN" ||
      kind === "COMMIT" ||
      kind === "END" ||
      kind === "ROLLBACK" ||
      kind === "SAVEPOINT" ||
      kind === "RELEASE";
    if (!refreshing && (!guardsComplete || observesTransaction)) {
      const boundary = observesTransaction && endsEpoch(sourceSQL);
      const step = <T>(run: () => T): T => execute(run, sourceSQL, boundary, kind);
      const all = statement.all.bind(statement);
      const get = statement.get.bind(statement);
      const run = statement.run.bind(statement);
      statement.all = ((...args: Parameters<typeof all>) => step(() => all(...args))) as typeof all;
      statement.get = ((...args: Parameters<typeof get>) => step(() => get(...args))) as typeof get;
      statement.run = ((...args: Parameters<typeof run>) => step(() => run(...args))) as typeof run;
      const iterate = statement.iterate.bind(statement);
      statement.iterate = ((...args: Parameters<typeof iterate>) => {
        // Iteration executes lazily, so it needs the fence when first advanced.
        return (function* () {
          // Finish SQLite's RETURNING statement inside its implicit savepoint.
          // A partially consumed iterator must not leave a writer open.
          if (!guardsComplete && canMutateRows(kind) && !database.isTransaction) {
            yield* step(() => all(...args));
            return;
          }
          const iterator = iterate(...args);
          try {
            const first = step(() => iterator.next());
            if (!first.done) yield first.value;
            yield* iterator;
          } finally {
            iterator.return?.();
          }
        })();
      }) as typeof iterate;
    }
    return statement;
  };
  connections.set(database, state);
}

/** Ties a draft to a live write transaction and the savepoint that contains the marker. */
export function captureManagedWriteEpoch(database: DatabaseSync): () => boolean {
  const state = connections.get(database);
  if (!state || !database.isTransaction) throw new Error("transition-permit-mismatch");
  const { epoch } = state;
  const id = ++state.nextMarker;
  state.insert.run(id);
  return () => {
    try {
      return database.isTransaction && state.epoch === epoch && Boolean(state.exists.get(id));
    } catch {
      return false;
    }
  };
}

/** Keep a consumed effect valid through the outer write transaction, including sibling writes. */
export function requireManagedWriteOnCommit(database: DatabaseSync, verify: () => void): void {
  const live = captureManagedWriteEpoch(database);
  connections.get(database)!.checks.push({ live, verify });
}

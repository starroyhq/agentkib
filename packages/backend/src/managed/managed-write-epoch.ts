import type { DatabaseSync, StatementSync } from "node:sqlite";
import { assertEffectSources, type EffectEpoch, type EffectSourceCheck } from "./effect-permission";

type FinishChange = ReturnType<EffectEpoch["beginChange"]>;

type Connection = {
  epoch: number;
  nextMarker: number;
  insert: StatementSync;
  exists: StatementSync;
  checks: { survives: () => boolean; verify: () => void }[];
  effects: { survives: () => boolean; source: EffectSourceCheck; prepare?: () => void }[];
  changes: { survives: () => boolean; epochs: readonly EffectEpoch[] }[];
  committing: Map<EffectEpoch, FinishChange>;
  savepoints: string[];
  root: "begin" | "savepoint" | null;
};

const connections = new WeakMap<DatabaseSync, Connection>();

const sqlToken =
  /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|;|\uFEFF|[\w$\u0080-\u{10ffff}]+|[^\s]/gu;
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

const transactionControl = /\b(?:BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/iu;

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
    effects: [],
    changes: [],
    committing: new Map(),
    savepoints: [],
    root: null,
    insert: prepare("INSERT INTO temp.managed_write_markers(id) VALUES(?)"),
    exists: prepare("SELECT 1 FROM temp.managed_write_markers WHERE id=?"),
  };
  let refreshing = false;
  let guardsComplete = false;
  function resetRoot(outcome: Parameters<FinishChange>[0] = "unknown") {
    for (const finish of state.committing.values()) finish(outcome);
    state.committing.clear();
    state.epoch++;
    state.checks = [];
    state.effects = [];
    state.changes = [];
    state.savepoints = [];
    state.root = null;
    exec("DELETE FROM temp.managed_write_markers");
  }

  function ensureGuards() {
    if (guardsComplete || refreshing) return;
    refreshing = true;
    try {
      guardsComplete = refreshGuards();
    } catch (error) {
      if (database.isTransaction) {
        exec("ROLLBACK");
        resetRoot();
      }
      throw error;
    } finally {
      refreshing = false;
    }
  }

  function savepointName(sql: string) {
    const tokens = [...sql.matchAll(sqlToken)]
      .map(([token]) => token)
      .filter(
        (token) =>
          token !== ";" && token !== "\uFEFF" && !token.startsWith("--") && !token.startsWith("/*"),
      );
    const name = tokens.at(-1);
    if (!name) return;
    const quote = name[0];
    const unquoted =
      quote === "["
        ? name.slice(1, -1)
        : quote === "'" || quote === '"' || quote === "`"
          ? name.slice(1, -1).replaceAll(quote + quote, quote)
          : name;
    // SQLite preserves non-ASCII identifier bytes and folds only ASCII case.
    return unquoted.replace(/[A-Z]/gu, (letter) => letter.toLowerCase());
  }

  function tracked<T>(run: () => T, sql = "", kind?: string): T {
    const previous = database.isTransaction;
    // SQLite can roll back on a statement error (for example, ON CONFLICT ROLLBACK).
    if (!previous && state.root !== null) resetRoot();
    const named = kind === "SAVEPOINT" || kind === "RELEASE" || kind === "ROLLBACK";
    const name = named ? savepointName(sql) : undefined;
    const index = name === undefined ? -1 : state.savepoints.lastIndexOf(name);
    const committing =
      previous &&
      (kind === "COMMIT" ||
        kind === "END" ||
        (kind === "RELEASE" && state.root !== "begin" && index <= 0));
    if (committing) {
      // An applied effect survives every child operation except a rollback of its
      // marker. A failed COMMIT that leaves the transaction open keeps its checks.
      for (const check of state.checks) if (check.survives()) check.verify();
      const effects = state.effects.filter((effect) => effect.survives());
      const changes = state.changes
        .filter((change) => change.survives())
        .flatMap(({ epochs }) => epochs);
      for (const effect of effects) effect.prepare?.();
      assertEffectSources(effects.map((effect) => effect.source));
      for (const epoch of changes)
        if (!state.committing.has(epoch)) state.committing.set(epoch, epoch.beginChange());
    }
    let ran = false;
    try {
      const result = run();
      ran = true;
      return result;
    } finally {
      const current = database.isTransaction;
      if (previous && !current)
        resetRoot(
          ran && committing ? "committed" : ran && kind === "ROLLBACK" ? "rolled-back" : "unknown",
        );
      if (ran && current) {
        if (!previous) {
          state.epoch++;
          state.root = kind === "SAVEPOINT" ? "savepoint" : "begin";
        }
        if (kind === "SAVEPOINT" && name !== undefined) state.savepoints.push(name);
        if ((kind === "RELEASE" || kind === "ROLLBACK") && index >= 0)
          state.savepoints.length = index + (kind === "ROLLBACK" ? 1 : 0);
        if (kind === "ROLLBACK" && state.committing.size) {
          const remaining = new Set(
            state.changes.filter((change) => change.survives()).flatMap(({ epochs }) => epochs),
          );
          for (const [epoch, finish] of state.committing) {
            if (remaining.has(epoch)) continue;
            finish("rolled-back");
            state.committing.delete(epoch);
          }
        }
      }
      if (!previous && current && couldOpenWrite(sql, kind)) ensureGuards();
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
  function execute<T>(run: () => T, sql: string, kind = statementKind(sql)): T {
    if (refreshing || !canMutateRows(kind) || guardsComplete) return tracked(run, sql, kind);
    // An implicit write must use the same schema snapshot as guard refresh.
    // A deferred reader that lost its snapshot will fail SQLite's promotion
    // to writer instead of using the new schema without its triggers.
    const implicit = !database.isTransaction;
    const open = "SAVEPOINT managed_guarded_statement";
    const close = "RELEASE managed_guarded_statement";
    if (implicit) tracked(() => exec(open), open, "SAVEPOINT");
    try {
      ensureGuards();
      const result = tracked(run, sql, kind);
      if (implicit) tracked(() => exec(close), close, "RELEASE");
      return result;
    } catch (error) {
      if (implicit && database.isTransaction)
        tracked(() => exec("ROLLBACK"), "ROLLBACK", "ROLLBACK");
      throw error;
    }
  }
  database.exec = (sql) => {
    if (!database.isTransaction) ensureGuards();
    if (refreshing || (guardsComplete && !transactionControl.test(sql))) {
      tracked(() => exec(sql));
      return;
    }
    // SQLite delimits whole statements, including trigger bodies. Inspect every
    // transaction command in a batch at the same point as when executed alone.
    let remaining = sql.split("\0", 1)[0]!;
    while (!trailingSql.test(remaining)) {
      const source = remaining.includes(";") ? prepare(remaining).sourceSQL : remaining;
      execute(() => exec(source), source);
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
      const step = <T>(run: () => T): T => execute(run, sourceSQL, kind);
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

function captureMarker(database: DatabaseSync) {
  const state = connections.get(database);
  if (!state || !database.isTransaction) throw new Error("transition-permit-mismatch");
  const id = ++state.nextMarker;
  state.insert.run(id);
  return { state, survives: () => database.isTransaction && Boolean(state.exists.get(id)) };
}

/** Ties an unused permit to its transaction and the savepoint that contains it. */
export function captureManagedWriteEpoch(database: DatabaseSync): () => boolean {
  const { state, survives } = captureMarker(database);
  const { epoch } = state;
  return () => {
    try {
      return state.epoch === epoch && survives();
    } catch {
      return false;
    }
  };
}

/** Retain an applied effect until SQLite actually rolls it back or ends the transaction. */
export function captureManagedWriteEffect(database: DatabaseSync): () => boolean {
  return captureMarker(database).survives;
}

/** Keep a consumed effect valid through the outer write transaction, including sibling writes. */
export function requireManagedWriteOnCommit(database: DatabaseSync, verify: () => void): void {
  const survives = captureManagedWriteEffect(database);
  connections.get(database)!.checks.push({ survives, verify });
}

/** Check before the first change and retain its source through the outer commit. */
export function stageEffectPermission(
  database: DatabaseSync,
  source: EffectSourceCheck,
  prepare?: () => void,
): void {
  const { state, survives } = captureMarker(database);
  assertEffectSources([source]);
  state.effects.push({ survives, source, prepare });
}

/** Publish changed host facts at SQLite's root commit, before post-commit callbacks. */
export function stageEffectEpochChanges(
  database: DatabaseSync,
  epochs: readonly EffectEpoch[],
): void {
  if (!epochs.length) return;
  const { state, survives } = captureMarker(database);
  state.changes.push({ survives, epochs });
}

/** Run a prepared statement only after checking its source. Root commit checks it again. */
export function applyManagedEffect<T>(
  database: DatabaseSync,
  source: EffectSourceCheck | undefined,
  apply: () => T,
): T {
  if (source) stageEffectPermission(database, source);
  return apply();
}

export function hasStagedEffectPermissions(database: DatabaseSync): boolean {
  return (connections.get(database)?.effects.length ?? 0) > 0;
}

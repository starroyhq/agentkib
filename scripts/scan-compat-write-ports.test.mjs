import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { scanPhysicalWritePorts } from "./scan-compat-write-ports.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const backend = "packages/backend/src";
const create = "agents/antigravity/create-first-write.ts";
const registration = "agents/antigravity/create-registration.ts";
const bindings = "sessions/managed-bindings.ts";
const transitionSink = "managed/transition-write-sink.ts";
const dispatchSql = "dispatchCreateSql(pending)";
const dispatchArgs = "{ ...key, association }";
const dispatchAssignment = `const updated = database.prepare(${dispatchSql}).get(${dispatchArgs});`;

function temporaryBackend(t, files = [create, registration]) {
  const directory = mkdtempSync(join(tmpdir(), "compat-sql-probe-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const file of files) cpSync(join(root, backend, file), join(directory, backend, file));
  return directory;
}

function mutate(directory, file, original, replacement) {
  const absolute = join(directory, backend, file);
  const source = readFileSync(absolute, "utf8");
  const next = source.replace(original, replacement);
  assert.notEqual(next, source, `mutation anchor missing in ${file}`);
  writeFileSync(absolute, next);
}

function physicalRows(directory) {
  const { rows, errors } = scanPhysicalWritePorts(directory);
  assert.deepEqual(errors, []);
  return rows.filter(({ source }) => source === "sql");
}

function dispatchRows(directory) {
  return physicalRows(directory).filter(
    ({ file, owner, table }) =>
      file === create && owner === "dispatchAntigravityFirstWrite" && table === "managed_commands",
  );
}

function originRows(directory) {
  return physicalRows(directory).filter(
    ({ file, owner, table }) =>
      file === create && owner === "settleAntigravityCreate" && table === "managed_session_origins",
  );
}

function dispatchSiteRows(directory) {
  return physicalRows(directory).filter(
    ({ file, owner }) => file === create && owner === "dispatchAntigravityFirstWrite",
  );
}

test("counts a write through a proved array position and retains a forEach escape", (t) => {
  for (const [call, confidence] of [
    [`writes.at(0)?.get(${dispatchArgs})`, "confirmed-write"],
    [`writes.forEach((stmt) => stmt.get(${dispatchArgs}))`, "suspected-write"],
  ]) {
    const directory = temporaryBackend(t);
    const before = dispatchSiteRows(directory);
    mutate(
      directory,
      create,
      dispatchAssignment,
      `if (privateDispatch) {
        const writes = [database.prepare(${dispatchSql})];
        ${call};
      }
      ${dispatchAssignment}`,
    );
    const after = dispatchSiteRows(directory);
    assert.equal(after.length, before.length + 1);
    const candidate = after.find(({ execution }) => execution.startsWith("writes."));
    assert.equal(candidate?.confidence, confidence);
    assert.equal(Boolean(candidate.unresolved), confidence === "suspected-write");
    assert.match(candidate.expression, /UPDATE managed_commands/u);
  }
});

test("an accessor cannot clear a prepared write from the owning object's use", (t) => {
  for (const [field, confidence] of [
    ["stmt", "confirmed-write"],
    ["extra", "suspected-write"],
  ]) {
    const directory = temporaryBackend(t);
    const before = dispatchSiteRows(directory);
    mutate(
      directory,
      create,
      dispatchAssignment,
      `if (privateDispatch) {
        const writes = {
          stmt: database.prepare(${dispatchSql}),
          get extra() { return this.stmt; },
        };
        writes.${field}.get(${dispatchArgs});
      }
      ${dispatchAssignment}`,
    );
    const after = dispatchSiteRows(directory);
    assert.equal(after.length, before.length + 1);
    assert.equal(
      after.find(({ execution }) => execution.startsWith(`writes.${field}`))?.confidence,
      confidence,
    );
  }
});

test("fixed container selectors distinguish reads, configuration and discarded values", (t) => {
  for (const call of [
    "writes.at(1)?.get()",
    "writes.at(-1)?.get()",
    "writes.at(0)?.setReadBigInts(false)",
    "writes.at(2)?.get()",
    "holder.other.get()",
  ]) {
    const directory = temporaryBackend(t);
    const before = dispatchSiteRows(directory);
    mutate(
      directory,
      create,
      dispatchAssignment,
      `const write = database.prepare(${dispatchSql});
      const reads = database.prepare("SELECT 1");
      const writes = [write, reads];
      const holder = { stmt: write, other: reads };
      ${call};
      ${dispatchAssignment}`,
    );
    assert.deepEqual(
      dispatchSiteRows(directory).map(({ expression, execution }) => ({ expression, execution })),
      before.map(({ expression, execution }) => ({ expression, execution })),
    );
  }
});

test("a changed or escaped array cannot certify its originally read-only position", (t) => {
  for (const mutation of ["alias[1] = alias[0];", "mutateArray(alias);", ""]) {
    const directory = temporaryBackend(t);
    const selector = mutation ? "1" : "Number(key.requestId)";
    mutate(
      directory,
      create,
      dispatchAssignment,
      `const writes = [database.prepare(${dispatchSql}), database.prepare("SELECT 1")];
      const alias = writes;
      alias.at(${selector})?.get(${dispatchArgs});
      ${mutation}
      ${dispatchAssignment}`,
    );
    const candidate = dispatchSiteRows(directory).find(
      ({ execution }) => execution === `alias.at(${selector})`,
    );
    assert.equal(candidate?.confidence, "suspected-write");
    assert.equal(candidate.unresolved, true);
  }
});

for (const suffix of [" ", ";"]) {
  test(`keeps an unresolved SQL fragment after adding ${JSON.stringify(suffix)}`, (t) => {
    const directory = temporaryBackend(t);
    const before = dispatchSiteRows(directory);
    const addition = `database.prepare(${dispatchSql}.trim() + ${JSON.stringify(suffix)})`;
    mutate(
      directory,
      create,
      dispatchAssignment,
      `if (privateDispatch) ${addition}.get(${dispatchArgs});\n    ${dispatchAssignment}`,
    );
    const after = dispatchSiteRows(directory);
    assert.equal(after.length, before.length + 1);
    const unresolved = after.find((row) => row.unresolved);
    assert.ok(unresolved);
    assert.equal(unresolved.execution, `${addition}.get`);
  });
}

test("an unresolved write cannot account for an opaque companion statement", (t) => {
  const directory = temporaryBackend(t);
  const opaqueStatement =
    "database.exec(`UPDATE managed_commands SET result=${association}; ${dispatchCreateSql(pending).trim()}`);";
  mutate(
    directory,
    create,
    dispatchAssignment,
    `if (privateDispatch) ${opaqueStatement}\n    ${dispatchAssignment}`,
  );
  const rows = dispatchSiteRows(directory).filter(({ execution }) => execution === "database.exec");
  assert.deepEqual(
    rows.map(({ operation, unresolved }) => [operation, unresolved]),
    [
      ["UPDATE", true],
      ["SQL", true],
    ],
  );
});

test("a sole write stays visible after replacing its execution shape", (t) => {
  const before = dispatchSiteRows(temporaryBackend(t));
  for (const [replacement, confidence] of [
    [
      `const writes = [database.prepare(${dispatchSql})];
     const updated = writes.at(0)?.get(${dispatchArgs});`,
      "confirmed-write",
    ],
    [
      `const writes = { stmt: database.prepare(${dispatchSql}), get extra() { return this.stmt; } };
     const updated = writes.extra.get(${dispatchArgs});`,
      "suspected-write",
    ],
    [
      `const updated = database.prepare(${dispatchSql}.trim() + " ").get(${dispatchArgs});`,
      "unproven",
    ],
  ]) {
    const directory = temporaryBackend(t);
    mutate(directory, create, dispatchAssignment, replacement);
    const after = dispatchSiteRows(directory);
    assert.equal(after.length, before.length);
    assert.equal(after[0]?.confidence, confidence);
  }
});

test("keeps static reads, configuration, and discarded values out of write findings", (t) => {
  const directory = temporaryBackend(t);
  const before = dispatchSiteRows(directory);
  mutate(
    directory,
    create,
    dispatchAssignment,
    `const reads = [database.prepare("SELECT 1")];
    reads.forEach((stmt) => stmt.get());
    database.exec("PRAGMA busy_timeout = 1000");
    database.prepare(${dispatchSql}).setAllowBareNamedParameters(false);
    const discarded = [database.prepare(${dispatchSql}), "unrelated"];
    void discarded.length;
    void discarded[1];
    ${dispatchAssignment}`,
  );
  assert.deepEqual(
    dispatchSiteRows(directory).map(({ expression, execution }) => ({ expression, execution })),
    before.map(({ expression, execution }) => ({ expression, execution })),
  );
});

test("counts two dispatch executions of the same imported SQL on the same line", (t) => {
  const directory = temporaryBackend(t);
  const before = dispatchRows(directory);
  assert.equal(before.length, 1);
  assert.match(before[0].execution, /\.prepare\(dispatchCreateSql\(pending\)\)\.get$/u);

  const execution = "database.prepare(dispatchCreateSql(pending)).get({ ...key, association });";
  mutate(
    directory,
    create,
    `const updated = ${execution}`,
    `if (privateDispatch) ${execution} const updated = ${execution}`,
  );
  const after = dispatchRows(directory);
  assert.equal(after.length, 2);
  assert.equal(after[0].line, after[1].line);
  assert.notEqual(after[0].column, after[1].column);
  assert.equal(after[0].expression, before[0].expression);
  assert.equal(after[1].expression, before[0].expression);
});

test("finds a dispatch through a prepared statement held in an object field", (t) => {
  const directory = temporaryBackend(t);
  const before = dispatchRows(directory);
  assert.equal(before.length, 1);
  const execution = "database.prepare(dispatchCreateSql(pending)).get({ ...key, association });";
  mutate(
    directory,
    create,
    `const updated = ${execution}`,
    `if (privateDispatch) {
      const writes = { extra: database.prepare(dispatchCreateSql(pending)) };
      const extra = writes.extra;
      extra.get({ ...key, association });
    }
    const updated = ${execution}`,
  );
  const after = dispatchRows(directory);
  const indirect = after.find(({ execution }) => execution === "extra.get");
  assert.equal(after.length, 2);
  assert.ok(indirect);
  assert.equal(indirect.expression, before[0].expression);
  const source = readFileSync(join(directory, backend, create), "utf8");
  assert.equal(source.slice(indirect.start, indirect.end), "extra.get({ ...key, association })");
});

test("reports a prepared write escaping to an unverified caller", (t) => {
  const directory = temporaryBackend(t);
  const execution = "database.prepare(dispatchCreateSql(pending)).get({ ...key, association });";
  mutate(
    directory,
    create,
    `const updated = ${execution}`,
    `if (privateDispatch) {
      const execute = ({ extra }: { extra: ReturnType<typeof database.prepare> }) =>
        extra.get({ ...key, association });
      execute({ extra: database.prepare(dispatchCreateSql(pending)) });
    }
    const updated = ${execution}`,
  );
  assert.equal(dispatchRows(directory).length, 1);
  const uncertain = physicalRows(directory).filter(
    ({ file, owner, unresolved }) =>
      file === create && owner === "dispatchAntigravityFirstWrite" && unresolved,
  );
  assert.equal(uncertain.length, 1);
  assert.equal(
    uncertain[0].execution,
    "execute({ extra: database.prepare(dispatchCreateSql(pending)) })",
  );
});

test("reports opaque prepared SQL escaping from an aliased database receiver", (t) => {
  const directory = temporaryBackend(t);
  const execution = "database.prepare(dispatchCreateSql(pending)).get({ ...key, association });";
  mutate(
    directory,
    create,
    `const updated = ${execution}`,
    `if (privateDispatch) {
      const connection = database;
      const createSql = (condition: string) => {
        if (condition) return dispatchCreateSql(condition);
        return dispatchCreateSql("");
      };
      const execute = ({ extra }: { extra: ReturnType<typeof connection.prepare> }) =>
        extra.get({ ...key, association });
      execute({ extra: connection.prepare(createSql(pending)) });
    }
    const updated = ${execution}`,
  );
  assert.equal(dispatchRows(directory).length, 1);
  const uncertain = physicalRows(directory).find(
    ({ file, owner, unresolved, execution }) =>
      file === create &&
      owner === "dispatchAntigravityFirstWrite" &&
      unresolved &&
      execution === "execute({ extra: connection.prepare(createSql(pending)) })",
  );
  assert.ok(uncertain);
});

test("keeps an unresolved computed use alongside a known prepared execution", (t) => {
  const directory = temporaryBackend(t);
  const execution = "database.prepare(dispatchCreateSql(pending)).get({ ...key, association });";
  mutate(
    directory,
    create,
    `const updated = ${execution}`,
    `const writes = { extra: database.prepare(dispatchCreateSql(pending)) };
    const updated = writes.extra.get({ ...key, association });
    const field = String(privateDispatch ? "extra" : "");
    writes[field]?.get({ ...key, association });`,
  );
  const [resolved] = dispatchRows(directory);
  assert.equal(dispatchRows(directory).length, 1);
  assert.equal(resolved.execution, "writes.extra.get");
  const uncertain = physicalRows(directory).find(
    ({ file, owner, unresolved, execution }) =>
      file === create &&
      owner === "dispatchAntigravityFirstWrite" &&
      unresolved &&
      execution === "writes[field]",
  );
  assert.ok(uncertain);
});

test("detects a WHERE change inside the imported dispatch factory at its execution site", (t) => {
  const directory = temporaryBackend(t);
  const before = dispatchRows(directory);
  assert.equal(before.length, 1);
  assert.match(before[0].expression, /SET phase = 'dispatched' , ledger_row_state = 'dispatched'/u);
  assert.match(before[0].expression, /AND phase = 'prepared' AND result IS NULL/u);

  mutate(
    directory,
    registration,
    "AND phase='prepared' AND result IS NULL${pending} RETURNING evidence",
    "AND phase='dispatched' AND result IS NULL${pending} RETURNING evidence",
  );
  const after = dispatchRows(directory);
  assert.equal(after.length, 1);
  assert.equal(after[0].line, before[0].line);
  assert.equal(after[0].column, before[0].column);
  assert.match(after[0].expression, /AND phase = 'dispatched' AND result IS NULL/u);
  assert.doesNotMatch(after[0].expression, /AND phase = 'prepared'/u);
});

test("counts each origin INSERT execution and resolves the registered columns", (t) => {
  const directory = temporaryBackend(t);
  const before = originRows(directory);
  assert.equal(before.length, 1);
  assert.match(
    before[0].expression,
    /INSERT INTO managed_session_origins \( session_id , create_request_id , native_id , device_id , workspace_id , runtime_boot_id , cli_database_identity , request_fingerprint , claim_id , created_at , origin_state \)/u,
  );

  mutate(
    directory,
    create,
    /(const origin = )(database\s*\.prepare\(insertCreateOriginSql\)[\s\S]*?;)(\s*if \(privateSettlement && origin\.changes)/u,
    "$1$2\n        if (privateSettlement) $2$3",
  );
  const after = originRows(directory);
  assert.equal(after.length, 2);
  assert.notEqual(after[0].line, after[1].line);
  assert.equal(after[0].expression, before[0].expression);
  assert.equal(after[1].expression, before[0].expression);
});

test("separates the executed binding and delegated writes from prepare-only statements", (t) => {
  const directory = temporaryBackend(t, [create, registration, bindings, transitionSink]);
  const rows = physicalRows(directory);
  assert.equal(rows.filter(({ file }) => file === registration).length, 0);
  const writes = rows.filter(
    ({ file, table }) => file === bindings && table === "managed_bindings",
  );
  const insert = writes.filter(({ operation }) => operation === "INSERT INTO");
  assert.equal(insert.length, 1);
  assert.match(
    insert[0].expression,
    /INSERT INTO managed_bindings \( session_id , provider , native_id , slot_id/u,
  );

  const commits = rows.filter(
    ({ file, owner }) => file === transitionSink && owner === "commitManagedRecord",
  );
  assert.equal(commits.length, 6);
  for (const table of ["orchestration_leads", "claude_host_states"])
    assert.deepEqual(
      commits.filter((row) => row.table === table).map((row) => row.operation),
      ["DELETE FROM", "INSERT INTO", "UPDATE"],
    );

  mutate(directory, bindings, "database.prepare(insertBinding).run(binding)", "{ changes: 1 }");
  assert.equal(
    physicalRows(directory).filter(
      ({ file, table, operation }) =>
        file === bindings && table === "managed_bindings" && operation === "INSERT INTO",
    ).length,
    0,
  );
});

const managedAffiliation = "sessions/managed-affiliation-epoch.ts";
const catalogAffiliation = "sessions/session-affiliation-epoch.ts";
const sessionStore = "session-store.ts";

test("independently resolves each affiliation DDL, initialization write and fixed schema query", (t) => {
  const directory = temporaryBackend(t, [managedAffiliation, catalogAffiliation]);
  const rows = physicalRows(directory);
  assert.equal(rows.length, 23);
  assert.equal(rows.filter(({ operation }) => operation === "CREATE TABLE").length, 2);
  assert.equal(rows.filter(({ operation }) => operation === "CREATE TRIGGER").length, 15);
  assert.equal(rows.filter(({ table }) => table === "schema_meta").length, 1);
  assert.ok(
    rows.every(({ confidence, unresolved }) => confidence === "confirmed-write" && !unresolved),
  );
  assert.ok(rows.every(({ owner }) => owner !== "readSchema" && owner !== "installedSchema"));

  mutate(
    directory,
    catalogAffiliation,
    "${write}\nEND`",
    "${write}\nDELETE FROM managed_commands WHERE request_id='unexpected';\nEND`",
  );
  const changed = physicalRows(directory);
  const changedTriggers = changed.filter(
    ({ file, operation }) => file === catalogAffiliation && operation === "CREATE TRIGGER",
  );
  assert.equal(changedTriggers.length, 12);
  assert.ok(
    changedTriggers.every(({ expression }) => expression.includes("DELETE FROM managed_commands")),
  );
  assert.equal(changed.length, rows.length);
});

test("treats an unfrozen schema definition as an unresolved protected execution", (t) => {
  const directory = temporaryBackend(t, [managedAffiliation, catalogAffiliation]);
  mutate(directory, catalogAffiliation, "const schema = Object.freeze([", "const schema = ([");
  const rows = physicalRows(directory).filter(({ file }) => file === catalogAffiliation);
  assert.equal(rows.filter(({ operation }) => /^CREATE/.test(operation)).length, 0);
  assert.equal(
    rows.filter(({ unresolved, expression }) => unresolved && expression === "statement.sql")
      .length,
    1,
  );
});

test("scopes catalog replacement to its two tables and exposes each predicate alternative", (t) => {
  const directory = temporaryBackend(t, [sessionStore]);
  const deletes = () => physicalRows(directory).filter(({ owner }) => owner === "replaceRows");
  const original = deletes();
  assert.deepEqual(original.map(({ table }) => table).sort(), [
    "conversation_collection_sessions",
    "conversation_sessions",
  ]);
  for (const { expression, confidence } of original) {
    assert.equal(confidence, "confirmed-write");
    for (const predicate of [
      "workspace_id = ? AND agent = ? AND id NOT IN",
      "workspace_id = ? AND agent = ? AND id IN",
      "NOT IN ( SELECT value FROM json_each ( ? ) ) AND id NOT IN",
    ])
      assert.ok(expression.includes(predicate), expression);
  }
  mutate(
    directory,
    sessionStore,
    "${scope} AND id NOT IN (SELECT value FROM json_each(?))",
    "${scope} AND id IN (SELECT value FROM json_each(?))",
  );
  assert.equal(deletes().length, 2);
  assert.ok(
    deletes().every(({ expression }) => original.every((row) => row.expression !== expression)),
  );
});

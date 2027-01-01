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

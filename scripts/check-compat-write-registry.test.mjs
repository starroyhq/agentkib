import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { transitionWritePorts } from "../apps/desktop/test/fixtures/transition-write-ports.mjs";
import { debtPath, witnessExecutionErrors } from "./compat-write-registry-evidence.mjs";
import {
  phaseForReport,
  registryPath,
  validateCompatWriteRegistry,
} from "./check-compat-write-registry.mjs";
import { scanCompatWritePorts, scanPhysicalWritePorts } from "./scan-compat-write-ports.mjs";
import {
  executeCompatWitnesses,
  executeRegisteredMemberBaselines,
  prepareWriteWitnessWorktree,
  removeWriteWitnessWorktree,
} from "./run-compat-write-witnesses.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const registry = JSON.parse(readFileSync(join(root, registryPath), "utf8"));

function realFixtureRoot() {
  const fixtureRoot = mkdtempSync(join(tmpdir(), "compat-write-registry-real-"));
  const files = new Set();
  for (const port of registry.writePorts) {
    files.add(port.callPoint.file);
    files.add(port.allow.witness.file);
    files.add(port.withhold.witness.file);
    if (port.physicalWitness) files.add(port.physicalWitness.file);
  }
  for (const file of files) {
    const target = join(fixtureRoot, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(root, file), target);
  }
  return fixtureRoot;
}

test("accepts the registry against the real production and witness files", () => {
  assert.deepEqual(validateCompatWriteRegistry(registry, root), []);
});

test("reports G0/G1 debt without blocking the advisory CI invocation", () => {
  const script = join(root, "scripts/check-compat-write-registry.mjs");
  const advisory = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });
  assert.equal(advisory.status, 0);
  assert.match(
    `${advisory.stdout}${advisory.stderr}`,
    /Compatibility write-port debt report \(G0\)/,
  );
  const hard = spawnSync(process.execPath, [script, "--hard"], { cwd: root, encoding: "utf8" });
  assert.notEqual(hard.status, 0);
});

test("keeps migrated and retired domains at G2", () => {
  const phase = phaseForReport({
    classification: {
      violation: 0,
      legacyRegistered: 0,
      migrated: 8,
      retired: 3,
    },
    drift: { missing: [], stale: [] },
  });
  assert.deepEqual(phase, { current: "G2", green: true, next: "H3" });
});

test("detects managed dispatch without its lock-time authority in the named refusal assertion", () => {
  const port = registry.writePorts.find((entry) => entry.id === "managed-command-dispatch");
  const result = executeCompatWitnesses({ ...registry, writePorts: [port] });
  assert.equal(result.mutations.length, 2);
  assert.ok(result.mutations.every(({ result: status }) => status === "red"));
  const refusal = result.mutations.find(({ kind }) => kind === "withhold");
  assert.equal(refusal.directional, true);
  assert.match(refusal.detail, /^AssertionError: withhold-managed-dispatch-after-authority-loss:/);
  assert.equal(result.completed, true);
});

test("detects an unguarded AGY native approval reply in the named refusal assertion", () => {
  const port = registry.writePorts.find((entry) => entry.id === "antigravity-native-frame");
  const result = executeCompatWitnesses({ ...registry, writePorts: [port] });
  assert.deepEqual(
    result.mutations.map(({ kind, result: status }) => [kind, status]),
    [
      ["allow", "red"],
      ["withhold", "red"],
      ["physical", "red"],
    ],
  );
  const refusal = result.mutations.find(({ kind }) => kind === "withhold");
  assert.equal(refusal.directional, true);
  assert.match(refusal.detail, /^AssertionError: withhold-native-approval-reply:/);
  assert.equal(result.completed, true);
});

test("executes every positive, refusal and physical case of the evidenced write members", () => {
  const ports = registry.writePorts.filter(({ members }) => members?.length);
  const results = executeRegisteredMemberBaselines(registry);
  assert.equal(
    results.length,
    ports.reduce((count, port) => count + (port.physicalWrite ? 3 : 2), 0),
  );
  const failed = results.filter(({ result }) => result !== "passed");
  assert.deepEqual(failed, []);
  assert.ok(results.every(({ names }) => names.length > 0));
});

test("detects a source marker removed from a real temporary copy", () => {
  const fixtureRoot = realFixtureRoot();
  try {
    const call = registry.writePorts[0].callPoint;
    const file = join(fixtureRoot, call.file);
    const marker = `/* write-port: ${registry.writePorts[0].id} */\n`;
    writeFileSync(file, readFileSync(file, "utf8").replace(marker, ""));
    const errors = validateCompatWriteRegistry(registry, fixtureRoot).join("\n");
    assert.match(errors, /unexpected write port managed-command-dispatch/);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("detects a new source write marker in a real temporary copy", () => {
  const fixtureRoot = realFixtureRoot();
  try {
    const call = registry.writePorts[0].callPoint;
    const file = join(fixtureRoot, call.file);
    const source = readFileSync(file, "utf8");
    writeFileSync(
      file,
      `${source}\n/* write-port: scanner-injected */\nexport function scannerInjected(database) { database.prepare("UPDATE managed_commands SET phase='prepared'").run(); }\n`,
    );
    const scanned = scanCompatWritePorts(fixtureRoot);
    assert.ok(scanned.ports.some((port) => port.id === "scanner-injected"));
    const errors = validateCompatWriteRegistry(registry, fixtureRoot).join("\n");
    assert.match(errors, /missing source write port scanner-injected/);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("detects an unmarked managed-table UPDATE in a real temporary copy", () => {
  const fixtureRoot = realFixtureRoot();
  try {
    const call = registry.writePorts[0].callPoint;
    const file = join(fixtureRoot, call.file);
    const source = readFileSync(file, "utf8");
    writeFileSync(
      file,
      `${source}\nexport function unmarkedPhysicalWrite(database) { database.prepare("UPDATE managed_commands SET phase='prepared'").run(); }\n`,
    );
    const physical = scanPhysicalWritePorts(fixtureRoot);
    assert.equal(
      physical.rows.filter(
        ({ source, owner, operation, table }) =>
          source === "sql" &&
          owner === "unmarkedPhysicalWrite" &&
          operation === "UPDATE" &&
          table === "managed_commands",
      ).length,
      1,
    );
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("detects managed-table UPDATEs with quoted and schema-qualified identifiers", () => {
  const fixtureRoot = realFixtureRoot();
  try {
    const call = registry.writePorts[0].callPoint;
    const file = join(fixtureRoot, call.file);
    const source = readFileSync(file, "utf8");
    writeFileSync(
      file,
      `${source}\nexport function quotedPhysicalWrites(database) {\n` +
        `  database.prepare('UPDATE "managed_commands" SET phase=\\'prepared\\'').run();\n` +
        `  database.prepare('UPDATE main.[managed_commands] SET phase=\\'prepared\\'').run();\n` +
        `  database.prepare("UPDATE \`managed_commands\` SET phase='prepared'").run();\n` +
        `}\n`,
    );
    const physical = scanPhysicalWritePorts(fixtureRoot);
    const quoted = physical.rows.filter(
      (row) => row.source === "sql" && row.owner === "quotedPhysicalWrites",
    );
    assert.equal(quoted.length, 3);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("keeps activity storage writes statically visible", () => {
  const source = readFileSync(
    join(root, "packages/backend/src/sessions/activity-storage.ts"),
    "utf8",
  );
  assert.doesNotMatch(source, /(?:INSERT|UPDATE|DELETE)[^`\n]*\\$\\{table\\}/);
  const physical = scanPhysicalWritePorts(root);
  assert.ok(physical.rows.some((row) => row.file === "sessions/activity-storage.ts"));
});

function copyToFixture(fixtureRoot, path) {
  const target = join(fixtureRoot, path);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(join(root, path), target);
}

function runCli(fixtureRoot, args = [], env = {}) {
  const result = spawnSync(process.execPath, ["scripts/check-compat-write-registry.mjs", ...args], {
    cwd: fixtureRoot,
    env: {
      ...process.env,
      COMPAT_WRITE_REGISTRY_HARD_GATE: "0",
      COMPAT_WRITE_REGISTRY_BASE_SHA: "",
      ...env,
    },
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });
  const prefix = "Compatibility write-port reconciliation ";
  const line = result.stdout?.split("\n").find((entry) => entry.startsWith(prefix));
  assert.ok(line, result.stderr || result.error?.message);
  return { ...result, report: JSON.parse(line.slice(prefix.length)) };
}

function withCliFixture(files, verify) {
  const fixtureRoot = mkdtempSync(join(tmpdir(), "compat-write-registry-cli-"));
  const physicalFiles = registry.writePorts
    .filter((port) => files.includes(port.callPoint.file) && port.members)
    .flatMap((port) => [
      ...(port.physicalWitness ? [port.physicalWitness.file] : []),
      ...port.members.flatMap((member) => [
        `packages/backend/src/${member.file}`,
        ...(member.guards ?? (member.guard ? [member.guard] : [])).map(
          ({ file }) => `packages/backend/src/${file}`,
        ),
      ]),
    ]);
  try {
    for (const file of [
      "scripts/check-compat-write-registry.mjs",
      "scripts/compat-write-registry-evidence.mjs",
      "scripts/compat-write-port-transitions.mjs",
      "scripts/compat-write-witness-source.mjs",
      "scripts/scan-compat-write-ports.mjs",
      "scripts/scan-compat-sql-executions.mjs",
      "scripts/run-compat-write-witnesses.mjs",
      "apps/desktop/test/fixtures/transition-write-port-inventory.mjs",
      "apps/desktop/test/fixtures/transition-write-ports.mjs",
      "apps/desktop/test/fixtures/worker-effect-acp-boundary.mjs",
      "apps/web/package.json",
      "package.json",
      ...new Set([...files, ...physicalFiles]),
    ])
      copyToFixture(fixtureRoot, file);
    for (const directory of ["node_modules", "apps/web/node_modules"])
      symlinkSync(join(root, directory), join(fixtureRoot, directory), "dir");
    verify(fixtureRoot, (args, env) => runCli(fixtureRoot, args, env));
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

function freezeCliFixture(fixture, fixtureRegistry, reverse) {
  const selected = fixtureRegistry.writePorts.flatMap(({ members }) => members ?? []);
  reverse = [
    ...reverse,
    ...transitionWritePorts.filter(
      (row) =>
        !reverse.includes(row) &&
        selected.some(
          ({ file, owner, expression }) =>
            row.file === file &&
            row.owner === owner &&
            (row.expression === expression ||
              (file === "sessions/queue-evidence-commit.ts" &&
                row.expression === "mark.run(requestId)")),
        ),
    ),
  ];
  const registryFile = join(fixture, registryPath);
  mkdirSync(dirname(registryFile), { recursive: true });
  writeFileSync(registryFile, JSON.stringify(fixtureRegistry));
  writeFileSync(
    join(fixture, "apps/desktop/test/fixtures/transition-write-ports.mjs"),
    `export const transitionWritePorts = ${JSON.stringify(reverse)};\n`,
  );
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
      import { readFileSync, writeFileSync } from "node:fs";
      import { auditTransitionWritePorts } from "./apps/desktop/test/fixtures/transition-write-port-inventory.mjs";
      import { physicalReport, registryPath } from "./scripts/check-compat-write-registry.mjs";
      import { debtPath, freezeCompatWriteDebt } from "./scripts/compat-write-registry-evidence.mjs";
      import { scanPhysicalWritePorts } from "./scripts/scan-compat-write-ports.mjs";
      const registry = JSON.parse(readFileSync(registryPath, "utf8"));
      const physical = scanPhysicalWritePorts();
      const reverse = auditTransitionWritePorts(undefined, { diagnosticOnly: true });
      if (physical.errors.length) throw new Error(physical.errors.join("\\n"));
      const { debt } = physicalReport(registry, physical, reverse);
      writeFileSync(debtPath, JSON.stringify(freezeCompatWriteDebt(debt, registry)));
    `,
    ],
    { cwd: fixture },
  );
}

test("reconciles a real moved SQL site only while its old write is absent and bindings stay identical", () => {
  withCliFixture([], (fixture, run) => {
    const backend = join(fixture, "packages/backend/src");
    const oldFile = "old-receipt.ts";
    const newFile = "replacement-receipt.ts";
    const oldPath = join(backend, oldFile);
    const newPath = join(backend, newFile);
    const path = join(fixture, "docs/development/compat-write-port-transitions.json");
    const source = `export function record(db, id, otherId) {
      db.prepare("UPDATE lead_report_submit_attempts SET phase='dispatched' WHERE request_id=?").run(id);
    }\n`;
    const git = (...args) =>
      execFileSync("git", args, { cwd: fixture, encoding: "utf8", stdio: "pipe" });
    mkdirSync(backend, { recursive: true });
    writeFileSync(oldPath, source);
    freezeCliFixture(fixture, { schemaVersion: 1, writePorts: [] }, []);
    git("init", "-q");
    git("add", "packages", "docs", "apps/desktop/test/fixtures");
    git(
      "-c",
      "user.name=Write-port fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "-qm",
      "baseline",
    );
    const base = git("rev-parse", "HEAD").trim();
    const site = {
      owner: "record",
      operation: "UPDATE",
      table: "lead_report_submit_attempts",
      expression:
        "UPDATE lead_report_submit_attempts SET phase = 'dispatched' WHERE request_id = ?",
    };
    const move = {
      kind: "same-effect",
      from: { file: oldFile, ...site },
      to: { file: newFile, ...site },
    };
    const manifest = { schemaVersion: 1, basis: base, moves: [move] };
    const present = (value) => writeFileSync(path, JSON.stringify(value));
    const verify = () => run([], { COMPAT_WRITE_REGISTRY_BASE_SHA: base });
    rmSync(oldPath);
    writeFileSync(newPath, source);
    present(manifest);
    const migrated = verify();
    assert.equal(migrated.status, 0, migrated.stderr);
    assert.equal(migrated.report.movedWritePorts.length, 1);
    assert.equal(migrated.report.rawNewDebt.length, 1);
    assert.deepEqual(migrated.report.newDebt, []);

    writeFileSync(oldPath, source);
    assert.match(verify().stderr, /no unique retired predecessor/);
    rmSync(oldPath);

    writeFileSync(newPath, source.replace(".run(id)", ".run(otherId)"));
    assert.match(verify().stderr, /different effects, binding or classification/);

    const predicate = "request_id = ? AND phase = 'prepared'";
    writeFileSync(newPath, source.replace("request_id=?", "request_id=? AND phase='prepared'"));
    present({
      ...manifest,
      moves: [
        {
          ...move,
          to: { ...move.to, expression: site.expression.replace("request_id = ?", predicate) },
        },
      ],
    });
    assert.match(verify().stderr, /different effects, binding or classification/);

    writeFileSync(newPath, source);
    present({ ...manifest, moves: [move, move] });
    assert.match(verify().stderr, /no unique retired predecessor/);
    present(manifest);
    const restored = verify();
    assert.equal(restored.status, 0, restored.stderr);
    assert.deepEqual(restored.report, migrated.report);
  });
});

const refusalPortIds = ["antigravity-native-frame", "managed-command-dispatch"];

function refusalRegistry() {
  return {
    schemaVersion: registry.schemaVersion,
    writePorts: structuredClone(
      refusalPortIds.map((id) => registry.writePorts.find((port) => port.id === id)),
    ),
  };
}

test("the CLI binds refusal witnesses to the write attempt whose result reaches the oracle", () => {
  const scoped = refusalRegistry();
  const callFiles = new Set(scoped.writePorts.map((port) => port.callPoint.file));
  scoped.writePorts.push(
    ...registry.writePorts.filter(
      (port) => callFiles.has(port.callPoint.file) && !refusalPortIds.includes(port.id),
    ),
  );
  const files = scoped.writePorts.flatMap((port) => [
    port.callPoint.file,
    port.allow.witness.file,
    port.withhold.witness.file,
  ]);
  withCliFixture([...new Set(files)], (fixture, run) => {
    freezeCliFixture(fixture, scoped, []);
    const baseline = run();
    assert.equal(baseline.status, 0, baseline.stderr);
    const config = join(fixture, registryPath);
    for (const [index, field, value] of [
      [0, "entry", "fixture"],
      [1, "entry", "privateClaimRow"],
      [0, "operation", "worker_send"],
      [1, "operation", "live"],
      [
        1,
        "caseName",
        "rechecks released pending with disappears before settings (allowed false, dispatch lock true)",
      ],
    ]) {
      const variant = structuredClone(scoped);
      variant.writePorts[index].withhold.witness[field] = value;
      writeFileSync(config, JSON.stringify(variant));
      const result = run();
      assert.equal(result.status, 1, result.stderr);
      assert.deepEqual(result.report.newDebt, []);
      assert.match(
        result.stderr,
        new RegExp(`writePorts\\[${index}\\]\\.withhold: write-attempt binding drift`),
      );
    }
    writeFileSync(config, JSON.stringify(scoped));

    const approval = join(fixture, scoped.writePorts[0].withhold.witness.file);
    const source = readFileSync(approval, "utf8");
    const projection = "outcome: refusal.controlOutcome, reason: refusal.reason";
    assert.equal(source.split(projection).length, 2);
    // The real approval call is still present. The oracle now reads the earlier send.
    writeFileSync(
      approval,
      source.replace(projection, "outcome: sent.controlOutcome, reason: sent.reason"),
    );
    const misboundResult = run();
    assert.equal(misboundResult.status, 1, misboundResult.stderr);
    assert.match(misboundResult.stderr, /writePorts\[0\]\.withhold: write-attempt binding drift/);
    writeFileSync(approval, source);
    const restored = run();
    assert.equal(restored.status, 0, restored.stderr);
    assert.deepEqual(restored.report, baseline.report);
  });
});

test("standalone witness execution rejects unrelated operations and read-only entries", () => {
  const scoped = refusalRegistry();
  scoped.writePorts[0].withhold.witness.operation = "worker_send";
  scoped.writePorts[1].withhold.witness.entry = "privateClaimRow";
  const result = executeCompatWitnesses(scoped);
  assert.equal(result.completed, false);
  assert.deepEqual(
    result.baselines.map(({ id, kind, result }) => [id, kind, result]),
    [
      ["antigravity-native-frame", "allow", "passed"],
      ["antigravity-native-frame", "withhold", "invalid"],
      ["antigravity-native-frame", "physical", "passed"],
      ["managed-command-dispatch", "allow", "passed"],
      ["managed-command-dispatch", "withhold", "invalid"],
    ],
  );
  assert.deepEqual(
    result.mutations.map(({ id, kind, result, detail }) => [
      id,
      kind,
      result,
      kind === "withhold" ? detail : null,
    ]),
    [
      ["antigravity-native-frame", "allow", "red", null],
      ["antigravity-native-frame", "withhold", "unexecuted", "write-attempt binding drift"],
      ["antigravity-native-frame", "physical", "red", null],
      ["managed-command-dispatch", "allow", "red", null],
      ["managed-command-dispatch", "withhold", "unexecuted", "write-attempt binding drift"],
    ],
  );
});

test("blocks revived and unmarked writes and synchronized marker and registry deletion", () => {
  const fixture = prepareWriteWitnessWorktree();
  try {
    const { basis } = JSON.parse(
      readFileSync(join(fixture, "docs/development/compat-write-port-transitions.json"), "utf8"),
    );
    const run = () => runCli(fixture, [], { COMPAT_WRITE_REGISTRY_BASE_SHA: basis });
    const baseline = run();
    assert.equal(baseline.status, 0, baseline.stderr);
    assert.deepEqual(baseline.report.newDebt, []);
    assert.deepEqual(
      baseline.report.retiredWritePorts.map(({ id }) => id),
      ["codex-owner-wait-delivering", "antigravity-private-terminal-completion"],
    );

    const ownerWait = join(fixture, "packages/backend/src/agents/codex/owner-wait.ts");
    const currentOwnerWait = readFileSync(ownerWait, "utf8");
    const dispatchEntry =
      "    const markBusinessDispatch = (targetSource: EffectSourceCheck | undefined) => {";
    assert.equal(currentOwnerWait.split(dispatchEntry).length, 2);
    const retiredWrite = `    const beforeDispatch = () =>
      this.#withTable(false, (db) => db
        .prepare("UPDATE codex_owner_wait SET delivering=1 WHERE session_id=? AND request_id=? AND boot_id=? AND delivering=0")
        .run(request.sessionId, request.requestId, this.deps.bootId));
${dispatchEntry}
      if (worker) {
        beforeDispatch();
        return;
      }`;
    writeFileSync(ownerWait, currentOwnerWait.replace(dispatchEntry, retiredWrite));
    const revived = run();
    assert.equal(revived.status, 1, revived.stderr);
    assert.deepEqual(revived.report.newDebt, []);
    assert.match(
      revived.stderr,
      /retired write-port reappeared: agents\/codex\/owner-wait.ts#beforeDispatch/,
    );
    writeFileSync(ownerWait, currentOwnerWait);

    const terminal = join(fixture, "packages/backend/src/sessions/managed-command-completion.ts");
    const terminalSource = readFileSync(terminal, "utf8");
    const writeEvidence = "      if (agyManaged)\n        database\n          .prepare(";
    assert.equal(terminalSource.split(writeEvidence).length, 2);
    writeFileSync(
      terminal,
      terminalSource.replace(
        writeEvidence,
        `      if (agyManaged && durableEvidence)
        database
          .prepare(
            "UPDATE managed_commands SET ledger_row_state='resolved',preservation_state=?,settlement_state=? WHERE request_id=?",
          )
          .run(
            submittedPreservationState(completed),
            submittedSettlementState(completed),
            row.request_id,
          );
      else ${writeEvidence.trimStart()}`,
      ),
    );
    const revivedTerminal = run();
    assert.equal(revivedTerminal.status, 1, revivedTerminal.stderr);
    assert.deepEqual(revivedTerminal.report.newDebt, []);
    assert.match(
      revivedTerminal.stderr,
      /retired write-port reappeared: sessions\/managed-command-completion.ts#observeManagedCommandCompletion/,
    );
    writeFileSync(terminal, terminalSource);

    const path = join(fixture, "packages/backend/src/sessions/queue-evidence-commit.ts");
    const marker = "  const mark = database.prepare(";
    const input = readFileSync(path, "utf8");
    const injected = '  database.prepare("UPDATE managed_commands SET phase=phase WHERE 0").run();';
    assert.ok(input.includes(marker));
    writeFileSync(path, input.replace(marker, `${injected}\n${marker}`));
    const unmarked = run();
    assert.equal(unmarked.status, 1, unmarked.stderr);
    assert.ok(unmarked.report.canonicalRows > baseline.report.canonicalRows);
    assert.match(
      unmarked.stderr,
      /new write-port debt: sessions\/queue-evidence-commit.ts:\d+:\d+ dispatchManagedCommandInTransaction UPDATE managed_commands/,
    );
    writeFileSync(path, input);
    assert.deepEqual(run().report, baseline.report);

    const id = "antigravity-prompt-terminal";
    const port = registry.writePorts.find((entry) => entry.id === id);
    const portPath = join(fixture, port.callPoint.file);
    const original = readFileSync(portPath, "utf8");
    const annotation = `/* write-port: ${id} */`;
    assert.ok(original.includes(annotation));
    writeFileSync(portPath, original.replace(annotation, ""));
    writeFileSync(
      join(fixture, registryPath),
      JSON.stringify({
        ...registry,
        writePorts: registry.writePorts.filter((entry) => entry.id !== id),
      }),
    );
    const unregistered = run();
    assert.equal(unregistered.status, 1, unregistered.stderr);
    assert.equal(unregistered.report.canonicalRows, baseline.report.canonicalRows);
    assert.deepEqual(unregistered.report.changedRegistrations, [id]);
    assert.match(
      unregistered.stderr,
      /frozen write-port registration drift: antigravity-prompt-terminal/,
    );

    writeFileSync(portPath, original);
    copyToFixture(fixture, registryPath);
    const restored = run();
    assert.equal(restored.status, 0, restored.stderr);
    assert.deepEqual(restored.report, baseline.report);

    const frozenPath = join(fixture, debtPath);
    const frozen = JSON.parse(readFileSync(frozenPath, "utf8"));
    const [existing] = Object.keys(frozen.occurrences);
    frozen.occurrences[existing] += 1;
    writeFileSync(frozenPath, JSON.stringify(frozen));
    const rebaselined = run();
    assert.equal(rebaselined.status, 1, rebaselined.stderr);
    assert.deepEqual(rebaselined.report.newDebt, []);
    assert.match(rebaselined.stderr, new RegExp(`frozen debt grew: ${existing}`));
  } finally {
    removeWriteWitnessWorktree(fixture);
  }
});

function withDispatchWriteFixture(verify) {
  const directory = "packages/backend/src/agents/antigravity";
  const file = `${directory}/create-first-write.ts`;
  withCliFixture([file, `${directory}/create-registration.ts`], (fixture, run) => {
    freezeCliFixture(fixture, { schemaVersion: 1, writePorts: [] }, []);
    const baseline = run();
    assert.equal(baseline.status, 0, baseline.stderr);
    const path = join(fixture, file);
    const source = readFileSync(path, "utf8");
    const prepare = "database.prepare(dispatchCreateSql(pending))";
    const args = "{ ...key, association }";
    const dispatch = `const updated = ${prepare}.get(${args});`;
    assert.equal(source.split(dispatch).length, 2);
    const replaceDispatch = (replacement) => {
      writeFileSync(path, source.replace(dispatch, replacement));
      return run();
    };
    verify({ baseline, prepare, args, dispatch, replaceDispatch });

    const restored = replaceDispatch(dispatch);
    assert.equal(restored.status, 0, restored.stderr);
    assert.deepEqual(restored.report, baseline.report);
  });
}

test("the CLI accounts for accessor writes and passes proved read and configuration uses", () => {
  withDispatchWriteFixture(({ baseline, prepare, args, dispatch, replaceDispatch }) => {
    const record = `const writes = { stmt: ${prepare}, get extra() { return this.stmt; } };`;
    const thenable = `const writes = [{ stmt: ${prepare}, get then() { this.stmt.get(${args}); return undefined; } }];`;
    const mixed = `const writes = [${prepare}, database.prepare("SELECT 1")];`;

    for (const [name, replacement, confidence, rowDelta] of [
      ["getter write", `${record} writes.extra.get(${args}); ${dispatch}`, "suspected-write", 1],
      ["direct write", `${record} writes.stmt.get(${args}); ${dispatch}`, "confirmed-write", 1],
      [
        "sole getter write",
        `${record} const updated = writes.extra.get(${args});`,
        "suspected-write",
        0,
      ],
      ["fixed read", `${mixed} writes.at(1)?.get(); ${dispatch}`, null, 0],
      [
        "statement configuration",
        `const writes = [${prepare}]; writes.at(0)?.setReadBigInts(false); ${dispatch}`,
        null,
        0,
      ],
      ["unread accessor", `${thenable} void writes.at(0); ${dispatch}`, null, 0],
      [
        "explicit accessor consumption",
        `${thenable} void writes.at(0)?.then; ${dispatch}`,
        "suspected-write",
        1,
      ],
      [
        "implicit accessor consumption",
        `${thenable} void (async () => { await writes.at(0); })(); ${dispatch}`,
        "suspected-write",
        1,
      ],
      ["empty bracket position", `${mixed} writes[2]?.get(); ${dispatch}`, null, 0],
      ["empty at position", `${mixed} writes.at(2)?.get(); ${dispatch}`, null, 0],
    ]) {
      const result = replaceDispatch(replacement);
      assert.equal(result.status, confidence ? 1 : 0, `${name}: ${result.stderr}`);
      assert.equal(result.report.canonicalRows, baseline.report.canonicalRows + rowDelta, name);
      if (confidence) {
        assert.equal(
          result.report.sqlWriteConfidence[confidence],
          baseline.report.sqlWriteConfidence[confidence] + 1,
          name,
        );
        assert.match(result.stderr, /new write-port debt: .* dispatchAntigravityFirstWrite /, name);
      } else {
        assert.deepEqual(result.report, baseline.report, name);
      }
    }
  });
});

test("the CLI classifies the SQL field at preparation time", () => {
  withDispatchWriteFixture(({ baseline, args, dispatch, replaceDispatch }) => {
    const sql = "dispatchCreateSql(pending)";
    const queries = 'const queries = { first: "SELECT 1", other: "SELECT 3" };';
    const select = "database.prepare(queries.first)";
    const write = `queries.first = ${sql};`;

    for (const [name, addition, confidence] of [
      ["direct write", `${queries} ${write} ${select}.get(${args});`, "confirmed-write"],
      ["array write", `${queries} ${write} [${select}].at(0)?.get(${args});`, "confirmed-write"],
      [
        "conditional write",
        `${queries} if (privateDispatch) ${write} ${select}.get(${args});`,
        "unproven",
      ],
      [
        "aliased write",
        `${queries} const alias = queries; alias.first = ${sql}; ${select}.get(${args});`,
        "unproven",
      ],
      [
        "last value is read",
        `${queries} ${write} queries.first = "SELECT 1"; ${select}.get();`,
        null,
      ],
      ["unrelated field", `${queries} queries.other = ${sql}; ${select}.get();`, null],
      ["late change", `${queries} const statement = ${select}; ${write} statement.get();`, null],
    ]) {
      const result = replaceDispatch(`${addition} ${dispatch}`);
      assert.equal(result.status, confidence ? 1 : 0, `${name}: ${result.stderr}`);
      if (!confidence) {
        assert.deepEqual(result.report, baseline.report, name);
        continue;
      }
      assert.equal(
        result.report.sqlWriteConfidence[confidence],
        baseline.report.sqlWriteConfidence[confidence] + 1,
        name,
      );
      assert.equal(result.report.canonicalRows, baseline.report.canonicalRows + 1, name);
      assert.match(result.stderr, /new write-port debt: .* dispatchAntigravityFirstWrite /, name);
    }

    const sole = replaceDispatch(`${queries} ${write} const updated = ${select}.get(${args});`);
    assert.equal(sole.report.canonicalRows, baseline.report.canonicalRows);
    assert.deepEqual(sole.report.sqlWriteConfidence, baseline.report.sqlWriteConfidence);
  });
});

test("pure draft evidence cannot match SQL on the same line", () => {
  const file = "agents/claude/claude-host-transaction.ts";
  const path = `packages/backend/src/${file}`;
  const reverse = transitionWritePorts.filter(
    (row) => row.file === file && row.expression === "state.settledRequests ??= []",
  );
  assert.equal(reverse.length, 1);
  withCliFixture([path], (fixture, run) => {
    freezeCliFixture(fixture, { schemaVersion: 1, writePorts: [] }, reverse);
    const baseline = run();
    assert.equal(baseline.status, 0, baseline.stderr);
    assert.equal(baseline.report.classification.exemptRead, 1);
    const filePath = join(fixture, path);
    const source = readFileSync(filePath, "utf8");
    const draft = "    state.settledRequests ??= [];";
    assert.ok(source.includes(draft));
    const prepare =
      '    const s = database.prepare("UPDATE managed_sessions SET record=record WHERE 0");';
    for (const update of [
      "    if (s.run().changes === 0) state.settledRequests ??= [];",
      "    if (s.run().changes === 0) {\n      state.settledRequests ??= [];\n    }",
    ]) {
      writeFileSync(filePath, source.replace(draft, `${prepare}\n${update}`));
      const result = run();
      assert.equal(result.status, 1, result.stderr);
      assert.equal(
        result.report.classification.exemptRead,
        baseline.report.classification.exemptRead,
      );
      assert.ok(result.report.classification.violation > baseline.report.classification.violation);
      assert.match(
        result.stderr,
        /new write-port debt: agents\/claude\/claude-host-transaction\.ts:\d+:\d+ commitClaudeHostTransaction UPDATE managed_sessions/,
      );
    }
    writeFileSync(filePath, source);
    const restored = run();
    assert.equal(restored.status, 0, restored.stderr);
    assert.deepEqual(restored.report, baseline.report);
  });
});

test("hard CLI refuses a debt-only G1 and unproven lifecycle changes to a real registered writer", () => {
  const port = structuredClone(
    registry.writePorts.find((entry) => entry.id === "antigravity-native-frame"),
  );
  delete port.members;
  port.classification = "legacy-registered";
  port.legacy = {
    physicalWrite: port.physicalWrite,
    hContract: {
      action: "send",
      writeSet: "one native frame",
      rollback: "before write",
      unknown: "manual hold",
    },
    scope: {
      owner: "host",
      physicalLibrary: "AGY",
      impactScope: "session",
      compatibilityVersion: "0.41.x",
    },
    transition: {
      reason: "awaiting migration",
      retirementCondition: "new path only",
      migrationTarget: "D",
      preconditions: "host owner",
      mutationWitness: "native frame",
      latestCheckpoint: "G1",
    },
    compat: { id: port.id, expiresAt: "0.42.0", cleanupStatus: "open" },
  };
  withCliFixture(
    [port.callPoint.file, port.allow.witness.file, port.withhold.witness.file],
    (fixture, run) => {
      const registered = registry.writePorts.find(({ id }) => id === port.id).members;
      const reverse = transitionWritePorts.filter(({ file, owner, expression }) =>
        registered.some(
          (site) => site.file === file && site.owner === owner && site.expression === expression,
        ),
      );
      assert.equal(reverse.length, 2);
      const isolatedRegistry = { schemaVersion: 1, writePorts: [port] };
      freezeCliFixture(fixture, isolatedRegistry, reverse);

      const advisory = run();
      assert.equal(advisory.status, 0, advisory.stderr);
      assert.deepEqual(advisory.report.phase, { current: "G1", green: false, next: "G2" });
      assert.equal(advisory.report.classification.legacyRegistered, 2);
      assert.doesNotMatch(advisory.stdout, /ports verified/);
      for (const [args, env] of [
        [["--hard"], {}],
        [[], { COMPAT_WRITE_REGISTRY_HARD_GATE: "1" }],
      ]) {
        const hard = run(args, env);
        assert.equal(hard.status, 1, hard.stderr);
        assert.match(hard.stderr, /hard gate requires G2 or later \(current: G1\)/);
        assert.doesNotMatch(hard.stdout, /ports verified/);
      }
      for (const classification of ["retired", "exempt-read", "migrated"]) {
        writeFileSync(
          join(fixture, registryPath),
          JSON.stringify({
            ...isolatedRegistry,
            writePorts: [{ ...port, classification }],
          }),
        );
        for (const [args, env] of [
          [[], {}],
          [["--hard"], {}],
          [[], { COMPAT_WRITE_REGISTRY_HARD_GATE: "1" }],
        ]) {
          const result = run(args, env);
          assert.equal(result.status, 1, result.stderr);
          assert.equal(result.report.phase.current, "G1");
          assert.equal(result.report.phase.green, false);
          assert.deepEqual(
            result.report.unprovenLifecycle.map(({ id, classification }) => [id, classification]),
            [[port.id, classification]],
          );
          assert.match(
            result.stderr,
            new RegExp(`${port.id}: ${classification} requires independent proof`),
          );
          assert.doesNotMatch(result.stdout, /ports verified/);
        }
      }
      writeFileSync(join(fixture, registryPath), JSON.stringify(isolatedRegistry));
      assert.deepEqual(run().report, advisory.report);
    },
  );
});

test("requires the exact allow, withhold and physical baseline and detection set", () => {
  const port = registry.writePorts.find((entry) => entry.id === "queued-upload-evidence");
  const scopedRegistry = { writePorts: [port] };
  const targets = [
    ["allow", "callPoint"],
    ["withhold", "callPoint"],
    ["physical", "physicalWrite"],
  ];
  const result = {
    completed: true,
    baselines: targets.map(([kind, target]) => ({ id: port.id, kind, target, result: "passed" })),
    mutations: targets.map(([kind, target]) => ({
      id: port.id,
      kind,
      target,
      result: "red",
      directional: kind === "withhold",
    })),
  };
  assert.deepEqual(witnessExecutionErrors(scopedRegistry, result), []);
  const genericRefusal = structuredClone(result);
  genericRefusal.mutations.find(({ kind }) => kind === "withhold").directional = false;
  assert.match(
    witnessExecutionErrors(scopedRegistry, genericRefusal).join("\n"),
    /queued-upload-evidence:withhold:callPoint has no refusal-specific detection/,
  );
  const withoutPhysicalBaseline = { ...result, baselines: result.baselines.slice(0, -1) };
  assert.match(
    witnessExecutionErrors(scopedRegistry, withoutPhysicalBaseline).join("\n"),
    /baselines: missing queued-upload-evidence:physical:physicalWrite/,
  );
  for (const status of ["invalid", "unexecuted", "nonAssertion", "stayedGreen"]) {
    const invalidPhysical = structuredClone(result);
    invalidPhysical.mutations[2].result = status;
    assert.match(
      witnessExecutionErrors(scopedRegistry, invalidPhysical).join("\n"),
      new RegExp(`physical:physicalWrite = ${status}`),
    );
  }
  assert.match(
    witnessExecutionErrors(scopedRegistry, { ...result, physicalInvalid: 1 }).join("\n"),
    /witness execution: physicalInvalid=1/,
  );
});

test("rejects a marker attached to a const instead of a declaration", () => {
  const fixtureRoot = realFixtureRoot();
  try {
    const call = registry.writePorts[0].callPoint;
    const file = join(fixtureRoot, call.file);
    const source = readFileSync(file, "utf8");
    writeFileSync(file, source.replace(`function ${call.symbol}`, `const ${call.symbol} =`));
    const errors = validateCompatWriteRegistry(registry, fixtureRoot).join("\n");
    assert.match(errors, /not attached to a function, method or class/);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("rejects an empty call-point field", () => {
  const bad = structuredClone(registry);
  bad.writePorts[0].callPoint.symbol = "";
  const errors = validateCompatWriteRegistry(bad, root).join("\n");
  assert.match(errors, /callPoint requires file and symbol/);
});

test("requires the full H contract for legacy-registered ports", () => {
  const bad = structuredClone(registry);
  bad.writePorts[0].classification = "legacy-registered";
  const errors = validateCompatWriteRegistry(bad, root).join("\n");
  assert.match(errors, /legacy-registered requires five bindings/);
});

test("accepts a complete legacy-registered contract without a D permit", () => {
  const good = structuredClone(registry);
  const port = good.writePorts[0];
  port.classification = "legacy-registered";
  port.dPermit = false;
  port.legacy = {
    physicalWrite: port.callPoint,
    hContract: {
      action: "send",
      writeSet: "managed_commands.result",
      rollback: "preserve prepared row",
      unknown: "manual hold",
    },
    scope: {
      owner: "legacy-host",
      physicalLibrary: "managed-ledger",
      impactScope: "single session",
      compatibilityVersion: "0.41.x",
    },
    transition: {
      reason: "awaiting D migration",
      retirementCondition: "all readers migrated",
      migrationTarget: "D root",
      preconditions: "H lease held",
      mutationWitness: "real entry mutation",
      latestCheckpoint: "G1",
    },
    compat: { id: port.id, expiresAt: "0.42.0", cleanupStatus: "open" },
  };
  assert.deepEqual(validateCompatWriteRegistry(good, root), []);
});

test("rejects a call point copied from another production file", () => {
  const bad = structuredClone(registry);
  bad.writePorts[0].callPoint = structuredClone(bad.writePorts[1].callPoint);
  const errors = validateCompatWriteRegistry(bad, root).join("\n");
  assert.match(errors, /callPoint drift from source/);
});

test("rejects a wrapper whose physical write binding drifts", () => {
  const bad = structuredClone(registry);
  bad.writePorts.find((port) => port.id === "queued-upload-evidence").physicalWrite.symbol =
    "missingPhysicalWrite";
  const errors = validateCompatWriteRegistry(bad, root).join("\n");
  assert.match(errors, /physicalWrite drift/);
});

test("rejects a witness that names a const instead of a production entry", () => {
  const bad = structuredClone(registry);
  bad.writePorts[0].allow.witness.entry = "const";
  const errors = validateCompatWriteRegistry(bad, root).join("\n");
  assert.match(errors, /anchor drift/);
});

test("rejects a same-name local function used as the witness entry", () => {
  const fixtureRoot = realFixtureRoot();
  try {
    const bad = structuredClone(registry);
    const witness = bad.writePorts[0].allow.witness;
    const file = join(fixtureRoot, witness.file);
    const source = readFileSync(file, "utf8");
    const anchorOffset = source.indexOf(witness.anchor);
    const callback = source.indexOf("=> {", anchorOffset);
    writeFileSync(
      file,
      `${source.slice(0, callback + 4)}\nfunction readControlReceipt() {}${source.slice(callback + 4)}`,
    );
    const errors = validateCompatWriteRegistry(bad, fixtureRoot).join("\n");
    assert.match(errors, /anchor drift/);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("rejects a witness operation bound to an unrelated production entry", () => {
  const bad = structuredClone(registry);
  const witness = bad.writePorts.find((port) => port.id === "antigravity-native-frame").allow
    .witness;
  witness.callPoint = bad.writePorts[0].callPoint;
  witness.operation = "worker_send";
  const errors = validateCompatWriteRegistry(bad, root).join("\n");
  assert.match(errors, /anchor drift/);
});

test("requires every witness to bind its operation and production call point", () => {
  const operationMissing = structuredClone(registry);
  delete operationMissing.writePorts[0].allow.witness.operation;
  assert.match(
    validateCompatWriteRegistry(operationMissing, root).join("\n"),
    /allow: witness requires operation/,
  );

  const callPointMissing = structuredClone(registry);
  delete callPointMissing.writePorts[0].allow.witness.callPoint;
  assert.match(
    validateCompatWriteRegistry(callPointMissing, root).join("\n"),
    /allow: witness requires callPoint\.file and callPoint\.symbol/,
  );

  const callPointDrift = structuredClone(registry);
  callPointDrift.writePorts[0].allow.witness.callPoint.symbol = "otherWritePoint";
  assert.match(
    validateCompatWriteRegistry(callPointDrift, root).join("\n"),
    /allow: witness callPoint must match write-point callPoint/,
  );
});

test("requires physical witnesses and rejects duplicate witness anchors", () => {
  const missing = structuredClone(registry);
  delete missing.writePorts.find((port) => port.id === "queued-upload-evidence").physicalWitness;
  assert.match(
    validateCompatWriteRegistry(missing, root).join("\n"),
    /physicalWrite requires physicalWitness/,
  );

  const operationMissing = structuredClone(registry);
  delete operationMissing.writePorts.find((port) => port.id === "queued-upload-evidence")
    .physicalWitness.operation;
  assert.match(
    validateCompatWriteRegistry(operationMissing, root).join("\n"),
    /physicalWrite requires physicalWitness/,
  );

  const callPointMissing = structuredClone(registry);
  delete callPointMissing.writePorts.find((port) => port.id === "queued-upload-evidence")
    .physicalWitness.callPoint;
  assert.match(
    validateCompatWriteRegistry(callPointMissing, root).join("\n"),
    /physicalWrite requires physicalWitness/,
  );

  const operationDrift = structuredClone(registry);
  operationDrift.writePorts.find(
    (port) => port.id === "queued-upload-evidence",
  ).physicalWitness.operation = "otherWrite";
  assert.match(
    validateCompatWriteRegistry(operationDrift, root).join("\n"),
    /physicalWitness: anchor drift/,
  );

  const wrongFile = structuredClone(registry);
  wrongFile.writePorts.find((port) => port.id === "queued-upload-evidence").physicalWitness.file =
    wrongFile.writePorts[0].allow.witness.file;
  assert.match(
    validateCompatWriteRegistry(wrongFile, root).join("\n"),
    /physicalWitness: anchor drift|witness file missing/,
  );

  const duplicate = structuredClone(registry);
  duplicate.writePorts[1].allow.witness.anchor = duplicate.writePorts[0].allow.witness.anchor;
  duplicate.writePorts[1].allow.witness.file = duplicate.writePorts[0].allow.witness.file;
  assert.match(validateCompatWriteRegistry(duplicate, root).join("\n"), /duplicate witness anchor/);

  const orphan = structuredClone(registry);
  orphan.writePorts[0].physicalWitness = structuredClone(
    orphan.writePorts.find((port) => port.id === "queued-upload-evidence").physicalWitness,
  );
  assert.match(
    validateCompatWriteRegistry(orphan, root).join("\n"),
    /physicalWitness requires physicalWrite/,
  );
});

test("rejects a test-only call point", () => {
  const bad = structuredClone(registry);
  bad.writePorts[0].callPoint.file = bad.writePorts[0].allow.witness.file;
  const errors = validateCompatWriteRegistry(bad, root).join("\n");
  assert.match(errors, /callPoint drift from source|callPoint must be production code/);
});

test("requires the natural Antigravity terminal to produce its allow and withheld observations", () => {
  const port = registry.writePorts.find(({ id }) => id === "antigravity-prompt-terminal");
  const report = executeCompatWitnesses({ ...registry, writePorts: [port] });
  assert.deepEqual(
    report.baselines.map(({ kind, result }) => [kind, result]),
    [
      ["allow", "passed"],
      ["withhold", "passed"],
    ],
  );
  assert.deepEqual(
    report.mutations.map(({ kind, result }) => [kind, result]),
    [
      ["allow", "red"],
      ["withhold", "red"],
    ],
  );
  assert.ok(report.mutations.every(({ detail }) => detail.includes("to match object")));
  assert.equal(report.undirectedWithhold, 1);
  assert.equal(report.completed, false);
});

test("executes the physical queued upload witness before requiring its permit-removal assertion", () => {
  const port = registry.writePorts.find(({ id }) => id === "queued-upload-evidence");
  const report = executeCompatWitnesses({ ...registry, writePorts: [port] });
  assert.deepEqual(report.expected, { callPoint: 2, physicalWrite: 1 });
  assert.equal(report.physicalBaselines, 1);
  assert.equal(report.physicalRed, 1);
  assert.equal(report.physicalInvalid, 0);
  assert.equal(report.missing, 0);
  const mutation = report.mutations.find(({ kind }) => kind === "physical");
  assert.equal(mutation?.target, "physicalWrite");
  assert.match(mutation.detail, /expected undefined to be defined/);
  assert.equal(report.undirectedWithhold, 1);
  assert.equal(report.completed, false);
});

test("does not score a broken transform, skipped witness, or ordinary throw as detection", async () => {
  const { classifyWitnessRun } = await import("./run-compat-write-witnesses.mjs");
  const title = "checks the original terminal";
  const file = "test/antigravity-shared-worker-host.test.ts";
  const pattern = /^checks the original terminal$/;
  const completed = { status: 1 };
  const report = (status, failureMessages = [], message = "") => ({
    success: false,
    numFailedTests: Number(status === "failed"),
    testResults: [
      {
        name: `/workspace/apps/desktop/${file}`,
        message,
        assertionResults: [{ title, fullName: title, status, failureMessages }],
      },
    ],
  });
  const result = (data) => classifyWitnessRun(completed, data, file, pattern, [title]).result;
  assert.equal(result(report("skipped")), "unexecuted");
  assert.equal(result(report("failed", [], "Unexpected token")), "invalid");
  assert.equal(result(report("failed", ["Error: compat witness mutation"])), "nonAssertion");
  const witnessStack = `    at /workspace/apps/desktop/${file}:99:10`;
  assert.equal(
    result(
      report("failed", [
        `AssertionError: producer threw\n    at /workspace/packages/backend/src/ledger.ts:15:10\n${witnessStack}`,
      ]),
    ),
    "nonAssertion",
  );
  assert.equal(
    result(report("failed", [`AssertionError: expected one terminal\n${witnessStack}`])),
    "red",
  );
  const directed = (message) =>
    classifyWitnessRun(
      completed,
      report("failed", [`AssertionError: ${message}\n${witnessStack}`]),
      file,
      pattern,
      [title],
      "withhold-terminal",
    ).result;
  assert.equal(directed("expected normal setup to succeed"), "nonAssertion");
  assert.equal(directed("withhold-terminal-neighbor: unexpectedly wrote a frame"), "nonAssertion");
  assert.equal(directed("withhold-terminal: unexpectedly wrote a frame"), "red");
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { auditTransitionWritePorts } from "../apps/desktop/test/fixtures/transition-write-port-inventory.mjs";
import {
  phaseForReport,
  registryPath,
  validateCompatWriteRegistry,
} from "./check-compat-write-registry.mjs";
import { scanCompatWritePorts, scanPhysicalWritePorts } from "./scan-compat-write-ports.mjs";
import { executeCompatWitnesses } from "./run-compat-write-witnesses.mjs";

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

test("executes a real witness and requires its production mutation to turn red", () => {
  const result = executeCompatWitnesses(registry, { limit: 1 });
  assert.equal(result.mutations.length, 2);
  assert.ok(result.mutations.every(({ result: status }) => status === "red"));
});

test("mutates the AGY native write method body and observes both witness failures", () => {
  const port = registry.writePorts.find((entry) => entry.id === "antigravity-native-frame");
  const result = executeCompatWitnesses({ ...registry, writePorts: [port] });
  assert.deepEqual(
    result.mutations.map(({ kind, result: status }) => [kind, status]),
    [
      ["allow", "red"],
      ["withhold", "red"],
    ],
  );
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
    assert.ok(physical.rows.some((row) => row.table === "managed_commands"));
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

test("routes an unmarked managed-table UPDATE through the full validator", () => {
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
    const errors = validateCompatWriteRegistry(registry, fixtureRoot, {
      physical,
      reverse: auditTransitionWritePorts(undefined, { diagnosticOnly: true }),
    }).join("\n");
    assert.match(errors, /physical registry drift/);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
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
  delete operationMissing.writePorts.find((port) => port.id === "queued-upload-evidence").physicalWitness
    .operation;
  assert.match(
    validateCompatWriteRegistry(operationMissing, root).join("\n"),
    /physicalWrite requires physicalWitness/,
  );

  const callPointMissing = structuredClone(registry);
  delete callPointMissing.writePorts.find((port) => port.id === "queued-upload-evidence").physicalWitness
    .callPoint;
  assert.match(
    validateCompatWriteRegistry(callPointMissing, root).join("\n"),
    /physicalWrite requires physicalWitness/,
  );

  const operationDrift = structuredClone(registry);
  operationDrift.writePorts.find((port) => port.id === "queued-upload-evidence").physicalWitness
    .operation = "otherWrite";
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

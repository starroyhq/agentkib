import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  baselinePath,
  registryPath,
  validateCompatWriteRegistry,
} from "./check-compat-write-registry.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const registry = JSON.parse(readFileSync(join(root, registryPath), "utf8"));
const baseline = JSON.parse(readFileSync(join(root, baselinePath), "utf8"));

function realFixtureRoot() {
  const fixtureRoot = mkdtempSync(join(tmpdir(), "compat-write-registry-real-"));
  const files = new Set();
  for (const port of registry.writePorts) {
    files.add(port.callPoint.file);
    files.add(port.allow.witness.file);
    files.add(port.withhold.witness.file);
  }
  for (const file of files) {
    const target = join(fixtureRoot, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(root, file), target);
  }
  return fixtureRoot;
}

test("accepts the registry against the real production and witness files", () => {
  assert.deepEqual(validateCompatWriteRegistry(registry, root, baseline), []);
});

test("rejects a registry entry missing from the authoritative baseline", () => {
  const bad = structuredClone(registry);
  bad.writePorts.pop();
  const errors = validateCompatWriteRegistry(bad, root, baseline).join("\n");
  assert.match(errors, /missing baseline write port devin-management-receipts/);
});

test("rejects an unlisted registry entry", () => {
  const bad = structuredClone(registry);
  bad.writePorts.push(structuredClone(bad.writePorts[0]));
  bad.writePorts.at(-1).id = "ghost-write-port";
  const errors = validateCompatWriteRegistry(bad, root, baseline).join("\n");
  assert.match(errors, /unexpected write port ghost-write-port/);
});

test("rejects a production symbol mutation in a real temporary copy", () => {
  const fixtureRoot = realFixtureRoot();
  try {
    const call = registry.writePorts[0].callPoint;
    const file = join(fixtureRoot, call.file);
    const source = readFileSync(file, "utf8");
    writeFileSync(file, source.replace(call.symbol, `${call.symbol}__mutated`));
    const errors = validateCompatWriteRegistry(registry, fixtureRoot, baseline).join("\n");
    assert.match(errors, /callPoint drift/);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("rejects a witness anchor mutation in a real temporary copy", () => {
  const fixtureRoot = realFixtureRoot();
  try {
    const witness = registry.writePorts[0].allow.witness;
    const file = join(fixtureRoot, witness.file);
    const source = readFileSync(file, "utf8");
    writeFileSync(file, source.replace(witness.anchor, `${witness.anchor}__mutated`));
    const errors = validateCompatWriteRegistry(registry, fixtureRoot, baseline).join("\n");
    assert.match(errors, /anchor drift/);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("rejects a witness entry mutation in a real temporary copy", () => {
  const fixtureRoot = realFixtureRoot();
  try {
    const witness = registry.writePorts[0].withhold.witness;
    const file = join(fixtureRoot, witness.file);
    const source = readFileSync(file, "utf8");
    writeFileSync(file, source.replaceAll(witness.entry, `${witness.entry}__mutated`));
    const errors = validateCompatWriteRegistry(registry, fixtureRoot, baseline).join("\n");
    assert.match(errors, /production entry witness drift/);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

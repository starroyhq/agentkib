import assert from "node:assert/strict";
import test from "node:test";
import { validateCompatWriteRegistry } from "./check-compat-write-registry.mjs";

const witness = {
  file: "apps/desktop/test/fixture.test.ts",
  anchor: "allow witness",
  entry: "managedControl",
};
const base = {
  schemaVersion: 1,
  writePorts: [
    {
      id: "port",
      version: "0.41.x+",
      callPoint: { file: "packages/backend/src/write.ts", symbol: "writeProduction" },
      allow: { witness },
      withhold: { witness: { ...witness, anchor: "withhold witness" } },
      retirement: "Remove after all supported readers migrate.",
    },
  ],
};

function rootFiles() {
  return {
    "packages/backend/src/write.ts": "export function writeProduction() {}",
    "apps/desktop/test/fixture.test.ts":
      "it('allow witness', () => managedControl()); it('withhold witness', () => {});",
  };
}

test("accepts a production call point with allow and withhold witnesses", () => {
  const files = rootFiles();
  assert.deepEqual(
    validateCompatWriteRegistry(base, { readFile: (file) => files[file] ?? null }),
    [],
  );
});

test("rejects a missing or drifted production call point", () => {
  const files = rootFiles();
  const bad = structuredClone(base);
  bad.writePorts[0].callPoint.symbol = "missingProductionWrite";
  assert.match(
    validateCompatWriteRegistry(bad, { readFile: (file) => files[file] ?? null }).join("\n"),
    /callPoint drift/,
  );
});

test("rejects a missing withhold witness", () => {
  const files = rootFiles();
  const bad = structuredClone(base);
  bad.writePorts[0].withhold.witness.anchor = "not present";
  assert.match(
    validateCompatWriteRegistry(bad, { readFile: (file) => files[file] ?? null }).join("\n"),
    /anchor drift/,
  );
});

test("rejects a test-only call point", () => {
  const files = rootFiles();
  const bad = structuredClone(base);
  bad.writePorts[0].callPoint.file = "apps/desktop/test/fixture.test.ts";
  assert.match(
    validateCompatWriteRegistry(bad, { readFile: (file) => files[file] ?? null }).join("\n"),
    /production code/,
  );
});

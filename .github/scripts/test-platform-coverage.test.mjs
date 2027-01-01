import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  coverageErrors,
  newManualRestrictions,
  restrictedTests,
  runMacosVitestBatches,
} from "./test-platform-coverage.mjs";

const file = "apps/desktop/test/example.test.ts";
const detect = (source) => restrictedTests(file, source);

test("detects platform skip, run and conditional registration", () => {
  const source = [
    'describe.skipIf(process.platform !== "darwin")("mac suite", () => {});',
    'it.runIf(["darwin", "linux"].includes(process.platform))("Unix", () => {});',
    'if (process.platform === "win32") { test("Windows", () => {}); }',
  ].join("\n");
  assert.deepEqual(
    detect(source).map((row) => [row.line, row.platforms]),
    [
      [1, ["darwin"]],
      [2, ["linux", "darwin"]],
      [3, ["win32"]],
    ],
  );
});

test("detects test aliases, node:test options and test-body early returns", () => {
  const source = [
    'const posix = process.platform !== "win32";',
    "const symlink = posix ? it : it.skip;",
    'test("Windows", {skip: posix}, () => {});',
    'test("posix", () => { if (!posix) return; });',
    "const helper = () => { if (!posix) return; };",
    'it("all", () => { if (process.platform === "win32") expect(1).toBe(1); });',
  ].join("\n");
  assert.deepEqual(
    detect(source).map((row) => [row.line, row.platforms]),
    [
      [2, ["linux", "darwin"]],
      [3, ["win32"]],
      [4, ["linux", "darwin"]],
    ],
  );
});

test("requires an actual compatible job and rejects stale declarations", () => {
  const inventory = {
    [file]: detect('it.skipIf(process.platform !== "darwin")("native", () => {});'),
  };
  assert.match(coverageErrors(inventory, {})[0], /declare a valid CI job/);
  assert.match(
    coverageErrors(inventory, { [file]: { jobs: ["desktop"] } })[0],
    /no declared CI job runs/,
  );
  assert.match(
    coverageErrors(inventory, { [file]: { jobs: ["macos"] } }, () => false)[0],
    /declare a valid CI job/,
  );
  assert.deepEqual(coverageErrors(inventory, { [file]: { jobs: ["macos"] } }), []);
  assert.match(coverageErrors({}, { [file]: { jobs: ["macos"] } })[0], /stale/);
});

test("an explicit manual opt-in does not cover other guards in the same file", () => {
  const inventory = {
    [file]: detect(
      [
        'it.skipIf(process.env.AGENTKIB_NATIVE !== "1")("opt-in", () => {});',
        'it.skip("unaccounted", () => {});',
      ].join("\n"),
    ),
  };
  const cases = { [file]: { jobs: ["macos"], manual: ['process.env.AGENTKIB_NATIVE !== "1"'] } };
  assert.match(coverageErrors(inventory, cases)[0], /no declared CI job runs it.skip/);
  assert.equal(coverageErrors(inventory, cases).length, 1);
});

test("retains existing manual gates but requires a CI job for a new restriction", () => {
  const before = { [file]: { jobs: [], manual: ["requires real CLI"] } };
  assert.deepEqual(newManualRestrictions(before, before), []);
  const after = { [file]: { jobs: [], manual: [...before[file].manual, "another gate"] } };
  assert.match(newManualRestrictions(after, before)[0], /new restrictions need a CI job/);
  assert.equal(newManualRestrictions(after, before).length, 1);
});

test("an unknown prerequisite needs an explicit job and nested guards must agree", () => {
  const guard = 'process.env.AGENTKIB_NEW_OPT_IN !== "1"';
  const inventory = {
    [file]: detect("it.skipIf(" + guard + ')("opt-in", () => {});'),
  };
  assert.match(
    coverageErrors(inventory, { [file]: { jobs: ["desktop"] } })[0],
    /no declared CI job runs/,
  );
  assert.deepEqual(
    coverageErrors(inventory, {
      [file]: { jobs: ["desktop"], prerequisites: { [guard]: "desktop" } },
    }),
    [],
  );
  const unreachable = detect(
    [
      'describe.skipIf(process.platform !== "darwin")("mac", () => {',
      '  it.runIf(process.platform === "linux")("unreachable", () => {});',
      "});",
    ].join("\n"),
  );
  assert.equal(unreachable.length, 2);
  assert.deepEqual(unreachable[1].confirmedPlatforms, []);
  assert.match(
    coverageErrors(
      { [file]: unreachable },
      {
        [file]: { jobs: ["desktop", "macos"] },
      },
    )[0],
    /no declared CI job runs/,
  );
});

test("runs each declared macOS Vitest file once in two ordered batches", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ak-macos-batches-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const desktop = fileURLToPath(new URL("../../apps/desktop/", import.meta.url));
  const files = ["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts", "e.test.ts"];
  const calls = [];
  runMacosVitestBatches(files, directory, (batch, report, index) => {
    calls.push({ batch, report, index });
    writeFileSync(
      report,
      JSON.stringify({
        testResults: batch.map((file) => ({
          name: join(desktop, file),
          assertionResults: [{ status: "passed" }],
        })),
      }),
    );
  });
  assert.deepEqual(calls, [
    { batch: [files[0], files[2], files[4]], report: join(directory, "results-1.json"), index: 1 },
    { batch: [files[1], files[3]], report: join(directory, "results-2.json"), index: 2 },
  ]);
});

test("reports failure from both macOS Vitest batches without skipping the second", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ak-macos-batches-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const calls = [];
  assert.throws(
    () =>
      runMacosVitestBatches(["a.test.ts", "b.test.ts"], directory, (batch, report, index) => {
        calls.push(batch);
        if (index === 1) throw new Error("ETIMEDOUT");
        writeFileSync(report, JSON.stringify({ testResults: [] }));
      }),
    /macOS Vitest batch 1\/2: ETIMEDOUT\nmacOS Vitest batch 2\/2: b\.test\.ts: no declared macOS tests executed/,
  );
  assert.deepEqual(calls, [["a.test.ts"], ["b.test.ts"]]);
});

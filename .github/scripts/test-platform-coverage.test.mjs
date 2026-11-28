import assert from "node:assert/strict";
import test from "node:test";
import {
  coverageErrors,
  newManualRestrictions,
  restrictedTests,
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

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  computeWorkerIdentityDataSha256,
  GENERATOR_VERSION,
} from "../scripts/generate-worker-identity-case.mjs";
import {
  ecmaToLowerCase,
  normalizeWorkerIdentityKey,
  trimEcmaWhitespace,
  WORKER_IDENTITY_CASE_IGNORABLE_RANGES,
  WORKER_IDENTITY_DATA_SHA256,
  WORKER_IDENTITY_ECMA_WHITESPACE,
  WORKER_IDENTITY_FINAL_SIGMA,
  WORKER_IDENTITY_GENERATOR_VERSION,
  WORKER_IDENTITY_LOWERCASE_RUNS,
  WORKER_IDENTITY_PURE_CASED_RANGES,
  WORKER_IDENTITY_UCD_SOURCES,
  WORKER_IDENTITY_UNCONDITIONAL_LOWERCASE,
  WORKER_IDENTITY_UNICODE_VERSION,
} from "../src/generated/worker-identity-case.ts";

interface NormalizationCase {
  id: string;
  input: string;
  expectedTrimmed: string;
  expectedKey: string;
}

interface WorkerIdentityFixture {
  schemaVersion: number;
  unicodeVersion: string;
  generatorVersion: number;
  dataSha256: string;
  normalizationCases: NormalizationCase[];
}

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const generatorScript = fileURLToPath(
  new URL("../scripts/generate-worker-identity-case.mjs", import.meta.url),
);
const snapshotFile = fileURLToPath(
  new URL("../scripts/worker-identity-unicode-data.json", import.meta.url),
);
const tsGeneratedFile = fileURLToPath(
  new URL("../src/generated/worker-identity-case.ts", import.meta.url),
);
const dartGeneratedFile = fileURLToPath(
  new URL("../generated/worker_identity_case.g.dart", import.meta.url),
);
const fixtureFile = fileURLToPath(
  new URL("./fixtures/worker-identity-unicode.json", import.meta.url),
);
const workerDisplayNameFile = fileURLToPath(
  new URL("../src/worker-display-name.tsx", import.meta.url),
);
const sessionUiIndexFile = fileURLToPath(new URL("../src/index.tsx", import.meta.url));

const fixture = JSON.parse(readFileSync(fixtureFile, "utf8")) as WorkerIdentityFixture;
const snapshot = JSON.parse(readFileSync(snapshotFile, "utf8")) as {
  unicodeVersion: string;
  generatorVersion: number;
  dataSha256: string;
};

function withRuntimeCaseAndTrimBlocked<T>(run: () => T): T {
  const originalToLowerCase = String.prototype.toLowerCase;
  const originalTrim = String.prototype.trim;
  String.prototype.toLowerCase = () => {
    throw new Error("String.prototype.toLowerCase must not be called for worker identity keys");
  };
  String.prototype.trim = () => {
    throw new Error("String.prototype.trim must not be called for worker identity keys");
  };
  try {
    return run();
  } finally {
    String.prototype.toLowerCase = originalToLowerCase;
    String.prototype.trim = originalTrim;
  }
}

test("generated TS and Dart worker identity tables stay in sync with the UCD 18.0 snapshot", () => {
  const result = spawnSync(process.execPath, [generatorScript, "--check"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, `Generator --check failed:\n${result.stdout}\n${result.stderr}`);
});

test("recomputed runtime table SHA-256 matches golden digest across TS, Dart, snapshot, and shared fixture", () => {
  const recomputedSha256 = computeWorkerIdentityDataSha256(WORKER_IDENTITY_UNICODE_VERSION, {
    ecmaWhitespace: WORKER_IDENTITY_ECMA_WHITESPACE,
    unconditionalLowercase: WORKER_IDENTITY_UNCONDITIONAL_LOWERCASE,
    finalSigma: WORKER_IDENTITY_FINAL_SIGMA,
    lowercaseRuns: WORKER_IDENTITY_LOWERCASE_RUNS,
    pureCasedRanges: WORKER_IDENTITY_PURE_CASED_RANGES,
    caseIgnorableRanges: WORKER_IDENTITY_CASE_IGNORABLE_RANGES,
  });

  assert.equal(WORKER_IDENTITY_UNICODE_VERSION, "18.0.0");
  assert.equal(WORKER_IDENTITY_GENERATOR_VERSION, GENERATOR_VERSION);
  assert.equal(recomputedSha256, WORKER_IDENTITY_DATA_SHA256);
  assert.equal(snapshot.unicodeVersion, WORKER_IDENTITY_UNICODE_VERSION);
  assert.equal(snapshot.generatorVersion, WORKER_IDENTITY_GENERATOR_VERSION);
  assert.equal(snapshot.dataSha256, WORKER_IDENTITY_DATA_SHA256);
  assert.equal(fixture.unicodeVersion, WORKER_IDENTITY_UNICODE_VERSION);
  assert.equal(fixture.generatorVersion, WORKER_IDENTITY_GENERATOR_VERSION);
  assert.equal(fixture.dataSha256, WORKER_IDENTITY_DATA_SHA256);

  assert.equal(Object.keys(WORKER_IDENTITY_UCD_SOURCES).length, 3);
  for (const source of Object.values(WORKER_IDENTITY_UCD_SOURCES)) {
    assert.match(source.sha256, /^[0-9a-f]{64}$/);
  }

  const tsSource = readFileSync(tsGeneratedFile, "utf8");
  assert.match(tsSource, /from Unicode 18\.0\.0\./);
  assert.match(tsSource, /Do not edit\./);
  assert.ok(tsSource.includes(WORKER_IDENTITY_DATA_SHA256));

  const dartSource = readFileSync(dartGeneratedFile, "utf8");
  assert.match(dartSource, /from Unicode 18\.0\.0\./);
  assert.match(dartSource, /Do not edit\./);
  assert.ok(dartSource.includes(`workerIdentityUnicodeVersion = '18.0.0';`));
  assert.ok(dartSource.includes(`'${WORKER_IDENTITY_DATA_SHA256}'`));
});

test("shared Unicode 18.0 boundary fixture passes without touching runtime String.trim or String.toLowerCase", () => {
  withRuntimeCaseAndTrimBlocked(() => {
    for (const entry of fixture.normalizationCases) {
      assert.equal(
        trimEcmaWhitespace(entry.input),
        entry.expectedTrimmed,
        `trimEcmaWhitespace failed for fixture case "${entry.id}"`,
      );
      assert.equal(
        normalizeWorkerIdentityKey(entry.input),
        entry.expectedKey,
        `normalizeWorkerIdentityKey failed for fixture case "${entry.id}"`,
      );
    }

    assert.equal(normalizeWorkerIdentityKey(null), "");
    assert.equal(normalizeWorkerIdentityKey(undefined), "");
    assert.equal(normalizeWorkerIdentityKey(""), "");
    assert.equal(ecmaToLowerCase("\ud800A\udfff"), "\ud800a\udfff");
  });
});

test("worker-display-name delegates normalization to the pinned table and session-ui exports normalizeWorkerIdentityKey", () => {
  const source = readFileSync(workerDisplayNameFile, "utf8");
  assert.ok(
    source.includes("./generated/worker-identity-case"),
    "worker-display-name.tsx must import the generated Unicode 18.0 table",
  );
  assert.equal(
    /\.toLowerCase\s*\(/.test(source),
    false,
    "worker-display-name.tsx must not call runtime String.prototype.toLowerCase()",
  );

  const indexSource = readFileSync(sessionUiIndexFile, "utf8");
  assert.ok(
    indexSource.includes("normalizeWorkerIdentityKey"),
    "@agentkib/session-ui must export normalizeWorkerIdentityKey",
  );
});

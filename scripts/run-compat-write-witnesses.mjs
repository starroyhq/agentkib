import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { refusalWitnessPlan, testWitness } from "./compat-write-witness-source.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const vitest = fileURLToPath(
  new URL("../apps/desktop/node_modules/vitest/vitest.mjs", import.meta.url),
);
const filesystemWitnesses = new Set([
  "test/history-search-source.test.ts",
  "test/serial-session-queue.test.ts",
]);

function escapePattern(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function titlePattern(value) {
  return value
    .split(/%s|\$[A-Za-z_][A-Za-z0-9_]*/)
    .map(escapePattern)
    .join(".*");
}

function declarationBody(source, symbol) {
  const name = symbol.startsWith("async ") ? symbol.slice(6) : symbol.replace(/^class /, "");
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const declarationPattern = symbol.startsWith("class ")
    ? new RegExp(`\\bclass\\s+${escapedName}\\b`)
    : name.startsWith("#")
      ? new RegExp(`(?:^|\\n)\\s*(?:async\\s+)?${escapedName}\\s*\\(`, "m")
      : new RegExp(
          `(?:^|\\n)\\s*(?:export\\s+)?(?:async\\s+)?(?:function\\s+)?${escapedName}\\s*\\(`,
          "m",
        );
  const declaration = declarationPattern.exec(source)?.index ?? -1;
  if (declaration < 0) throw new Error(`call point not found: ${symbol}`);
  let parenDepth = 0;
  let quote = "";
  let escapedChar = false;
  let opening = -1;
  for (let index = declaration; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (escapedChar) escapedChar = false;
      else if (char === "\\") escapedChar = true;
      else if (char === quote) quote = "";
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      continue;
    }
    if (char === "(") {
      parenDepth += 1;
      continue;
    }
    if (char === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (char === "{" && parenDepth === 0) {
      let depth = 0;
      let close = -1;
      for (let cursor = index; cursor < source.length; cursor += 1) {
        if (source[cursor] === "{") depth += 1;
        if (source[cursor] === "}" && --depth === 0) {
          close = cursor;
          break;
        }
      }
      const next = close < 0 ? "" : source.slice(close + 1).match(/^\s*(.)/)?.[1];
      if (next === "{" || next === "|" || next === "&") {
        index = close;
        continue;
      }
      opening = index;
      break;
    }
  }
  if (opening < 0) throw new Error(`call point has no body: ${symbol}`);
  let depth = 0;
  for (let index = opening; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    if (source[index] === "}" && --depth === 0) return { opening, end: index };
  }
  throw new Error(`call point body is unbalanced: ${symbol}`);
}

function productionMutation(directory, port, target, kind) {
  const refusal = refusalWitnessPlan(port.id, kind)?.mutation;
  if (refusal)
    return {
      file: join(directory, refusal.file ?? target.file),
      requiresAssertion: true,
      replace: (source) => replaceOnce(source, refusal.before, refusal.after),
    };
  if (port.id === "antigravity-prompt-terminal")
    return {
      file: join(directory, "packages/backend/src/agents/antigravity/create-first-write.ts"),
      replace: (source) =>
        replaceOnce(
          source,
          "if (dispatchedKey)\n        return recordAntigravityPromptTerminal(",
          "if (false && dispatchedKey)\n        return recordAntigravityPromptTerminal(",
        ),
    };
  if (port.id === "antigravity-native-frame" && target.kind === "physicalWrite")
    return {
      file: join(directory, target.file),
      requiresAssertion: true,
      replace: (source) =>
        replaceOnce(
          source,
          "      writer.write(input.bytes, input.acknowledge);",
          "      writer.write(input.bytes);\n      writer.write(input.bytes, input.acknowledge);",
        ),
    };
  if (port.id === "antigravity-native-frame")
    return {
      file: join(directory, target.file),
      replace: (source) => replaceOnce(source, "      permit?.consume();", ""),
    };
  if (port.id === "queued-upload-evidence" && target.kind === "physicalWrite")
    return {
      file: join(directory, target.file),
      replace: (source) =>
        replaceOnce(
          source,
          "    consumeTransitionPermit(pending.permit, pending.action, uploadEvidenceSubject(pending), [\n      `command:${pending.action}`,\n    ]);",
          "",
        ),
    };
  if (port.id === "queued-upload-evidence")
    return {
      file: join(directory, target.file),
      replace: (source) =>
        replaceOnce(
          source,
          '      commitUploadTransition(dataDir, b, exactRequest, turnId, "dispatched");',
          "",
        ),
    };
  return {
    file: join(directory, target.file),
    replace: (source) => {
      const { opening, end } = declarationBody(source, target.symbol);
      return `${source.slice(0, opening + 1)} return; ${source.slice(end)}`;
    },
  };
}

function replaceOnce(source, previous, replacement) {
  const index = source.indexOf(previous);
  if (index < 0 || index !== source.lastIndexOf(previous))
    throw new Error(`production mutation must match exactly once: ${previous}`);
  return source.slice(0, index) + replacement + source.slice(index + previous.length);
}

function isWitnessAssertion(message, relativeFile, assertion) {
  const prefix = assertion ? `AssertionError: ${assertion}: ` : "AssertionError: ";
  if (typeof message !== "string" || !message.startsWith(prefix)) return false;
  const sourceFrame = message
    .replaceAll("\\", "/")
    .split("\n")
    .find((line) => /^\s+at .+?\/(?:apps|packages)\//.test(line));
  return sourceFrame?.includes(`/apps/desktop/${relativeFile}:`) === true;
}

export function classifyWitnessRun(run, report, relativeFile, pattern, baselineNames, assertion) {
  const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
  if (run.error || run.signal || run.status === null)
    return { result: "unexecuted", detail: run.error?.message ?? String(run.signal) };
  if (!Array.isArray(report?.testResults)) {
    if (/No test files found|No tests found/i.test(output))
      return { result: "unexecuted", detail: output.trim() };
    return { result: "invalid", detail: output.trim() || "missing Vitest JSON result" };
  }
  const suites = report.testResults.filter((suite) =>
    suite.name?.replaceAll("\\", "/").endsWith(`/${relativeFile}`),
  );
  const suite = suites.length === 1 ? suites[0] : undefined;
  if (!suite || !Array.isArray(suite.assertionResults))
    return { result: "unexecuted", detail: `Vitest did not collect ${relativeFile}` };
  if (suite.message || /(?:Transform failed|Failed to load|Build failed)/i.test(output))
    return { result: "invalid", detail: suite.message || output.trim() };
  if (/Uncaught Exception|Unhandled Rejection/i.test(output))
    return { result: "nonAssertion", detail: output.trim() };
  const ran = ({ status }) => status === "passed" || status === "failed";
  const executed = suite.assertionResults.filter(
    ({ title, ancestorTitles }) =>
      (typeof title === "string" && pattern.test(title)) ||
      ancestorTitles?.some((ancestor) => pattern.test(ancestor)),
  );
  const names = executed.map(({ fullName }) => fullName).sort();
  if (
    names.length === 0 ||
    names.length !== suite.assertionResults.filter(ran).length ||
    !executed.every(ran) ||
    names.some((name) => typeof name !== "string" || !name) ||
    (baselineNames && JSON.stringify(baselineNames) !== JSON.stringify(names))
  )
    return { result: "unexecuted", detail: "Vitest did not execute the expected witness cases" };
  const failed = executed.filter(({ status }) => status === "failed");
  if (run.status === 0 && report.success === true && failed.length === 0)
    return { result: "passed", names };
  if (
    run.status === 1 &&
    report.success === false &&
    failed.length > 0 &&
    report.numFailedTests === failed.length &&
    failed.every(
      ({ failureMessages }) =>
        Array.isArray(failureMessages) &&
        failureMessages.length > 0 &&
        failureMessages.every((message) => isWitnessAssertion(message, relativeFile, assertion)),
    )
  )
    return {
      result: "red",
      names,
      detail: failed.flatMap(({ failureMessages }) => failureMessages).join("\n"),
    };
  return {
    result: "nonAssertion",
    names,
    detail:
      failed.flatMap(({ failureMessages = [] }) => failureMessages).join("\n") || output.trim(),
  };
}

function testCommand(directory, witness, reportFile, baselineNames, assertion) {
  if (!witness?.file || !witness?.anchor)
    return { result: "unexecuted", detail: "missing witness file or anchor" };
  const anchorPattern = new RegExp(`^${titlePattern(witness.anchor)}$`);
  if (
    witness.caseName !== undefined &&
    (typeof witness.caseName !== "string" || !anchorPattern.test(witness.caseName))
  )
    return { result: "invalid", detail: "witness caseName does not match its anchor" };
  const title = witness.caseName ? escapePattern(witness.caseName) : titlePattern(witness.anchor);
  const pattern = new RegExp(`^${title}$`);
  const relativeFile = witness.file.replace(/^apps\/desktop\//, "");
  const project = filesystemWitnesses.has(relativeFile) ? "filesystem" : "desktop";
  rmSync(reportFile, { force: true });
  const run = spawnSync(
    process.execPath,
    [
      vitest,
      "run",
      "--project",
      project,
      "--no-cache",
      "--reporter=json",
      `--outputFile=${reportFile}`,
      `--testNamePattern=(?:^| )${title}(?:$| )`,
      relativeFile,
    ],
    {
      cwd: join(directory, "apps/desktop"),
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      timeout: 120_000,
    },
  );
  let report;
  try {
    report = JSON.parse(readFileSync(reportFile, "utf8"));
  } catch {
    // A missing or malformed report cannot prove that a test assertion ran.
  }
  return classifyWitnessRun(run, report, relativeFile, pattern, baselineNames, assertion);
}

export function prepareWriteWitnessWorktree() {
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const directory = mkdtempSync(join(tmpdir(), "compat-write-witness-"));
  execFileSync("git", ["worktree", "add", "--detach", directory, head], {
    cwd: root,
    stdio: "pipe",
  });
  try {
    const patch = execFileSync("git", ["diff", "--binary", head], {
      cwd: root,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (patch.length)
      execFileSync("git", ["apply", "--binary"], { cwd: directory, input: patch, stdio: "pipe" });
    for (const relative of [
      "node_modules",
      "apps/desktop/node_modules",
      "apps/web/node_modules",
      "packages/backend/node_modules",
      "packages/runtime-protocol/node_modules",
    ])
      symlinkSync(join(root, relative), join(directory, relative), "dir");
    return directory;
  } catch (error) {
    removeWriteWitnessWorktree(directory);
    throw error;
  }
}

export function removeWriteWitnessWorktree(directory) {
  try {
    execFileSync("git", ["worktree", "remove", "--force", directory], {
      cwd: root,
      stdio: "pipe",
    });
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}

function witnessPlans(registry, limit) {
  return registry.writePorts.slice(0, limit).flatMap((port) => [
    {
      port,
      target: { kind: "callPoint", ...port.callPoint },
      witnesses: [
        ["allow", port.allow?.witness],
        ["withhold", port.withhold?.witness],
      ],
    },
    ...(port.physicalWrite || port.physicalWitness
      ? [
          {
            port,
            target: { kind: "physicalWrite", ...port.physicalWrite },
            witnesses: [["physical", port.physicalWitness]],
          },
        ]
      : []),
  ]);
}

function runWitnessMutation(directory, port, target, key, witness, reportFile, names) {
  let mutation;
  let original;
  try {
    mutation = productionMutation(directory, port, target, key.kind);
    if (mutation.requiresAssertion && !/^[a-z][a-z0-9-]+$/.test(witness.assertion ?? ""))
      throw new Error("directional mutation requires a registered assertion");
    original = readFileSync(mutation.file, "utf8");
    writeFileSync(mutation.file, mutation.replace(original));
  } catch (error) {
    if (original !== undefined) writeFileSync(mutation.file, original);
    return { ...key, result: "invalid", detail: error.message };
  }
  try {
    const outcome = testCommand(directory, witness, reportFile, names, witness.assertion);
    return {
      ...key,
      ...outcome,
      result: outcome.result === "passed" ? "stayedGreen" : outcome.result,
      ...(key.kind === "withhold" && { directional: mutation.requiresAssertion === true }),
    };
  } finally {
    writeFileSync(mutation.file, original);
  }
}

function validRefusalSource(directory, witness, target, plan) {
  if (typeof witness?.file !== "string" || !witness.file.startsWith("apps/desktop/test/"))
    return false;
  try {
    const source = readFileSync(join(directory, witness.file), "utf8");
    return testWitness(source, witness, target, plan);
  } catch {
    return false;
  }
}

/** Every newly evidenced write point keeps its named production cases in the G0/G1 CI gate. */
export function executeRegisteredMemberBaselines(registry) {
  const required = witnessPlans(
    { writePorts: registry.writePorts.filter(({ members }) => members?.length) },
    Infinity,
  );
  if (!required.length) return [];
  const directory = prepareWriteWitnessWorktree();
  const reportFile = join(directory, ".compat-write-witness-vitest.json");
  try {
    return required.flatMap(({ port, target, witnesses }) =>
      witnesses.map(([kind, witness]) => ({
        id: port.id,
        kind,
        ...testCommand(directory, witness, reportFile),
      })),
    );
  } finally {
    removeWriteWitnessWorktree(directory);
  }
}

export function executeCompatWitnesses(registry, { limit = Infinity } = {}) {
  if (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 1))
    throw new Error("compatibility witness limit must be a positive integer");
  const plans = witnessPlans(registry, limit);
  const production = [];
  const baselines = [];
  const mutations = [];
  const expected = { callPoint: 0, physicalWrite: 0 };
  let missing = 0;
  const directory = prepareWriteWitnessWorktree();
  const reportFile = join(directory, ".compat-write-witness-vitest.json");
  try {
    for (const { port, target, witnesses } of plans) {
      expected[target.kind] += witnesses.length;
      for (const [kind, witness] of witnesses) {
        if (!target.file || !target.symbol || !witness?.file || !witness?.anchor) missing++;
        const key = { id: port.id, kind, target: target.kind };
        const refusal = refusalWitnessPlan(port.id, kind);
        if (refusal && !validRefusalSource(directory, witness, target, refusal)) {
          baselines.push({ ...key, result: "invalid", detail: "write-attempt binding drift" });
          mutations.push({ ...key, result: "unexecuted", detail: "write-attempt binding drift" });
          continue;
        }
        const observation = testCommand(directory, witness, reportFile);
        const result = observation.result === "red" ? "baselineFailed" : observation.result;
        baselines.push({ ...key, ...observation, result });
        if (result !== "passed") {
          mutations.push({ ...key, result: "unexecuted", detail: "witness baseline failed" });
          continue;
        }
        production.push({ file: witness.file, ...key });
        mutations.push(
          runWitnessMutation(directory, port, target, key, witness, reportFile, observation.names),
        );
      }
    }
  } finally {
    removeWriteWitnessWorktree(directory);
  }
  const count = (status, target) =>
    mutations.filter(
      (mutation) => mutation.result === status && (!target || mutation.target === target),
    ).length;
  const expectedCount = expected.callPoint + expected.physicalWrite;
  const physicalBaselines = baselines.filter(
    ({ target, result }) => target === "physicalWrite" && result === "passed",
  ).length;
  const undirectedWithhold = mutations.filter(
    ({ kind, result, directional }) =>
      kind === "withhold" && result === "red" && directional !== true,
  ).length;
  return {
    production,
    baselines,
    mutations,
    expected,
    completed:
      missing === 0 &&
      production.length === expectedCount &&
      count("red") === expectedCount &&
      undirectedWithhold === 0,
    red: count("red", "callPoint"),
    invalid: count("invalid", "callPoint"),
    physicalBaselines,
    physicalRed: count("red", "physicalWrite"),
    physicalInvalid: count("invalid", "physicalWrite"),
    missing,
    unexecuted: count("unexecuted"),
    nonAssertion: count("nonAssertion"),
    stayedGreen: count("stayedGreen"),
    undirectedWithhold,
    detectionRate: expectedCount ? count("red") / expectedCount : 0,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const registry = JSON.parse(
    readFileSync(join(root, "docs/development/compat-write-port-registry.json"), "utf8"),
  );
  const limit = Number(process.env.COMPAT_WRITE_WITNESS_LIMIT ?? Infinity);
  try {
    const report = executeCompatWitnesses(registry, { limit });
    console.log(JSON.stringify(report));
    if (!report.completed) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

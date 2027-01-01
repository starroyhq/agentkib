import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const desktop = path.join(root, "apps/desktop");
const requireDesktop = createRequire(path.join(desktop, "package.json"));
const { parseSync } = await import(pathToFileURL(requireDesktop.resolve("vite")));
const trackedTest = /(?:\.(?:test|spec|node-test)\.[cm]?[jt]sx?|(?:^|\/)test_[^/]+\.py)$/;
const testNames = new Set(["it", "test", "describe", "suite"]);
const platforms = ["linux", "darwin", "win32"];
const routes = {
  desktop: "linux",
  safety: "linux",
  helpers: "linux",
  web: "linux",
  macos: "darwin",
  "claude-compatibility": "darwin",
  "windows-stability": "win32",
  "windows-claude": "win32",
  "windows-helpers": "win32",
  "windows-installer": "win32",
};
const unavailable = Symbol("unavailable");
const property = (node) => node?.property?.name ?? node?.property?.value;
const identifier = (node) => node?.type === "Identifier" && node.name;
const testMember = (node, name) =>
  node?.type === "MemberExpression" &&
  testNames.has(identifier(node.object)) &&
  property(node) === name;

function children(node) {
  return Object.values(node).flatMap((value) =>
    (Array.isArray(value) ? value : [value]).filter((entry) => entry?.type),
  );
}

function contains(node, predicate) {
  return Boolean(
    node && (predicate(node) || children(node).some((child) => contains(child, predicate))),
  );
}

function valueOn(node, platform, bindings, seen = new Set()) {
  if (!node) return unavailable;
  if (node.type === "ChainExpression") return valueOn(node.expression, platform, bindings, seen);
  if (node.type === "Literal") return node.value;
  if (node.type === "MemberExpression" && property(node) === "platform") {
    if (["process", "os"].includes(identifier(node.object))) return platform;
  }
  if (node.type === "Identifier" && bindings.has(node.name) && !seen.has(node.name)) {
    return valueOn(bindings.get(node.name), platform, bindings, new Set([...seen, node.name]));
  }
  const value = (child) => valueOn(child, platform, bindings, seen);
  if (node.type === "ArrayExpression") return node.elements.map(value);
  if (node.type === "UnaryExpression" && node.operator === "!") {
    const input = value(node.argument);
    return input === unavailable ? unavailable : !input;
  }
  if (node.type === "ConditionalExpression") {
    const condition = value(node.test);
    return condition === unavailable
      ? unavailable
      : value(condition ? node.consequent : node.alternate);
  }
  if (node.type === "CallExpression") {
    // The hosted Unix runners are non-root; Node does not provide getuid on Windows.
    if (identifier(node.callee.object) === "process" && property(node.callee) === "getuid")
      return platform === "win32" ? undefined : 1000;
    if (
      ["os", "process"].includes(identifier(node.callee.object)) &&
      property(node.callee) === "platform"
    )
      return platform;
    if (property(node.callee) === "includes") {
      const items = value(node.callee.object);
      const argument = value(node.arguments[0]);
      if (Array.isArray(items) && argument !== unavailable && !items.includes(unavailable))
        return items.includes(argument);
    }
  }
  if (node.type === "BinaryExpression" || node.type === "LogicalExpression") {
    const left = value(node.left);
    const right = value(node.right);
    if (node.operator === "&&" && [left, right].includes(false)) return false;
    if (node.operator === "||" && [left, right].includes(true)) return true;
    if (left === unavailable || right === unavailable) return unavailable;
    if (["===", "=="].includes(node.operator)) return left === right;
    if (["!==", "!="].includes(node.operator)) return left !== right;
    if (node.operator === "&&") return left && right;
    if (node.operator === "||") return left || right;
  }
  return unavailable;
}

function pythonPlatforms(decorator) {
  const condition = /sys\.platform\s*(==|!=)\s*["'](darwin|linux|win32)["']/.exec(decorator);
  if (!condition) return platforms;
  const [, relation, target] = condition;
  const runWhen = decorator.startsWith("@unittest.skipUnless");
  return platforms.filter(
    (platform) => ((platform === target) === (relation === "==")) === runWhen,
  );
}

export function restrictedTests(file, source) {
  if (file.endsWith(".py")) {
    return [...source.matchAll(/@unittest\.skip(?:If|Unless)\([^\n]+/g)].map((match) => ({
      line: source.slice(0, match.index).split("\n").length,
      expression: match[0],
      platforms: pythonPlatforms(match[0]),
      confirmedPlatforms: pythonPlatforms(match[0]),
    }));
  }
  const { program, errors } = parseSync(file, source);
  if (errors.length) throw new Error(file + ": cannot parse test for platform coverage");
  const bindings = new Map(
    program.body
      .filter((node) => node.type === "VariableDeclaration")
      .flatMap((node) => node.declarations)
      .filter((node) => identifier(node.id))
      .map((node) => [node.id.name, node.init]),
  );
  const results = [];
  const matchingPlatforms = (condition, runWhen, candidates, allowUnknown) =>
    candidates.filter((platform) => {
      const value = valueOn(condition, platform, bindings);
      return value === unavailable ? allowUnknown : Boolean(value) === runWhen;
    });
  const add = (node, condition, runWhen, candidates) => {
    const expression = condition ?? node;
    results.push({
      line: source.slice(0, node.start).split("\n").length,
      expression: source.slice(expression.start, expression.end).replace(/\s+/g, " "),
      platforms: condition ? matchingPlatforms(condition, runWhen, candidates, true) : [],
      confirmedPlatforms: condition ? matchingPlatforms(condition, runWhen, candidates, false) : [],
    });
  };
  const platformExpression = (node, seen = new Set()) =>
    contains(node, (item) => {
      const source = identifier(item.object);
      if (
        source === "process" &&
        ["platform", "arch", "getuid", "env", "versions"].includes(property(item))
      )
        return true;
      if (source === "os" && property(item) === "platform") return true;
      const name = identifier(item);
      return (
        bindings.has(name) &&
        !seen.has(name) &&
        platformExpression(bindings.get(name), new Set([...seen, name]))
      );
    });
  const isTestCall = (node) =>
    node.type === "CallExpression" && testNames.has(identifier(node.callee));
  function walk(node, insideCase = false, candidates = platforms) {
    const record = (guard, condition, runWhen = false) =>
      add(guard, condition, runWhen, candidates);
    if (node.type === "ConditionalExpression") {
      if (testMember(node.consequent, "skip") && testNames.has(identifier(node.alternate))) {
        record(node, node.test);
        return;
      }
      if (testMember(node.alternate, "skip") && testNames.has(identifier(node.consequent))) {
        record(node, node.test, true);
        return;
      }
    }
    if (node.type === "CallExpression") {
      if (testMember(node.callee, "skipIf") || testMember(node.callee, "runIf"))
        record(node, node.arguments[0], property(node.callee) === "runIf");
      if (isTestCall(node)) {
        for (const argument of node.arguments) {
          if (argument.type !== "ObjectExpression") continue;
          for (const option of argument.properties) {
            if (["skip", "todo"].includes(option.key?.name ?? option.key?.value))
              record(option, option.value);
          }
        }
      }
      if (property(node.callee) === "skip" && insideCase && !testMember(node.callee, "skip"))
        record(node);
    }
    if (testMember(node, "skip") || testMember(node, "todo")) record(node);
    if (node.type === "IfStatement" && platformExpression(node.test)) {
      const skipsCase = (branch) =>
        branch?.type === "ReturnStatement" ||
        (branch?.type === "BlockStatement" &&
          branch.body.some((item) => item.type === "ReturnStatement"));
      if (insideCase && skipsCase(node.consequent)) record(node, node.test);
      else if (insideCase && skipsCase(node.alternate)) record(node, node.test, true);
      if (contains(node.consequent, isTestCall)) record(node, node.test, true);
      if (contains(node.alternate, isTestCall)) record(node, node.test);
    }
    for (const child of children(node)) {
      const callback =
        node.type === "CallExpression" &&
        contains(node.callee, (item) => ["it", "test"].includes(identifier(item))) &&
        node.arguments.includes(child) &&
        child.type.endsWith("FunctionExpression");
      let childPlatforms = candidates;
      if (
        node.type === "CallExpression" &&
        node.arguments.includes(child) &&
        child.type.endsWith("FunctionExpression")
      ) {
        contains(node.callee, (item) => {
          if (
            item.type === "CallExpression" &&
            (testMember(item.callee, "skipIf") || testMember(item.callee, "runIf"))
          ) {
            childPlatforms = matchingPlatforms(
              item.arguments[0],
              property(item.callee) === "runIf",
              childPlatforms,
              true,
            );
          }
          return false;
        });
      }
      walk(child, insideCase || callback, childPlatforms);
    }
  }
  walk(program);
  return results;
}

function trackedRestrictions() {
  const files = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    {
      cwd: root,
      encoding: "utf8",
      timeout: 10_000,
    },
  ).split("\0");
  return Object.fromEntries(
    [...new Set(files)]
      .filter((file) => trackedTest.test(file))
      .map((file) => [file, restrictedTests(file, readFileSync(path.join(root, file), "utf8"))])
      .filter(([, cases]) => cases.length),
  );
}

export function coverageErrors(inventory, policy, validRoute = () => true) {
  const errors = [];
  for (const [file, cases] of Object.entries(inventory)) {
    const record = policy[file];
    if (
      !record ||
      !Array.isArray(record.jobs) ||
      !record.jobs.every((job) => routes[job] && validRoute(file, job))
    ) {
      errors.push(file + ": declare a valid CI job in test-platform-coverage.json");
      continue;
    }
    const manual = new Set(record.manual ?? []);
    const prerequisites = new Set(Object.keys(record.prerequisites ?? {}));
    for (const { line, expression, platforms: supported, confirmedPlatforms } of cases) {
      if (manual.delete(expression)) continue;
      if (
        record.jobs.some(
          (job) => job !== "claude-compatibility" && confirmedPlatforms.includes(routes[job]),
        )
      )
        continue;
      const requiredJob = record.prerequisites?.[expression];
      if (
        requiredJob &&
        requiredJob !== "claude-compatibility" &&
        record.jobs.includes(requiredJob) &&
        supported.includes(routes[requiredJob])
      ) {
        prerequisites.delete(expression);
        continue;
      }
      errors.push(file + ":" + line + ": no declared CI job runs " + expression);
    }
    for (const expression of prerequisites)
      errors.push(file + ": stale test prerequisite: " + expression);
    for (const expression of manual)
      errors.push(file + ": stale manual-only condition: " + expression);
  }
  for (const file of Object.keys(policy)) {
    if (!(file in inventory)) errors.push(file + ": stale platform coverage entry");
  }
  return errors;
}

const policyFile = new URL("test-platform-coverage.json", import.meta.url);
const workflow = (filename) =>
  readFileSync(new URL("../workflows/" + filename, import.meta.url), "utf8");
export const readCoveragePolicy = () => JSON.parse(readFileSync(policyFile, "utf8"));
const policyPath = ".github/scripts/test-platform-coverage.json";

export function newManualRestrictions(policy, previous) {
  if (!previous) return [];
  return Object.entries(policy).flatMap(([file, record]) =>
    (record.manual ?? [])
      .filter((guard) => !previous[file]?.manual?.includes(guard))
      .map((guard) => file + ": new restrictions need a CI job: " + guard),
  );
}

function previousPolicy(base) {
  if (!base) return null;
  if (!/^[0-9a-f]{40,64}$/.test(base)) throw new Error("Invalid platform coverage base");
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", timeout: 10_000 });
  if (!git("ls-tree", base, "--", policyPath).trim()) return null;
  return JSON.parse(git("show", base + ":" + policyPath));
}

function validRoute(file, job) {
  const isDesktop = file.startsWith("apps/desktop/");
  const isHelper = file.startsWith(".github/scripts/") && file.endsWith(".test.mjs");
  switch (job) {
    case "desktop":
    case "safety":
      return isDesktop && trackedTest.test(file);
    case "helpers":
      return isHelper;
    case "web":
      return file.startsWith("apps/web/") && trackedTest.test(file);
    case "macos":
      return isDesktop || isHelper || file.endsWith(".py");
    case "claude-compatibility":
      return (
        file === ".github/scripts/claude-bridge-compatibility.test.mjs" ||
        readFileSync(new URL("claude-bridge-compatibility.mjs", import.meta.url), "utf8").includes(
          JSON.stringify(file.replace(/^apps\/desktop\//, "")),
        )
      );
    case "windows-stability":
      return (
        isDesktop &&
        JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"))
          .scripts["test:backend:stability"].split(/\s+/)
          .includes(file.replace(/^apps\/desktop\//, ""))
      );
    case "windows-claude":
      return (
        isDesktop &&
        workflow("windows-x64.yml").includes(
          "exec vitest run " + file.replace(/^apps\/desktop\//, "") + " ",
        )
      );
    case "windows-helpers":
      return isHelper;
    case "windows-installer":
      return (
        file === ".github/scripts/windows-installer-policy.test.mjs" &&
        workflow("windows-x64.yml").includes("run-windows-installer-policy-tests.mjs")
      );
    default:
      return false;
  }
}

function run(command, args, cwd = root) {
  execFileSync(command, args, { cwd, stdio: "inherit", timeout: 8 * 60_000 });
}

export function runMacosVitestBatches(files, reportDirectory, runBatch) {
  const batches = [
    files.filter((_, index) => index % 2 === 0),
    files.filter((_, index) => index % 2 === 1),
  ];
  const errors = [];
  for (const [index, batch] of batches.entries()) {
    if (!batch.length) continue;
    const number = index + 1;
    const reportFile = path.join(reportDirectory, `results-${number}.json`);
    try {
      runBatch(batch, reportFile, number);
      const report = JSON.parse(readFileSync(reportFile, "utf8"));
      for (const file of batch) {
        const result = report.testResults.find((test) => test.name === path.join(desktop, file));
        if (!result?.assertionResults.some((test) => test.status === "passed"))
          throw new Error(file + ": no declared macOS tests executed");
      }
    } catch (error) {
      errors.push(`macOS Vitest batch ${number}/${batches.length}: ${error.message}`);
    }
  }
  if (errors.length) throw new Error(errors.join("\n"));
}

function runMacos() {
  if (process.platform !== "darwin") throw new Error("The macOS test job requires macOS");
  const files = Object.entries(readCoveragePolicy())
    .filter(([, record]) => record.jobs.includes("macos"))
    .map(([file]) => file);
  const vitest = files
    .filter((file) => file.startsWith("apps/desktop/"))
    .map((file) => file.replace(/^apps\/desktop\//, ""));
  const node = files.filter((file) => file.startsWith(".github/scripts/") && file.endsWith(".mjs"));
  const python = files.filter((file) => file.endsWith(".py"));
  if (!vitest.length) throw new Error("No macOS Vitest files declared");
  const reportDirectory = mkdtempSync(path.join(tmpdir(), "ak-macos-test-report-"));
  try {
    const vitestEntry = path.join(
      path.dirname(requireDesktop.resolve("vitest/package.json")),
      "vitest.mjs",
    );
    runMacosVitestBatches(vitest, reportDirectory, (batch, reportFile, number) => {
      console.log(`macOS Vitest batch ${number}/2 (${batch.length} files)`);
      run(
        process.execPath,
        [
          vitestEntry,
          "run",
          "--maxWorkers=2",
          "--reporter=default",
          "--reporter=json",
          "--outputFile.json=" + reportFile,
          ...batch,
        ],
        desktop,
      );
    });
  } finally {
    rmSync(reportDirectory, { recursive: true, force: true });
  }
  if (node.length) run(process.execPath, ["--test", ...node]);
  for (const file of python)
    run("python3", [
      "-B",
      "-m",
      "unittest",
      "discover",
      "-s",
      path.dirname(file),
      "-p",
      path.basename(file),
      "-v",
    ]);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const command = process.argv[2];
    if (command === "run-macos") {
      runMacos();
    } else {
      const inventory = trackedRestrictions();
      if (command === "inventory") console.log(JSON.stringify(inventory, null, 2));
      else if (command === "check") {
        const policy = readCoveragePolicy();
        const errors = [
          ...coverageErrors(inventory, policy, validRoute),
          ...newManualRestrictions(policy, previousPolicy(process.env.PLATFORM_COVERAGE_BASE_SHA)),
        ];
        if (errors.length) throw new Error(errors.join("\n"));
        console.log(
          "Platform coverage declared for " + Object.keys(inventory).length + " test files",
        );
      } else {
        throw new Error("Usage: test-platform-coverage.mjs check|inventory|run-macos");
      }
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const desktop = join(root, "apps/desktop");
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

function mutateCallPoint(file, symbol) {
  const source = readFileSync(file, "utf8");
  const { opening, end } = declarationBody(source, symbol);
  return `${source.slice(0, opening + 1)} throw new Error("compat witness mutation"); ${source.slice(end)}`;
}

function testCommand(cwd, file, titles, config) {
  const pattern = titles.map(titlePattern).join("|");
  const relativeFile = file.replace(/^apps\/desktop\//, "");
  const project = filesystemWitnesses.has(relativeFile) ? "filesystem" : "desktop";
  let output;
  try {
    output = execFileSync(
      process.execPath,
      [
        vitest,
        "run",
        "--project",
        project,
        "--no-cache",
        ...(config ? ["--config", config] : []),
        `--testNamePattern=${pattern}`,
        relativeFile,
      ],
      { cwd, encoding: "utf8", stdio: "pipe" },
    );
  } catch (error) {
    const output = `${error.stdout ?? ""}\n${error.stderr ?? ""}`;
    const invalid =
      /(?:Transform failed|Failed to load|SyntaxError|Build failed|parse error|Unexpected token)/i.test(
        output,
      );
    error.kind = invalid ? "invalid" : "red";
    throw error;
  }
  if (/Tests\s+0 passed/.test(output) || /No test files found/.test(output))
    throw new Error(`witness did not execute: ${file}`);
  return output;
}

function groupWitnesses(registry) {
  const grouped = new Map();
  for (const port of registry.writePorts) {
    for (const kind of ["allow", "withhold"]) {
      const witness = port[kind]?.witness;
      if (!witness) continue;
      const rows = grouped.get(witness.file) ?? [];
      rows.push({ id: port.id, kind, title: witness.anchor });
      grouped.set(witness.file, rows);
    }
  }
  return grouped;
}

function prepareWorktree() {
  const directory = mkdtempSync(join(tmpdir(), "compat-write-witness-"));
  execFileSync("git", ["worktree", "add", "--detach", directory, "HEAD"], {
    cwd: root,
    stdio: "pipe",
  });
  for (const relative of [
    "node_modules",
    "apps/desktop/node_modules",
    "packages/backend/node_modules",
  ]) {
    const target = join(directory, relative);
    symlinkSync(join(root, relative), target, "dir");
  }
  return directory;
}

function removeWorktree(directory) {
  try {
    execFileSync("git", ["worktree", "remove", "--force", directory], {
      cwd: root,
      stdio: "pipe",
    });
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}

export function executeCompatWitnesses(registry, { limit = Infinity } = {}) {
  const grouped = groupWitnesses(registry);
  const production = [];
  const mutations = [];
  for (const [file, witnesses] of grouped) {
    testCommand(
      desktop,
      file,
      witnesses.map(({ title }) => title),
    );
    production.push({ file, witnesses: witnesses.length });
  }
  for (const port of registry.writePorts.slice(0, limit)) {
    const targets = [
      { kind: "callPoint", ...port.callPoint },
      ...(port.physicalWrite ? [{ kind: "physicalWrite", ...port.physicalWrite }] : []),
    ];
    for (const target of targets) {
      const directory = prepareWorktree();
      try {
        const targetFile = join(directory, target.file);
        writeFileSync(targetFile, mutateCallPoint(targetFile, target.symbol));
        const affected = [];
        const witnessRows =
          target.kind === "physicalWrite"
            ? [port.physicalWitness]
            : [port.allow?.witness, port.withhold?.witness];
        for (const witness of witnessRows) {
          if (!witness) continue;
          affected.push({
            file: witness.file,
            title: witness.anchor,
            kind: witness === port.allow?.witness ? "allow" : "withhold",
          });
        }
        for (const witness of affected) {
          try {
            testCommand(join(directory, "apps/desktop"), witness.file, [witness.title]);
            throw new Error(`${port.id}/${witness.kind} stayed green after production mutation`);
          } catch (error) {
            if (error.message.includes("stayed green")) throw error;
            mutations.push({
              id: port.id,
              kind: witness.kind,
              target: target.kind,
              result: error.kind ?? "red",
              ...(error.kind === "invalid" ? { detail: error.message } : {}),
            });
          }
        }
      } finally {
        removeWorktree(directory);
      }
    }
  }
  const witnessMutations = mutations.filter(({ target }) => target === "callPoint");
  const physicalMutations = mutations.filter(({ target }) => target === "physicalWrite");
  const red = witnessMutations.filter(({ result }) => result === "red").length;
  const invalid = witnessMutations.filter(({ result }) => result === "invalid").length;
  return {
    production,
    mutations,
    red,
    invalid,
    physicalRed: physicalMutations.filter(({ result }) => result === "red").length,
    physicalInvalid: physicalMutations.filter(({ result }) => result === "invalid").length,
    detectionRate: witnessMutations.length ? red / witnessMutations.length : 0,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const registry = JSON.parse(
    readFileSync(join(root, "docs/development/compat-write-port-registry.json"), "utf8"),
  );
  const limit = Number(process.env.COMPAT_WRITE_WITNESS_LIMIT ?? Infinity);
  try {
    console.log(JSON.stringify(executeCompatWitnesses(registry, { limit })));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

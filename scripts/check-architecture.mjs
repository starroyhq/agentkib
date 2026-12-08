import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";

// Use the parser already installed for the Web build and its session UI budget check.
const requireWeb = createRequire(new URL("../apps/web/package.json", import.meta.url));
const { parseSync } = await import(pathToFileURL(requireWeb.resolve("vite")));

const baselinePath = "scripts/architecture-baseline.json";
const registryPath = "docs/development/compat-registry.md";
const maxProductLines = 1500;
const agentIds = new Set([
  "antigravity",
  "claude-code",
  "codex",
  "cursor",
  "deepseek-harness",
  "devin",
  "grok-build",
  "hermes",
  "open-claw",
  "opencode",
]);
const providerDeclaration = "packages/runtime-protocol/src/session-providers.ts";
const generatedContracts = new Set([
  "packages/runtime-protocol/src/generated/remote-contract.ts",
  "packages/runtime-protocol/generated/remote_protocol.g.dart",
]);
const compatibilityMarker = /legacy|compat|fallback/i;
const typeScriptFile = /\.(?:[cm]?ts|tsx)$/;
const jsFamilyFile = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const workspaceSource = /^(?:apps|packages)\//;
const productSource = /\.(?:[cm]?[jt]s|[jt]sx|css|html|swift|py|sh|ps1|nsh)$/;
const uiPrimitiveSource = /\.(?:[cm]?[jt]s|[jt]sx|css)$/;
const sharedUiDir = /^packages\/ui\/src\/([^/]+)$/;
const desktopUiDir = /^apps\/desktop\/src\/components\/ui\/([^/]+)$/;
const webUiDir = /^apps\/web\/src\/(?:.*\/)?components\/ui\/([^/]+)$/;
const comparison = new Set(["===", "!==", "==", "!="]);
const expressionWrappers = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
]);

/** Workspace packages by the name other packages import them with. */
const packageNames = new Map([
  ["@agentkib/agent-identity", "packages/agent-identity"],
  ["@agentkib/backend", "packages/backend"],
  ["@agentkib/claude-bridge-plugin", "packages/claude-bridge-plugin"],
  ["@agentkib/conversation-state", "packages/conversation-state"],
  ["agentkib-dsh-bridge", "packages/dsh-bridge-plugin"],
  ["@agentkib/runtime-protocol", "packages/runtime-protocol"],
  ["@agentkib/session-catalog", "packages/session-catalog"],
  ["@agentkib/session-ui", "packages/session-ui"],
  ["@agentkib/ui", "packages/ui"],
  ["@agentkib/web-client", "packages/web-client"],
  ["@agentkib/desktop", "apps/desktop"],
  ["@agentkib/web", "apps/web"],
]);
const leafPackages = new Set(["packages/runtime-protocol", "packages/ui"]);
const contractPackages = new Set([
  "packages/web-client",
  "packages/conversation-state",
  "packages/session-catalog",
  "packages/agent-identity",
]);
const backendSource = "packages/backend/src/";
const packageManifest = /^(?:apps|packages)\/[^/]+\/package\.json$/;
const backendAgents = /^packages\/backend\/src\/agents\/([^/]+)\//;
/** The shared ACP layer lives under agents/ but belongs to no single Agent. */
const sharedAgentCode = new Set(["acp"]);
const agentOf = (file) => {
  const agent = backendAgents.exec(file)?.[1];
  return sharedAgentCode.has(agent) ? undefined : agent;
};
const sessionUiAgents = /^packages\/session-ui\/src\/agents\/([^/]+)\//;
/** Only files that belong to one Agent may compare Agent names. */
const ownedByAgent = (file) => {
  const agent = agentOf(file) ?? sessionUiAgents.exec(file)?.[1];
  return sharedAgentCode.has(agent) ? undefined : agent;
};
const providerRegistry = "packages/backend/src/sessions/providers.ts";
const backendEntry = "packages/backend/src/index.ts";
const providerRegistration =
  /^packages\/backend\/src\/agents\/[^/]+\/session-provider(?:\.[cm]?[jt]sx?)?$/;
/**
 * The Provider registry wires every Agent's readers; the backend entry may import each Agent's
 * session-provider. Re-exporting an Agent's code through either file still counts.
 */
const assemblyAllows = (file, target, reexport) =>
  !reexport &&
  (file === providerRegistry || (file === backendEntry && providerRegistration.test(target)));
const dependencySections = [
  "packageDirection",
  "desktopRuntime",
  "backendCycles",
  "agentCoupling",
  "backendTopLevel",
];
const tightenHint =
  "After removing it, run node scripts/check-architecture.mjs --tighten; the baseline only shrinks.";

function agentLiteral(node) {
  while (expressionWrappers.has(node?.type)) node = node.expression;
  if (node?.type === "Literal") return agentIds.has(node.value);
  return (
    node?.type === "TemplateLiteral" &&
    node.expressions.length === 0 &&
    agentIds.has(node.quasis[0].value.cooked)
  );
}

function walk(node, visit) {
  if (typeof node?.type !== "string") return;
  visit(node);
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) child.forEach((item) => walk(item, visit));
    else if (child && typeof child === "object") walk(child, visit);
  }
}

const acpAdapterDirectory = /^packages\/backend\/src\/agents\/(?:acp|antigravity|devin)\//;
const acpProcessOwners = new Set([
  "packages/backend/src/agents/acp/native-launch.ts",
  // Existing Devin account/status commands. These do not construct the ACP transport.
  "packages/backend/src/agents/devin/devin-managed-runner.ts",
  "packages/backend/src/agents/devin/devin-usage.ts",
]);
const directProcessModule = new Set(["node:child_process", "child_process", "cross-spawn"]);

function processImport(node) {
  if (node.type === "ImportDeclaration" && node.importKind !== "type")
    return (
      !(
        node.specifiers.length > 0 && node.specifiers.every((part) => part.importKind === "type")
      ) && directProcessModule.has(node.source.value)
    );
  if (node.type === "ImportExpression") return directProcessModule.has(node.source.value);
  return (
    node.type === "CallExpression" &&
    node.callee.type === "Identifier" &&
    node.callee.name === "require" &&
    directProcessModule.has(node.arguments[0]?.value)
  );
}

function physicalLines(source) {
  if (source === "") return 0;
  const lines = source.split(/\r\n|\n|\r/);
  return lines.at(-1) === "" ? lines.length - 1 : lines.length;
}

function productFile(file) {
  return (
    workspaceSource.test(file) &&
    productSource.test(file) &&
    !generatedContracts.has(file) &&
    !/(?:^|\/)(?:test|tests|__tests__|fixtures|__fixtures__|__mocks__)(?:\/|$)/.test(file) &&
    !/\.(?:test|spec)\./.test(file)
  );
}

function increment(markers, kind, text, position) {
  const key = `${kind}: ${text}`;
  if (!markers.has(key)) markers.set(key, []);
  markers.get(key).push(position);
}

export function scanSource(file, source) {
  const size = productFile(file) ? physicalLines(source) : 0;
  const agentJudgments = [];
  const processImports = [];
  const markers = new Map();
  const imports = [];
  const providerExports = [];
  if (!jsFamilyFile.test(file))
    return { size, agentJudgments, markers, processImports, imports, providerExports };

  const { program, comments, errors } = parseSync(file, source, { sourceType: "unambiguous" });
  if (errors.length) {
    throw new Error(`Could not parse ${file}: ${errors[0].message}`);
  }
  const countAgentJudgments =
    typeScriptFile.test(file) &&
    file !== providerDeclaration &&
    !generatedContracts.has(file) &&
    !ownedByAgent(file);
  const countMarkers = workspaceSource.test(file);
  const identifierPositions = new Set();
  const checkLaunch =
    acpAdapterDirectory.test(file) && productFile(file) && !acpProcessOwners.has(file);
  // Runtime bindings an import brings in. Bare, star and dynamic imports count as one.
  const runtimeNames = (kind, specifiers) =>
    kind === "type"
      ? 0
      : specifiers?.length
        ? specifiers.filter((part) => (part.importKind ?? part.exportKind) !== "type").length
        : 1;
  /** A module path written as a string, or as a template literal without placeholders. */
  const modulePath = (node) =>
    node?.type === "Literal" && typeof node.value === "string"
      ? node.value
      : node?.type === "TemplateLiteral" && node.expressions.length === 0
        ? node.quasis[0].value.cooked
        : undefined;
  const record = (specifier, start, names, flags = {}) =>
    imports.push({ specifier, start, names, type: names === 0, ...flags });
  // Local runtime bindings and the module each was imported from.
  const importedFrom = new Map();
  walk(program, (node) => {
    if (checkLaunch && processImport(node)) processImports.push(node.start);
    if (node.type === "ImportDeclaration") {
      const names = runtimeNames(node.importKind, node.specifiers);
      // A namespace import reaches every export of the module.
      const whole =
        names > 0 && node.specifiers.some((part) => part.type === "ImportNamespaceSpecifier");
      record(node.source.value, node.start, names, { whole });
      for (const part of node.specifiers)
        if (node.importKind !== "type" && part.importKind !== "type")
          importedFrom.set(part.local.name, node.source.value);
    } else if (node.type === "ExportAllDeclaration" && node.source)
      record(node.source.value, node.start, node.exportKind === "type" ? 0 : 1, {
        reexport: true,
        whole: node.exportKind !== "type",
      });
    else if (node.type === "ExportNamedDeclaration" && node.source)
      record(node.source.value, node.start, runtimeNames(node.exportKind, node.specifiers), {
        reexport: true,
      });
    else if (node.type === "ImportExpression" && modulePath(node.source) !== undefined)
      record(modulePath(node.source), node.start, 1, { dynamic: true, whole: true });
    else if (
      node.type === "CallExpression" &&
      node.callee?.type === "Identifier" &&
      node.callee.name === "require" &&
      modulePath(node.arguments[0]) !== undefined
    )
      record(modulePath(node.arguments[0]), node.start, 1, { whole: true });
    if (
      countAgentJudgments &&
      ((node.type === "BinaryExpression" &&
        comparison.has(node.operator) &&
        (agentLiteral(node.left) || agentLiteral(node.right))) ||
        (node.type === "SwitchCase" && agentLiteral(node.test)))
    )
      agentJudgments.push(node.start);

    if (
      countMarkers &&
      (node.type === "Identifier" ||
        node.type === "JSXIdentifier" ||
        node.type === "PrivateIdentifier") &&
      compatibilityMarker.test(node.name) &&
      !identifierPositions.has(node.start)
    ) {
      identifierPositions.add(node.start);
      const name = node.type === "PrivateIdentifier" ? `#${node.name}` : node.name;
      increment(markers, "identifier", name, node.start);
    }
  });
  // Direct hand-offs through an identifier or a member of the imported value.
  const handedOn = (expression) => {
    while (expressionWrappers.has(expression?.type)) expression = expression.expression;
    if (expression?.type === "MemberExpression") return handedOn(expression.object);
    return expression?.type === "Identifier" ? importedFrom.get(expression.name) : undefined;
  };
  // Resolve one local const binding using only the original imports. Calls and other wrappers
  // can change what is exported, so this does not try to trace their values.
  const aliases = new Map();
  for (const statement of program.body) {
    const declaration = statement.declaration ?? statement;
    if (declaration.type !== "VariableDeclaration" || declaration.kind !== "const") continue;
    for (const { id, init } of declaration.declarations) {
      const source = handedOn(init);
      if (!source) continue;
      const bindings =
        id.type === "ObjectPattern"
          ? id.properties.filter((part) => part.type === "Property").map((part) => part.value)
          : [id];
      for (const binding of bindings)
        if (binding.type === "Identifier") aliases.set(binding.name, source);
    }
  }
  for (const [name, source] of aliases) importedFrom.set(name, source);
  for (const statement of program.body) {
    const sources = [];
    if (statement.type === "ExportNamedDeclaration" && !statement.source) {
      if (statement.exportKind !== "type")
        for (const part of statement.specifiers ?? [])
          if (part.exportKind !== "type") sources.push(importedFrom.get(part.local.name));
      for (const declaration of statement.declaration?.declarations ?? [])
        sources.push(handedOn(declaration.init));
    } else if (statement.type === "ExportDefaultDeclaration")
      sources.push(handedOn(statement.declaration));
    for (const source of sources)
      if (source) record(source, statement.start, 1, { reexport: true, localExport: true });
  }
  for (const comment of countMarkers ? comments : []) {
    // JSDoc prefixes and indentation do not identify a compatibility branch.
    let position = comment.start + 2; // Skip the opening // or /*.
    for (const line of comment.value.split("\n")) {
      const text = line
        .trim()
        .replace(/^\*\s*/, "")
        .replace(/\s+/g, " ");
      if (compatibilityMarker.test(text)) increment(markers, "comment", text, position);
      position += line.length + 1;
    }
  }
  if (providerRegistration.test(file) && productFile(file))
    providerExports.push(...providerExportProblems(program));
  return { size, agentJudgments, markers, processImports, imports, providerExports };
}

const typeDeclarations = new Set(["TSInterfaceDeclaration", "TSTypeAliasDeclaration"]);

/**
 * An Agent's session-provider module is the one module the backend entry may import from freely,
 * so its only runtime export is the Provider class it declares.
 */
function providerExportProblems(program) {
  const problems = [];
  let classes = 0;
  for (const statement of program.body) {
    if (statement.type === "ExportAllDeclaration") {
      if (statement.exportKind !== "type")
        problems.push({ start: statement.start, message: "must not re-export other modules" });
    } else if (statement.type === "ExportNamedDeclaration") {
      if (statement.exportKind === "type") continue;
      const declaration = statement.declaration;
      if (declaration?.type === "ClassDeclaration" && !declaration.declare) classes += 1;
      else if (declaration && !typeDeclarations.has(declaration.type) && !declaration.declare)
        problems.push({ start: statement.start, message: "may only export its Provider class" });
      else if (
        !declaration &&
        (statement.specifiers ?? []).some((part) => part.exportKind !== "type")
      )
        problems.push({
          start: statement.start,
          message: statement.source
            ? "must not re-export other modules"
            : "may only export its Provider class, declared with export class",
        });
    } else if (statement.type === "ExportDefaultDeclaration") {
      if (statement.declaration?.type === "ClassDeclaration") classes += 1;
      else problems.push({ start: statement.start, message: "may only export its Provider class" });
    }
  }
  if (classes !== 1)
    problems.push({
      start: 0,
      message: `must export exactly one Provider class, found ${classes}`,
    });
  return problems;
}

function packageOf(file) {
  return /^((?:apps|packages)\/[^/]+)\//.exec(file)?.[1];
}

/** Subpath exports of each workspace package, so `@agentkib/backend/x` resolves to its file. */
function packageExports(files) {
  const exports = new Map();
  for (const [name, directory] of packageNames) {
    const manifest = files.get(`${directory}/package.json`)?.source;
    const entries = manifest && JSON.parse(manifest).exports;
    if (!entries || typeof entries !== "object") continue;
    const targets = new Map();
    for (const [subpath, target] of Object.entries(entries)) {
      const file = typeof target === "string" ? target : (target?.default ?? target?.import);
      if (typeof file === "string" && !subpath.includes("*"))
        targets.set(subpath, posix.join(directory, file));
    }
    exports.set(name, targets);
  }
  return exports;
}

/** The workspace file or package path an import points at; outside packages stay undefined. */
function importTarget(file, specifier, known, exports = new Map()) {
  if (specifier.startsWith(".")) {
    const base = posix.normalize(posix.join(posix.dirname(file), specifier));
    const stem = base.replace(/\.[cm]?js$/, "");
    for (const candidate of [
      base,
      ...[".ts", ".tsx", ".mts", ".cts", ".js", ".mjs"].map((extension) => stem + extension),
      ...["ts", "tsx", "js"].map((extension) => `${base}/index.${extension}`),
    ])
      if (known.has(candidate)) return candidate;
    return base;
  }
  for (const [name, directory] of packageNames)
    if (specifier === name || specifier.startsWith(name + "/"))
      return exports.get(name)?.get(`.${specifier.slice(name.length)}`) ?? `${directory}/`;
}

function packageViolation(from, to) {
  if (from === to || !to) return false;
  if (leafPackages.has(from)) return true;
  if (contractPackages.has(from)) return to !== "packages/runtime-protocol";
  if (from === "packages/session-ui") return to === "packages/backend" || to.startsWith("apps/");
  if (from === "packages/backend")
    return (
      ["packages/session-ui", "packages/ui", "packages/web-client"].includes(to) ||
      to.startsWith("apps/")
    );
  return false;
}

function desktopSide(file) {
  return file.startsWith("apps/desktop/src/")
    ? "src"
    : file.startsWith("apps/desktop/electron/")
      ? "electron"
      : undefined;
}

/** Strongly connected groups of backend files that import each other at runtime. */
function runtimeCycles(edges) {
  const index = new Map(),
    low = new Map(),
    stack = [],
    onStack = new Set(),
    groups = [];
  let next = 0;
  const visit = (file) => {
    index.set(file, next);
    low.set(file, next++);
    stack.push(file);
    onStack.add(file);
    for (const target of edges.get(file) ?? []) {
      if (!index.has(target)) {
        visit(target);
        low.set(file, Math.min(low.get(file), low.get(target)));
      } else if (onStack.has(target)) low.set(file, Math.min(low.get(file), index.get(target)));
    }
    if (low.get(file) !== index.get(file)) return;
    const group = [];
    let member;
    do {
      member = stack.pop();
      onStack.delete(member);
      group.push(member);
    } while (member !== file);
    if (group.length > 1) groups.push(group.sort());
  };
  for (const file of [...edges.keys()].sort()) if (!index.has(file)) visit(file);
  return groups.sort((first, second) => (first[0] < second[0] ? -1 : 1));
}

/**
 * Dependency direction facts. Each map holds the import positions per "file -> target" (or per
 * file), so a baseline can allow exactly the existing ones.
 */
export function dependencyFacts(files) {
  const known = new Set(files.keys());
  const exports = packageExports(files);
  const packageDirection = new Map(),
    desktopRuntime = new Map(),
    agentCoupling = new Map(),
    edges = new Map();
  let backendTopLevel = 0;
  const add = (map, key, position) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(position);
  };
  for (const [file, { imports = [] }] of files) {
    if (!productFile(file) || !jsFamilyFile.test(file)) continue;
    if (file.startsWith(backendSource) && !file.slice(backendSource.length).includes("/"))
      backendTopLevel++;
    const from = packageOf(file);
    const side = desktopSide(file);
    const ownAgent = agentOf(file);
    for (const entry of imports) {
      const { specifier, start, type, dynamic, reexport, whole, localExport } = entry;
      const target = importTarget(file, specifier, known, exports);
      if (!target) continue;
      const to = packageOf(target);
      if (!localExport && packageViolation(from, to))
        add(packageDirection, `${file} -> ${to}`, start);
      if (type) continue;
      const targetSide = desktopSide(target);
      if (!localExport && side && targetSide && side !== targetSide)
        add(desktopRuntime, file, start);
      // Each runtime name counts, so widening an existing import is also new coupling. A whole
      // module reaches every export, so it has its own key with no recorded allowance.
      const agent = agentOf(target);
      if (agent && agent !== ownAgent && (ownAgent || !assemblyAllows(file, target, reexport))) {
        if (whole) add(agentCoupling, `${file} -> agents/${agent} *`, start);
        else
          for (let name = 0; name < (entry.names ?? 1); name++)
            add(agentCoupling, `${file} -> agents/${agent}`, start);
      }
      if (localExport) continue;
      if (!dynamic && file.startsWith(backendSource) && known.has(target) && productFile(target))
        edges.set(file, [...(edges.get(file) ?? []), target]);
    }
  }
  return {
    packageDirection,
    desktopRuntime,
    backendCycles: runtimeCycles(edges),
    agentCoupling,
    backendTopLevel,
  };
}

const counted = (map) => sortedEntries([...map].map(([key, positions]) => [key, positions.length]));

export function registryEntries(markdown) {
  // Other tables can track cross-repository decisions without registering local code.
  const table = markdown.split(/^## Tracked branches\s*$/m)[1]?.split(/^## /m)[0];
  if (!table) throw new Error("Missing Tracked branches section in the compatibility registry");
  const entries = new Map();
  for (const line of table.split(/\r?\n/)) {
    if (!line.startsWith("|") || /^\|\s*(?:(?:Path|代码位置)\s*\||[-:]+\s*\|)/.test(line)) continue;
    const row = /^\|\s*`([^`\s]+)`\s*\|\s*`([^`|]+)`\s*\|([^|]+)\|([^|]+)\|([^|]+)\|\s*$/.exec(
      line,
    );
    const fields = row?.slice(1).map((field) => field.trim());
    if (!fields?.every(Boolean) || !compatibilityMarker.test(fields[1]))
      throw new Error(`Invalid compatibility registry row: ${line}`);
    const [file, marker] = fields;
    if (!entries.has(file)) entries.set(file, new Set());
    if (entries.get(file).has(marker))
      throw new Error(`Duplicate compatibility entry: ${file} ${marker}`);
    entries.get(file).add(marker);
  }
  return entries;
}

function sortedEntries(entries) {
  return Object.fromEntries(
    [...entries].sort(([first], [second]) => (first === second ? 0 : first < second ? -1 : 1)),
  );
}

export function captureBaseline(files) {
  const agent = new Map(),
    large = new Map(),
    compatibility = new Map();
  for (const [file, { size, agentJudgments, markers, processImports }] of files) {
    if (agentJudgments.length) agent.set(file, agentJudgments.length);
    if (size > maxProductLines) large.set(file, size);
    if (markers.size)
      compatibility.set(file, sortedEntries([...markers].map(([key, hits]) => [key, hits.length])));
  }
  const facts = dependencyFacts(files);
  return {
    agent: sortedEntries(agent),
    large: sortedEntries(large),
    compatibility: sortedEntries(compatibility),
    packageDirection: counted(facts.packageDirection),
    desktopRuntime: counted(facts.desktopRuntime),
    backendCycles: facts.backendCycles,
    agentCoupling: counted(facts.agentCoupling),
    backendTopLevel: facts.backendTopLevel,
  };
}

const covers = (group, files) => files.every((file) => group.includes(file));

export function tightenedBaseline(baseline, actual) {
  function tightenCounts(previous, current) {
    return Object.fromEntries(
      Object.entries(previous).flatMap(([key, limit]) =>
        current[key] ? [[key, Math.min(limit, current[key])]] : [],
      ),
    );
  }
  const dependencies = {
    packageDirection: tightenCounts(baseline.packageDirection ?? {}, actual.packageDirection ?? {}),
    desktopRuntime: tightenCounts(baseline.desktopRuntime ?? {}, actual.desktopRuntime ?? {}),
    // A remaining group stays; a group that split keeps only its remaining smaller groups.
    backendCycles: (baseline.backendCycles ?? []).flatMap((group) =>
      (actual.backendCycles ?? []).some((current) => covers(current, group))
        ? [group]
        : (actual.backendCycles ?? []).filter((current) => covers(group, current)),
    ),
    agentCoupling: tightenCounts(baseline.agentCoupling ?? {}, actual.agentCoupling ?? {}),
    backendTopLevel: Math.min(baseline.backendTopLevel ?? 0, actual.backendTopLevel ?? 0),
  };
  return {
    agent: tightenCounts(baseline.agent, actual.agent),
    large: tightenCounts(baseline.large, actual.large),
    compatibility: Object.fromEntries(
      Object.entries(baseline.compatibility).flatMap(([file, markers]) => {
        const remaining = tightenCounts(markers, actual.compatibility[file] ?? {});
        return Object.keys(remaining).length ? [[file, remaining]] : [];
      }),
    ),
    ...Object.fromEntries(
      dependencySections.filter((key) => key in baseline).map((key) => [key, dependencies[key]]),
    ),
  };
}

function resolvedLine(source, position) {
  return source.slice(0, position).split(/\r\n|\n|\r/).length;
}

export function duplicateUiPrimitiveViolations(filePaths) {
  const shared = new Map();
  const desktop = new Map();
  const web = new Map();
  const isUiPrimitive = (file) =>
    uiPrimitiveSource.test(file) &&
    !/(?:^|\/)(?:test|tests|__tests__|fixtures|__fixtures__|__mocks__)(?:\/|$)/.test(file) &&
    !/\.(?:test|spec)\./.test(file);

  for (const file of filePaths) {
    if (!isUiPrimitive(file)) continue;
    const s = sharedUiDir.exec(file);
    if (s) {
      shared.set(s[1], file);
      continue;
    }
    const d = desktopUiDir.exec(file);
    if (d) {
      desktop.set(d[1], file);
      continue;
    }
    const w = webUiDir.exec(file);
    if (w) {
      if (!web.has(w[1])) web.set(w[1], []);
      web.get(w[1]).push(file);
    }
  }

  const errors = [];
  for (const [name, desktopFile] of desktop) {
    if (shared.has(name)) {
      errors.push(
        `${desktopFile}: duplicates shared UI primitive ${shared.get(name)}. Import from @agentkib/ui instead.`,
      );
    }
    if (web.has(name)) {
      for (const webFile of web.get(name)) {
        errors.push(
          `${webFile}: duplicates Desktop UI primitive ${desktopFile}. Move shared primitives to packages/ui/src instead.`,
        );
      }
    }
  }
  for (const [name, webFiles] of web) {
    if (shared.has(name)) {
      for (const webFile of webFiles) {
        errors.push(
          `${webFile}: duplicates shared UI primitive ${shared.get(name)}. Import from @agentkib/ui instead.`,
        );
      }
    }
  }
  return errors.sort();
}

export function violations(files, baseline, registry, movedMarkers = new Set()) {
  const errors = duplicateUiPrimitiveViolations(files.keys());
  const facts = dependencyFacts(files);
  const line = (key, positions, limit) => {
    const file = key.split(" -> ")[0];
    return `${file}:${resolvedLine(files.get(file).source, positions[limit])}`;
  };
  for (const [key, positions] of facts.packageDirection) {
    const limit = baseline.packageDirection?.[key] ?? 0;
    if (positions.length > limit)
      errors.push(
        `${line(key, positions, limit)}: ${key.split(" -> ")[0].split("/").slice(0, 2).join("/")} must not depend on ${key.split(" -> ")[1]}. Move what both need into packages/runtime-protocol (contracts) or the lower package. ${tightenHint}`,
      );
  }
  for (const [key, positions] of facts.desktopRuntime) {
    const limit = baseline.desktopRuntime?.[key] ?? 0;
    if (positions.length > limit)
      errors.push(
        `${line(key, positions, limit)}: runtime import across apps/desktop/src and apps/desktop/electron (${positions.length} > ${limit}). Share a type-only import, or move the code into a package both use. ${tightenHint}`,
      );
  }
  for (const group of facts.backendCycles)
    if (!(baseline.backendCycles ?? []).some((allowed) => covers(allowed, group)))
      errors.push(
        `packages/backend/src: new runtime import cycle: ${group.join(" <-> ")}. Break it with an import type, a callback, or a shared lower module. ${tightenHint}`,
      );
  for (const [key, positions] of facts.agentCoupling) {
    const limit = baseline.agentCoupling?.[key] ?? 0;
    if (positions.length > limit)
      errors.push(
        key.endsWith(" *")
          ? `${line(key, positions, limit)}: ${key.slice(0, -2)} imports a whole module of another Agent's implementation. Import the names it uses, go through the Provider, or move the shared part out of agents/. ${tightenHint}`
          : `${line(key, positions, limit)}: ${key} reaches into another Agent's implementation. Go through the Provider, or move the shared part out of agents/. ${tightenHint}`,
      );
  }
  const topLevelLimit = baseline.backendTopLevel ?? 0;
  if (facts.backendTopLevel > topLevelLimit)
    errors.push(
      `packages/backend/src: ${facts.backendTopLevel} top-level files exceed the ${topLevelLimit}-file budget. Put new files in a directory. ${tightenHint}`,
    );
  for (const [file, scanned] of files) {
    const { source, size, agentJudgments, markers, processImports = [] } = scanned;
    for (const { start, message } of scanned.providerExports ?? [])
      errors.push(
        `${file}:${resolvedLine(source, start)}: an Agent's session-provider ${message}. The backend entry imports this module without a budget.`,
      );
    for (const position of processImports)
      errors.push(
        `${file}:${resolvedLine(source, position)}: ACP adapters must launch through native-launch tickets.`,
      );
    const agentLimit = baseline.agent[file] ?? 0;
    if (agentJudgments.length > agentLimit)
      errors.push(
        `${file}:${resolvedLine(source, agentJudgments[agentLimit])}: Agent name comparisons increased from ${agentLimit} to ${agentJudgments.length}. Use Provider capabilities.`,
      );
    const lineLimit = baseline.large[file] ?? maxProductLines;
    if (size > lineLimit)
      errors.push(`${file}: ${size} lines exceeds its ${lineLimit}-line budget.`);
    const registered = registry.get(file);
    for (const [key, positions] of markers) {
      // A budget transferred to a new path cannot grandfather its registry entries.
      const limit = movedMarkers.has(file) ? 0 : (baseline.compatibility[file]?.[key] ?? 0);
      if (positions.length <= limit) continue;
      const isComment = key.startsWith("comment: ");
      const text = key.slice(key.indexOf(": ") + 2);
      if (
        registered &&
        (isComment ? [...registered].some((entry) => text.includes(entry)) : registered.has(text))
      )
        continue;
      errors.push(
        `${file}:${resolvedLine(source, positions[limit])}: register ${key} in ${registryPath}.`,
      );
    }
  }
  return errors;
}

function scanFiles(sources) {
  return new Map(
    [...sources]
      .filter(
        ([file]) => jsFamilyFile.test(file) || productFile(file) || packageManifest.test(file),
      )
      .map(([file, source]) => [file, { source, ...scanSource(file, source) }]),
  );
}

function git(root, args, options = {}) {
  return execFileSync("git", args, {
    cwd: root,
    maxBuffer: 64 * 1024 * 1024,
    encoding: "utf8",
    ...options,
  });
}

function workingSources(root) {
  const names = new Set(
    git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).split("\0"),
  );
  const files = new Map();
  for (const file of names) {
    if (!jsFamilyFile.test(file) && !productFile(file) && !packageManifest.test(file)) continue;
    const path = join(root, file);
    if (lstatSync(path, { throwIfNoEntry: false })?.isFile())
      files.set(file, readFileSync(path, "utf8"));
  }
  return files;
}

function revisionTree(root, ref) {
  const commit = git(root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim();
  return new Map(
    git(root, ["ls-tree", "-r", "-z", commit])
      .split("\0")
      .flatMap((entry) => {
        const separator = entry.indexOf("\t");
        if (separator === -1) return [];
        return [
          [
            entry.slice(separator + 1),
            {
              blob: entry.slice(0, separator).split(" ").at(-1),
              regular: entry.startsWith("100"),
            },
          ],
        ];
      }),
  );
}

function revisionBaseline(root, tree) {
  const existing = tree.get(baselinePath);
  const recorded = existing?.regular && JSON.parse(git(root, ["cat-file", "blob", existing.blob]));
  if (recorded && dependencySections.every((key) => key in recorded)) return recorded;

  // At adoption compare against the actual base tree, so the bootstrap cannot
  // bless product changes introduced by the same PR.
  const sources = [...tree].filter(
    ([file, entry]) =>
      entry.regular && (jsFamilyFile.test(file) || productFile(file) || packageManifest.test(file)),
  );
  const contents = git(root, ["cat-file", "--batch"], {
    input: Buffer.from(sources.map(([, { blob }]) => blob).join("\n") + "\n"),
    encoding: "buffer",
  });
  let offset = 0;
  const files = new Map();
  for (const [file, { blob }] of sources) {
    const head = contents.indexOf(10, offset);
    const [found, type, bytes] = contents.toString("utf8", offset, head).split(" ");
    const size = Number(bytes);
    if (found !== blob || type !== "blob" || !Number.isSafeInteger(size))
      throw new Error(`Could not read base source: ${file}`);
    files.set(file, contents.toString("utf8", head + 1, head + 1 + size));
    offset = head + size + 2;
  }
  // A base adopted before the dependency sections existed is measured for those sections, and
  // for Agent comparisons in files that the ownership rule counts and the recorded budget skipped.
  const measured = captureBaseline(scanFiles(files));
  return recorded
    ? { ...measured, ...recorded, agent: { ...measured.agent, ...recorded.agent } }
    : measured;
}

function checkBaselineGrowth(root, base, baseline, files) {
  const tree = revisionTree(root, base);
  const previous = revisionBaseline(root, tree);
  validateBaseline(previous);
  const current = { ...baseline };
  const sourceCounts = new Map();
  function baseCounts(file) {
    if (!sourceCounts.has(file)) {
      const entry = tree.get(file);
      sourceCounts.set(
        file,
        entry?.regular ? scanSource(file, git(root, ["cat-file", "blob", entry.blob])) : undefined,
      );
    }
    return sourceCounts.get(file);
  }
  let changedOriginals;
  const movedMarkers = new Set();
  for (const [section, budgetCount, sourceCount] of [
    ["agent", (count) => count ?? 0, (file) => file?.agentJudgments.length ?? 0],
    [
      "compatibility",
      (markers) => Object.values(markers ?? {}).reduce((sum, count) => sum + count, 0),
      (file) => [...(file?.markers.values() ?? [])].reduce((sum, hits) => sum + hits.length, 0),
    ],
  ]) {
    const remaining = { ...baseline[section] };
    let added = 0;
    for (const [file, budget] of Object.entries(baseline[section])) {
      if (tree.has(file)) continue;
      const count = budgetCount(budget);
      const actual = files.get(file);
      const matches =
        section === "agent"
          ? count === sourceCount(actual)
          : isDeepStrictEqual(
              budget,
              Object.fromEntries(
                [...(actual?.markers ?? [])].map(([key, markers]) => [key, markers.length]),
              ),
            );
      if (!actual || !matches)
        throw new Error(`Architecture baseline grew with unearned ${section} budget in ${file}.`);
      added += count;
      delete remaining[file];
      if (section === "compatibility") movedMarkers.add(file);
    }
    current[section] = remaining;
    if (added === 0) continue;

    // Baseline reductions and the actual removal must come from the same original files.
    let removed = 0;
    for (const [file, budget] of Object.entries(previous[section])) {
      const reduction = budgetCount(budget) - budgetCount(remaining[file]);
      if (reduction <= 0) continue;
      const actualReduction = sourceCount(baseCounts(file)) - sourceCount(files.get(file));
      removed += Math.min(reduction, Math.max(0, actualReduction));
    }
    // An existing file can absorb a moved comparison without spending more baseline.
    // Count its actual growth against transfers too, even if its ceiling is unchanged.
    changedOriginals ??= git(root, ["diff", "--no-renames", "--name-only", "-z", base, "--"])
      .split("\0")
      .filter((file) => jsFamilyFile.test(file) && tree.has(file));
    const netRemoved = changedOriginals.reduce(
      (total, file) => total + sourceCount(baseCounts(file)) - sourceCount(files.get(file)),
      0,
    );
    const transferable = Math.max(0, Math.min(removed, netRemoved));
    if (added > transferable)
      throw new Error(
        `Architecture baseline grew: new files claim ${added} ${section} counts, but originals released only ${transferable}.`,
      );
  }
  if (!isDeepStrictEqual(tightenedBaseline(current, previous), current))
    throw new Error("Architecture baseline grew compared with the base commit.");
  return movedMarkers;
}

export function validateBaseline(baseline) {
  const sections = ["agent", "large", "compatibility", ...dependencySections];
  if (
    !baseline ||
    !["agent", "large", "compatibility"].every((key) => key in baseline) ||
    !Object.keys(baseline).every((key) => sections.includes(key))
  )
    throw new Error("Architecture baseline has unknown or missing sections");
  function counts(value, min) {
    return (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.values(value).every((limit) => Number.isSafeInteger(limit) && limit >= min)
    );
  }
  if (
    !counts(baseline.agent, 1) ||
    !counts(baseline.large, maxProductLines + 1) ||
    !baseline.compatibility ||
    typeof baseline.compatibility !== "object" ||
    Array.isArray(baseline.compatibility) ||
    !Object.values(baseline.compatibility).every((value) => counts(value, 1)) ||
    !["packageDirection", "desktopRuntime", "agentCoupling"].every(
      (key) => !(key in baseline) || counts(baseline[key], 1),
    ) ||
    ("backendCycles" in baseline &&
      !(
        Array.isArray(baseline.backendCycles) &&
        baseline.backendCycles.every(
          (group) =>
            Array.isArray(group) &&
            group.length > 1 &&
            group.every((file) => typeof file === "string"),
        )
      )) ||
    ("backendTopLevel" in baseline &&
      !(Number.isSafeInteger(baseline.backendTopLevel) && baseline.backendTopLevel >= 0))
  )
    throw new Error("Invalid architecture baseline counts");
}

function summarize(baseline) {
  const sum = (counts) => Object.values(counts).reduce((total, count) => total + count, 0);
  return [
    `Agent comparisons: ${sum(baseline.agent)} in ${Object.keys(baseline.agent).length} files`,
    `large product files: ${Object.keys(baseline.large).length}`,
    `compatibility markers: ${Object.values(baseline.compatibility).reduce((total, markers) => total + sum(markers), 0)} in ${Object.keys(baseline.compatibility).length} files`,
    `reverse package imports: ${sum(baseline.packageDirection ?? {})}`,
    `desktop src/electron runtime imports: ${sum(baseline.desktopRuntime ?? {})}`,
    `backend cycles: ${(baseline.backendCycles ?? []).length}`,
    `Agent coupling: ${sum(baseline.agentCoupling ?? {})} names in ${new Set(Object.keys(baseline.agentCoupling ?? {}).map((key) => key.split(" -> ")[0])).size} files`,
    `backend top-level files: ${baseline.backendTopLevel ?? 0}`,
  ].join("; ");
}

function main() {
  const { values } = parseArgs({
    options: { tighten: { type: "boolean" }, base: { type: "string" } },
  });
  const root = git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
  const path = join(root, baselinePath);
  const baseline = JSON.parse(readFileSync(path, "utf8"));
  validateBaseline(baseline);
  const files = scanFiles(workingSources(root));
  const movedMarkers =
    values.base === undefined ? undefined : checkBaselineGrowth(root, values.base, baseline, files);
  const errors = violations(
    files,
    baseline,
    registryEntries(readFileSync(join(root, registryPath), "utf8")),
    movedMarkers,
  );
  if (errors.length) throw new Error(errors.join("\n"));
  const next = values.tighten ? tightenedBaseline(baseline, captureBaseline(files)) : baseline;
  if (values.tighten) writeFileSync(path, JSON.stringify(next, null, 2) + "\n");
  console.log(`Architecture baseline — ${summarize(next)}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

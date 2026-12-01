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
const backendAgents = /^packages\/backend\/src\/agents\/([^/]+)\//;
/** Files whose job is to wire every Agent's implementation into the runtime. */
const agentAssembly = new Set([
  "packages/backend/src/index.ts",
  "packages/backend/src/sessions/providers.ts",
]);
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
  const markers = new Map();
  const imports = [];
  if (!jsFamilyFile.test(file)) return { size, agentJudgments, markers, imports };

  const { program, comments, errors } = parseSync(file, source, { sourceType: "unambiguous" });
  if (errors.length) {
    throw new Error(`Could not parse ${file}: ${errors[0].message}`);
  }
  const countAgentJudgments =
    typeScriptFile.test(file) &&
    file !== providerDeclaration &&
    !generatedContracts.has(file) &&
    !file.split("/").includes("agents");
  const countMarkers = workspaceSource.test(file);
  const identifierPositions = new Set();
  const typeOnly = (kind, specifiers = []) =>
    kind === "type" ||
    (specifiers.length > 0 &&
      specifiers.every((specifier) => (specifier.importKind ?? specifier.exportKind) === "type"));
  walk(program, (node) => {
    if (node.type === "ImportDeclaration")
      imports.push({
        specifier: node.source.value,
        start: node.start,
        type: typeOnly(node.importKind, node.specifiers),
        dynamic: false,
      });
    else if (
      (node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") &&
      node.source
    )
      imports.push({
        specifier: node.source.value,
        start: node.start,
        type: typeOnly(node.exportKind, node.specifiers),
        dynamic: false,
      });
    else if (
      (node.type === "ImportExpression" &&
        node.source?.type === "Literal" &&
        typeof node.source.value === "string") ||
      (node.type === "CallExpression" &&
        node.callee?.type === "Identifier" &&
        node.callee.name === "require" &&
        node.arguments[0]?.type === "Literal" &&
        typeof node.arguments[0].value === "string")
    )
      imports.push({
        specifier: node.type === "ImportExpression" ? node.source.value : node.arguments[0].value,
        start: node.start,
        type: false,
        dynamic: node.type === "ImportExpression",
      });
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
  return { size, agentJudgments, markers, imports };
}

function packageOf(file) {
  return /^((?:apps|packages)\/[^/]+)\//.exec(file)?.[1];
}

/** The workspace file or package path an import points at; outside packages stay undefined. */
function importTarget(file, specifier, known) {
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
    if (specifier === name || specifier.startsWith(name + "/")) return `${directory}/`;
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
    const ownAgent = backendAgents.exec(file)?.[1];
    for (const { specifier, start, type, dynamic } of imports) {
      const target = importTarget(file, specifier, known);
      if (!target) continue;
      const to = packageOf(target);
      if (packageViolation(from, to)) add(packageDirection, `${file} -> ${to}`, start);
      if (type) continue;
      const targetSide = desktopSide(target);
      if (side && targetSide && side !== targetSide) add(desktopRuntime, file, start);
      const agent = backendAgents.exec(target)?.[1];
      if (
        agent &&
        file.startsWith(backendSource) &&
        agent !== ownAgent &&
        (ownAgent || !agentAssembly.has(file))
      )
        add(agentCoupling, `${file} -> agents/${agent}`, start);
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

const counted = (map) =>
  sortedEntries([...map].map(([key, positions]) => [key, positions.length]));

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
  for (const [file, { size, agentJudgments, markers }] of files) {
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

export function violations(files, baseline, registry) {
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
        `${line(key, positions, limit)}: ${key} reaches into another Agent's implementation. Go through the Provider, or move the shared part out of agents/. ${tightenHint}`,
      );
  }
  const topLevelLimit = baseline.backendTopLevel ?? 0;
  if (facts.backendTopLevel > topLevelLimit)
    errors.push(
      `packages/backend/src: ${facts.backendTopLevel} top-level files exceed the ${topLevelLimit}-file budget. Put new files in a directory. ${tightenHint}`,
    );
  for (const [file, { source, size, agentJudgments, markers }] of files) {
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
      const limit = baseline.compatibility[file]?.[key] ?? 0;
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
      .filter(([file]) => jsFamilyFile.test(file) || productFile(file))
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
    if (!jsFamilyFile.test(file) && !productFile(file)) continue;
    const path = join(root, file);
    if (lstatSync(path, { throwIfNoEntry: false })?.isFile())
      files.set(file, readFileSync(path, "utf8"));
  }
  return files;
}

export function revisionBaseline(root, ref) {
  const commit = git(root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim();
  const tree = git(root, ["ls-tree", "-r", "-z", commit])
    .split("\0")
    .flatMap((entry) => {
      const separator = entry.indexOf("\t");
      if (separator === -1 || !entry.startsWith("100")) return [];
      return [[entry.slice(0, separator).split(" ").at(-1), entry.slice(separator + 1)]];
    });
  const existing = tree.find(([, file]) => file === baselinePath);
  const recorded = existing && JSON.parse(git(root, ["cat-file", "blob", existing[0]]));
  if (recorded && dependencySections.every((key) => key in recorded)) return recorded;

  // At adoption compare against the actual base tree, so the bootstrap cannot
  // bless product changes introduced by the same PR.
  const sources = tree.filter(([, file]) => jsFamilyFile.test(file) || productFile(file));
  const contents = git(root, ["cat-file", "--batch"], {
    input: Buffer.from(sources.map(([hash]) => hash).join("\n") + "\n"),
    encoding: "buffer",
  });
  let offset = 0;
  const files = new Map();
  for (const [hash, file] of sources) {
    const head = contents.indexOf(10, offset);
    const [found, type, bytes] = contents.toString("utf8", offset, head).split(" ");
    const size = Number(bytes);
    if (found !== hash || type !== "blob" || !Number.isSafeInteger(size))
      throw new Error(`Could not read base source: ${file}`);
    files.set(file, contents.toString("utf8", head + 1, head + 1 + size));
    offset = head + size + 2;
  }
  // A base adopted before the dependency sections existed is measured for those sections.
  return { ...captureBaseline(scanFiles(files)), ...recorded };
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
    `Agent coupling: ${sum(baseline.agentCoupling ?? {})} in ${Object.keys(baseline.agentCoupling ?? {}).length} files`,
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
  if (values.base !== undefined) {
    const trusted = revisionBaseline(root, values.base);
    validateBaseline(trusted);
    if (!isDeepStrictEqual(tightenedBaseline(baseline, trusted), baseline))
      throw new Error("Architecture baseline grew compared with the base commit.");
  }
  const files = scanFiles(workingSources(root));
  const errors = violations(
    files,
    baseline,
    registryEntries(readFileSync(join(root, registryPath), "utf8")),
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

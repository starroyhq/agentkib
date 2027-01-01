import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { findTransitionWritePorts } from "../apps/desktop/test/fixtures/transition-write-port-inventory.mjs";
import { scanSqlExecutions } from "./scan-compat-sql-executions.mjs";

const productionRoots = ["packages/backend/src", "apps/desktop/electron/main"];
const sourceExtension = /\.(?:ts|tsx|js|mjs)$/;
const markerPattern = /\/\*\s*write-port:\s*([a-z0-9-]+)\s*\*\//g;
const declarationPatterns = [
  /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/,
  /^(?:export\s+)?class\s+([A-Za-z_$][\w$]*)\s*\{/,
  /^(?:async\s+)?(#?[A-Za-z_$][\w$]*)\s*\(/,
];
const effectPattern =
  /(?:\.run\s*\(|\.exec\s*\(|\.write\s*\(|\.send\s*\(|\.set\s*\(|\.commit\s*\(|\b(?:INSERT|UPDATE|DELETE|REPLACE)\b|\b(?:enqueueLeadReport|appendSessionQueueInput)\s*\(|\b(?:authorize|consume|commit|record|persist|migrate|settle|bind|queue|dispatch|withdraw|transfer|review)\w*\s*\()/i;
function filesUnder(root, directory) {
  const absolute = join(root, directory);
  if (!statSafe(absolute)?.isDirectory()) return [];
  const files = [];
  for (const name of readdirSync(absolute)) {
    const path = join(absolute, name);
    const stat = statSafe(path);
    if (stat?.isDirectory()) files.push(...filesUnder(root, relative(root, path)));
    else if (stat?.isFile() && sourceExtension.test(name)) files.push(relative(root, path));
  }
  return files;
}

function statSafe(path) {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

function findDeclaration(source, offset) {
  const after = source.slice(offset).replace(/^\s+/, "");
  for (const pattern of declarationPatterns) {
    const match = pattern.exec(after);
    if (!match) continue;
    const symbol =
      pattern === declarationPatterns[1]
        ? `class ${match[1]}`
        : pattern === declarationPatterns[2] && /^async\s/.test(match[0])
          ? `async ${match[1]}`
          : match[1];
    const start = offset + source.slice(offset).indexOf(after) + match.index;
    return { symbol, start };
  }
  return null;
}

function declarationBody(source, start) {
  const declaration = source.slice(start);
  const openingMatch = /^(?:export\s+)?class\s/.test(declaration)
    ? /\{/.exec(declaration)
    : /\)\s*(?::[^={;]+)?\s*\{/.exec(declaration);
  if (!openingMatch) return "";
  const opening = start + openingMatch.index + openingMatch[0].lastIndexOf("{");
  let depth = 0;
  for (let index = opening; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    if (source[index] === "}" && --depth === 0) return source.slice(start, index + 1);
  }
  return source.slice(start);
}

export function scanCompatWritePorts(root = process.cwd()) {
  const ports = [];
  const errors = [];
  for (const file of productionRoots.flatMap((directory) => filesUnder(root, directory))) {
    const source = readFileSync(join(root, file), "utf8");
    markerPattern.lastIndex = 0;
    let marker;
    while ((marker = markerPattern.exec(source))) {
      const declaration = findDeclaration(source, marker.index + marker[0].length);
      if (!declaration) {
        errors.push(`${file}: marker ${marker[1]} is not attached to a function, method or class`);
        continue;
      }
      const body = declarationBody(source, declaration.start);
      if (!effectPattern.test(body)) {
        errors.push(`${file}: marker ${marker[1]} has no write/delegation effect`);
        continue;
      }
      ports.push({ id: marker[1], callPoint: { file, symbol: declaration.symbol } });
    }
  }
  return { ports, errors };
}

export function scanPhysicalWritePorts(root = process.cwd()) {
  const sources = new Map(
    filesUnder(root, "packages/backend/src").map((file) => [
      file.replaceAll("\\", "/").replace(/^packages\/backend\/src\//, ""),
      readFileSync(join(root, file), "utf8"),
    ]),
  );
  const { rows, errors, covered } = scanSqlExecutions(sources);
  for (const row of rows) row.effectCall = sources.get(row.file)?.slice(row.start, row.end).trim();
  for (const [file, source] of sources) {
    try {
      for (const row of findTransitionWritePorts(file, source)) {
        if (!covered.get(file)?.has(JSON.stringify([row.start, row.end])))
          rows.push({ ...row, source: "transition-inventory" });
      }
    } catch (error) {
      errors.push(`${file}: ${error.message}`);
    }
  }
  return { rows, errors: [...new Set(errors)] };
}

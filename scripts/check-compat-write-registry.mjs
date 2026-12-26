import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const registryPath = "docs/development/compat-write-port-registry.json";
export const baselinePath = "docs/development/compat-write-port-baseline.json";
const productionPath = /^(?:apps\/desktop\/electron\/main|packages\/backend\/src)\//;
const witnessPath = /^apps\/desktop\/test\//;
const requiredWitnesses = ["allow", "withhold"];

function text(root, file) {
  if (typeof root?.readFile === "function") return root.readFile(file);
  const path = join(root, file);
  if (!existsSync(path)) return null;
  return readFileSync(path, "utf8");
}

function readJson(root, file) {
  const source = text(root, file);
  if (source === null) return null;
  try {
    return JSON.parse(source);
  } catch {
    return null;
  }
}

function hasExactToken(source, token) {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`).test(source);
}

function compareBaseline(registry, baseline, errors) {
  if (!baseline || baseline.schemaVersion !== 1 || !Array.isArray(baseline.writePorts)) {
    errors.push("compat write-port baseline must have schemaVersion 1 and writePorts[]");
    return;
  }
  const registryById = new Map();
  const baselineById = new Map();
  for (const [index, port] of registry.writePorts.entries()) {
    if (port?.id) registryById.set(port.id, { port, index });
  }
  for (const [index, port] of baseline.writePorts.entries()) {
    if (!port?.id) {
      errors.push(`baseline.writePorts[${index}]: missing id`);
      continue;
    }
    if (baselineById.has(port.id)) errors.push(`baseline: duplicate id ${port.id}`);
    baselineById.set(port.id, { port, index });
  }
  for (const [id, { port }] of baselineById) {
    const registered = registryById.get(id);
    if (!registered) {
      errors.push(`registry: missing baseline write port ${id}`);
      continue;
    }
    if (registered.port.version !== port.version) errors.push(`registry: version drift for ${id}`);
    if (JSON.stringify(registered.port.callPoint) !== JSON.stringify(port.callPoint))
      errors.push(`registry: callPoint drift from baseline for ${id}`);
  }
  for (const id of registryById.keys()) {
    if (!baselineById.has(id)) errors.push(`registry: unexpected write port ${id}`);
  }
}

export function validateCompatWriteRegistry(
  registry,
  root = process.cwd(),
  baseline = readJson(root, baselinePath),
) {
  const errors = [];
  if (!registry || registry.schemaVersion !== 1 || !Array.isArray(registry.writePorts))
    return ["compat write-port registry must have schemaVersion 1 and writePorts[]"];
  compareBaseline(registry, baseline, errors);
  const ids = new Set();
  for (const [index, port] of registry.writePorts.entries()) {
    const prefix = `writePorts[${index}]`;
    if (!port || typeof port !== "object") {
      errors.push(`${prefix}: entry must be an object`);
      continue;
    }
    for (const key of ["id", "version", "retirement", "callPoint", "allow", "withhold"])
      if (typeof port[key] !== "string" && (!port[key] || typeof port[key] !== "object"))
        errors.push(`${prefix}: missing ${key}`);
    if (typeof port.id === "string") {
      if (ids.has(port.id)) errors.push(`${prefix}: duplicate id ${port.id}`);
      ids.add(port.id);
    }
    const call = port.callPoint;
    if (!call || typeof call.file !== "string" || typeof call.symbol !== "string") {
      errors.push(`${prefix}: callPoint requires file and symbol`);
    } else {
      if (!productionPath.test(call.file))
        errors.push(`${prefix}: callPoint must be production code`);
      const source = text(root, call.file);
      if (source === null) errors.push(`${prefix}: callPoint file missing ${call.file}`);
      else if (!hasExactToken(source, call.symbol))
        errors.push(`${prefix}: callPoint drift ${call.file} ${call.symbol}`);
    }
    for (const kind of requiredWitnesses) {
      const witness = port[kind]?.witness;
      if (
        !witness ||
        typeof witness.file !== "string" ||
        typeof witness.anchor !== "string" ||
        typeof witness.entry !== "string"
      ) {
        errors.push(`${prefix}.${kind}: witness requires file, anchor and entry`);
        continue;
      }
      if (!witnessPath.test(witness.file))
        errors.push(`${prefix}.${kind}: witness must be a desktop test`);
      const source = text(root, witness.file);
      if (source === null) errors.push(`${prefix}.${kind}: witness file missing ${witness.file}`);
      else {
        if (!hasExactToken(source, witness.anchor))
          errors.push(`${prefix}.${kind}: anchor drift in ${witness.file}`);
        if (!hasExactToken(source, witness.entry))
          errors.push(`${prefix}.${kind}: production entry witness drift in ${witness.file}`);
      }
    }
  }
  return errors;
}

function main() {
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const registry = JSON.parse(readFileSync(join(root, registryPath), "utf8"));
  const baseline = JSON.parse(readFileSync(join(root, baselinePath), "utf8"));
  const errors = validateCompatWriteRegistry(registry, root, baseline);
  if (errors.length) throw new Error(errors.join("\n"));
  console.log(`Compatibility write-port registry — ${registry.writePorts.length} ports verified`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

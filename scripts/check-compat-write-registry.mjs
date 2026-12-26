import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { auditTransitionWritePorts } from "../apps/desktop/test/fixtures/transition-write-port-inventory.mjs";
import { transitionWritePorts } from "../apps/desktop/test/fixtures/transition-write-ports.mjs";
import { scanCompatWritePorts, scanPhysicalWritePorts } from "./scan-compat-write-ports.mjs";

export const registryPath = "docs/development/compat-write-port-registry.json";
const productionPath = /^(?:apps\/desktop\/electron\/main|packages\/backend\/src)\//;
const witnessPath = /^apps\/desktop\/test\//;
const requiredWitnesses = ["allow", "withhold"];

function text(root, file) {
  if (typeof root?.readFile === "function") return root.readFile(file);
  const path = join(root, file);
  if (!existsSync(path)) return null;
  return readFileSync(path, "utf8");
}

function hasExactToken(source, token) {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`).test(source);
}

function testWitness(source, witness) {
  if (new Set(["const", "let", "var", "function", "class", "return"]).has(witness.entry))
    return false;
  const escaped = witness.anchor.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const title = new RegExp(
    "(?:it|test|describe)(?:\\.each)?[\\s\\S]{0,500}?[\"']" + escaped + "[\"']",
  );
  const match = title.exec(source);
  if (!match) return false;
  const callbackStart = source.indexOf("=>", match.index + match[0].length);
  const opening = source.indexOf("{", callbackStart < 0 ? match.index : callbackStart);
  if (opening < 0) return false;
  let depth = 0;
  for (let index = opening; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    if (source[index] === "}" && --depth === 0)
      return source.slice(match.index, index + 1).includes(witness.entry);
  }
  return false;
}

function compareScannedPorts(registry, scanned, errors) {
  errors.push(...scanned.errors.map((error) => `scanner: ${error}`));
  const registryById = new Map();
  const scannedById = new Map();
  for (const [index, port] of registry.writePorts.entries()) {
    if (port?.id) registryById.set(port.id, { port, index });
  }
  for (const port of scanned.ports) {
    if (scannedById.has(port.id)) errors.push(`scanner: duplicate source write port ${port.id}`);
    scannedById.set(port.id, port);
  }
  for (const [id, port] of scannedById) {
    const registered = registryById.get(id);
    if (!registered) {
      errors.push(`registry: missing source write port ${id}`);
      continue;
    }
    if (JSON.stringify(registered.port.callPoint) !== JSON.stringify(port.callPoint))
      errors.push(`registry: callPoint drift from source for ${id}`);
  }
  for (const id of registryById.keys()) {
    if (!scannedById.has(id)) errors.push(`registry: unexpected write port ${id}`);
  }
}

function physicalReport(registry, physical, reverse) {
  const key = (file, owner) =>
    `${file}:${owner
      .replace(/^async /, "")
      .replace(/^class /, "")
      .replace(/^#/, "")}`;
  const registryKeys = new Set(
    registry.writePorts.map((port) =>
      key(
        port.callPoint?.file?.replace(/^packages\/backend\/src\//, ""),
        port.callPoint?.symbol ?? "",
      ),
    ),
  );
  const reverseByKey = new Map();
  for (const port of reverse.ports) {
    const reverseKey = key(port.file, port.owner);
    const rows = reverseByKey.get(reverseKey) ?? [];
    rows.push(port.disposition);
    reverseByKey.set(reverseKey, rows);
  }
  const physicalOnly = { permit: 0, pure: 0, removed: 0, unclassified: 0 };
  for (const row of physical.rows) {
    if (registryKeys.has(key(row.file, row.owner))) continue;
    const dispositions = reverseByKey.get(key(row.file, row.owner));
    if (!dispositions?.length) physicalOnly.unclassified += 1;
    else {
      const disposition = dispositions[0];
      physicalOnly[disposition] += 1;
    }
  }
  const physicalKeys = new Set(physical.rows.map((row) => key(row.file, row.owner)));
  const registryFiles = new Set(
    registry.writePorts.map((port) =>
      port.callPoint?.file?.replace(/^packages\/backend\/src\//, ""),
    ),
  );
  const reverseFiles = new Set(reverse.ports.map((port) => port.file));
  const registryOutsideReverse = registry.writePorts
    .filter(
      (port) => !reverseFiles.has(port.callPoint?.file?.replace(/^packages\/backend\/src\//, "")),
    )
    .map((port) => port.id);
  const physicalOutsideReverse = physical.rows.filter((row) => !reverseFiles.has(row.file)).length;
  const dispositionCounts = Object.fromEntries(
    ["permit", "pure", "removed"].map((disposition) => [
      disposition,
      transitionWritePorts.filter((port) => port.disposition === disposition).length,
    ]),
  );
  return {
    physicalWrites: physical.rows.length,
    physicalScanErrors: physical.errors,
    reverseInventoryRows: transitionWritePorts.length,
    reverseInventoryObserved: reverse.total,
    reverseDispositionCounts: dispositionCounts,
    registryEntries: registry.writePorts.length,
    registryFiles: registryFiles.size,
    registryOutsideReverse,
    physicalOutsideReverse,
    physicalOnly,
    registryOnly: [...registryKeys].filter((entry) => !physicalKeys.has(entry)),
    drift: reverse.drift,
  };
}

export function validateCompatWriteRegistry(
  registry,
  root = process.cwd(),
  { reverse, physical } = {},
) {
  const errors = [];
  if (!registry || registry.schemaVersion !== 1 || !Array.isArray(registry.writePorts))
    return ["compat write-port registry must have schemaVersion 1 and writePorts[]"];
  compareScannedPorts(registry, scanCompatWritePorts(root), errors);
  const report =
    physical && reverse && !physical.report
      ? physicalReport(registry, physical, reverse)
      : physical?.report;
  if (physical?.errors.length)
    errors.push(...physical.errors.map((error) => `physical scanner: ${error}`));
  if (report?.physicalOnly) {
    const { permit, unclassified } = report.physicalOnly;
    if (permit || unclassified)
      errors.push(`physical registry drift: permit=${permit}, unclassified=${unclassified}`);
    if (report.registryOnly.length)
      errors.push(`physical registry drift: registryOnly=${report.registryOnly.length}`);
  }
  if (reverse) {
    const drift = reverse.drift;
    if (drift.missing.length || drift.stale.length || drift.missingPermits.length)
      errors.push(
        `reverse inventory drift: missing=${drift.missing.length}, stale=${drift.stale.length}, missingPermits=${drift.missingPermits.length}`,
      );
  }
  const ids = new Set();
  for (const [index, port] of registry.writePorts.entries()) {
    const prefix = `writePorts[${index}]`;
    if (!port || typeof port !== "object") {
      errors.push(`${prefix}: entry must be an object`);
      continue;
    }
    for (const key of ["id", "version", "retirement", "callPoint", "allow", "withhold"])
      if (
        (typeof port[key] !== "string" && (!port[key] || typeof port[key] !== "object")) ||
        (typeof port[key] === "string" && port[key].trim().length === 0)
      )
        errors.push(`${prefix}: missing ${key}`);
    if (typeof port.id === "string") {
      if (ids.has(port.id)) errors.push(`${prefix}: duplicate id ${port.id}`);
      ids.add(port.id);
    }
    const call = port.callPoint;
    if (
      !call ||
      typeof call.file !== "string" ||
      !call.file ||
      typeof call.symbol !== "string" ||
      !call.symbol
    ) {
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
        !witness.file ||
        typeof witness.anchor !== "string" ||
        !witness.anchor ||
        typeof witness.entry !== "string" ||
        !witness.entry
      ) {
        errors.push(`${prefix}.${kind}: witness requires file, anchor and entry`);
        continue;
      }
      if (!witnessPath.test(witness.file))
        errors.push(`${prefix}.${kind}: witness must be a desktop test`);
      const source = text(root, witness.file);
      if (source === null) errors.push(`${prefix}.${kind}: witness file missing ${witness.file}`);
      else if (!testWitness(source, witness))
        errors.push(`${prefix}.${kind}: anchor drift in ${witness.file}`);
    }
  }
  return errors;
}

function main() {
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const registry = JSON.parse(readFileSync(join(root, registryPath), "utf8"));
  const reverse = auditTransitionWritePorts(undefined, { diagnosticOnly: true });
  const physical = scanPhysicalWritePorts(root);
  const report = physicalReport(registry, physical, reverse);
  console.log(`Compatibility write-port reconciliation ${JSON.stringify(report)}`);
  const errors = validateCompatWriteRegistry(registry, root, {
    reverse,
    physical: { ...physical, report },
  });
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

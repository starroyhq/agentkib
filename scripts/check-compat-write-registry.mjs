import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { auditTransitionWritePorts } from "../apps/desktop/test/fixtures/transition-write-port-inventory.mjs";
import { verifyAntigravityFrameHandoff } from "../apps/desktop/test/fixtures/worker-effect-acp-boundary.mjs";
import { transitionWritePorts } from "../apps/desktop/test/fixtures/transition-write-ports.mjs";
import {
  debtPath,
  frozenDebtGrowth,
  inspectNewDebt,
  witnessExecutionErrors,
} from "./compat-write-registry-evidence.mjs";
import {
  publishedWriteBindingDrift,
  reconcileWriteTransitions,
  verifyRegisteredMembers,
} from "./compat-write-port-transitions.mjs";
import { refusalWitnessPlan, testWitness } from "./compat-write-witness-source.mjs";
import { executeCompatWitnesses } from "./run-compat-write-witnesses.mjs";
import { scanCompatWritePorts, scanPhysicalWritePorts } from "./scan-compat-write-ports.mjs";

export const registryPath = "docs/development/compat-write-port-registry.json";
const productionPath = /^(?:apps\/desktop\/electron\/main|packages\/backend\/src)\//;
const witnessPath = /^apps\/desktop\/test\//;
const requiredWitnesses = ["allow", "withhold"];
const activeRegistryBucket = new Map([
  ["permit", "permit"],
  ["legacy-registered", "legacyRegistered"],
]);
const lifecycleProof = new Map([
  ["migrated", "D takeover and old-writer refusal"],
  ["retired", "absence of the physical write"],
  ["exempt-read", "read-only or disjoint physical scope"],
]);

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

function validatePortClassification(port, prefix, errors) {
  const classification = port.classification;
  if (!activeRegistryBucket.has(classification) && !lifecycleProof.has(classification)) {
    errors.push(`${prefix}: classification must be explicit`);
    return;
  }
  if (classification !== "legacy-registered") return;
  const legacy = port.legacy;
  const hContract = legacy?.hContract;
  const scope = legacy?.scope;
  const transition = legacy?.transition;
  const compat = legacy?.compat;
  if (
    !legacy ||
    !legacy.physicalWrite ||
    typeof legacy.physicalWrite.file !== "string" ||
    typeof legacy.physicalWrite.symbol !== "string" ||
    !legacy.physicalWrite.file ||
    !legacy.physicalWrite.symbol ||
    !hContract?.action ||
    !hContract.writeSet ||
    !hContract.rollback ||
    !hContract.unknown ||
    !scope?.owner ||
    !scope.physicalLibrary ||
    !scope.impactScope ||
    !scope.compatibilityVersion ||
    !transition?.reason ||
    !transition.retirementCondition ||
    !transition.migrationTarget ||
    !transition.preconditions ||
    !transition.mutationWitness ||
    !transition.latestCheckpoint ||
    !compat ||
    compat.id !== port.id ||
    !compat.expiresAt ||
    !compat.cleanupStatus ||
    port.dPermit === true
  ) {
    errors.push(`${prefix}: legacy-registered requires five bindings and no D permit`);
  }
}

function canonicalPhysicalRows(rows) {
  const byId = new Map();
  for (const row of rows) {
    const operation = row.operation ?? "delegate";
    const target = row.table ?? row.expression;
    const expression = row.expression.trim();
    const physicalId = [
      row.file,
      row.owner,
      operation,
      target,
      row.line,
      row.column,
      row.start,
      row.end,
      row.statement ?? 0,
      expression,
    ].join("|");
    const existing = byId.get(physicalId);
    if (existing) existing.evidenceSources.push(row.source);
    else byId.set(physicalId, { physicalId, row, evidenceSources: [row.source] });
  }
  return [...byId.values()];
}

export function phaseForReport({
  physicalErrors = [],
  unclassified = 0,
  unresolved = 0,
  registryOutsideReverse = [],
  registryOnly = [],
  missingPermits = 0,
  unprovenLifecycle = [],
  classification,
  drift,
}) {
  const stage =
    physicalErrors.length ||
    unclassified ||
    unresolved ||
    registryOutsideReverse.length ||
    registryOnly.length ||
    missingPermits
      ? "G0"
      : classification.violation ||
          classification.legacyRegistered ||
          classification.permit ||
          unprovenLifecycle.length ||
          drift.missing.length ||
          drift.stale.length
        ? "G1"
        : "G2";
  return {
    current: stage,
    green: stage === "G2",
    next: stage === "G0" ? "G1" : stage === "G1" ? "G2" : "H3",
  };
}

export function physicalReport(registry, physical, reverse, { root = process.cwd() } = {}) {
  const { members, errors: memberErrors } = verifyRegisteredMembers(
    registry,
    physical,
    reverse,
    root,
  );
  const key = (file, owner) =>
    `${file}:${owner
      .replace(/^async /, "")
      .replace(/^class /, "")
      .replace(/^#/, "")}`;
  const portKeys = (port) => [
    key(
      port.callPoint?.file?.replace(/^packages\/backend\/src\//, ""),
      port.callPoint?.symbol ?? "",
    ),
    ...(port.physicalWrite
      ? [
          key(
            port.physicalWrite.file?.replace(/^packages\/backend\/src\//, ""),
            port.physicalWrite.symbol ?? "",
          ),
        ]
      : []),
  ];
  const registryKeys = new Set(registry.writePorts.flatMap((port) => portKeys(port)));
  const bySite = new Map();
  const site = ({ file, owner, start, end }) =>
    Number.isSafeInteger(start) && Number.isSafeInteger(end) && end > start
      ? JSON.stringify([key(file, owner), start, end])
      : undefined;
  for (const port of reverse.ports) {
    const location = site(port);
    if (location === undefined) continue;
    const ports = bySite.get(location) ?? [];
    ports.push(port);
    bySite.set(location, ports);
  }
  const canonical = canonicalPhysicalRows(physical.rows);
  const physicalKeys = new Set(physical.rows.map((row) => key(row.file, row.owner)));
  const physicalOnly = { permit: 0, pure: 0, removed: 0, unclassified: 0 };
  const sqlWriteConfidence = { "confirmed-write": 0, "suspected-write": 0, unproven: 0 };
  for (const { row } of canonical) {
    if (Object.hasOwn(sqlWriteConfidence, row.confidence)) sqlWriteConfidence[row.confidence] += 1;
  }
  const unresolvedSql = canonical.flatMap(({ row }) =>
    row.unresolved
      ? [
          {
            file: row.file,
            owner: row.owner,
            line: row.line,
            column: row.column,
            expression: row.expression,
            confidence: row.confidence,
          },
        ]
      : [],
  );
  // Active registry entries bind compatibility write points. A lifecycle
  // label does not establish that a successor owns the write or an old writer is gone.
  const unprovenLifecycle = registry.writePorts.flatMap(({ id, classification }) =>
    lifecycleProof.has(classification)
      ? [{ id, classification, requiredProof: lifecycleProof.get(classification) }]
      : [],
  );
  const canonicalByRegistry = new Map();
  const classification = {
    permit: 0,
    legacyRegistered: 0,
    exemptRead: 0,
    migrated: 0,
    retired: 0,
    violation: 0,
  };
  const registryByKey = new Map();
  for (const port of registry.writePorts) {
    for (const registryKey of portKeys(port)) {
      const ports = registryByKey.get(registryKey) ?? [];
      ports.push(port);
      registryByKey.set(registryKey, ports);
    }
  }
  const debt = [];
  for (const item of canonical) {
    const ownerKey = key(item.row.file, item.row.owner);
    const memberPort = members.get(item.row);
    const matchedRegistry = memberPort
      ? [memberPort]
      : (registryByKey.get(ownerKey) ?? []).filter((port) => !port.members);
    const registryIds = matchedRegistry.map((port) => port.id);
    const reversePorts = bySite.get(site(item.row)) ?? [];
    const disposition = memberPort
      ? "permit"
      : reversePorts.length === 1
        ? reversePorts[0].disposition
        : undefined;
    // A pure entry describes a particular draft mutation, never SQL or a delegate.
    const pureDraft =
      disposition === "pure" &&
      item.row.source === "transition-inventory" &&
      item.row.kind === "draft" &&
      reversePorts[0].kind === "draft";
    if (!registryIds.length) {
      if (disposition === "permit" && !item.row.unresolved) physicalOnly.permit += 1;
      else if (pureDraft) physicalOnly.pure += 1;
      else physicalOnly.unclassified += 1;
    }
    const markDebt = (status) => {
      const { file, owner, line, column, operation, table, expression } = item.row;
      debt.push({
        row: item.row,
        identity: [
          "physical",
          file,
          owner,
          operation,
          table,
          expression,
          status,
          [...registryIds].sort(),
        ],
        description: `${file}:${line}:${column ?? 0} ${owner} ${operation ?? "delegate"} ${table ?? expression}`,
      });
    };
    if (item.row.unresolved) {
      classification.violation += 1;
      markDebt("unresolved");
    } else if (registryIds.length === 1 && disposition === "permit") {
      const status = matchedRegistry[0].classification;
      const bucket = activeRegistryBucket.get(status);
      classification[bucket ?? "violation"] += 1;
      markDebt(status);
      if (!bucket) continue;
      const members = canonicalByRegistry.get(registryIds[0]) ?? [];
      members.push(item.physicalId);
      canonicalByRegistry.set(registryIds[0], members);
    } else if (registryIds.length === 0 && pureDraft) {
      classification.exemptRead += 1;
    } else {
      classification.violation += 1;
      markDebt("unclassified");
    }
  }
  const registryFiles = new Set(
    registry.writePorts.map((port) =>
      port.callPoint?.file?.replace(/^packages\/backend\/src\//, ""),
    ),
  );
  const reverseFiles = new Set(reverse.ports.map((port) => port.file));
  const registryOutsideReverse = registry.writePorts
    .filter(
      (port) =>
        !reverseFiles.has(port.callPoint?.file?.replace(/^packages\/backend\/src\//, "")) &&
        ![...members.values()].includes(port),
    )
    .map((port) => port.id);
  const physicalOutsideReverse = physical.rows.filter((row) => !reverseFiles.has(row.file)).length;
  const dispositionCounts = Object.fromEntries(
    ["permit", "pure", "removed"].map((disposition) => [
      disposition,
      transitionWritePorts.filter((port) => port.disposition === disposition).length,
    ]),
  );
  const registryOnly = [...registryKeys].filter((entry) => !physicalKeys.has(entry));
  for (const owner of registryOnly) {
    const ids = (registryByKey.get(owner) ?? []).map((port) => port.id).sort();
    debt.push({ identity: ["registry-only", owner, ids], description: `registry-only ${owner}` });
  }
  for (const id of registryOutsideReverse)
    debt.push({
      identity: ["outside-reverse", id],
      description: `outside reverse inventory ${id}`,
    });
  for (const field of ["missing", "stale"]) {
    for (const { file, owner, expression, line } of reverse.drift[field]) {
      debt.push({
        identity: [field, file, owner, expression],
        description: `reverse ${field} ${file}:${line ?? 0} ${owner} ${expression}`,
      });
    }
  }
  const phase = phaseForReport({
    physicalErrors: physical.errors,
    unclassified: physicalOnly.unclassified,
    unresolved: unresolvedSql.length,
    registryOutsideReverse,
    registryOnly,
    missingPermits: reverse.drift.missingPermits.length,
    classification,
    unprovenLifecycle,
    drift: reverse.drift,
  });
  return {
    debt,
    members,
    memberErrors,
    rawRows: physical.rows.length,
    canonicalRows: canonical.length,
    duplicateSources: physical.rows.length - canonical.length,
    physicalWrites: physical.rows.length,
    physicalScanErrors: physical.errors,
    sqlWriteConfidence,
    unresolvedSql,
    reverseInventoryRows: transitionWritePorts.length,
    reverseInventoryObserved: reverse.total,
    reverseDispositionCounts: dispositionCounts,
    registryEntries: registry.writePorts.length,
    registryFiles: registryFiles.size,
    registryOutsideReverse,
    physicalOutsideReverse,
    physicalOnly,
    registryOnly,
    classification,
    unprovenLifecycle,
    registryMembers: Object.fromEntries(canonicalByRegistry),
    phase,
    drift: reverse.drift,
  };
}

export function validateCompatWriteRegistry(registry, root = process.cwd()) {
  const errors = [];
  if (!registry || registry.schemaVersion !== 1 || !Array.isArray(registry.writePorts))
    return ["compat write-port registry must have schemaVersion 1 and writePorts[]"];
  compareScannedPorts(registry, scanCompatWritePorts(root), errors);
  const ids = new Set();
  const witnessKeys = new Map();
  function registerWitness(witness, label) {
    const key = `${witness.file}\0${witness.anchor}`;
    const registered = witnessKeys.get(key) ?? [];
    const duplicate = registered.find(
      ({ caseName }) =>
        caseName === undefined || witness.caseName === undefined || caseName === witness.caseName,
    );
    if (duplicate)
      errors.push(`${label}: duplicate witness anchor already used by ${duplicate.label}`);
    registered.push({ caseName: witness.caseName, label });
    witnessKeys.set(key, registered);
  }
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
    validatePortClassification(port, prefix, errors);
    for (const kind of requiredWitnesses) {
      const witness = port[kind]?.witness;
      if (witness?.file && witness?.anchor) registerWitness(witness, `${prefix}.${kind}`);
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
    if (port.physicalWrite) {
      const physical = port.physicalWrite;
      if (
        typeof physical.file !== "string" ||
        !physical.file ||
        typeof physical.symbol !== "string" ||
        !physical.symbol ||
        !productionPath.test(physical.file)
      ) {
        errors.push(`${prefix}: physicalWrite requires a production file and symbol`);
      } else {
        const source = text(root, physical.file);
        if (source === null) errors.push(`${prefix}: physicalWrite file missing ${physical.file}`);
        else if (!hasExactToken(source, physical.symbol))
          errors.push(`${prefix}: physicalWrite drift ${physical.file} ${physical.symbol}`);
      }
    }
    const physicalWrite = port.physicalWrite;
    const physicalWitness = port.physicalWitness;
    if (!physicalWrite && physicalWitness)
      errors.push(`${prefix}: physicalWitness requires physicalWrite`);
    if (
      physicalWrite &&
      (!physicalWitness ||
        typeof physicalWitness.file !== "string" ||
        !physicalWitness.file ||
        !witnessPath.test(physicalWitness.file) ||
        typeof physicalWitness.anchor !== "string" ||
        !physicalWitness.anchor ||
        typeof physicalWitness.entry !== "string" ||
        !physicalWitness.entry ||
        typeof physicalWitness.operation !== "string" ||
        !physicalWitness.operation.trim() ||
        !physicalWitness.callPoint ||
        typeof physicalWitness.callPoint.file !== "string" ||
        !physicalWitness.callPoint.file ||
        typeof physicalWitness.callPoint.symbol !== "string" ||
        !physicalWitness.callPoint.symbol)
    ) {
      errors.push(
        `${prefix}: physicalWrite requires physicalWitness file, anchor, entry, operation and callPoint`,
      );
    } else if (physicalWrite) {
      registerWitness(physicalWitness, `${prefix}.physicalWitness`);
      const source = text(root, physicalWitness.file);
      if (source === null)
        errors.push(`${prefix}.physicalWitness: witness file missing ${physicalWitness.file}`);
      else if (
        physicalWitness.operation !== physicalWrite.symbol ||
        physicalWitness.callPoint.file !== physicalWrite.file ||
        physicalWitness.callPoint.symbol !== physicalWrite.symbol ||
        !testWitness(source, physicalWitness, physicalWrite)
      )
        errors.push(`${prefix}.physicalWitness: anchor drift in ${physicalWitness.file}`);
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
      if (typeof witness.operation !== "string" || !witness.operation.trim())
        errors.push(`${prefix}.${kind}: witness requires operation`);
      const witnessCallPoint = witness.callPoint;
      if (
        !witnessCallPoint ||
        typeof witnessCallPoint.file !== "string" ||
        !witnessCallPoint.file ||
        typeof witnessCallPoint.symbol !== "string" ||
        !witnessCallPoint.symbol
      ) {
        errors.push(`${prefix}.${kind}: witness requires callPoint.file and callPoint.symbol`);
      } else if (witnessCallPoint.file !== call?.file || witnessCallPoint.symbol !== call?.symbol) {
        errors.push(`${prefix}.${kind}: witness callPoint must match write-point callPoint`);
      }
      if (!witnessPath.test(witness.file))
        errors.push(`${prefix}.${kind}: witness must be a desktop test`);
      const source = text(root, witness.file);
      if (source === null) errors.push(`${prefix}.${kind}: witness file missing ${witness.file}`);
      else {
        const plan = refusalWitnessPlan(port.id, kind);
        if (!testWitness(source, witness, port.callPoint, plan))
          errors.push(
            `${prefix}.${kind}: ${plan ? "write-attempt binding drift" : "anchor drift"} in ${witness.file}`,
          );
      }
    }
  }
  return errors;
}

const antigravityAdapter = "packages/backend/src/agents/antigravity/antigravity-acp.ts";
const acpWriter = "packages/backend/src/agents/acp/frame-write.ts";

function currentHandoff(root, port) {
  const adapter = text(root, antigravityAdapter);
  const writer = text(root, acpWriter);
  return (
    port.id === "antigravity-native-frame" &&
    port.handoff === "antigravity-acp-frame" &&
    port.callPoint.file === antigravityAdapter &&
    port.callPoint.symbol === "async #write" &&
    port.physicalWrite?.file === acpWriter &&
    port.physicalWrite?.symbol === "createAcpFrameWriter" &&
    typeof adapter === "string" &&
    typeof writer === "string" &&
    verifyAntigravityFrameHandoff(adapter, writer).length === 0
  );
}

function verifyRegisteredHandoff(move, previous, _registry, root, port) {
  if (move.id !== "antigravity-native-frame" || !port || !currentHandoff(root, port)) return false;
  const old = previous.registry.writePorts.find(({ id }) => id === move.id);
  const scanned = previous.scanned.ports.filter(({ id }) => id === move.id);
  return (
    scanned.length === 1 &&
    scanned[0].callPoint.file === antigravityAdapter &&
    scanned[0].callPoint.symbol === "async #write" &&
    old?.classification === "permit" &&
    !old.physicalWrite &&
    old.callPoint.file === antigravityAdapter &&
    old.callPoint.symbol === "async #write" &&
    move.from.file === antigravityAdapter.replace("packages/backend/src/", "") &&
    move.from.owner === "write" &&
    move.from.expression === "this.writer.write(bytes," &&
    move.to.file === acpWriter.replace("packages/backend/src/", "") &&
    move.to.owner === "createAcpFrameWriter"
  );
}

async function main() {
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const registry = JSON.parse(readFileSync(join(root, registryPath), "utf8"));
  const violations = validateCompatWriteRegistry(registry, root);
  if (
    !registry ||
    registry.schemaVersion !== 1 ||
    !Array.isArray(registry.writePorts) ||
    registry.writePorts.some((port) => !port?.callPoint)
  )
    throw new Error(violations.join("\n"));

  const reverse = auditTransitionWritePorts(undefined, { diagnosticOnly: true });
  const physical = scanPhysicalWritePorts(root);
  const current = physicalReport(registry, physical, reverse, { root });
  const { debt, members, memberErrors, ...report } = current;
  violations.push(...memberErrors);
  const hardGate =
    process.argv.includes("--hard") || process.env.COMPAT_WRITE_REGISTRY_HARD_GATE === "1";
  violations.push(...physical.errors.map((error) => `physical scanner: ${error}`));
  violations.push(...reverse.drift.missingPermits.map((location) => `missing permit: ${location}`));
  for (const { id, classification, requiredProof } of report.unprovenLifecycle) {
    violations.push(
      `write-port ${id}: ${classification} requires independent proof of ${requiredProof}`,
    );
  }

  const frozen = JSON.parse(readFileSync(join(root, debtPath), "utf8"));
  const base = process.env.COMPAT_WRITE_REGISTRY_BASE_SHA;
  violations.push(...publishedWriteBindingDrift(root, base, registry, registryPath));
  const raw = inspectNewDebt(debt, registry, frozen);
  const transitions = await reconcileWriteTransitions({
    root,
    base,
    current,
    registry,
    physical,
    registryPath,
    physicalReport,
    memberPorts: members,
    verifyHandoff: verifyRegisteredHandoff,
  });
  violations.push(...transitions.errors);
  for (const port of registry.writePorts) {
    if (port.handoff !== undefined && !currentHandoff(root, port))
      violations.push(`write-port ${port.id}: physical handoff is missing or inconsistent`);
  }
  const explained = new Set(debt.filter(({ row }) => members.has(row)));
  for (const entry of transitions.explained) explained.add(entry);
  const { newDebt, changedRegistrations } = inspectNewDebt(debt, registry, frozen, {
    explained,
    bindings: transitions.bindings,
  });
  violations.push(...newDebt.map((detail) => `new write-port debt: ${detail}`));
  violations.push(
    ...changedRegistrations.map((id) => `frozen write-port registration drift: ${id}`),
  );
  violations.push(...frozenDebtGrowth(root, base, frozen));

  if (hardGate && !report.phase.green)
    violations.push(`hard gate requires G2 or later (current: ${report.phase.current})`);

  const executeWitnesses = process.argv.includes("--execute-witnesses") || report.phase.green;
  if (executeWitnesses && !violations.length) {
    try {
      report.witnessExecution = executeCompatWitnesses(registry);
    } catch (error) {
      report.witnessExecution = { status: "failed", message: error.message };
    }
    violations.push(...witnessExecutionErrors(registry, report.witnessExecution));
  } else {
    report.witnessExecution = { status: `deferred-${report.phase.current}` };
  }

  console.log(
    `Compatibility write-port reconciliation ${JSON.stringify({
      ...report,
      phase: { ...report.phase, green: report.phase.green && violations.length === 0 },
      newDebt,
      changedRegistrations,
      rawNewDebt: raw.newDebt,
      rawChangedRegistrations: raw.changedRegistrations,
      movedWritePorts: transitions.moved,
      retiredWritePorts: transitions.retired,
      verifiedMembers: members.size,
    })}`,
  );
  if (violations.length) throw new Error(violations.join("\n"));
  if (!report.phase.green) {
    console.warn(`Compatibility write-port debt report (${report.phase.current})`);
    return;
  }
  console.log(`Compatibility write-port registry — ${registry.writePorts.length} ports verified`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

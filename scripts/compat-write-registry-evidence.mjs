import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

export const debtPath = "docs/development/compat-write-port-debt.json";

function debtKey(identity) {
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

function registrationBindings(registry) {
  return registry.writePorts.map(({ id, callPoint, physicalWrite }) => [
    id,
    debtKey([callPoint.file, callPoint.symbol, physicalWrite?.file, physicalWrite?.symbol]),
  ]);
}

// This snapshot waives preexisting debt only. The validator always scans production independently.
export function freezeCompatWriteDebt(debt, registry) {
  const occurrences = new Map();
  for (const { identity } of debt) {
    const key = debtKey(identity);
    occurrences.set(key, (occurrences.get(key) ?? 0) + 1);
  }
  return {
    schemaVersion: 1,
    occurrences: Object.fromEntries([...occurrences].sort()),
    registered: Object.fromEntries(registrationBindings(registry).sort()),
  };
}

export function inspectNewDebt(debt, registry, frozen, { explained, bindings } = {}) {
  const digest = /^[a-f0-9]{64}$/;
  if (
    frozen?.schemaVersion !== 1 ||
    !frozen.occurrences ||
    !frozen.registered ||
    !Object.entries(frozen.occurrences).every(
      ([id, count]) => digest.test(id) && Number.isSafeInteger(count) && count > 0,
    ) ||
    !Object.values(frozen.registered).every((identity) => digest.test(identity))
  ) {
    throw new Error("Invalid compatibility write-port debt baseline");
  }
  const observed = new Map();
  const newDebt = [];
  for (const entry of debt) {
    const { identity, description } = entry;
    const key = debtKey(identity);
    const count = (observed.get(key) ?? 0) + 1;
    observed.set(key, count);
    if (count > (frozen.occurrences[key] ?? 0) && !explained?.has(entry)) newDebt.push(description);
  }
  const current = new Map(registrationBindings(registry));
  const changedRegistrations = Object.entries(frozen.registered).flatMap(([id, identity]) =>
    current.get(id) === identity || bindings?.has(id) ? [] : [id],
  );
  return { newDebt, changedRegistrations };
}

export function frozenDebtGrowth(root, base, frozen) {
  if (!base || /^0+$/.test(base)) return [];
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  const path = git("ls-tree", base, "--", debtPath);
  if (!path.trim()) return [];
  const historical = JSON.parse(git("show", `${base}:${debtPath}`));
  return [
    ...Object.entries(frozen.occurrences).flatMap(([id, count]) =>
      count > (historical.occurrences[id] ?? 0) ? [`frozen debt grew: ${id}`] : [],
    ),
    ...[...new Set([...Object.keys(historical.registered), ...Object.keys(frozen.registered)])]
      .filter((id) => historical.registered[id] !== frozen.registered[id])
      .map((id) => `frozen registration changed: ${id}`),
  ];
}

export function witnessExecutionErrors(registry, execution) {
  const expected = new Set();
  for (const { id, physicalWrite } of registry.writePorts) {
    for (const kind of ["allow", "withhold"]) expected.add(`${id}:${kind}:callPoint`);
    if (physicalWrite) expected.add(`${id}:physical:physicalWrite`);
  }
  const errors = [];
  for (const [field, status] of [
    ["baselines", "passed"],
    ["mutations", "red"],
  ]) {
    const unseen = new Set(expected);
    for (const { id, kind, target, result, directional } of execution?.[field] ?? []) {
      const key = `${id}:${kind}:${target}`;
      if (!unseen.delete(key)) errors.push(`witness ${field}: unexpected or duplicate ${key}`);
      if (result !== status) errors.push(`witness ${field}: ${key} = ${result}`);
      if (field === "mutations" && kind === "withhold" && directional !== true)
        errors.push(`witness ${field}: ${key} has no refusal-specific detection`);
    }
    for (const key of unseen) errors.push(`witness ${field}: missing ${key}`);
  }
  for (const field of [
    "invalid",
    "physicalInvalid",
    "missing",
    "unexecuted",
    "nonAssertion",
    "stayedGreen",
  ]) {
    if (execution?.[field] > 0) errors.push(`witness execution: ${field}=${execution[field]}`);
  }
  if (execution?.completed !== true)
    errors.push(
      `witness execution incomplete${execution?.message ? `: ${execution.message}` : ""}`,
    );
  return errors;
}

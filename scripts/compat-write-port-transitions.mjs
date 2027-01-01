import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  auditTransitionWritePorts,
  backendTransitionFiles,
  parseSync,
  walk,
} from "../apps/desktop/test/fixtures/transition-write-port-inventory.mjs";
import { scanCompatWritePorts, scanPhysicalWritePorts } from "./scan-compat-write-ports.mjs";

export const transitionPath = "docs/development/compat-write-port-transitions.json";
const backend = "packages/backend/src/";
const productionFile = /^(?:[\w-]+\/)*[\w.-]+\.ts$/;
const revision = /^[0-9a-f]{40}$/;
const normalize = (value) => value.replace(/\s+/gu, " ").trim();

export const memberKey = ({ file, owner, operation, table, expression }) =>
  JSON.stringify([file, owner, operation ?? "delegate", table ?? null, expression.trim()]);

const location = ({ file, owner, start, end }) => JSON.stringify([file, owner, start, end]);

function index(values, key) {
  const result = new Map();
  for (const value of values) {
    const id = key(value);
    const bucket = result.get(id) ?? [];
    bucket.push(value);
    result.set(id, bucket);
  }
  return result;
}

function validSite(site) {
  return (
    site &&
    typeof site.file === "string" &&
    productionFile.test(site.file) &&
    typeof site.owner === "string" &&
    site.owner.length > 0 &&
    typeof site.expression === "string" &&
    site.expression.trim().length > 0
  );
}

function sourceGuard(root, guard, parsed) {
  if (!validSite(guard)) return false;
  if (!parsed.has(guard.file)) {
    const path = join(root, backend, guard.file);
    const nodes = [];
    if (existsSync(path)) {
      const source = readFileSync(path, "utf8");
      const { program, errors } = parseSync(guard.file, source);
      if (errors.length === 0)
        walk(program, (node, parents) => {
          if (!/Expression$|Statement$/u.test(node.type)) return;
          const inside = [...parents].reverse();
          const method = inside.find(({ type }) => type === "MethodDefinition");
          const fn = inside.find(({ type }) => type === "FunctionDeclaration");
          const owner = method?.key?.name ?? fn?.id?.name ?? "<module>";
          nodes.push({ owner, expression: normalize(source.slice(node.start, node.end)) });
        });
    }
    parsed.set(guard.file, nodes);
  }
  return parsed
    .get(guard.file)
    .some(
      ({ owner, expression }) =>
        owner === guard.owner && expression === normalize(guard.expression),
    );
}

/** The registry may narrow an owner to explicit effect sites. Missing evidence never covers a row. */
export function verifyRegisteredMembers(registry, physical, reverse, root) {
  const errors = [];
  const bySite = index(physical.rows, memberKey);
  const reverseSites = index(reverse.ports, location);
  const physicalOwners = index(physical.rows, ({ file, owner }) => JSON.stringify([file, owner]));
  const parsed = new Map();
  const members = new Map();
  const claimed = new Set();
  for (const port of registry.writePorts) {
    if (port.members === undefined) continue;
    if (!Array.isArray(port.members) || !port.members.length || port.classification !== "permit") {
      errors.push(`write-port ${port.id}: explicit members require permit evidence`);
      continue;
    }
    for (const member of port.members) {
      if (!validSite(member)) {
        errors.push(`write-port ${port.id}: invalid physical member`);
        continue;
      }
      const key = memberKey(member);
      const rows = bySite.get(key) ?? [];
      const [row] = rows;
      if (
        claimed.has(key) ||
        rows.length !== 1 ||
        row.unresolved ||
        (member.kind !== undefined && member.kind !== row.kind)
      ) {
        errors.push(
          `write-port ${port.id}: physical member is missing, ambiguous or unresolved ${key}`,
        );
        if (row) members.delete(row);
        continue;
      }
      claimed.add(key);
      if (member.exclusive === true) {
        const owner = JSON.stringify([member.file, member.owner]);
        const authorized = new Set(port.members.filter(validSite).map(memberKey));
        if (physicalOwners.get(owner).some((candidate) => !authorized.has(memberKey(candidate)))) {
          errors.push(`write-port ${port.id}: unexpected physical effect beside ${key}`);
          continue;
        }
      }
      if (row.source === "sql" && member.call !== row.effectCall) {
        errors.push(`write-port ${port.id}: physical call arguments changed ${key}`);
        continue;
      }
      const reverseRows = reverseSites.get(location(row)) ?? [];
      const guards = member.guards ?? (member.guard ? [member.guard] : []);
      if (
        !Array.isArray(guards) ||
        guards.some((guard) => !sourceGuard(root, guard, parsed)) ||
        (!(reverseRows.length === 1 && reverseRows[0].disposition === "permit") &&
          !(guards.length && row.source === "sql" && row.confidence === "confirmed-write"))
      ) {
        errors.push(`write-port ${port.id}: member has no current permit path ${key}`);
        continue;
      }
      members.set(row, port);
    }
  }
  return { members, errors };
}

async function historicalReport(root, basis, report, registryPath) {
  const scratch = mkdtempSync(join(tmpdir(), "compat-write-basis-"));
  try {
    const paths = [
      backend,
      registryPath,
      "apps/desktop/electron/main",
      "apps/desktop/test/fixtures/transition-write-ports.mjs",
    ].filter((path) => execFileSync("git", ["ls-tree", basis, "--", path], { cwd: root }).length);
    const archive = execFileSync("git", ["archive", basis, "--", ...paths], {
      cwd: root,
      maxBuffer: 48 * 1024 * 1024,
    });
    execFileSync("tar", ["-xf", "-", "-C", scratch], { input: archive });
    const registry = JSON.parse(readFileSync(join(scratch, registryPath), "utf8"));
    const physical = scanPhysicalWritePorts(scratch);
    const { transitionWritePorts: expected } = await import(
      pathToFileURL(join(scratch, "apps/desktop/test/fixtures/transition-write-ports.mjs"))
    );
    const reverse = auditTransitionWritePorts(
      (file) => readFileSync(join(scratch, backend, file), "utf8"),
      {
        diagnosticOnly: true,
        files: backendTransitionFiles(scratch),
        expected,
      },
    );
    const scanned = scanCompatWritePorts(scratch);
    if (physical.errors.length || scanned.errors.length)
      throw new Error("historical write scan has errors");
    return {
      registry,
      physical,
      scanned,
      ...report(registry, physical, reverse, { root: scratch }),
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** A later candidate must still prove the published physical and logical bindings. */
export function publishedWriteBindingDrift(root, base, registry, registryPath) {
  if (!base || /^0+$/.test(base)) return [];
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  const tracked = (file) => git("ls-tree", base, "--", file).trim();
  const read = (file) => JSON.parse(git("show", `${base}:${file}`));
  const errors = [];
  if (tracked(registryPath)) {
    const current = new Map(registry.writePorts.map((port) => [port.id, port]));
    const binding = ({ classification, callPoint, physicalWrite, handoff, members }) =>
      JSON.stringify([classification, callPoint, physicalWrite, handoff, members]);
    for (const port of read(registryPath).writePorts.filter(({ members }) => members?.length)) {
      const next = current.get(port.id);
      if (!next || binding(port) !== binding(next))
        errors.push(`published write-port binding changed: ${port.id}`);
    }
  }
  if (tracked(transitionPath)) {
    const previous = read(transitionPath);
    const path = join(root, transitionPath);
    const next = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
    const active = new Set(next?.moves?.map((move) => JSON.stringify(move)));
    const retired = new Set(next?.retirements?.map((entry) => JSON.stringify(entry)));
    if ((previous.retirements ?? []).some((entry) => !retired.has(JSON.stringify(entry))))
      errors.push("published write-port retirement disappeared or changed");
    if (
      previous.basis !== next?.basis ||
      previous.moves.some((move) => !active.has(JSON.stringify(move)))
    )
      errors.push("published write-port transition disappeared or changed");
  }
  return errors;
}

/**
 * A moved site consumes one actually observed old site. Native storage changes require a
 * separate named handoff verifier; SQL moves retain the statement, operation and target.
 */
export async function reconcileWriteTransitions({
  root,
  base,
  current,
  registry,
  physical,
  memberPorts,
  physicalReport,
  registryPath,
  verifyHandoff,
}) {
  const result = { errors: [], moved: [], retired: [], explained: new Set(), bindings: new Set() };
  if (!existsSync(join(root, transitionPath))) return result;
  const manifest = JSON.parse(readFileSync(join(root, transitionPath), "utf8"));
  if (
    manifest?.schemaVersion !== 1 ||
    !revision.test(manifest.basis) ||
    !Array.isArray(manifest.moves) ||
    (manifest.retirements !== undefined && !Array.isArray(manifest.retirements)) ||
    (!manifest.moves.length && !manifest.retirements?.length)
  ) {
    result.errors.push("invalid write-port transition manifest");
    return result;
  }
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  try {
    git("merge-base", "--is-ancestor", manifest.basis, base && !/^0+$/.test(base) ? base : "HEAD");
    const previous = await historicalReport(root, manifest.basis, physicalReport, registryPath);
    const published =
      base &&
      base !== manifest.basis &&
      !/^0+$/.test(base) &&
      git("ls-tree", base, "--", transitionPath).length > 0;
    const actualBase =
      base && base !== manifest.basis && !/^0+$/.test(base) && !published
        ? await historicalReport(root, base, physicalReport, registryPath)
        : previous;
    const liveBaseSites = index(actualBase.physical.rows, memberKey);
    const oldSites = index(previous.physical.rows, memberKey);
    const sites = index(physical.rows, memberKey);
    const oldDebt = new Map(previous.debt.map((entry) => [entry.row, entry]));
    const currentDebt = new Map(current.debt.map((entry) => [entry.row, entry]));
    const oldUsed = new Set();
    const newUsed = new Set();
    for (const move of manifest.moves) {
      if (!validSite(move?.from) || !validSite(move?.to)) {
        result.errors.push("invalid write-port transition site");
        continue;
      }
      const from = memberKey(move.from);
      const to = memberKey(move.to);
      const [before] = oldSites.get(from) ?? [];
      const [after] = sites.get(to) ?? [];
      const [baseSite] = liveBaseSites.get(from) ?? [];
      const label = `${move.from.file}#${move.from.owner} → ${move.to.file}#${move.to.owner}`;
      if (
        oldUsed.has(from) ||
        newUsed.has(to) ||
        oldSites.get(from)?.length !== 1 ||
        liveBaseSites.get(from)?.length !== 1 ||
        baseSite.effectCall !== before.effectCall ||
        sites.get(to)?.length !== 1 ||
        sites.has(from) ||
        oldSites.has(to) ||
        before.unresolved ||
        after.unresolved
      ) {
        result.errors.push(
          `write-port move has no unique retired predecessor or fresh successor: ${label}`,
        );
        continue;
      }
      oldUsed.add(from);
      newUsed.add(to);
      const previousDebt = oldDebt.get(before);
      const nextDebt = currentDebt.get(after);
      const port = memberPorts.get(after);
      const oldStatus = previousDebt?.identity[6];
      const newStatus = nextDebt?.identity[6];
      const sameSql =
        before.source === "sql" &&
        after.source === "sql" &&
        before.operation === after.operation &&
        before.table === after.table &&
        before.expression === after.expression &&
        before.effectCall === after.effectCall;
      const sameDelegate =
        before.source === "transition-inventory" &&
        after.source === before.source &&
        before.kind === "delegate" &&
        after.kind === "delegate" &&
        normalize(before.expression) === normalize(after.expression);
      const agreement = move.kind === "same-effect" && (sameSql || sameDelegate);
      const transition =
        move.kind === "antigravity-acp-frame" &&
        verifyHandoff(move, previous, registry, root, port);
      if (
        (!agreement && !transition) ||
        !previousDebt ||
        !nextDebt ||
        !(oldStatus === newStatus || (port && newStatus === "permit")) ||
        (move.id && (port?.id !== move.id || !previousDebt.identity[7].includes(move.id)))
      ) {
        result.errors.push(
          `write-port move has different effects, binding or classification: ${label}`,
        );
        continue;
      }
      result.explained.add(nextDebt);
      if (transition && move.id) result.bindings.add(move.id);
      result.moved.push({ from, to, id: move.id ?? null });
    }
    for (const retirement of manifest.retirements ?? []) {
      if (
        !validSite(retirement?.from) ||
        !validSite(retirement?.replacement) ||
        typeof retirement.id !== "string" ||
        !retirement.id
      ) {
        result.errors.push("invalid write-port retirement site or replacement binding");
        continue;
      }
      const from = memberKey(retirement.from);
      const replacement = memberKey(retirement.replacement);
      const label = `${retirement.from.file}#${retirement.from.owner}`;
      if (sites.has(from)) {
        result.errors.push(`retired write-port reappeared: ${label} ${retirement.from.expression}`);
        continue;
      }
      const [before] = oldSites.get(from) ?? [];
      const [baseSite] = liveBaseSites.get(from) ?? [];
      const [after] = sites.get(replacement) ?? [];
      const port = memberPorts.get(after);
      if (
        oldUsed.has(from) ||
        oldSites.get(from)?.length !== 1 ||
        liveBaseSites.get(from)?.length !== 1 ||
        !oldDebt.has(before) ||
        before.unresolved ||
        baseSite.effectCall !== before.effectCall ||
        sites.get(replacement)?.length !== 1 ||
        oldSites.has(replacement) ||
        port?.id !== retirement.id ||
        before.source !== "sql" ||
        after.source !== "sql" ||
        before.operation !== after.operation ||
        before.table !== after.table
      ) {
        result.errors.push(
          `write-port retirement lacks a unique predecessor or verified replacement: ${label}`,
        );
        continue;
      }
      oldUsed.add(from);
      result.retired.push({ from, replacement, id: port.id });
    }
  } catch (error) {
    result.errors.push(`write-port transition basis: ${error.message}`);
  }
  return result;
}

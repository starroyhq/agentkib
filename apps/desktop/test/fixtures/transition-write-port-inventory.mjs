import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transitionWritePorts } from "./transition-write-ports.mjs";

const root = fileURLToPath(new URL("../../../..", import.meta.url));
const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
const { parseSync } = await import(pathToFileURL(requireWeb.resolve("vite")));
const backend = "packages/backend/src";

// Inventory protected product state, including writes introduced in new modules.
const collections = new Set([
  "reportDeliveries",
  "pendingReports",
  "pendingReportParts",
  "providerParkedReports",
  "pendingQuitReports",
  "deliveringReports",
  "legacyUnconfirmedReports",
  "settledRequests",
]);
const counters = new Set(["autoTurns", "recentAutoTurns", "autoTurnWarning"]);
const arrayWrites = new Set([
  "copyWithin",
  "fill",
  "pop",
  "push",
  "reverse",
  "shift",
  "sort",
  "splice",
  "unshift",
]);
const mutationFiles =
  /^(?:sessions\/(?:serial-(?:session-queue|queue-dispatch)|queue-(?:personal-send|private-evidence|dispatch-attempt|evidence-commit)|worker-queue-withdrawal|provider-policy-work|queued-acp-uploads|control-(?:claim-observation|receipts))|agents\/(?:dsh\/dsh-queue-migration|claude\/claude-(?:host-state|host-control-input|host-work-completion|serial-settlement|schedule-recovery))|orchestration\/(?:lead-report-transfer|lead-report-wait|lead-transfer-briefing|queued-lead-report|worker-dispatch-queue-settlement)|managed\/transition-commit)\.ts$/u;
const protectedFields = new Set([...collections, ...counters]);
const queueCalls = new Set([
  "assertActionEffect",
  "finishManagedCommand",
  "writeQueueStoreRecord",
  "commitQueueRow",
  "commitQueueRow",
  "commitWorkerDispatchQueueSettlement",
  "deleteQueueStoreRecord",
  "appendSessionQueueInput",
  "finishControlReceiptInTransaction",
  "settlePreparedScheduleReceipt",
  "dispatchManagedCommandInTransaction",
  "resolvePreparedManagedCommand",
  "finishManagedCommandWithAuthority",
  "recordMigratedQueueRoot",
  "updateCommandEvidencePreservingQueue",
  "appendQueueProof",
  "withdrawQueuedUploads",
]);
const queueScope = new Set(["state", "host", "queue"]);
const reportCalls = new Set([
  "saveLeadWithReportCommit",
  "deleteLeadWithReportCommit",
  "editReturnedReports",
  "updateMatchingReport",
  "countLeadAutoTurn",
  "clearLeadAutoTurns",
  "transferWorkerReportViews",
  "bindWorkerReportMessageInTransaction",
  "copyWorkerReportRequestProofInTransaction",
  "retainReturnedLeadReport",
  "prependLeadTransferBriefing",
  "settleLeadReportDelivery",
  "enqueueLeadReport",
]);
const wrappers = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "ChainExpression",
]);
const protectedSqlIdentifier =
  '(?:[A-Za-z_][\\w$]*|"(?:[^"]|"")+"|`(?:[^`]|``)+`|\\[(?:[^\\]]|\\]\\])+\\])';
const protectedSqlName =
  "(?:dsh_queue_migrations|claude_host_states|orchestration_leads|managed_commands)";
const protectedSqlNameForms =
  "(?:" +
  protectedSqlName +
  '|"' +
  protectedSqlName +
  '"|`' +
  protectedSqlName +
  "`|\\[" +
  protectedSqlName +
  "\\])";
const protectedSqlPattern = new RegExp(
  `\\b(?:INSERT(?:\\s+OR\\s+\\w+)?\\s+INTO|REPLACE\\s+INTO|UPDATE|DELETE\\s+FROM)\\s+${protectedSqlNameForms}(?:\\b|\\s|$)` +
    `|\\b(?:INSERT(?:\\s+OR\\s+\\w+)?\\s+INTO|REPLACE\\s+INTO|UPDATE|DELETE\\s+FROM)\\s+${protectedSqlIdentifier}\\s*\\.\\s*${protectedSqlNameForms}(?:\\b|\\s|$)`,
  "iu",
);

function unwrap(node) {
  while (wrappers.has(node?.type)) node = node.expression;
  return node;
}

function property(node) {
  node = unwrap(node);
  if (node?.type !== "MemberExpression") return;
  return node.computed ? node.property.value : node.property.name;
}

function callName(node) {
  const callee = unwrap(node.callee);
  return callee.type === "Identifier" ? callee.name : property(callee);
}

function importedNames(program) {
  return new Map(
    program.body.flatMap((node) =>
      node.type === "ImportDeclaration"
        ? node.specifiers
            .filter((specifier) => specifier.imported)
            .map(({ imported, local }) => [local.name, imported.name ?? imported.value])
        : [],
    ),
  );
}

function walk(node, visit, ancestors = []) {
  if (typeof node?.type !== "string") return;
  visit(node, ancestors);
  const parents = [...ancestors, node];
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) child.forEach((item) => walk(item, visit, parents));
    else if (child && typeof child === "object") walk(child, visit, parents);
  }
}

function localScope(node) {
  return ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(
    node.type,
  );
}

function* sources(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) yield* sources(path);
    else if (entry.isFile() && /(?<!\.d)\.ts$/u.test(entry.name)) yield path;
  }
}

export function backendTransitionFiles(sourceRoot = root) {
  const directory = resolve(sourceRoot, backend);
  return Array.from(sources(directory), (file) => relative(directory, file).replaceAll("\\", "/"));
}

export function readBackendTransitionFile(file) {
  return readFileSync(resolve(root, backend, file), "utf8");
}

export { callName, importedNames, parseSync, property, unwrap, walk };

/**
 * This one forwarded reset stays on the same draft supplied by LeadRegistry.update.
 * Other delegate calls still require their own physical write registration.
 */
function isLeadCounterDraftEdge(program, enclosing, node, parents, source) {
  const [callback, mutation, statement, body, resume, binding] = parents.slice(-6).reverse();
  const literal = (entry) => normalize(source.slice(entry.start, entry.end));
  if (
    !callback ||
    callback.type !== "ArrowFunctionExpression" ||
    callback.body !== node ||
    !mutation ||
    literal(mutation) !== 'mutateLeadReport(lead, "resetCount", () => clearLeadAutoTurns(lead))' ||
    mutation.arguments[2] !== callback ||
    statement?.expression !== mutation ||
    resume?.type !== "ArrowFunctionExpression" ||
    resume.body !== body ||
    resume.params.length !== 1 ||
    resume.params[0].name !== "lead" ||
    binding?.id?.name !== "resume" ||
    binding.init !== resume
  )
    return false;
  const imported = (module, name) =>
    program.body.some(
      (entry) =>
        entry.type === "ImportDeclaration" &&
        entry.source.value === module &&
        entry.specifiers.some(
          ({ imported, local }) => imported?.name === name && local.name === name,
        ),
    );
  return (
    imported("./orchestration/lead-auto-turns", "clearLeadAutoTurns") &&
    imported("./orchestration/lead-report-commit", "mutateLeadReport") &&
    enclosing.body.body.some(
      (entry) =>
        entry.type === "VariableDeclaration" &&
        entry.declarations.some(
          ({ init }) =>
            init?.type === "CallExpression" &&
            literal(init) === "this.registry.update(sessionId, resume, undefined, assertSource)",
        ),
    )
  );
}

export function findTransitionWritePorts(file, source) {
  const { program, errors } = parseSync(file, source);
  if (errors.length) throw new Error(`${file}: ${errors[0].message}`);
  const queue = mutationFiles.test(file);
  const imports = importedNames(program);
  const aliases = new Map();
  const scopes = (parents) => [...parents].reverse().filter(localScope).concat(program);
  const roots = (node, parents, seen = new Set()) => {
    node = unwrap(node);
    if (node?.type === "AssignmentExpression") return roots(node.left, parents, seen);
    if (node?.type === "MemberExpression") {
      const name = property(node);
      if (
        collections.has(name) ||
        (name === "work" && (queue || queueScope.has(unwrap(node.object)?.name)))
      )
        return true;
      return roots(node.object, parents, seen);
    }
    if (node?.type === "Identifier")
      for (const scope of scopes(parents)) {
        const init = aliases.get(scope)?.get(node.name);
        if (!init) continue;
        if (seen.has(init)) return false;
        return roots(init, parents, new Set(seen).add(init));
      }
    return false;
  };
  walk(program, (node, parents) => {
    if (node.type !== "VariableDeclarator" || node.id.type !== "Identifier" || !node.init) return;
    const [scope] = scopes(parents);
    if (!aliases.has(scope)) aliases.set(scope, new Map());
    aliases.get(scope).set(node.id.name, node.init);
  });
  const ports = [];
  walk(program, (node, parents) => {
    const target = unwrap(
      node.type === "AssignmentExpression"
        ? node.left
        : node.type === "UpdateExpression" ||
            (node.type === "UnaryExpression" && node.operator === "delete")
          ? node.argument
          : undefined,
    );
    const field = property(target);
    const called = node.type === "CallExpression" ? callName(node) : undefined;
    const call = imports.get(called) ?? called;
    const receiver = unwrap(node.callee)?.object;
    const restrictedCommandSink =
      queue ||
      file === "sessions/queue-store-commit.ts" ||
      file === "sessions/managed-receipt-retention.ts" ||
      /^(?:managed-ledger|message-lead-reports|agents\/antigravity\/(?:control-command|create-first-write|prompt-terminal))\.ts$/u.test(
        file,
      );
    const calledSql =
      call === "run" && receiver?.type === "Identifier"
        ? scopes(parents)
            .map((scope) => aliases.get(scope)?.get(receiver.name))
            .find(Boolean)
        : undefined;
    const literal = (calledSql ?? node).arguments?.[0];
    const sql =
      literal?.type === "Literal"
        ? literal.value
        : literal?.type === "TemplateLiteral"
          ? literal.quasis.map((part) => part.value.cooked).join(" ")
          : "";
    const workerDispatchSql =
      /\bUPDATE\s+worker_dispatches\b[\s\S]+\bworker_dispatch_queue_items\b/iu;
    const reportProjectionSql =
      /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|UPDATE)\s+worker_report_(?:deliveries|messages)\b/iu;
    const commandSql =
      /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+managed_commands\b/iu;
    const draftMutation =
      protectedFields.has(field) ||
      (target && roots(target, parents)) ||
      (field === "input" &&
        target &&
        (queue || node.right?.value === "") &&
        /^(?:item|work|current|waiting)$/u.test(target.object?.name)) ||
      (arrayWrites.has(call) && roots(receiver, parents));
    const sqlMutation =
      (call === "exec" ||
        (call === "run" && calledSql) ||
        (call === "prepare" && parents.at(-1)?.type !== "VariableDeclarator")) &&
      typeof sql === "string" &&
      (protectedSqlPattern.test(sql) ||
        reportProjectionSql.test(sql) ||
        workerDispatchSql.test(sql) ||
        (restrictedCommandSink && commandSql.test(sql)));
    const nativeDelegate =
      file === "agents/antigravity/antigravity-acp.ts" &&
      call === "writeFrame" &&
      receiver?.type === "ThisExpression" &&
      unwrap(node.callee).property?.type === "PrivateIdentifier";
    const nativeWrite =
      call === "write" &&
      ((file === "agents/antigravity/antigravity-acp.ts" && property(receiver) === "writer") ||
        (file === "agents/acp/frame-write.ts" &&
          receiver?.type === "Identifier" &&
          receiver.name === "writer"));
    if (
      draftMutation ||
      sqlMutation ||
      nativeWrite ||
      nativeDelegate ||
      reportCalls.has(call) ||
      (queueCalls.has(call) && (call !== "finishManagedCommand" || restrictedCommandSink))
    ) {
      const member = [...parents].reverse().find((entry) => entry.type === "MethodDefinition");
      const fn = [...parents].reverse().find((entry) => entry.type === "FunctionDeclaration");
      const owner = member?.key?.name ?? fn?.id?.name ?? "<module>";
      // Match the sink, not the callback's entire implementation.
      const callback = nativeDelegate ? undefined : node.arguments?.find(localScope);
      const expression = source.slice(node.start, callback?.start ?? node.end);
      const enclosing = member?.value ?? fn ?? program;
      const leadCounterDraft =
        file === "orchestration-service.ts" &&
        owner === "userSpoke" &&
        call === "clearLeadAutoTurns" &&
        isLeadCounterDraftEdge(program, enclosing, node, parents, source);
      ports.push({
        file,
        owner,
        expression: normalize(expression),
        line: source.slice(0, node.start).split("\n").length,
        column: node.start - source.lastIndexOf("\n", node.start - 1),
        start: node.start,
        end: node.end,
        kind: sqlMutation
          ? "sql"
          : nativeWrite
            ? "native"
            : draftMutation || leadCounterDraft
              ? "draft"
              : "delegate",
        first: enclosing.start ?? 0,
        last: enclosing.end,
      });
    }
  });
  return ports;
}

function normalize(expression) {
  return expression.replace(/\s+/gu, " ").trim();
}

export function auditTransitionWritePorts(
  read = readBackendTransitionFile,
  {
    diagnosticOnly = false,
    files = backendTransitionFiles(),
    expected = transitionWritePorts,
  } = {},
) {
  const entries = new Map();
  const key = ({ file, owner, expression }) => JSON.stringify([file, owner, normalize(expression)]);
  for (const row of expected) {
    const id = key(row);
    if (!["permit", "pure", "removed"].includes(row.disposition) || !row.evidence)
      throw new Error(`Missing write-port disposition or evidence: ${id}`);
    const occurrences = entries.get(id) ?? [];
    occurrences.push(row);
    entries.set(id, occurrences);
  }
  const missing = [];
  const ports = [];
  const missingPermits = [];
  for (const file of files) {
    const source = read(file);
    for (const { first, last, ...port } of findTransitionWritePorts(file, source)) {
      const occurrences = entries.get(key(port));
      const row = occurrences?.shift();
      if (row?.disposition === "removed" || !row) missing.push(port);
      else {
        if (row.disposition === "permit") {
          const { file: guardFile, anchor } = row.evidence;
          const guardSource = guardFile ? read(guardFile) : source.slice(first, last);
          if (!normalize(guardSource).includes(normalize(anchor)))
            missingPermits.push(`${file}:${port.line} (${anchor})`);
        }
        if (!occurrences.length) entries.delete(key(port));
        ports.push({ ...port, disposition: row.disposition, evidence: row.evidence });
      }
    }
  }
  const stale = [...entries.values()].flat().filter(({ disposition }) => disposition !== "removed");
  const drift = { missing, stale, missingPermits };
  if (!diagnosticOnly && (missing.length || stale.length || missingPermits.length))
    throw new Error(
      `Unregistered mutation write ports (${missing.length}):\n${JSON.stringify(missing, null, 2)}\nStale registrations (${stale.length}):\n${JSON.stringify(stale, null, 2)}\nMissing permit paths: ${missingPermits.join(", ")}`,
    );
  return { ports, total: ports.length, drift };
}

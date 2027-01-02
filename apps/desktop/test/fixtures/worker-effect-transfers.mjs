import {
  callName,
  importedNames,
  parseSync,
  property,
  readBackendTransitionFile,
  unwrap,
  walk,
} from "./transition-write-port-inventory.mjs";
import {
  workerEffectPrimitives,
  workerEffectTransferObligations,
} from "./worker-effect-obligations.mjs";

// One physical transaction or transport can serve several permission regimes.
// Keep the regimes explicit even where the AST has just one consumer.
const sharedCalls = [
  [
    "sessions/serial-session-queue.ts",
    "control",
    "stageEffectPermission",
    "root-commit",
    "serial report update and withdrawal",
    "report",
    2,
  ],
  [
    "orchestration/worker-effect.ts",
    "enterDelegatedWorker",
    "enterWorkerProvider",
    "provider-entry",
    "explicit delegated control",
    "L",
  ],
  [
    "agents/acp/frame-write.ts",
    "createAcpFrameWriter",
    "consumeAcpRestartFrame",
    "restart-wire",
    "ACP restart",
    "L",
  ],
  [
    "managed/effect-handoff.ts",
    "consumeAcpRestartFrame",
    "assertEffectSources",
    "restart-wire",
    "ACP restart",
    "L",
  ],
  [
    "managed/effect-port.ts",
    "enter",
    "assertEffectSources",
    "physical-write",
    "host transport",
    "L/R/person/system/read/report",
  ],
  [
    "agents/claude/claude-bridge-reports.ts",
    "writeQueue",
    "assertEffectSources",
    "first-change",
    "Claude terminal report queue",
    "L/report",
  ],
  [
    "agents/claude/claude-bridge-reports.ts",
    "push",
    "assertEffectSources",
    "first-change",
    "Claude terminal report batch",
    "L/report",
  ],
  [
    "agents/codex/codex-native-attachment.ts",
    "dispatched",
    "stageEffectPermission",
    "first-change",
    "Codex attachment ledger",
    "L/R/person/system",
  ],
  [
    "agents/codex/owner-wait.ts",
    "writeAdmission",
    "applyManagedEffect",
    "first-change",
    "Codex owner wait admission",
    "L/person",
  ],
  [
    "agents/codex/owner-wait.ts",
    "settle",
    "applyManagedEffect",
    "first-change",
    "Codex owner wait removal",
    "L/person/settlement",
  ],
  [
    "agents/dsh/dsh-idle-admission.ts",
    "authorize",
    "assertEffectSources",
    "admission",
    "DSH idle permit",
    "R/person",
  ],
  [
    "index.ts",
    "deferCodexSend",
    "enterDelegatedWorker",
    "provider-entry",
    "Codex queued admission",
    "L",
  ],
  [
    "index.ts",
    "control",
    "enterDelegatedWorker",
    "provider-entry",
    "Codex/Claude/DSH Worker",
    "L/person",
  ],
  [
    "index.ts",
    "restart",
    "enterDelegatedWorker",
    "provider-entry",
    "Worker restart providers",
    "L",
    2,
  ],
  [
    "managed/effect-permission.ts",
    "deliverEffect",
    "assertEffectSources",
    "wire",
    "shared handoff",
    "L/R/person/system/report/read",
  ],
  [
    "managed/managed-write-epoch.ts",
    "tracked",
    "assertEffectSources",
    "root-commit",
    "shared ledger",
    "L/R/G/Q/person/report/settlement",
  ],
  [
    "managed/managed-write-epoch.ts",
    "stageEffectPermission",
    "assertEffectSources",
    "first-change",
    "shared ledger",
    "L/R/G/Q/person/report/settlement",
  ],
  [
    "managed/managed-write-epoch.ts",
    "applyManagedEffect",
    "stageEffectPermission",
    "first-change",
    "shared ledger",
    "L/R/G/Q/person/report/settlement",
  ],
  [
    "managed-ledger.ts",
    "acknowledgeDispatchedManagedCommand",
    "stageEffectPermission",
    "first-change",
    "same-request Codex business ledger",
    "L/R/person/system",
  ],
  [
    "orchestration/lead-resume-guard.ts",
    "require",
    "stageEffectPermission",
    "root-commit",
    "guarded Lead recovery",
    "G",
  ],
  [
    "orchestration/lead-usage-cycles.ts",
    "write",
    "stageEffectPermission",
    "root-commit",
    "automatic quota recovery",
    "Q",
  ],
  [
    "orchestration/worker-effect.ts",
    "stageWorkerAuthorityChange",
    "stageEffectEpochChanges",
    "retire",
    "Lead/Lane authority",
    "L/R/G/Q",
  ],
  [
    "orchestration/worker-effect.ts",
    "enterWorkerProvider",
    "deliverEffect",
    "provider-entry",
    "shared Worker Provider",
    "L",
  ],
  [
    "orchestration-registry.ts",
    "update",
    "stageEffectPermission",
    "root-commit",
    "Lead registry",
    "L/G/report",
  ],
  [
    "orchestration-registry.ts",
    "reserveWorkerRestart",
    "stageEffectPermission",
    "first-change",
    "Worker restart registry",
    "L",
  ],
  [
    "orchestration-turn-sources.ts",
    "rememberWorkerTask",
    "applyManagedEffect",
    "first-change",
    "Worker task registry",
    "L",
  ],
  [
    "sessions/acp-dispatch-routing.ts",
    "dispatchAcpSend",
    "enterWorkerProvider",
    "provider-entry",
    "AGY/Devin sends",
    "L/person/report",
  ],
  [
    "sessions/control-admission.ts",
    "controlManagedSerialQueue",
    "enterWorkerProvider",
    "provider-entry",
    "managed serial queue",
    "L/person/report",
  ],
  [
    "sessions/dsh-queue-pause-epoch.ts",
    "observeDshQueuePauseWrite",
    "stageEffectEpochChanges",
    "retire",
    "DSH queue pause",
    "R/person",
  ],
  [
    "sessions/provider-policy.ts",
    "change",
    "stageEffectEpochChanges",
    "retire",
    "Provider policy",
    "L/R/G/Q/person",
  ],
  [
    "sessions/queue-evidence-commit.ts",
    "dispatchManagedCommandInTransaction",
    "stageEffectPermission",
    "root-commit",
    "shared command ledger",
    "L/R/person/report/system",
  ],
  [
    "sessions/queue-personal-send.ts",
    "authorizeQueueInsertion",
    "stageEffectPermission",
    "first-change",
    "personal and Worker queue",
    "L/person",
  ],
  [
    "sessions/queue-personal-send.ts",
    "enqueueLeadReport",
    "stageEffectPermission",
    "first-change",
    "Lead report queue",
    "report",
    2,
  ],
  [
    "web-read.ts",
    "managedControl",
    "enterWorkerProvider",
    "provider-entry",
    "managed native controls",
    "L/person",
  ],
  [
    "worker-review/ledger.ts",
    "create",
    "stageEffectPermission",
    "first-change",
    "Worker review ledger",
    "L",
  ],
];

const sharedKey = ({ file, owner, method }) => JSON.stringify([file, owner, method]);

export function auditSharedWorkerEffects(ports, expected = sharedCalls) {
  const declared = new Map(
    expected.map(([file, owner, method, stage, target, sources, count = 1]) => [
      sharedKey({ file, owner, method }),
      { file, owner, method, stage, target, sources: sources.split("/"), count },
    ]),
  );
  const actual = [];
  const unclassified = [];
  for (const port of ports) {
    if (!workerEffectPrimitives.has(port.method)) continue;
    const classification = declared.get(sharedKey(port));
    if (!classification || classification.count === 0) {
      unclassified.push(port);
      continue;
    }
    const { stage, target, sources } = classification;
    actual.push({ ...port, stage, target, sources });
    classification.count--;
  }
  return {
    actual,
    unclassified,
    stale: [...declared.values()].filter(({ count }) => count > 0),
  };
}

const normalize = (source) => source.replace(/\s+/gu, " ").trim();
const nodeName = (node) => node?.name ?? node?.value;
const scopeName = (node) => {
  if (node.type === "MethodDefinition") return nodeName(node.key);
  if (node.type === "FunctionDeclaration" || node.type === "FunctionExpression")
    return nodeName(node.id);
  if (node.type === "VariableDeclarator" && /Function/u.test(node.init?.type ?? ""))
    return nodeName(node.id);
  if (
    (node.type === "Property" || node.type === "PropertyDefinition") &&
    /Function/u.test(node.value?.type ?? "")
  )
    return nodeName(node.key);
};
const lexicalScope = (node) =>
  node.type === "Program" || node.type === "BlockStatement" || /Function/u.test(node.type);
const portKey = ({ file, owner, kind, method }) => JSON.stringify([file, owner, kind, method]);

function project(node, path) {
  for (const slot of path) {
    node = unwrap(node);
    if (typeof slot === "number") node = node?.arguments?.[slot] ?? node?.elements?.[slot];
    else if (slot === "initializer") node = node?.init;
    else if (slot === "receiver") node = node?.callee?.object;
    else if (node?.type === "ObjectExpression") {
      node = node.properties.find(({ key }) => nodeName(key) === slot)?.value;
    } else node = node?.[slot];
  }
  return unwrap(node);
}

function scanTransfers(file, source, selectors) {
  const { program, errors } = parseSync(file, source);
  if (errors.length) throw new Error(`${file}: ${errors[0].message}`);
  const imports = importedNames(program);
  const bindings = new Map();
  const rows = [];
  const closed = new Set(
    [...selectors.values()]
      .filter(({ closed }) => closed)
      .map(({ kind, method }) => `${kind}:${method}`),
  );
  const scopes = (ancestors) => ancestors.filter(lexicalScope).reverse();
  const code = (node) =>
    typeof node === "string" ? node : node ? normalize(source.slice(node.start, node.end)) : null;
  walk(program, (node, ancestors) => {
    if (node.type !== "VariableDeclarator" || node.id.type !== "Identifier" || !node.init) return;
    const [scope] = scopes(ancestors);
    if (!bindings.has(scope)) bindings.set(scope, new Map());
    bindings.get(scope).set(node.id.name, node);
  });

  const bind = (node, ancestors) =>
    node?.type === "Identifier" &&
    scopes(ancestors)
      .map((scope) => bindings.get(scope)?.get(node.name))
      .find((binding) => binding && binding.start < node.start);
  const call = (node, ancestors, seen = new Set()) => {
    node = unwrap(node);
    if (!node || seen.has(node)) return;
    seen.add(node);
    if (node.type === "Identifier") {
      const alias = bind(node, ancestors);
      return alias ? call(alias.init, ancestors, seen) : (imports.get(node.name) ?? node.name);
    }
    if (node.type === "MemberExpression") {
      if (property(node) === "bind") return call(node.object, ancestors, seen);
      return property(node)?.replace(/^#/u, "");
    }
    if (node.type === "CallExpression" && property(node.callee) === "bind")
      return call(node.callee.object, ancestors, seen);
  };

  walk(program, (node, ancestors) => {
    const owner = [...ancestors].reverse().map(scopeName).find(Boolean) ?? "<module>";
    let kind;
    let method;
    if (node.type === "CallExpression") {
      kind = "call";
      method = call(node.callee, ancestors) ?? callName(node);
    } else if (node.type === "VariableDeclarator") {
      kind = "binding";
      method = node.id.name;
    } else if (node.type === "ReturnStatement") {
      kind = "return";
      method = "return";
    } else if (node.type === "BinaryExpression") {
      kind = "condition";
      method = code(node.left);
    } else if (node.type === "AssignmentPattern" && ancestors.at(-1)?.params?.includes(node)) {
      kind = "parameter";
      method = nodeName(node.left);
    } else return;
    const row = { file, owner, kind, method };
    const sought = selectors.get(portKey(row));
    if (!sought && !closed.has(`${kind}:${method}`)) return;
    const receivers = sought?.slots
      .filter(({ path }) => path.length === 1 && path[0] === "receiver")
      .map(({ expression }) => expression);
    if (receivers?.length && !receivers.includes(code(project(node, ["receiver"])))) return;

    const branch = [...ancestors].reverse().find(({ type }) => type === "SwitchCase");
    const line = source.slice(0, node.start).split("\n").length;
    rows.push({
      ...row,
      start: node.start,
      line,
      branch: branch?.test?.value ?? null,
      slots: (sought?.slots ?? []).map(({ path }) => {
        const value = project(node, path);
        return { expression: code(value), initializer: code(bind(value, ancestors)?.init) };
      }),
    });
  });
  return rows;
}

export function auditWorkerEffectTransfers({
  routes,
  read = readBackendTransitionFile,
  obligations = workerEffectTransferObligations,
}) {
  const missingRoutes = [];
  const extraRoutes = Object.keys(routes).filter((id) => !Object.hasOwn(obligations, id));
  const routeDrift = [];
  for (const [id, [requiredDimensions, requiredSteps]] of Object.entries(obligations)) {
    const route = routes[id];
    if (!route) {
      missingRoutes.push(id);
      continue;
    }
    const { origin, admission, action, target, stage } = route.evidence;
    const dimensions = [origin, admission, action, target, stage].join(" / ");
    const steps = route.steps
      .map(({ method, slots }) => `${method}(${slots.map(({ path }) => path.join(",")).join(" ")})`)
      .join(" ");
    if (dimensions !== requiredDimensions || steps !== requiredSteps)
      routeDrift.push({ id, dimensions, steps, requiredDimensions, requiredSteps });
  }
  const selectorsByFile = new Map();
  for (const [id, { steps }] of Object.entries(routes)) {
    for (const step of steps) {
      if (!selectorsByFile.has(step.file)) selectorsByFile.set(step.file, new Map());
      const selectors = selectorsByFile.get(step.file);
      const key = portKey(step);
      if (!selectors.has(key)) selectors.set(key, { ...step, slots: [] });
      const selector = selectors.get(key);
      selector.slots.push(...step.slots);
      if (step.closed) selector.closed = true;
    }
  }
  const actual = new Map();
  for (const [file, selectors] of selectorsByFile) {
    // Closed method names are inspected throughout their file.
    for (const row of scanTransfers(file, read(file), selectors)) {
      const key = portKey(row);
      if (!actual.has(key)) actual.set(key, []);
      actual.get(key).push(row);
    }
  }

  const missing = [];
  const mismatched = [];
  const extra = [];
  const matches = [];
  const consumed = new Set();
  const inSameScope = (step, other) => step.file === other?.file && step.owner === other?.owner;
  const slotOffset = new Map();
  for (const [id, route] of Object.entries(routes)) {
    let previous;
    for (const step of route.steps) {
      const key = portKey(step);
      const offset = slotOffset.get(key) ?? 0;
      slotOffset.set(key, offset + step.slots.length);
      const candidates = (actual.get(key) ?? []).filter(
        (row) => step.branch === undefined || row.branch === step.branch,
      );
      const matching = candidates.filter((row) =>
        step.slots.every(({ expression, initializer }, index) => {
          const value = row.slots[offset + index];
          return (
            value.expression === expression &&
            (initializer === undefined || value.initializer === initializer)
          );
        }),
      );
      if (matching.length === 1) {
        const [found] = matching;
        consumed.add(found);
        if (step.afterPrevious && (!inSameScope(step, previous) || previous.start >= found.start))
          mismatched.push({ id, step, reason: "capture order", actual: found });
        else
          matches.push({
            id,
            ...route.evidence,
            file: found.file,
            owner: found.owner,
            line: found.line,
          });
        previous = found;
      } else if (matching.length > 1) {
        matching.forEach((row) => consumed.add(row));
        extra.push({ id, step, reason: "duplicate", actual: matching });
      } else if (!candidates.length) missing.push({ id, step });
      else mismatched.push({ id, step, reason: "evidence slot", actual: candidates });
    }
  }
  for (const row of [...actual.values()].flat())
    if (!consumed.has(row)) extra.push({ reason: "unclassified call", actual: row });
  return { matches, missing, mismatched, extra, missingRoutes, extraRoutes, routeDrift };
}

const orch = "orchestration-service.ts";
const endpoint = "orchestration-endpoint.ts";
const registry = "orchestration-registry.ts";
const worker = "orchestration/worker-effect.ts";
const claude = "agents/claude/session-provider.ts";
const claudeManaged = "agents/claude/claude-managed-read.ts";
const claudeRunner = "agents/claude/claude-managed-runner.ts";
const claudeSignal = "agents/claude/claude-managed-stop.ts";
const codex = "agents/codex/session-provider.ts";
const codexHostQueue = "agents/codex/codex-host-queue.ts";
const codexNativeQueue = "agents/codex/codex-host-queue-native.ts";
const codexStopAuthority = "agents/codex/worker-stop-authority.ts";
const attachment = "agents/codex/codex-native-attachment.ts";
const wait = "agents/codex/owner-wait.ts";
const waitAffiliation = "agents/codex/owner-wait-affiliation.ts";
const effectPort = "managed/effect-port.ts";
const processPort = "native-process.ts";
const native = "agents/codex/codex-app-server.ts";
const socket = "agents/codex/codex-follower-connection.ts";
const modelWrite = "agents/codex/codex-account-model-access.ts";
const ledger = "managed-ledger.ts";
const epoch = "managed/managed-write-epoch.ts";
const selected = "sessions/follower-approval-selection.ts";
const followerChecks = "agents/codex/follower-approval-selection.ts";

const slot = (path, expression, initializer) => ({ path: [path].flat(), expression, initializer });
const at = (file, owner, kind, method, ...slots) => ({ file, owner, kind, method, slots });
const call = (file, owner, method, ...slots) => at(file, owner, "call", method, ...slots);
const binding = (file, owner, name, ...slots) => at(file, owner, "binding", name, ...slots);
const closed = (step) => ({ ...step, closed: true });
const after = (step) => ({ ...step, afterPrevious: true });
const inCase = (branch, step) => ({ ...step, branch });
const evidence = (origin, admission, action, target, stage, identity, steps) => ({
  evidence: { origin, admission, action, target, stage, identity },
  steps,
});

// Terminal and MCP L are separate origins even though all Worker actions share
// the service dispatcher. A restart must carry the actual per-request signal.
const ingress = [
  call(endpoint, "openLeadEndpoint", "createLeadCallerWait", slot(0, "() => signal.aborted")),
  call(endpoint, "openLeadEndpoint", "call", slot("receiver", "options"), slot(2, "callerWait")),
  call(orch, "call", "call", slot("receiver", "this"), slot([3, "callerWait"], "callerWait")),
  call(orch, "call", "call", slot(["callee", "property"], "#call"), slot(3, "options")),
  closed(
    inCase(
      "worker_restart",
      call(
        orch,
        "call",
        "restart",
        slot(0, "lead"),
        slot(1, "input"),
        slot(2, "options.callerWait"),
      ),
    ),
  ),
  closed(
    call(
      orch,
      "restart",
      "prepareWorkerStop",
      slot(1, "lead"),
      slot(2, "lane"),
      slot(4, "callerWait"),
    ),
  ),
  after(call(orch, "restart", "readState", slot(0, "lane.sessionId"))),
];
const rootCommit = [
  call(epoch, "tracked", "assertEffectSources", slot(0, "effects.map((effect) => effect.source)")),
];
const appServer = [
  call(modelWrite, "requestCodexModelWrite", "request", slot(4, "source"), slot(5, "onResult")),
  call(
    native,
    "request",
    "write",
    slot(0, "frame"),
    slot(1, "codexWorkerStopWriteSource(method, params, beforeWrite)"),
  ),
  call(
    native,
    "write",
    "seal",
    slot("receiver", "this.#frames"),
    slot(0, "frame"),
    slot(1, "beforeWrite ? [beforeWrite, this.#assertWritable] : [this.#assertWritable]"),
  ),
  after(call(native, "write", "enter", slot("receiver", "this.#frames"), slot(0, "ticket"))),
  call(effectPort, "enter", "assertEffectSources", slot(0, "step.checks")),
];
const attachmentMark = [
  call(codex, "connectCodexForControl", "dispatched", slot(1, "effectSource")),
  call(attachment, "dispatched", "stageEffectPermission", slot(1, "source")),
  call(
    attachment,
    "dispatched",
    "updateCommandEvidencePreservingQueue",
    slot(2, "{ ...evidence, attachmentOnly: true }"),
    slot(3, '"prepared"'),
  ),
  call(
    attachment,
    "dispatched",
    "dispatchManagedCommand",
    slot(1, "this.requestId"),
    slot(2, "source"),
  ),
  ...rootCommit,
];
const attachmentWire = [
  call(codex, "attachManagedRunner", "requestCodexModelWrite", slot(7, "effectSource")),
  ...appServer,
];
const businessMark = [
  call(codex, "beforeDispatch", "businessDispatch", slot(1, "writeSource")),
  call(attachment, "businessDispatch", "acknowledgeDispatchedManagedCommand", slot(3, "source")),
  call(ledger, "acknowledgeDispatchedManagedCommand", "stageEffectPermission", slot(1, "source")),
  ...rootCommit,
];
const businessWire = [
  call(codex, "codexControl", "requestCodexModelWrite", slot(7, "writeSource")),
  ...appServer,
];
const followWire = [
  call(codex, "codexFollowerControl", "mutate", slot(4, "source")),
  call("agents/codex/codex-follower-bridge.ts", "mutate", "mutate", slot(4, "beforeWrite")),
  call(
    "agents/codex/codex-follower-bridge.ts",
    "mutate",
    "request",
    slot("receiver", "this.connection"),
    slot(2, "state.ownerClientId"),
    slot([5, "callee"], "combineEffectSources"),
    slot([5, 0], "beforeWrite"),
  ),
  call(
    socket,
    "request",
    "write",
    slot(2, "codexWorkerStopWriteSource(method, params, beforeWrite)"),
  ),
  call(
    socket,
    "write",
    "seal",
    slot("receiver", "this.#frames"),
    slot([0, "bytes"], "frame"),
    slot(1, "beforeWrite ? [beforeWrite, this.#assertWritable] : [this.#assertWritable]"),
  ),
  after(call(socket, "write", "enter", slot("receiver", "this.#frames"), slot(0, "ticket"))),
  call(effectPort, "enter", "assertEffectSources", slot(0, "step.checks")),
];
const originalWait = [
  closed(
    call(
      wait,
      "tick",
      "captureQueuedWorkerEffect",
      slot(0, "this.deps.dataDir"),
      slot(1, "worker.leadId"),
      slot(2, "worker.laneId"),
    ),
  ),
  after(
    call(
      wait,
      "tick",
      "deliver",
      slot("receiver", "this.deps"),
      slot(0, "entry"),
      slot([1, "source"], "source"),
      slot([1, "markBusinessDispatch"], "markBusinessDispatch"),
    ),
  ),
  call(codex, "deliver", "deliverOwnerWait", slot(0, "entry"), slot(1, "beforeDispatch")),
  call(codex, "deliverOwnerWait", "prepareOwnerWaitTarget", slot(0, "dispatch.source")),
  call(
    codex,
    "deliverOwnerWait",
    "codexControl",
    slot([2, "ownerWaitDispatch"], "{ ...dispatch, source }"),
    slot([2, "callerWait"], null),
  ),
  binding(
    codex,
    "codexControl",
    "effectSource",
    slot(["initializer", 1], "ownerWaitDispatch?.source"),
  ),
  call(codex, "codexControl", "connectCodexForControl", slot(9, "effectSource")),
];

const acp = "agents/antigravity/antigravity-acp.ts";
const sharedProcess = "agents/antigravity/shared-process.ts";
const agyProvider = "agents/antigravity/session-provider.ts";
const agyRestart = "agents/antigravity/worker-restart.ts";
const agyRunner = "agents/antigravity/antigravity-managed-runner.ts";
const devinProvider = "agents/devin/session-provider.ts";
const devinRunner = "agents/devin/devin-managed-runner.ts";
const frameWriter = "agents/acp/frame-write.ts";
const handoff = "managed/effect-handoff.ts";
const agyActions = "agents/antigravity/acp-restart-actions.ts";

const acpRestartIngress = [
  closed(
    call(
      orch,
      "restart",
      "issueDelegatedAcpRestart",
      slot(0, "request"),
      slot(1, "acpHost"),
      slot(2, "source"),
    ),
  ),
  after(call(orch, "restart", "restart", slot("receiver", "this.lanes"), slot(3, "acpRestart"))),
  call(
    "index.ts",
    "restart",
    "restartWorker",
    slot("receiver", "owner.sessionProviders"),
    slot(4, "grant"),
  ),
  call("session-provider.ts", "restartWorker", "restartWorker", slot(3, "acpRestart")),
];
const agySharedRestart = [
  call(
    agyProvider,
    "restartWorker",
    "matchesDelegatedAcpRestart",
    slot(0, "grant"),
    slot(1, "request"),
    slot(2, '"antigravity"'),
  ),
  after(
    call(
      agyProvider,
      "restartWorker",
      "restartSharedAntigravityWorker",
      slot(1, "request"),
      slot(2, "record"),
      slot(4, "grant"),
    ),
  ),
  call(agyRestart, "restartSharedAntigravityWorker", "restartShared", slot(1, "grant")),
  call(
    agyRunner,
    "restartShared",
    "restart",
    slot("receiver", "this.#shared"),
    slot(0, "verify"),
    slot(1, "grant"),
  ),
  closed(
    call(
      sharedProcess,
      "restart",
      "bindSharedRestart",
      slot("receiver", "connection.client"),
      slot(0, "grant"),
      slot(1, "id"),
      slot(2, "reference.workspace"),
      slot(3, "reference.mcpServers"),
      slot(4, "originalTarget"),
      slot(5, "settings"),
    ),
  ),
  call(
    acp,
    "bindSharedRestart",
    "bindSharedRestartActions",
    slot([0, "grant"], "grant"),
    slot([0, "port"], "this.#restartPort"),
    slot([0, "sessionId"], "value"),
    slot([0, "settings"], "settings"),
  ),
  call(
    agyActions,
    "bindSharedRestartActions",
    "bindAcpRestart",
    slot(0, "target.grant"),
    slot(1, "target.port"),
    slot(2, '"antigravity"'),
    slot(3, "target.sessionId"),
    slot(5, "target.settings"),
  ),
];
const acpLicensedFrame = [
  call(
    acp,
    "write",
    "sealAcpRestartFrame",
    slot(0, "restart.binding"),
    slot(1, "this.#restartPort"),
    slot(2, "restart.step"),
    slot(3, "String(params.sessionId)"),
    slot(4, "String(message.method)"),
    slot(5, "subject"),
  ),
  after(call(acp, "write", "writeFrame", slot(0, "frame"), slot(5, "authorize"))),
  closed(
    call(
      frameWriter,
      "writeAcpFrame",
      "consumeAcpRestartFrame",
      slot(0, "frame.transport"),
      slot(1, "frame.ticket"),
      slot(2, "authorize"),
    ),
  ),
  call(
    handoff,
    "consumeAcpRestartFrame",
    "assertEffectSources",
    slot(0, "[target.action.source, target.originalTarget, authorize]"),
  ),
];
const acpRestartRequest = call(acp, "request", "write", slot(0, "route"));

export const workerEffectTransferRoutes = {
  LDelegatedEntry: evidence(
    "Worker root",
    "L",
    "delegated control",
    "delegated Provider",
    "provider-entry",
    "Original explicit caller; no fallback when source is absent",
    [
      call(
        "index.ts",
        "deferCodexSend",
        "enterDelegatedWorker",
        slot(0, "args[3]?.beforeWorkerDispatch"),
        slot(
          1,
          "() => (owner.codexSessionProvider() as CodexSessionProvider).deferCodexSend(...args)",
        ),
      ),
      call(
        "index.ts",
        "enter",
        "enterDelegatedWorker",
        slot(0, "beforeDispatch"),
        slot(1, "invoke"),
      ),
      call(
        worker,
        "enterDelegatedWorker",
        "enterWorkerProvider",
        slot([0, "left"], "source"),
        slot([0, "operator"], "??"),
        slot(1, "dispatch"),
      ),
    ],
  ),
  OrdinaryAcpFrame: evidence(
    "Worker or report or drain",
    "L/R/report",
    "ACP control",
    "shared ACP adapter",
    "final-frame",
    "Scope bound before preparation is checked again with the same payload at physical write",
    [
      call(acp, "write", "acpWriteSource", slot(0, "value"), slot(1, "source")),
      after(
        call(
          acp,
          "write",
          "writeFrame",
          slot(0, "frame"),
          slot(5, "authorize"),
          slot(7, "authority"),
          slot(8, "entered"),
        ),
      ),
      call(
        "agents/acp/write-authority.ts",
        "acpWriteSource",
        "includesEffectSource",
        slot(0, "source"),
        slot(1, "action.source"),
      ),
      after(
        call(
          "agents/acp/write-authority.ts",
          "acpWriteSource",
          "combineEffectSources",
          slot([0, "test"], "bound"),
          slot([0, "alternate"], "action.source"),
          slot(1, "original"),
          slot(2, "source"),
        ),
      ),
      call(
        frameWriter,
        "writeAcpFrame",
        "seal",
        slot([0, "bytes"], "frame"),
        slot(1, "source ? [source, authorize] : [authorize]"),
      ),
      after(call(frameWriter, "writeAcpFrame", "enter", slot(0, "ticket"))),
      call(effectPort, "enter", "assertEffectSources", slot(0, "step.checks")),
    ],
  ),
  AcpPromptScope: evidence(
    "Worker or report or drain",
    "L/R/report",
    "send",
    "AGY or Devin",
    "bound-source",
    "Direct and scheduled sends keep the authority first selected at their own roots",
    [
      call(
        "sessions/acp-dispatch-routing.ts",
        "dispatchAcpSend",
        "requireAcpSource",
        slot(0, "authority?.source"),
      ),
      call(
        "sessions/acp-dispatch-routing.ts",
        "dispatch",
        "runWithAcpWriteAuthority",
        slot(0, '"send"'),
        slot(1, "source"),
      ),
      call(
        "sessions/serial-provider-dispatch.ts",
        "dispatchSerialProvider",
        "runWithAcpWriteAuthority",
        slot(0, '"send"'),
        slot(1, "drain"),
      ),
    ],
  ),
  AcpDecisionScope: evidence(
    "Worker approval or stop",
    "L",
    "ACP decision",
    "AGY or Devin",
    "bound-source",
    "The decision guard requires the original source before assigning the scoped authority",
    [
      call(
        "sessions/acp-dispatch-routing.ts",
        "dispatchAcpDecision",
        "acpDispatchGuard",
        slot(0, "prepare"),
        slot([1, "callee"], "requireAcpSource"),
        slot([1, 0], "source"),
      ),
      call(
        "sessions/acp-dispatch-routing.ts",
        "runAcpDecision",
        "runWithAcpWriteAuthority",
        slot(0, "operation"),
        slot(1, "guard.effectSource"),
        slot(2, "run"),
      ),
    ],
  ),
  RAgyReportWire: evidence(
    "accepted report queue",
    "R",
    "send report",
    "AGY",
    "final-frame",
    "The original report's custody and pause generation reach the sealed ACP handoff",
    [
      call(
        "sessions/serial-session-queue.ts",
        "schedule",
        "captureDshQueuedEffect",
        slot(1, "scope"),
        slot(2, "permit"),
        slot(3, "() => dispatchedAt"),
        slot([5, "authority"], "this.queuedReports?.()"),
        slot([5, "refused"], "observeCustodyRefusal"),
      ),
      call(
        "sessions/dsh-queued-effect.ts",
        "captureDshQueuedEffect",
        "captureSerialQueueReportEffect",
        slot(0, "dataDir"),
        slot(1, "scope"),
        slot(2, "item"),
        slot(3, "reports"),
        slot(4, "dispatchAt"),
      ),
      call(
        "sessions/serial-queue-reservation.ts",
        "readOrigin",
        "queuedLeadReportOrigin",
        slot(0, "database"),
        slot(1, "scope.sessionId"),
        slot(2, "item.id"),
        slot(3, "item.originRequestId"),
      ),
      call(
        "sessions/serial-queue-reservation.ts",
        "captureSerialQueueReportEffect",
        "captureQueuedWorkerEffect",
        slot(0, "dataDir"),
        slot(1, "scope.sessionId"),
        slot(2, '""'),
      ),
      call(
        "sessions/serial-queue-reservation.ts",
        "captureSerialQueueReportEffect",
        "captureQueuedWorkerEffect",
        slot(0, "dataDir"),
        slot(1, "scope.sessionId"),
        slot(2, "lane"),
      ),
      call(
        "sessions/serial-queue-reservation.ts",
        "captureSerialQueueReportEffect",
        "withEffectPreparation",
        slot([1, "callee"], "mapEffectRejection"),
        slot([1, 0], "continuity"),
      ),
      call(
        "sessions/serial-queue-reservation.ts",
        "captureSerialQueueReportEffect",
        "serialQueueReportCustody",
        slot(0, "database"),
        slot(1, "scope"),
        slot(2, "item"),
        slot(3, "authority"),
        slot(4, "false"),
        slot(5, "origin"),
      ),
      call(
        "sessions/serial-queue-reservation.ts",
        "captureSerialQueueReportEffect",
        "refused",
        slot("receiver", "reports"),
        slot(0, "error"),
      ),
      call(
        "sessions/serial-queue-reservation.ts",
        "serialQueueReportCustody",
        "isDeepStrictEqual",
        slot(0, "origin"),
        slot(1, "expectedOrigin"),
      ),
      call(
        "sessions/dsh-queued-effect.ts",
        "captureDshQueuedEffect",
        "combineEffectSources",
        slot(0, "check"),
        slot(1, "report"),
      ),
      call(
        "sessions/serial-session-queue.ts",
        "schedule",
        "observeControlClaim",
        slot([4, "alternate", "assertPermit", "callee"], "beforeScheduledControlWrite"),
        slot([4, "alternate", "assertPermit", 0], "assertBoundPermit"),
      ),
      call(
        "sessions/serial-session-queue.ts",
        "assertBoundPermit",
        "scope",
        slot(0, "scope.sessionId"),
      ),
    ],
  ),
  RDshOrdinaryReport: evidence(
    "accepted ordinary report",
    "R",
    "idle report delivery",
    "DSH",
    "original report source",
    "The reserved report and the original Lead and lane generations reach both DSH handoff checks",
    [
      call(
        "agents/claude/claude-host-state.ts",
        "reserveSerial",
        "captureDshQueuedReportEffect",
        slot(0, "this.dataDir"),
        slot(1, "database"),
        slot(2, "scope"),
        slot(3, "item"),
        slot(4, "this.scheduling.queuedReports?.()"),
      ),
      call(
        "sessions/serial-queue-reservation.ts",
        "captureDshQueuedReportEffect",
        "queuedLeadReportOrigin",
        slot(0, "database"),
        slot(1, "scope.sessionId"),
        slot(2, "item.id"),
        slot(3, "item.originRequestId"),
      ),
      call(
        "sessions/serial-queue-reservation.ts",
        "assertCustody",
        "dshQueuedReportVerdict",
        slot(0, "current"),
        slot(1, "scope"),
        slot(2, "selected"),
        slot(3, "reports"),
        slot(4, "origin ?? undefined"),
      ),
      call(
        "sessions/serial-queue-reservation.ts",
        "captureDshQueuedReportEffect",
        "captureQueuedWorkerEffect",
        slot(0, "dataDir"),
        slot(1, "scope.sessionId"),
        slot(2, '""'),
      ),
      call(
        "sessions/serial-queue-reservation.ts",
        "captureDshQueuedReportEffect",
        "captureQueuedWorkerEffect",
        slot(0, "dataDir"),
        slot(1, "scope.sessionId"),
        slot(2, "lane"),
      ),
      call(
        "sessions/serial-queue-reservation.ts",
        "captureDshQueuedReportEffect",
        "combineEffectSources",
        slot(0, 'captureQueuedWorkerEffect(dataDir, scope.sessionId, "")'),
        slot([1, "argument", "callee"], "Array.from"),
        slot([1, "argument", 0, "callee"], "Set"),
        slot([1, "argument", 0, 0], "origin.routing.sourceLaneIds"),
        slot(
          [1, "argument", 1, "body"],
          "captureQueuedWorkerEffect(dataDir, scope.sessionId, lane)",
        ),
      ),
      call(
        "sessions/serial-queue-reservation.ts",
        "captureDshQueuedReportEffect",
        "withEffectPreparation",
        slot([1, "test"], "continuity"),
        slot([1, "consequent", "callee"], "mapEffectRejection"),
        slot([1, "consequent", 0], "continuity"),
        slot([1, "alternate"], "undefined"),
      ),
      call(
        "sessions/dsh-queued-effect.ts",
        "captureDshQueuedEffect",
        "mapEffectRejection",
        slot(0, "reportEffect"),
      ),
      call(
        "sessions/dsh-queued-effect.ts",
        "captureDshQueuedEffect",
        "combineEffectSources",
        slot(0, "check"),
        slot(1, "report"),
        slot(2, "dshReport"),
      ),
    ],
  ),
  RCodexNativeQueue: evidence(
    "accepted Worker queue item",
    "R",
    "native queue add and start",
    "Codex",
    "original attempt continuity",
    "The reservation owns one captured Worker attempt through both native queue commands",
    [
      call(
        "agents/claude/claude-host-state.ts",
        "reserveSerial",
        "captureCodexQueueWorkerEffect",
        slot(0, "this.dataDir"),
        slot(1, "database"),
        slot(2, "scope"),
        slot(3, "workerTaskRequestId"),
      ),
      call(
        "sessions/codex-queue-worker-effect.ts",
        "captureCodexQueueWorkerEffect",
        "readQueuedWorkerTaskOwner",
        slot(0, "database"),
        slot(1, "scope.sessionId"),
        slot(2, "workerTaskRequestId"),
      ),
      call(
        "sessions/codex-queue-worker-effect.ts",
        "captureCodexQueueWorkerEffect",
        "captureQueuedWorkerEffect",
        slot(0, "dataDir"),
        slot(1, "owner.leadId"),
        slot(2, "owner.laneId"),
      ),
      call(
        "sessions/serial-session-queue.ts",
        "schedule",
        "withEffectPreparation",
        slot([1, "callee"], "combineEffectSources"),
        slot([1, 0], "assertPermit"),
        slot([1, 1], "permit.workerEffect"),
      ),
      call(
        "sessions/serial-session-queue.ts",
        "schedule",
        "send",
        slot(4, "nativeEffect?.check ?? assertCurrent"),
      ),
      call(codex, "dispatchHostQueue", "combineEffectSources", slot(1, "beforeStart")),
      call(
        codexHostQueue,
        "dispatch",
        "mapEffectRejection",
        slot([0, "callee"], "combineEffectSources"),
        slot([0, 0], "assertHandoff"),
        slot([0, 1], "checkNativeSettings"),
      ),
      call(
        codexHostQueue,
        "dispatch",
        "dispatchCodexHostQueue",
        slot(0, "guardedSession"),
        slot(1, "nativeId"),
        slot(2, "requestId"),
      ),
      binding(
        codexHostQueue,
        "dispatch",
        "guardedSession",
        slot(
          ["initializer", "request", "body"],
          '{ if (args[0] === "thread/queue/start") await flush(); ' +
            'if (args[0] === "thread/queue/add" || args[0] === "thread/queue/start") ' +
            "return requestTurn(...args); return session.request(...args); }",
        ),
      ),
      call(
        codexHostQueue,
        "requestTurn",
        "requestCodexModelWrite",
        slot(0, "session"),
        slot(1, "method"),
        slot(2, "params"),
        slot(7, "handoff"),
      ),
      closed(
        call(
          codexNativeQueue,
          "dispatchCodexHostQueue",
          "request",
          slot("receiver", "session"),
          slot(0, '"thread/queue/add"'),
          slot([1, "threadId"], "threadId"),
          slot([1, "clientUserMessageId"], "requestId"),
        ),
      ),
      closed(
        call(
          codexNativeQueue,
          "dispatchCodexHostQueue",
          "request",
          slot("receiver", "session"),
          slot(0, '"thread/queue/start"'),
          slot([1, "threadId"], "threadId"),
          slot([1, "queuedSubmissionId"], "queuedSubmissionId"),
        ),
      ),
      closed(
        call(
          codexNativeQueue,
          "proofOfTurn",
          "request",
          slot("receiver", "session"),
          slot(0, '"thread/read"'),
          slot([1, "threadId"], "threadId"),
        ),
      ),
      closed(
        call(
          codexNativeQueue,
          "withdraw",
          "request",
          slot("receiver", "session"),
          slot(0, '"thread/queue/delete"'),
          slot([1, "threadId"], "threadId"),
          slot([1, "queuedSubmissionId"], "queuedSubmissionId"),
        ),
      ),
    ],
  ),
  LStopCodexSource: evidence(
    "delegated Worker stop",
    "L",
    "interrupt",
    "Codex App Server and follower",
    "native handoff",
    "Both physical interruption ports consume the same origin captured by the delegated ingress",
    [
      call(
        codex,
        "control",
        "runWithCodexWorkerStop",
        slot(0, "request.turnId"),
        slot(1, "beforeControlDispatch"),
        slot(2, "apply"),
      ),
      call(
        codex,
        "codexControl",
        "codexWorkerStopControlSource",
        slot(0, "beforeWorkerDispatch ?? beforeDecisionDispatch ?? callerWait?.assertSource"),
      ),
      call(
        native,
        "request",
        "codexWorkerStopWriteSource",
        slot(0, "method"),
        slot(1, "params"),
        slot(2, "beforeWrite"),
      ),
      call(
        socket,
        "request",
        "codexWorkerStopWriteSource",
        slot(0, "method"),
        slot(1, "params"),
        slot(2, "beforeWrite"),
      ),
      call(
        codexStopAuthority,
        "codexWorkerStopWriteSource",
        "includesEffectSource",
        slot(0, "source"),
        slot(1, "action.source"),
      ),
      binding(
        codexStopAuthority,
        "codexWorkerStopWriteSource",
        "key",
        slot(["initializer", "test"], 'method === "turn/interrupt"'),
        slot(["initializer", "consequent"], '"turnId"'),
        slot(["initializer", "alternate", "test"], 'method === "thread-follower-interrupt-turn"'),
        slot(["initializer", "alternate", "consequent"], '"expectedTurnId"'),
        slot(["initializer", "alternate", "alternate"], "undefined"),
      ),
      call(
        codexStopAuthority,
        "codexWorkerStopWriteSource",
        "combineEffectSources",
        slot(0, "source"),
        slot(1, "consume"),
      ),
    ],
  ),
  ReportWithdrawal: evidence(
    "Lead transfer",
    "report",
    "queue-delete",
    "non-ACP-verification host",
    "transaction",
    "The original report's withdrawal guard is rechecked inside the existing queue transaction",
    [
      call("message-lead-reports.ts", "assertWithdrawal", "mayWithdraw", slot(0, "database")),
      call(
        "message-lead-reports.ts",
        "checkTransferredReport",
        "control",
        slot([0, "operation"], '"queue-delete"'),
        slot([0, "queuedSubmissionId"], "row.id"),
        slot([1, "left"], "mayWithdraw"),
        slot([1, "right", "beforeQueueWithdrawal"], "assertWithdrawal"),
      ),
    ],
  ),
  LStopAcpWire: evidence(
    "terminal or personal",
    "L or person",
    "stop",
    "ACP ordinary",
    "cancel-wire",
    "original stop route or independently admitted personal stop",
    [
      call(
        acp,
        "cancel",
        "write",
        slot(0, '"ordinary"'),
        slot(1, "frame"),
        slot(6, "source"),
        slot(7, "handoff.entered"),
      ),
      call(
        acp,
        "cancel",
        "write",
        slot(0, '"ordinary"'),
        slot(1, "frame"),
        slot(2, "beforeDispatch"),
        slot(6, null),
        slot(7, null),
      ),
    ],
  ),
  LRestartDevinCancel: evidence(
    "MCP",
    "L",
    "restart",
    "Devin active",
    "cancel-wire",
    "original process, session and turn",
    [
      ...acpRestartIngress,
      call(
        devinProvider,
        "restartWorker",
        "matchesDelegatedAcpRestart",
        slot(0, "grant"),
        slot(1, "request"),
        slot(2, '"devin"'),
      ),
      after(call(devinProvider, "restartWorker", "executeControl", slot([3, "grant"], "grant"))),
      closed(
        call(
          devinProvider,
          "executeControl",
          "restartForWorker",
          slot("receiver", "record.runner"),
          slot(2, "beforeDispatch"),
          slot(3, "execution.grant"),
        ),
      ),
      closed(
        call(
          devinRunner,
          "restartForWorker",
          "cancelForRestart",
          slot("receiver", "acp"),
          slot(0, "session"),
          slot(1, "grant"),
          slot(3, "originalTurn"),
        ),
      ),
      call(
        acp,
        "cancelForRestart",
        "bindAcpRestart",
        slot(0, "grant"),
        slot(1, "this.#restartPort"),
        slot(2, '"devin"'),
        slot(3, "value"),
      ),
      after(
        call(
          acp,
          "cancelForRestart",
          "cancel",
          slot([0, "binding"], "binding"),
          slot([0, "step"], '"devin-cancel"'),
          slot(1, "value"),
        ),
      ),
      call(acp, "cancel", "write", slot(0, "route"), slot(1, "frame"), slot(7, "restart.entered")),
      ...acpLicensedFrame,
    ],
  ),
  LRestartAgyClose: evidence(
    "MCP",
    "L",
    "restart",
    "AGY shared slot",
    "close-wire",
    "original reference and connection",
    [
      ...acpRestartIngress,
      ...agySharedRestart,
      call(sharedProcess, "restart", "close", slot("receiver", "restart"), slot(0, "verify")),
      call(acp, "close", "closeSession", slot(0, "route"), slot(1, "value")),
      call(
        agyActions,
        "close",
        "close",
        slot([0, "binding"], "binding"),
        slot([0, "step"], '"agy-close"'),
      ),
      call(
        acp,
        "closeSession",
        "request",
        slot([0, "alternate"], "route"),
        slot([0, "consequent", "entered"], "() => { close(); restart.entered?.(); }"),
        slot(1, '"session/close"'),
        slot(3, "value"),
      ),
      acpRestartRequest,
      ...acpLicensedFrame,
    ],
  ),
  LRestartAgyResume: evidence(
    "MCP",
    "L",
    "restart",
    "AGY shared slot",
    "resume-wire",
    "same binding after acknowledged close",
    [
      ...acpRestartIngress,
      ...agySharedRestart,
      closed(
        call(
          acp,
          "event",
          "acknowledgeAcpRestartClose",
          slot(0, "pending.restartClose"),
          slot(1, "this.#restartPort"),
        ),
      ),
      call(sharedProcess, "restart", "close", slot("receiver", "restart"), slot(0, "verify")),
      after(
        call(sharedProcess, "restart", "resume", slot("receiver", "restart"), slot(0, "verify")),
      ),
      call(
        acp,
        "resume",
        "attach",
        slot(0, "route"),
        slot(1, '"session/resume"'),
        slot(2, "value"),
        slot(3, "cwd"),
        slot(4, "servers", "structuredClone(mcpServers)"),
      ),
      call(
        agyActions,
        "resume",
        "resume",
        slot([0, "binding"], "binding"),
        slot([0, "step"], '"agy-resume"'),
      ),
      call(
        acp,
        "attach",
        "request",
        slot([0, "alternate"], "route"),
        slot([0, "consequent", "entered"], '() => { this.#shared?.setPhase(value, "attaching"); }'),
        slot(1, "method"),
        slot(3, "value"),
      ),
      acpRestartRequest,
      ...acpLicensedFrame,
    ],
  ),
  LRestartAgyRestore: evidence(
    "MCP",
    "L",
    "restart",
    "AGY shared slot",
    "restore-wire",
    "same binding after original resume acknowledgement and captured settings",
    [
      ...acpRestartIngress,
      ...agySharedRestart,
      closed(
        call(
          acp,
          "event",
          "acknowledgeAcpRestartResume",
          slot(0, "pending.restartResume"),
          slot(1, "this.#restartPort"),
        ),
      ),
      call(
        sharedProcess,
        "restart",
        "configure",
        slot("receiver", "restart"),
        slot(0, "id"),
        slot(1, "value"),
        slot(2, "verify"),
      ),
      call(
        agyActions,
        "configure",
        "configure",
        slot([0, "binding"], "binding"),
        slot([0, "step"], '"agy-restore"'),
        slot(1, "id"),
        slot(2, "value"),
      ),
      call(
        acp,
        "configure",
        "setConfigOption",
        slot(0, "route"),
        slot(1, "value"),
        slot(2, "id"),
        slot(3, "option"),
      ),
      call(
        acp,
        "setConfigOption",
        "request",
        slot(0, "route"),
        slot(1, '"session/set_config_option"'),
        slot([2, "sessionId"], "value"),
        slot([2, "configId"], "configId"),
        slot([2, "value"], "option"),
      ),
      acpRestartRequest,
      ...acpLicensedFrame,
    ],
  ),
  LRestartIngress: evidence("MCP", "L", "restart", "Worker", "ingress", "original callerWait", [
    ...ingress,
    call(
      worker,
      "prepareWorkerStop",
      "combineEffectSources",
      slot(1, "caller?.assertSource"),
      slot(2, "caller?.assertWaiting"),
    ),
  ]),
  LRestartFirst: evidence(
    "MCP",
    "L",
    "restart",
    "Worker restart registry",
    "first-change",
    "same attempt",
    [
      closed(
        call(
          orch,
          "restart",
          "reserveWorkerRestart",
          slot(0, "lead.sessionId"),
          slot(1, "lane"),
          slot(3, "request.requestId"),
          slot(4, "source"),
        ),
      ),
      call(registry, "reserveWorkerRestart", "stageEffectPermission", slot(1, "source")),
    ],
  ),
  LRestartCommit: evidence(
    "MCP",
    "L",
    "restart",
    "Worker restart registry",
    "root-commit",
    "same attempt",
    [
      call(registry, "reserveWorkerRestart", "stageEffectPermission", slot(1, "source")),
      ...rootCommit,
    ],
  ),
  LRestartProvider: evidence(
    "MCP",
    "L",
    "restart",
    "Codex managed",
    "provider-entry",
    "same attempt",
    [
      call(orch, "restart", "restart", slot("receiver", "this.lanes"), slot(2, "source")),
      call(
        "index.ts",
        "restart",
        "restartWorker",
        slot("receiver", "owner.sessionProviders"),
        slot(0, "target.agent"),
        slot(3, "source"),
      ),
      call(
        "index.ts",
        "restart",
        "enterDelegatedWorker",
        slot(0, "source"),
        slot(
          1,
          "() => owner.sessionProviders.restartWorker(target.agent, request, verify, source, grant)",
        ),
      ),
      call(
        "session-provider.ts",
        "restartWorker",
        "restartWorker",
        slot(0, "request"),
        slot(2, "source"),
      ),
    ],
  ),
  LRestartClaudeProvider: evidence(
    "terminal",
    "L",
    "restart",
    "Claude managed",
    "provider-entry",
    "same attempt",
    [
      call(
        "index.ts",
        "restart",
        "restartWorker",
        slot("receiver", "claude"),
        slot(0, "request"),
        slot(1, "verify"),
        slot(2, "source"),
      ),
      call(
        "index.ts",
        "restart",
        "enterDelegatedWorker",
        slot(0, "source"),
        slot(1, "() => claude.restartWorker(request, verify, source)"),
      ),
      call(
        claude,
        "restartWorker",
        "restartWorker",
        slot("receiver", "this.managed"),
        slot(0, "request"),
        slot(1, "beforeDispatch"),
        slot(2, "source"),
      ),
    ],
  ),
  LRestartClaudeSignal: evidence(
    "terminal",
    "L",
    "restart",
    "Claude managed",
    "process-signal",
    "original source on both running and resident idle processes",
    [
      call(claudeManaged, "restartWorker", "reserveClaudeRestartHandoff", slot(0, "source")),
      call(claudeManaged, "dispatch", "dispatch", slot("receiver", "receipt"), slot(0, "source")),
      call(
        claudeManaged,
        "restartWorker",
        "restartForDelegation",
        slot(0, "snapshot.revision"),
        slot(1, "dispatch"),
        slot(2, "stop.handoff"),
      ),
      call(claudeRunner, "restartForDelegation", "stopActiveProcess", slot(1, "handoff")),
      call(claudeRunner, "stopActiveProcess", "terminate", slot(0, "handoff")),
      call(claudeRunner, "restartForDelegation", "retireIfInactive", slot(2, "handoff")),
      call(claudeRunner, "retireIfInactive", "shutdown", slot(0, "handoff")),
      call(claudeRunner, "shutdown", "terminate", slot(0, "handoff")),
      call(claudeRunner, "terminate", "terminateWorker", slot(0, "handoff")),
      call(claudeSignal, "reserveClaudeRestartHandoff", "issueProcessStop", slot(0, "source")),
      call(
        processPort,
        "createNativeProcessStopPort",
        "seal",
        slot([0, "captured"], "captured"),
        slot(1, "captured ? [captured.action.check, captured.target, owned, available] : [owned]"),
      ),
      call(processPort, "createNativeProcessStopPort", "enter", slot(0, "ticket")),
      call(effectPort, "enter", "assertEffectSources", slot(0, "step.checks")),
    ],
  ),
  LRestartInterrupt: evidence(
    "MCP",
    "L",
    "restart",
    "Codex managed",
    "interrupt-wire",
    "original turn",
    [
      call(codex, "restartWorker", "codexControl", slot([2, "workerRestart", "source"], "source")),
      binding(
        codex,
        "codexControl",
        "effectSource",
        slot(["initializer", 0], "workerRestart?.source"),
      ),
      ...businessWire,
    ],
  ),
  LRestartReattach: evidence(
    "MCP",
    "L",
    "restart",
    "Codex managed",
    "reattach-wire",
    "original attempt and native thread",
    [
      binding(
        codex,
        "codexControl",
        "resume",
        slot(["initializer", "source"], "workerRestart.source"),
      ),
      call(codex, "codexControl", "connectCodexForControl", slot(1, "baseline"), slot(4, "resume")),
      at(
        codex,
        "connectCodexForControl",
        "parameter",
        "effectSource",
        slot(["right", 0], "resume?.source"),
      ),
      call(
        codex,
        "connectCodexForControl",
        "attachManagedRunner",
        slot([6, "effectSource"], "effectSource"),
      ),
      ...attachmentWire,
    ],
  ),
  RWaitSource: evidence(
    "accepted owner wait",
    "R",
    "send",
    "Codex cold",
    "drain-admission",
    "queue attempt and pause generation",
    originalWait,
  ),
  RWaitAttachCommit: evidence(
    "accepted owner wait",
    "R",
    "send",
    "Codex cold",
    "attachment-commit",
    "queue attempt and attachment witness",
    attachmentMark,
  ),
  RWaitAttachWire: evidence(
    "accepted owner wait",
    "R",
    "send",
    "Codex cold",
    "attachment-wire",
    "queue attempt and native thread",
    attachmentWire,
  ),
  RWaitFinalRead: evidence(
    "accepted owner wait",
    "R",
    "send",
    "Codex cold",
    "handoff-preparation",
    "current target record and original waiting attempt",
    [
      call(wait, "tick", "withEffectPreparation", slot([1, "callee"], "combineEffectSources")),
      call(
        waitAffiliation,
        "prepareOwnerWaitTarget",
        "combineEffectSources",
        slot(0, "source"),
        slot([1, "callee"], "withEffectPreparation"),
      ),
      call(codex, "deliverOwnerWait", "managedRecordInWorkspace", slot(2, "record.id")),
      after(
        call(
          codex,
          "deliverOwnerWait",
          "ownerWaitBindingReason",
          slot(0, "entry"),
          slot(
            1,
            "latest",
            "managedRecordInWorkspace(this.host.dataDir, this.host.store, record.id)",
          ),
        ),
      ),
    ],
  ),
  RWaitBusinessCommit: evidence(
    "accepted owner wait",
    "R",
    "send",
    "Codex cold",
    "business-commit",
    "queue attempt and original message",
    [
      call(
        codex,
        "beforeDispatch",
        "markBusinessDispatch",
        slot("receiver", "ownerWaitDispatch"),
        slot(0, "effectSource"),
      ),
      call(
        wait,
        "markBusinessDispatch",
        "setDelivering",
        slot(0, "entry"),
        slot(1, "true"),
        slot(2, "targetSource ?? source"),
      ),
      call(wait, "setDelivering", "writeAdmission", slot(2, "source")),
      call(wait, "writeAdmission", "applyManagedEffect", slot(1, "assertCaller")),
      ...businessMark,
    ],
  ),
  RWaitBusinessWire: evidence(
    "accepted owner wait",
    "R",
    "send",
    "Codex cold",
    "business-wire",
    "queue attempt and original message",
    businessWire,
  ),
  LStopSource: evidence("terminal", "L", "stop", "Worker", "ingress", "original callerWait", [
    call(
      orch,
      "stopLane",
      "prepareWorkerStop",
      slot(1, "lead"),
      slot(2, "lane"),
      slot(4, "callerWait"),
    ),
  ]),
  LStopFollowerSelection: evidence(
    "terminal",
    "L",
    "stop",
    "Codex follower",
    "target-selection",
    "original live follower selection",
    [
      closed(
        call(
          orch,
          "stopLane",
          "captureCodexFollowerStop",
          slot(0, "lane.sessionId"),
          slot(1, "live"),
        ),
      ),
      after(
        call(
          orch,
          "stopLane",
          "control",
          slot("receiver", "this.lanes"),
          slot(3, "source"),
          slot(4, "selection", "source && captureCodexFollowerStop(lane.sessionId, live)"),
        ),
      ),
      call(
        selected,
        "captureCodexFollowerStop",
        "captureFollowerTarget",
        slot(0, "sessionId"),
        slot(1, "live"),
      ),
      at(
        selected,
        "captureFollowerTarget",
        "return",
        "return",
        slot(["argument", "generation"], "connectionGeneration"),
        slot(["argument", "turnId"], "turnId"),
      ),
      at(selected, "captureFollowerTarget", "return", "return", slot("argument", null)),
      call(
        "index.ts",
        "dispatchWorkerControl",
        "delegatedWorkerControlOptions",
        slot(0, "beforeDispatch"),
        slot(1, "codexFollowerSelection"),
      ),
      at(
        worker,
        "delegatedWorkerControlOptions",
        "return",
        "return",
        slot(["argument", "codexFollowerSelection"], "codexFollowerSelection"),
      ),
      call(
        "web-read.ts",
        "managedControl",
        "control",
        slot("receiver", "this.#codex"),
        slot(3, "beforeWorkerDispatch"),
        slot(4, "options.codexFollowerSelection"),
      ),
      call(
        codex,
        "codexControl",
        "codexFollowerSelectionSource",
        slot(0, "codexFollowerSelection"),
        slot(1, "request"),
        slot(2, "follower"),
      ),
      call(
        followerChecks,
        "codexFollowerSelectionSource",
        "followerTarget",
        slot(0, "selection"),
        slot(1, "request"),
        slot(2, "follower"),
      ),
      at(
        followerChecks,
        "followerTarget",
        "condition",
        "state.settingsWriteScope",
        slot("operator", "!=="),
        slot("right", "selection.generation"),
      ),
    ],
  ),
  LStopFollowerWire: evidence(
    "terminal",
    "L",
    "stop",
    "Codex follower",
    "wire",
    "original connection generation",
    [
      call(
        codex,
        "follow",
        "codexFollowerControl",
        slot(6, "combineEffectSources(effectSource, selectionSource)"),
      ),
      ...followWire,
    ],
  ),
  PersonalStopRoute: evidence(
    "person",
    "independent",
    "stop",
    "Worker",
    "wire",
    "explicit independent control",
    [
      call(
        orch,
        "stopLane",
        "control",
        slot("receiver", "this.lanes"),
        slot(3, null),
        slot(4, null),
      ),
    ],
  ),
  NativeUnprotectedModelWrite: evidence(
    "person/system",
    "independent",
    "native control",
    "Codex App Server",
    "wire",
    "no delegated source and no native reply observer",
    [call(modelWrite, "requestCodexModelWrite", "request", slot(4, null), slot(5, null))],
  ),
  FollowerDiscoveryReply: evidence(
    "protocol",
    "independent",
    "discovery reply",
    "Codex follower",
    "wire",
    "response to the current client discovery request",
    [
      call(
        socket,
        "answerDiscovery",
        "write",
        slot([0, "type"], '"client-discovery-response"'),
        slot([0, "requestId"], "requestId"),
        slot(2, null),
      ),
    ],
  ),
};

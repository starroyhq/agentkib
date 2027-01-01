import {
  parseSync,
  property,
  readBackendTransitionFile,
  unwrap,
  walk,
} from "./transition-write-port-inventory.mjs";

const app = "agents/codex/codex-app-server.ts";
const follower = "agents/codex/codex-follower-connection.ts";
const bridge = "agents/codex/codex-follower-bridge.ts";
const provider = "agents/codex/session-provider.ts";
const stop = "agents/codex/worker-stop-authority.ts";
const wait = "agents/codex/owner-wait.ts";
const affiliation = "agents/codex/owner-wait-affiliation.ts";
const hostQueue = "agents/codex/codex-host-queue.ts";
const hostQueueSettings = "agents/codex/codex-host-queue-settings.ts";
const queueStore = "agents/claude/claude-host-state.ts";
const serialQueue = "sessions/serial-session-queue.ts";
const queueWorker = "sessions/codex-queue-worker-effect.ts";
const authority = "sessions/worker-index-authority.ts";

const compact = (value) => value?.replace(/\s+/gu, "");

export const codexBoundarySlots = Object.freeze({
  "app.issue": [app, "write", "this.#frames.seal", 0, "frame"],
  "app.source": [
    app,
    "write",
    "this.#frames.seal",
    1,
    "beforeWrite ? [beforeWrite, this.#assertWritable] : [this.#assertWritable]",
  ],
  "app.enter": [app, "write", "this.#frames.enter", 0, "ticket"],
  "app.request": [
    app,
    "request",
    "this.#write",
    1,
    "codexWorkerStopWriteSource(method, params, beforeWrite)",
  ],
  "app.response": [app, "respond", "this.#write", 1, "beforeWrite"],
  "model.request": [
    "agents/codex/codex-account-model-access.ts",
    "requestCodexModelWrite",
    "session.request",
    4,
    "source",
  ],
  "provider.delegated": ["web-read.ts", "managedControl", "this.#codex.control", 5, "delegated"],
  "provider.stop-root": [provider, "control", "runWithCodexWorkerStop", 1, "beforeControlDispatch"],
  "provider.stop-turn": [provider, "control", "runWithCodexWorkerStop", 0, "request.turnId"],
  "provider.stop-execute": [provider, "control", "runWithCodexWorkerStop", 2, "apply"],
  "provider.stop-transfer": [
    provider,
    "control",
    "this.#codexControl",
    2,
    `{ restrictNativePolicy, report, codexFollowerSelection,
      ...(request.operation === "approve" || request.operation === "answer"
          ? { beforeDecisionDispatch: beforeControlDispatch }
          : { beforeWorkerDispatch: beforeControlDispatch }),
    }`,
  ],
  "provider.stop-source": [
    provider,
    "codexControl",
    "codexWorkerStopControlSource",
    0,
    "beforeWorkerDispatch ?? beforeDecisionDispatch ?? callerWait?.assertSource",
  ],
  "stop.scope": [stop, "runWithCodexWorkerStop", "workerStop.run", 0, "action"],
  "stop.consume": [stop, "codexWorkerStopWriteSource", "combineEffectSources", 1, "consume"],
  "provider.business": [provider, "codexControl", "requestCodexModelWrite", 7, "writeSource"],
  "provider.attach": [provider, "attachManagedRunner", "requestCodexModelWrite", 7, "effectSource"],
  "provider.answer": [provider, "codexControl", "runner.session.respond", 2, "writeSource"],
  "provider.follower": [provider, "codexFollowerControl", "follower.bridge.mutate", 4, "source"],
  "provider.follower-selection": [
    provider,
    "codexControl",
    "this.#codexFollowerControl",
    6,
    "combineEffectSources(effectSource, selectionSource)",
  ],
  "provider.wait": [
    provider,
    "deliverOwnerWait",
    "this.#codexControl",
    2,
    "{ restrictNativePolicy: entry.restrictNativePolicy, ownerWaitDispatch: { ...dispatch, source }, }",
  ],
  "provider.wait-attachment": [
    provider,
    "codexControl",
    "this.#connectCodexForControl",
    9,
    "effectSource",
  ],
  "provider.wait-business": [
    provider,
    "codexControl",
    "ownerWaitDispatch?.markBusinessDispatch",
    0,
    "effectSource",
  ],
  "host-queue.capture-db": [
    queueStore,
    "reserveSerial",
    "captureCodexQueueWorkerEffect",
    1,
    "database",
  ],
  "host-queue.capture-scope": [
    queueStore,
    "reserveSerial",
    "captureCodexQueueWorkerEffect",
    2,
    "scope",
  ],
  "host-queue.capture-request": [
    queueStore,
    "reserveSerial",
    "captureCodexQueueWorkerEffect",
    3,
    "workerTaskRequestId",
  ],
  "host-queue.read-owner": [
    queueWorker,
    "captureCodexQueueWorkerEffect",
    "readQueuedWorkerTaskOwner",
    2,
    "workerTaskRequestId",
  ],
  "host-queue.lead": [
    queueWorker,
    "captureCodexQueueWorkerEffect",
    "captureQueuedWorkerEffect",
    1,
    "owner.leadId",
  ],
  "host-queue.lane": [
    queueWorker,
    "captureCodexQueueWorkerEffect",
    "captureQueuedWorkerEffect",
    2,
    "owner.laneId",
  ],
  "host-queue.serial-source": [
    serialQueue,
    "schedule",
    "combineEffectSources",
    1,
    "permit.workerEffect",
  ],
  "host-queue.serial-current": [
    serialQueue,
    "schedule",
    "withEffectPreparation",
    1,
    "combineEffectSources(assertPermit, permit.workerEffect)",
  ],
  "host-queue.serial-forward": [
    serialQueue,
    "schedule",
    "this.send",
    4,
    "nativeEffect?.check ?? assertCurrent",
  ],
  "host-queue.provider-forward": [
    provider,
    "constructor",
    "this.#dispatchHostQueue",
    3,
    "beforeStart",
  ],
  "host-queue.provider-source": [
    provider,
    "dispatchHostQueue",
    "this.#hostQueue.dispatch",
    [0, "assertHandoff"],
    `combineEffectSources(
        withEffectPreparation(assertTarget),
        beforeStart,
        withEffectPreparation(() => {
          assertAvailable();
          if (this.#managedRunners.get(id) !== runner || runner.retiring || runner.leaseReleased)
            throw new Error("stale-or-disabled-control");
        }),
      )`,
  ],
  "host-queue.handoff": [
    hostQueue,
    "dispatch",
    "mapEffectRejection",
    0,
    "combineEffectSources(assertHandoff, checkNativeSettings)",
  ],
  "host-queue.turn-source": [hostQueue, "dispatch", "requestCodexModelWrite", 7, "handoff"],
  "host-queue.settings-source": [
    hostQueue,
    "dispatch",
    "ensureCodexHostQueueSettings",
    5,
    "handoff",
  ],
  "host-queue.settings-write": [
    hostQueueSettings,
    "ensureCodexHostQueueSettings",
    "requestCodexModelWrite",
    7,
    "source",
  ],
  "wait.capture": [wait, "tick", "this.deps.captureAffiliation?.", 0, "entry"],
  "wait.deliver": [
    wait,
    "tick",
    "this.deps.deliver",
    1,
    '{ kind: worker ? "worker" : "person", source, markBusinessDispatch, }',
  ],
  "wait.register": [wait, "tick", "this.#setDelivering", 2, "targetSource ?? source"],
  "affiliation.recheck": [
    affiliation,
    "captureQueuedCodexAffiliation",
    "captureWorkerIndexAuthority",
    3,
    "true",
  ],
  "follower.source": [
    follower,
    "write",
    "this.#frames.seal",
    1,
    "beforeWrite ? [beforeWrite, this.#assertWritable] : [this.#assertWritable]",
  ],
  "follower.enter": [follower, "write", "this.#frames.enter", 0, "ticket"],
  "follower.request": [
    follower,
    "request",
    "this.#write",
    2,
    "codexWorkerStopWriteSource(method, params, beforeWrite)",
  ],
  "follower.native": [
    bridge,
    "mutate",
    "this.connection.request",
    5,
    "combineEffectSources(beforeWrite, () => { if (this.selectedState !== state || state.revision !== expectedRevision) throw new LeadCallerAbandonedError(); })",
  ],
});

const requiredSlotKeys = [
  "app.issue",
  "app.source",
  "app.enter",
  "app.request",
  "app.response",
  "model.request",
  "provider.delegated",
  "provider.stop-root",
  "provider.stop-turn",
  "provider.stop-execute",
  "provider.stop-transfer",
  "provider.stop-source",
  "stop.scope",
  "stop.consume",
  "provider.business",
  "provider.attach",
  "provider.answer",
  "provider.follower",
  "provider.follower-selection",
  "provider.wait",
  "provider.wait-attachment",
  "provider.wait-business",
  "host-queue.capture-db",
  "host-queue.capture-scope",
  "host-queue.capture-request",
  "host-queue.read-owner",
  "host-queue.lead",
  "host-queue.lane",
  "host-queue.serial-source",
  "host-queue.serial-current",
  "host-queue.serial-forward",
  "host-queue.provider-forward",
  "host-queue.provider-source",
  "host-queue.handoff",
  "host-queue.turn-source",
  "host-queue.settings-source",
  "host-queue.settings-write",
  "wait.capture",
  "wait.deliver",
  "wait.register",
  "affiliation.recheck",
  "follower.source",
  "follower.enter",
  "follower.request",
  "follower.native",
];

const physicalWriters = new Map([
  [app, "this.#child.stdin!.write"],
  [follower, "this.#socket.write"],
]);

const transportResources = new Map([
  [
    app,
    new Map([
      ["this.#child", ["stdin", "exitCode", "signalCode", "kill", "pid"]],
      ["this.#child.stdin", ["write", "writable", "end"]],
      ["child.stdin", ["on"]],
    ]),
  ],
  [follower, new Map([["this.#socket", ["write", "writable", "destroyed", "destroy"]]])],
]);
const resourceMethods = new Set(["write", "end", "on", "kill", "destroy"]);

function inspectResource(node, ancestors, code, resources) {
  if (node.type !== "MemberExpression") return;
  const resource = compact(code(node));
  const allowed = resources?.get(resource);
  if (!allowed) return;
  const parents = ancestors.filter((node) => unwrap(node) === node);
  const parent = parents.at(-1);
  if (
    parent?.type === "AssignmentExpression" &&
    parent.left === node &&
    resource.startsWith("this.#")
  )
    return;
  const member = property(parent);
  if (
    allowed.includes(member) &&
    unwrap(parent.object) === node &&
    (!resourceMethods.has(member) || unwrap(parents.at(-2)?.callee) === parent)
  )
    return;
  return resource;
}

function owner(ancestors) {
  const node = ancestors.findLast(
    ({ type }) => type === "MethodDefinition" || type === "FunctionDeclaration",
  );
  return node?.key?.name ?? node?.id?.name;
}

function callSource(node, code) {
  return compact(code(node.callee)) + (node.optional ? "?." : "");
}

function hasFragment(checks, actual, fragments) {
  for (const fragment of fragments)
    if (!compact(actual).includes(compact(fragment))) checks.push(fragment);
}

function argumentAt(args, position) {
  if (!Array.isArray(position)) return args[position];
  const [index, field] = position;
  const argument = unwrap(args[index]);
  if (argument?.type !== "ObjectExpression") return;
  const properties = argument.properties.filter(
    (node) => node.type === "Property" && !node.computed && node.key.name === field,
  );
  return properties.length === 1 ? properties[0].value : undefined;
}

export function auditCodexWriteBoundary({
  readSource = readBackendTransitionFile,
  slots = codexBoundarySlots,
} = {}) {
  const errors = [];
  const observed = new Set();
  const files = new Set([...Object.values(codexBoundarySlots).map(([file]) => file), authority]);
  for (const key of requiredSlotKeys)
    if (!Object.hasOwn(slots, key)) errors.push(`missing Codex registration: ${key}`);
  for (const key of Object.keys(slots))
    if (!requiredSlotKeys.includes(key)) errors.push(`unclassified Codex registration: ${key}`);

  for (const file of files) {
    const source = readSource(file);
    const { program, errors: parseErrors } = parseSync(file, source);
    if (parseErrors.length) throw new Error(`${file}: ${parseErrors[0].message}`);
    const code = (node) => (node ? source.slice(node.start, node.end) : "");
    const expectedWriter = compact(physicalWriters.get(file));
    let boundWriter = 0;
    const counts = new Map();
    walk(program, (node, ancestors) => {
      const escaped = inspectResource(node, ancestors, code, transportResources.get(file));
      if (escaped) errors.push(`${file}: raw Codex transport escaped: ${escaped}`);
      if (node.type !== "CallExpression") return;
      const callee = callSource(node, code);
      const transportCall = unwrap(node.callee);
      if (
        expectedWriter &&
        property(transportCall) === "write" &&
        transportCall?.property?.type !== "PrivateIdentifier"
      ) {
        const callback = ancestors.at(-1);
        const port = ancestors.at(-2);
        const field = ancestors.at(-3);
        if (
          callee !== expectedWriter ||
          callback !== port?.arguments?.[1] ||
          code(unwrap(port?.callee)) !== "createEffectPort" ||
          field?.type !== "PropertyDefinition" ||
          field.key?.type !== "PrivateIdentifier" ||
          field.key.name !== "frames"
        )
          errors.push(`${file}: writer outside its private Codex port`);
        else boundWriter++;
      }
      for (const [key, [path, method, call, position, argument]] of Object.entries(slots)) {
        if (path !== file || owner(ancestors) !== method || callee !== compact(call)) continue;
        if (compact(code(argumentAt(node.arguments, position))) === compact(argument)) {
          counts.set(key, (counts.get(key) ?? 0) + 1);
          observed.add(key);
        }
      }
    });
    if (expectedWriter && boundWriter !== 1)
      errors.push(`${file}: expected one private Codex writer, found ${boundWriter}`);
    for (const [key, [path]] of Object.entries(slots))
      if (path === file && counts.get(key) !== 1)
        errors.push(`Codex argument slot ${key}: expected one, found ${counts.get(key) ?? 0}`);

    const missing = [];
    if (file === provider)
      hasFragment(missing, source, [
        "if (delegated && !beforeControlDispatch) throw new LeadCallerAbandonedError();",
        'if (ownerWaitDispatch?.kind === "worker" && !ownerWaitDispatch.source)',
        'delegated && request.operation === "stop" ? runWithCodexWorkerStop(request.turnId, beforeControlDispatch, apply) : apply()',
        "prepareOwnerWaitTarget(dispatch.source,",
      ]);
    if (file === stop)
      hasFragment(missing, source, [
        "if (!source) refuseStop(); const action: StopAuthority = { source, turnId, available: true };",
        "return !action || (source && includesEffectSource(source, action.source)) ? source : refuseStop;",
        "!source || !includesEffectSource(source, action.source) || !action.turnId",
        "(params as Record<string, unknown>)[key] !== action.turnId",
        "if (!action.available) refuseStop(); action.available = false;",
      ]);
    if (file === queueStore)
      hasFragment(missing, source, [
        "return { item, frozenProof, workerTaskRequestId, workerEffect, reportEffect, ...this.#reservations.add(scope, request, item, workerTaskRequestId), };",
      ]);
    if (file === wait)
      hasFragment(missing, source, [
        "const workerSource = worker && captureQueuedWorkerEffect(",
        "affiliation?.check,",
        "latest.bootId !== this.deps.bootId",
      ]);
    if (file === affiliation)
      hasFragment(missing, source, [
        "const owner = captureReadDeliveryWriteOwner(dataDir);",
        "assertReadDeliveryDatabase(index);",
        "if (!owner.current() || !current()) refuse();",
      ]);
    if (file === authority)
      hasFragment(missing, source, [
        "if (verifyInstallation && read(sample) !== value) return () => false;",
      ]);
    if (file === follower)
      hasFragment(missing, source, [
        '!beforeWrite && method !== "initialize" && method !== "thread-owner-discovery" && method !== CODEX_FOLLOWER_READ_MODEL_SETTINGS',
        'type: "client-discovery-response", requestId, response: { canHandle: false }',
      ]);
    for (const fragment of missing) errors.push(`${file}: missing Codex predicate ${fragment}`);
  }
  return { observed: [...observed], errors };
}

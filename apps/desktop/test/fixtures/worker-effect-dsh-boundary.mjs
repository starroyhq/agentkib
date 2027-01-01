import { readFileSync } from "node:fs";
import {
  backendTransitionFiles,
  callName,
  importedNames,
  parseSync,
  property,
  readBackendTransitionFile,
  unwrap,
  walk,
} from "./transition-write-port-inventory.mjs";

const provider = "agents/dsh/session-provider.ts";
const queue = "agents/dsh/dsh-host-queue.ts";
const bridge = "agents/dsh/dsh-bridge.ts";
const batch = "agents/dsh/dsh-command-delivery.ts";
const idle = "agents/dsh/dsh-idle-admission.ts";
const caller = "agents/dsh/dsh-project-agent-bridge.ts";
const providerActions = new Map([
  ["queue", "queue-add"],
  ["send", "send"],
  ["steer", "steer"],
  ["stop", "stop"],
]);
const additionalRoutes = ["approve", "answer"];

const slot = (id, file, owner, type, expression, boundary) => ({
  id,
  file,
  owner,
  type,
  expression,
  boundary,
});
const call = (id, file, owner, expression, boundary) =>
  slot(id, file, owner, "CallExpression", expression, boundary);
const checks = (id, file, owner, expression) =>
  slot(id, file, owner, "VariableDeclarator", expression);

export const dshEffectSlots = [
  call(
    "worker-provider",
    "index.ts",
    "dispatchWorkerControl",
    "this.#dshSessionProvider.orchestrationRequest(request, !intent, beforeDispatch)",
  ),
  call(
    "provider-host-queue",
    provider,
    "orchestrationRequest",
    'this.#requestHostQueue( value, delegated ? { kind: "delegated", source: beforeDecisionDispatch } : { kind: "person" })',
  ),
  call(
    "provider-delegated",
    provider,
    "orchestrationRequest",
    "this.bridge.delegatedRequest(value, beforeDecisionDispatch)",
    "delegated",
  ),
  call(
    "provider-missing-source",
    provider,
    "orchestrationRequest",
    "this.bridge.delegatedRequest(value, beforeDecisionDispatch)",
    'delegated && typeof beforeDecisionDispatch !== "function"',
  ),
  call("provider-host-forward", provider, "requestHostQueue", "this.hostQueue?.(value, origin)"),
  call(
    "queue-delegated",
    queue,
    "request",
    "this.bridge.delegatedRequest(input, beforeDispatch)",
    'else origin.kind === "person"',
  ),
  call(
    "queue-route",
    queue,
    "request",
    'routeDshHostQueue( this.serial, request, () => this.bridge.request({ operation: "queue-list", sessionId }) as Promise<NativeQueue>, runNative, delegated, host.dispatchBlocked, beforeDispatch, report)',
  ),
  call(
    "report-provider",
    queue,
    "dshLeadReports",
    "provider().reportRequest({ ...value, sessionId: value.sessionId }, report)",
  ),
  call(
    "report-host-queue",
    provider,
    "reportRequest",
    'this.#requestHostQueue(value, { kind: "report", report })',
  ),
  call(
    "report-native",
    provider,
    "reportRequest",
    "this.bridge.delegatedRequest(value, () => report.beforeDispatch())",
  ),
  call(
    "report-missing",
    provider,
    "reportRequest",
    "this.bridge.delegatedRequest(value, undefined)",
    'typeof report?.beforeDispatch !== "function"',
  ),
  call(
    "missing-provider-origin",
    provider,
    "orchestrationRequest",
    "this.bridge.delegatedRequest(value, undefined)",
    'typeof delegated !== "boolean"',
  ),
  checks(
    "report-source",
    queue,
    "request",
    'report = origin.kind === "report" ? origin.report : undefined',
  ),
  checks(
    "queue-authority",
    queue,
    "request",
    'beforeDispatch = origin.kind === "delegated" ? origin.source : report && typeof report.beforeDispatch === "function" ? () => report.beforeDispatch() : undefined',
  ),
  call(
    "queue-append",
    queue,
    "routeDshHostQueue",
    "serial.control( input, delegated, report, undefined, beforeEnqueue, undefined, beforeEnqueue)",
  ),
  call("queue-item", queue, "routeDshHostQueue", "serial.control(input, delegated, report)"),
  call(
    "report-withdrawal-commit",
    "sessions/serial-session-queue.ts",
    "control",
    "stageEffectPermission(database, () => beforeQueueWithdrawal(database, item))",
  ),
  call(
    "report-update-commit",
    "sessions/serial-session-queue.ts",
    "control",
    "stageEffectPermission(database, () => report?.beforeDispatch())",
  ),
  call(
    "schedule-provider",
    "sessions/serial-provider-dispatch.ts",
    "dispatchSerialProvider",
    "providers.dsh.dispatch(value, mark, item, drain)",
  ),
  call("backend-host-queue", "web-read.ts", "dshQueueRequest", "this.#dshQueue.request(...args)"),
  call("backend-host-forward", "index.ts", "request", "owner.dshQueueRequest(...args)"),
  call(
    "backend-schedule-forward",
    "web-read.ts",
    "constructor",
    "dispatchSerialProvider(args, (id) => this.#serialQueueTarget(id), { antigravity: this.#antigravity, devin: this.#devin, dshAgent: dshProvider.agent, dsh: this.#dshQueue })",
  ),
  call(
    "capture-drain",
    "sessions/serial-session-queue.ts",
    "schedule",
    "captureDshQueuedEffect(this, scope, permit, () => dispatchedAt, verifyBeforeMark, { authority: this.queuedReports?.(), refused: observeCustodyRefusal })",
  ),
  checks(
    "capture-ordinary-report",
    "agents/claude/claude-host-state.ts",
    "reserveSerial",
    "reportEffect = captureDshQueuedReportEffect( this.dataDir, database, scope, item, this.scheduling.queuedReports?.() )",
  ),
  slot(
    "keep-report-in-transaction",
    "agents/claude/claude-host-state.ts",
    "reserveSerial",
    "Property",
    "reportEffect",
    "this.#transaction",
  ),
  slot(
    "return-report-with-reservation",
    "agents/claude/claude-host-state.ts",
    "reserveSerial",
    "Property",
    "reportEffect",
  ),
  call(
    "schedule-report-reservation",
    "sessions/serial-session-queue.ts",
    "schedule",
    "this.#permits.set(permitId, { ...reservation, scope, revision: request.expectedRevision })",
  ),
  slot(
    "dsh-captured-report-required",
    "sessions/dsh-queued-effect.ts",
    "captureDshQueuedEffect",
    "IfStatement",
    "scopeUsesDshReportEffect(scope) && !reportEffect",
    'throw new Error("schedule-permit-unavailable");',
  ),
  call(
    "compose-ordinary-report-drain",
    "sessions/dsh-queued-effect.ts",
    "captureDshQueuedEffect",
    "combineEffectSources(check, report, dshReport)",
  ),
  call(
    "observe-ordinary-report-refusal",
    "sessions/dsh-queued-effect.ts",
    "captureDshQueuedEffect",
    "mapEffectRejection(reportEffect, (error) => { if (error instanceof Error) reports.refused(error); return error; })",
  ),
  call(
    "match-ordinary-report-custody",
    "sessions/serial-queue-reservation.ts",
    "captureDshQueuedReportEffect",
    "dshQueuedReportVerdict(current, scope, selected, reports, origin ?? undefined)",
  ),
  slot(
    "hold-marked-report-without-origin",
    "sessions/serial-queue-reservation.ts",
    "dshQueuedReportVerdict",
    "IfStatement",
    "origin === undefined",
    'return item.workerReportIds?.length || hasWorkerReportRequest(database, scope.sessionId, originRequestId ?? "", item.id) ? "hold" : "ordinary";',
  ),
  call(
    "ordinary-report-authorization",
    "sessions/serial-queue-reservation.ts",
    "dshQueuedReportVerdict",
    "reports.check(database, { ...origin, sessionId: scope.sessionId, deviceId: item.deviceId, itemId: item.id, attemptRequestId: item.requestId, originRequestId, text: item.input }, scope, false)",
  ),
  call(
    "match-ordinary-report-lead",
    "sessions/serial-queue-reservation.ts",
    "captureDshQueuedReportEffect",
    'captureQueuedWorkerEffect(dataDir, scope.sessionId, "")',
  ),
  call(
    "match-ordinary-report-lanes",
    "sessions/serial-queue-reservation.ts",
    "captureDshQueuedReportEffect",
    "captureQueuedWorkerEffect(dataDir, scope.sessionId, lane)",
  ),
  checks(
    "join-ordinary-report-source-lanes",
    "sessions/serial-queue-reservation.ts",
    "captureDshQueuedReportEffect",
    'continuity = kind === "send" && combineEffectSources( captureQueuedWorkerEffect(dataDir, scope.sessionId, ""), ...Array.from(new Set(origin.routing.sourceLaneIds), (lane) => captureQueuedWorkerEffect(dataDir, scope.sessionId, lane)) )',
  ),
  call(
    "keep-ordinary-report-continuity",
    "sessions/serial-queue-reservation.ts",
    "captureDshQueuedReportEffect",
    'mapEffectRejection(continuity, () => new Error("schedule-permit-unavailable"))',
  ),
  call(
    "forward-drain",
    "sessions/serial-session-queue.ts",
    "schedule",
    "this.send(sendRequest, beforeNativeDispatch, request.restrictNativePolicy !== false || queueEditIsCrossDevice(permit.item.editedByDeviceId, request.deviceId), permit.item, nativeEffect?.check ?? assertCurrent, attachment)",
  ),
  call(
    "delegated-control",
    bridge,
    "delegatedRequest",
    'this.#control(value, id, nativeId, { kind: "delegated", source })',
  ),
  slot(
    "require-source",
    bridge,
    "control",
    "IfStatement",
    '(route.kind === "delegated" && typeof route.source !== "function") || (route.kind === "drain" && (typeof route.effect !== "function" || typeof route.mark !== "function"))',
    'return this.#result(id, requestId, "not-dispatched", "permission-denied");',
  ),
  call(
    "drain-source",
    queue,
    "dispatch",
    "this.bridge.dispatchIdlePrompt(request, beforeDispatch, assertCurrent, source)",
  ),
  call(
    "drain-control",
    bridge,
    "dispatchIdlePrompt",
    'this.#control(value, id, nativeId, { kind: "drain", mark: beforeDispatch, effect, source })',
  ),
  checks(
    "bound-target",
    bridge,
    "control",
    "source = combineEffectSources(target, beforeControlDispatch, idleDispatch?.effect)",
  ),
  checks(
    "delegated-source",
    bridge,
    "control",
    'beforeControlDispatch = route.kind === "delegated" ? route.source : undefined',
  ),
  checks(
    "command-admission",
    bridge,
    "control",
    'admission: DshCommandAdmission = route.kind === "person" && !source ? { kind: "direct", beforeOffer } : { kind: "bound", source: source!, beforeOffer, idle }',
  ),
  slot(
    "bind-drain",
    bridge,
    "control",
    "NewExpression",
    "new DshIdleAdmission( deviceId, command, () => { idleDispatch.mark(); receipt.dispatch(combineEffectSources(target, idleDispatch.effect)); }, { target, drain: idleDispatch.effect })",
  ),
  call("control-command", bridge, "control", "this.#runCommand(runtime, command, admission)"),
  call(
    "control-next-command",
    bridge,
    "control",
    "this.#runCommand(runtime, then, { ...admission, beforeOffer: undefined })",
  ),
  call(
    "register-command",
    bridge,
    "runCommand",
    "waitForDshCommand(runtime, command, timeoutMs, admission)",
  ),
  checks(
    "original-waiter",
    batch,
    "waitForDshCommand",
    'offer: Offer = { runtime, wireCommand: structuredClone(command), source: admission.kind === "bound" ? combineEffectSources(assertPending, admission.source) : assertPending, prepare: admission.beforeOffer, entered: false }',
  ),
  call("original-waiter-bind", batch, "waitForDshCommand", "offers.set(waiter, offer)"),
  call(
    "poll",
    bridge,
    "http",
    "offerDshCommands( runtime, response, () => { this.#runtimeFor(runtime.token); return this.#leads(runtime); }, () => this.#runtimes.get(runtime.token) === runtime)",
    "DSH_BRIDGE_PATHS.poll",
  ),
  call("poll-physical", batch, "offerDshCommands", "response.end(body)", "createEffectPort"),
  call(
    "poll-ticket",
    batch,
    "offerDshCommands",
    "port.enter(port.seal({ body, offers: batch }, [assertPoll, ...checks, assertWaiters]))",
  ),
  checks(
    "poll-prepare",
    batch,
    "offerDshCommands",
    "checks = offered.map((waiter, index) => mapEffectRejection(batch[index]!.source, (error) => new DshOfferRejected(waiter, error)))",
  ),
  checks(
    "poll-original-waiters",
    batch,
    "offerDshCommands",
    'assertWaiters = () => { assertPoll(); for (const waiter of offered) if (!pending(runtime, waiter)) throw new DshOfferRejected(waiter, new Error("not-dispatched")); }',
  ),
  call(
    "idle-offer",
    bridge,
    "http",
    'offerDshIdleAdmission(response, permit, waiter?.idle, () => { if ( this.#runtimes.get(token) !== runtime || !waiter?.delivered || runtime.commands.get(commandId) !== waiter ) throw new Error("not-dispatched"); })',
    "DSH_BRIDGE_PATHS.idleAdmission",
  ),
  call(
    "idle-forward",
    idle,
    "offerDshIdleAdmission",
    "admission?.authorize(permit, response, waiter)",
  ),
  checks(
    "idle-checks",
    idle,
    "authorize",
    "checks: EffectChecks = [this.dependencies.target, this.dependencies.drain, waiter, valid]",
  ),
  call("idle-physical", idle, "authorize", "response.end(body)", "createEffectPort"),
  call("idle-ticket", idle, "authorize", "port.enter(port.seal('{\"authorized\":true}', checks))"),
  call("idle-denial", idle, "offerDshIdleAdmission", "response.end('{\"authorized\":false}')"),
  call(
    "transport-open",
    bridge,
    "listen",
    "createServer((request, response) => void this.#http(request, response))",
  ),
  call("transport-metadata", bridge, "http", "response.end(JSON.stringify(value))"),
  call(
    "lead-caller",
    bridge,
    "http",
    "callDshProjectAgent(lead, id, call, response, source)",
    "DSH_BRIDGE_PATHS.leadCall",
  ),
];

// This independent route plan remains fixed when a registration is accidentally removed.
const requiredPaths = [
  "worker-provider provider-host-queue provider-delegated provider-missing-source missing-provider-origin provider-host-forward backend-host-forward backend-host-queue queue-delegated queue-route queue-authority delegated-control require-source bound-target delegated-source command-admission",
  "report-provider report-host-queue report-native report-missing report-source queue-append queue-item report-withdrawal-commit report-update-commit",
  "capture-ordinary-report keep-report-in-transaction return-report-with-reservation schedule-report-reservation dsh-captured-report-required compose-ordinary-report-drain observe-ordinary-report-refusal match-ordinary-report-custody hold-marked-report-without-origin ordinary-report-authorization match-ordinary-report-lead match-ordinary-report-lanes join-ordinary-report-source-lanes keep-ordinary-report-continuity",
  "capture-drain forward-drain backend-schedule-forward schedule-provider drain-source drain-control bind-drain",
  "control-command control-next-command register-command original-waiter original-waiter-bind poll poll-prepare poll-original-waiters poll-ticket poll-physical",
  "idle-offer idle-forward idle-checks idle-ticket idle-physical idle-denial",
  "transport-open transport-metadata lead-caller",
];
const requiredSlots = requiredPaths.flatMap((path) => path.split(" "));
const registers = new Set([
  "offerDshCommands",
  "offerDshIdleAdmission",
  "waitForDshCommand",
  "callDshProjectAgent",
  "delegatedRequest",
  "dispatchIdlePrompt",
  "reportRequest",
]);
const dshCapability = /offerDsh(?:Commands|IdleAdmission)|waitForDshCommand|DshIdleAdmission/u;
const bridgeReplies = new Set([
  'reply(403, { error: "bridge-request-rejected" })',
  'reply(413, { error: "bridge-body-too-large" })',
  "reply(200, { token, bootId: this.options.bootId, generation })",
  "reply(200, { watch })",
  "reply(200, bridgeWorkerReadReply(answer))",
  "reply(200, { ok: true })",
  'reply(404, { error: "not-found" })',
  "reply(error.status, { error: error.message })",
  'reply(400, { error: "bridge-request-invalid" })',
]);
const readers = new Set([
  "destroyed",
  "writableEnded",
  "setHeader",
  "writeHead",
  "once",
  "statusCode",
]);
const passedResponse = new Set(
  [
    ["listen", "this.#http", 1],
    ["http", "offerDshCommands", 1],
    ["http", "offerDshIdleAdmission", 0],
    ["http", "callDshProjectAgent", 3],
    ["offerDshIdleAdmission", "admission?.authorize", 1],
    ["callDshProjectAgent", "withLeadCallerWaitForResponse", 0],
  ].map(([owner, name, index]) => `${owner}/${name}/${index}`),
);
const normalize = (source) =>
  source
    .replace(/\s+/gu, " ")
    .replace(/(?<=[([{])\s+/gu, "")
    .replace(/,?\s*(?=[)\]}])/gu, "")
    .trim();
const key = (node) => node?.key?.name ?? node?.key?.value;

function parse(file, source) {
  const { program, errors } = parseSync(file, source);
  if (errors.length) throw new Error(`${file}: ${errors[0].message}`);
  return program;
}

function ownerAt(ancestors) {
  const owner = ancestors.findLast(
    (node) =>
      node.type === "MethodDefinition" ||
      (["FunctionDeclaration", "FunctionExpression"].includes(node.type) && node.id),
  );
  return owner?.id?.name ?? key(owner);
}

function inBoundary(value, candidate, ancestors, code) {
  if (!value) return true;
  return ancestors.some((node) => {
    if (node.type === "SwitchCase") return code(node.test) === value;
    if (node.type === "ConditionalExpression" || node.type === "IfStatement") {
      const alternate = value.startsWith("else ");
      const branch = alternate ? node.alternate : node.consequent;
      return (
        code(node.test) === (alternate ? value.slice(5) : value) &&
        branch?.start <= candidate.start &&
        candidate.end <= branch?.end
      );
    }
    if (node.type !== "CallExpression" || code(unwrap(node.callee)) !== value) return false;
    if (value !== "createEffectPort") return true;
    const writer = node.arguments[1];
    return (
      node.arguments.length === 2 &&
      writer?.type === "ArrowFunctionExpression" &&
      writer.start <= candidate.start &&
      candidate.end <= writer.end &&
      ancestors.some(
        (parent) =>
          parent.type === "VariableDeclarator" &&
          parent.id?.name === "port" &&
          parent.init === node,
      )
    );
  });
}

function inspectProviderRoutes(providers, bridgeSource) {
  const declaration = parse("session-providers.ts", providers)
    .body.flatMap((node) => node.declarations ?? [])
    .find((node) => node.id?.name === "PROVIDERS");
  const host = unwrap(declaration?.init)?.properties?.find(
    (node) => key(node) === "deepseek-harness",
  );
  const actions = host?.value?.properties?.find(
    (node) => key(node) === "projectAgentWorkerActions",
  );
  const routes = (actions?.value?.elements ?? []).map((node) => node.value ?? "unclassified");
  const operations = [];
  walk(parse(bridge, bridgeSource), (node) => {
    if (
      node.type === "PropertyDefinition" &&
      key(node) === "sessionOperations" &&
      node.value?.type === "NewExpression"
    )
      operations.push(...(node.value.arguments[0]?.elements ?? []));
  });
  const wired = (operation) =>
    operations.filter(
      (entry) =>
        entry.elements?.[0]?.value === operation &&
        property(entry.elements?.[1]) === "sessionControl",
    ).length === 1;
  return [
    ...routes.filter((route) => !providerActions.has(route) || wired(providerActions.get(route))),
    ...additionalRoutes.filter(wired),
  ];
}

export function auditDshEffectBoundary({
  files = backendTransitionFiles(),
  read = readBackendTransitionFile,
  providers = readFileSync(
    new URL("../../../../packages/runtime-protocol/src/session-providers.ts", import.meta.url),
    "utf8",
  ),
  registrations = dshEffectSlots,
} = {}) {
  const expectedRoutes = [...providerActions.keys(), ...additionalRoutes];
  const actualRoutes = inspectProviderRoutes(providers, read(bridge));
  const undeclaredRoutes = actualRoutes.filter((route) => !expectedRoutes.includes(route));
  const missingRoutes = expectedRoutes.filter(
    (route) => actualRoutes.filter((actual) => actual === route).length !== 1,
  );
  const misplaced = [];
  const counts = new Map();
  const replies = new Map();
  for (const file of files) {
    const source = read(file);
    if (
      !file.startsWith("agents/dsh/") &&
      !registrations.some((item) => item.file === file) &&
      !dshCapability.test(source)
    )
      continue;
    const slots = registrations.filter((item) => item.file === file);
    const program = parse(file, source);
    const imports = importedNames(program);
    const code = (node) => (node ? normalize(source.slice(node.start, node.end)) : undefined);
    walk(program, (node, ancestors) => {
      const owner = ownerAt(ancestors);
      const parent = ancestors.at(-1);
      const physicalOwner = [bridge, batch, idle, caller].includes(file);
      if (
        file === bridge &&
        owner === "http" &&
        node.type === "Identifier" &&
        node.name === "reply" &&
        !(
          (parent?.type === "VariableDeclarator" && parent.id === node) ||
          (parent?.type === "CallExpression" && parent.callee === node)
        )
      )
        misplaced.push(`${file}#${owner}: escaped DSH metadata reply`);
      if (physicalOwner && node.type === "Identifier" && node.name === "response") {
        const atBinding = parent?.params?.includes(node);
        const atMember = parent?.type === "MemberExpression" && parent.object === node;
        const atTransfer =
          parent?.type === "CallExpression" &&
          passedResponse.has(`${owner}/${code(parent.callee)}/${parent.arguments.indexOf(node)}`);
        if (!atBinding && !atMember && !atTransfer)
          misplaced.push(`${file}#${owner}: raw DSH response escape`);
      }
      const match = slots.find((item) => {
        if (item.owner !== owner || item.type !== node.type) return false;
        if (node.type === "Property" && parent?.type !== "ObjectExpression") return false;
        if (node.type === "IfStatement")
          return code(node.test) === item.expression && code(node.consequent) === item.boundary;
        return (
          code(node) === normalize(item.expression) &&
          inBoundary(item.boundary, node, ancestors, code)
        );
      });
      if (match) counts.set(match.id, (counts.get(match.id) ?? 0) + 1);
      if (
        node.type === "NewExpression" &&
        (imports.get(unwrap(node.callee)?.name) ?? unwrap(node.callee)?.name) ===
          "DshIdleAdmission" &&
        !match
      )
        misplaced.push(`${file}#${owner}: unowned DSH idle admission`);
      if (
        physicalOwner &&
        node.type === "MemberExpression" &&
        unwrap(node.object)?.name === "response"
      ) {
        if (property(node) === "end") {
          if (
            parent?.type !== "CallExpression" ||
            !slots.some(
              (item) =>
                item.owner === owner &&
                normalize(item.expression) === code(parent) &&
                inBoundary(item.boundary, parent, ancestors, code),
            )
          )
            misplaced.push(`${file}#${owner}: unowned DSH response write`);
        } else if (!readers.has(property(node)))
          misplaced.push(`${file}#${owner}: unowned DSH response member`);
      }
      if (node.type !== "CallExpression") return;
      const name = imports.get(callName(node)) ?? callName(node);
      if (registers.has(name) && !match)
        misplaced.push(`${file}#${owner}: unregistered DSH ${name}`);
      if (file.startsWith("agents/dsh/") && name === "createServer" && !match)
        misplaced.push(`${file}#${owner}: unowned DSH listener`);
      if (file === bridge && owner === "http" && name === "reply") {
        const expression = code(node);
        replies.set(expression, (replies.get(expression) ?? 0) + 1);
        if (![...bridgeReplies].some((reply) => normalize(reply) === expression))
          misplaced.push(`${file}#${owner}: unbounded DSH metadata reply`);
      }
    });
  }
  const missingOwners = requiredSlots.filter(
    (id) => registrations.filter((slot) => slot.id === id).length !== 1 || counts.get(id) !== 1,
  );
  for (const { id } of registrations)
    if (!requiredSlots.includes(id)) misplaced.push(`unregistered DSH obligation ${id}`);
  for (const reply of bridgeReplies)
    if (replies.get(normalize(reply)) !== 1) missingOwners.push(reply);
  return { undeclaredRoutes, missingRoutes, misplaced, missingOwners };
}

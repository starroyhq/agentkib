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
import { workerEffectPorts } from "./worker-effect-ports.mjs";

// All entry/consumption/commit primitives are scanned across backend modules.
export const workerEffectPrimitives = new Set([
  "applyManagedEffect",
  "assertEffectSources",
  "deliverEffect",
  "enterWorkerProvider",
  "stageEffectPermission",
  "stageEffectEpochChanges",
]);
const trackedCalls = new Map([
  [
    "orchestration-service.ts",
    [
      "registerTask",
      "captureCodexFollowerApproval",
      "captureCodexFollowerStop",
      "tool",
      "stop",
      "stopLane",
      "restart",
      "reserveWorkerRestart",
      "prepareWorkerStop",
      "cancelDeferredCodexSend",
    ],
  ],
  ["orchestration/worker-effect.ts", ["withEffectPreparation", "combineEffectSources"]],
  ["agents/claude/claude-bridge.ts", ["captureClaudeBridgeCommand", "offerClaudeBridgeCommand"]],
  ["agents/claude/claude-bridge-connection.ts", ["capture", "combineEffectSources"]],
  ["agents/claude/claude-bridge-input-receipts.ts", ["dispatch", "writeClaudePoll"]],
  ["agents/claude/claude-managed-read.ts", ["stop"]],
  ["agents/claude/claude-managed-stop.ts", ["claudeInputWrite", "terminate"]],
  ["agents/claude/claude-managed-runner.ts", ["terminate"]],
  ["agents/claude/claude-runner-spawn.ts", ["handoff", "kill"]],
  ["agents/claude/claude-runner-supervisor.ts", ["handoff", "terminateAndConfirm", "send"]],
  ["mac-owned-process-tree.ts", ["handoff", "kill", "freeze", "signal"]],
  ["native-process.ts", ["handoff", "terminate"]],
  [
    "agents/dsh/dsh-bridge.ts",
    [
      "offerDshCommands",
      "offerDshIdleAdmission",
      "observeWriter",
      "capture",
      "captureCommand",
      "command",
    ],
  ],
  ["agents/dsh/dsh-control-continuity.ts", ["invalidate", "capture"]],
  ["agents/dsh/dsh-host-queue.ts", ["dispatchIdlePrompt", "control"]],
  ["agents/dsh/dsh-idle-admission.ts", ["admit", "offer"]],
  [
    "sessions/dsh-queued-effect.ts",
    [
      "captureQueuedWorkerEffect",
      "watchDshQueuePause",
      "withEffectPreparation",
      "verifyBeforeMark",
    ],
  ],
  ["sessions/serial-session-queue.ts", ["captureDshQueuedEffect", "observeControlClaim"]],
  ["sessions/serial-provider-dispatch.ts", ["dispatch", "control"]],
  ["agents/claude/claude-host-transaction.ts", ["observeDshQueuePauseWrite"]],
  ["agents/codex/codex-app-server.ts", ["write", "onResult"]],
  ["agents/codex/codex-account-model-access.ts", ["request"]],
  [
    "agents/codex/codex-native-attachment.ts",
    [
      "claimManagedCommand",
      "updateCommandEvidencePreservingQueue",
      "acknowledgeDispatchedManagedCommand",
      "dispatchManagedCommand",
      "dispatched",
    ],
  ],
  [
    "agents/codex/session-provider.ts",
    [
      "codexFollowerSelectionSource",
      "dismissInterrupted",
      "cancel",
      "requestCodexModelWrite",
      "businessDispatch",
      "connectCodexForControl",
      "attachManagedRunner",
      "dispatched",
    ],
  ],
  [
    "agents/codex/owner-wait.ts",
    ["settle", "captureQueuedWorkerEffect", "setDelivering", "deliver"],
  ],
  ["agents/antigravity/antigravity-managed-runner.ts", ["cancel"]],
  ["agents/antigravity/antigravity-acp.ts", ["write"]],
  ["agents/antigravity/shared-process.ts", ["cancel"]],
  ["agents/devin/devin-managed-runner.ts", ["cancel"]],
  ["agents/devin/session-provider.ts", ["stop"]],
  ["agents/codex/follower-approval-selection.ts", ["stableJson"]],
  ["sessions/follower-approval-selection.ts", ["stableJson"]],
  [
    "orchestration/codex-worker-entry-refusal.ts",
    ["finishControlReceiptInTransaction", "commitReadDeliveryFacts"],
  ],
  ["web-read.ts", ["dispatchSerialProvider", "dispatchAcpDecision"]],
  [
    "index.ts",
    ["delegatedWorkerControlOptions", "auditApprovalDecision", "cancelDeferredCodexSend"],
  ],
  ["managed-ledger.ts", ["dispatchManagedCommandInTransaction", "verifyAuthority"]],
  [
    "agents/antigravity/session-control-executor.ts",
    ["dispatchManagedCommand", "commitAcpDispatch", "stop"],
  ],
]);
const trackedBindings = new Map([
  ["orchestration-service.ts", ["beforeDispatch", "source"]],
  ["index.ts", ["options"]],
  ["agents/claude/claude-bridge-input-receipts.ts", ["source"]],
  ["agents/dsh/dsh-command-delivery.ts", ["check"]],
  ["agents/dsh/dsh-idle-admission.ts", ["checks"]],
  ["agents/dsh/dsh-bridge.ts", ["selectedTurn", "target", "source"]],
  [
    "agents/codex/session-provider.ts",
    ["selectionRequired", "selectionSource", "effectSource", "writeSource"],
  ],
]);
const trackedReturns = new Map([
  ["orchestration/worker-effect.ts", ["delegatedWorkerControlOptions"]],
  ["agents/codex/follower-approval-selection.ts", ["codexFollowerSelectionSource"]],
  [
    "sessions/follower-approval-selection.ts",
    ["captureCodexFollowerApproval", "captureCodexFollowerStop"],
  ],
]);
const nativeWriters = new Set(["stdin", "writer", "socket", "#socket"]);
const scopedCallOwners = new Map([
  ["agents/claude/claude-managed-read.ts#stop", ["controlImpl"]],
  ["agents/claude/claude-managed-runner.ts#terminate", ["terminate", "terminateWorker"]],
  ["agents/claude/claude-runner-supervisor.ts#send", ["terminate"]],
  ["agents/codex/codex-app-server.ts#write", ["request", "respond", "respondError"]],
  ["agents/codex/codex-app-server.ts#onResult", ["request"]],
  ["agents/codex/codex-account-model-access.ts#request", ["requestCodexModelWrite"]],
  [
    "agents/codex/session-provider.ts#requestCodexModelWrite",
    ["codexControl", "attachManagedRunner"],
  ],
  ["agents/codex/session-provider.ts#businessDispatch", ["codexControl", "codexFollowerControl"]],
  ["agents/codex/session-provider.ts#connectCodexForControl", ["codexControl"]],
  ["agents/codex/session-provider.ts#attachManagedRunner", ["connectCodexForControl"]],
  ["agents/codex/session-provider.ts#dispatched", ["connectCodexForControl"]],
  ["agents/codex/session-provider.ts#cancel", ["cancelDeferredCodexSend"]],
  ["agents/codex/session-provider.ts#dismissInterrupted", ["cancelDeferredCodexSend"]],
  ["agents/codex/owner-wait.ts#settle", ["cancel", "dismissInterrupted"]],
  ["native-process.ts#terminate", ["terminateAndConfirm"]],
  ["agents/antigravity/antigravity-acp.ts#write", ["cancel"]],
  ["mac-owned-process-tree.ts#signal", ["freeze", "terminate"]],
]);
const scopedHttp = /^agents\/(?:claude|dsh)\//u;
const normalize = (value) => value.replace(/\s+/gu, " ").trim();
const stripPrivateName = (name) => name?.replace(/^#/u, "");
const methodKey = (node) => node?.key?.name ?? node?.key?.value;
const expressionName = (node) =>
  node?.name ??
  (node?.property?.type === "PrivateIdentifier" ? `#${node.property.name}` : property(node));

function ownerOf(ancestors) {
  for (const node of [...ancestors].reverse()) {
    if (node.type === "MethodDefinition") return methodKey(node);
    if (node.type === "FunctionDeclaration" && node.id) return node.id.name;
    if (
      (node.type === "Property" || node.type === "PropertyDefinition") &&
      /Function/u.test(node.value?.type ?? "")
    )
      return methodKey(node);
  }
  return "<module>";
}

function argumentAt(gate, sinkAncestors, position) {
  return sinkAncestors.includes(unwrap(gate.arguments[position]));
}

export function findWorkerEffectPorts(file, source) {
  const { program, errors } = parseSync(file, source);
  if (errors.length) throw new Error(`${file}: ${errors[0].message}`);
  const imports = importedNames(program);
  const local = new Map();
  const scopeTypes = new Set([
    "Program",
    "FunctionDeclaration",
    "FunctionExpression",
    "ArrowFunctionExpression",
    "BlockStatement",
  ]);
  const reverseScopes = (ancestors) =>
    [...ancestors].reverse().filter((node) => scopeTypes.has(node.type));
  const initialization = (name, ancestors) =>
    reverseScopes(ancestors)
      .map((scope) => local.get(scope)?.get(name))
      .find(Boolean);
  walk(program, (node, ancestors) => {
    if (node.type !== "VariableDeclarator" || node.id.type !== "Identifier" || !node.init) return;
    const [scope] = reverseScopes(ancestors);
    if (!local.has(scope)) local.set(scope, new Map());
    local.get(scope).set(node.id.name, node.init);
  });
  const bindings = (node, ancestors) => {
    const names = new Set();
    while (node) {
      node = unwrap(node);
      const name = expressionName(node);
      if (!name || names.has(name)) break;
      names.add(name);
      if (node.type !== "Identifier") break;
      node = initialization(name, ancestors);
    }
    return names;
  };
  const called = (node, ancestors) => {
    const callee = unwrap(node.callee);
    const aliases = bindings(callee, ancestors);
    for (const name of aliases) {
      const canonical = imports.get(name) ?? stripPrivateName(name);
      if (workerEffectPrimitives.has(canonical) || trackedCalls.get(file)?.includes(canonical))
        return canonical;
    }
    return stripPrivateName(callName(node));
  };
  const code = (node) => (node ? normalize(source.slice(node.start, node.end)) : null);
  const writer = (callee, ancestors) => {
    const seen = new Set();
    callee = unwrap(callee);
    // Check local aliases of a writer as well as aliases of its receiver.
    while (callee && !seen.has(callee)) {
      seen.add(callee);
      if (callee.type === "Identifier") callee = unwrap(initialization(callee.name, ancestors));
      else if (callee.type === "CallExpression" && property(callee.callee) === "bind")
        callee = unwrap(callee.callee.object);
      else if (callee.type === "MemberExpression" && ["apply", "call"].includes(property(callee)))
        callee = unwrap(callee.object);
      else if (callee.type === "MemberExpression")
        return { method: stripPrivateName(property(callee)), receiver: callee.object };
      else return;
    }
  };
  const branches = (ancestors) =>
    ancestors.flatMap((parent) => {
      if (parent.type === "SwitchCase") return [code(parent.test)];
      if (parent.type !== "IfStatement" && parent.type !== "ConditionalExpression") return [];
      if (ancestors.includes(parent.consequent)) return [`if ${code(parent.test)}`];
      if (ancestors.includes(parent.alternate)) return [`else ${code(parent.test)}`];
      return [];
    });
  const found = [];
  walk(program, (node, ancestors) => {
    const owner = () => ownerOf(ancestors);
    const line = () => source.slice(0, node.start).split("\n").length;
    if (
      node.type === "VariableDeclarator" &&
      trackedBindings.get(file)?.includes(node.id.name) &&
      (file !== "orchestration-service.ts" ||
        node.id.name !== "source" ||
        owner() === "stopLane") &&
      (file !== "index.ts" || owner() === "control") &&
      (file !== "agents/dsh/dsh-bridge.ts" || owner() === "control")
    )
      found.push({
        file,
        owner: owner(),
        effect: "binding",
        method: node.id.name,
        receiver: null,
        args: [code(node.init)],
        handoff: null,
        branches: [],
        line: line(),
      });
    if (node.type === "NewExpression" && expressionName(node.callee) === "DshIdleAdmission")
      found.push({
        file,
        owner: owner(),
        effect: "binding",
        method: "DshIdleAdmission",
        receiver: null,
        args: node.arguments.map(code),
        handoff: null,
        branches: [],
        line: line(),
      });
    if (node.type === "ReturnStatement" && trackedReturns.get(file)?.includes(owner()))
      found.push({
        file,
        owner: owner(),
        effect: "binding",
        method: "return",
        receiver: null,
        args: [code(node.argument)],
        handoff: null,
        branches: branches(ancestors),
        line: line(),
      });
    if (node.type !== "CallExpression") return;
    const method = called(node, ancestors);
    const receiver = unwrap(node.callee)?.object;
    const names = bindings(receiver, ancestors);
    const native = writer(node.callee, ancestors);
    const writerNames = bindings(native?.receiver, ancestors);
    const physical =
      (["write", "send", "end"].includes(native?.method) &&
        [...writerNames].some((name) => nativeWriters.has(name))) ||
      (native?.method === "end" && scopedHttp.test(file) && writerNames.has("response"));
    const producer =
      (method === "invalidate" &&
        (names.has("steerTurn") || file === "agents/dsh/dsh-control-continuity.ts")) ||
      method === "stageEffectEpochChanges" ||
      method === "observeDshQueuePauseWrite";
    const forward =
      (method === "control" && file === "orchestration-service.ts" && names.has("lanes")) ||
      (method === "control" && file === "web-read.ts" && names.has("#codex")) ||
      (file === "agents/codex/session-provider.ts" &&
        ((owner() === "codexControl" &&
          method === "request" &&
          code(node.arguments[0]) === "method") ||
          (owner() === "codexFollowerControl" && method === "mutate"))) ||
      (method === "call" && file === "orchestration-service.ts" && names.has("defer"));
    const owners = scopedCallOwners.get(`${file}#${method}`);
    if (
      !physical &&
      !producer &&
      !forward &&
      !workerEffectPrimitives.has(method) &&
      !(trackedCalls.get(file)?.includes(method) && (!owners || owners.includes(owner())))
    )
      return;
    const proof = [...ancestors].reverse().find((parent, reverse) => {
      if (parent.type !== "CallExpression") return false;
      const name = called(parent, ancestors.slice(0, ancestors.length - reverse - 1));
      return (
        (name === "deliverEffect" && argumentAt(parent, ancestors, 1)) ||
        (name === "admit" &&
          file === "agents/dsh/dsh-idle-admission.ts" &&
          argumentAt(parent, ancestors, 0))
      );
    });
    const effect = physical ? "write" : producer ? "publish" : "call";
    found.push({
      file,
      owner: owner(),
      effect,
      method: physical ? native.method : method,
      receiver: code(receiver),
      args: node.arguments.map(code),
      handoff: physical && proof ? callName(proof) : null,
      branches:
        producer ||
        [
          "observeWriter",
          "captureDshQueuedEffect",
          "verifyBeforeMark",
          "dispatchAcpDecision",
          "onResult",
        ].includes(method)
          ? branches(ancestors)
          : [],
      line: line(),
    });
  });
  return found;
}

const portKey = ({ file, owner, effect, method, receiver, args, handoff, branches }) =>
  JSON.stringify([file, owner, effect, method, receiver, args, handoff, branches]);

/** Bidirectional comparison of syntax, owner, exact arguments, callback placement and multiplicity. */
export function auditWorkerEffectPorts({
  files = backendTransitionFiles(),
  read = readBackendTransitionFile,
  expected = workerEffectPorts,
} = {}) {
  const actual = files.flatMap((file) => findWorkerEffectPorts(file, read(file)));
  const declared = new Map();
  for (const [file, owner, effect, method, receiver, args, handoff, branches = []] of expected) {
    const row = { file, owner, effect, method, receiver, args, handoff, branches };
    const key = portKey(row);
    const occurrences = declared.get(key) ?? [];
    occurrences.push(row);
    declared.set(key, occurrences);
  }
  const unregistered = [];
  for (const row of actual) {
    const key = portKey(row);
    const occurrences = declared.get(key);
    if (!occurrences?.length) unregistered.push(row);
    else {
      occurrences.pop();
      if (!occurrences.length) declared.delete(key);
    }
  }
  return { total: actual.length, actual, unregistered, stale: [...declared.values()].flat() };
}

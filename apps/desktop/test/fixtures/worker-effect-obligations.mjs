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
  "consumeAcpRestartFrame",
  "deliverEffect",
  "enterWorkerProvider",
  "enterDelegatedWorker",
  "stageEffectPermission",
  "stageEffectEpochChanges",
]);
// The signing matrix names each supported origin, admission, action, target
// and physical stage independently of the AST transfer selectors. The slots
// are ordered parts of that path and must still exist if a selector is removed.
const nativePipe = "seal(receiver 0 1) enter(receiver 0) assertEffectSources(0)";
const codexPipe = "requestCodexModelWrite(7) request(4 5) write(0 1) " + nativePipe;
const acpRestartIngress =
  "issueDelegatedAcpRestart(0 1 2) restart(receiver 3) restartWorker(receiver 4) restartWorker(3)";
const acpRestartFrame =
  "sealAcpRestartFrame(0 1 2 3 4 5) writeFrame(0 5) consumeAcpRestartFrame(0 1 2) assertEffectSources(0)";
const agyRestartTarget =
  "matchesDelegatedAcpRestart(0 1 2) restartSharedAntigravityWorker(1 2 4) restartShared(1) " +
  "restart(receiver 0 1) bindSharedRestart(receiver 0 1 2 3 4 5) bindSharedRestartActions(0,grant 0,port 0,sessionId 0,settings) bindAcpRestart(0 1 2 3 5)";
export const workerEffectTransferObligations = {
  LDelegatedEntry: [
    "Worker root / L / delegated control / delegated Provider / provider-entry",
    "enterDelegatedWorker(0 1) enterDelegatedWorker(0 1) enterWorkerProvider(0,left 0,operator 1)",
  ],
  OrdinaryAcpFrame: [
    "Worker or report or drain / L/R/report / ACP control / shared ACP adapter / final-frame",
    "acpWriteSource(0 1) writeFrame(0 5 7 8) includesEffectSource(0 1) " +
      "combineEffectSources(0,test 0,alternate 1 2) seal(0,bytes 1) enter(0) assertEffectSources(0)",
  ],
  AcpPromptScope: [
    "Worker or report or drain / L/R/report / send / AGY or Devin / bound-source",
    "requireAcpSource(0) runWithAcpWriteAuthority(0 1) runWithAcpWriteAuthority(0 1)",
  ],
  AcpDecisionScope: [
    "Worker approval or stop / L / ACP decision / AGY or Devin / bound-source",
    "acpDispatchGuard(0 1,callee 1,0) runWithAcpWriteAuthority(0 1 2)",
  ],
  RAgyReportWire: [
    "accepted report queue / R / send report / AGY / final-frame",
    "captureDshQueuedEffect(1 2 3 5,authority 5,refused) captureSerialQueueReportEffect(0 1 2 3 4) " +
      "queuedLeadReportOrigin(0 1 2 3) captureQueuedWorkerEffect(0 1 2) captureQueuedWorkerEffect(0 1 2) " +
      "withEffectPreparation(1,callee 1,0) serialQueueReportCustody(0 1 2 3 4 5) " +
      "refused(receiver 0) isDeepStrictEqual(0 1) combineEffectSources(0 1) " +
      "observeControlClaim(4,alternate,assertPermit,callee 4,alternate,assertPermit,0) scope(0)",
  ],
  RDshOrdinaryReport: [
    "accepted ordinary report / R / idle report delivery / DSH / original report source",
    "captureDshQueuedReportEffect(0 1 2 3 4) queuedLeadReportOrigin(0 1 2 3) " +
      "dshQueuedReportVerdict(0 1 2 3 4) captureQueuedWorkerEffect(0 1 2) captureQueuedWorkerEffect(0 1 2) " +
      "combineEffectSources(0 1,argument,callee 1,argument,0,callee 1,argument,0,0 1,argument,1,body) " +
      "withEffectPreparation(1,test 1,consequent,callee 1,consequent,0 1,alternate) mapEffectRejection(0) combineEffectSources(0 1 2)",
  ],
  RCodexNativeQueue: [
    "accepted Worker queue item / R / native queue add and start / Codex / original attempt continuity",
    "captureCodexQueueWorkerEffect(0 1 2 3) readQueuedWorkerTaskOwner(0 1 2) captureQueuedWorkerEffect(0 1 2) " +
      "withEffectPreparation(1,callee 1,0 1,1) send(4) combineEffectSources(1) " +
      "mapEffectRejection(0,callee 0,0 0,1) dispatchCodexHostQueue(0 1 2) " +
      "guardedSession(initializer,request,body) requestCodexModelWrite(0 1 2 7) " +
      "request(receiver 0 1,threadId 1,clientUserMessageId) request(receiver 0 1,threadId 1,queuedSubmissionId) " +
      "request(receiver 0 1,threadId) request(receiver 0 1,threadId 1,queuedSubmissionId)",
  ],
  LStopCodexSource: [
    "delegated Worker stop / L / interrupt / Codex App Server and follower / native handoff",
    "runWithCodexWorkerStop(0 1 2) codexWorkerStopControlSource(0) codexWorkerStopWriteSource(0 1 2) " +
      "codexWorkerStopWriteSource(0 1 2) includesEffectSource(0 1) " +
      "key(initializer,test initializer,consequent initializer,alternate,test initializer,alternate,consequent initializer,alternate,alternate) " +
      "combineEffectSources(0 1)",
  ],
  ReportWithdrawal: [
    "Lead transfer / report / queue-delete / non-ACP-verification host / transaction",
    "mayWithdraw(0) control(0,operation 0,queuedSubmissionId 1,left 1,right,beforeQueueWithdrawal)",
  ],
  LStopAcpWire: [
    "terminal or personal / L or person / stop / ACP ordinary / cancel-wire",
    "write(0 1 6 7) write(0 1 2 6 7)",
  ],
  LRestartDevinCancel: [
    "MCP / L / restart / Devin active / cancel-wire",
    acpRestartIngress +
      " matchesDelegatedAcpRestart(0 1 2) executeControl(3,grant) restartForWorker(receiver 2 3) " +
      "cancelForRestart(receiver 0 1 3) bindAcpRestart(0 1 2 3) cancel(0,binding 0,step 1) " +
      "write(0 1 7) " +
      acpRestartFrame,
  ],
  LRestartAgyClose: [
    "MCP / L / restart / AGY shared slot / close-wire",
    acpRestartIngress +
      " " +
      agyRestartTarget +
      " close(receiver 0) closeSession(0 1) close(0,binding 0,step) request(0,alternate 0,consequent,entered 1 3) write(0) " +
      acpRestartFrame,
  ],
  LRestartAgyResume: [
    "MCP / L / restart / AGY shared slot / resume-wire",
    acpRestartIngress +
      " " +
      agyRestartTarget +
      " acknowledgeAcpRestartClose(0 1) close(receiver 0) resume(receiver 0) " +
      "attach(0 1 2 3 4) resume(0,binding 0,step) request(0,alternate 0,consequent,entered 1 3) write(0) " +
      acpRestartFrame,
  ],
  LRestartAgyRestore: [
    "MCP / L / restart / AGY shared slot / restore-wire",
    acpRestartIngress +
      " " +
      agyRestartTarget +
      " acknowledgeAcpRestartResume(0 1) configure(receiver 0 1 2) configure(0,binding 0,step 1 2) " +
      "setConfigOption(0 1 2 3) request(0 1 2,sessionId 2,configId 2,value) write(0) " +
      acpRestartFrame,
  ],
  LRestartIngress: [
    "MCP / L / restart / Worker / ingress",
    "createLeadCallerWait(0) call(receiver 2) call(receiver 3,callerWait) call(callee,property 3) " +
      "restart(0 1 2) prepareWorkerStop(1 2 4) readState(0) combineEffectSources(1 2)",
  ],
  LRestartFirst: [
    "MCP / L / restart / Worker restart registry / first-change",
    "reserveWorkerRestart(0 1 3 4) stageEffectPermission(1)",
  ],
  LRestartCommit: [
    "MCP / L / restart / Worker restart registry / root-commit",
    "stageEffectPermission(1) assertEffectSources(0)",
  ],
  LRestartProvider: [
    "MCP / L / restart / Codex managed / provider-entry",
    "restart(receiver 2) restartWorker(receiver 0 3) enterDelegatedWorker(0 1) restartWorker(0 2)",
  ],
  LRestartClaudeProvider: [
    "terminal / L / restart / Claude managed / provider-entry",
    "restartWorker(receiver 0 1 2) enterDelegatedWorker(0 1) restartWorker(receiver 0 1 2)",
  ],
  LRestartClaudeSignal: [
    "terminal / L / restart / Claude managed / process-signal",
    "reserveClaudeRestartHandoff(0) dispatch(receiver 0) restartForDelegation(0 1 2) " +
      "stopActiveProcess(1) terminate(0) retireIfInactive(2) shutdown(0) terminate(0) " +
      "terminateWorker(0) issueProcessStop(0) seal(0,captured 1) enter(0) assertEffectSources(0)",
  ],
  LRestartInterrupt: [
    "MCP / L / restart / Codex managed / interrupt-wire",
    "codexControl(2,workerRestart,source) effectSource(initializer,0) " + codexPipe,
  ],
  LRestartReattach: [
    "MCP / L / restart / Codex managed / reattach-wire",
    "resume(initializer,source) connectCodexForControl(1 4) effectSource(right,0) " +
      "attachManagedRunner(6,effectSource) " +
      codexPipe,
  ],
  RWaitSource: [
    "accepted owner wait / R / send / Codex cold / drain-admission",
    "captureQueuedWorkerEffect(0 1 2) deliver(receiver 0 1,source 1,markBusinessDispatch) " +
      "deliverOwnerWait(0 1) prepareOwnerWaitTarget(0) codexControl(2,ownerWaitDispatch 2,callerWait) " +
      "effectSource(initializer,1) connectCodexForControl(9)",
  ],
  RWaitAttachCommit: [
    "accepted owner wait / R / send / Codex cold / attachment-commit",
    "dispatched(1) stageEffectPermission(1) updateCommandEvidencePreservingQueue(2 3) " +
      "dispatchManagedCommand(1 2) assertEffectSources(0)",
  ],
  RWaitAttachWire: ["accepted owner wait / R / send / Codex cold / attachment-wire", codexPipe],
  RWaitFinalRead: [
    "accepted owner wait / R / send / Codex cold / handoff-preparation",
    "withEffectPreparation(1,callee) combineEffectSources(0 1,callee) managedRecordInWorkspace(2) " +
      "ownerWaitBindingReason(0 1)",
  ],
  RWaitBusinessCommit: [
    "accepted owner wait / R / send / Codex cold / business-commit",
    "markBusinessDispatch(receiver 0) setDelivering(0 1 2) writeAdmission(2) applyManagedEffect(1) " +
      "businessDispatch(1) acknowledgeDispatchedManagedCommand(3) stageEffectPermission(1) " +
      "assertEffectSources(0)",
  ],
  RWaitBusinessWire: ["accepted owner wait / R / send / Codex cold / business-wire", codexPipe],
  LStopSource: ["terminal / L / stop / Worker / ingress", "prepareWorkerStop(1 2 4)"],
  LStopFollowerSelection: [
    "terminal / L / stop / Codex follower / target-selection",
    "captureCodexFollowerStop(0 1) control(receiver 3 4) captureFollowerTarget(0 1) " +
      "return(argument,generation argument,turnId) return(argument) delegatedWorkerControlOptions(0 1) " +
      "return(argument,codexFollowerSelection) control(receiver 3 4) " +
      "codexFollowerSelectionSource(0 1 2) followerTarget(0 1 2) state.settingsWriteScope(operator right)",
  ],
  LStopFollowerWire: [
    "terminal / L / stop / Codex follower / wire",
    "codexFollowerControl(6) mutate(4) mutate(4) request(receiver 2 5,callee 5,0) write(2) " +
      "seal(receiver 0,bytes 1) enter(receiver 0) assertEffectSources(0)",
  ],
  PersonalStopRoute: ["person / independent / stop / Worker / wire", "control(receiver 3 4)"],
  NativeUnprotectedModelWrite: [
    "person/system / independent / native control / Codex App Server / wire",
    "request(4 5)",
  ],
  FollowerDiscoveryReply: [
    "protocol / independent / discovery reply / Codex follower / wire",
    "write(0,type 0,requestId 2)",
  ],
};

const trackedCalls = new Map([
  ["message-lead-reports.ts", ["control"]],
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
  ["agents/claude/claude-managed-stop.ts", ["claudeInputWrite", "terminate", "issueProcessStop"]],
  ["agents/claude/claude-managed-runner.ts", ["terminate"]],
  ["agents/claude/claude-runner-spawn.ts", ["handoff", "kill"]],
  ["agents/claude/claude-runner-supervisor.ts", ["handoff", "terminateAndConfirm", "send"]],
  [
    "mac-owned-process-tree.ts",
    ["handoff", "kill", "freeze", "signal", "signalProcess", "bindProcessStop"],
  ],
  ["native-process.ts", ["handoff", "terminate", "terminateJob", "bindProcessStop"]],
  [
    "agents/dsh/dsh-bridge.ts",
    [
      "offerDshCommands",
      "offerDshIdleAdmission",
      "observeWriter",
      "capture",
      "captureCommand",
      "command",
      "waitForDshCommand",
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
      "captureSerialQueueReportEffect",
      "combineEffectSources",
    ],
  ],
  ["sessions/serial-queue-reservation.ts", ["captureQueuedWorkerEffect", "withEffectPreparation"]],
  ["sessions/serial-session-queue.ts", ["captureDshQueuedEffect", "observeControlClaim"]],
  ["sessions/serial-provider-dispatch.ts", ["dispatch", "control", "runWithAcpWriteAuthority"]],
  ["sessions/acp-dispatch-routing.ts", ["runWithAcpWriteAuthority", "requireAcpSource"]],
  ["agents/acp/write-authority.ts", ["combineEffectSources", "includesEffectSource"]],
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
  ["agents/antigravity/antigravity-acp.ts", ["write", "acpWriteSource"]],
  ["agents/antigravity/shared-process.ts", ["cancel"]],
  ["agents/devin/devin-managed-runner.ts", ["cancel"]],
  ["agents/devin/session-provider.ts", ["stop"]],
  ["agents/codex/follower-approval-selection.ts", ["stableJson"]],
  ["sessions/follower-approval-selection.ts", ["stableJson"]],
  [
    "orchestration/codex-worker-entry-refusal.ts",
    ["finishControlReceiptInTransaction", "commitReadDeliveryFacts"],
  ],
  ["web-read.ts", ["dispatchSerialProvider", "dispatchAcpDecision", "runAcpDecision"]],
  [
    "index.ts",
    [
      "delegatedWorkerControlOptions",
      "auditApprovalDecision",
      "cancelDeferredCodexSend",
      "nativeWorker",
      "orchestrationRequest",
    ],
  ],
  ["managed-ledger.ts", ["dispatchManagedCommandInTransaction", "verifyAuthority"]],
  [
    "agents/antigravity/session-control-executor.ts",
    ["dispatchManagedCommand", "commitAcpDispatch", "stop"],
  ],
]);
const effectPortOwners = new Set([
  "agents/acp/frame-write.ts",
  "agents/claude/claude-bridge-input-receipts.ts",
  "agents/claude/claude-send-trace.ts",
  "agents/codex/codex-app-server.ts",
  "agents/codex/codex-follower-connection.ts",
  "agents/dsh/dsh-command-delivery.ts",
  "agents/dsh/dsh-idle-admission.ts",
  "native-process.ts",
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
  ["message-lead-reports.ts#control", ["checkTransferredReport"]],
  ["agents/claude/claude-managed-read.ts#stop", ["controlImpl"]],
  [
    "agents/claude/claude-managed-runner.ts#terminate",
    ["terminate", "terminateWorker", "stopActiveProcess", "shutdown"],
  ],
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
      !(effectPortOwners.has(file) && ["createEffectPort", "seal", "enter"].includes(method)) &&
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
      handoff: !physical
        ? null
        : proof
          ? callName(proof)
          : file === "agents/acp/frame-write.ts" && owner() === "writeAcpFrame"
            ? "writeAcpFrame"
            : null,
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

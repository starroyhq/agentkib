import {
  backendTransitionFiles,
  callName,
  importedNames,
  parseSync,
  readBackendTransitionFile,
  unwrap,
  walk,
} from "./transition-write-port-inventory.mjs";

const claude = "agents/claude/";
const send = claude + "claude-send-trace.ts";
const poll = claude + "claude-bridge-input-receipts.ts";
const runner = claude + "claude-managed-runner.ts";
const schedule = claude + "claude-schedule-handoff.ts";
const hostState = claude + "claude-host-state.ts";
const managed = claude + "claude-managed-read.ts";
const bridge = claude + "claude-bridge.ts";
const stop = claude + "claude-managed-stop.ts";
const provider = claude + "session-provider.ts";
const unix = claude + "claude-runner-spawn.ts";
const supervisor = claude + "claude-runner-supervisor.ts";
const supervisorEntry = claude + "claude-runner-supervisor-entry.ts";
const authority = "orchestration/worker-effect.ts";
const mac = "mac-owned-process-tree.ts";
const native = "native-process.ts";

const slot = (name, file, callee, args, context = undefined) => ({
  name,
  file,
  callee,
  args,
  context,
});

// Keep the count independent of the registry so deleting a row cannot remove its obligation.
const expectedTransferCount = 63;
export const claudeEffectTransferSlots = Object.freeze([
  slot(
    "delegated request captures source",
    "index.ts",
    "this.#claudeSessionProvider!.nativeWorker",
    ["claudeWorkerControlInput(value)", "beforeDispatch"],
  ),
  slot("provider attaches source", provider, "claudeWorkerDispatchInput", ["value", "source"]),
  slot("stdin attaches initialized child", runner, "sendTrace.bindClaudeStdin", ["child.stdin"]),
  slot("stdin forwards initial source", runner, "sendTrace.claudeInputWrite", [
    "beforeDispatch",
    "source",
    null,
  ]),
  slot("stdin forwards steering source", runner, "sendTrace.claudeInputWrite", [
    "prepare",
    "source",
    null,
  ]),
  slot("stdin forwards interaction source", runner, "sendTrace.claudeInputWrite", [
    "beforeDispatch",
    "authority",
    null,
  ]),
  slot("stdin forwards interrupt source", stop, "claudeInputWrite", [
    "prepare",
    "source",
    "startedInterrupt",
  ]),
  slot("stdin resolves original captured input", runner, "sendTrace.prepareClaudeInput", [
    "pending ?? beforeWrite",
    "submitsUserMessage",
  ]),
  slot("stdin physical target and captured input", runner, "sendTrace.writeClaudeStdin", [
    "stdin",
    "data",
    "submitsUserMessage",
    "write",
    "current",
  ]),
  slot("stdin forwards captured input to bound writer", send, "write", [
    "data",
    "boundary",
    "ownsProcess",
  ]),
  slot("stdin seals the original source and live target", send, "port.seal", [
    "{ data, action }",
    "action?.source ? [action.source, target] : [target]",
  ]),
  slot(
    "stdin stores the physical adapter behind its opaque handle",
    send,
    "stdinWriters.set",
    ["sink", null],
    "bindClaudeStdin",
  ),
  slot(
    "stdin unwraps only a recognized transport owner",
    send,
    "stdinWriters.get",
    ["sink"],
    "writeClaudeStdin",
  ),
  slot("stdin enters only its sealed write", send, "port.enter", ["ticket"], "bindClaudeStdin"),
  slot("poll captures pending command with worker source", bridge, "pendingClaudeBridgeCommand", [
    "{ command, requestId, deviceId, receipt, ...worker, resolve, timer }",
  ]),
  slot("poll forwards current receiving lease", bridge, "offerClaudeBridgeCommand", [
    "pending",
    "connection",
    "response",
    "offered",
    "currentLease",
    null,
    null,
  ]),
  slot("poll records dispatch with original source", poll, "pending.receipt.dispatch", ["source"]),
  slot(
    "poll forwards original pending identity and connection",
    poll,
    "writeClaudePoll",
    [
      "response",
      null,
      "(clock) => connection.pending === pending && !pending.delivered && current(clock)",
    ],
    "offerClaudeBridgeCommand",
  ),
  slot(
    "poll seals captured source and receiving lease",
    poll,
    "port.seal",
    ["body", "source ? [source, target] : [target]"],
    "writeClaudePoll",
  ),
  slot("poll enters only its sealed response", poll, "port.enter", ["ticket"], "writeClaudePoll"),
  slot("restart captures original request source", managed, "reserveClaudeRestartHandoff", [
    "source",
  ]),
  slot("restart sends captured request to running owner", managed, "runner.restartForDelegation", [
    "snapshot.revision",
    "dispatch",
    "stop.handoff",
  ]),
  slot(
    "restart idle retirement keeps captured source",
    runner,
    "this.retireIfInactive",
    ["false", "undefined", "handoff"],
    "restartForDelegation",
  ),
  slot(
    "restart running retirement keeps captured source",
    runner,
    "this.#stopActiveProcess",
    ["false", "handoff"],
    "restartForDelegation",
  ),
  slot(
    "restart idle shutdown keeps captured source",
    runner,
    "this.shutdown",
    ["handoff"],
    "retireIfInactive",
  ),
  slot(
    "restart guarded shutdown keeps captured source",
    runner,
    "this.#terminate",
    ["handoff"],
    "shutdown",
  ),
  slot(
    "restart guarded stop keeps captured source",
    runner,
    "this.#terminate",
    ["handoff"],
    "#stopActiveProcess",
  ),
  slot(
    "restart issues one process grant",
    stop,
    "issueProcessStop",
    ["source"],
    "reserveClaudeRestartHandoff",
  ),
  slot(
    "stop takes original source and receipt preparation",
    stop,
    "issueProcessStop",
    ["source", "prepare"],
    "stopClaudeManagedTurn",
  ),
  slot("stop supplies the captured termination grant", stop, "options.terminate", ["termination"]),
  slot(
    "stop forwards the exact permit to runner cleanup",
    runner,
    "this.#terminate",
    ["handoff"],
    "stop",
  ),
  slot(
    "runner forwards a captured permit",
    runner,
    "this.#terminateWorker",
    ["handoff"],
    "#terminate",
  ),
  slot("owned process receives only bound grant or explicit cleanup", runner, "tree.terminate", [
    "child",
    'handoff ? bindProcessStop(handoff, tree, owned, start) : "cleanup"',
  ]),
  slot(
    "Mac signal uses grant for first signal only",
    mac,
    "signal",
    ["identity", "name", 'first ? stop : "cleanup"', "this"],
    "terminate",
  ),
  slot(
    "Mac signal passes verified target and owner",
    mac,
    "signalProcess",
    ["stop", "owner", "{ identity, name }", null],
    "signal",
  ),
  slot(
    "Unix signal passes verified target and owner",
    unix,
    "terminate",
    ["stop", "this", "this.processGroupId", null],
    "terminate",
  ),
  slot("Linux supervisor passes exact owner to IPC", supervisor, "terminateSupervisor", [
    "stop",
    "this",
    '"terminate"',
    null,
  ]),
  slot(
    "Windows supervisor passes exact owner to job",
    supervisor,
    "job.terminateWorkerAndConfirm",
    ["stop", "this"],
  ),
  slot("process seals original source, bound owner and physical target", native, "port.seal", [
    "{ input, captured }",
    "captured ? [captured.action.check, captured.target, owned, available] : [owned]",
  ]),
  slot("process enters only its sealed writer", native, "port.enter", ["ticket"]),
  slot(
    "hard-bound runner process grant",
    runner,
    "bindProcessStop",
    ["handoff", "tree", "owned", "start"],
    "#terminateWorker",
  ),
  slot(
    "process grant is bound to original and current tree",
    runner,
    "=owned",
    ["() => this.#child === child && this.#tree === tree"],
    "#terminateWorker",
  ),
  slot(
    "stdin keeps the original child at effect entry",
    runner,
    "=current",
    ["() => child === this.#child && stdin === this.#stdin && !this.#closed"],
    "#write",
  ),
  slot("stdin records captured source before selection", send, "inputs.set", [
    "boundary",
    "{ prepare, source, started, entered: false }",
  ]),
  slot(
    "pending command captures source in private registry",
    poll,
    "=offer",
    ["{ entered: false, source: command.beforeDispatch }"],
    "pendingClaudeBridgeCommand",
  ),
  slot("pending command registers exact object", poll, "commandOffers.set", ["pending", "offer"]),
  slot(
    "poll retrieves the exact private offer",
    poll,
    "=offer",
    ["pending && commandOffers.get(pending)"],
    "writeClaudePoll",
  ),
  slot(
    "poll checks the source stored with that offer",
    poll,
    "=source",
    ["offer?.source"],
    "writeClaudePoll",
  ),
  slot("process grant preserves original check", native, "processActions.set", [
    "permit",
    "{ check: prepare ? withEffectPreparation(prepare, source) : source, bound: false, entered: false, refused: false }",
  ]),
  slot(
    "Windows job forwards the original bound owner",
    native,
    "terminateAndConfirm",
    ["stop", "owner", "() => this.close()"],
    "terminateWorkerAndConfirm",
  ),
  slot(
    "retained attempt captures the scheduled row",
    managed,
    "claimClaudeScheduledWork",
    ["this.#hostState", "record", "value"],
    "#schedule",
  ),
  slot(
    "retained claim opens exact queue item",
    schedule,
    "host.claimWith",
    ["id", "itemId", "deviceId", null],
    "claimClaudeScheduledWork",
  ),
  slot(
    "retained claim gives the selected row and transaction",
    hostState,
    "capture",
    ["structuredClone(item)", "database"],
    "claimWith",
  ),
  slot(
    "retained effect uses the selected row before claim commit",
    schedule,
    "captureClaudeScheduledWork",
    ["host.dataDir", "id", "workspaceId", "item", "() => host.peek(id)", "database"],
    "claimClaudeScheduledWork",
  ),
  slot(
    "retained effect captures original assignment",
    schedule,
    "captureQueuedWorkerEffect",
    ["dataDir", "owner.leadId", "owner.laneId"],
    "captureClaudeScheduledWork",
  ),
  slot(
    "retained review captures its own assignment permission",
    schedule,
    "captureQueuedReviewEffect",
    ["dataDir", "owner.leadId", "owner.laneId"],
    "captureClaudeScheduledWork",
  ),
  slot(
    "retained review binds the review authority generation",
    authority,
    "capture",
    ["dataDir", "leadId", "laneId", '"review"'],
    "captureQueuedReviewEffect",
  ),
  slot(
    "review validity changes publish to the retained generation",
    authority,
    "changed.push",
    ["epochs.review"],
    "stageWorkerAuthorityChange",
  ),
  slot(
    "retained permit stores the captured source",
    managed,
    "=permit",
    [
      "{ source, loginGeneration, sessionId: id, generation, item, expiresAt, revision: Number(latest.revision), turnId: latest.turnId }",
    ],
    "#schedule",
  ),
  slot(
    "retained permit keeps original attempt and current checks",
    managed,
    "schedulePermitSource",
    ["permit", null, null],
    "#schedule",
  ),
  slot(
    "retained permit combines source and exact target",
    schedule,
    "combineEffectSources",
    ["retained.source", "target"],
    "schedulePermitSource",
  ),
  slot(
    "retained attempt forwards its source to send",
    managed,
    "claudeScheduledSend",
    ["value", "this.bootId", "permit", "source"],
    "#schedule",
  ),
  slot(
    "retained send attaches its source",
    schedule,
    "claudeWorkerDispatchInput",
    [null, "source"],
    "claudeScheduledSend",
  ),
]);

const expectedPhysicalCount = 17;
const physical = [
  slot("physical stdin", send, "stdin.write", ["data", null], "port"),
  slot("physical HTTP command offer", poll, "response.end", ["body"], "port"),
  slot("ordinary bridge reply", bridge, "response.end", ["JSON.stringify(value)"], "reply"),
  slot("goal report empty reply", claude + "claude-goal-report.ts", "response.end", []),
  slot("macOS signal", mac, "process.kill", ["identity.pid", "name"], "signalProcess"),
  slot("Unix fallback group signal", unix, "process.kill", ["-target", '"SIGKILL"'], "terminate"),
  slot("Unix fallback CLI signal", unix, "child.kill", ['"SIGKILL"'], "terminate"),
  slot(
    "supervisor terminate request",
    supervisor,
    "child.send",
    ["command", null],
    "terminateSupervisor",
  ),
  slot("supervisor launch request", supervisor, "child.send", ["message", null], "sendLaunch"),
  slot(
    "supervisor failed spawn cleanup",
    supervisor,
    "child.kill",
    ['"SIGKILL"'],
    "spawnClaudeSupervisor",
  ),
  slot("supervisor CLI cleanup", supervisorEntry, "child.kill", ['"SIGKILL"'], "stop"),
  slot(
    "runner failed spawn group cleanup",
    runner,
    "process.kill",
    ["-child.pid", '"SIGKILL"'],
    "#start",
  ),
  slot("runner failed spawn CLI cleanup", runner, "child.kill", ['"SIGKILL"'], "#start"),
  slot("Windows job termination", native, "api.terminate", ["job", "exitCode"], "terminateJob"),
  slot("Windows job independent close cleanup", native, "api.terminate", ["job", "1"], "terminate"),
  slot(
    "Linux descendant cleanup",
    claude + "claude-linux-worker.ts",
    "process.kill",
    ["pid", '"SIGKILL"'],
    "signalAdoptedChildren",
  ),
  slot(
    "isolated usage query PTY",
    claude + "claude-quota-reader.ts",
    "stdin.write",
    [null],
    "readUsage",
  ),
];

const physicalNames = new Set([
  "stdin.write",
  "response.end",
  "process.kill",
  "child.kill",
  "child.send",
  "api.terminate",
]);
const restrictedImports = new Set([
  "issueProcessStop",
  "bindProcessStop",
  "createNativeProcessStopPort",
  "bindClaudeStdin",
]);
const factoryOwners = new Map([
  [mac, ["signalProcess"]],
  [unix, ["terminate"]],
  [supervisor, ["terminateSupervisor"]],
  [native, ["terminateJob"]],
]);
const normalized = (value) => value?.replace(/\s+/gu, "").replace(/,([)\]}])/gu, "$1");

function scopeNames(ancestors) {
  return ancestors.flatMap((node) => {
    if (node.type === "FunctionDeclaration" || node.type === "VariableDeclarator")
      return node.id?.name ?? [];
    if (node.type === "MethodDefinition" || node.type === "Property")
      return node.key?.type === "PrivateIdentifier"
        ? `#${node.key.name}`
        : (node.key?.name ?? node.key?.value ?? []);
    return [];
  });
}

export function auditClaudePhysicalBoundary({
  files = backendTransitionFiles(),
  read = readBackendTransitionFile,
  transferSlots = claudeEffectTransferSlots,
  physicalSlots = physical,
} = {}) {
  const expected = [...transferSlots, ...physicalSlots];
  const count = new Map();
  const unexpected = [];
  const portOwners = new Map();
  for (const file of files) {
    const code = read(file);
    const claudePort = file.startsWith(claude) || file === mac || file === native;
    const fileSlots = expected.filter((entry) => entry.file === file);
    if (
      !claudePort &&
      !fileSlots.length &&
      !/issueProcessStop|bindProcessStop|createNativeProcessStopPort|bindClaudeStdin/u.test(code)
    )
      continue;
    const { program, errors } = parseSync(file, code);
    if (errors.length) throw new Error(`${file}: ${errors[0].message}`);
    const imports = importedNames(program);
    const snippet = (node) => node && normalized(code.slice(node.start, node.end));
    walk(program, (node, ancestors) => {
      const parent = ancestors.at(-1);
      if (node.type === "Identifier" && restrictedImports.has(imports.get(node.name))) {
        if (
          parent?.type !== "ImportSpecifier" &&
          !(parent?.type === "CallExpression" && parent.callee === node)
        )
          unexpected.push(`${file}: escaped transport capability ${node.name}`);
      }
      if (
        node.type === "MemberExpression" &&
        claudePort &&
        physicalNames.has(snippet(node)) &&
        !(parent?.type === "CallExpression" && parent.callee === node)
      )
        unexpected.push(`${file}: escaped physical writer ${snippet(node)}`);
      if (node.type !== "CallExpression" && node.type !== "VariableDeclarator") return;
      const call = node.type === "CallExpression";
      const callee = call ? snippet(node.callee) : `=${node.id?.name}`;
      const args = call ? node.arguments : [node.init];
      const owner = scopeNames(ancestors);
      const name = call ? (imports.get(callName(node)) ?? callName(node)) : undefined;
      const matches = fileSlots.filter(
        (entry) =>
          callee === normalized(entry.callee) &&
          (!entry.context || owner.includes(entry.context)) &&
          args.length === entry.args.length &&
          entry.args.every(
            (value, index) => value === null || normalized(value) === snippet(args[index]),
          ),
      );
      for (const entry of matches) count.set(entry.name, (count.get(entry.name) ?? 0) + 1);
      if (name === "createNativeProcessStopPort") {
        const scope = factoryOwners.get(file)?.find((scope) => owner.includes(scope));
        const key = `${file}#${scope}`;
        portOwners.set(key, (portOwners.get(key) ?? 0) + 1);
        if (!scope) unexpected.push(`${file}: unexpected process writer factory`);
      }
      if (["issueProcessStop", "bindProcessStop"].includes(name) && !matches.length)
        unexpected.push(`${file}: unexpected process grant operation ${name}`);
      if (!claudePort || !physicalNames.has(callee)) return;
      if (
        matches.some(
          (entry) =>
            entry.name === "physical stdin" || entry.name === "physical HTTP command offer",
        )
      ) {
        if (
          !ancestors.some(
            (frame) => frame.type === "CallExpression" && callName(frame) === "createEffectPort",
          )
        )
          unexpected.push(`${file}: raw transport outside its ticket writer`);
      }
      if (matches.length) return;
      unexpected.push(`${file}: unexpected physical writer ${callee} at ${owner.join("/")}`);
    });
  }
  return {
    missing: expected.filter((entry) => !count.has(entry.name)).map((entry) => entry.name),
    duplicate: Array.from(count)
      .filter(([, instances]) => instances > 1)
      .map(([name]) => name),
    unexpected: [
      ...unexpected,
      ...Array.from(factoryOwners).flatMap(([file, expectedOwners]) =>
        expectedOwners
          .map((scope) => `${file}#${scope}`)
          .filter((key) => portOwners.get(key) !== 1),
      ),
    ],
    invalidRegistry: [
      ...(transferSlots.length === expectedTransferCount
        ? []
        : [`transfer slots: ${transferSlots.length}`]),
      ...(physicalSlots.length === expectedPhysicalCount
        ? []
        : [`physical slots: ${physicalSlots.length}`]),
      ...(new Set(expected.map(({ name }) => name)).size === expected.length
        ? []
        : ["duplicate slot names"]),
    ],
    transfers: transferSlots.length,
    physical: physicalSlots.length,
  };
}

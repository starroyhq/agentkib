// Bind concrete passing tests to the physical phase they observe. Collection is
// separate from running them against the production routes and their controls.
const cases = (file, obligation, stage, caption, timings, platform) =>
  timings.map(([timing, verdict]) => ({
    file,
    obligation,
    stage,
    title: caption.replace("%s", timing),
    verdict,
    ...(platform ? { platform } : {}),
  }));

const integration = "claude-web-backend-integration.test.ts";
const dsh = "dsh-bridge.test.ts";
const cancelled = "codex-auto-continue.test.ts";
const follower = "codex-quit-work.test.ts";
const steady = ["same turn", "allow"];
const nativeWindow = "handoff";

export const workerEffectWitnesses = [
  ...cases(
    integration,
    "RDshOrdinaryReport",
    "original report source",
    "DSH ordinary Lead report idle admission (%s)",
    [
      ["steady", "allow"],
      ["paused before poll", "withhold"],
      ["paused and resumed after prepare", "withhold"],
      ["paused", "withhold"],
      ["paused and resumed", "withhold"],
      ["after", "settle"],
      ["followup unconfirmed", "settle"],
      ["report proof lost before prepare", "withhold"],
      ["legacy report marker without origin", "withhold"],
      ["source removed before admission", "withhold"],
      ["source removed after final report read", "withhold"],
      ["source removed after handoff", "settle"],
    ],
    "darwin",
  ),
  ...cases(
    cancelled,
    "RCodexNativeQueue",
    "original attempt continuity",
    "preserves a Codex native queue attempt across the add reply (%s)",
    [
      ["continuous authorization", "allow"],
      ["pause", "withhold"],
      ["pause then resume", "withhold"],
      ["pause then resume at start handoff", "withhold"],
      ["pause then resume before dispatch", "withhold"],
      ["pause after start", "settle"],
      ["unconfirmed withdrawal", "withhold"],
    ],
  ),
  ...cases(
    "antigravity-shared-worker-host.test.ts",
    "RAgyReportWire",
    "final-frame",
    "rechecks an AGY queued report at its actual ACP handoff (%s)",
    [
      ["unchanged", "allow"],
      ["pause", "withhold"],
      ["pause then resume", "withhold"],
      ["missing custody", "withhold"],
      ["pause after handoff", "settle"],
      ["lost write acknowledgement", "settle"],
    ],
    "darwin",
  ),
  ...cases(
    integration,
    "LRestartDevinCancel",
    "cancel-wire",
    "checks a delegated Devin restart at its native cancellation (%s)",
    [
      ["35,000 ms after commit", "allow"],
      ["35,001 ms after commit", "withhold"],
      ["paused after commit", "withhold"],
      ["pause and resume after commit", "withhold"],
      ["expires after the native cancel", "settle"],
      ["registry omits the restart grant", "withhold"],
    ],
    "darwin",
  ),
  ...cases(
    "session-baseline/antigravity.test.ts",
    "LRestartAgyClose",
    "close-wire",
    "checks shared AGY restart at each physical handoff (%s)",
    [
      ["at lease boundary", "allow"],
      ["lease expires after commit", "withhold"],
      ["pause after commit", "withhold"],
      ["pause and resume after commit", "withhold"],
      ["registry does not forward the permit", "withhold"],
    ],
    "darwin",
  ),
  ...cases(
    "session-baseline/antigravity.test.ts",
    "LRestartAgyResume",
    "resume-wire",
    "checks shared AGY restart at each physical handoff (%s)",
    [
      ["another Lead pauses", "allow"],
      ["pause after native close", "withhold"],
    ],
    "darwin",
  ),
  ...cases(
    "session-baseline/antigravity.test.ts",
    "LRestartAgyRestore",
    "restore-wire",
    "checks shared AGY restart at each physical handoff (%s)",
    [
      ["restore original settings after resume", "allow"],
      ["pause before restoring settings", "withhold"],
    ],
    "darwin",
  ),
  ...cases(
    follower,
    "RWaitDrain",
    "attachment-and-business",
    "uses its own permission to drain an accepted Worker owner wait (%s)",
    [
      ["never", "allow"],
      ["account read", "withhold"],
      ["attachment commit", "withhold"],
      ["before business mark", "withhold"],
      ["business commit", "withhold"],
      ["pause and resume at business commit", "withhold"],
      ["during final target read", "withhold"],
      ["pause and resume at final target read", "withhold"],
      ["pause and resume during final wait read", "withhold"],
      ["target changed during final read", "withhold"],
      ["native input", "settle"],
    ],
    "darwin",
  ),
  ...cases(
    follower,
    "RWaitDrain",
    "original-and-attempt-settlement",
    "keeps the original and attempt receipts consistent after a Worker owner wait (%s)",
    [
      ["accepted", "settle"],
      ["not-dispatched", "settle"],
      ["unknown", "settle"],
    ],
    "darwin",
  ),
  ...cases(
    integration,
    "LRestartClaude",
    "process-signal",
    "checks delegated Claude restart at the first process signal (%s)",
    [
      ["running, valid", "allow"],
      ["running, at lease boundary", "allow"],
      ["running, expires before first signal", "withhold"],
      ["running, expires after first signal", "settle"],
      ["idle, valid", "allow"],
      ["idle, expires before first signal", "withhold"],
    ],
    "darwin",
  ),
  ...cases(
    cancelled,
    "LRestart",
    "first-change-and-handoff",
    "R17 restart keeps MCP evidence through native stdio (%s)",
    [
      ["cancel preflight", "withhold"],
      ["cancel before commit", "withhold"],
      ["cancel before interrupt write", "withhold"],
      ["cancel after interrupt", "settle"],
      ["cancel before resume write", "withhold"],
      ["cancel after resume", "settle"],
      ["valid", "allow"],
    ],
    ["darwin", "linux"],
  ),
  ...cases(
    follower,
    "LStopFollowerOriginal",
    "target-selection-and-handoff",
    "keeps the first Codex follower selection for Worker stop (%s)",
    [
      ["stable", "allow"],
      ["new connection", "withhold"],
      ["new owner", "withhold"],
      ["before selection", "allow"],
      ["reselected before dispatch", "withhold"],
      ["disconnected after dispatch", "withhold"],
      ["person after pause", "allow"],
      ["missing follower source", "withhold"],
    ],
    "darwin",
  ),
  ...cases(
    follower,
    "LStopFirst",
    "first-change",
    "keeps an accepted owner wait when the terminal Worker stop expires %s",
    [["before delete", "withhold"]],
    "darwin",
  ),
  ...cases(
    follower,
    "LStopCommit",
    "root-commit",
    "keeps an accepted owner wait when the terminal Worker stop expires %s",
    [["after delete", "withhold"]],
    "darwin",
  ),
  ...cases(
    cancelled,
    "LStopFirst",
    "first-change",
    "uses this Worker stop's permission at Codex owner-wait cancellation (%s)",
    [
      ["before change", "withhold"],
      ["valid", "allow"],
    ],
  ),
  ...cases(
    cancelled,
    "LStopCommit",
    "root-commit",
    "uses this Worker stop's permission at Codex owner-wait cancellation (%s)",
    [
      ["root commit", "withhold"],
      ["panel", "allow"],
    ],
  ),
  ...cases(
    cancelled,
    "LStopDismiss",
    "root-commit",
    "uses this Worker stop's permission at Codex owner-wait cancellation (%s)",
    [
      ["before dismiss", "withhold"],
      ["valid dismiss", "allow"],
    ],
  ),
  ...cases(
    cancelled,
    "LStopCodexStdin",
    nativeWindow,
    "uses this Worker stop's permission at the Codex App Server interrupt (%s)",
    [
      ["before stdin", "withhold"],
      ["after stdin", "settle"],
      ["valid", "allow"],
      ["panel", "allow"],
      ["missing handoff source", "withhold"],
      ["unrelated handoff source", "withhold"],
    ],
  ),
  ...cases(
    cancelled,
    "LAttachCold",
    "root-commit",
    "applies the original Worker permission at cold Codex attachment (%s)",
    [
      ["before attachment commit", "withhold"],
      ["before business commit", "withhold"],
      ["valid", "allow"],
    ],
  ),
  ...cases(
    cancelled,
    "LAttachCold",
    nativeWindow,
    "applies the original Worker permission at cold Codex attachment (%s)",
    [
      ["after attachment commit", "withhold"],
      ["after business commit", "withhold"],
      ["after attachment write", "settle"],
    ],
  ),
  ...cases(
    follower,
    "LStopCodexFollower",
    nativeWindow,
    "rechecks terminal authority at the Codex follower stop wire after dispatch commits at age %s",
    [
      ["35000", "allow"],
      ["35001", "withhold"],
      ["expires after handoff", "settle"],
    ],
    "darwin",
  ),
  ...cases(
    integration,
    "LStopDsh",
    nativeWindow,
    "checks a delegated DSH stop at the command batch handoff (%s)",
    [
      ["valid at offer", "allow"],
      ["expires at handoff", "withhold"],
      ["turn replaced before offer", "withhold"],
      ["expires after handoff", "settle"],
    ],
    "darwin",
  ),
  ...cases(
    integration,
    "LStopClaudeTerminal",
    nativeWindow,
    "checks a delegated Claude terminal stop at its actual offer (%s)",
    [
      ["valid at offer", "allow"],
      ["expires at handoff", "withhold"],
      ["closes and reopens before offer", "withhold"],
      ["turn replaced before offer", "withhold"],
      ["expires after handoff", "settle"],
    ],
    "darwin",
  ),
  ...cases(
    integration,
    "LStopClaudeStdin",
    nativeWindow,
    "checks a delegated Claude managed interrupt at its physical handoff (%s)",
    [
      ["valid", "allow"],
      ["expires at handoff", "withhold"],
      ["expires after handoff", "settle"],
      ["unfinished after handoff", "settle"],
    ],
    "darwin",
  ),
  ...cases(
    integration,
    "LStopClaudeSignal",
    nativeWindow,
    "checks a delegated Claude managed process stop at its physical handoff (%s)",
    [
      ["valid", "allow"],
      ["expires at handoff", "withhold"],
    ],
    "darwin",
  ),
  ...[
    ["antigravity-shared-worker-host.test.ts", "LStopAgy", "an Antigravity"],
    ["devin-web-read.test.ts", "LStopDevin", "a Devin"],
  ].flatMap(([file, obligation, agent]) =>
    cases(
      file,
      obligation,
      nativeWindow,
      `guards ${agent} delegated stop at native handoff (%s)`,
      [
        ["valid at commit", "allow"],
        ["expires after commit", "withhold"],
        ["pause restored after commit", "withhold"],
        ["expires after native handoff", "settle"],
      ],
      "darwin",
    ),
  ),
  ...cases(cancelled, "L1a", "first-change", "%s", [
    ["does not accept an owner wait after the MCP caller abandons the task", "withhold"],
  ]),
  ...cases(
    cancelled,
    "L1b",
    "root-commit",
    "keeps a cancelled Worker send bound to its original receipt at the %s",
    [["root commit", "withhold"]],
  ),
  ...cases(
    cancelled,
    "L1c",
    "provider-entry",
    "keeps a cancelled Worker send bound to its original receipt at the %s",
    [["provider route", "withhold"]],
  ),
  ...cases(cancelled, "LReviewCreate", "review-first-change", "%s", [
    ["withholds a new Worker review when its caller has stopped waiting", "withhold"],
    ["retries the account read for an internally delivered review", "allow"],
  ]),
  ...cases(
    integration,
    "L5b",
    nativeWindow,
    "binds a DSH Worker steer to the originally selected running turn (%s)",
    [
      steady,
      ["ended", "withhold"],
      ["next turn", "withhold"],
      ["observed restart", "withhold"],
      ["ends after handoff", "settle"],
    ],
    "darwin",
  ),
  ...cases(
    integration,
    "L5c",
    nativeWindow,
    "keeps cold DSH Worker delivery on the original writer observation (%s)",
    [
      ["free", "allow"],
      ["held", "withhold"],
      ["observed release", "withhold"],
      ["held after handoff", "settle"],
    ],
    "darwin",
  ),
  ...cases(
    dsh,
    "L5c-personal",
    nativeWindow,
    "binds DSH transport to the selected controller (%s)",
    [
      ["cold send while held", "withhold"],
      ["cold send after observed release", "withhold"],
      ["cold send after summary-only release", "withhold"],
      ["cold send after unobserved release", "allow"],
    ],
    ["darwin", "linux"],
  ),
  ...cases(
    "claude-bridge.test.ts",
    "L5e",
    nativeWindow,
    "binds a queued Claude terminal steer to its selected turn (%s)",
    [
      steady,
      ["completed", "withhold"],
      ["next turn", "withhold"],
      ["same id after completion", "withhold"],
      ["after handoff", "settle"],
    ],
  ),
  ...cases(
    integration,
    "R6d",
    "idle-authorization",
    "binds each accepted DSH host queue drain to the current pause (%s)",
    [
      ["continuous drain", "allow"],
      ["pause before authorization", "withhold"],
      ["pause after mark", "withhold"],
      ["pause and resume after mark", "withhold"],
      ["pause after handoff", "settle"],
    ],
    "darwin",
  ),
  ...cases(
    integration,
    "R6c",
    "idle-command-handoff",
    "binds each accepted DSH host queue drain to the current pause (%s)",
    [["pause before take", "withhold"]],
    "darwin",
  ),
  ...cases("serial-session-queue.test.ts", "R6d", "pre-mark-refusal", "%s", [
    [
      "settles only the removed deepseek-harness delegation and card when registration is lost after prepare",
      "withhold",
    ],
  ]),
  ...cases(
    dsh,
    "R6c",
    "idle-command-handoff",
    "binds DSH transport to the selected controller (%s)",
    [["cold idle grant", "allow"]],
  ),
  ...cases(
    dsh,
    "R6d-personal",
    "idle-authorization",
    "binds DSH transport to the selected controller (%s)",
    [
      ["stable idle grant", "allow"],
      ["queue paused after idle mark", "withhold"],
      ["queue pause returned after idle mark", "withhold"],
    ],
  ),
  ...cases(
    follower,
    "D9f-command",
    nativeWindow,
    "keeps the original Codex follower command approval across audit: %s",
    [
      ["stable", "allow"],
      ["before selection", "allow"],
      ["new connection", "withhold"],
      ["new owner", "withhold"],
      ["new revision", "withhold"],
      ["changed content", "withhold"],
      ["after ledger dispatch", "withhold"],
      ["after handoff", "settle"],
    ],
    "darwin",
  ),
  ...cases(
    follower,
    "D9f-file-change",
    nativeWindow,
    "keeps the original Codex follower file-change approval across audit: %s",
    [
      ["stable", "allow"],
      ["new connection", "withhold"],
      ["changed content", "withhold"],
    ],
    "darwin",
  ),
  ...cases(
    "session-baseline/antigravity.test.ts",
    "main-lock-authority",
    "dispatch-mark",
    "rechecks released pending with %s",
    [
      ["intact before send (allowed true, dispatch lock true)", "allow"],
      ["disappears before send (allowed false, dispatch lock true)", "withhold"],
      ["intact before settings (allowed true, dispatch lock true)", "allow"],
      ["disappears before settings (allowed false, dispatch lock true)", "withhold"],
    ],
    "darwin",
  ),
];

export const workerEffectAnchors = workerEffectWitnesses.filter(
  ({ platform }) => !platform || [platform].flat().includes(process.platform),
);

const escape = (title) => title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const workerEffectTitlePattern = `(?:${workerEffectAnchors.map(({ title }) => escape(title)).join("|")})$`;

// Independently required ports. Replacing the reverse census cannot erase an
// obligation or let one declaration stand in for a different application phase.
const worker = "orchestration/worker-effect.ts";
const managedWrite = "managed/managed-write-epoch.ts";
const dshBridge = "agents/dsh/dsh-bridge.ts";
const dshContinuity = "agents/dsh/dsh-control-continuity.ts";
const dshDelivery = "agents/dsh/dsh-command-delivery.ts";
const dshIdle = "agents/dsh/dsh-idle-admission.ts";
const claudeBridge = "agents/claude/claude-bridge.ts";
const claudeReceipt = "agents/claude/claude-bridge-input-receipts.ts";
const codexProvider = "agents/codex/session-provider.ts";
const codexModelWrite = "agents/codex/codex-account-model-access.ts";
const codexAppServer = "agents/codex/codex-app-server.ts";
const codexAttachment = "agents/codex/codex-native-attachment.ts";

const codexStdin = [
  [codexModelWrite, "requestCodexModelWrite", "request", "session", [4, "source"]],
  [
    codexAppServer,
    "request",
    "write",
    "this",
    [1, "codexWorkerStopWriteSource(method, params, beforeWrite)"],
  ],
  [codexAppServer, "write", "enter", "this.#frames", [0, "ticket"]],
  [codexAppServer, "<module>", "write", "this.#child.stdin!"],
];

const followerDecision = [
  ["orchestration-service.ts", "approve", "captureCodexFollowerApproval"],
  ["orchestration-service.ts", "decide", "control"],
  ["index.ts", "control", "auditApprovalDecision"],
  ["index.ts", "control", "delegatedWorkerControlOptions"],
  [worker, "delegatedWorkerControlOptions", "return"],
  ["web-read.ts", "managedControl", "control", "this.#codex"],
  ["agents/codex/session-provider.ts", "codexControl", "codexFollowerSelectionSource"],
  ["agents/codex/codex-follower-connection.ts", "<module>", "write", "this.#socket"],
];

const dshColdDelivery = [
  [dshBridge, "control", "captureCommand"],
  [dshContinuity, "observeWriter", "invalidate", "tracked.coldWriter"],
  [dshDelivery, "offerDshCommands", "end", "response"],
];
const dshIdleDelivery = [
  ["sessions/serial-session-queue.ts", "schedule", "captureDshQueuedEffect"],
  ["sessions/serial-provider-dispatch.ts", "dispatchSerialProvider", "dispatch", "providers.dsh"],
  ["agents/dsh/dsh-host-queue.ts", "dispatch", "dispatchIdlePrompt", "this.bridge"],
  [dshBridge, "control", "DshIdleAdmission"],
  [dshIdle, "authorize", "assertEffectSources", null, [0, "checks"]],
  [dshIdle, "authorize", "enter", "port"],
  [dshIdle, "authorize", "end", "response"],
];

export const workerEffectPhases = {
  RWaitDrain: [
    ["agents/codex/owner-wait.ts", "tick", "captureQueuedWorkerEffect"],
    ["agents/codex/owner-wait.ts", "tick", "deliver", "this.deps"],
    [codexProvider, "attachManagedRunner", "requestCodexModelWrite", null, [7, "effectSource"]],
    [codexProvider, "codexControl", "businessDispatch", "attachment", [1, "writeSource"]],
    ...codexStdin,
  ],
  LRestart: [
    ["orchestration-service.ts", "call", "restart", "this", [2, "options.callerWait"]],
    ["orchestration-service.ts", "restart", "reserveWorkerRestart", "this.registry", [4, "source"]],
    [
      "orchestration-registry.ts",
      "reserveWorkerRestart",
      "stageEffectPermission",
      null,
      [1, "source"],
    ],
    [managedWrite, "tracked", "assertEffectSources"],
    ...codexStdin,
  ],
  LRestartClaude: [
    [
      "index.ts",
      "restart",
      "enterDelegatedWorker",
      null,
      [1, "() => claude.restartWorker(request, verify, source)"],
    ],
    [
      "agents/claude/claude-managed-runner.ts",
      "stopActiveProcess",
      "terminate",
      "this",
      [0, "handoff"],
    ],
    ["agents/claude/claude-managed-runner.ts", "shutdown", "terminate", "this", [0, "handoff"]],
    [
      "agents/claude/claude-managed-stop.ts",
      "reserveClaudeRestartHandoff",
      "issueProcessStop",
      null,
      [0, "source"],
    ],
  ],
  LStopFollowerOriginal: [
    ["orchestration-service.ts", "stopLane", "captureCodexFollowerStop", null, [1, "live"]],
    ["orchestration-service.ts", "stopLane", "control", "this.lanes", [4, "selection"]],
    [
      codexProvider,
      "codexControl",
      "codexFollowerSelectionSource",
      null,
      [0, "codexFollowerSelection"],
    ],
    ["agents/codex/codex-follower-connection.ts", "<module>", "write", "this.#socket"],
  ],
  LStopFirst: [
    ["orchestration-service.ts", "call", "stop", "this"],
    ["orchestration-service.ts", "stop", "stopLane", "this"],
    ["orchestration-service.ts", "stopLane", "prepareWorkerStop"],
    [worker, "prepareWorkerStop", "combineEffectSources"],
    ["orchestration-service.ts", "stopLane", "cancelDeferredCodexSend", "this.lanes"],
    ["index.ts", "cancelDeferredCodexSend", "cancelDeferredCodexSend"],
    ["agents/codex/session-provider.ts", "cancelDeferredCodexSend", "cancel", "this.#ownerWait"],
    ["agents/codex/owner-wait.ts", "cancel", "settle", "this"],
    ["agents/codex/owner-wait.ts", "settle", "applyManagedEffect"],
  ],
  LStopCommit: [
    ["agents/codex/owner-wait.ts", "settle", "applyManagedEffect"],
    [managedWrite, "tracked", "assertEffectSources"],
  ],
  LStopDismiss: [
    [
      "agents/codex/session-provider.ts",
      "cancelDeferredCodexSend",
      "dismissInterrupted",
      "this.#ownerWait",
    ],
    ["agents/codex/owner-wait.ts", "dismissInterrupted", "settle", "this"],
  ],
  LStopCodexStdin: [
    ["orchestration-service.ts", "stopLane", "control", "this.lanes", "source"],
    [codexProvider, "codexControl", "businessDispatch", "attachment", [1, "writeSource"]],
    [codexProvider, "codexControl", "requestCodexModelWrite", null, [7, "writeSource"]],
    ...codexStdin,
  ],
  LAttachFirst: [
    [codexProvider, "codexControl", "effectSource"],
    [codexProvider, "codexControl", "connectCodexForControl", "this", [9, "effectSource"]],
    [codexProvider, "connectCodexForControl", "dispatched", "attachment", [1, "effectSource"]],
    [codexAttachment, "dispatched", "stageEffectPermission", null, [1, "source"]],
    [
      codexAttachment,
      "dispatched",
      "updateCommandEvidencePreservingQueue",
      null,
      [3, '"prepared"'],
    ],
  ],
  LAttachCommit: [
    [codexAttachment, "dispatched", "dispatchManagedCommand", null, [2, "source"]],
    [
      "managed-ledger.ts",
      "dispatchManagedCommand",
      "dispatchManagedCommandInTransaction",
      null,
      [2, "source"],
    ],
    [managedWrite, "tracked", "assertEffectSources"],
  ],
  LAttachWire: [
    [codexProvider, "connectCodexForControl", "attachManagedRunner", "this"],
    [codexProvider, "attachManagedRunner", "requestCodexModelWrite", null, [7, "effectSource"]],
    ...codexStdin,
  ],
  LAttachBusinessCommit: [
    [codexProvider, "codexControl", "businessDispatch", "attachment", [1, "writeSource"]],
    [
      codexAttachment,
      "businessDispatch",
      "acknowledgeDispatchedManagedCommand",
      null,
      [3, "source"],
    ],
    [
      "managed-ledger.ts",
      "acknowledgeDispatchedManagedCommand",
      "stageEffectPermission",
      null,
      [1, "source"],
    ],
    [managedWrite, "tracked", "assertEffectSources"],
    ...codexStdin,
  ],
  CodexNativeReply: [
    [
      codexProvider,
      "codexControl",
      "requestCodexModelWrite",
      null,
      [6, "opensTurn ? codexOpeningReply(dispatchRunner.modelTurns, modelDispatch) : undefined"],
    ],
    [codexModelWrite, "requestCodexModelWrite", "request", "session", [5, "onResult"]],
    [codexAppServer, "request", "onResult", null, [0, "value.result"]],
  ],
  LStopCodexFollower: [
    ["agents/codex/session-provider.ts", "codexFollowerControl", "mutate", "follower.bridge"],
    ["agents/codex/codex-follower-connection.ts", "<module>", "write", "this.#socket"],
  ],
  LStopDsh: [
    [dshBridge, "control", "captureCommand"],
    [dshDelivery, "offerDshCommands", "end", "response"],
  ],
  LStopClaudeTerminal: [
    [claudeReceipt, "offerClaudeBridgeCommand", "source"],
    [claudeReceipt, "writeClaudePoll", "end", "response"],
  ],
  LStopClaudeStdin: [
    ["agents/claude/claude-managed-read.ts", "controlImpl", "stop", "runner"],
    ["agents/claude/claude-managed-stop.ts", "stopClaudeManagedTurn", "claudeInputWrite"],
  ],
  LStopClaudeSignal: [
    ["agents/claude/claude-managed-stop.ts", "stopClaudeManagedTurn", "issueProcessStop"],
    ["agents/claude/claude-managed-runner.ts", "terminateWorker", "terminate", "tree"],
    ["mac-owned-process-tree.ts", "terminate", "freeze", "this"],
    ["mac-owned-process-tree.ts", "signal", "signalProcess"],
    ["mac-owned-process-tree.ts", "<module>", "kill", "process"],
    ["agents/claude/claude-runner-spawn.ts", "terminate", "kill", "process", [0, "-target"]],
    ["agents/claude/claude-runner-supervisor.ts", "terminate", "terminateAndConfirm", "job"],
    ["native-process.ts", "terminateAndConfirm", "terminateJob"],
    ["native-process.ts", "createNativeProcessStopPort", "enter", "port", [0, "ticket"]],
  ],
  LStopAgy: [
    ["agents/antigravity/session-control-executor.ts", "executeControl", "stop", "record.runner"],
    ["agents/antigravity/shared-process.ts", "cancel", "cancel", "connection.client"],
    ["agents/antigravity/antigravity-acp.ts", "cancel", "write", "this", "source"],
    ["agents/acp/frame-write.ts", "createAcpFrameWriter", "write", "writer"],
  ],
  LStopDevin: [
    ["agents/devin/session-provider.ts", "executeControl", "stop", "record.runner"],
    ["agents/antigravity/antigravity-acp.ts", "cancel", "write", "this", "source"],
    ["agents/acp/frame-write.ts", "createAcpFrameWriter", "write", "writer"],
  ],
  L1a: [
    [worker, "workerEffectSource", "withEffectPreparation"],
    ["orchestration-service.ts", "send", "registerTask"],
    ["orchestration-turn-sources.ts", "rememberWorkerTask", "applyManagedEffect"],
  ],
  L1b: [[managedWrite, "tracked", "assertEffectSources"]],
  L1c: [["index.ts", "deferCodexSend", "enterDelegatedWorker"]],
  LReviewCreate: [
    ["orchestration-service.ts", "call", "tool", "this.#reviews"],
    ["worker-review/ledger.ts", "create", "stageEffectPermission"],
  ],
  L5b: [
    [dshBridge, "control", "captureCommand"],
    [dshContinuity, "observe", "invalidate", "tracked.turn"],
    [dshDelivery, "offerDshCommands", "end", "response"],
  ],
  L5c: dshColdDelivery,
  "L5c-personal": dshColdDelivery,
  L5e: [
    [claudeBridge, "control", "captureClaudeBridgeCommand"],
    [claudeBridge, "complete", "invalidate", "connection.steerTurn"],
    [claudeReceipt, "offerClaudeBridgeCommand", "dispatch", "pending.receipt"],
    [claudeReceipt, "writeClaudePoll", "end", "response"],
  ],
  R6c: [
    ["sessions/serial-session-queue.ts", "schedule", "captureDshQueuedEffect"],
    [dshBridge, "http", "offerDshCommands"],
    [dshDelivery, "offerDshCommands", "end", "response"],
  ],
  R6d: [
    ...dshIdleDelivery,
    ["sessions/dsh-queued-effect.ts", "captureDshQueuedEffect", "verifyBeforeMark"],
  ],
  "R6d-personal": dshIdleDelivery,
  "D9f-command": followerDecision,
  "D9f-file-change": followerDecision,
  "main-lock-authority": [
    ["agents/antigravity/session-control-executor.ts", "executeControl", "commitAcpDispatch"],
    ["managed-ledger.ts", "dispatchManagedCommand", "verifyAuthority"],
    ["managed-ledger.ts", "dispatchManagedCommand", "dispatchManagedCommandInTransaction"],
    ["agents/acp/frame-write.ts", "createAcpFrameWriter", "write", "writer"],
  ],
};

// The raw scan includes adjacent transports with no delegated Worker effect.
// These are classifications of recognized port owners, not broad exclusions
// from the exact-call census.
export const independentPhysicalPortOwners = new Map([
  ["agents/claude/claude-bridge.ts#http", "transport management and event replies"],
  [
    "agents/claude/claude-goal-report.ts#createClaudeGoalReportEndpoint",
    "end the goal report listener",
  ],
  ["agents/claude/claude-quota-reader.ts#input", "dedicated read-only quota probe child"],
  ["agents/codex/codex-app-server.ts#close", "close command stdin without sending a command"],
  ["agents/devin/devin-usage.ts#readDevinUsage", "dedicated read-only quota probe terminal"],
  ["agents/dsh/dsh-bridge.ts#http", "transport management and event replies"],
  ["agents/dsh/dsh-idle-admission.ts#offerDshIdleAdmission", "negative authorization response"],
  ["commands.ts#run", "generic child process invocation"],
  ["cursor-bridge.ts#hello", "Cursor bridge binding setup"],
  ["cursor-bridge.ts#call", "Cursor bridge action, not a supported delegated mode here"],
  ["local-runtime-service.ts#writeFrame", "runtime RPC wire response"],
  ["local-runtime-service.ts#dispatch", "runtime RPC responses and socket termination"],
  ["local-runtime-service.ts#handoff", "runtime handover response"],
  ["mcp-stdio-transport.ts#close", "close MCP transport"],
  ["mcp-stdio-transport.ts#send", "MCP request/response transport with its own caller state"],
  ["remote-gateways.ts#send", "remote gateway service control"],
  ["remote-gateways.ts#refreshOpenClaw", "remote gateway discovery"],
  ["remote-gateways.ts#openClawRpc", "OpenClaw RPC transport"],
  ["remote-gateways.ts#hermesRpc", "Hermes RPC transport"],
  ["remote-tls.ts#listenRemoteAgent", "close the remote RPC listener socket"],
  ["remote-tls.ts#writeFrame", "remote RPC request or response frame"],
]);

// These ports have a private writer and independent structural checks in the host audits.
export const licensedPhysicalPortOwners = new Set([
  "agents/acp/frame-write.ts#createAcpFrameWriter",
  "agents/claude/claude-bridge-input-receipts.ts#writeClaudePoll",
  "agents/claude/claude-send-trace.ts#bindClaudeStdin",
  "agents/codex/codex-app-server.ts#<module>",
  "agents/codex/codex-follower-connection.ts#<module>",
  "agents/dsh/dsh-command-delivery.ts#offerDshCommands",
  "agents/dsh/dsh-idle-admission.ts#authorize",
]);

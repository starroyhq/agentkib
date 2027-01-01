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

const followerDecision = [
  ["orchestration-service.ts", "approve", "captureCodexFollowerApproval"],
  ["orchestration-service.ts", "decide", "control"],
  ["index.ts", "control", "auditApprovalDecision"],
  ["index.ts", "control", "delegatedWorkerControlOptions"],
  [worker, "delegatedWorkerControlOptions", "return"],
  ["web-read.ts", "managedControl", "control", "this.#codex"],
  ["agents/codex/session-provider.ts", "codexControl", "codexFollowerApprovalSource"],
  ["agents/codex/codex-follower-connection.ts", "write", "write", "this.#socket"],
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
  [dshIdle, "authorize", "admit", "this"],
  [dshIdle, "authorize", "deliverEffect"],
  [dshIdle, "offerDshIdleAdmission", "admit"],
];

export const workerEffectPhases = {
  L1a: [
    [worker, "workerEffectSource", "withEffectPreparation"],
    ["orchestration-service.ts", "send", "registerTask"],
    ["orchestration-turn-sources.ts", "rememberWorkerTask", "applyManagedEffect"],
  ],
  L1b: [[managedWrite, "tracked", "assertEffectSources"]],
  L1c: [["index.ts", "deferCodexSend", "enterWorkerProvider"]],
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
  R6d: dshIdleDelivery,
  "R6d-personal": dshIdleDelivery,
  "D9f-command": followerDecision,
  "D9f-file-change": followerDecision,
  "main-lock-authority": [
    ["agents/antigravity/session-control-executor.ts", "executeControl", "commitAcpDispatch"],
    ["managed-ledger.ts", "dispatchManagedCommand", "verifyAuthority"],
    ["managed-ledger.ts", "dispatchManagedCommand", "dispatchManagedCommandInTransaction"],
    ["agents/acp/frame-write.ts", "writeAcpFrame", "write", "writer"],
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

import {
  REMOTE_ERROR_CODES,
  REMOTE_FEATURE_VERSIONS,
  type ProjectAgentRoleAvailability,
  type ProjectAgentRoleReason,
  type SessionControlAvailability,
  type SessionControlReason,
  type SessionControlRecovery,
  type SessionReconciliation,
  type SessionRecoveryAction,
  type SessionRecoverySignal,
  type SessionState,
  type SessionStateControls,
  type SessionStateExecution,
  type SessionStateRead,
  type SessionStateRole,
  type SessionStateTurn,
  type SessionUnknownCommandKind,
} from "@agentkib/runtime-protocol";

export type SessionControl = keyof SessionStateControls;
type InputPath = "ready" | "awaiting-ack" | "unavailable";
type QueuePauseReason = NonNullable<SessionState["queue"]["reason"]>;

export type SessionPendingCommand = {
  requestId: string;
  side: "agentkib" | "terminal" | "unknown";
  phase: "prepared" | "dispatched";
} & (
  | { kind: "lease"; direction: "takeover" | "handback" }
  | { kind: Exclude<SessionUnknownCommandKind, "lease"> }
);
type LeaseCommand = Extract<SessionPendingCommand, { kind: "lease" }>;

type MappedCommandKind = Exclude<SessionUnknownCommandKind, "lease" | "unclassified">;
const commandOperations: Record<MappedCommandKind, readonly string[]> = {
  send: ["create", "send", "resume", "compact", "usage-limit-continue"],
  steer: ["steer", "queue-steer"],
  stop: ["stop"],
  settings: ["settings", "open-model-picker"],
  report: ["orchestration-report", "report"],
  interaction: ["approve", "answer"],
  other: [
    "rename",
    "fork",
    "archive",
    "unarchive",
    "goal-set",
    "goal-pause",
    "goal-resume",
    "goal-clear",
    "queue-add",
    "queue-update",
    "queue-reorder",
    "queue-pause",
    "queue-resume",
    "usage-limit-cancel",
    "reconcile",
  ],
};
const commandKinds = new Map(
  Object.entries(commandOperations).flatMap(([kind, operations]) =>
    operations.map((operation) => [operation, kind as MappedCommandKind] as const),
  ),
);

export function sessionCommandKind(
  operation: unknown,
  side: SessionPendingCommand["side"],
): SessionUnknownCommandKind {
  if (
    operation === "adopt-terminal" ||
    operation === "handover-terminal" ||
    operation === "release" ||
    operation === "worker-restart"
  )
    return "lease";
  if (side === "terminal" && (operation === "queue-add" || operation === "queue-delete"))
    return "steer";
  return (
    (typeof operation === "string" ? commandKinds.get(operation) : undefined) ?? "unclassified"
  );
}

export function classifySessionCommand(
  operation: unknown,
  scope: Pick<SessionPendingCommand, "side" | "requestId" | "phase">,
): SessionPendingCommand {
  const kind = sessionCommandKind(operation, scope.side);
  return kind === "lease"
    ? { ...scope, kind, direction: operation === "release" ? "handback" : "takeover" }
    : { ...scope, kind };
}

export interface SessionStateFacts {
  revision: number;
  execution:
    | SessionStateExecution
    | { owner: "native-app"; evidence: SessionStateExecution["evidence"] };
  managedRecord: "none" | "held" | "returned" | "invalid";
  managedWriter: "absent" | "starting" | "live" | "retiring" | "cleanup-unconfirmed";
  terminalConnection: "none" | "live" | "gap";
  terminalBinding: "none" | "retained" | "revoked";
  surface: "desktop" | "remote";
  /** Native turn evidence, before projecting ownership or receipt fences. */
  turn: SessionStateTurn;
  unknownCommands:
    | { knowledge: "known"; entries: readonly SessionPendingCommand[] }
    | { knowledge: "unknown" };
  reconciliation?: SessionReconciliation | null;
  queue:
    | { state: "running" | "unknown" }
    | { state: "paused"; reason: QueuePauseReason; cause: "present" | "absent" | "unknown" };
  role: SessionStateRole;
  projectAgentToolsReady: boolean | null;
  read: SessionStateRead;
  reachability: "available" | "disconnected" | "unavailable" | "unknown";
  unavailableDetail?: ProjectAgentRoleReason;
  supported: ReadonlySet<SessionControl>;
  permitted: ReadonlySet<SessionControl>;
  sendPath: InputPath;
  stopPath: InputPath;
  /** Session-local result from PA-5. The selected lead and final assignment are checked separately. */
  workerEligibility: ProjectAgentRoleAvailability | { available: null };
  compacting: boolean;
  canActivate: boolean;
  canStageSettings: boolean;
  terminalModelPicker: boolean;
  /** A new terminal resume was verified for the current handback. */
  terminalResumeVerified: boolean;
  handover:
    | "available"
    | "awaiting-owner"
    | "needs-settings"
    | "awaiting-report"
    | "unavailable"
    | "wrong-workspace";
  recovery: {
    automaticReconcile: boolean;
    reconnect: boolean;
    turnUpdates: boolean;
    ownershipUpdates: boolean;
    leaseUpdates: boolean;
    connectionUpdates: boolean;
    queueUpdates: boolean;
    /** The host verified the identity of its own process and can stop it. */
    canEndProcess: boolean;
    /** The host verified that rebooting the same machine will clear this writer fence. */
    hostRestart?: boolean;
    /** The host verified a separate fork from the source's completed history. */
    canFork: boolean;
    canRestartWorker: boolean;
    inputPathUpdates: ReadonlySet<"send" | "stop">;
    receiptUpdates: ReadonlySet<SessionUnknownCommandKind | "turn" | "ledger">;
  };
}

const sessionControls = [
  "send",
  "steer",
  "queue",
  "stop",
  "settings",
  "assign",
  "takeover",
  "handback",
  "endProcess",
  "fork",
  "resumeQueue",
  "report",
  "approve",
  "answer",
] as const satisfies readonly SessionControl[];

const terminalReasons = new Set<SessionControlReason>([
  "permission-denied",
  "not-applicable",
  "no-active-turn",
  "owned-by-agentkib",
  "worker-ineligible",
  "session-unavailable",
  "handover-workspace-mismatch",
]);

function observation(facts: SessionStateFacts): SessionStateExecution {
  const { owner, evidence } = facts.execution;
  const { managedRecord, managedWriter, terminalConnection } = facts;
  if (
    managedRecord === "invalid" ||
    evidence === "unknown" ||
    owner === "unknown" ||
    (managedRecord !== "held" && (owner === "agentkib" || managedWriter !== "absent"))
  )
    return { owner: "unknown", evidence: "unknown" };
  if (terminalConnection !== "none") return { owner: "terminal", evidence };
  if (owner === "terminal" || owner === "native-app") return { owner: "external", evidence };
  if (owner === "none" && managedRecord === "held") return { owner: "agentkib", evidence };
  return { owner, evidence };
}

export function sessionStateWritersAbsent(facts: SessionStateFacts): boolean {
  const execution = observation(facts);
  return (
    facts.reachability === "available" &&
    (execution.owner === "none" || execution.owner === "agentkib") &&
    execution.evidence === "live" &&
    facts.managedWriter === "absent"
  );
}

function leaseFor(
  facts: SessionStateFacts,
  execution: SessionStateExecution,
  entries: readonly SessionPendingCommand[],
): SessionState["lease"] {
  const pending =
    entries.find(
      (entry): entry is LeaseCommand => entry.kind === "lease" && entry.direction === "handback",
    ) ?? entries.find((entry) => entry.kind === "lease");
  if (pending)
    return {
      state: "pending",
      reason: pending.direction === "takeover" ? "takeover-unconfirmed" : "handback-unconfirmed",
    };
  if (facts.managedWriter === "cleanup-unconfirmed")
    return { state: "pending", reason: "writer-unconfirmed" };
  if (facts.managedRecord === "held") {
    if (execution.owner === "external" || execution.owner === "terminal")
      return { state: "pending", reason: "contested" };
    return { state: "held", reason: null };
  }
  return { state: facts.managedRecord === "returned" ? "returned" : "none", reason: null };
}

function isTurnActive(phase: SessionStateTurn["phase"]): boolean {
  return phase === "running" || phase === "awaiting-approval" || phase === "awaiting-answer";
}

function turnFor(facts: SessionStateFacts, execution: SessionStateExecution): SessionStateTurn {
  const { owner } = execution;
  const { phase, turnId, cause } = facts.turn;
  if (owner === "unknown" || owner === "external" || phase === "unknown")
    return { phase: "unknown", turnId: null, cause: null };
  if (facts.managedWriter === "cleanup-unconfirmed" && owner === "agentkib")
    return { phase: "outcome-unknown", turnId, cause: "writer-unconfirmed" };
  if (phase === "outcome-unknown")
    return {
      phase,
      turnId,
      cause: owner === "terminal" ? "terminal-unconfirmed" : (cause ?? "runner-lost"),
    };
  if (
    (owner === "none" || (owner === "agentkib" && facts.managedWriter === "absent")) &&
    phase !== "idle"
  )
    return { phase: "outcome-unknown", turnId, cause: "runner-lost" };
  if (owner === "terminal" && phase === "starting")
    return { phase: "unknown", turnId: null, cause: null };
  return { phase, turnId, cause: null };
}

export function explicitQueuePause(reason: SessionState["queue"]["reason"]): boolean {
  return reason === "user-paused" || reason === "scheduled-input-unconfirmed";
}

function queueFor(queue: SessionStateFacts["queue"]): SessionState["queue"] {
  if (queue.state !== "paused") return { state: queue.state, reason: null };
  if (explicitQueuePause(queue.reason) || queue.cause === "present")
    return { state: "paused", reason: queue.reason };
  return { state: queue.cause === "absent" ? "running" : "unknown", reason: null };
}

type Context = {
  execution: SessionStateExecution;
  lease: SessionState["lease"];
  turn: SessionStateTurn;
  queue: SessionState["queue"];
  entries: readonly SessionPendingCommand[];
  writersAbsent: boolean;
};
type Blocker = {
  reason: SessionControlReason;
  detail?: ProjectAgentRoleReason;
};
const blocked = (reason: SessionControlReason, detail?: ProjectAgentRoleReason): Blocker => ({
  reason,
  ...(detail === undefined ? {} : { detail }),
});

function stopBlocker(facts: SessionStateFacts, turn: SessionStateTurn): Blocker | undefined {
  if (turn.phase === "starting") return blocked("turn-active");
  if (!isTurnActive(turn.phase)) return blocked("no-active-turn");
  if (!turn.turnId) return blocked("state-unknown");
  if (facts.stopPath === "awaiting-ack") return blocked("awaiting-stop-ack");
  if (facts.stopPath === "unavailable") return blocked("stop-path-unavailable");
}

/** The scheduler and the published recovery signal use the same admission rules. */
export function automaticSessionHandbackBlocker(
  facts: SessionStateFacts,
): SessionControlReason | undefined {
  if (
    !facts.terminalResumeVerified ||
    !facts.supported.has("handback") ||
    facts.managedRecord !== "held"
  )
    return "not-applicable";
  const { owner, evidence } = observation(facts);
  if (
    facts.reachability !== "available" ||
    evidence !== "live" ||
    (owner !== "external" && (owner !== "terminal" || facts.terminalConnection !== "live")) ||
    facts.unknownCommands.knowledge !== "known"
  )
    return "state-unknown";
  const { entries } = facts.unknownCommands;
  if (entries.some(({ kind }) => kind === "lease")) return "lease-pending";
}

function workerBlocker(facts: SessionStateFacts): Blocker | undefined {
  const codes = REMOTE_ERROR_CODES;
  if (facts.role.kind === "lead") return blocked("worker-ineligible", codes.sessionIsAProjectAgent);
  if (facts.role.kind === "worker") return blocked("worker-ineligible", codes.sessionIsAWorker);
  if (facts.role.kind === "unknown" || facts.workerEligibility.available === null)
    return blocked("state-unknown");
  if (facts.workerEligibility.available) return;
  const detail = facts.workerEligibility.reason;
  switch (detail) {
    case codes.sessionIsAProjectAgent:
    case codes.sessionIsAWorker:
      return blocked("worker-ineligible", detail);
    case codes.workerAgentUnsupported:
      return blocked("not-applicable", detail);
    case codes.sessionWorkspaceUnavailable:
    case codes.dshVersionUnsupported:
    case codes.antigravityAcpDisabled:
      return blocked("session-unavailable", detail);
    case codes.sessionBusy:
      return blocked("turn-active", detail);
    case codes.workerTerminalDisconnected:
      return blocked("connection-lost", detail);
    case codes.controlOutcomeUnconfirmed:
      return;
    default:
      return blocked("state-unknown", detail);
  }
}

function stateBlocker(
  control: SessionControl,
  facts: SessionStateFacts,
  ctx: Context,
): Blocker | undefined {
  const {
    execution: { owner },
    lease,
    turn,
    queue,
    entries,
    writersAbsent,
  } = ctx;
  const active = isTurnActive(turn.phase);
  if (facts.reachability === "unavailable")
    return blocked("session-unavailable", facts.unavailableDetail);
  if (
    facts.reachability === "unknown" ||
    owner === "unknown" ||
    facts.unknownCommands.knowledge === "unknown"
  )
    return blocked("state-unknown");
  if (lease.reason === "takeover-unconfirmed" || lease.reason === "handback-unconfirmed")
    return blocked("lease-pending");
  if (control === "endProcess")
    return lease.reason === "writer-unconfirmed" && facts.recovery.canEndProcess
      ? undefined
      : blocked("not-applicable");
  if (control === "fork")
    return facts.recovery.canFork &&
      (lease.reason === "writer-unconfirmed" || facts.handover === "wrong-workspace")
      ? undefined
      : blocked("not-applicable");
  if (lease.reason === "writer-unconfirmed")
    return blocked(control === "takeover" ? "owned-by-agentkib" : "writer-unconfirmed");
  if (control === "takeover" && facts.managedRecord === "held") return blocked("owned-by-agentkib");
  if (
    facts.handover === "wrong-workspace" &&
    (control === "takeover" || (control === "send" && owner === "none" && !facts.canActivate))
  )
    return blocked("handover-workspace-mismatch");
  if (control === "handback") {
    if (facts.managedRecord !== "held") return blocked("not-applicable");
    if (facts.managedWriter === "starting" || facts.managedWriter === "retiring")
      return blocked("turn-active");
    if (facts.managedWriter === "live" && facts.turn.phase === "unknown")
      return blocked("state-unknown");
    if (facts.managedWriter === "live" && facts.turn.phase !== "idle")
      return blocked("turn-active");
  } else if (control !== "resumeQueue" && lease.reason === "contested") {
    if (control !== "stop" || facts.managedWriter !== "live") return blocked("lease-contested");
  } else if (
    control !== "resumeQueue" &&
    (owner === "external" ||
      facts.reachability === "disconnected" ||
      facts.terminalConnection === "gap")
  ) {
    return blocked(
      facts.terminalBinding === "retained" ||
        facts.terminalConnection === "gap" ||
        facts.reachability === "disconnected"
        ? "connection-lost"
        : "external-owner",
    );
  }

  if (
    (control === "takeover" || control === "handback") &&
    entries.some(({ kind }) => kind === "unclassified")
  )
    return blocked("command-outcome-unknown");
  if (control === "takeover") {
    if (turn.phase === "outcome-unknown" && owner !== "terminal" && !writersAbsent)
      return blocked("outcome-unknown");
    if (facts.handover !== "available" && !(owner === "none" && facts.canActivate))
      return blocked("handover-unavailable");
  }
  const worker = control === "assign" ? workerBlocker(facts) : undefined;
  if (worker) return worker;
  if (owner === "terminal" && control === "settings") return blocked("terminal-settings");
  if (control === "handback" || control === "takeover") return;
  if (control === "resumeQueue") {
    if (queue.state === "unknown") return blocked("state-unknown");
    return queue.state === "paused" ? undefined : blocked("not-applicable");
  }
  if (lease.reason === "contested" && control === "stop") return stopBlocker(facts, facts.turn);
  if (turn.phase === "unknown") return blocked("state-unknown");
  if (control === "stop") return stopBlocker(facts, turn);
  if (control === "approve" || control === "answer") {
    const waiting = control === "approve" ? "awaiting-approval" : "awaiting-answer";
    return owner === "agentkib" && turn.phase === waiting && turn.turnId
      ? undefined
      : blocked("not-applicable");
  }
  if (control === "report" && queue.state !== "running")
    return blocked(queue.state === "paused" ? "queue-paused" : "state-unknown");
  if (owner === "none" && (control === "assign" || !facts.canActivate))
    return blocked("activation-required");
  const turnReason =
    turn.phase === "awaiting-approval" || turn.phase === "awaiting-answer"
      ? turn.phase
      : "turn-active";
  if (turn.phase === "starting") return blocked("turn-active");
  if (control === "send" || (control === "assign" && owner === "terminal")) {
    if (control === "send" && active) return blocked(facts.compacting ? "compacting" : turnReason);
    if (facts.sendPath === "awaiting-ack") return blocked("awaiting-send-ack");
    if (facts.sendPath === "unavailable") return blocked("send-path-unavailable");
  }
  if (control === "steer" || control === "queue")
    return facts.compacting
      ? blocked("compacting")
      : active
        ? undefined
        : blocked("not-applicable");
  if (control === "settings")
    return facts.compacting
      ? blocked("compacting")
      : active && !facts.canStageSettings
        ? blocked(turnReason)
        : undefined;
}

const action = (action: SessionRecoveryAction): SessionControlRecovery => ({
  kind: "action",
  action,
});
const automatic = (signal: SessionRecoverySignal): SessionControlRecovery => ({
  kind: "automatic",
  signal,
});

function recoveryFor(
  control: SessionControl,
  blocker: Blocker,
  facts: SessionStateFacts,
  ctx: Context,
  allowed: (control: SessionControl) => boolean,
): SessionControlRecovery | undefined {
  const hints = facts.recovery;
  const continueInAgentKib = () => {
    if (!facts.supported.has("takeover") || !facts.permitted.has("takeover")) return;
    if (allowed("takeover")) return action("takeover");
    if (ctx.entries.some(({ kind }) => kind === "lease") && hints.leaseUpdates)
      return automatic("lease-change");
    if (
      hints.automaticReconcile &&
      (ctx.turn.phase === "outcome-unknown" ||
        ctx.entries.some(({ kind }) => kind === "unclassified"))
    )
      return automatic("receipt-reconciled");
  };
  switch (blocker.reason) {
    case "state-unknown":
      return automatic("state-probe");
    case "lease-pending":
      if (hints.leaseUpdates) return automatic("lease-change");
      break;
    case "lease-contested": {
      const handback = automaticSessionHandbackBlocker(facts);
      if (ctx.lease.reason === "contested" && !handback) return automatic("lease-change");
      if (allowed("handback")) return action("handback");
      if (hints.ownershipUpdates) return automatic("ownership-change");
      break;
    }
    case "writer-unconfirmed":
      if (allowed("endProcess")) return action("end-process");
      if (allowed("fork")) return action("fork");
      if (hints.automaticReconcile) return automatic("state-probe");
      if (hints.hostRestart) return automatic("host-restart");
      break;
    case "connection-lost":
      if (facts.surface === "desktop" && hints.reconnect) return action("reconnect");
      if (hints.connectionUpdates) return automatic("connection-change");
      if (hints.ownershipUpdates) return automatic("ownership-change");
      break;
    case "external-owner":
      if (facts.surface === "desktop" && hints.reconnect) return action("reconnect");
      if (hints.ownershipUpdates) return automatic("ownership-change");
      break;
    case "handover-unavailable":
      if (facts.handover === "needs-settings") return action("configure-handover");
      if (facts.handover === "awaiting-report" && hints.automaticReconcile)
        return automatic("receipt-reconciled");
      if (facts.handover === "awaiting-owner" && hints.ownershipUpdates)
        return automatic("ownership-change");
      break;
    case "terminal-settings":
      if (
        facts.surface === "desktop" &&
        facts.terminalConnection === "live" &&
        facts.terminalModelPicker
      )
        return action("open-model-picker");
      return continueInAgentKib();
    case "activation-required":
      return continueInAgentKib();
    case "send-path-unavailable":
      return (
        continueInAgentKib() ??
        (hints.inputPathUpdates.has("send") ? automatic("control-readiness") : undefined)
      );
    case "awaiting-send-ack":
    case "awaiting-stop-ack":
    case "stop-path-unavailable":
      if (hints.inputPathUpdates.has(blocker.reason === "awaiting-send-ack" ? "send" : "stop"))
        return automatic("control-readiness");
      break;
    case "awaiting-approval":
    case "awaiting-answer":
    case "turn-active":
    case "compacting":
      if (blocker.reason === "awaiting-approval" && allowed("approve")) return action("approve");
      if (blocker.reason === "awaiting-answer" && allowed("answer")) return action("answer");
      if (ctx.execution.owner === "terminal" && allowed("takeover")) return action("takeover");
      if (control === "send") {
        if (allowed("steer")) return action("steer");
        if (allowed("queue")) return action("queue");
      }
      if (allowed("stop")) return action("stop");
      if (hints.turnUpdates) return automatic("turn-change");
      break;
    case "outcome-unknown":
    case "command-outcome-unknown":
      if (hints.automaticReconcile) return automatic("receipt-reconciled");
      break;
    case "queue-paused":
      if (
        facts.queue.state === "paused" &&
        explicitQueuePause(facts.queue.reason) &&
        allowed("resumeQueue")
      )
        return action("resume-queue");
      if (hints.queueUpdates) return automatic("queue-change");
      break;
  }
  if (terminalReasons.has(blocker.reason)) return { kind: "terminal" };
}

export function deriveSessionStateWithDiagnostics(facts: SessionStateFacts) {
  const execution = observation(facts);
  const entries = facts.unknownCommands.knowledge === "known" ? facts.unknownCommands.entries : [];
  const ctx: Context = {
    execution,
    lease: leaseFor(facts, execution, entries),
    turn: turnFor(facts, execution),
    queue: queueFor(facts.queue),
    entries,
    writersAbsent: sessionStateWritersAbsent(facts),
  };
  const visible = (key: SessionControl) =>
    facts.supported.has(key) && !(facts.surface === "remote" && key === "handback");
  const blockers = new Map<SessionControl, Blocker>();
  for (const key of sessionControls) {
    if (!visible(key)) continue;
    const blocker = facts.permitted.has(key)
      ? stateBlocker(key, facts, ctx)
      : blocked("permission-denied");
    if (blocker) blockers.set(key, blocker);
  }
  const allowed = (key: SessionControl) => visible(key) && !blockers.has(key);
  const missingRecovery: Array<{ control: SessionControl; reason: SessionControlReason }> = [];
  const controls = Object.fromEntries(
    sessionControls.map((key): [SessionControl, SessionControlAvailability] => {
      if (!visible(key)) return [key, { state: "hidden" }];
      const blocker = blockers.get(key);
      if (!blocker) return [key, { state: "enabled" }];
      const { reason, detail } = blocker;
      const recovery = recoveryFor(key, blocker, facts, ctx, allowed);
      if (!recovery) missingRecovery.push({ control: key, reason });
      const diagnosticsRecovery = recovery ?? automatic("state-probe");
      const recoveries = [diagnosticsRecovery];
      if (
        allowed("fork") &&
        (reason === "handover-workspace-mismatch" ||
          (reason === "writer-unconfirmed" &&
            recovery?.kind === "action" &&
            recovery.action === "end-process"))
      )
        recoveries.push(action("fork"));
      if (
        reason === "writer-unconfirmed" &&
        facts.recovery.hostRestart &&
        recovery?.kind === "action" &&
        recovery.action === "fork"
      )
        recoveries.push(automatic("host-restart"));
      return [
        key,
        {
          state: "disabled",
          reason,
          ...(detail === undefined ? {} : { detail }),
          recoveries,
        },
      ];
    }),
  ) as SessionStateControls;
  const modelEntry =
    execution.owner === "agentkib" || (execution.owner === "none" && facts.canActivate)
      ? "agentkib"
      : execution.owner === "terminal" &&
          facts.terminalConnection === "live" &&
          facts.terminalModelPicker &&
          facts.surface === "desktop"
        ? "terminal"
        : "display-only";

  const state: SessionState = {
    version: REMOTE_FEATURE_VERSIONS.sessionStateVersion,
    revision: facts.revision,
    execution,
    lease: ctx.lease,
    turn: ctx.turn,
    queue: ctx.queue,
    modelEntry,
    unknownCommands: {
      knowledge: facts.unknownCommands.knowledge,
      kinds: [...new Set(entries.map((entry) => entry.kind))].sort(),
    },
    ...(facts.reconciliation === undefined ? {} : { reconciliation: facts.reconciliation }),
    controls,
    role: facts.role,
    projectAgentToolsReady: facts.projectAgentToolsReady,
    read: {
      status: facts.read.status,
      canAcknowledge: facts.read.status === "unread" && facts.read.canAcknowledge,
    },
  };
  return { state, missingRecovery };
}

/** Derive one state for every surface from the same scoped facts. */
export function deriveSessionState(facts: SessionStateFacts): SessionState {
  return deriveSessionStateWithDiagnostics(facts).state;
}

import type { SessionControlReason } from "@agentkib/runtime-protocol";
import {
  automaticSessionHandbackBlocker,
  deriveSessionState,
  explicitQueuePause,
  sessionStateWritersAbsent,
  type SessionPendingCommand,
  type SessionStateFacts,
} from "./session-state";

type QueuePause = Extract<SessionStateFacts["queue"], { state: "paused" }>;
type QueueCauseObservation = Pick<QueuePause, "reason" | "cause">;
type TerminalConnection = SessionStateFacts["terminalConnection"];
type TerminalObservation =
  | {
      owner: "terminal";
      connection: Exclude<TerminalConnection, "none">;
      turn: SessionStateFacts["turn"];
      toolsReady: boolean | null;
    }
  | { owner: "external"; connection: "none" }
  | { owner: "none"; connection: "none" };

type UnreadableTerminalIdentity = { kind: "unreadable" };
type TerminalResumeEvidence =
  | {
      observation: Extract<TerminalObservation, { owner: "terminal" }>;
      identity:
        | {
            kind: "verified";
            /** null means the verified managed record predates captured identities. */
            capturedId: string | null;
            currentId: string;
          }
        | UnreadableTerminalIdentity;
    }
  | {
      observation: Extract<TerminalObservation, { owner: "external" }>;
      /** A process observation can prove a new writer even when no plugin has connected. */
      identity: { kind: "verified-process" } | UnreadableTerminalIdentity;
    };

type WriteAdmission = { operation: "send" | "takeover"; requestId: string };
type ReceiptEvidence = {
  deliveredRequests?: ReadonlySet<string>;
  completedRequests?: ReadonlySet<string>;
};

type SessionStateEventKind =
  | ({ kind: "terminal-resumed" } & TerminalResumeEvidence)
  | ({ kind: "reconcile"; queueCause?: QueueCauseObservation } & ReceiptEvidence)
  | { kind: "reconcile-started" }
  | { kind: "reconcile-unconfirmed" }
  | { kind: "writer-cleanup-observed"; writer: "absent" | "unknown" }
  | ({ kind: "write"; requestKnown: boolean } & WriteAdmission & ReceiptEvidence)
  | {
      kind: "handback";
      intent: "manual" | "automatic";
      confirmation:
        | {
            writer: "absent";
            observation: TerminalObservation;
            cancelledManagedTurnId?: string;
            deliveredRequests?: ReadonlySet<string>;
          }
        | { writer: "cleanup-unconfirmed" };
    }
  | ({ kind: "queue-cause-observed" } & QueueCauseObservation)
  | { kind: "resume-queue" };

export type SessionStateEvent = SessionStateEventKind & { expectedRevision: number };

type ReceiptDisposition = {
  requestId: string;
  outcome: "accepted" | "completed" | "not-dispatched" | "unknown";
};

type Refusal =
  | SessionControlReason
  | "stale-instance"
  | "stale-revision"
  | "request-already-known"
  | "managed-writer-active"
  | "terminal-writer-active";

export type SessionStateTransitionResult =
  | {
      state: "applied";
      facts: SessionStateFacts;
      receipts: readonly ReceiptDisposition[];
      cancelledManagedTurnId?: string;
      /** A single newly claimed write, authorized after the old receipts settle. */
      dispatch?: WriteAdmission;
    }
  | { state: "refused"; facts: SessionStateFacts; reason: Refusal }
  | { state: "pending"; facts: SessionStateFacts; reason: "writer-unconfirmed" };

const idle = { phase: "idle", turnId: null, cause: null } as const;
const unobserved = { phase: "unknown", turnId: null, cause: null } as const;

function advanced(facts: SessionStateFacts, change: Partial<SessionStateFacts>): SessionStateFacts {
  return { ...facts, ...change, revision: facts.revision + 1 };
}

function applied(
  facts: SessionStateFacts,
  change: Partial<SessionStateFacts>,
  receipts: readonly ReceiptDisposition[] = [],
  cancelledManagedTurnId?: string,
  dispatch?: WriteAdmission,
): SessionStateTransitionResult {
  return {
    state: "applied",
    facts: advanced(facts, change),
    receipts,
    ...(cancelledManagedTurnId === undefined ? {} : { cancelledManagedTurnId }),
    ...(dispatch === undefined ? {} : { dispatch }),
  };
}

function refused(facts: SessionStateFacts, reason: Refusal): SessionStateTransitionResult {
  return { state: "refused", facts, reason };
}

function clearReconciliation(facts: SessionStateFacts): Partial<SessionStateFacts> {
  return facts.reconciliation == null ? {} : { reconciliation: null };
}

function observedTerminal(observation: TerminalObservation): Partial<SessionStateFacts> {
  return {
    execution: { owner: observation.owner, evidence: "live" },
    terminalConnection: observation.connection,
    terminalResumeVerified: false,
    projectAgentToolsReady: observation.owner === "terminal" ? observation.toolsReady : null,
    turn:
      observation.owner === "terminal"
        ? observation.turn
        : observation.owner === "none"
          ? idle
          : unobserved,
  };
}

function observeResume(
  facts: SessionStateFacts,
  event: Extract<SessionStateEvent, { kind: "terminal-resumed" }>,
): SessionStateTransitionResult {
  const { identity } = event;
  if (identity.kind === "unreadable" || facts.managedRecord === "invalid")
    return refused(facts, "state-unknown");
  if (identity.kind === "verified") {
    if (!identity.currentId || identity.capturedId === "") return refused(facts, "state-unknown");
    if (identity.capturedId === identity.currentId) return refused(facts, "stale-instance");
  }
  // A terminal attempting to connect does not acquire the lease. Keep the managed
  // turn as a private fact so an authorized caller can stop it while ownership is contested.
  if (facts.managedRecord === "held")
    return applied(facts, {
      execution: { owner: "external", evidence: "live" },
      terminalConnection: "none",
      terminalResumeVerified: true,
      projectAgentToolsReady: null,
    });
  return applied(facts, { ...observedTerminal(event.observation), ...clearReconciliation(facts) });
}

function settleReceipts(
  entries: readonly SessionPendingCommand[],
  evidence: ReceiptEvidence = {},
): ReceiptDisposition[] {
  return entries.map(({ requestId, phase, kind }) => {
    if (phase === "prepared") return { requestId, outcome: "not-dispatched" };
    if (kind === "stop" || evidence.completedRequests?.has(requestId))
      return { requestId, outcome: "completed" };
    if (
      (kind === "send" || kind === "steer" || kind === "report") &&
      evidence.deliveredRequests?.has(requestId)
    )
      return { requestId, outcome: "accepted" };
    return { requestId, outcome: "unknown" };
  });
}

function writerRefusal(facts: SessionStateFacts): Refusal {
  if (facts.managedWriter === "cleanup-unconfirmed") return "writer-unconfirmed";
  if (facts.managedWriter !== "absent") return "managed-writer-active";
  if (facts.terminalConnection !== "none") return "terminal-writer-active";
  if (
    facts.execution.owner === "external" ||
    facts.execution.owner === "native-app" ||
    facts.execution.owner === "terminal"
  )
    return "external-owner";
  return "state-unknown";
}

function resumeStaleQueue(queue: SessionStateFacts["queue"]): SessionStateFacts["queue"] {
  return queue.state === "paused" && !explicitQueuePause(queue.reason) && queue.cause === "absent"
    ? { state: "running" }
    : queue;
}

function observeQueueCause(
  queue: SessionStateFacts["queue"],
  observed: QueueCauseObservation | undefined,
): SessionStateFacts["queue"] {
  return queue.state === "paused" &&
    !explicitQueuePause(queue.reason) &&
    observed?.reason === queue.reason &&
    observed.cause !== queue.cause
    ? { ...queue, cause: observed.cause }
    : queue;
}

function reconcile(
  facts: SessionStateFacts,
  event: Extract<SessionStateEvent, { kind: "reconcile" }>,
): SessionStateTransitionResult {
  if (!sessionStateWritersAbsent(facts)) return refused(facts, writerRefusal(facts));
  if (facts.unknownCommands.knowledge !== "known") return refused(facts, "state-unknown");
  const observedQueue = observeQueueCause(facts.queue, event.queueCause);
  if (!facts.recovery.automaticReconcile) return refused(facts, "not-applicable");
  const { entries } = facts.unknownCommands;
  const queue = resumeStaleQueue(observedQueue);
  const { turn } = deriveSessionState(facts);
  if (!entries.length && turn.phase !== "outcome-unknown" && queue === facts.queue)
    return refused(facts, "not-applicable");
  return applied(
    facts,
    {
      turn: turn.phase === "outcome-unknown" ? idle : facts.turn,
      unknownCommands: { knowledge: "known", entries: [] },
      queue,
      ...clearReconciliation(facts),
    },
    settleReceipts(entries, event),
  );
}

function write(
  facts: SessionStateFacts,
  event: Extract<SessionStateEvent, { kind: "write" }>,
): SessionStateTransitionResult {
  if (facts.unknownCommands.knowledge !== "known") return refused(facts, "state-unknown");
  const { entries } = facts.unknownCommands;
  if (event.requestKnown || entries.some(({ requestId }) => requestId === event.requestId))
    return refused(facts, "request-already-known");
  const before = deriveSessionState(facts);
  const noWriter = sessionStateWritersAbsent(facts);
  const retired = entries.filter(
    (entry) =>
      entry.kind !== "lease" &&
      (noWriter ||
        (before.execution.owner === "terminal" &&
          before.execution.evidence === "live" &&
          facts.managedWriter === "absent" &&
          entry.side === "agentkib")),
  );
  const remaining = entries.filter((entry) => !retired.includes(entry));
  const current: SessionStateFacts = {
    ...facts,
    ...(noWriter && before.turn.phase === "outcome-unknown" ? { turn: idle } : {}),
    ...(retired.length === entries.length ? clearReconciliation(facts) : {}),
    unknownCommands: { knowledge: "known", entries: remaining },
  };
  const availability = deriveSessionState(current).controls[event.operation];
  if (availability.state === "hidden") return refused(facts, "not-applicable");
  if (availability.state === "disabled") return refused(facts, availability.reason);

  const { requestId, operation } = event;
  const writer = {
    requestId,
    side: before.execution.owner === "terminal" && operation === "send" ? "terminal" : "agentkib",
    phase: "prepared",
  } as const;
  const admitted: SessionPendingCommand =
    operation === "takeover"
      ? { ...writer, kind: "lease", direction: "takeover" }
      : { ...writer, kind: "send" };
  return applied(
    facts,
    {
      ...current,
      unknownCommands: {
        knowledge: "known",
        entries: [...remaining, admitted],
      },
    },
    settleReceipts(retired, event),
    undefined,
    { operation, requestId },
  );
}

function handback(
  facts: SessionStateFacts,
  event: Extract<SessionStateEvent, { kind: "handback" }>,
): SessionStateTransitionResult {
  const { confirmation } = event;
  if (event.intent === "automatic") {
    const blocker = automaticSessionHandbackBlocker(facts);
    if (blocker) return refused(facts, blocker);
    if (confirmation.writer === "absent") {
      const { observation } = confirmation;
      if (observation.owner === "none") return refused(facts, "not-applicable");
      if (observation.owner === "terminal" && observation.connection !== "live")
        return refused(facts, "connection-lost");
    }
  } else {
    const availability = deriveSessionState(facts).controls.handback;
    if (availability.state === "hidden") return refused(facts, "not-applicable");
    if (availability.state !== "enabled") return refused(facts, availability.reason);
  }
  if (facts.unknownCommands.knowledge !== "known") return refused(facts, "state-unknown");
  const { entries } = facts.unknownCommands;
  if (confirmation.writer === "cleanup-unconfirmed")
    return {
      state: "pending",
      facts: advanced(facts, { managedWriter: "cleanup-unconfirmed" }),
      reason: "writer-unconfirmed",
    };
  const retired = entries.filter(
    ({ side, kind }) => side === "agentkib" || kind === "unclassified",
  );
  const { phase, turnId } = facts.turn;
  const wasActive =
    event.intent === "automatic" &&
    facts.managedWriter !== "absent" &&
    (phase === "running" || phase === "awaiting-approval" || phase === "awaiting-answer");
  // An old cancellation cannot settle the current turn. A turn that finished in
  // the meantime can instead advance the facts before this transition.
  if (wasActive && (!turnId || turnId !== confirmation.cancelledManagedTurnId))
    return refused(facts, "state-unknown");
  return applied(
    facts,
    {
      ...observedTerminal(confirmation.observation),
      ...clearReconciliation(facts),
      managedRecord: "returned",
      managedWriter: "absent",
      unknownCommands: {
        knowledge: "known",
        entries: entries.filter((entry) => !retired.includes(entry)),
      },
    },
    settleReceipts(retired, confirmation),
    wasActive ? (turnId ?? undefined) : undefined,
  );
}

/** Pure application of trusted observations. No process, transport, or input dispatch occurs here. */
export function transitionSessionState(
  facts: SessionStateFacts,
  event: SessionStateEvent,
): SessionStateTransitionResult {
  if (event.expectedRevision !== facts.revision) return refused(facts, "stale-revision");
  switch (event.kind) {
    case "terminal-resumed":
      return observeResume(facts, event);
    case "reconcile-started":
      return facts.recovery.automaticReconcile && facts.reconciliation?.phase !== "reconciling"
        ? applied(facts, { reconciliation: { phase: "reconciling" } })
        : refused(facts, "not-applicable");
    case "reconcile-unconfirmed":
      return facts.reconciliation?.phase === "reconciling"
        ? applied(facts, { reconciliation: { phase: "unconfirmed" } })
        : refused(facts, "not-applicable");
    case "writer-cleanup-observed":
      if (facts.managedWriter !== "cleanup-unconfirmed") return refused(facts, "not-applicable");
      if (
        event.writer === "unknown" ||
        facts.execution.owner !== "agentkib" ||
        facts.execution.evidence !== "live" ||
        facts.terminalConnection !== "none"
      )
        return refused(facts, "state-unknown");
      // The host supplies this observation only after its lease and writer checks.
      return applied(facts, { managedWriter: "absent" });
    case "reconcile":
      return reconcile(facts, event);
    case "write":
      return write(facts, event);
    case "handback":
      return handback(facts, event);
    case "queue-cause-observed":
      if (facts.queue.state !== "paused" || facts.queue.reason !== event.reason)
        return refused(facts, "not-applicable");
      return applied(facts, { queue: resumeStaleQueue(observeQueueCause(facts.queue, event)) });
    case "resume-queue": {
      const availability = deriveSessionState(facts).controls.resumeQueue;
      if (availability.state === "hidden") return refused(facts, "not-applicable");
      return availability.state === "enabled"
        ? applied(facts, { queue: { state: "running" } })
        : refused(facts, availability.reason);
    }
  }
}

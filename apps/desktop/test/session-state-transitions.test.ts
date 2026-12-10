import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  deriveSessionState,
  type SessionControl,
  type SessionPendingCommand,
  type SessionStateFacts,
} from "../../../packages/backend/src/sessions/session-state";
import {
  transitionSessionState,
  type SessionStateEvent,
  type SessionStateTransitionResult,
} from "../../../packages/backend/src/sessions/session-state-transitions";

const controls: readonly SessionControl[] = [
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
];
const idle = { phase: "idle", turnId: null, cause: null } as const;

function managed(overrides: Partial<SessionStateFacts> = {}): SessionStateFacts {
  return {
    revision: 12,
    execution: { owner: "agentkib", evidence: "live" },
    managedRecord: "held",
    managedWriter: "absent",
    terminalConnection: "none",
    terminalBinding: "retained",
    surface: "desktop",
    turn: idle,
    unknownCommands: pending(),
    queue: { state: "running" },
    role: { kind: "none" },
    projectAgentToolsReady: null,
    read: { status: "unknown", canAcknowledge: false },
    reachability: "available",
    supported: new Set(controls),
    permitted: new Set(controls),
    sendPath: "ready",
    stopPath: "ready",
    workerEligibility: { available: true },
    compacting: false,
    canActivate: false,
    canStageSettings: false,
    terminalModelPicker: true,
    terminalResumeVerified: false,
    handover: "unavailable",
    recovery: {
      automaticReconcile: true,
      reconnect: true,
      turnUpdates: false,
      ownershipUpdates: false,
      leaseUpdates: false,
      connectionUpdates: false,
      queueUpdates: false,
      canEndProcess: false,
      canFork: false,
      canRestartWorker: false,
      inputPathUpdates: new Set(),
      receiptUpdates: new Set(),
    },
    ...overrides,
  };
}

function pending(...entries: SessionPendingCommand[]): SessionStateFacts["unknownCommands"] {
  return { knowledge: "known", entries };
}

function reconcile(
  facts: SessionStateFacts,
  completedRequests: readonly string[] = [],
): SessionStateEvent {
  return {
    kind: "reconcile",
    expectedRevision: facts.revision,
    completedRequests: new Set(completedRequests),
  };
}

const observedTerminal = {
  owner: "terminal",
  connection: "live",
  turn: idle,
  toolsReady: null,
} as const;

const newTerminalId = "new-terminal-instance";

function resume(
  facts: SessionStateFacts,
  capturedId: string | null = "captured-terminal-instance",
): Extract<SessionStateEvent, { kind: "terminal-resumed" }> {
  return {
    kind: "terminal-resumed",
    identity: { kind: "verified", capturedId, currentId: newTerminalId },
    expectedRevision: facts.revision,
    observation: observedTerminal,
  };
}

function handback(facts: SessionStateFacts): SessionStateEvent {
  return {
    kind: "handback",
    intent: "manual",
    expectedRevision: facts.revision,
    confirmation: { writer: "absent", observation: observedTerminal },
  };
}

function automaticHandback(
  facts: SessionStateFacts,
  confirmation: Extract<SessionStateEvent, { kind: "handback" }>["confirmation"] = {
    writer: "absent",
    observation: observedTerminal,
  },
): SessionStateEvent {
  return { kind: "handback", intent: "automatic", expectedRevision: facts.revision, confirmation };
}

function clearScheduledPause(facts: SessionStateFacts): SessionStateEvent {
  return {
    kind: "queue-cause-observed",
    expectedRevision: facts.revision,
    reason: "scheduled-dispatch-unconfirmed",
    cause: "absent",
  };
}

function applied(result: SessionStateTransitionResult) {
  assert.equal(result.state, "applied");
  return result;
}

type EventProducer = (facts: SessionStateFacts) => SessionStateEvent;

function shortestPath(
  start: SessionStateFacts,
  goal: SessionControl,
  events: readonly EventProducer[],
): SessionStateEvent["kind"][] | undefined {
  const frontier = [{ facts: start, path: [] as SessionStateEvent["kind"][], events }];
  for (const node of frontier) {
    if (deriveSessionState(node.facts).controls[goal].state === "enabled") return node.path;
    for (const produce of node.events) {
      const event = produce(node.facts);
      const result = transitionSessionState(node.facts, event);
      if (result.state === "applied")
        frontier.push({
          facts: result.facts,
          path: [...node.path, event.kind],
          events: node.events.filter((candidate) => candidate !== produce),
        });
    }
  }
}

describe("session state transitions", () => {
  it.each([
    { surface: "desktop", canEndProcess: false },
    { surface: "remote", canEndProcess: false },
    { surface: "desktop", canEndProcess: true },
    { surface: "remote", canEndProcess: true },
  ] as const)("finds a V3 exit from a $surface writer fence (end=$canEndProcess)", (scenario) => {
    const base = managed({
      surface: scenario.surface,
      managedWriter: "cleanup-unconfirmed",
      turn: { phase: "outcome-unknown", turnId: "interrupted", cause: "writer-unconfirmed" },
    });
    const probe = (
      facts: SessionStateFacts,
    ): Extract<SessionStateEvent, { kind: "writer-cleanup-observed" }> => ({
      kind: "writer-cleanup-observed",
      writer: "absent",
      expectedRevision: facts.revision,
    });
    for (const phase of [null, "reconciling", "unconfirmed"] as const) {
      const start: SessionStateFacts = {
        ...base,
        recovery: { ...base.recovery, canEndProcess: scenario.canEndProcess },
        reconciliation: phase ? { phase } : null,
      };
      assert.deepEqual(deriveSessionState(start).controls.send, {
        state: "disabled",
        reason: "writer-unconfirmed",
        recoveries: scenario.canEndProcess
          ? [{ kind: "action", action: "end-process" }]
          : [{ kind: "automatic", signal: "state-probe" }],
      });
      assert.deepEqual(
        transitionSessionState(start, {
          ...probe(start),
          writer: "unknown",
        }),
        { state: "refused", facts: start, reason: "state-unknown" },
      );
      assert.deepEqual(shortestPath(start, "send", [probe, reconcile]), [
        "writer-cleanup-observed",
      ]);
    }
  });

  it("publishes automatic receipt phases without introducing a write or a manual recovery", () => {
    const facts = managed({
      turn: { phase: "outcome-unknown", turnId: "old-turn", cause: "runner-lost" },
      unknownCommands: pending({
        kind: "send",
        requestId: "old-send",
        side: "agentkib",
        phase: "dispatched",
      }),
    });
    const start = { kind: "reconcile-started", expectedRevision: facts.revision } as const;
    const started = applied(transitionSessionState(facts, start));
    assert.deepEqual(started.facts.reconciliation, { phase: "reconciling" });
    assert.deepEqual(deriveSessionState(started.facts).controls.send, { state: "enabled" });
    assert.equal(started.dispatch, undefined);
    assert.deepEqual(started.receipts, []);
    assert.deepEqual(
      transitionSessionState(started.facts, { ...start, expectedRevision: started.facts.revision }),
      { state: "refused", facts: started.facts, reason: "not-applicable" },
    );
    const unconfirmed = applied(
      transitionSessionState(started.facts, {
        kind: "reconcile-unconfirmed",
        expectedRevision: started.facts.revision,
      }),
    );
    assert.deepEqual(unconfirmed.facts.reconciliation, { phase: "unconfirmed" });
    assert.deepEqual(unconfirmed.facts.unknownCommands, facts.unknownCommands);
    const result = applied(
      transitionSessionState(unconfirmed.facts, {
        kind: "reconcile",
        expectedRevision: unconfirmed.facts.revision,
        deliveredRequests: new Set(["old-send"]),
      }),
    );
    assert.equal(result.facts.reconciliation, null);
    assert.equal(result.dispatch, undefined);
    assert.deepEqual(result.receipts, [{ requestId: "old-send", outcome: "accepted" }]);
    assert.deepEqual(result.facts.turn, idle);
  });

  it.each(["send", "takeover"] as const)(
    "settles absent-writer receipts before admitting a fresh %s only once",
    (operation) => {
      const facts = managed({
        ...(operation === "takeover"
          ? ({
              execution: { owner: "none", evidence: "live" },
              managedRecord: "none",
              handover: "available",
            } as const)
          : {}),
        turn: { phase: "outcome-unknown", turnId: "old-turn", cause: "runner-lost" },
        reconciliation: { phase: "unconfirmed" },
        unknownCommands: pending(
          { kind: "send", requestId: "sent", side: "agentkib", phase: "dispatched" },
          { kind: "steer", requestId: "unconfirmed", side: "agentkib", phase: "dispatched" },
          { kind: "stop", requestId: "old-stop", side: "agentkib", phase: "dispatched" },
          {
            kind: "unclassified",
            requestId: "old-unclassified",
            side: "unknown",
            phase: "dispatched",
          },
          { kind: "send", requestId: "not-written", side: "agentkib", phase: "prepared" },
        ),
      });
      const event = {
        kind: "write",
        operation,
        requestId: "new",
        requestKnown: false,
        expectedRevision: facts.revision,
        deliveredRequests: new Set(["sent"]),
      } as const;
      const settled = applied(transitionSessionState(facts, event));
      assert.deepEqual(settled.receipts, [
        { requestId: "sent", outcome: "accepted" },
        { requestId: "unconfirmed", outcome: "unknown" },
        { requestId: "old-stop", outcome: "completed" },
        { requestId: "old-unclassified", outcome: "unknown" },
        { requestId: "not-written", outcome: "not-dispatched" },
      ]);
      assert.equal(settled.facts.reconciliation, null);
      assert.deepEqual(settled.dispatch, { operation, requestId: "new" });
      assert.deepEqual(
        settled.facts.unknownCommands,
        pending(
          operation === "send"
            ? { kind: "send", requestId: "new", side: "agentkib", phase: "prepared" }
            : {
                kind: "lease",
                direction: "takeover",
                requestId: "new",
                side: "agentkib",
                phase: "prepared",
              },
        ),
      );
      assert.deepEqual(
        transitionSessionState(settled.facts, {
          ...event,
          expectedRevision: settled.facts.revision,
        }),
        { state: "refused", facts: settled.facts, reason: "request-already-known" },
      );
      assert.deepEqual(
        transitionSessionState(facts, {
          ...event,
          requestId: "already-settled",
          requestKnown: true,
        }),
        { state: "refused", facts, reason: "request-already-known" },
      );
    },
  );

  it("admits the next frame to the existing writer while an earlier result is unknown", () => {
    const old = { kind: "send", requestId: "old", side: "agentkib", phase: "dispatched" } as const;
    const facts = managed({
      managedWriter: "live",
      turn: { phase: "outcome-unknown", turnId: "old-turn", cause: "input-unconfirmed" },
      unknownCommands: pending(old),
    });
    const admission = applied(
      transitionSessionState(facts, {
        kind: "write",
        operation: "send",
        requestId: "next",
        requestKnown: false,
        expectedRevision: facts.revision,
      }),
    );
    assert.deepEqual(admission.dispatch, { operation: "send", requestId: "next" });
    assert.deepEqual(admission.receipts, []);
    assert.deepEqual(
      admission.facts.unknownCommands,
      pending(old, { kind: "send", requestId: "next", side: "agentkib", phase: "prepared" }),
    );
  });

  it("retains an unconfirmed transfer or writer instead of admitting a new write", () => {
    const event = {
      kind: "write",
      operation: "send",
      requestId: "new",
      requestKnown: false,
    } as const;
    const transferring = managed({
      unknownCommands: pending({
        kind: "lease",
        direction: "handback",
        requestId: "transfer",
        side: "agentkib",
        phase: "dispatched",
      }),
    });
    assert.deepEqual(
      transitionSessionState(transferring, { ...event, expectedRevision: transferring.revision }),
      { state: "refused", facts: transferring, reason: "lease-pending" },
    );
    const occupied = managed({ managedWriter: "cleanup-unconfirmed" });
    assert.deepEqual(
      transitionSessionState(occupied, { ...event, expectedRevision: occupied.revision }),
      { state: "refused", facts: occupied, reason: "writer-unconfirmed" },
    );
  });

  it("settles a delivered managed input and retires an unclassified old receipt before handback", () => {
    const old = managed({
      unknownCommands: pending(
        { kind: "send", requestId: "delivered", side: "agentkib", phase: "dispatched" },
        { kind: "unclassified", requestId: "old", side: "unknown", phase: "dispatched" },
        { kind: "settings", requestId: "terminal-setting", side: "terminal", phase: "dispatched" },
      ),
    });
    const contested = applied(transitionSessionState(old, resume(old))).facts;
    const returned = applied(
      transitionSessionState(
        contested,
        automaticHandback(contested, {
          writer: "absent",
          observation: observedTerminal,
          deliveredRequests: new Set(["delivered"]),
        }),
      ),
    );
    assert.deepEqual(returned.receipts, [
      { requestId: "delivered", outcome: "accepted" },
      { requestId: "old", outcome: "unknown" },
    ]);
    assert.deepEqual(
      returned.facts.unknownCommands,
      pending({
        kind: "settings",
        requestId: "terminal-setting",
        side: "terminal",
        phase: "dispatched",
      }),
    );
    assert.equal(returned.facts.managedRecord, "returned");
    assert.equal(returned.dispatch, undefined);
  });

  it.each([
    ["the result omitted a steer UUID", "later-steer"],
    ["the native start frame was absent but stream frames arrived", "original-turn"],
  ])("reconciles after %s without attributing opener proof to the steer", (_fault, turnId) => {
    const facts = managed({
      turn: { phase: "outcome-unknown", turnId, cause: "protocol-stop" },
      unknownCommands: pending(
        { kind: "send", requestId: "opener", side: "agentkib", phase: "dispatched" },
        { kind: "steer", requestId: "later-steer", side: "agentkib", phase: "dispatched" },
        { kind: "settings", requestId: "prepared", side: "agentkib", phase: "prepared" },
      ),
    });
    const state = deriveSessionState(facts);
    assert.equal(state.turn.phase, "outcome-unknown");
    assert.deepEqual(state.controls.send, { state: "enabled" });
    assert.equal(state.controls.assign.state, "enabled");
    assert.deepEqual(shortestPath(facts, "send", []), []);

    const resolveOpener = (facts: SessionStateFacts) => reconcile(facts, ["opener", "prepared"]);
    const result = applied(transitionSessionState(facts, resolveOpener(facts)));
    assert.deepEqual(result.receipts, [
      { requestId: "opener", outcome: "completed" },
      { requestId: "later-steer", outcome: "unknown" },
      { requestId: "prepared", outcome: "not-dispatched" },
    ]);
    assert.deepEqual(result.facts.unknownCommands, pending());
    assert.equal(result.facts.revision, facts.revision + 1);
    assert.deepEqual(result.facts.turn, idle);
    assert.equal(deriveSessionState(result.facts).controls.assign.state, "enabled");
    assert.deepEqual(transitionSessionState(result.facts, resolveOpener(facts)), {
      state: "refused",
      facts: result.facts,
      reason: "stale-revision",
    });
  });

  it.each([
    {
      name: "running managed writer",
      overrides: { managedWriter: "live" },
      reason: "managed-writer-active",
    },
    {
      name: "retiring managed writer",
      overrides: { managedWriter: "retiring" },
      reason: "managed-writer-active",
    },
    {
      name: "unconfirmed managed cleanup",
      overrides: { managedWriter: "cleanup-unconfirmed" },
      reason: "writer-unconfirmed",
    },
    {
      name: "connected terminal",
      overrides: { terminalConnection: "live" },
      reason: "terminal-writer-active",
    },
    {
      name: "terminal gap",
      overrides: { terminalConnection: "gap" },
      reason: "terminal-writer-active",
    },
    {
      name: "external writer",
      overrides: { execution: { owner: "external", evidence: "live" } },
      reason: "external-owner",
    },
    {
      name: "unreadable receipt ledger",
      overrides: { unknownCommands: { knowledge: "unknown" } },
      reason: "state-unknown",
    },
  ] as const)("leaves all facts and receipts alone with $name", ({ overrides, reason }) => {
    const facts = managed({
      turn: { phase: "outcome-unknown", turnId: "stopped", cause: "protocol-stop" },
      unknownCommands: pending({
        kind: "steer",
        requestId: "steer",
        side: "agentkib",
        phase: "dispatched",
      }),
      ...overrides,
    });
    const result = transitionSessionState(facts, reconcile(facts, ["steer"]));
    assert.deepEqual(result, { state: "refused", facts, reason });
    assert.equal(result.facts, facts);
  });

  it("automatically reconciles a cold settings receipt without requiring turn completion", () => {
    const initial = managed();
    const facts = managed({
      turn: { phase: "outcome-unknown", turnId: "old-turn", cause: "runner-lost" },
      unknownCommands: pending({
        kind: "settings",
        requestId: "old-settings",
        side: "agentkib",
        phase: "dispatched",
      }),
      recovery: { ...initial.recovery, automaticReconcile: true },
    });
    const awaitingReceipt = deriveSessionState(facts);
    assert.equal(awaitingReceipt.turn.phase, "outcome-unknown");
    assert.deepEqual(awaitingReceipt.controls.send, { state: "enabled" });
    assert.deepEqual(awaitingReceipt.controls.settings, { state: "enabled" });
    const result = applied(
      transitionSessionState(facts, {
        kind: "reconcile",
        expectedRevision: facts.revision,
        completedRequests: new Set(),
      }),
    );
    assert.deepEqual(result.receipts, [{ requestId: "old-settings", outcome: "unknown" }]);
    const state = deriveSessionState(result.facts);
    assert.equal(state.controls.send.state, "enabled");
    assert.equal(state.controls.settings.state, "enabled");
    assert.equal(state.controls.assign.state, "enabled");
  });

  it("reconciles a persisted starting turn when the original writer is confirmed absent", () => {
    const facts = managed({ turn: { phase: "starting", turnId: "old-start", cause: null } });
    assert.equal(deriveSessionState(facts).turn.cause, "runner-lost");
    const result = applied(transitionSessionState(facts, reconcile(facts)));
    assert.deepEqual(result.receipts, []);
    assert.deepEqual(result.facts.turn, idle);
    assert.equal(deriveSessionState(result.facts).controls.send.state, "enabled");
  });

  it("resolves a stale queue pause without resolving an independently unknown turn", () => {
    const reason = "scheduled-dispatch-unconfirmed";
    const facts = managed({
      turn: { phase: "unknown", turnId: null, cause: null },
      queue: { state: "paused", reason, cause: "unknown" },
    });
    const result = applied(
      transitionSessionState(facts, {
        kind: "reconcile",
        expectedRevision: facts.revision,
        completedRequests: new Set(),
        queueCause: { reason, cause: "absent" },
      }),
    );
    assert.deepEqual(result.receipts, []);
    assert.deepEqual(result.facts.turn, facts.turn);
    const state = deriveSessionState(result.facts);
    assert.deepEqual(state.queue, { state: "running", reason: null });
    assert.equal(state.controls.send.state, "disabled");
  });

  it("only explicitly resumes the queue after retiring an unconfirmed scheduled input", () => {
    const reason = "scheduled-input-unconfirmed" as const;
    const facts = managed({ queue: { state: "paused", reason, cause: "present" } });
    const settled = applied(
      transitionSessionState(facts, {
        kind: "queue-cause-observed",
        expectedRevision: facts.revision,
        reason,
        cause: "absent",
      }),
    ).facts;
    assert.deepEqual(deriveSessionState(settled).queue, { state: "paused", reason });
    assert.deepEqual(deriveSessionState(settled).controls.resumeQueue, { state: "enabled" });
    const resumed = applied(
      transitionSessionState(settled, {
        kind: "resume-queue",
        expectedRevision: settled.revision,
      }),
    ).facts;
    assert.deepEqual(deriveSessionState(resumed).queue, { state: "running", reason: null });
  });

  it("hands back the contested lead and clears a stale scheduler pause independently", () => {
    const facts = managed({
      role: { kind: "lead" },
      projectAgentToolsReady: true,
      recovery: { ...managed().recovery, queueUpdates: true },
      queue: { state: "paused", reason: "scheduled-dispatch-unconfirmed", cause: "present" },
      unknownCommands: pending(
        { kind: "report", requestId: "old-host-report", side: "agentkib", phase: "dispatched" },
        { kind: "settings", requestId: "terminal-settings", side: "terminal", phase: "dispatched" },
      ),
    });
    const resumed = applied(transitionSessionState(facts, resume(facts))).facts;
    const state = deriveSessionState(resumed);
    assert.equal(state.execution.owner, "external");
    assert.deepEqual(state.lease, { state: "pending", reason: "contested" });
    assert.deepEqual(state.controls.send, {
      state: "disabled",
      reason: "lease-contested",
      recoveries: [{ kind: "automatic", signal: "lease-change" }],
    });
    assert.equal(resumed.terminalConnection, "none");
    assert.equal(state.projectAgentToolsReady, null);
    assert.deepEqual(state.queue, { state: "paused", reason: "scheduled-dispatch-unconfirmed" });
    assert.equal(shortestPath(resumed, "report", [automaticHandback]), undefined);
    assert.equal(shortestPath(resumed, "report", [clearScheduledPause]), undefined);
    assert.deepEqual(shortestPath(resumed, "report", [automaticHandback, clearScheduledPause]), [
      "handback",
      "queue-cause-observed",
    ]);

    const returned = applied(transitionSessionState(resumed, automaticHandback(resumed)));
    assert.deepEqual(returned.receipts, [{ requestId: "old-host-report", outcome: "unknown" }]);
    assert.deepEqual(
      returned.facts.unknownCommands,
      pending({
        kind: "settings",
        requestId: "terminal-settings",
        side: "terminal",
        phase: "dispatched",
      }),
    );
    assert.equal(returned.facts.managedWriter, "absent");
    assert.equal(returned.facts.terminalBinding, "retained");
    assert.equal(returned.facts.role, facts.role);
    assert.equal(returned.facts.projectAgentToolsReady, null);
    assert.deepEqual(deriveSessionState(returned.facts).lease, { state: "returned", reason: null });
    assert.equal(deriveSessionState(returned.facts).controls.send.state, "enabled");
    assert.deepEqual(deriveSessionState(returned.facts).controls.report, {
      state: "disabled",
      reason: "queue-paused",
      recoveries: [{ kind: "automatic", signal: "queue-change" }],
    });
    const recovered = applied(
      transitionSessionState(returned.facts, clearScheduledPause(returned.facts)),
    );
    assert.deepEqual(recovered.receipts, []);
    assert.equal(deriveSessionState(recovered.facts).controls.report.state, "enabled");
  });

  it("holds the lease when the resumed terminal is the captured instance or cannot be verified", () => {
    const facts = managed();
    assert.deepEqual(transitionSessionState(facts, resume(facts, newTerminalId)), {
      state: "refused",
      facts,
      reason: "stale-instance",
    });
    assert.deepEqual(
      transitionSessionState(facts, { ...resume(facts, null), identity: { kind: "unreadable" } }),
      { state: "refused", facts, reason: "state-unknown" },
    );
    assert.deepEqual(transitionSessionState(facts, automaticHandback(facts)), {
      state: "refused",
      facts,
      reason: "not-applicable",
    });
  });

  it.each(["captured-terminal-instance", null])(
    "returns the parked session to a verified terminal with captured identity %s",
    (capturedId) => {
      const facts = managed();
      const resumed = applied(transitionSessionState(facts, resume(facts, capturedId))).facts;
      assert.equal(resumed.terminalResumeVerified, true);
      const returned = applied(transitionSessionState(resumed, automaticHandback(resumed)));
      assert.equal(returned.facts.terminalResumeVerified, false);
      assert.equal(returned.facts.managedRecord, "returned");
      assert.equal(returned.facts.execution.owner, "terminal");
      assert.equal(returned.cancelledManagedTurnId, undefined);
      assert.equal(deriveSessionState(returned.facts).controls.send.state, "enabled");
    },
  );

  it("returns the lease to a verified external CLI without claiming a terminal connection", () => {
    const facts = managed({ surface: "remote" });
    const external = { owner: "external", connection: "none" } as const;
    const resumed = applied(
      transitionSessionState(facts, {
        kind: "terminal-resumed",
        expectedRevision: facts.revision,
        observation: external,
        identity: { kind: "verified-process" },
      }),
    ).facts;
    const returned = applied(
      transitionSessionState(
        resumed,
        automaticHandback(resumed, { writer: "absent", observation: external }),
      ),
    );
    assert.equal(returned.facts.terminalResumeVerified, false);
    assert.equal(returned.facts.managedRecord, "returned");
    assert.equal(returned.facts.terminalConnection, "none");
    const state = deriveSessionState(returned.facts);
    assert.equal(state.execution.owner, "external");
    assert.equal(state.controls.send.state, "disabled");
  });

  it("returns the lease after the running managed turn was cancelled and its writer has exited", () => {
    const running = managed({
      managedWriter: "live",
      surface: "remote",
      permitted: new Set(controls.filter((control) => control !== "handback")),
      turn: { phase: "running", turnId: "old-turn", cause: null },
    });
    const contested = applied(transitionSessionState(running, resume(running))).facts;
    const state = deriveSessionState(contested);
    assert.equal(state.controls.handback.state, "hidden");
    assert.deepEqual(state.controls.stop, { state: "enabled" });
    assert.deepEqual(state.controls.send, {
      state: "disabled",
      reason: "lease-contested",
      recoveries: [{ kind: "automatic", signal: "lease-change" }],
    });
    const cancelAndHandback = (facts: SessionStateFacts) =>
      automaticHandback(facts, {
        writer: "absent",
        observation: observedTerminal,
        cancelledManagedTurnId: "old-turn",
      });
    assert.deepEqual(shortestPath(contested, "send", [cancelAndHandback]), ["handback"]);
    const uncertain = transitionSessionState(
      contested,
      automaticHandback(contested, { writer: "cleanup-unconfirmed" }),
    );
    assert.equal(uncertain.state, "pending");
    assert.equal(uncertain.facts.managedRecord, "held");
    assert.equal(uncertain.facts.terminalConnection, "none");
    assert.deepEqual(deriveSessionState(uncertain.facts).lease, {
      state: "pending",
      reason: "writer-unconfirmed",
    });
    const finish = (cancelledManagedTurnId?: string) =>
      transitionSessionState(
        uncertain.facts,
        automaticHandback(uncertain.facts, {
          writer: "absent",
          observation: observedTerminal,
          cancelledManagedTurnId,
        }),
      );
    for (const result of [finish(), finish("other-turn")])
      assert.deepEqual(result, {
        state: "refused",
        facts: uncertain.facts,
        reason: "state-unknown",
      });
    const returned = applied(finish("old-turn"));
    assert.equal(returned.cancelledManagedTurnId, "old-turn");
    assert.equal(returned.facts.managedRecord, "returned");
    assert.equal(returned.facts.managedWriter, "absent");
    assert.equal(returned.facts.execution.owner, "terminal");
  });

  it.each([
    { surface: "desktop", capturedId: "previous-lease" },
    { surface: "remote", capturedId: "previous-lease" },
    { surface: "desktop", capturedId: null },
    { surface: "remote", capturedId: null },
  ] as const)(
    "automatically returns an idle $surface session with old input receipts and lease $capturedId",
    ({ surface, capturedId }) => {
      const pendingInputs = pending(
        { kind: "send", requestId: "old-send", side: "agentkib", phase: "dispatched" },
        { kind: "steer", requestId: "old-steer", side: "agentkib", phase: "dispatched" },
      );
      const cold = managed({
        surface,
        unknownCommands: pendingInputs,
        permitted: new Set(controls.filter((control) => control !== "handback")),
      });
      const contested = applied(transitionSessionState(cold, resume(cold, capturedId))).facts;
      const state = deriveSessionState(contested);
      assert.equal(state.controls.handback.state, surface === "remote" ? "hidden" : "disabled");
      assert.deepEqual(state.controls.send, {
        state: "disabled",
        reason: "lease-contested",
        recoveries: [{ kind: "automatic", signal: "lease-change" }],
      });
      assert.deepEqual(shortestPath(contested, "send", [automaticHandback]), ["handback"]);
      const uncertain = transitionSessionState(
        contested,
        automaticHandback(contested, { writer: "cleanup-unconfirmed" }),
      );
      assert.equal(uncertain.state, "pending");
      assert.deepEqual(uncertain.facts.unknownCommands, pendingInputs);
      const returned = applied(
        transitionSessionState(uncertain.facts, automaticHandback(uncertain.facts)),
      );
      assert.deepEqual(returned.receipts, [
        { requestId: "old-send", outcome: "unknown" },
        { requestId: "old-steer", outcome: "unknown" },
      ]);
      assert.deepEqual(returned.facts.unknownCommands, pending());
      assert.equal(returned.cancelledManagedTurnId, undefined);
      assert.equal(deriveSessionState(returned.facts).controls.send.state, "enabled");
    },
  );

  it.each([
    { observation: { owner: "none", connection: "none" }, reason: "not-applicable" },
    { observation: { ...observedTerminal, connection: "gap" }, reason: "connection-lost" },
  ] as const)(
    "keeps ownership when the requesting terminal is $observation.owner/$observation.connection at confirmation",
    ({ observation, reason }) => {
      const facts = managed();
      const contested = applied(transitionSessionState(facts, resume(facts))).facts;
      assert.deepEqual(
        transitionSessionState(
          contested,
          automaticHandback(contested, {
            writer: "absent",
            observation,
          }),
        ),
        { state: "refused", facts: contested, reason },
      );
    },
  );

  it("does not turn a user pause into an automatic queue resume", () => {
    const facts = managed({ queue: { state: "paused", reason: "user-paused", cause: "present" } });
    const { facts: observed } = applied(
      transitionSessionState(facts, {
        kind: "queue-cause-observed",
        expectedRevision: facts.revision,
        reason: "user-paused",
        cause: "absent",
      }),
    );
    const result = applied(transitionSessionState(observed, handback(observed)));
    assert.deepEqual(deriveSessionState(result.facts).queue, {
      state: "paused",
      reason: "user-paused",
    });
    const { facts: resumed } = applied(
      transitionSessionState(result.facts, {
        kind: "resume-queue",
        expectedRevision: result.facts.revision,
      }),
    );
    assert.deepEqual(deriveSessionState(resumed).queue, { state: "running", reason: null });
    assert.deepEqual(deriveSessionState(resumed).lease, { state: "returned", reason: null });
  });

  it("restarts from the same public state when the persisted facts have not changed", () => {
    const facts = managed({
      turn: { phase: "outcome-unknown", turnId: "stopped", cause: "protocol-stop" },
      queue: { state: "paused", reason: "scheduled-dispatch-unconfirmed", cause: "unknown" },
      unknownCommands: pending({
        kind: "steer",
        requestId: "steer",
        side: "agentkib",
        phase: "dispatched",
      }),
    });
    const { supported, permitted, recovery, ...durable } = facts;
    const restarted = managed({
      ...JSON.parse(JSON.stringify(durable)),
      supported: new Set(supported),
      permitted: new Set(permitted),
      recovery: {
        ...recovery,
        inputPathUpdates: new Set(recovery.inputPathUpdates),
        receiptUpdates: new Set(recovery.receiptUpdates),
      },
    });
    assert.deepEqual(deriveSessionState(restarted), deriveSessionState(facts));
    assert.deepEqual(
      transitionSessionState(restarted, reconcile(restarted)),
      transitionSessionState(facts, reconcile(facts)),
    );
  });
});

import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import {
  REMOTE_ERROR_CODES,
  parseSessionState,
  type SessionUnknownCommandKind,
} from "@agentkib/runtime-protocol";
import {
  classifySessionCommand,
  deriveSessionState,
  deriveSessionStateWithDiagnostics,
  type SessionControl,
  type SessionPendingCommand,
  type SessionStateFacts,
} from "../../../packages/backend/src/sessions/session-state";

const controls = [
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
const kinds = [
  "send",
  "steer",
  "stop",
  "settings",
  "report",
  "lease",
  "interaction",
  "other",
  "unclassified",
] as const;
const owners = ["agentkib", "terminal", "external", "native-app", "none", "unknown"] as const;
const evidence = ["live", "inferred", "unknown"] as const;
const records = ["none", "held", "returned", "invalid"] as const;
const phases = [
  "unknown",
  "idle",
  "starting",
  "running",
  "awaiting-approval",
  "awaiting-answer",
  "outcome-unknown",
] as const;
const terminalReasons = new Set([
  "permission-denied",
  "not-applicable",
  "no-active-turn",
  "owned-by-agentkib",
  "worker-ineligible",
  "session-unavailable",
  "handover-workspace-mismatch",
]);

function rawTurn(phase: SessionStateFacts["turn"]["phase"]): SessionStateFacts["turn"] {
  return {
    phase,
    turnId: phase === "idle" || phase === "unknown" ? null : "turn",
    cause: phase === "outcome-unknown" ? "input-unconfirmed" : null,
  };
}

function commands(
  kinds: readonly SessionUnknownCommandKind[],
  side: SessionPendingCommand["side"] = "agentkib",
): SessionStateFacts["unknownCommands"] {
  return {
    knowledge: "known",
    entries: kinds.map((kind, index) => ({
      requestId: "request-" + index,
      side,
      phase: "dispatched",
      ...(kind === "lease" ? { kind, direction: "takeover" } : { kind }),
    })),
  };
}

function hints(
  overrides: Partial<SessionStateFacts["recovery"]> = {},
): SessionStateFacts["recovery"] {
  return {
    automaticReconcile: false,
    reconnect: false,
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
    ...overrides,
  };
}

function facts(overrides: Partial<SessionStateFacts> = {}): SessionStateFacts {
  return {
    revision: 12,
    execution: { owner: "agentkib", evidence: "live" },
    managedRecord: "held",
    managedWriter: "live",
    terminalConnection: "none",
    terminalBinding: "none",
    surface: "desktop",
    turn: rawTurn("idle"),
    unknownCommands: commands([]),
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
    canActivate: false,
    canStageSettings: true,
    terminalModelPicker: false,
    terminalResumeVerified: false,
    compacting: false,
    handover: "unavailable",
    recovery: hints(),
    ...overrides,
  };
}

function stateWithRecovery(input: SessionStateFacts) {
  const { state, missingRecovery } = deriveSessionStateWithDiagnostics(input);
  if (missingRecovery.length)
    assert.fail(
      JSON.stringify({ input, missingRecovery }, (_key, value) =>
        value instanceof Set ? [...value] : value,
      ),
    );
  for (const entry of Object.values(state.controls)) {
    if (entry.state !== "disabled") continue;
    assert.equal(
      entry.recoveries.some(({ kind }) => kind === "terminal"),
      terminalReasons.has(entry.reason),
    );
    for (const exit of entry.recoveries) {
      if (exit.kind !== "action") continue;
      assert.notEqual(exit.action, "reconcile");
      assert.notEqual(exit.action, "retry");
      if (
        exit.action === "end-process" ||
        (exit.action === "fork" && entry.reason !== "handover-workspace-mismatch")
      )
        assert.equal(state.lease.reason, "writer-unconfirmed");
    }
  }
  return state;
}

function enabledFacts(control: SessionControl): SessionStateFacts {
  if (control === "takeover") {
    return facts({
      execution: { owner: "terminal", evidence: "live" },
      managedRecord: "none",
      managedWriter: "absent",
      terminalConnection: "live",
      handover: "available",
    });
  }
  if (control === "endProcess")
    return facts({
      managedWriter: "cleanup-unconfirmed",
      recovery: hints({ canEndProcess: true }),
    });
  if (control === "fork")
    return facts({
      managedWriter: "cleanup-unconfirmed",
      recovery: hints({ canFork: true }),
    });
  if (control === "resumeQueue")
    return facts({ queue: { state: "paused", reason: "user-paused", cause: "present" } });
  if (control === "answer") return facts({ turn: rawTurn("awaiting-answer") });
  if (control === "approve") return facts({ turn: rawTurn("awaiting-approval") });
  if (control === "steer" || control === "queue" || control === "stop")
    return facts({ turn: rawTurn("running") });
  return facts();
}

describe("session state v1", () => {
  it("probes unknown ownership instead of exposing retry or waiting for a turn event", () => {
    const state = stateWithRecovery(
      facts({
        execution: { owner: "agentkib", evidence: "unknown" },
        recovery: hints({ turnUpdates: true }),
      }),
    );
    expect(state.execution).toEqual({ owner: "unknown", evidence: "unknown" });
    expect(state.controls.send).toEqual({
      state: "disabled",
      reason: "state-unknown",
      recoveries: [{ kind: "automatic", signal: "state-probe" }],
    });
    expect(state.controls).not.toHaveProperty("reconcile");
  });

  it("reports missing takeover recovery and only announces receipt settlement once it is scheduled", () => {
    const input = {
      ...enabledFacts("takeover"),
      unknownCommands: commands(["unclassified"], "unknown"),
    };
    const { state, missingRecovery } = deriveSessionStateWithDiagnostics(input);
    expect(state.controls.takeover).toEqual({
      state: "disabled",
      reason: "command-outcome-unknown",
      recoveries: [{ kind: "automatic", signal: "state-probe" }],
    });
    expect(missingRecovery).toContainEqual({
      control: "takeover",
      reason: "command-outcome-unknown",
    });
    expect(
      deriveSessionState({ ...input, recovery: hints({ automaticReconcile: true }) }).controls
        .takeover,
    ).toMatchObject({ recoveries: [{ kind: "automatic", signal: "receipt-reconciled" }] });
  });

  it("guards the writer's lease and leaves ordinary pending receipts out of control admission", () => {
    for (const control of controls) {
      const base = enabledFacts(control);
      assert.equal(deriveSessionState(base).controls[control].state, "enabled", control);
      for (const kind of kinds) {
        const state = deriveSessionState({
          ...base,
          unknownCommands: commands([kind], control === "takeover" ? "terminal" : "agentkib"),
        });
        const guarded =
          kind === "lease" ||
          (kind === "unclassified" && (control === "handback" || control === "takeover"));
        assert.equal(
          state.controls[control].state,
          guarded ? "disabled" : "enabled",
          control + ":" + kind,
        );
      }
    }
  });

  it.each([undefined, null, { phase: "reconciling" }, { phase: "unconfirmed" }] as const)(
    "projects receipt activity without changing the current writer's controls (%j)",
    (reconciliation) => {
      const base = facts({ reconciliation, turn: rawTurn("outcome-unknown") });
      for (const managedWriter of ["absent", "live"] as const) {
        const current = { ...base, managedWriter };
        const outcome = deriveSessionState({
          ...current,
          unknownCommands: commands(["steer", "settings"]),
        });
        if (reconciliation === undefined) expect(outcome).not.toHaveProperty("reconciliation");
        else expect(outcome.reconciliation).toEqual(reconciliation);
        for (const control of ["send", "settings", "assign"] as const)
          expect(outcome.controls[control]).toEqual({ state: "enabled" });
        expect(outcome.turn.phase).toBe("outcome-unknown");
        expect(outcome.controls.fork.state).toBe("disabled");
        expect(outcome.controls.endProcess.state).toBe("disabled");
        expect(parseSessionState(outcome)).toEqual(outcome);
      }
    },
  );

  it("uses the no-writer admission path even when the previous turn's result is unknown", () => {
    const base = facts({
      execution: { owner: "none", evidence: "live" },
      managedRecord: "none",
      managedWriter: "absent",
      canActivate: true,
    });
    const open = deriveSessionState({
      ...base,
      turn: rawTurn("outcome-unknown"),
      unknownCommands: commands(["send"]),
      reconciliation: { phase: "unconfirmed" },
    });
    expect(open.controls.send).toEqual({ state: "enabled" });
    expect(open.controls.takeover).toEqual({ state: "enabled" });
    expect(open.controls.settings).toEqual({ state: "enabled" });
    expect(open.turn.phase).toBe("outcome-unknown");
    expect(open.controls.assign).toMatchObject({ reason: "activation-required" });
  });

  it.each(["desktop", "remote"] as const)(
    "offers a verified fork independently of process recovery after a workspace mismatch on %s",
    (surface) => {
      const base = {
        ...enabledFacts("takeover"),
        surface,
        handover: "wrong-workspace",
        recovery: hints({ canEndProcess: true, canFork: true }),
      } as const;
      const mismatch = {
        state: "disabled",
        reason: "handover-workspace-mismatch",
        recoveries: [{ kind: "terminal" }, { kind: "action", action: "fork" }],
      };
      const state = deriveSessionState(base);
      expect(state.controls.takeover).toEqual(mismatch);
      expect(state.controls.send.state).toBe("enabled");
      expect(state.controls.fork.state).toBe("enabled");
      expect(state.controls.endProcess.state).toBe("disabled");
      expect(parseSessionState(state)).toEqual(state);

      const disconnected = deriveSessionState({
        ...base,
        execution: { owner: "none", evidence: "live" },
        terminalConnection: "none",
      });
      expect(disconnected.controls.send).toEqual(mismatch);
      expect(disconnected.controls.fork.state).toBe("enabled");
      expect(parseSessionState(disconnected)).toEqual(disconnected);
    },
  );

  it.each(["desktop", "remote"] as const)(
    "keeps fresh controls available beside historical receipts on %s",
    (surface) => {
      const base = facts({
        surface,
        managedWriter: "absent",
        turn: rawTurn("outcome-unknown"),
        recovery: hints({ automaticReconcile: true, canEndProcess: true, canFork: true }),
      });
      const historical = stateWithRecovery({
        ...base,
        unknownCommands: commands(
          kinds.filter((kind) => kind !== "lease" && kind !== "unclassified"),
        ),
      });
      expect(historical.turn.phase).toBe("outcome-unknown");
      for (const control of ["send", "settings", "assign"] as const)
        expect(historical.controls[control]).toEqual({ state: "enabled" });
      expect(historical.controls.fork.state).toBe("disabled");
      expect(historical.controls.endProcess.state).toBe("disabled");
      expect(historical.controls.stop).toMatchObject({ reason: "no-active-turn" });
      expect(historical.controls.approve).toMatchObject({ reason: "not-applicable" });
      expect(parseSessionState(historical)).toEqual(historical);

      const transfer = stateWithRecovery({
        ...base,
        recovery: hints({ leaseUpdates: true, automaticReconcile: true }),
        unknownCommands: commands(["lease"]),
      });
      expect(transfer.controls.send).toMatchObject({
        reason: "lease-pending",
        recoveries: [{ kind: "automatic", signal: "lease-change" }],
      });
    },
  );

  it("gives each other known takeover prerequisite a recovery linked to what is missing", () => {
    const base = enabledFacts("takeover");
    for (const [handover, recovery, expected] of [
      ["needs-settings", hints(), { kind: "action", action: "configure-handover" }],
      [
        "awaiting-report",
        hints({ automaticReconcile: true }),
        { kind: "automatic", signal: "receipt-reconciled" },
      ],
      [
        "awaiting-owner",
        hints({ ownershipUpdates: true }),
        { kind: "automatic", signal: "ownership-change" },
      ],
    ] as const) {
      const state = deriveSessionState({ ...base, handover, recovery });
      expect(state.controls.takeover).toEqual({
        state: "disabled",
        reason: "handover-unavailable",
        recoveries: [expected],
      });
      expect(parseSessionState(state)).toEqual(state);
    }
  });

  it("binds a pending lease to the ledger only for takeover and handback receipts", () => {
    const contested = facts({
      execution: { owner: "external", evidence: "live" },
      managedWriter: "absent",
    });
    expect(deriveSessionState(contested).lease).toEqual({ state: "pending", reason: "contested" });
    const cleanup = { ...contested, managedWriter: "cleanup-unconfirmed" } as const;
    expect(deriveSessionState(cleanup).lease).toEqual({
      state: "pending",
      reason: "writer-unconfirmed",
    });
    const takeover = classifySessionCommand("adopt-terminal", {
      requestId: "takeover",
      side: "agentkib",
      phase: "dispatched",
    });
    const release = classifySessionCommand("release", {
      requestId: "release",
      side: "agentkib",
      phase: "prepared",
    });
    for (const [entries, reason] of [
      [[takeover], "takeover-unconfirmed"],
      [[takeover, release], "handback-unconfirmed"],
    ] as const) {
      const state = deriveSessionState({
        ...cleanup,
        unknownCommands: { knowledge: "known", entries },
      });
      expect(state.lease).toEqual({ state: "pending", reason });
      expect(state.unknownCommands.kinds).toEqual(["lease"]);
      expect(parseSessionState(state)).toEqual(state);
    }
  });

  it("preserves PA-5 local candidate refusals and independent tool readiness", () => {
    for (const [role, detail] of [
      [{ kind: "lead" }, REMOTE_ERROR_CODES.sessionIsAProjectAgent],
      [{ kind: "worker", leadId: "own-lead" }, REMOTE_ERROR_CODES.sessionIsAWorker],
    ] as const) {
      const state = deriveSessionState(
        facts({ role, workerEligibility: { available: null }, projectAgentToolsReady: false }),
      );
      expect(state.controls.assign).toMatchObject({ reason: "worker-ineligible", detail });
      expect(state.projectAgentToolsReady).toBe(false);
    }
    const unknown = deriveSessionState(
      facts({ role: { kind: "unknown" }, projectAgentToolsReady: null }),
    );
    expect(unknown.controls.assign).toMatchObject({ reason: "state-unknown" });
    const refused = deriveSessionState(
      facts({
        workerEligibility: { available: false, reason: REMOTE_ERROR_CODES.workerProbeFailed },
      }),
    );
    expect(refused.controls.assign).toEqual({
      state: "disabled",
      reason: "state-unknown",
      detail: REMOTE_ERROR_CODES.workerProbeFailed,
      recoveries: [{ kind: "automatic", signal: "state-probe" }],
    });
    expect(deriveSessionState(facts({ projectAgentToolsReady: false })).controls.assign.state).toBe(
      "enabled",
    );
  });

  it("keeps the stop path recoverable while the runner is starting", () => {
    const state = deriveSessionState(
      facts({
        managedWriter: "starting",
        turn: rawTurn("starting"),
        recovery: hints({ turnUpdates: true }),
      }),
    );
    expect(state.controls.stop).toEqual({
      state: "disabled",
      reason: "turn-active",
      recoveries: [{ kind: "automatic", signal: "turn-change" }],
    });
  });

  it("projects model ownership and desktop-only recovery without mixing terminal and managed controls", () => {
    const terminal = enabledFacts("takeover");
    const local = deriveSessionState({ ...terminal, terminalModelPicker: true });
    expect(local.modelEntry).toBe("terminal");
    expect(local.controls.settings).toMatchObject({
      reason: "terminal-settings",
      recoveries: [{ kind: "action", action: "open-model-picker" }],
    });
    const remote = deriveSessionState({
      ...terminal,
      terminalModelPicker: true,
      surface: "remote",
    });
    expect(remote.modelEntry).toBe("display-only");
    expect(remote.controls.settings).toMatchObject({
      recoveries: [{ kind: "action", action: "takeover" }],
    });
    expect(remote.controls.handback.state).toBe("hidden");
    const gap = deriveSessionState({
      ...terminal,
      terminalConnection: "gap",
      terminalModelPicker: true,
    });
    expect(gap.modelEntry).toBe("display-only");
    expect(deriveSessionState(facts({ terminalModelPicker: true })).modelEntry).toBe("agentkib");
  });

  it.each(["desktop", "remote"] as const)(
    "uses the actual send-readiness signal after the terminal turn falls idle on %s",
    (surface) => {
      const base = {
        ...enabledFacts("takeover"),
        surface,
        terminalBinding: "retained",
        sendPath: "awaiting-ack",
      } as const;
      const state = stateWithRecovery({
        ...base,
        recovery: hints({ inputPathUpdates: new Set(["send"]) }),
      });
      expect(state.turn.phase).toBe("idle");
      expect(state.controls.send).toMatchObject({
        reason: "awaiting-send-ack",
        recoveries: [{ kind: "automatic", signal: "control-readiness" }],
      });
      const withoutSignal = { ...base, recovery: hints({ turnUpdates: true }) };
      expect(deriveSessionStateWithDiagnostics(withoutSignal).missingRecovery).toContainEqual({
        control: "send",
        reason: "awaiting-send-ack",
      });
      assert.throws(() => stateWithRecovery(withoutSignal), /awaiting-send-ack/);
    },
  );

  it.each(["desktop", "remote"] as const)(
    "waits for an external process without guessing that it resumed a managed session on %s",
    (surface) => {
      const input = facts({
        surface,
        execution: { owner: "external", evidence: "live" },
        managedRecord: "none",
        managedWriter: "absent",
        terminalBinding: "none",
        recovery: hints({ ownershipUpdates: true }),
      });
      const state = stateWithRecovery(input);
      expect(state.lease).toEqual({ state: "none", reason: null });
      expect(state.controls.send).toMatchObject({
        reason: "external-owner",
        recoveries: [{ kind: "automatic", signal: "ownership-change" }],
      });
      const contested = stateWithRecovery({ ...input, managedRecord: "held" });
      expect(contested.controls.send).toMatchObject({
        reason: "lease-contested",
        recoveries:
          surface === "desktop"
            ? [{ kind: "action", action: "handback" }]
            : [{ kind: "automatic", signal: "ownership-change" }],
      });
      expect(contested.controls.handback.state).toBe(surface === "desktop" ? "enabled" : "hidden");
    },
  );

  it.each(["desktop", "remote"] as const)(
    "requires a safe, authorized recovery when process exit is unconfirmed on %s",
    (surface) => {
      const input = facts({
        surface,
        managedWriter: "cleanup-unconfirmed",
        turn: rawTurn("outcome-unknown"),
        recovery: hints({ canEndProcess: true, canFork: true }),
      });
      expect(stateWithRecovery(input).controls.send).toMatchObject({
        reason: "writer-unconfirmed",
        recoveries: [
          { kind: "action", action: "end-process" },
          { kind: "action", action: "fork" },
        ],
      });
      const forkOnly = stateWithRecovery({
        ...input,
        permitted: new Set(controls.filter((control) => control !== "endProcess")),
      });
      expect(forkOnly.controls.endProcess).toMatchObject({ reason: "permission-denied" });
      expect(forkOnly.controls.send).toMatchObject({
        recoveries: [{ kind: "action", action: "fork" }],
      });
      const withoutSafeActions = { ...input, recovery: hints() };
      expect(deriveSessionStateWithDiagnostics(withoutSafeActions).missingRecovery).toContainEqual({
        control: "send",
        reason: "writer-unconfirmed",
      });
      assert.throws(() => stateWithRecovery(withoutSafeActions), /writer-unconfirmed/);
    },
  );

  it.each([true, false])(
    "shows host restart for a confirmed writer fence with fork permission %s",
    (mayFork) => {
      const input = facts({
        surface: "remote",
        managedWriter: "cleanup-unconfirmed",
        turn: rawTurn("outcome-unknown"),
        recovery: hints({ canFork: true, hostRestart: true }),
        permitted: new Set(controls.filter((control) => mayFork || control !== "fork")),
      });
      const state = stateWithRecovery(input);
      expect(state.controls.fork.state).toBe(mayFork ? "enabled" : "disabled");
      expect(state.controls.send).toEqual({
        state: "disabled",
        reason: "writer-unconfirmed",
        recoveries: [
          ...(mayFork ? [{ kind: "action", action: "fork" }] : []),
          { kind: "automatic", signal: "host-restart" },
        ],
      });
    },
  );

  it("classifies only known operations and determines lease direction from the operation", () => {
    const scope = { requestId: "request", side: "agentkib", phase: "dispatched" } as const;
    expect(classifySessionCommand("release", scope)).toMatchObject({
      kind: "lease",
      direction: "handback",
    });
    expect(classifySessionCommand("adopt-terminal", scope)).toMatchObject({
      kind: "lease",
      direction: "takeover",
    });
    for (const [operation, kind] of [
      ["queue-steer", "steer"],
      ["send", "send"],
      ["orchestration-report", "report"],
      ["settings", "settings"],
      ["approve", "interaction"],
      ["stop", "stop"],
      ["goal-clear", "other"],
      ["delete", "unclassified"],
      [undefined, "unclassified"],
      ["goal-unknown", "unclassified"],
    ])
      expect(classifySessionCommand(operation, scope).kind).toBe(kind);
    expect(classifySessionCommand("queue-add", { ...scope, side: "terminal" }).kind).toBe("steer");
    expect(classifySessionCommand("queue-add", scope).kind).toBe("other");
  });

  it.each(["desktop", "remote"] as const)(
    "has a real recovery for %s across every ledger subset and ownership shape",
    (surface) => {
      const ledger = Array.from({ length: 2 ** kinds.length }, (_, mask) =>
        commands(kinds.filter((_, bit) => (mask & (1 << bit)) !== 0)),
      );
      ledger.push({ knowledge: "unknown" });
      let count = 0;
      for (const unknownCommands of ledger)
        for (const phase of phases)
          for (const owner of owners)
            for (const level of evidence)
              for (const managedRecord of records) {
                const state = stateWithRecovery(
                  facts({
                    surface,
                    execution: { owner, evidence: level },
                    managedRecord,
                    managedWriter:
                      managedRecord === "held" && phase !== "idle" && phase !== "outcome-unknown"
                        ? "live"
                        : "absent",
                    terminalConnection: owner === "terminal" ? "live" : "none",
                    terminalBinding: owner === "terminal" ? "retained" : "none",
                    turn: rawTurn(phase),
                    unknownCommands,
                    handover: "available",
                    terminalResumeVerified:
                      managedRecord === "held" && owner === "terminal" && level === "live",
                    recovery: hints({
                      // These are the events the owner, lease and ledger observers deliver.
                      automaticReconcile: true,
                      ownershipUpdates: true,
                      leaseUpdates:
                        unknownCommands.knowledge === "known" &&
                        unknownCommands.entries.some(({ kind }) => kind === "lease"),
                      turnUpdates: phase !== "idle",
                      receiptUpdates: new Set(
                        unknownCommands.knowledge === "known"
                          ? ["turn", ...unknownCommands.entries.map(({ kind }) => kind)]
                          : ["ledger"],
                      ),
                    }),
                  }),
                );
                if (state.execution.owner === "unknown" || unknownCommands.knowledge === "unknown")
                  assert.notEqual(state.controls.send.state, "enabled");
                if (count++ % 4096 === 0) assert(parseSessionState(state));
              }
      expect(count).toBe(258552);
    },
    30_000,
  );
});

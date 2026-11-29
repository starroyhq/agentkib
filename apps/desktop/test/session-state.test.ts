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
  "reconcile",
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
    if (entry.recoveries.some((exit) => exit.kind === "action" && exit.action === "retry"))
      assert.equal(entry.reason, "state-unknown");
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
  if (control === "fork") return facts({ recovery: hints({ canFork: true }) });
  if (control === "resumeQueue")
    return facts({ queue: { state: "paused", reason: "user-paused", cause: "present" } });
  if (control === "answer") return facts({ turn: rawTurn("awaiting-answer") });
  if (control === "approve") return facts({ turn: rawTurn("awaiting-approval") });
  if (control === "steer" || control === "queue" || control === "stop")
    return facts({ turn: rawTurn("running") });
  return facts();
}

const alwaysFenced = ["lease", "unclassified"] as const;
const expectedFences: Record<
  Exclude<SessionControl, "reconcile" | "endProcess">,
  readonly SessionUnknownCommandKind[]
> = {
  send: ["send", "steer", ...alwaysFenced],
  steer: alwaysFenced,
  queue: alwaysFenced,
  stop: ["stop", ...alwaysFenced],
  settings: ["settings", ...alwaysFenced],
  assign: ["send", "steer", "stop", ...alwaysFenced],
  takeover: ["send", "steer", "report", "interaction", ...alwaysFenced],
  handback: alwaysFenced,
  fork: [],
  report: ["send", "report", ...alwaysFenced],
  resumeQueue: alwaysFenced,
  answer: ["interaction", ...alwaysFenced],
  approve: ["interaction", ...alwaysFenced],
};

describe("session state v1", () => {
  it("does not allow an unrelated turn update to recover unknown ownership", () => {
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
      recoveries: [{ kind: "action", action: "retry" }],
    });
  });

  it("falls back to a read retry and surfaces a diagnostic instead of turning missing proof into terminal", () => {
    const input = facts({
      turn: rawTurn("outcome-unknown"),
      unknownCommands: commands(["steer", "send"]),
      recovery: hints({ receiptUpdates: new Set(["settings"]), turnUpdates: true }),
      supported: new Set(["send"]),
    });
    const outcome = deriveSessionStateWithDiagnostics(input);
    expect(outcome.state.controls.send).toEqual({
      state: "disabled",
      reason: "state-unknown",
      recoveries: [{ kind: "action", action: "retry" }],
    });
    expect(outcome.missingRecovery).toEqual([
      { control: "send", reason: "command-outcome-unknown" },
    ]);
    expect(outcome.state.controls.reconcile).toEqual({ state: "hidden" });
    assert.throws(() => stateWithRecovery(input), /command-outcome-unknown/);
  });

  it("fences each command type in both directions and only blocks the same report", () => {
    for (const [control, blocked] of Object.entries(expectedFences) as Array<
      [Exclude<SessionControl, "reconcile" | "endProcess">, readonly SessionUnknownCommandKind[]]
    >) {
      const base = enabledFacts(control);
      assert.equal(deriveSessionState(base).controls[control].state, "enabled", control);
      for (const kind of kinds) {
        const state = deriveSessionState({
          ...base,
          reportRequestId: "request-0",
          unknownCommands: commands([kind], control === "takeover" ? "terminal" : "agentkib"),
        });
        assert.equal(
          state.controls[control].state,
          blocked.includes(kind) ? "disabled" : "enabled",
          control + ":" + kind,
        );
      }
    }
    expect(
      deriveSessionState(
        facts({
          reportRequestId: "different",
          unknownCommands: commands(["report"]),
        }),
      ).controls.report.state,
    ).toBe("enabled");
  });

  it("only fences an orphaned settings receipt while a writer may remain", () => {
    const base = facts({ unknownCommands: commands(["settings"]) });
    const live = deriveSessionState(base);
    expect(live.controls.settings.state).toBe("disabled");
    expect(live.controls.send.state).toBe("enabled");
    expect(live.controls.assign.state).toBe("enabled");
    expect(live.controls.handback.state).toBe("enabled");
    const cold = deriveSessionState({ ...base, managedWriter: "absent" });
    expect(cold.controls.settings.state).toBe("enabled");
    expect(cold.controls.reconcile.state).toBe("enabled");
  });

  it("exposes the host's ongoing reconciliation without extending command fences", () => {
    const state = deriveSessionState(
      facts({
        unknownCommands: commands(["settings"]),
        reconciliation: { phase: "reconciling" },
        recovery: hints({ canEndProcess: true, canFork: true }),
      }),
    );
    expect(state.reconciliation).toEqual({ phase: "reconciling" });
    const wait = [{ kind: "automatic", signal: "reconcile-ready" }];
    for (const control of ["reconcile", "endProcess", "fork"] as const)
      expect(state.controls[control]).toEqual({
        state: "disabled",
        reason: "reconciling",
        recoveries: wait,
      });
    expect(state.controls.settings).toEqual({
      state: "disabled",
      reason: "command-outcome-unknown",
      recoveries: wait,
    });
    expect(state.controls.send.state).toBe("enabled");
    expect(state.controls.assign.state).toBe("enabled");
    expect(parseSessionState(state)).toEqual(state);
  });

  it.each(["desktop", "remote"] as const)(
    "projects independently authorized recovery actions after failure on %s",
    (surface) => {
      const base = facts({
        surface,
        turn: rawTurn("outcome-unknown"),
        reconciliation: { phase: "reconcile-failed", reason: "outcome-unknown" },
        recovery: hints({ canEndProcess: true, canFork: true }),
      });
      const full = deriveSessionState(base);
      expect(full.reconciliation).toEqual(base.reconciliation);
      expect(full.controls.endProcess.state).toBe("enabled");
      expect(full.controls.fork.state).toBe("enabled");
      expect(full.controls.send).toEqual({
        state: "disabled",
        reason: "outcome-unknown",
        recoveries: [
          { kind: "action", action: "end-process" },
          { kind: "action", action: "fork" },
        ],
      });
      expect(parseSessionState(full)).toEqual(full);

      const forkOnly = deriveSessionState({
        ...base,
        recovery: hints({ canFork: true }),
      });
      expect(forkOnly.controls.endProcess).toMatchObject({
        state: "disabled",
        reason: "not-applicable",
      });
      expect(forkOnly.controls.send).toMatchObject({
        recoveries: [{ kind: "action", action: "fork" }],
      });
      const endOnly = deriveSessionState({
        ...base,
        permitted: new Set(controls.filter((control) => control !== "fork")),
      });
      expect(endOnly.controls.fork).toMatchObject({
        state: "disabled",
        reason: "permission-denied",
      });
      expect(endOnly.controls.send).toMatchObject({
        recoveries: [{ kind: "action", action: "end-process" }],
      });
    },
  );

  it.each([false, true])(
    "keeps the original primary recovery on failure (automatic=%s)",
    (automaticReconcile) => {
      const base = facts({
        managedWriter: "absent",
        turn: rawTurn("outcome-unknown"),
        recovery: hints({ automaticReconcile, canFork: true }),
      });
      const primary = automaticReconcile
        ? { kind: "automatic", signal: "receipt-reconciled" }
        : { kind: "action", action: "reconcile" };
      expect(deriveSessionState(base).controls.send).toMatchObject({ recoveries: [primary] });
      const { state, missingRecovery } = deriveSessionStateWithDiagnostics({
        ...base,
        reconciliation: { phase: "reconcile-failed", reason: "outcome-unknown" },
      });
      expect(missingRecovery).toEqual([]);
      expect(state.controls.send).toMatchObject({
        reason: "outcome-unknown",
        recoveries: [primary, { kind: "action", action: "fork" }],
      });
      expect(state.controls.endProcess).toMatchObject({ state: "disabled" });
      expect(state.controls.fork).toEqual({ state: "enabled" });
      expect(parseSessionState(state)).toEqual(state);
    },
  );

  it.each(["desktop", "remote"] as const)(
    "adds independently available recoveries after a failed reconciliation of a contested lease on %s",
    (surface) => {
      const input = facts({
        surface,
        execution: { owner: "external", evidence: "live" },
        managedWriter: "absent",
        recovery: hints({ ownershipUpdates: true, canFork: true }),
      });
      const primary =
        surface === "desktop"
          ? { kind: "action", action: "handback" }
          : { kind: "automatic", signal: "ownership-change" };
      const blocked = {
        state: "disabled",
        reason: "lease-contested",
        recoveries: [primary],
      };
      expect(stateWithRecovery(input).controls.send).toEqual(blocked);

      const reconciliation = { phase: "reconcile-failed", reason: "writer-unconfirmed" } as const;
      const forkOnly = stateWithRecovery({ ...input, reconciliation });
      expect(forkOnly.controls.endProcess).toMatchObject({ state: "disabled" });
      expect(forkOnly.controls.fork).toEqual({ state: "enabled" });
      expect(forkOnly.controls.send).toEqual({
        ...blocked,
        recoveries: [primary, { kind: "action", action: "fork" }],
      });

      const both = stateWithRecovery({
        ...input,
        managedWriter: "live",
        reconciliation,
        recovery: hints({ ownershipUpdates: true, canEndProcess: true, canFork: true }),
      });
      expect(both.controls.endProcess).toEqual({ state: "enabled" });
      expect(both.controls.fork).toEqual({ state: "enabled" });
      expect(both.controls.send).toEqual({
        ...blocked,
        recoveries: [
          primary,
          { kind: "action", action: "end-process" },
          { kind: "action", action: "fork" },
        ],
      });
      expect(parseSessionState(both)).toEqual(both);
    },
  );

  it("keeps the primary read retry when the session facts are still unknown", () => {
    const base = facts({
      execution: { owner: "unknown", evidence: "unknown" },
      reachability: "unknown",
      recovery: hints({ canFork: true }),
    });
    const primary = { kind: "action", action: "retry" };
    expect(deriveSessionState(base).controls.send).toMatchObject({
      reason: "state-unknown",
      recoveries: [primary],
    });
    const { state, missingRecovery } = deriveSessionStateWithDiagnostics({
      ...base,
      reconciliation: { phase: "reconcile-failed", reason: "state-unknown" },
    });
    expect(missingRecovery).toEqual([]);
    expect(state.controls.send).toMatchObject({
      reason: "state-unknown",
      recoveries: [primary, { kind: "action", action: "fork" }],
    });
    expect(parseSessionState(state)).toEqual(state);
  });

  it("requires verified writer absence to allow reconciliation and returns the correct recovery", () => {
    const base = facts({ turn: rawTurn("outcome-unknown"), unknownCommands: commands(["steer"]) });
    const absent = deriveSessionState({ ...base, managedWriter: "absent" });
    expect(absent.controls.reconcile.state).toBe("enabled");
    expect(absent.controls.send).toMatchObject({
      reason: "outcome-unknown",
      recoveries: [{ kind: "action", action: "reconcile" }],
    });
    expect(absent.controls.handback.state).toBe("enabled");
    const automatic = deriveSessionState({
      ...base,
      managedWriter: "absent",
      recovery: hints({ automaticReconcile: true }),
    });
    expect(automatic.controls.send).toMatchObject({
      recoveries: [{ kind: "automatic", signal: "receipt-reconciled" }],
    });
    const unverified = deriveSessionState({
      ...base,
      managedWriter: "absent",
      execution: { owner: "agentkib", evidence: "inferred" },
      permitted: new Set(["reconcile", "send"]),
    });
    expect(unverified.controls.reconcile.state).toBe("disabled");
    expect(unverified.controls.send).toMatchObject({
      recoveries: [{ kind: "action", action: "retry" }],
    });
    expect(
      deriveSessionState({
        ...base,
        managedWriter: "cleanup-unconfirmed",
        recovery: hints({ canEndProcess: true, canFork: true }),
      }).controls.send,
    ).toMatchObject({
      reason: "writer-unconfirmed",
      recoveries: [
        { kind: "action", action: "end-process" },
        { kind: "action", action: "fork" },
      ],
    });
  });

  it.each(["desktop", "remote"] as const)(
    "keeps the original takeover terminal but allows an authorized, verified fork on %s",
    (surface) => {
      const base = { ...enabledFacts("takeover"), surface, handover: "wrong-workspace" } as const;
      const forkable = { ...base, recovery: hints({ canFork: true }) };
      const state = deriveSessionState(forkable);
      const mismatch = {
        state: "disabled",
        reason: "handover-workspace-mismatch",
        recoveries: [{ kind: "terminal" }, { kind: "action", action: "fork" }],
      };
      expect(state.controls.takeover).toEqual(mismatch);
      expect(state.controls.send.state).toBe("enabled");
      expect(state.controls.fork.state).toBe("enabled");
      expect(parseSessionState(state)).toEqual(state);

      const disconnected = deriveSessionState({
        ...forkable,
        execution: { owner: "none", evidence: "live" },
        terminalConnection: "none",
      });
      expect(disconnected.controls.send).toEqual(mismatch);
      expect(disconnected.controls.fork.state).toBe("enabled");
      expect(parseSessionState(disconnected)).toEqual(disconnected);

      for (const blocked of [
        deriveSessionState(base),
        deriveSessionState({
          ...forkable,
          permitted: new Set(controls.filter((control) => control !== "fork")),
        }),
      ]) {
        expect(blocked.controls.fork.state).toBe("disabled");
        expect(blocked.controls.takeover).toEqual({
          ...mismatch,
          recoveries: [{ kind: "terminal" }],
        });
        expect(parseSessionState(blocked)).toEqual(blocked);
      }
    },
  );

  it("gives each other known takeover prerequisite a recovery linked to what is missing", () => {
    const base = enabledFacts("takeover");
    for (const [handover, recovery, expected] of [
      ["needs-settings", hints(), { kind: "action", action: "configure-handover" }],
      [
        "awaiting-report",
        hints({ receiptUpdates: new Set(["report"]) }),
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
      recoveries: [{ kind: "action", action: "retry" }],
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
    expect(classifySessionCommand("queue-add", scope).kind).toBe("unclassified");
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
                      ownershipUpdates:
                        owner === "external" || owner === "terminal" || owner === "native-app",
                      leaseUpdates:
                        unknownCommands.knowledge === "known" &&
                        unknownCommands.entries.some(({ kind }) => kind === "lease"),
                      turnUpdates: phase !== "idle" && phase !== "unknown",
                      receiptUpdates: new Set(
                        unknownCommands.knowledge === "known"
                          ? ["turn", ...unknownCommands.entries.map(({ kind }) => kind)]
                          : [],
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

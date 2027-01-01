import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodexAppServerSession } from "../../../packages/backend/src/agents/codex/codex-app-server";
import {
  CodexFollowerConnection,
  codexFollowerManifestSupportsSettings,
} from "../../../packages/backend/src/agents/codex/codex-follower-connection";
import { CodexFollowerBridge } from "../../../packages/backend/src/agents/codex/codex-follower-bridge";
import { CodexFollowerState } from "../../../packages/backend/src/agents/codex/codex-follower-state";
import {
  ManagedCodexEventBridge,
  ManagedCodexState,
} from "../../../packages/backend/src/agents/codex/managed-codex-state";
import { versionAtLeast } from "../../../packages/backend/src/native-version";

const threadId = "01234567-89ab-cdef-0123-456789abcdef";
const report = (used = 20, window: number | null = 100) => ({
  last: { totalTokens: used },
  total: { totalTokens: 9876 },
  modelContextWindow: window,
});
function managed(saved = {}) {
  return new ManagedCodexState({
    id: "managed",
    workspace_id: "workspace",
    workspace: "/fixture",
    native_id: threadId,
    ...saved,
  });
}
function notify(state: ManagedCodexState, method: string, params: Record<string, unknown> = {}) {
  return state.apply({ method, params: { threadId, ...params } });
}
function start(state: ManagedCodexState, id = "turn-a") {
  notify(state, "turn/started", { turn: { id, status: "inProgress" } });
}
function compact(
  state: ManagedCodexState,
  method = "item/started",
  id = "compact-a",
  turnId = "turn-a",
) {
  return notify(state, method, { turnId, item: { id, type: "contextCompaction" } });
}
function usage(state: ManagedCodexState, raw = report(), turnId: string | null = "turn-a") {
  return notify(state, "thread/tokenUsage/updated", { turnId, tokenUsage: raw });
}
function snapshot(turns: unknown[] = [], raw: unknown = report()) {
  return {
    id: threadId,
    hostId: "local",
    threadRuntimeStatus: { type: turns.length ? "active" : "idle" },
    turns,
    requests: [],
    latestTokenUsageInfo: raw,
  };
}
const turn = (id = "turn-a", items: unknown[] = [], status = "inProgress") => ({
  turnId: id,
  status,
  items,
});
const compaction = (id = "compact-a", completed = false) => ({
  id,
  type: "contextCompaction",
  completed,
});
function frame(revision: number, change: Record<string, unknown>) {
  return {
    type: "broadcast",
    method: "thread-stream-state-changed",
    version: 11,
    sourceClientId: "owner",
    params: { conversationId: threadId, hostId: "local", change: { revision, ...change } },
  };
}
function full(state: CodexFollowerState, revision: number, body = snapshot()) {
  state.notification(frame(revision, { type: "snapshot", conversationState: body }));
}
function patches(state: CodexFollowerState, revision: number, values: unknown[]) {
  state.notification(
    frame(revision, { type: "patches", baseRevision: revision - 1, patches: values }),
  );
}
const usageOf = (live: Record<string, unknown>) => live.usage as Record<string, unknown>;

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Codex Desktop application minimums", () => {
  it.each([
    ["26.917.62050", false],
    ["26.917.62051", true],
    ["26.930.51102", true],
    ["27.0.0", true],
    ["26.930.51102-beta", false],
    ["26.930", false],
    ["26.930.9007199254740992", false],
  ])("checks the basic follower minimum against %s", (version, basic) => {
    expect(versionAtLeast(version, "26.917.62051")).toBe(basic);
  });

  it.each([
    ['{"thread-follower-update-thread-settings":2,"thread-follower-read-model-settings":1}', true],
    ['{"thread-follower-update-thread-settings":3,"thread-follower-read-model-settings":1}', false],
    ['{"thread-follower-update-thread-settings":2}', false],
    [
      '{"thread-follower-update-thread-settings":2.1,"thread-follower-read-model-settings":1}',
      false,
    ],
    [
      '{"thread-follower-update-thread-settings":2,"thread-follower-update-thread-settings":3,"thread-follower-read-model-settings":1}',
      false,
    ],
  ])("requires the documented read and update wire methods in %s", (source, expected) => {
    expect(codexFollowerManifestSupportsSettings(source)).toBe(expected);
  });
});

describe("Codex turn plan progress", () => {
  const steps = [
    { step: "Read the fixture", status: "completed" },
    { step: "Run the checks", status: "inProgress" },
  ];
  const expectedPlan = {
    turnId: "turn-a",
    steps: [
      { id: "step:1", text: "Read the fixture", status: "completed" },
      { id: "step:2", text: "Run the checks", status: "in_progress" },
    ],
    currentStepId: "step:2",
  };

  it("projects only the current managed turn and deduplicates plans without changing mutation state", () => {
    const state = managed();
    start(state);
    const mutationRevision = state.mutationRevision;
    const beforePlan = state.workerObservation();
    const params = { turnId: "turn-a", plan: steps };
    expect(state.apply({ method: "turn/plan/updated", params })).toEqual({ changed: false });
    expect(notify(state, "turn/plan/updated", { ...params, threadId: "another" })).toEqual({
      changed: false,
    });
    expect(notify(state, "turn/plan/updated", params)).toEqual({ changed: true });
    const withPlan = state.workerObservation();
    expect(withPlan.workerProgress).not.toBe(beforePlan.workerProgress);
    expect(state.snapshot("boot", false).planProgress).toEqual(expectedPlan);
    expect(state.mutationRevision).toBe(mutationRevision);
    expect(notify(state, "turn/plan/updated", params)).toEqual({ changed: false });
    expect(state.workerObservation()).toEqual(withPlan);
    expect(
      notify(state, "turn/plan/updated", { ...params, plan: [{ step: "bad", status: "unknown" }] }),
    ).toEqual({ changed: false });
    notify(state, "turn/completed", { turn: { id: "turn-a", status: "completed" } });
    expect(state.snapshot("boot", false).planProgress).toEqual(expectedPlan);
    start(state, "turn-b");
    expect(notify(state, "turn/plan/updated", params)).toEqual({ changed: false });
    expect(state.snapshot("boot", false).planProgress).toBeNull();
  });

  it("requires terminal evidence before an idle managed snapshot can retain a plan", () => {
    const state = managed();
    start(state);
    notify(state, "turn/plan/updated", { turnId: "turn-a", plan: steps });

    state.hydrate({ id: threadId, turns: [] });
    expect(state.snapshot("boot", false)).toMatchObject({
      status: "idle",
      turnId: null,
      planProgress: null,
    });

    state.hydrate({
      id: threadId,
      turns: [{ id: "turn-a", status: "completed", items: [] }],
    });
    const settled = state.snapshot("boot", false);
    expect(settled).toMatchObject({
      status: "idle",
      turnId: null,
      planProgress: expectedPlan,
    });
    expect(managed({ snapshot: settled }).snapshot("next-boot", false).planProgress).toBeNull();

    state.fail("control-outcome-unconfirmed");
    expect(state.snapshot("boot", false)).toMatchObject({
      status: "outcome-unknown",
      planProgress: null,
    });
  });

  it("takes the latest todo list for the native follower's turn and drops ambiguous turn evidence", () => {
    const state = new CodexFollowerState(threadId, "owner");
    const items = [
      { id: "todo-old", type: "todo-list", plan: [{ step: "Old", status: "pending" }] },
      { id: "todo-new", type: "todo-list", plan: steps },
    ];
    full(state, 0, snapshot([turn("turn-a", items)]));
    expect(state.live(false).planProgress).toEqual(expectedPlan);
    full(state, 1, snapshot([turn("turn-a", items, "completed"), turn("turn-b")]));
    expect(state.live(false).planProgress).toBeNull();
    full(state, 2, snapshot([turn("turn-b", items), turn("turn-b", items)]));
    expect(state.live(false).planProgress).toBeNull();
    state.invalidate("disconnected");
    expect(state.live(false).planProgress).toBeNull();
  });

  it("bounds the native step list and does not claim a current step with incomplete evidence", () => {
    const state = managed();
    start(state);
    notify(state, "turn/plan/updated", {
      turnId: "turn-a",
      plan: Array.from({ length: 65 }, (_, i) => ({
        step: "x".repeat(520),
        status: i === 0 || i === 64 ? "inProgress" : "pending",
      })),
    });
    const plan = state.snapshot("boot", false).planProgress;
    expect(plan).toMatchObject({
      turnId: "turn-a",
      currentStepId: null,
      truncated: true,
      steps: expect.any(Array),
    });
    expect((plan as { steps: { text: string }[] }).steps).toHaveLength(64);
    expect((plan as { steps: { text: string }[] }).steps[0]?.text).toHaveLength(512);
  });
});

describe("managed Codex activity and context usage", () => {
  it("enters and leaves command execution without treating terminal heartbeats as model progress", () => {
    const state = managed();
    start(state);
    const modelProgress = state.workerObservation().workerProgress;
    expect(state.workerObservation().commands).toEqual([]);
    const observedAt = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(observedAt);
    const turnId = "turn-a";
    const item = { type: "commandExecution", id: "shell-1", status: "inProgress" };
    notify(state, "item/commandExecution/terminalInteraction", { turnId, itemId: item.id });
    expect(state.workerObservation()).toEqual({
      commands: [{ id: item.id }],
      workerProgress: modelProgress,
    });
    notify(state, "item/started", { turnId, item });
    const started = state.workerObservation();
    expect(started.workerProgress).not.toBe(modelProgress);
    clock.mockReturnValue(observedAt + 90_000);
    notify(state, "item/started", { turnId, item });
    notify(state, "item/commandExecution/terminalInteraction", { turnId, itemId: item.id });
    notify(state, "item/commandExecution/outputDelta", {
      turnId,
      itemId: item.id,
      delta: "Waiting",
    });
    expect(state.workerObservation()).toEqual({
      commands: [{ id: item.id, startedAt: observedAt }],
      workerProgress: started.workerProgress,
    });
    notify(state, "item/completed", { turnId: "another-turn", item });
    expect(state.workerObservation().commands).toHaveLength(1);
    notify(state, "item/completed", { turnId, item: { ...item, status: "completed" } });
    const completed = state.workerObservation();
    expect(completed.commands).toEqual([]);
    expect(completed.workerProgress).not.toBe(started.workerProgress);
    notify(state, "item/commandExecution/terminalInteraction", { turnId, itemId: item.id });
    expect(state.workerObservation()).toEqual(completed);
  });

  it("counts real reasoning without adding it or command evidence to the public snapshot", () => {
    const state = managed();
    start(state);
    const before = state.snapshot("boot", false);
    const observed = state.workerObservation();
    notify(state, "item/reasoning/summaryTextDelta", {
      turnId: "old-turn",
      delta: "Old reasoning",
    });
    expect(state.workerObservation()).toEqual(observed);
    notify(state, "item/reasoning/summaryTextDelta", {
      turnId: "turn-a",
      delta: "Internal reasoning",
    });
    expect(state.workerObservation().workerProgress).not.toBe(observed.workerProgress);
    expect(state.snapshot("boot", false)).toEqual(before);
  });

  it("keeps a newer finished turn idle when its matching send receipt is reconciled", () => {
    const state = managed();
    start(state);
    state.fail("control-outcome-unconfirmed");
    const readRevision = state.revision;
    notify(state, "turn/completed", { turn: { id: "turn-a", status: "completed" } });
    state.hydrate(
      { id: threadId, turns: [{ id: "turn-a", status: "inProgress", items: [] }] },
      true,
      readRevision,
    );

    expect(state.restoreReconciledTurn()).toBe(true);
    expect(state.snapshot("boot", true)).toMatchObject({
      status: "idle",
      sendEnabled: true,
      reason: null,
    });
  });

  it("projects last-report occupancy, retains cumulative consumption and does not turn every revision into a report", () => {
    const state = managed();
    start(state);
    usage(state);
    const first = usageOf(state.snapshot("boot", true));
    expect(first).toMatchObject({
      available: true,
      state: "ready",
      usedTokens: 20,
      totalTokens: 9876,
      contextWindow: 100,
      percent: 20,
      reportId: 1,
    });
    notify(state, "thread/settings/updated", { threadSettings: {} });
    notify(state, "item/agentMessage/delta", { turnId: "turn-a", delta: "text" });
    const next = usageOf(state.snapshot("boot", true));
    expect(next.reportId).toBe(1);
    expect(next.updatedAt).toBe(first.updatedAt);
    expect(next.revision).toBeGreaterThan(first.revision as number);
    expect(state.snapshot("boot", true).tokenUsage).toEqual(report());
  });

  it("keeps zero occupancy and missing/invalid window as supported incomplete reports", () => {
    const state = managed();
    start(state);
    usage(state, report(0));
    expect(usageOf(state.snapshot("boot", true))).toMatchObject({
      state: "ready",
      usedTokens: 0,
      percent: 0,
    });
    usage(state, report(20, null));
    expect(usageOf(state.snapshot("boot", true))).toMatchObject({
      available: true,
      state: "pending",
      usedTokens: 20,
    });
    expect(usageOf(state.snapshot("boot", true))).not.toHaveProperty("percent");
  });

  it("invalidates model selection while retaining unrelated settings and waits for applied model reports", () => {
    const state = managed({ model: "model-a", native_settings: { model: "model-a" } });
    start(state);
    usage(state);
    notify(state, "thread/settings/updated", {
      threadSettings: { model: "model-a", effort: "high" },
    });
    state.commitManagedMutation({ effort: "high" });
    expect(usageOf(state.snapshot("boot", true))).toMatchObject({ state: "ready", reportId: 1 });
    state.commitManagedMutation({ model: "model-b" });
    expect(usageOf(state.snapshot("boot", true))).toMatchObject({
      state: "stale",
      usedTokens: 20,
      reportId: 1,
    });
    notify(state, "turn/completed", { turn: { id: "turn-a", status: "completed" } });
    start(state, "turn-b");
    usage(state, report(30), "turn-b");
    expect(usageOf(state.snapshot("boot", true)).state).toBe("stale");
    notify(state, "thread/settings/updated", { threadSettings: { model: "model-b" } });
    usage(state, report(30), "turn-b");
    expect(usageOf(state.snapshot("boot", true))).toMatchObject({
      state: "ready",
      reportId: 3,
      percent: 30,
    });
  });

  it("invalidates native effective model changes without treating metadata revisions as reports", () => {
    const state = managed({ native_settings: { model: "model-a" } });
    start(state);
    usage(state);
    notify(state, "thread/settings/updated", { threadSettings: { model: "model-b" } });
    expect(usageOf(state.snapshot("boot", true))).toMatchObject({ state: "stale", reportId: 1 });
    usage(state, report(30));
    expect(usageOf(state.snapshot("boot", true)).state).toBe("stale");
    notify(state, "turn/completed", { turn: { id: "turn-a", status: "completed" } });
    start(state, "turn-b");
    usage(state, report(30), "turn-b");
    expect(usageOf(state.snapshot("boot", true))).toMatchObject({ state: "ready", reportId: 3 });
  });

  it("tracks overlapping stages and preserves stop without changing the native turn lifecycle", () => {
    const state = managed();
    start(state);
    usage(state);
    compact(state);
    compact(state, "item/started", "compact-b");
    expect(state.snapshot("boot", true)).toMatchObject({
      activity: "compacting",
      status: "running",
      turnId: "turn-a",
      sendEnabled: false,
      stopEnabled: true,
    });
    compact(state, "item/completed");
    expect(state.activity).toBe("compacting");
    compact(state, "item/completed", "compact-b");
    expect(state.activity).toBeNull();
    expect(state.status).toBe("running");
    expect(compact(state, "item/started").changed).toBe(false);
  });

  it("emits one boundary for a completed compaction and preserves the turn reply", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-27T04:00:00Z"));
    const state = managed();
    start(state);
    notify(state, "item/completed", {
      turnId: "turn-a",
      item: { id: "reply", type: "agentMessage", text: "Done" },
    });
    const before = state.workerObservation();
    expect(compact(state).event).toBeUndefined();

    const completed = compact(state, "item/completed");
    expect(completed.publishState).toBe(true);
    expect(completed.event).toMatchObject({
      id: "codex-compaction:compact-a",
      kind: "compaction-boundary",
      compaction_trigger: "unknown",
      timestamp: "2026-11-27T04:00:00.000Z",
      content: null,
    });
    expect(completed.event).not.toHaveProperty("turn_id");
    expect(compact(state, "item/completed").event).toBeUndefined();
    expect(compact(state).changed).toBe(false);
    expect(state.workerObservation().workerProgress).toBe(before.workerProgress);
    expect(
      notify(state, "turn/completed", { turn: { id: "turn-a", status: "completed" } }),
    ).toMatchObject({ turnReply: "Done" });
  });

  it("retains usage arriving before completion, then restores fresh usage only on a subsequent known turn", () => {
    const state = managed();
    start(state);
    usage(state);
    compact(state);
    usage(state, report(80));
    expect(usageOf(state.snapshot("boot", true))).toMatchObject({
      state: "pending",
      reportId: 2,
      usedTokens: 80,
    });
    compact(state, "item/completed");
    expect(usageOf(state.snapshot("boot", true))).toMatchObject({
      state: "stale",
      reportId: 2,
      usedTokens: 80,
    });
    expect(usageOf(state.snapshot("boot", true))).not.toHaveProperty("percent");
    usage(state, report(15));
    expect(usageOf(state.snapshot("boot", true)).state).toBe("stale");
    notify(state, "turn/completed", { turn: { id: "turn-a", status: "completed" } });
    start(state, "turn-b");
    usage(state, report(15), "turn-b");
    expect(usageOf(state.snapshot("boot", true))).toMatchObject({
      state: "ready",
      reportId: 4,
      percent: 15,
    });
    expect(usage(state, report(90), "turn-a").changed).toBe(false);
  });

  it("does not invent a turn for a manual compaction item before turn/started", () => {
    const state = managed();
    state.hydrate({ id: threadId, turns: [], status: { type: "idle" } });
    compact(state);
    expect(state.snapshot("boot", true)).toMatchObject({
      activity: "compacting",
      turnId: null,
      sendEnabled: false,
      stopEnabled: false,
    });
    expect(() => state.acceptStartedTurn("fabricated", state.revision)).toThrow(
      "stale-or-disabled-control",
    );
    start(state);
    expect(state.activity).toBe("compacting");
  });

  it.each(["completed", "failed", "interrupted"])(
    "clears activity on native terminal turn %s and rejects delayed starts",
    (status) => {
      const state = managed();
      start(state);
      compact(state);
      notify(state, "turn/completed", { turn: { id: "turn-a", status } });
      expect(state.activity).toBeNull();
      expect(state.turnId).toBeNull();
      expect(compact(state).changed).toBe(false);
      expect(compact(state, "item/completed").event).toBeUndefined();
    },
  );

  it("rejects unrelated thread reports and marks disconnected reports stale", () => {
    const state = managed();
    start(state);
    usage(state);
    compact(state);
    expect(
      notify(state, "thread/tokenUsage/updated", {
        threadId: "other",
        turnId: "turn-a",
        tokenUsage: report(90),
      }).changed,
    ).toBe(false);
    notify(state, "agentkib/disconnected");
    expect(state.snapshot("boot", true)).toMatchObject({
      status: "outcome-unknown",
      activity: null,
      sendEnabled: false,
      stopEnabled: false,
    });
    expect(usageOf(state.snapshot("boot", true))).toMatchObject({
      state: "stale",
      usedTokens: 20,
      reportId: 1,
    });
  });

  it("fences stale hydrate replies while permitting metadata-only updates", () => {
    const state = managed();
    const readRevision = state.revision;
    start(state);
    compact(state);
    state.hydrate({ id: threadId, turns: [], status: { type: "idle" } }, true, readRevision);
    expect(state.snapshot("boot", true)).toMatchObject({
      turnId: "turn-a",
      status: "running",
      activity: "compacting",
    });
    const terminalRead = state.revision;
    state.hydrate(
      { id: threadId, turns: [{ id: "turn-a", status: "completed", items: [] }] },
      true,
      terminalRead,
    );
    expect(state.activity).toBeNull();
    expect(state.turnId).toBeNull();
    expect(compact(state).changed).toBe(false);
    start(state, "turn-b");
    const metadataRead = state.revision;
    usage(state, report(), "turn-b");
    state.hydrate({ id: threadId, turns: [] }, true, metadataRead);
    expect(state.status).toBe("idle");
    expect(usageOf(state.snapshot("boot", true)).reportId).toBe(1);
  });

  it("does not resurrect a completed turn through an earlier read", () => {
    const state = managed();
    start(state);
    const readRevision = state.revision;
    notify(state, "turn/completed", { turn: { id: "turn-a", status: "completed" } });
    state.hydrate(
      { id: threadId, turns: [{ id: "turn-a", status: "inProgress", items: [] }] },
      true,
      readRevision,
    );
    expect(state.status).toBe("idle");
    expect(state.turnId).toBeNull();
  });

  it("treats a saved active compaction as recovery evidence rather than current activity", () => {
    const state = managed({
      token_usage: report(),
      snapshot: { activity: "compacting", turnId: "turn-a" },
    });
    state.hydrate({
      id: threadId,
      turns: [
        { id: "turn-a", status: "inProgress", items: [{ id: "old", type: "contextCompaction" }] },
      ],
    });
    expect(state.snapshot("boot", true)).toMatchObject({
      activity: null,
      status: "outcome-unknown",
      reason: "compaction-state-unconfirmed",
      stopEnabled: false,
    });
    compact(state, "item/completed");
    expect(state.reason).toBeNull();
    expect(state.status).toBe("running");
  });

  it("does not use a compaction completion to clear unrelated unknown outcomes", () => {
    const state = managed({ snapshot: { activity: "compacting", turnId: "turn-a" } });
    state.hydrate({ id: threadId, turns: [{ id: "turn-a", status: "inProgress", items: [] }] });
    state.fail("control-outcome-unconfirmed");
    compact(state, "item/completed");
    expect(state.snapshot("boot", true)).toMatchObject({
      status: "outcome-unknown",
      reason: "control-outcome-unconfirmed",
      sendEnabled: false,
      stopEnabled: false,
    });
  });
});

describe("Codex command approval with an oversized persistence rule", () => {
  const method = "item/commandExecution/requestApproval";
  const id = 71;
  const params = (size: number): Record<string, unknown> => {
    const script = "x".repeat(size - 116) + "\n".repeat(116);
    const command = `/bin/zsh -lc '${script}'`;
    const proposal = ["/bin/zsh", "-lc", script];
    return {
      threadId,
      turnId: "turn-a",
      itemId: "command-item",
      cwd: "/fixture",
      kind: "command",
      startedAtMs: 42,
      environmentId: "local",
      command,
      commandActions: [{ type: "unknown", command }],
      proposedExecpolicyAmendment: proposal,
      availableDecisions: [
        "accept",
        { acceptWithExecpolicyAmendment: { execpolicy_amendment: proposal } },
        "cancel",
      ],
    };
  };
  function project(mode: string, details: Record<string, unknown>, controls = true) {
    if (mode === "managed") {
      const state = managed();
      start(state);
      state.apply({ id, method, params: details });
      return (state.snapshot("boot", controls).approvals as Record<string, unknown>[])[0];
    }
    const state = new CodexFollowerState(threadId, "owner");
    full(state, 1, { ...snapshot([turn()]), requests: [{ id, method, params: details }] });
    return state.approvals(controls)[0];
  }

  it.each([
    ["exactly 4096 UTF-8 bytes", "東".repeat(1365) + "x", false],
    ["one byte over", "東".repeat(1365) + "xx", true],
    ["mixed characters at the JavaScript limit", "x".repeat(4095) + "我", true],
    ["multibyte characters at the JavaScript limit", "東".repeat(4096), true],
  ] as const)("uses the follower rule argument byte limit for %s", (_name, argument, oversized) => {
    const command = `/bin/zsh -lc '${argument}'`;
    const proposal = ["/bin/zsh", "-lc", argument];
    const decisions = ["accept", "cancel"];
    const details = { ...params(4096), command, commandActions: [{ type: "unknown", command }] };
    const control = project("follower", {
      ...details,
      proposedExecpolicyAmendment: null,
      availableDecisions: decisions,
    });
    expect(control).toMatchObject({ command, supported: true, availableDecisions: decisions });
    const follower = project("follower", {
      ...details,
      proposedExecpolicyAmendment: proposal,
      availableDecisions: [
        "accept",
        { acceptWithExecpolicyAmendment: { execpolicy_amendment: proposal } },
        "cancel",
      ],
    });
    expect(follower).toMatchObject({
      command,
      supported: true,
      availableDecisions: decisions,
      proposedExecpolicyAmendment: oversized ? null : proposal,
    });
    if (oversized) {
      expect(follower?.unsupportedMetadata).toContainEqual({
        field: "proposedExecpolicyAmendment",
        type: "array",
      });
      expect(JSON.stringify(follower)).not.toContain("acceptWithExecpolicyAmendment");
    }
  });

  describe.each(["managed", "follower"])("%s", (mode) => {
    it.each([4096, 4097, 7043])(
      "keeps the complete command and its offered safe choices (%s)",
      (size) => {
        const details = params(size);
        const result = project(mode, details);
        expect(result).toMatchObject({
          requestId: id,
          turnId: "turn-a",
          command: details.command,
          cwd: "/fixture",
          supported: true,
          availableDecisions: ["accept", "cancel"],
        });
        if (size === 4096) {
          expect(result?.proposedExecpolicyAmendment).toEqual(details.proposedExecpolicyAmendment);
          if (mode === "managed")
            expect(result?.decisionOptions).toContainEqual(
              expect.objectContaining({
                label: "acceptWithExecpolicyAmendment",
                scope: "persistent",
              }),
            );
        } else {
          expect(result?.proposedExecpolicyAmendment).toBeNull();
          expect(result?.decisionOptions ?? []).not.toContainEqual(
            expect.objectContaining({ scope: "persistent" }),
          );
          expect(result?.unsupportedMetadata).toContainEqual({
            field: "proposedExecpolicyAmendment",
            type: "array",
          });
          expect(JSON.stringify(result)).not.toContain("acceptWithExecpolicyAmendment");
        }
      },
    );

    it.each([
      ["missing decisions", { availableDecisions: undefined }],
      ["empty decisions", { availableDecisions: [] }],
      ["wrong decision types", { availableDecisions: [["accept"], "cancel"] }],
      ["only the persistent option", undefined],
      [
        "mismatched persistence option",
        {
          availableDecisions: [
            "accept",
            { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["other"] } },
          ],
        },
      ],
      ["unknown top-level field", { scope: "future" }],
      [
        "network rule",
        { proposedNetworkPolicyAmendments: [{ action: "deny", host: "fixture.invalid" }] },
      ],
      ["additional permissions", { additionalPermissions: { network: { enabled: true } } }],
      ["grant root", { grantRoot: "/fixture" }],
      ["relative directory", { cwd: "fixture" }],
      ["other environment", { environmentId: "remote" }],
      ["NUL", { command: "pwd\0" }],
      ["overlong command", { command: "x".repeat(16_385) }],
      ["wrong rule type", { proposedExecpolicyAmendment: ["x".repeat(4097), null] }],
      [
        "too many rule arguments",
        { proposedExecpolicyAmendment: Array(101).fill("x".repeat(4097)) },
      ],
      [
        "over-budget request",
        { commandActions: [{ type: "unknown", command: "x".repeat(1_048_576) }] },
      ],
    ] as const)("requires intact evidence with %s", (_name, override) => {
      const details = params(4097);
      const availableDecisions = details.availableDecisions as unknown[];
      expect(
        project(
          mode,
          override
            ? { ...details, ...override }
            : { ...details, availableDecisions: [availableDecisions[1]] },
        ),
      ).toMatchObject({ supported: false, availableDecisions: [] });
    });

    it("uses the original JavaScript character bounds rather than UTF-8 byte count", () => {
      const value = "東".repeat(4097);
      const proposal = [value];
      const details = {
        ...params(4097),
        command: "東".repeat(16_384),
        commandActions: null,
        proposedExecpolicyAmendment: proposal,
        availableDecisions: [
          "accept",
          { acceptWithExecpolicyAmendment: { execpolicy_amendment: proposal } },
        ],
      };
      expect(project(mode, details)).toMatchObject({ supported: true, command: details.command });
    });

    it("keeps the signed-off command bound and requires control of the current request", () => {
      const details = { ...params(4097), command: "x".repeat(16_384), commandActions: null };
      expect(project(mode, details)).toMatchObject({ supported: true, command: details.command });
      expect(project(mode, details, false)?.supported).toBe(false);
      expect(project(mode, { ...details, turnId: "different-turn" })).toBeUndefined();
      expect(project(mode, { ...details, threadId: "different-thread" })).toBeUndefined();
    });
  });
});

// The order and shape of what CLI 0.163.0 sent while a local stub failed every request: each
// retry, the thread's idle error flag, the final error, then the failed completion.
describe("managed Codex failed turns", () => {
  const retry = (attempt: number, detail: string, status: number | null = null) => ({
    error: {
      message: `Reconnecting... ${attempt}/2`,
      codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: status } },
      additionalDetails: detail,
      misalignment: null,
    },
    willRetry: true,
    turnId: "turn-a",
  });
  const unauthorized =
    "unexpected status 401 Unauthorized: invalid key, url: http://127.0.0.1:1/v1/responses";
  const failedTurn = (error: unknown = { message: unauthorized }) => ({
    turn: {
      id: "turn-a",
      status: "failed",
      error,
      completedAt: 1_793_174_557,
      durationMs: 783,
    },
  });

  it("reports retries, then ends the turn with the CLI's error and stays usable", () => {
    const state = managed();
    start(state);
    const before = state.mutationRevision;
    notify(state, "error", retry(1, unauthorized, 401));
    expect(state.snapshot("boot", true).apiRetry).toEqual({
      attempt: 1,
      maxRetries: 2,
      status: 401,
      error: "responseStreamDisconnected",
      detail: unauthorized,
    });
    notify(state, "error", retry(2, unauthorized, 401));
    expect(state.snapshot("boot", true).apiRetry).toMatchObject({ attempt: 2, maxRetries: 2 });
    // Retries are observations, not control changes.
    expect(state.mutationRevision).toBe(before);
    expect(notify(state, "thread/status/changed", { status: { type: "systemError" } })).toEqual({
      changed: false,
    });
    notify(state, "error", {
      error: {
        message: unauthorized,
        codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } },
      },
      willRetry: false,
      turnId: "turn-a",
    });
    expect(state.snapshot("boot", true).apiRetry).toBeNull();
    const ended = notify(state, "turn/completed", failedTurn());
    expect(ended.event).toEqual({
      id: "codex-turn-error:turn-a",
      kind: "agent-message",
      turn_id: "turn-a",
      timestamp: expect.any(String),
      content: unauthorized,
      tool_name: null,
      tool_status: null,
      duration_ms: null,
      attachment_count: 0,
      truncated: false,
      cli_output: true,
      turn_meta: { outcome: "failed", duration_ms: 783 },
    });
    expect(state.snapshot("boot", true)).toMatchObject({
      status: "idle",
      reason: null,
      sendEnabled: true,
      apiRetry: null,
    });
  });

  it("clears a retry once output arrives", () => {
    const state = managed();
    start(state);
    notify(state, "error", retry(1, "We’re currently experiencing high demand."));
    expect(state.snapshot("boot", true).apiRetry).toMatchObject({ attempt: 1, status: null });
    notify(state, "item/started", {
      turnId: "turn-a",
      item: { type: "userMessage", id: "u", content: [] },
    });
    expect(state.snapshot("boot", true).apiRetry).not.toBeNull();
    notify(state, "item/agentMessage/delta", { turnId: "turn-a", itemId: "m", delta: "Hi" });
    expect(state.snapshot("boot", true).apiRetry).toBeNull();
    notify(state, "error", retry(1, "again"));
    notify(state, "item/started", {
      turnId: "turn-a",
      item: { type: "reasoning", id: "r", summary: [], content: [] },
    });
    expect(state.snapshot("boot", true).apiRetry).toBeNull();
    // Another turn's report is not this turn's retry.
    expect(notify(state, "error", { ...retry(1, "x"), turnId: "turn-b" }).changed).toBe(false);
    expect(state.snapshot("boot", true).apiRetry).toBeNull();
  });

  it("uses the final error when the completion carries none, and keeps details", () => {
    const state = managed();
    start(state);
    notify(state, "error", {
      error: {
        message: "Stream failed.",
        additionalDetails: "upstream closed",
        codexErrorInfo: "other",
      },
      willRetry: false,
      turnId: "turn-a",
    });
    expect(notify(state, "turn/completed", failedTurn(null)).event).toMatchObject({
      id: "codex-turn-error:turn-a",
      content: "Stream failed.\nupstream closed",
      turn_meta: { outcome: "failed" },
    });
    // A completed or interrupted turn ends as before.
    start(state, "turn-b");
    notify(state, "item/completed", {
      turnId: "turn-b",
      item: { type: "agentMessage", id: "m", text: "Done." },
    });
    expect(
      notify(state, "turn/completed", {
        turn: { id: "turn-b", status: "completed", durationMs: 5 },
      }).event,
    ).toMatchObject({ id: "m", turn_meta: { outcome: "completed", duration_ms: 5 } });
  });

  it("clears the ephemeral stream from the snapshot after a turn completes", () => {
    const state = managed();
    start(state);
    notify(state, "item/agentMessage/delta", { turnId: "turn-a", delta: "Answer" });
    expect(state.snapshot("boot", true)).toMatchObject({
      status: "running",
      turnId: "turn-a",
      streamText: "Answer",
    });

    notify(state, "item/completed", {
      turnId: "turn-a",
      item: { type: "agentMessage", id: "reply", text: "Answer" },
    });
    const completion = notify(state, "turn/completed", {
      turn: { id: "turn-a", status: "completed" },
    });

    expect(completion).toMatchObject({
      turnReply: "Answer",
      event: { id: "reply", content: "Answer" },
    });
    expect(state.snapshot("boot", true)).toMatchObject({
      status: "idle",
      turnId: null,
      streamText: "",
    });
  });

  it("restores the error row of a failed turn from the native thread", () => {
    const state = managed();
    const { events } = state.hydrate({
      id: threadId,
      status: { type: "systemError" },
      turns: [
        {
          id: "turn-a",
          status: "failed",
          error: { message: unauthorized, codexErrorInfo: "unauthorized" },
          completedAt: 1_793_174_557,
          durationMs: 783,
          items: [{ type: "userMessage", id: "u", content: [{ type: "text", text: "Hello" }] }],
        },
      ],
    });
    expect(events.map((event) => [event.id, event.turn_meta ?? null])).toEqual([
      ["u", null],
      ["codex-turn-error:turn-a", { outcome: "failed", duration_ms: 783 }],
    ]);
    expect(state.snapshot("boot", true)).toMatchObject({ status: "idle", reason: null });
  });
});

// Requests as CLI 0.163.0 sent them while a local MCP stub ran its tools.
describe("managed Codex server requests", () => {
  const elicitation = (id: number | string, params: Record<string, unknown>) => ({
    id,
    method: "mcpServer/elicitation/request",
    params: { threadId, turnId: "turn-a", serverName: "stubmcp", _meta: null, ...params },
  });
  const toolApproval = elicitation(7, {
    mode: "form",
    _meta: {
      codex_approval_kind: "mcp_tool_call",
      persist: ["session", "always"],
      tool_title: "Write stub record",
      tool_description: "Stub tool that changes a stub record.",
      tool_params: { name: "x" },
      tool_params_display: [],
    },
    message: 'Allow the stubmcp MCP server to run tool "write"?',
    requestedSchema: { type: "object", properties: {} },
  });

  it("shows the approval Codex asks before an MCP tool runs", () => {
    const state = managed();
    start(state);
    expect(state.apply(toolApproval)).toEqual({ changed: true });
    const live = state.snapshot("boot", true);
    expect(live).toMatchObject({ status: "awaiting-approval", stopEnabled: true });
    const [approval] = live.approvals as Record<string, unknown>[];
    expect(approval).toMatchObject({
      requestId: 7,
      turnId: "turn-a",
      method: "mcpServer/elicitation/request",
      toolName: "stubmcp · Write stub record",
      input: {
        kind: "tool-approval",
        server: "stubmcp",
        message: 'Allow the stubmcp MCP server to run tool "write"?',
        tool: "Write stub record",
        description: "Stub tool that changes a stub record.",
        params: { name: "x" },
      },
      availableDecisions: ["accept", "decline", "cancel"],
      supported: true,
      requiresExtendedApproval: false,
    });
    // "Always" would write the user's Codex config; only this session is offered.
    expect(approval!.decisionOptions).toEqual([
      expect.objectContaining({ label: "accept", decision: { action: "accept", content: {} } }),
      expect.objectContaining({
        label: "acceptForSession",
        scope: "session",
        decision: { action: "accept", content: {}, _meta: { persist: "session" } },
      }),
      expect.objectContaining({ label: "decline", decision: { action: "decline" } }),
      expect.objectContaining({ label: "cancel", decision: { action: "cancel" } }),
    ]);
    notify(state, "serverRequest/resolved", { requestId: 7 });
    expect(state.snapshot("boot", true)).toMatchObject({ status: "running", approvals: [] });
    expect(state.hasResolvedRequest("turn-a", 7)).toBe(true);
  });

  it("records only the exact typed request in managed completion evidence", () => {
    const state = managed();
    start(state);
    for (const id of [7, "7"]) {
      state.apply({
        id,
        method: "item/commandExecution/requestApproval",
        params: { threadId, turnId: "turn-a", cwd: "/fixture", command: "printf offline" },
      });
    }
    notify(state, "serverRequest/resolved", { requestId: 7 });
    expect(state.hasResolvedRequest("turn-a", 7)).toBe(true);
    expect(state.hasResolvedRequest("turn-a", "7")).toBe(false);
    expect(state.snapshot("boot", true)).toMatchObject({
      approvals: [{ requestId: "7" }],
    });
    notify(state, "serverRequest/resolved", { requestId: "7" });
    expect(state.hasResolvedRequest("turn-a", "7")).toBe(true);
    expect(state.hasResolvedRequest("another-turn", "7")).toBe(false);
    expect(state.snapshot("boot", true)).toMatchObject({ approvals: [] });
  });

  it("offers only declining for a form with fields or a link", () => {
    const state = managed();
    start(state);
    state.apply(
      elicitation("form", {
        mode: "form",
        message: "Pick a color for the stub.",
        requestedSchema: {
          type: "object",
          properties: { color: { type: "string", enum: ["red", "blue"], title: "Color" } },
          required: ["color"],
        },
      }),
    );
    state.apply(
      elicitation("link", {
        mode: "url",
        message: "Open the stub page to finish.",
        url: "https://example.invalid/stub",
        elicitationId: "stub-elicitation-1",
      }),
    );
    state.apply(
      elicitation("confirm", {
        mode: "form",
        message: "Continue?",
        requestedSchema: { type: "object", properties: {} },
      }),
    );
    expect(
      (state.snapshot("boot", true).approvals as Record<string, unknown>[]).map((approval) => [
        approval.requestId,
        (approval.input as Record<string, unknown>).kind,
        approval.availableDecisions,
        approval.decisionOptions,
      ]),
    ).toEqual([
      ["form", "form", ["decline"], undefined],
      ["link", "url", ["decline"], undefined],
      // A server's own confirmation; cancelling only dismisses it, so it is not offered.
      ["confirm", "confirmation", ["accept", "decline"], undefined],
    ]);
    const [form, link] = state.snapshot("boot", true).approvals as Record<string, any>[];
    expect(form!.input.fields).toEqual([{ name: "color", title: "Color" }]);
    expect(link!.input.url).toBe("https://example.invalid/stub");
  });

  it("declines a request it cannot show with the running turn", () => {
    const state = managed();
    expect(state.apply(toolApproval)).toEqual({
      changed: false,
      reply: { id: 7, result: { action: "decline" } },
    });
    start(state);
    expect(
      state.apply({ ...toolApproval, params: { ...toolApproval.params, turnId: "turn-b" } }),
    ).toMatchObject({ reply: { result: { action: "decline" } } });
    expect(state.snapshot("boot", true).approvals).toEqual([]);
  });

  it("answers any other request with an error instead of waiting forever", () => {
    const state = managed();
    start(state);
    const revision = state.revision;
    expect(
      state.apply({
        id: 9,
        method: "item/tool/call",
        params: { threadId, turnId: "turn-a", callId: "c", tool: "x", arguments: {} },
      }),
    ).toEqual({
      changed: false,
      reply: {
        id: 9,
        error: { code: -32601, message: "AgentKib does not handle item/tool/call" },
      },
    });
    expect(state.revision).toBe(revision);
    expect(state.snapshot("boot", true)).toMatchObject({
      status: "running",
      reason: null,
      approvals: [],
    });
  });

  it("sends those replies through the app-server session", async () => {
    const session = Object.assign(new EventEmitter(), {
      connected: true,
      respond: vi.fn(),
      respondError: vi.fn(),
      close: vi.fn(async () => {}),
    });
    const state = managed();
    const bridge = new ManagedCodexEventBridge(
      session as unknown as CodexAppServerSession,
      state,
      () => {},
    );
    session.emit("serverRequest", toolApproval);
    session.emit("notification", {
      method: "turn/started",
      params: { threadId, turn: { id: "turn-a", status: "inProgress" } },
    });
    session.emit("serverRequest", { id: 9, method: "attestation/generate", params: {} });
    await bridge.flush();
    expect(session.respond).toHaveBeenCalledExactlyOnceWith(7, { action: "decline" });
    expect(session.respondError).toHaveBeenCalledExactlyOnceWith(
      9,
      -32601,
      "AgentKib does not handle attestation/generate",
    );
    expect(state.snapshot("boot", true)).toMatchObject({ status: "running", reason: null });
  });
});

describe("Codex follower activity and usage", () => {
  it("separates fresh observer reports from the prior report counter", () => {
    const prior = new CodexFollowerState(threadId, "owner");
    const priorGeneration = usageOf(prior.live(true)).reportGeneration as number;
    expect(Number.isSafeInteger(priorGeneration)).toBe(true);
    expect(priorGeneration).toBeGreaterThan(0);
    full(prior, 1, snapshot([turn()], report(80)));
    patches(prior, 2, [{ op: "replace", path: ["latestTokenUsageInfo"], value: report(80) }]);
    prior.invalidate("disconnected");
    expect(usageOf(prior.live(true))).toMatchObject({
      reportGeneration: priorGeneration,
      reportId: 2,
      state: "stale",
    });

    const restored = new CodexFollowerState(threadId, "owner");
    const restoredGeneration = usageOf(restored.live(true)).reportGeneration as number;
    expect(restoredGeneration).toBeGreaterThan(priorGeneration);
    expect(usageOf(restored.live(true))).toMatchObject({ reportId: 0, state: "pending" });
    full(restored, 1, snapshot([turn("turn-b")], report(5)));
    expect(usageOf(restored.live(true))).toMatchObject({
      reportGeneration: restoredGeneration,
      reportId: 1,
      percent: 5,
      state: "ready",
    });
    patches(restored, 2, [{ op: "add", path: ["turns", 0, "items", 0], value: compaction() }]);
    expect(usageOf(restored.live(true))).toMatchObject({
      reportGeneration: restoredGeneration,
      reportId: 1,
      state: "pending",
    });
  });

  it("uses native unfinished items, including canonical history, and retains strict stop", () => {
    const state = new CodexFollowerState(threadId, "owner");
    const body = snapshot([], report());
    Object.assign(body, {
      turnHistory: {
        kind: "canonical",
        history: {
          entitiesByKey: { a: turn("turn-a", [compaction()]) },
          islands: [{ entries: [{ value: "a" }] }],
        },
      },
    });
    full(state, 1, body);
    expect(state.live(true)).toMatchObject({
      activity: "compacting",
      status: "running",
      sendEnabled: false,
      stopEnabled: true,
    });
    expect(usageOf(state.live(true)).state).toBe("pending");
    expect(() => state.assertMutationAllowed("thread-follower-start-turn", {}, 1)).toThrow(
      "session-compacting",
    );
    expect(() =>
      state.assertMutationAllowed(
        "thread-follower-interrupt-turn",
        { expectedTurnId: "turn-a" },
        1,
      ),
    ).not.toThrow();
  });

  it("keeps same numeric usage patches as new reports but not snapshot-only revisions", () => {
    const state = new CodexFollowerState(threadId, "owner");
    full(state, 1, snapshot([turn()]));
    expect(usageOf(state.live(true))).toMatchObject({ state: "ready", reportId: 1 });
    full(state, 2, snapshot([turn()]));
    expect(usageOf(state.live(true)).reportId).toBe(1);
    patches(state, 3, [{ op: "replace", path: ["latestTokenUsageInfo"], value: report() }]);
    expect(usageOf(state.live(true)).reportId).toBe(2);
  });

  it("retains pre-completion candidates and requires an attributable later-turn report for Gauge", () => {
    const state = new CodexFollowerState(threadId, "owner");
    full(state, 1, snapshot([turn()]));
    patches(state, 2, [{ op: "add", path: ["turns", 0, "items", 0], value: compaction() }]);
    patches(state, 3, [{ op: "replace", path: ["latestTokenUsageInfo"], value: report(70) }]);
    patches(state, 4, [
      { op: "replace", path: ["turns", 0, "items", 0, "completed"], value: true },
    ]);
    expect(state.activity).toBeNull();
    expect(usageOf(state.live(true))).toMatchObject({
      state: "stale",
      usedTokens: 70,
      reportId: 2,
    });
    full(state, 5, snapshot([turn("turn-b")], report(70)));
    expect(usageOf(state.live(true)).state).toBe("stale");
    patches(state, 6, [{ op: "replace", path: ["latestTokenUsageInfo"], value: report(70) }]);
    expect(usageOf(state.live(true))).toMatchObject({ state: "ready", percent: 70, reportId: 3 });
  });

  it("invalidates an old Gauge when a completed compaction is first observed", () => {
    const state = new CodexFollowerState(threadId, "owner");
    full(state, 1, snapshot([turn()]));
    patches(state, 2, [
      { op: "add", path: ["turns", 0, "items", 0], value: compaction("missed-start", true) },
    ]);
    expect(state.activity).toBeNull();
    expect(usageOf(state.live(true))).toMatchObject({
      state: "stale",
      reportId: 1,
      usedTokens: 20,
    });
    expect(usageOf(state.live(true))).not.toHaveProperty("percent");
    full(state, 3, snapshot([turn("turn-b")], report()));
    patches(state, 4, [{ op: "replace", path: ["latestTokenUsageInfo"], value: report() }]);
    expect(usageOf(state.live(true))).toMatchObject({ state: "ready", reportId: 2 });
  });

  it("does not attribute a report from a different native turn to current context", () => {
    const state = new CodexFollowerState(threadId, "owner");
    full(state, 1, snapshot([turn("turn-a", [compaction("done", true)])]));
    full(state, 2, snapshot([turn("turn-b")], report()));
    patches(state, 3, [
      {
        op: "replace",
        path: ["latestTokenUsageInfo"],
        value: { ...report(90), turnId: "unrelated" },
      },
    ]);
    expect(usageOf(state.live(true))).toMatchObject({ state: "stale", reportId: 2 });
    patches(state, 4, [
      { op: "replace", path: ["latestTokenUsageInfo"], value: { ...report(15), turnId: "turn-b" } },
    ]);
    expect(usageOf(state.live(true))).toMatchObject({ state: "ready", reportId: 3, percent: 15 });
  });

  it("keeps overlapping native stages pending until all unfinished items complete", () => {
    const state = new CodexFollowerState(threadId, "owner");
    full(state, 1, snapshot([turn("turn-a", [compaction("a"), compaction("b")])]));
    patches(state, 2, [
      { op: "replace", path: ["turns", 0, "items", 0, "completed"], value: true },
    ]);
    expect(state.activity).toBe("compacting");
    patches(state, 3, [
      { op: "replace", path: ["turns", 0, "items", 1, "completed"], value: true },
    ]);
    expect(state.activity).toBeNull();
    expect(usageOf(state.live(true)).state).toBe("stale");
  });

  it("preserves report identity and a stale barrier across same-thread reselection", () => {
    const prior = new CodexFollowerState(threadId, "owner");
    full(prior, 1, snapshot([turn("turn-a", [compaction("done", true)])]));
    prior.invalidate("disconnected");
    const restored = new CodexFollowerState(threadId, "new-owner", prior.usageRecovery());
    const restoredGeneration = usageOf(restored.live(true)).reportGeneration as number;
    expect(restoredGeneration).toBeGreaterThan(
      usageOf(prior.live(true)).reportGeneration as number,
    );
    const reportFromOwner = (revision: number, body: ReturnType<typeof snapshot>) =>
      restored.notification({
        ...frame(revision, { type: "snapshot", conversationState: body }),
        sourceClientId: "new-owner",
      });
    reportFromOwner(1, snapshot([turn("turn-b")], report()));
    expect(usageOf(restored.live(true))).toMatchObject({
      state: "stale",
      reportId: 1,
      reportGeneration: restoredGeneration,
    });
    restored.notification({
      ...frame(2, {
        type: "patches",
        baseRevision: 1,
        patches: [{ op: "replace", path: ["latestTokenUsageInfo"], value: report() }],
      }),
      sourceClientId: "new-owner",
    });
    expect(usageOf(restored.live(true))).toMatchObject({
      state: "ready",
      reportId: 2,
      reportGeneration: restoredGeneration,
    });
  });

  it("invalidates effective model identity, including native settings precedence", () => {
    const state = new CodexFollowerState(threadId, "owner");
    full(state, 1, Object.assign(snapshot([turn()]), { latestModel: "model-a" }));
    patches(state, 2, [{ op: "replace", path: ["latestModel"], value: "model-b" }]);
    expect(usageOf(state.live(true))).toMatchObject({ state: "stale", reportId: 1 });
    full(
      state,
      3,
      Object.assign(snapshot([turn("turn-b")]), {
        latestModel: "model-b",
        latestThreadSettings: { model: "model-b" },
      }),
    );
    patches(state, 4, [{ op: "replace", path: ["latestTokenUsageInfo"], value: report(30) }]);
    expect(usageOf(state.live(true))).toMatchObject({ state: "ready", reportId: 2 });
    patches(state, 5, [{ op: "replace", path: ["latestModel"], value: "fallback-model" }]);
    expect(usageOf(state.live(true)).state).toBe("ready");
    patches(state, 6, [
      { op: "replace", path: ["latestThreadSettings", "model"], value: "model-c" },
    ]);
    expect(usageOf(state.live(true))).toMatchObject({ state: "stale", reportId: 2 });
  });

  it("does not count historic/missing phase items as active or fabricate a manual turn", () => {
    const state = new CodexFollowerState(threadId, "owner");
    full(state, 1, snapshot([turn("turn-a", [compaction()], "interrupted")]));
    expect(state.activity).toBeNull();
    const pending = new CodexFollowerState(threadId, "owner");
    full(
      pending,
      1,
      snapshot([
        {
          turnId: null,
          status: "inProgress",
          items: [compaction("pending-manual-context-compaction")],
        },
      ]),
    );
    expect(pending.live(true)).toMatchObject({
      activity: "compacting",
      stopEnabled: false,
      sendEnabled: false,
    });
  });

  it("invalidates a malformed stream header or owner reset without restoring old Gauge", () => {
    const state = new CodexFollowerState(threadId, "owner");
    full(state, 1);
    state.notification({
      ...frame(2, { type: "snapshot", conversationState: snapshot() }),
      version: "12",
    });
    expect(state.revision).toBeNull();
    expect(usageOf(state.live(true)).state).toBe("stale");
    full(state, 3);
    expect(state.revision).toBeNull();
    const reset = new CodexFollowerState(threadId, "owner");
    full(reset, 1, snapshot([turn("turn-a", [compaction()])]));
    reset.notification({
      type: "broadcast",
      method: "ipc-connection-reset",
      sourceClientId: "owner",
      params: {},
    });
    expect(reset.activity).toBeNull();
    expect(reset.live(true).sendEnabled).toBe(false);
  });
});

describe("follower final dispatch compaction gate", () => {
  it("rechecks a state change immediately before the socket write callback", async () => {
    const received: unknown[] = [frame(1, { type: "snapshot", conversationState: snapshot() })];
    let bridge: CodexFollowerBridge;
    const sent: string[] = [];
    const connection = {
      clientId: "follower",
      connected: true,
      supportsThreadSettings: true,
      disconnect() {},
      onReadable: () => () => {},
      broadcast: vi.fn(async () => {}),
      receive: vi.fn(async () => received.shift() ?? null),
      request: vi.fn(
        async (
          method: string,
          _params: unknown,
          _owner?: string,
          _notification?: unknown,
          dispatch?: () => void,
        ) => {
          if (method === "thread-owner-discovery") return { handledByClientId: "owner" };
          full(bridge.selectedState!, 2, snapshot([turn("turn-a", [compaction()])]));
          dispatch?.();
          sent.push(method);
          return { method, handledByClientId: "owner", result: {} };
        },
      ),
    };
    vi.spyOn(CodexFollowerConnection, "connectInstalled").mockResolvedValue(
      connection as unknown as CodexFollowerConnection,
    );
    bridge = await CodexFollowerBridge.connect("/fixture/ipc.sock", threadId);
    const dispatch = vi.fn();
    await expect(bridge.mutate("thread-follower-start-turn", {}, 1, dispatch)).rejects.toThrow(
      "session-compacting",
    );
    expect(sent).toEqual([]);
    expect(dispatch).not.toHaveBeenCalled();
    bridge.close();
  });
});

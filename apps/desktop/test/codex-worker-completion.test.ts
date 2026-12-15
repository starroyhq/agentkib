import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CodexAppServerSession } from "../../../packages/backend/src/agents/codex/codex-app-server";
import {
  CodexExternalTurns,
  type EndedTurn,
} from "../../../packages/backend/src/agents/codex/codex-external-turns";
import {
  verifyCodexWorkerCompletion,
  workerCompletionSnapshot,
} from "../../../packages/backend/src/agents/codex/codex-worker-completion";
import {
  ManagedCodexEventBridge,
  ManagedCodexState,
} from "../../../packages/backend/src/agents/codex/managed-codex-state";

const threadId = "01234567-89ab-cdef-0123-456789abcdef";
const terminal: EndedTurn = {
  turnId: "turn-one",
  outcome: "completed",
  startedAt: "2026-11-26T08:14:00.000Z",
  endedAt: "2026-11-26T08:14:00.235Z",
};
const completed = {
  id: terminal.turnId,
  status: "completed",
  completedAt: Date.parse(terminal.endedAt!) / 1000,
  durationMs: 235,
};

async function workerFixture(owner?: () => string | undefined) {
  const session = Object.assign(new EventEmitter(), {
    connected: true,
    request: vi.fn<CodexAppServerSession["request"]>(),
  });
  const persist = vi.fn();
  const onApplied = vi.fn();
  const endedTurns = vi.fn<(nativeId: string) => Promise<EndedTurn[]>>();
  const state = new ManagedCodexState({
    id: "managed",
    workspace_id: "workspace",
    workspace: "/fixture",
    native_id: threadId,
  });
  const bridge = new ManagedCodexEventBridge(
    session as unknown as CodexAppServerSession,
    state,
    persist,
    onApplied,
    undefined,
    owner,
  );
  const notify = (method: string, turn: Record<string, unknown>) =>
    session.emit("notification", { method, params: { threadId, turn } });
  notify("turn/started", { id: "turn-one", status: "inProgress" });
  await bridge.flush();
  persist.mockClear();
  onApplied.mockClear();
  return {
    bridge,
    request: session.request,
    endedTurns,
    persist,
    onApplied,
    notify,
    observe: (now: number, owner = () => true) =>
      workerCompletionSnapshot(bridge, "boot", owner, endedTurns, now),
  };
}

describe("Codex managed Worker completion verification", () => {
  it("recovers a missing completion once through the live bridge and coalesces simultaneous reads", async () => {
    const worker = await workerFixture();
    const home = await mkdtemp(path.join(tmpdir(), "codex-worker-completion-"));
    const transcript = path.join(home, "rollout-fixture.jsonl");
    try {
      const rows = [
        {
          timestamp: terminal.startedAt,
          type: "event_msg",
          payload: { type: "task_started", turn_id: terminal.turnId },
        },
        {
          timestamp: terminal.endedAt,
          type: "event_msg",
          payload: {
            type: "task_complete",
            turn_id: terminal.turnId,
            last_agent_message: "Finished fixture",
          },
        },
      ];
      await writeFile(transcript, rows.map((row) => JSON.stringify(row) + "\n").join(""));
      const reader = new CodexExternalTurns(() => home);
      worker.endedTurns.mockImplementation((id) => reader.endedTurns(id, Date.now(), transcript));
      await expect(worker.observe(0)).resolves.toMatchObject({ status: "running" });
      await expect(worker.observe(19_999)).resolves.toMatchObject({ status: "running" });
      expect(worker.endedTurns).not.toHaveBeenCalled();

      const recovered = await Promise.all([worker.observe(20_000), worker.observe(20_001)]);
      expect(recovered).toEqual([
        expect.objectContaining({ status: "idle" }),
        expect.objectContaining({ status: "idle" }),
      ]);
    } finally {
      await rm(home, { recursive: true });
    }
    expect(worker.endedTurns).toHaveBeenCalledExactlyOnceWith(threadId);
    expect(worker.request).not.toHaveBeenCalled();
    expect(worker.persist).toHaveBeenCalledExactlyOnceWith(
      worker.bridge.state,
      expect.objectContaining({
        turn_id: completed.id,
        turn_meta: { outcome: "completed", duration_ms: 235 },
      }),
    );
    expect(worker.onApplied).toHaveBeenCalledExactlyOnceWith(
      { method: "turn/completed", params: { threadId, turn: completed } },
      expect.objectContaining({
        changed: true,
        turnReply: "Finished fixture",
        terminalClock: {
          turnId: completed.id,
          outcome: "completed",
          atMs: Date.parse(terminal.endedAt!),
          precisionMs: 1,
          source: "native",
        },
      }),
      worker.bridge.state,
    );
    worker.notify("turn/completed", completed);
    await worker.bridge.flush();
    expect(worker.onApplied).toHaveBeenCalledTimes(1);
  });

  it.each(
    [
      [{ ...terminal, startedAt: "2026-11-26T08:14:00.236Z" }],
      [{ ...terminal, endedAt: "2099-11-26T08:14:00.235Z" }],
      [terminal, { ...terminal, outcome: "failed" as const }],
      [terminal, { ...terminal, endedAt: "2026-11-26T08:14:00.236Z" }],
    ].map((turns) => ({ turns })),
  )(
    "preserves the control result without borrowing an inconsistent rollout clock %j",
    async ({ turns }) => {
      const worker = await workerFixture();
      worker.endedTurns.mockResolvedValue(turns);
      await verifyCodexWorkerCompletion(worker.bridge, () => true, worker.endedTurns);
      expect(worker.onApplied).toHaveBeenCalledTimes(1);
      expect(worker.onApplied.mock.calls[0]![1].terminalClock).toBeUndefined();
      expect(worker.bridge.state.lastTurnOutcome).toBe("completed");
      expect(worker.request).not.toHaveBeenCalled();
    },
  );

  it.each([
    { rolloutStart: null, usable: true },
    { rolloutStart: terminal.startedAt, usable: true },
    { rolloutStart: "2026-11-26T08:14:00.200Z", usable: true },
    { rolloutStart: "2026-11-26T08:13:59.999Z", usable: false },
    { rolloutStart: "2026-11-26T08:14:01.000Z", usable: false },
  ])(
    "reconciles a rollout start with the live start at their common precision: %j",
    async ({ rolloutStart, usable }) => {
      const worker = await workerFixture(() => "assigned");
      worker.notify("turn/started", {
        id: terminal.turnId,
        status: "inProgress",
        startedAt: Date.parse(terminal.startedAt!) / 1000,
      });
      await worker.bridge.flush();
      worker.onApplied.mockClear();
      worker.endedTurns.mockResolvedValue([{ ...terminal, startedAt: rolloutStart }]);

      await verifyCodexWorkerCompletion(worker.bridge, () => true, worker.endedTurns);

      expect(worker.onApplied).toHaveBeenCalledTimes(1);
      expect(worker.onApplied.mock.calls[0]![1].terminalClock).toEqual(
        usable
          ? {
              turnId: terminal.turnId,
              outcome: "completed",
              atMs: Date.parse(terminal.endedAt!),
              precisionMs: 1,
              source: "native",
            }
          : undefined,
      );
      expect(worker.bridge.state.lastTurnOutcome).toBe("completed");
      expect(worker.request).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    "reuses only the original queued write proof on repeated same-request recovery: %s",
    async (recorded) => {
      const worker = await workerFixture(() => "assigned");
      const original = "queued-request";
      const turn = { id: "queued-turn", status: "completed", startedAt: 100, completedAt: 101 };
      if (recorded)
        await worker.bridge.withTurnStartEvidence(
          async (start, add) => {
            add();
            start();
          },
          () => undefined,
          original,
        );
      worker.bridge.recoverQueuedStart(original, threadId, turn);
      worker.bridge.recoverQueuedStart(original, threadId, turn);
      worker.notify("turn/started", { ...turn, status: "inProgress" });
      worker.notify("turn/completed", turn);
      await worker.bridge.flush();
      const terminals = worker.onApplied.mock.calls.filter(
        ([value]) => value.method === "turn/completed",
      );
      expect(terminals).toHaveLength(1);
      expect(terminals[0]![1].terminalClock?.atMs).toBe(recorded ? 101_000 : undefined);
    },
  );

  it("leaves the native clock intact when a queued rollout proof is invalidated", async () => {
    const worker = await workerFixture(() => "assigned");
    const persisting = Promise.withResolvers<void>();
    const persist = Promise.withResolvers<void>();
    worker.persist.mockImplementationOnce(() => {
      persisting.resolve();
      return persist.promise;
    });
    worker.notify("turn/started", { id: terminal.turnId, status: "inProgress", startedAt: 100 });
    await persisting.promise;
    let current = true;
    const verification = worker.bridge.acceptVerifiedCompletion(
      threadId,
      { id: terminal.turnId, status: "completed", completedAt: 90 },
      () => current,
      { startedAtMs: 89_000 },
    );
    current = false;
    worker.notify("turn/completed", {
      id: terminal.turnId,
      status: "completed",
      startedAt: 100,
      completedAt: 101,
    });
    persist.resolve();
    await verification;
    await worker.bridge.flush();
    const terminals = worker.onApplied.mock.calls.filter(
      ([value]) => value.method === "turn/completed",
    );
    expect(terminals).toHaveLength(1);
    expect(terminals[0]![1].terminalClock).toEqual({
      turnId: terminal.turnId,
      outcome: "completed",
      atMs: 101_000,
      precisionMs: 1000,
      source: "native",
    });
  });

  it("checks the assignment again after persisting a verified completion", async () => {
    let owner = "initial";
    const worker = await workerFixture(() => owner);
    worker.endedTurns.mockResolvedValue([terminal]);
    worker.persist.mockImplementationOnce(() => {
      owner = "replacement";
    });
    await verifyCodexWorkerCompletion(worker.bridge, () => true, worker.endedTurns);
    expect(worker.onApplied).toHaveBeenCalledTimes(1);
    expect(worker.onApplied.mock.calls[0]![1].terminalClock).toBeUndefined();
    expect(worker.persist).toHaveBeenCalledTimes(1);
  });

  it("fixes a first live observation to the assigned turn before persistence", async () => {
    const worker = await workerFixture(() => "original");
    const clock = vi.spyOn(Date, "now").mockReturnValue(1500);
    try {
      worker.persist.mockImplementation(() => clock.mockReturnValue(4000));
      worker.notify("turn/completed", { id: "turn-one", status: "completed" });
      await worker.bridge.flush();
      expect(worker.onApplied.mock.calls[0]![1].terminalClock).toEqual({
        turnId: "turn-one",
        outcome: "completed",
        source: "observed",
        precisionMs: 1,
        atMs: 1500,
      });
    } finally {
      clock.mockRestore();
    }
  });

  it("does not select a clock from conflicting terminal notifications already in the bridge", async () => {
    const worker = await workerFixture();
    const turn = { ...completed, completedAt: Math.floor(completed.completedAt) };
    worker.notify("turn/completed", turn);
    worker.notify("turn/completed", { ...turn, status: "failed" });
    await worker.bridge.flush();
    expect(worker.onApplied).toHaveBeenCalledTimes(1);
    expect(worker.onApplied.mock.calls[0]![1].terminalClock).toBeUndefined();
    expect(worker.bridge.state.lastTurnOutcome).toBe("completed");
  });

  it.each([undefined, 100, 101])(
    "checks the completion start %s against the unsolicited start without an RPC reply",
    async (startedAt) => {
      const worker = await workerFixture(() => "assigned");
      worker.notify("turn/started", { id: "turn-one", status: "inProgress", startedAt: 100 });
      await worker.bridge.flush();
      worker.onApplied.mockClear();
      worker.notify("turn/completed", {
        id: "turn-one",
        status: "completed",
        startedAt,
        completedAt: 102,
      });
      await worker.bridge.flush();
      expect(worker.onApplied).toHaveBeenCalledTimes(1);
      expect(worker.onApplied.mock.calls[0]![1].terminalClock).toEqual(
        startedAt === 101
          ? undefined
          : {
              turnId: "turn-one",
              outcome: "completed",
              source: "native",
              atMs: 102_000,
              precisionMs: 1000,
            },
      );
      expect(worker.bridge.state.lastTurnOutcome).toBe("completed");
    },
  );

  it.each(["old start", "same end", "conflicting end", "conflicting outcome"] as const)(
    "limits a same-chunk %s to its own turn before the adjacent completion publishes",
    async (overlap) => {
      const worker = await workerFixture(() => "assigned");
      const published: { id: string; atMs?: number }[] = [];
      worker.onApplied.mockImplementation((frame, result) => {
        if (frame.method === "turn/completed")
          published.push({ id: frame.params.turn.id, atMs: result.terminalClock?.atMs });
      });
      worker.notify("turn/completed", { id: "turn-one", status: "completed", completedAt: 102 });
      worker.notify("turn/started", { id: "turn-two", status: "inProgress", startedAt: 103 });
      if (overlap === "old start") {
        worker.notify("turn/started", { id: "turn-one", status: "inProgress", startedAt: 100 });
      } else {
        worker.notify("turn/completed", {
          id: "turn-one",
          status: overlap === "conflicting outcome" ? "failed" : "completed",
          completedAt: overlap === "conflicting end" ? 101 : 102,
        });
      }
      worker.notify("turn/completed", {
        id: "turn-two",
        status: "completed",
        startedAt: 103,
        completedAt: 104,
      });
      await worker.bridge.flush();
      expect(published).toEqual([
        { id: "turn-one", atMs: overlap.startsWith("conflicting") ? undefined : 102_000 },
        { id: "turn-two", atMs: 104_000 },
      ]);
      expect(worker.bridge.state.lastTurnId).toBe("turn-two");
      expect(worker.bridge.state.lastTurnOutcome).toBe("completed");
    },
  );

  it("leaves a stuck, active or unverified turn alone and spaces its read attempts", async () => {
    const worker = await workerFixture();
    worker.endedTurns
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ ...terminal, turnId: "turn-other" }])
      .mockResolvedValueOnce([{ ...terminal, endedAt: null }])
      .mockResolvedValueOnce([{ ...terminal, outcome: "cancelled", endedAt: "invalid date" }])
      .mockResolvedValueOnce([{ ...terminal, superseded: true }])
      .mockResolvedValueOnce([{ ...terminal, outcome: "cancelled" }]);
    for (const now of [0, 20_000, 20_001, 39_999, 40_000, 60_000, 80_000, 100_000]) {
      await expect(worker.observe(now)).resolves.toMatchObject({ status: "running" });
    }
    expect(worker.endedTurns).toHaveBeenCalledTimes(5);
    expect(worker.request).not.toHaveBeenCalled();
    expect(worker.onApplied).not.toHaveBeenCalled();

    await expect(worker.observe(120_000)).resolves.toMatchObject({ status: "idle" });
    expect(worker.onApplied).toHaveBeenCalledTimes(1);
  });

  it("discards a read which finishes after the resident writer changed", async () => {
    const worker = await workerFixture();
    let resolve!: (value: EndedTurn[]) => void;
    worker.endedTurns.mockReturnValue(
      new Promise((accept) => {
        resolve = accept;
      }),
    );
    let current = true;
    await worker.observe(0);
    const checking = worker.observe(20_000, () => current);
    current = false;
    resolve([terminal]);
    await expect(checking).resolves.toMatchObject({ status: "running" });
    expect(worker.onApplied).not.toHaveBeenCalled();
  });

  it("verifies an explicit recovery through the same reader and skips a revoked owner", async () => {
    const worker = await workerFixture();
    worker.endedTurns.mockResolvedValue([{ ...terminal, outcome: "cancelled" }]);
    await verifyCodexWorkerCompletion(worker.bridge, () => false, worker.endedTurns);
    expect(worker.bridge.state.turnId).toBe(terminal.turnId);
    expect(worker.endedTurns).not.toHaveBeenCalled();

    await verifyCodexWorkerCompletion(worker.bridge, () => true, worker.endedTurns);
    expect(worker.bridge.state.turnId).toBeNull();
    expect(worker.endedTurns).toHaveBeenCalledExactlyOnceWith(threadId);
    expect(worker.request).not.toHaveBeenCalled();
  });
});

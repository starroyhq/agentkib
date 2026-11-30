import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ClaudeHostStateStore,
  claudeScheduleView,
  scheduleRequiresReconcile,
  type ClaudeHostGoal,
  type ClaudeHostWork,
} from "../../../packages/backend/src/agents/claude/claude-host-state";
import { ClaudeBridgeReportStore } from "../../../packages/backend/src/agents/claude/claude-bridge-reports";
import { claudeReportsForTerminal } from "../../../packages/backend/src/agents/claude/claude-terminal-handback";
import { claudeTurnTokens } from "../../../packages/backend/src/agents/claude/claude-context-usage";
import {
  commitClaudeSettings,
  displayNativeHandoverModel,
} from "../../../packages/backend/src/agents/claude/claude-handover-model-state";
import {
  claudeScheduleNeedsUser,
  resumeClaudeScheduleQueue,
} from "../../../packages/backend/src/agents/claude/claude-schedule-recovery";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
  openManagedLedger,
  replayManagedCommand,
} from "../../../packages/backend/src/managed-ledger";
import {
  projectWorkerReports,
  rememberWorkerReport,
} from "../../../packages/backend/src/worker-report-ledger";

import { projectClaudeQueue } from "../../../packages/backend/src/agents/claude/claude-host-state-projection";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

async function fixture() {
  const directory = await mkdtemp(path.join(await realpath(os.tmpdir()), "agentkib-claude-host-"));
  directories.push(directory);
  const sessionId = randomUUID();
  const store = new ClaudeHostStateStore(directory, randomUUID());
  return { directory, sessionId, store };
}

it("only accepts native model evidence from a new turn in the current setting generation", async () => {
  const { directory, sessionId, store } = await fixture();
  store.importTerminalHandover(sessionId, { permissionMode: "plan" }, [], undefined);
  const old = store.read(sessionId).nativeHandoverModel!;
  expect(store.confirmNativeHandoverModel(sessionId, old.generation, "A", "model-a")).toBe(true);
  expect(displayNativeHandoverModel(store.read(sessionId))).toBe("model-a");
  store.update(sessionId, (state) => commitClaudeSettings(state, { model: "model-b" }, "A", false));
  store.update(sessionId, (state) => commitClaudeSettings(state, {}, "B", true));

  const restarted = new ClaudeHostStateStore(directory, randomUUID());
  const current = restarted.read(sessionId).nativeHandoverModel!;
  expect(current).toMatchObject({ baselineTurnId: "B" });
  expect(displayNativeHandoverModel(restarted.read(sessionId))).toBeNull();
  expect(restarted.confirmNativeHandoverModel(sessionId, old.generation, "A", "model-a")).toBe(
    false,
  );
  expect(restarted.confirmNativeHandoverModel(sessionId, current.generation, "B", "model-b")).toBe(
    false,
  );
  expect(restarted.confirmNativeHandoverModel(sessionId, current.generation, "C", "model-c")).toBe(
    true,
  );
  expect(restarted.read(sessionId).settings.model).toBeUndefined();
  expect(displayNativeHandoverModel(restarted.read(sessionId))).toBe("model-c");
});
function goal(overrides: Partial<ClaudeHostGoal> = {}): ClaudeHostGoal {
  return {
    id: randomUUID(),
    generation: randomUUID(),
    objective: "Complete the synthetic check",
    status: "active",
    deviceId: "device-a",
    tokenBudget: null,
    tokensUsed: 0,
    reason: null,
    lastReport: null,
    ...overrides,
  };
}
function queued(overrides: Partial<ClaudeHostWork> = {}): ClaudeHostWork {
  return {
    id: randomUUID(),
    requestId: randomUUID(),
    deviceId: "device-a",
    originDeviceId: "device-a",
    kind: "queue",
    status: "pending",
    input: "Synthetic queued input",
    requiresAttachments: false,
    createdAt: new Date().toISOString(),
    report: null,
    usage: null,
    ...overrides,
  };
}
function dispatch(store: ClaudeHostStateStore, sessionId: string): ClaudeHostWork {
  const work = store.next(sessionId)!;
  expect(work).not.toBeNull();
  store.claim(sessionId, work.id, work.deviceId);
  store.dispatched(sessionId, work.id);
  return work;
}
function pendingReport(stepId: string, outcome: "continue" | "complete" | "blocked" = "complete") {
  return {
    stepId,
    reportId: randomUUID(),
    outcome,
    summary: "Synthetic check passed",
    evidence: ["Checked output in fixture"],
    remainingWork: outcome === "complete" ? [] : ["Next check"],
  };
}

describe("Claude scheduling candidates", () => {
  it("keeps live work, active goals and resumable pauses without reading unrelated records", async () => {
    const { directory, store } = await fixture();
    expect(store.scheduleCandidateIds()).toEqual([]);
    for (const status of ["pending", "claimed", "dispatched", "unknown"] as const)
      store.update(status, (state) => state.work.push(queued({ status })));
    store.update("goal", (state) => (state.goal = goal()));
    store.update("repairable", (state) => {
      state.paused = true;
      state.reason = "scheduled-outcome-unknown";
    });
    const continueAt = Date.now() - 60 * 60_000;
    for (const id of ["armed-limit", "manual-limit", "previous-boot"]) {
      store.update(id, (state) => {
        state.paused = true;
        state.reason = "usage-limit";
        state.usageLimit = {
          agent: "claude-code",
          kind: "five-hour",
          scope: null,
          message: "Synthetic rate limit",
          resetsAt: continueAt,
          continueAt,
          manual: id === "manual-limit" ? "off" : null,
          autoContinues: 0,
          deviceId: "device-a",
          bootId: id === "previous-boot" ? randomUUID() : store.bootId,
        };
      });
    }
    store.update("settled", (state) => state.work.push(queued({ status: "succeeded" })));
    store.update("user-paused", (state) => {
      state.paused = true;
      state.reason = "user-paused";
    });
    store.update("serial-session-queue:other:fixture", (state) => state.work.push(queued()));
    const database = openManagedLedger(directory)!;
    try {
      const insert = database.prepare("INSERT INTO claude_host_states VALUES (?, ?)");
      insert.run("bad-json", "{");
      insert.run("bad-work", JSON.stringify({ version: 1, work: ["malformed item"] }));
      const armed = store.peek("armed-limit")!;
      insert.run(
        "missing-manual",
        JSON.stringify({ ...armed, usageLimit: { ...armed.usageLimit, manual: undefined } }),
      );
      expect(store.scheduleCandidateIds()).toEqual([
        "armed-limit",
        "claimed",
        "dispatched",
        "goal",
        "pending",
        "repairable",
        "unknown",
      ]);
      // Listing is read-only. A stale arm and a recoverable pause still reach their normal handlers.
      expect(store.peek("armed-limit")?.usageLimit?.continueAt).toBe(continueAt);
      expect(store.peek("repairable")?.paused).toBe(true);
    } finally {
      database.close();
    }
  });
});

describe("terminal Project Agent report import", () => {
  it("retains accepted report IDs and aliases when the route changes in either direction", async () => {
    const { directory, sessionId, store } = await fixture();
    const root = path.join(directory, "claude-bridge");
    const binding = randomUUID();
    const primary = randomUUID();
    const alias = randomUUID();
    const bridge = new ClaudeBridgeReportStore(root);
    expect(bridge.push(binding, sessionId, "one", primary)).toBe(false);
    expect(bridge.push(binding, sessionId, "two", alias)).toBe(true);
    const offered = bridge.queue(binding, sessionId);
    bridge.offer(binding, sessionId, offered, true);
    bridge.remove(binding, sessionId, offered, true);

    const restarted = new ClaudeHostStateStore(directory, store.bootId);
    expect(restarted.addReport(sessionId, "device-a", "one", primary)).toBe(false);
    expect(restarted.addReport(sessionId, "device-a", "two", alias)).toBe(true);
    expect(restarted.next(sessionId)).toBeNull();
    expect(() => restarted.addReport(sessionId, "device-a", "different text", primary)).toThrow(
      "request-id-reused-with-different-input",
    );

    const managed = randomUUID();
    expect(restarted.addReport(sessionId, "device-a", "three", managed)).toBe(false);
    const delivered = dispatch(restarted, sessionId);
    restarted.complete(sessionId, delivered.requestId, { success: true, usage: null });
    const newBinding = randomUUID();
    const reconnected = new ClaudeBridgeReportStore(root);
    expect(reconnected.push(newBinding, sessionId, "three", managed)).toBe(false);
    expect(() => reconnected.push(newBinding, sessionId, "different", managed)).toThrow(
      "request-id-reused-with-different-input",
    );
    expect(reconnected.queue(newBinding, sessionId)).toEqual([]);
    expect(reconnected.push(randomUUID(), randomUUID(), "three", managed)).toBe(false);
  });

  it.each([true, false])(
    "returns an unoffered report and its alias after restarting (source already removed: %s)",
    async (sourceRemoved) => {
      const { directory, sessionId, store } = await fixture();
      const root = path.join(directory, "claude-bridge");
      const binding = randomUUID();
      const primary = randomUUID();
      const alias = randomUUID();
      let bridge = new ClaudeBridgeReportStore(root);
      expect(bridge.push(binding, sessionId, "one", primary)).toBe(false);
      expect(bridge.push(binding, sessionId, "two", alias)).toBe(true);
      const source = bridge.queue(binding, sessionId);
      store.importTerminalHandover(sessionId, {}, source, "device-a");
      if (sourceRemoved) bridge.remove(binding, sessionId, source);

      // The next process acquires the returned lease before the source outbox was trimmed.
      bridge = new ClaudeBridgeReportStore(root);
      const pending = claudeReportsForTerminal(store.peek(sessionId)!.work);
      expect(pending.map(({ workId }) => workId)).toEqual([primary]);
      const reports = pending.map(({ report }) => report);
      expect(bridge.importReturned(binding, sessionId, reports, true).moved).toEqual(
        new Set(reports),
      );
      expect(bridge.queue(binding, sessionId)).toEqual([
        { id: primary, text: "one\n\ntwo", mergedIds: [alias], returnWorkId: pending[0]!.workId },
      ]);
      // Interrupt again after the terminal commit, before removing the source work item.
      bridge = new ClaudeBridgeReportStore(root);
      const restarted = new ClaudeHostStateStore(directory, store.bootId);
      expect(restarted.peek(sessionId)?.work).toHaveLength(1);
      expect(restarted.next(sessionId)).toBeNull();
      expect(bridge.importReturned(binding, sessionId, reports, true).moved).toEqual(
        new Set(reports),
      );

      const roundTrip = bridge.queue(binding, sessionId);
      restarted.importTerminalHandover(sessionId, {}, roundTrip, "device-a");
      restarted.importTerminalHandover(sessionId, {}, roundTrip, "device-a");
      bridge.remove(binding, sessionId, roundTrip);
      const work = dispatch(restarted, sessionId);
      expect(work.id).not.toBe(primary);
      expect(work).toMatchObject({ input: "one\n\ntwo", workerReportIds: [primary, alias] });
      expect(restarted.peek(sessionId)?.work).toHaveLength(1);
      expect(bridge.queue(binding, sessionId)).toEqual([]);
    },
  );

  it("never enqueues a terminal-acknowledged handback on the next managed takeover", async () => {
    const { directory, sessionId, store } = await fixture();
    const root = path.join(directory, "claude-bridge");
    const binding = randomUUID();
    const reported = randomUUID();
    const addedAfterAdoption = randomUUID();
    let bridge = new ClaudeBridgeReportStore(root);
    bridge.push(binding, sessionId, "from terminal", reported);
    store.importTerminalHandover(sessionId, {}, bridge.queue(binding, sessionId), "device-a");

    // The source copy survives a committed takeover. A report appended while managed
    // must be handed back with it without a second terminal input for its prefix.
    expect(store.addReport(sessionId, "device-a", "from managed", addedAfterAdoption)).toBe(true);
    const pending = claudeReportsForTerminal(store.peek(sessionId)!.work).map(
      ({ report }) => report,
    );
    expect(bridge.importReturned(binding, sessionId, pending, true).moved).toEqual(
      new Set(pending),
    );
    const returned = bridge.queue(binding, sessionId);
    expect(returned).toMatchObject([
      { id: reported, text: "from terminal\n\nfrom managed", mergedIds: [addedAfterAdoption] },
    ]);
    bridge.offer(binding, sessionId, returned, true);
    bridge.remove(binding, sessionId, returned, true);

    bridge = new ClaudeBridgeReportStore(root);
    const restarted = new ClaudeHostStateStore(directory, randomUUID());
    restarted.importTerminalHandover(sessionId, {}, bridge.queue(binding, sessionId), "device-a");
    expect(restarted.addReport(sessionId, "device-a", "from terminal", reported)).toBe(false);
    expect(restarted.addReport(sessionId, "device-a", "from managed", addedAfterAdoption)).toBe(
      true,
    );
    expect(restarted.next(sessionId)).toBeNull();
    expect(restarted.peek(sessionId)?.paused).toBe(false);
  });

  it("records a terminal outbox intake without native proof and fences cross-route replay", async () => {
    const { directory, sessionId, store } = await fixture();
    const root = path.join(directory, "claude-bridge");
    const binding = randomUUID();
    const reportId = randomUUID();
    const alias = randomUUID();
    let bridge = new ClaudeBridgeReportStore(root);
    bridge.push(binding, sessionId, "first report", reportId);
    bridge.push(binding, sessionId, "merged report", alias);
    const batch = bridge.queue(binding, sessionId);
    bridge.offer(binding, sessionId, batch, false);
    const offered = bridge.queue(binding, sessionId);
    expect(offered).toMatchObject([{ id: reportId, offered: true, mergedIds: [alias] }]);
    expect(offered[0]?.nativeReceipt).toBeUndefined();
    bridge.remove(binding, sessionId, offered, true);

    const database = openManagedLedger(directory)!;
    try {
      const receipts = database.prepare(
        "SELECT terminal_intake, terminal_ack, merged FROM claude_report_admissions WHERE session_id=? AND report_id=?",
      );
      expect(receipts.get(sessionId, reportId)).toEqual({
        terminal_intake: 1,
        terminal_ack: 0,
        merged: 0,
      });
      expect(receipts.get(sessionId, alias)).toEqual({
        terminal_intake: 1,
        terminal_ack: 0,
        merged: 1,
      });
    } finally {
      database.close();
    }

    const restarted = new ClaudeHostStateStore(directory, store.bootId);
    expect(restarted.addReport(sessionId, "device-a", "first report", reportId)).toBe(false);
    expect(restarted.addReport(sessionId, "device-a", "merged report", alias)).toBe(true);
    expect(restarted.next(sessionId)).toBeNull();
    bridge = new ClaudeBridgeReportStore(root);
    const reports = batch.map(({ id, text, mergedIds }) => ({
      id,
      text,
      mergedIds,
      returnWorkId: randomUUID(),
    }));
    expect(bridge.importReturned(binding, sessionId, reports, true).moved).toEqual(
      new Set(reports),
    );
    expect(bridge.queue(binding, sessionId)).toEqual([]);
  });

  it("clears an exact stale bridge batch after managed delivery and an empty handback", async () => {
    const { directory, sessionId, store } = await fixture();
    const root = path.join(directory, "claude-bridge");
    const binding = randomUUID();
    const reportId = randomUUID();
    const alias = randomUUID();
    const bridge = new ClaudeBridgeReportStore(root);
    bridge.push(binding, sessionId, "first report", reportId);
    bridge.push(binding, sessionId, "merged report", alias);
    const source = bridge.queue(binding, sessionId);
    store.importTerminalHandover(sessionId, {}, source, "device-a");

    // Interrupt after committing the managed import but before trimming the bridge queue.
    const restarted = new ClaudeHostStateStore(directory, randomUUID());
    const sent = dispatch(restarted, sessionId);
    expect(sent.workerReportIds).toEqual([reportId, alias]);
    restarted.complete(sessionId, sent.requestId, { success: true, usage: null });

    // Ordinary bridge reads cannot discard the copy before release has been confirmed.
    const reconnected = new ClaudeBridgeReportStore(root);
    expect(reconnected.queue(binding, sessionId)).toEqual(source);
    const released = claudeReportsForTerminal(restarted.peek(sessionId)!.work);
    expect(released).toEqual([]);
    reconnected.importReturned(
      binding,
      sessionId,
      released.map(({ report }) => report),
      true,
    );
    expect(reconnected.queue(binding, sessionId)).toEqual([]);
    expect(new ClaudeBridgeReportStore(root).queue(binding, sessionId)).toEqual([]);
    expect(restarted.next(sessionId)).toBeNull();
  });

  it("recognizes a managed report receipt written before the cross-route ledger", async () => {
    const { directory, sessionId, store } = await fixture();
    const id = randomUUID();
    store.addReport(sessionId, "device-a", "a managed report", id);
    const database = openManagedLedger(directory)!;
    try {
      // An earlier host persists admission in managed_commands only.
      database.prepare("DELETE FROM claude_report_admissions WHERE session_id=?").run(sessionId);
    } finally {
      database.close();
    }
    const bridge = new ClaudeBridgeReportStore(path.join(directory, "claude-bridge"));
    const binding = randomUUID();
    expect(bridge.push(binding, sessionId, "a managed report", id)).toBe(false);
    expect(bridge.queue(binding, sessionId)).toEqual([]);
    expect(() => bridge.push(binding, sessionId, "other text", id)).toThrow(
      "request-id-reused-with-different-input",
    );
  });

  it("binds each imported report to the managed user message that receives its text", async () => {
    const { directory, sessionId, store } = await fixture();
    const recorded = ["first", "second", "third"].map((text) => ({
      reportId: randomUUID(),
      text,
      parts: [
        {
          text,
          meta: {
            kind: "turn-ended" as const,
            agent: "codex",
            workerSessionId: text,
            workerName: text,
            occurredAt: "2026-11-26T12:00:00.000Z",
            requiresUser: false,
          },
        },
      ],
    }));
    for (const delivery of recorded) rememberWorkerReport(directory, sessionId, delivery);
    const [first, second, third] = recorded;
    store.addReport(sessionId, "device-a", first.text, first.reportId);
    store.importTerminalHandover(
      sessionId,
      {},
      [{ id: second.reportId, text: second.text }],
      "device-a",
    );
    const original = dispatch(store, sessionId);
    store.complete(sessionId, original.requestId, { success: true, usage: null });
    store.importTerminalHandover(
      sessionId,
      {},
      [{ id: second.reportId, text: "second\n\nthird", mergedIds: [third.reportId] }],
      "device-a",
    );
    const suffix = dispatch(store, sessionId);

    const project = ({ requestId, input }: ClaudeHostWork) =>
      projectWorkerReports(directory, sessionId, {
        kind: "user-message",
        id: requestId,
        content: input,
      });
    expect(project(original)).toMatchObject({
      content: "first\n\nsecond",
      worker_reports: {
        reportId: first.reportId,
        parts: [first.parts[0].meta, second.parts[0].meta],
      },
    });
    expect(project(suffix)).toMatchObject({
      content: "third",
      worker_reports: { reportId: third.reportId, parts: [third.parts[0].meta] },
    });
  });

  it("joins waiting reports and recognizes retries after delivery, restart, and work pruning", async () => {
    const { directory, sessionId, store } = await fixture();
    const primary = randomUUID();
    const merged = randomUUID();
    const secondBatch = randomUUID();
    const reports = [
      { id: primary, text: "one\n\ntwo", mergedIds: [merged] },
      { id: secondBatch, text: "three" },
    ];
    store.addReport(sessionId, "device-a", "already waiting");
    store.importTerminalHandover(sessionId, {}, reports, "device-a");
    store.importTerminalHandover(sessionId, {}, reports, "device-a");
    const work = dispatch(store, sessionId);
    expect(work.input).toBe("already waiting\n\none\n\ntwo\n\nthree");
    store.complete(sessionId, work.requestId, { success: true, usage: null });
    // Like retained-history pruning, remove the settled work, keeping the source receipts.
    store.update(sessionId, (state) => (state.work = []));

    const restarted = new ClaudeHostStateStore(directory, randomUUID());
    restarted.importTerminalHandover(sessionId, {}, reports, "device-a");
    expect(restarted.addReport(sessionId, "device-a", "one", primary)).toBe(false);
    expect(restarted.addReport(sessionId, "device-a", "two", merged)).toBe(true);
    expect(restarted.addReport(sessionId, "device-a", "three", secondBatch)).toBe(false);
    expect(() => restarted.addReport(sessionId, "device-b", "one", primary)).toThrow(
      "request-id-reused-with-different-input",
    );
    expect(restarted.next(sessionId)).toBeNull();
  });

  it("imports only newly appended text when a prior handover could not acknowledge the bridge", async () => {
    const { directory, sessionId, store } = await fixture();
    const id = randomUUID();
    const appended = randomUUID();
    store.importTerminalHandover(sessionId, {}, [{ id, text: "first" }], "device-a");

    const restarted = new ClaudeHostStateStore(directory, randomUUID());
    const reports = [{ id, text: "first\n\nsecond", mergedIds: [appended] }];
    restarted.importTerminalHandover(sessionId, {}, reports, "device-a");
    restarted.importTerminalHandover(sessionId, {}, reports, "device-a");
    expect(restarted.addReport(sessionId, "device-a", "second", appended)).toBe(true);
    expect(restarted.read(sessionId).work.map(({ input }) => input)).toEqual(["first\n\nsecond"]);
    expect(() =>
      restarted.importTerminalHandover(sessionId, {}, [{ id, text: "unrelated" }], "device-a"),
    ).toThrow("claude-terminal-report-unconfirmed");
  });

  it("keeps separate batches at the managed merge limit and recognizes previously imported work", async () => {
    const { sessionId, store } = await fixture();
    const known = randomUUID();
    const merged = randomUUID();
    const prior = "a".repeat(16_000);
    const next = "b".repeat(16_000);
    store.update(sessionId, (state) => {
      state.work.push(queued({ id: known, requestId: known, kind: "report", input: prior }));
    });
    store.importTerminalHandover(
      sessionId,
      {},
      [
        { id: known, text: prior, mergedIds: [merged] },
        { id: randomUUID(), text: next },
      ],
      "device-a",
    );
    expect(store.addReport(sessionId, "device-a", "already imported", merged)).toBe(true);
    expect(store.read(sessionId).work.map(({ input }) => input)).toEqual([prior, next]);
  });
});

describe("Claude sessions an earlier release archived in AgentKib", () => {
  function legacy(directory: string, sessionId: string, state: Record<string, unknown>) {
    const database = openManagedLedger(directory, true)!;
    try {
      database.exec(
        "CREATE TABLE IF NOT EXISTS claude_host_states(session_id TEXT PRIMARY KEY, record TEXT NOT NULL)",
      );
      database
        .prepare("INSERT INTO claude_host_states(session_id,record) VALUES(?,?)")
        .run(sessionId, JSON.stringify(state));
    } finally {
      database.close();
    }
  }
  // Archive always paused; the flag alone is enough to stay paused.
  const archived = (bootId: string) => ({
    version: 1,
    bootId,
    revision: 4,
    title: null,
    archived: true,
    settings: {},
    paused: false,
    reason: "archived",
    goal: goal({ status: "paused", reason: "archived" }),
    work: [queued()],
    settledRequests: [],
  });

  it("come back as unarchive left them: paused until the user resumes", async () => {
    const { directory, sessionId } = await fixture();
    const bootId = randomUUID();
    legacy(directory, sessionId, archived(bootId));
    const store = new ClaudeHostStateStore(directory, bootId);
    // A catalog peek sees the same, without writing.
    expect(store.peek(sessionId)).not.toHaveProperty("archived");
    const state = store.read(sessionId);
    expect(state).not.toHaveProperty("archived");
    expect(state).toMatchObject({
      paused: true,
      reason: "user-paused",
      goal: { status: "paused", reason: "user-paused" },
      revision: 5,
    });
    // Nothing runs until the user resumes.
    expect(store.next(sessionId)).toBeNull();
    expect(store.read(sessionId).revision).toBe(5);
  });

  it("are left as they were when they were not archived", async () => {
    const { directory, sessionId } = await fixture();
    const bootId = randomUUID();
    legacy(directory, sessionId, {
      ...archived(bootId),
      archived: false,
      paused: false,
      reason: null,
      goal: null,
    });
    const state = new ClaudeHostStateStore(directory, bootId).read(sessionId);
    expect(state).not.toHaveProperty("archived");
    expect(state).toMatchObject({ paused: false, reason: null, revision: 4 });
  });

  it("forget a deleted session's state", async () => {
    const { store, sessionId } = await fixture();
    store.pause(sessionId, "delete-requested");
    expect(store.peek(sessionId)).toMatchObject({ paused: true });
    store.forget(sessionId);
    expect(store.peek(sessionId)).toBeNull();
  });
});

describe("Claude host orchestration persistence", () => {
  it("commits receipts with mutations and rejects cross-device request ID reuse", async () => {
    const { store, sessionId, directory } = await fixture();
    const command = {
      requestId: randomUUID(),
      deviceId: "device-a",
      operation: "rename",
      title: "Title",
      runtimeBootId: store.bootId,
    };
    let writes = 0;
    const mutate = (state: ReturnType<typeof store.read>) => {
      writes++;
      state.title = "Title";
      return { title: state.title };
    };
    const first = store.command(sessionId, command, "workspace", mutate);
    const reloaded = new ClaudeHostStateStore(directory, randomUUID());
    expect(
      reloaded.command(
        sessionId,
        { ...command, runtimeBootId: reloaded.bootId },
        "workspace",
        mutate,
      ),
    ).toEqual(first);
    expect(writes).toBe(1);
    expect(reloaded.read(sessionId).title).toBe("Title");
    expect(() =>
      reloaded.command(sessionId, { ...command, deviceId: "device-b" }, "workspace", mutate),
    ).toThrow("request-id-reused-with-different-input");
    expect(() =>
      reloaded.command(sessionId, { ...command, title: "Different" }, "workspace", mutate),
    ).toThrow("request-id-reused-with-different-input");
    expect(writes).toBe(1);
  });

  it("claims the oldest queue item before any goal and keeps exactly one dispatched item", async () => {
    const { store, sessionId } = await fixture();
    const first = queued();
    const second = queued({ deviceId: "device-b", originDeviceId: "device-b" });
    store.update(sessionId, (state) => {
      state.goal = goal();
      state.work.push(first, second);
    });
    expect(store.next(sessionId)?.id).toBe(first.id);
    expect(() => store.claim(sessionId, second.id, second.deviceId)).toThrow("stale-queue-order");
    expect(() => store.claim(sessionId, first.id, "device-b")).toThrow("stale-schedule-item");
    store.claim(sessionId, first.id, first.deviceId);
    expect(store.next(sessionId)).toBeNull();
    expect(() => store.claim(sessionId, second.id, second.deviceId)).toThrow("schedule-paused");
    store.dispatched(sessionId, first.id);
    store.complete(sessionId, first.requestId, { success: true, usage: null });
    expect(dispatch(store, sessionId).id).toBe(second.id);
    store.complete(sessionId, second.requestId, { success: true, usage: null });
    expect(store.next(sessionId)?.kind).toBe("goal");
  });

  it("sends a lead's reports after the person's queued messages and before the goal, as one message while they wait", async () => {
    const { store, sessionId } = await fixture();
    const message = queued();
    store.update(sessionId, (state) => {
      state.goal = goal();
      state.work.push(message);
    });
    expect(store.addReport(sessionId, "device-a", '[AgentKib report] Lane "a" · turn ended')).toBe(
      false,
    );
    expect(store.addReport(sessionId, "device-a", '[AgentKib report] Lane "b" · turn ended')).toBe(
      true,
    );
    expect(store.next(sessionId)?.id).toBe(message.id);
    const report = store.read(sessionId).work.find((work) => work.kind === "report")!;
    expect(() => store.claim(sessionId, report.id, "device-a")).toThrow("stale-queue-order");
    store.claim(sessionId, message.id, message.deviceId);
    store.dispatched(sessionId, message.id);
    store.complete(sessionId, message.requestId, { success: true, usage: null });
    expect(store.next(sessionId)).toMatchObject({
      kind: "report",
      deviceId: "device-a",
      input: '[AgentKib report] Lane "a" · turn ended\n\n[AgentKib report] Lane "b" · turn ended',
    });
    store.claim(sessionId, report.id, "device-a");
    // Claimed: a later report waits for a turn of its own.
    expect(store.addReport(sessionId, "device-a", "later")).toBe(false);
    store.dispatched(sessionId, report.id);
    store.complete(sessionId, report.requestId, { success: true, usage: null });
    expect(store.next(sessionId)).toMatchObject({ kind: "report", input: "later" });
    expect(() => store.addReport(sessionId, "device a", "x")).toThrow("invalid-report");
  });

  it("replays a report ID without requeueing or remerging even after its turn completed", async () => {
    const { store, sessionId, directory } = await fixture();
    const first = randomUUID();
    const merged = randomUUID();
    expect(store.addReport(sessionId, "device-a", "one", first)).toBe(false);
    expect(store.addReport(sessionId, "device-a", "two", merged)).toBe(true);
    expect(store.addReport(sessionId, "device-a", "two", merged)).toBe(true);
    const report = dispatch(store, sessionId);
    expect(report.input).toBe("one\n\ntwo");
    store.complete(sessionId, report.requestId, { success: true, usage: null });

    const restarted = new ClaudeHostStateStore(directory, "new-boot");
    expect(restarted.addReport(sessionId, "device-a", "one", first)).toBe(false);
    expect(restarted.addReport(sessionId, "device-a", "two", merged)).toBe(true);
    expect(() => restarted.addReport(sessionId, "device-a", "other", merged)).toThrow(
      "request-id-reused-with-different-input",
    );
    expect(restarted.next(sessionId)).toBeNull();
  });

  it("does not merge a small new report ahead of an older batch that could not fit", async () => {
    const { store, sessionId } = await fixture();
    const first = `first ${"a".repeat(19_000)}`;
    const second = `second ${"b".repeat(19_000)}`;
    expect(store.addReport(sessionId, "device-a", first, randomUUID())).toBe(false);
    expect(store.addReport(sessionId, "device-a", second, randomUUID())).toBe(false);
    const thirdId = randomUUID();
    expect(store.addReport(sessionId, "device-a", "third", thirdId)).toBe(true);
    expect(store.addReport(sessionId, "device-a", "third", thirdId)).toBe(true);

    let work = dispatch(store, sessionId);
    expect(work.input).toBe(first);
    store.complete(sessionId, work.requestId, { success: true, usage: null });
    work = dispatch(store, sessionId);
    expect(work.input).toBe(`${second}\n\nthird`);
    store.complete(sessionId, work.requestId, { success: true, usage: null });
    expect(store.next(sessionId)).toBeNull();
  });

  it("resumes previously claimed input and pending reports after restart while pausing the goal", async () => {
    const { store, sessionId, directory } = await fixture();
    const item = queued();
    const report = queued({ kind: "report" });
    store.update(sessionId, (state) => {
      state.goal = goal();
      state.work.push(item, report);
    });
    store.claim(sessionId, item.id, item.deviceId);
    expect(store.pauseQueueForQuit(sessionId)).toBe(true);
    expect(store.next(sessionId)).toBeNull();

    const restarted = new ClaudeHostStateStore(directory, randomUUID());
    const recovered = restarted.read(sessionId);
    expect(recovered).toMatchObject({
      paused: false,
      reason: null,
      goal: { status: "paused" },
      work: [item, report],
      bootId: restarted.bootId,
    });
    expect(restarted.read(sessionId).revision).toBe(recovered.revision);
    expect(dispatch(restarted, sessionId)).toEqual(item);
    restarted.complete(sessionId, item.requestId, { success: true, usage: null });
    expect(dispatch(restarted, sessionId)).toEqual(report);
    restarted.complete(sessionId, report.requestId, { success: true, usage: null });
    expect(restarted.next(sessionId)).toBeNull();
  });

  it("returns a crash-interrupted claim to pending without a confirmation pause", async () => {
    const { store, sessionId, directory } = await fixture();
    const item = queued();
    store.update(sessionId, (state) => state.work.push(item));
    store.claim(sessionId, item.id, item.deviceId);

    const restarted = new ClaudeHostStateStore(directory, randomUUID());
    expect(restarted.next(sessionId)).toEqual(item);
    expect(restarted.read(sessionId)).toMatchObject({ paused: false, reason: null });
  });

  it("never resends dispatched work after restart without explicit resolution", async () => {
    const { store, sessionId, directory } = await fixture();
    const item = queued();
    store.update(sessionId, (state) => state.work.push(item));
    dispatch(store, sessionId);
    const restarted = new ClaudeHostStateStore(directory, randomUUID());
    expect(restarted.read(sessionId).work[0]?.status).toBe("unknown");
    restarted.update(sessionId, (state) => {
      state.paused = false;
      state.reason = null;
    });
    expect(restarted.next(sessionId)).toBeNull();
    expect(() => restarted.claim(sessionId, item.id, item.deviceId)).toThrow("schedule-paused");
  });

  it("requires a pending report and a successful native result to complete a goal", async () => {
    const { store, sessionId } = await fixture();
    store.update(sessionId, (state) => {
      state.goal = goal();
    });
    const work = dispatch(store, sessionId);
    const report = pendingReport(work.id);
    store.report(sessionId, work.id, report);
    store.report(sessionId, work.id, report);
    expect(store.read(sessionId).goal?.status).toBe("active");
    expect(() => store.report(sessionId, work.id, { ...report, summary: "Changed" })).toThrow(
      "goal-report-conflict",
    );
    store.complete(sessionId, work.requestId, {
      success: true,
      usage: { input_tokens: 2, output_tokens: 3 },
    });
    expect(store.read(sessionId).goal).toMatchObject({
      status: "completed",
      tokensUsed: 5,
      lastReport: report,
    });
    expect(() => store.report(sessionId, work.id, report)).toThrow("stale-goal-report");
    store.complete(sessionId, work.requestId, {
      success: true,
      usage: { input_tokens: 2, output_tokens: 3 },
    });
    expect(store.read(sessionId).goal?.tokensUsed).toBe(5);
  });

  it("pauses a result without a report and rejects reports from an obsolete goal generation", async () => {
    const { store, sessionId } = await fixture();
    store.update(sessionId, (state) => {
      state.goal = goal();
    });
    const work = dispatch(store, sessionId);
    store.update(sessionId, (state) => {
      state.goal!.generation = randomUUID();
    });
    expect(() => store.report(sessionId, work.id, pendingReport(work.id))).toThrow(
      "stale-goal-report",
    );
    store.update(sessionId, (state) => {
      state.goal!.generation = work.goalGeneration!;
    });
    store.complete(sessionId, work.requestId, { success: true, usage: null });
    expect(store.read(sessionId).goal).toMatchObject({
      status: "paused",
      reason: "report-required",
    });
    expect(store.next(sessionId)).toBeNull();
  });

  it("does not resume a user-paused goal when its already-reported native turn finishes", async () => {
    const { store, sessionId } = await fixture();
    store.update(sessionId, (state) => {
      state.goal = goal();
    });
    const work = dispatch(store, sessionId);
    store.report(sessionId, work.id, pendingReport(work.id, "continue"));
    store.update(sessionId, (state) => {
      state.goal!.status = "paused";
      state.goal!.reason = "user-paused";
    });
    store.complete(sessionId, work.requestId, {
      success: true,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    expect(store.read(sessionId).goal).toMatchObject({ status: "paused", reason: "user-paused" });
    expect(store.next(sessionId)).toBeNull();
  });

  it("accounts aggregate native usage once and stops at the token budget", async () => {
    const { store, sessionId } = await fixture();
    store.update(sessionId, (state) => {
      state.goal = goal({ tokenBudget: 20 });
    });
    const work = dispatch(store, sessionId);
    store.report(sessionId, work.id, pendingReport(work.id, "continue"));
    const result = {
      success: true,
      usage: {
        input_tokens: 5,
        output_tokens: 4,
        cache_creation_input_tokens: 6,
        cache_read_input_tokens: 7,
      },
    };
    store.complete(sessionId, work.requestId, result);
    store.complete(sessionId, work.requestId, result);
    expect(store.read(sessionId).goal).toMatchObject({
      tokensUsed: 22,
      status: "budget-exhausted",
    });
    expect(store.next(sessionId)).toBeNull();
  });

  it("does not consume unknown outcome usage or settle the originating request until resolved", async () => {
    const { store, sessionId } = await fixture();
    const originRequestId = randomUUID();
    store.update(sessionId, (state) => {
      state.goal = goal({ tokenBudget: 20 });
    });
    const work = dispatch(store, sessionId);
    store.update(sessionId, (state) => {
      state.work[0]!.originRequestId = originRequestId;
    });
    const usage = { input_tokens: 3, output_tokens: 4 };
    store.complete(sessionId, work.requestId, { success: false, unknown: true, usage });
    store.complete(sessionId, work.requestId, { success: false, unknown: true, usage });
    expect(store.read(sessionId).goal).toMatchObject({ tokensUsed: 0, status: "paused" });
    expect(store.read(sessionId).settledRequests).toEqual([]);
    expect(store.read(sessionId).work[0]?.status).toBe("unknown");
    store.complete(sessionId, work.requestId, { success: false, cancelled: true, usage });
    store.complete(sessionId, work.requestId, { success: false, cancelled: true, usage });
    expect(store.read(sessionId).goal?.tokensUsed).toBe(7);
    expect(store.read(sessionId).settledRequests).toEqual([originRequestId]);
  });

  it("continues after a failed queued input without sending the failed input again", async () => {
    const { store, sessionId } = await fixture();
    const item = queued({ input: "Failed input" });
    const later = queued({ input: "Next user input" });
    store.update(sessionId, (state) => state.work.push(item, later));
    expect(dispatch(store, sessionId)).toEqual(item);
    store.complete(sessionId, item.requestId, { success: false, usage: null });
    expect(store.read(sessionId)).toMatchObject({
      paused: false,
      reason: null,
      work: [{ requestId: item.requestId, status: "failed" }, later],
    });
    expect(dispatch(store, sessionId)).toEqual(later);
    store.complete(sessionId, later.requestId, { success: true, usage: null });
    expect(store.next(sessionId)).toBeNull();
  });

  it("pauses goals with missing bounded usage", async () => {
    const { store, sessionId } = await fixture();
    store.update(sessionId, (state) => (state.goal = goal({ tokenBudget: 20 })));
    const work = dispatch(store, sessionId);
    store.report(sessionId, work.id, pendingReport(work.id));
    store.complete(sessionId, work.requestId, { success: true, usage: null });
    expect(store.read(sessionId).goal).toMatchObject({
      status: "paused",
      reason: "usage-unavailable",
      tokensUsed: 0,
    });
    expect(store.next(sessionId)).toBeNull();
  });

  it("backs off automatic work for five and ten seconds, then waits for explicit resume", async () => {
    const { directory, store, sessionId } = await fixture();
    const first = queued({ kind: "report", input: "First report" });
    const second = queued({ kind: "report", input: "Second report" });
    const third = queued({ kind: "report", input: "Third report" });
    const fourth = queued({ kind: "continue", input: "Continue later" });
    store.update(sessionId, (state) => state.work.push(first, second, third, fourth));

    const start = Date.parse("2026-11-30T00:00:00Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(start);
      const fail = (current: ClaudeHostStateStore, item: ClaudeHostWork) => {
        expect(dispatch(current, sessionId)).toEqual(item);
        const failure = { success: false, usage: null };
        current.complete(sessionId, item.requestId, failure);
        current.complete(sessionId, item.requestId, failure);
        expect(current.read(sessionId).work.find(({ id }) => id === item.id)?.status).toBe(
          "failed",
        );
      };
      fail(store, first);
      const reopened = new ClaudeHostStateStore(directory, store.bootId);
      vi.setSystemTime(start + 4_999);
      expect(reopened.next(sessionId)).toBeNull();
      expect(claudeScheduleNeedsUser(reopened.read(sessionId))).toBe(false);
      vi.setSystemTime(start + 5_000);
      fail(reopened, second);
      vi.setSystemTime(start + 14_999);
      expect(reopened.next(sessionId)).toBeNull();
      vi.setSystemTime(start + 15_000);
      fail(reopened, third);
      vi.setSystemTime(start + 3_600_000);
      expect(reopened.next(sessionId)).toBeNull();
      expect(claudeScheduleNeedsUser(reopened.read(sessionId))).toBe(true);
      const paused = reopened.read(sessionId);
      expect(claudeScheduleView(paused)).toMatchObject({ paused: false });
      expect(projectClaudeQueue(paused)).toMatchObject({
        paused: false,
        requiresResume: true,
        reason: "turn-failed",
      });

      const manual = queued({ input: "A new user input while automation waits" });
      reopened.update(sessionId, (state) => state.work.push(manual));
      expect(dispatch(reopened, sessionId)).toEqual(manual);
      reopened.complete(sessionId, manual.requestId, { success: true, usage: null });
      expect(reopened.next(sessionId)).toBeNull();
      reopened.update(sessionId, (state) => resumeClaudeScheduleQueue(state));
      expect(claudeScheduleNeedsUser(reopened.read(sessionId))).toBe(false);
      expect(dispatch(reopened, sessionId)).toEqual(fourth);
      reopened.complete(sessionId, fourth.requestId, { success: false, usage: null });
      expect(claudeScheduleNeedsUser(reopened.read(sessionId))).toBe(false);
      expect(reopened.read(sessionId).work.map(({ status }) => status)).toEqual([
        "failed",
        "failed",
        "failed",
        "failed",
        "succeeded",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops the user's queue and goal while continuing to deliver Worker reports", async () => {
    const { directory, store, sessionId } = await fixture();
    const own = queued({ input: "Queued text to keep", originRequestId: randomUUID() });
    const report = queued({ kind: "report", input: "A Worker finished" });
    store.update(sessionId, (state) => {
      state.goal = goal();
      state.work.push(own, report);
    });

    store.stopUserSchedule(sessionId);
    const reopened = new ClaudeHostStateStore(directory, randomUUID());
    expect(reopened.read(sessionId)).toMatchObject({
      goal: { status: "paused", reason: "cancelled" },
      work: [own, report],
      settledRequests: [],
    });
    expect(dispatch(reopened, sessionId)).toEqual(report);
    reopened.complete(sessionId, report.requestId, { success: true, usage: null });
    expect(reopened.next(sessionId)).toBeNull();
    expect(() => reopened.claim(sessionId, own.id, own.deviceId)).toThrow("schedule-paused");
    reopened.update(sessionId, (state) => resumeClaudeScheduleQueue(state));
    expect(dispatch(reopened, sessionId)).toEqual(own);
    reopened.complete(sessionId, own.requestId, { success: true, usage: null });
    expect(reopened.read(sessionId).goal?.status).toBe("paused");
    expect(reopened.next(sessionId)).toBeNull();
  });

  it("preserves an explicit queue pause when stopping its user's automation", async () => {
    const { directory, store, sessionId } = await fixture();
    const user = queued();
    const report = queued({ kind: "report" });
    store.update(sessionId, (state) => state.work.push(user, report));
    store.pause(sessionId, "user-paused");
    store.stopUserSchedule(sessionId);

    const reopened = new ClaudeHostStateStore(directory, randomUUID());
    expect(reopened.read(sessionId)).toMatchObject({
      paused: true,
      reason: "user-paused",
      work: [user, report],
    });
    expect(reopened.next(sessionId)).toBeNull();
  });

  it("blocks repeated reports that offer no new evidence after three steps", async () => {
    const { store, sessionId } = await fixture();
    store.update(sessionId, (state) => {
      state.goal = goal();
    });
    for (let count = 0; count < 4; count++) {
      const work = dispatch(store, sessionId);
      store.report(sessionId, work.id, pendingReport(work.id, "continue"));
      store.complete(sessionId, work.requestId, {
        success: true,
        usage: { input_tokens: 0, output_tokens: 1 },
      });
    }
    expect(store.read(sessionId).goal).toMatchObject({
      status: "blocked",
      reason: "no-progress",
      noProgressCount: 3,
      tokensUsed: 4,
    });
    expect(store.next(sessionId)).toBeNull();
  });

  it("keeps a verified completed goal complete even when its final turn reaches the budget", async () => {
    const { store, sessionId } = await fixture();
    store.update(sessionId, (state) => {
      state.goal = goal({ tokenBudget: 10 });
    });
    const work = dispatch(store, sessionId);
    store.report(sessionId, work.id, pendingReport(work.id, "complete"));
    store.complete(sessionId, work.requestId, {
      success: true,
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    expect(store.read(sessionId).goal).toMatchObject({ status: "completed", tokensUsed: 15 });
    expect(store.next(sessionId)).toBeNull();
  });

  it("rejects invalid native token accounting instead of manufacturing a zero budget charge", () => {
    expect(claudeTurnTokens({ input_tokens: 0, output_tokens: 0 })).toBe(0);
    expect(claudeTurnTokens(null)).toBeNull();
    expect(claudeTurnTokens({ input_tokens: 1 })).toBeNull();
    expect(claudeTurnTokens({ input_tokens: -1, output_tokens: 1 })).toBeNull();
    expect(
      claudeTurnTokens({ input_tokens: 1, output_tokens: 1, cache_read_input_tokens: "2" }),
    ).toBeNull();
    expect(
      claudeTurnTokens({ input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 1 }),
    ).toBeNull();
  });

  it.each(["succeeded", "cancelled"] as const)(
    "recovers a legacy %s usage gap and blocks bounded scheduling",
    async (status) => {
      const { store, sessionId } = await fixture();
      const legacyGoal = goal({ tokenBudget: 100, tokensUsed: 9 });
      const missing = queued({
        kind: "goal",
        status,
        goalGeneration: legacyGoal.generation,
        usage: null,
      });
      const pending = queued({ kind: "goal", goalGeneration: legacyGoal.generation });
      store.update(sessionId, (state) => {
        state.goal = legacyGoal;
        state.work.push(missing, pending);
      });
      expect(store.read(sessionId).goal).toMatchObject({
        usageIncomplete: true,
        missingUsageStepIds: [missing.id],
        tokensUsed: 9,
      });
      expect(() => store.claim(sessionId, pending.id, pending.deviceId)).toThrow(
        "usage-unavailable",
      );
      expect(store.next(sessionId)).toBeNull();
      expect(store.read(sessionId).goal).toMatchObject({
        status: "paused",
        reason: "usage-unavailable",
        tokensUsed: 9,
      });
      store.update(sessionId, (state) => {
        state.goal!.generation = randomUUID();
        state.goal!.status = "active";
      });
      expect(store.next(sessionId)).toBeNull();
      expect(store.read(sessionId).goal).toMatchObject({ usageIncomplete: true, tokensUsed: 9 });
    },
  );

  it("repairs a missing native usage record exactly once across a goal update without resuming or losing elapsed evidence", async () => {
    const { store, sessionId } = await fixture();
    store.update(sessionId, (state) => {
      state.goal = goal({ tokenBudget: 100 });
    });
    const work = dispatch(store, sessionId);
    store.report(sessionId, work.id, pendingReport(work.id, "continue"));
    store.complete(sessionId, work.requestId, { success: true, usage: null });
    const missing = store.read(sessionId).goal!;
    store.update(sessionId, (state) => {
      state.goal!.generation = randomUUID();
      state.goal!.objective = "Updated objective";
    });
    store.complete(sessionId, work.requestId, {
      success: true,
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    expect(store.read(sessionId).goal).toMatchObject({
      tokensUsed: 15,
      usageIncomplete: false,
      missingUsageStepIds: [],
      elapsedMs: missing.elapsedMs,
      status: "paused",
      reason: "usage-reconciled-requires-resume",
    });
    store.complete(sessionId, work.requestId, {
      success: true,
      usage: { input_tokens: 1000, output_tokens: 500 },
    });
    expect(store.read(sessionId).goal?.tokensUsed).toBe(15);
    expect(store.next(sessionId)).toBeNull();
  });

  it("keeps cancelled turn consumption unknown until its actual native usage is available", async () => {
    const { store, sessionId } = await fixture();
    store.update(sessionId, (state) => {
      state.goal = goal({ tokenBudget: 100 });
    });
    const work = dispatch(store, sessionId);
    store.complete(sessionId, work.requestId, { success: false, usage: null, cancelled: true });
    expect(store.read(sessionId).goal).toMatchObject({
      tokensUsed: 0,
      usageIncomplete: true,
      missingUsageStepIds: [work.id],
    });
    store.complete(sessionId, work.requestId, {
      success: false,
      usage: { input_tokens: 7, output_tokens: 3 },
      cancelled: true,
    });
    expect(store.read(sessionId).goal).toMatchObject({
      tokensUsed: 10,
      usageIncomplete: false,
      status: "paused",
    });
    expect(store.read(sessionId).work.find((item) => item.id === work.id)?.status).toBe(
      "cancelled",
    );
  });
});

describe("Claude scheduler pause recovery", () => {
  const automaticReasons = [
    "scheduled-outcome-unknown",
    "scheduled-dispatch-unconfirmed",
    "authorization-or-prepare-failed",
  ];
  function originalReceipt(
    directory: string,
    sessionId: string,
    { requestId, deviceId }: ClaudeHostWork,
  ) {
    return claimManagedCommand(directory, requestId, sessionId, requestId, deviceId, {
      operation: "send",
      executionMode: "claude-managed",
    });
  }
  const identity = ({ id, requestId, deviceId }: ClaudeHostWork) => ({
    itemId: id,
    requestId,
    deviceId,
  });

  it.each(automaticReasons)("lifts the stale %s pause on startup", async (reason) => {
    const { directory, sessionId, store } = await fixture();
    const report = queued({ kind: "report" });
    store.update(sessionId, (state) => state.work.push(report));
    store.pause(sessionId, reason);

    const restarted = new ClaudeHostStateStore(directory, randomUUID());
    expect(restarted.next(sessionId)).toEqual(report);
    const recovered = restarted.read(sessionId);
    expect(recovered).toMatchObject({ paused: false, reason: null, work: [report] });
    expect(restarted.read(sessionId).revision).toBe(recovered.revision);
  });

  it.each([
    ["user-paused", "user-paused"],
    ["authorization-revoked", "authorization-revoked"],
    ["resume-confirmation-required", "user-paused"],
  ])("retains the pause from %s across startup", async (original, reason) => {
    const { directory, sessionId, store } = await fixture();
    store.update(sessionId, (state) => state.work.push(queued()));
    store.pause(sessionId, original);
    const restarted = new ClaudeHostStateStore(directory, randomUUID());
    expect(restarted.next(sessionId)).toBeNull();
    expect(restarted.read(sessionId)).toMatchObject({ paused: true, reason });
  });

  it("holds a stale scheduler pause until the backend finishes every unsettled receipt", async () => {
    const { directory, sessionId, store } = await fixture();
    const report = queued({ kind: "report" });
    const other = queued();
    store.update(sessionId, (state) => state.work.push(report));
    originalReceipt(directory, sessionId, other);
    dispatchManagedCommand(directory, other.requestId);
    store.pause(sessionId, "scheduled-outcome-unknown");
    expect(store.next(sessionId)).toBeNull();
    finishManagedCommand(directory, other.requestId, {
      accepted: true,
      controlOutcome: "accepted",
    });
    expect(store.next(sessionId)).toEqual(report);
  });

  it.each([
    "owner-opened-elsewhere",
    "released",
    "goal-report-close-failed",
    "control-outcome-unconfirmed",
    "turn-failed",
  ])(
    "recovers %s only after outstanding receipts settle and the owner is verified",
    async (reason) => {
      const { directory, sessionId, store } = await fixture();
      const report = queued({ kind: "report" });
      const pendingReceipt = queued();
      store.update(sessionId, (state) => state.work.push(report));
      store.pause(sessionId, reason);
      originalReceipt(directory, sessionId, pendingReceipt);
      dispatchManagedCommand(directory, pendingReceipt.requestId);
      expect(store.recoverObservedPause(sessionId)).toBe(false);
      expect(store.next(sessionId)).toBeNull();
      finishManagedCommand(directory, pendingReceipt.requestId, {
        accepted: false,
        controlOutcome: "not-dispatched",
      });

      // The caller has now verified that the session is still owned on this host.
      expect(store.recoverObservedPause(sessionId)).toBe(true);
      expect(store.next(sessionId)).toEqual(report);
      const recovered = store.read(sessionId);
      expect(recovered).toMatchObject({ paused: false, reason: null, work: [report] });
      expect(store.recoverObservedPause(sessionId)).toBe(false);
      expect(store.read(sessionId).revision).toBe(recovered.revision);
    },
  );

  it.each(["user-paused", "authorization-revoked"])(
    "does not clear %s after the owner is verified",
    async (reason) => {
      const { sessionId, store } = await fixture();
      const report = queued({ kind: "report" });
      store.update(sessionId, (state) => state.work.push(report));
      store.pause(sessionId, reason);
      expect(store.recoverObservedPause(sessionId)).toBe(false);
      expect(store.next(sessionId)).toBeNull();
      expect(store.read(sessionId)).toMatchObject({ paused: true, reason, work: [report] });
    },
  );

  it("keeps the retired unknown dispatch guard after clearing a stale ownership pause", async () => {
    const { directory, sessionId, store } = await fixture();
    const uncertain = queued();
    const report = queued({ kind: "report" });
    store.update(sessionId, (state) => state.work.push(uncertain, report));
    originalReceipt(directory, sessionId, uncertain);
    dispatch(store, sessionId);
    dispatchManagedCommand(directory, uncertain.requestId);
    expect(store.recoverScheduleDispatch(sessionId, identity(uncertain))).toBe("unknown");
    finishManagedCommand(directory, uncertain.requestId, {
      accepted: true,
      controlOutcome: "accepted",
    });
    store.pause(sessionId, "owner-opened-elsewhere");
    store.retireScheduleDispatchAfterReconcile(sessionId);
    expect(store.read(sessionId)).toMatchObject({
      paused: true,
      reason: "owner-opened-elsewhere",
      queueResumeRequired: true,
    });

    expect(store.recoverObservedPause(sessionId)).toBe(true);
    expect(store.next(sessionId)).toBeNull();
    expect(store.read(sessionId)).toMatchObject({
      paused: true,
      reason: "scheduled-input-unconfirmed",
      queueResumeRequired: true,
      work: [
        { requestId: uncertain.requestId, status: "cancelled", outcomeUnconfirmed: true },
        report,
      ],
    });
    store.update(sessionId, (state) => resumeClaudeScheduleQueue(state));
    expect(store.next(sessionId)).toEqual(report);
  });

  it("continues after a previously unknown report is proved delivered without sending it again", async () => {
    const { directory, sessionId, store } = await fixture();
    const first = queued({ kind: "report" });
    const later = queued({ kind: "report" });
    store.update(sessionId, (state) => state.work.push(first, later));
    originalReceipt(directory, sessionId, first);
    expect(dispatch(store, sessionId)).toEqual(first);
    dispatchManagedCommand(directory, first.requestId);
    store.complete(sessionId, first.requestId, { success: false, usage: null, unknown: true });
    store.pause(sessionId, "control-outcome-unconfirmed");
    expect(store.next(sessionId)).toBeNull();
    expect(store.recoverObservedPause(sessionId)).toBe(false);

    finishManagedCommand(directory, first.requestId, {
      accepted: true,
      completed: true,
      controlOutcome: "accepted",
    });
    // Re-reading the resolved receipt can settle the report without restarting the writer.
    expect(store.read(sessionId).work[0]).toMatchObject({
      requestId: first.requestId,
      status: "succeeded",
    });
    store.recoverObservedPause(sessionId);
    expect(store.next(sessionId)).toEqual(later);
    expect(store.read(sessionId)).toMatchObject({ paused: false, reason: null });
  });

  it("releases only the matching claim when there is no receipt", async () => {
    const { sessionId, store } = await fixture();
    const report = queued({ kind: "report" });
    store.update(sessionId, (state) => state.work.push(report));
    store.claim(sessionId, report.id, report.deviceId);
    expect(
      store.recoverScheduleDispatch(sessionId, { ...identity(report), deviceId: "other" }),
    ).toBe("unknown");
    expect(store.next(sessionId)).toBeNull();

    expect(store.recoverScheduleDispatch(sessionId, identity(report))).toBe("not-dispatched");
    expect(store.next(sessionId)).toEqual(report);
  });

  it.each(["prepared", "resolved"])(
    "retains a %s undispatched receipt and retries the same item with a new attempt",
    async (phase) => {
      const { directory, sessionId, store } = await fixture();
      const reportId = randomUUID();
      const text = "Synthetic report";
      const part = {
        kind: "turn-ended" as const,
        agent: "codex" as const,
        workerSessionId: "worker-id",
        workerName: "Worker",
        occurredAt: "2026-11-28T12:00:00.000Z",
        requiresUser: false,
      };
      rememberWorkerReport(directory, sessionId, { reportId, text, parts: [{ text, meta: part }] });
      store.addReport(sessionId, "device-a", text, reportId);
      const report = store.next(sessionId)!;
      store.claim(sessionId, report.id, report.deviceId);
      originalReceipt(directory, sessionId, report);
      if (phase === "resolved")
        finishManagedCommand(directory, report.requestId, {
          accepted: false,
          controlOutcome: "not-dispatched",
        });

      expect(store.recoverScheduleDispatch(sessionId, identity(report))).toBe("not-dispatched");
      const next = store.next(sessionId)!;
      expect(next).toMatchObject({ id: report.id, input: text, status: "pending" });
      expect(next.requestId).not.toBe(report.requestId);
      expect(replayManagedCommand(directory, report.requestId, report.requestId)).toMatchObject({
        controlOutcome: "not-dispatched",
      });
      expect(
        projectWorkerReports(directory, sessionId, {
          kind: "user-message",
          id: next.requestId,
          content: text,
        }),
      ).toMatchObject({ worker_reports: { reportId, parts: [part] } });
    },
  );

  it("keeps a genuinely unknown dispatch paused and never retries it after no-owner reconciliation", async () => {
    const { directory, sessionId, store } = await fixture();
    const work = queued({ originRequestId: randomUUID() });
    const later = queued();
    store.update(sessionId, (state) => state.work.push(work, later));
    // A crash can occur after the queue marks the write but before the command receipt is written.
    dispatch(store, sessionId);
    expect(store.recoverScheduleDispatch(sessionId, identity(work))).toBe("unknown");
    const restarted = new ClaudeHostStateStore(directory, randomUUID());
    const paused = restarted.read(sessionId);
    expect(paused).toMatchObject({ paused: false });
    expect(scheduleRequiresReconcile(paused)).toBe(true);
    expect(restarted.next(sessionId)).toBeNull();

    restarted.retireScheduleDispatchAfterReconcile(sessionId);
    expect(restarted.next(sessionId)).toBeNull();
    expect(restarted.read(sessionId)).toMatchObject({
      paused: true,
      reason: "scheduled-input-unconfirmed",
      settledRequests: [work.originRequestId],
      work: [{ id: work.id, status: "cancelled", input: "", outcomeUnconfirmed: true }, later],
    });
    restarted.update(sessionId, (state) => resumeClaudeScheduleQueue(state));
    expect(restarted.next(sessionId)).toEqual(later);
  });

  it("requeues a proved undispatched attempt after explicit reconciliation", async () => {
    const { directory, sessionId, store } = await fixture();
    const work = queued({ originRequestId: randomUUID() });
    store.update(sessionId, (state) => state.work.push(work));
    originalReceipt(directory, sessionId, work);
    dispatch(store, sessionId);
    store.pause(sessionId, "user-paused");

    // The previous runtime persisted the work's dispatch mark, then stopped before
    // changing the receipt from prepared. Only a confirmed dead writer may retire it.
    const restarted = new ClaudeHostStateStore(directory, randomUUID());
    expect(restarted.read(sessionId).work[0]!.status).toBe("unknown");
    expect(restarted.unknownScheduleRequestIds(sessionId)).toEqual(new Set([work.requestId]));
    restarted.retireScheduleDispatchAfterReconcile(sessionId);
    expect(restarted.read(sessionId).work[0]!.status).toBe("unknown");

    finishManagedCommand(directory, work.requestId, {
      accepted: false,
      controlOutcome: "not-dispatched",
    });
    restarted.retireScheduleDispatchAfterReconcile(sessionId);
    const recovered = restarted.read(sessionId);
    expect(recovered.paused).toBe(true);
    expect(recovered.reason).toBe("user-paused");
    expect(recovered.settledRequests).toEqual([]);
    expect(recovered.work[0]).toMatchObject({
      id: work.id,
      originRequestId: work.originRequestId,
      input: work.input,
      status: "pending",
    });
    expect(recovered.work[0]!.requestId).not.toBe(work.requestId);
  });

  it.each([
    "bare",
    "delivered",
    "completed",
    "completed-receipt",
    "observed-receipt",
    "reconciled-receipt",
  ])("distinguishes acceptance from actual delivery after the writer exits (%s)", async (proof) => {
    const { directory, sessionId, store } = await fixture();
    const work = queued();
    const later = queued();
    store.update(sessionId, (state) => state.work.push(work, later));
    originalReceipt(directory, sessionId, work);
    dispatch(store, sessionId);
    dispatchManagedCommand(directory, work.requestId);
    const receipt = {
      accepted: true,
      controlOutcome: "accepted",
      completed: proof === "completed-receipt",
      ...(proof === "observed-receipt" && { completionObserved: true }),
      ...(proof === "reconciled-receipt" && { reconciled: true }),
    };
    finishManagedCommand(directory, work.requestId, receipt);

    const restarted = new ClaudeHostStateStore(directory, randomUUID());
    if (proof === "bare") {
      expect(store.unknownScheduleRequestIds(sessionId)).toEqual(new Set());
      expect(restarted.unknownScheduleRequestIds(sessionId)).toEqual(new Set([work.requestId]));
      expect(restarted.peek(sessionId)).toMatchObject({
        bootId: store.bootId,
        work: [{ requestId: work.requestId, status: "dispatched" }, later],
      });
      restarted.retireScheduleDispatchAfterReconcile(
        sessionId,
        [],
        new Set([later.requestId]),
        true,
      );
      expect(restarted.read(sessionId)).toMatchObject({
        paused: false,
        work: [
          { id: work.id, requestId: work.requestId, status: "unknown", input: work.input },
          later,
        ],
      });
      expect(restarted.next(sessionId)).toBeNull();
    }
    restarted.retireScheduleDispatchAfterReconcile(
      sessionId,
      proof === "completed" ? [work.requestId] : [],
      new Set([proof === "delivered" ? work.requestId : later.requestId]),
      proof !== "bare",
    );
    if (proof === "bare") {
      expect(restarted.next(sessionId)).toBeNull();
      expect(restarted.read(sessionId)).toMatchObject({
        paused: true,
        reason: "scheduled-input-unconfirmed",
        work: [
          {
            id: work.id,
            requestId: work.requestId,
            status: "cancelled",
            input: "",
            outcomeUnconfirmed: true,
          },
          later,
        ],
      });
      restarted.update(sessionId, (state) => resumeClaudeScheduleQueue(state));
    } else {
      expect(restarted.read(sessionId)).toMatchObject({
        paused: false,
        work: [{ id: work.id, requestId: work.requestId, status: "succeeded", input: "" }, later],
      });
    }
    expect(restarted.next(sessionId)).toEqual(later);
    expect(replayManagedCommand(directory, work.requestId, work.requestId)).toEqual(receipt);
  });

  it.each([
    ["retirement first", false, false],
    ["quota first", true, false],
    ["explicit recovery before quota reset", true, true],
  ])(
    "releases an inconclusive queue item and quota independently (%s)",
    async (_, quotaFirst, userFirst) => {
      const { directory, sessionId, store } = await fixture();
      const work = queued();
      const later = queued();
      store.update(sessionId, (state) => state.work.push(work, later));
      originalReceipt(directory, sessionId, work);
      dispatch(store, sessionId);
      dispatchManagedCommand(directory, work.requestId);
      expect(store.recoverScheduleDispatch(sessionId, identity(work))).toBe("unknown");
      const receipt = { accepted: true, controlOutcome: "accepted" };
      finishManagedCommand(directory, work.requestId, receipt);

      const applyQuota = () =>
        store.complete(sessionId, randomUUID(), {
          success: false,
          usage: null,
          deviceId: work.deviceId,
          usageLimit: {
            kind: "five-hour",
            scope: null,
            message: "Synthetic rate limit",
            resetsAt: Date.now() + 60_000,
          },
        });
      if (quotaFirst) applyQuota();
      store.retireScheduleDispatchAfterReconcile(sessionId);
      if (!quotaFirst) applyQuota();

      // Reopen the persisted ledger while retaining the boot that armed automatic quota recovery.
      const reopened = new ClaudeHostStateStore(directory, store.bootId);
      expect(reopened.read(sessionId)).toMatchObject({
        paused: true,
        reason: "usage-limit",
        queueResumeRequired: true,
        work: [{ id: work.id, status: "cancelled", outcomeUnconfirmed: true, input: "" }, later],
      });
      expect(reopened.scheduleCandidateIds()).toContain(sessionId);
      const due = reopened.read(sessionId).usageLimit!.continueAt!;
      expect(reopened.next(sessionId)).toBeNull();
      const resume = () => reopened.update(sessionId, (state) => resumeClaudeScheduleQueue(state));
      if (userFirst) {
        resume();
        resume();
        expect(reopened.read(sessionId)).toMatchObject({ paused: true, reason: "usage-limit" });
        expect(reopened.next(sessionId)).toBeNull();
      }

      expect(reopened.continueAfterLimit(sessionId, "Synthetic continue", due)).toBe("continued");
      if (!userFirst) {
        expect(reopened.read(sessionId)).toMatchObject({
          paused: true,
          reason: "scheduled-input-unconfirmed",
          usageLimit: { continueAt: null, autoContinues: 0 },
        });
        expect(reopened.next(sessionId)).toBeNull();
        resume();
      }
      expect(reopened.read(sessionId).queueResumeRequired).toBeUndefined();
      expect(dispatch(reopened, sessionId)).toEqual(later);
      reopened.complete(sessionId, later.requestId, { success: true, usage: null });
      expect(reopened.next(sessionId)).toBeNull();
      expect(replayManagedCommand(directory, work.requestId, work.requestId)).toEqual(receipt);
    },
  );

  it("reconciles an unknown item without lifting a deliberate user pause", async () => {
    const { sessionId, store } = await fixture();
    const work = queued();
    store.update(sessionId, (state) => state.work.push(work));
    dispatch(store, sessionId);
    store.pause(sessionId, "user-paused");
    expect(store.recoverScheduleDispatch(sessionId, identity(work))).toBe("unknown");
    expect(scheduleRequiresReconcile(store.read(sessionId))).toBe(true);

    store.retireScheduleDispatchAfterReconcile(sessionId);
    const reconciled = store.read(sessionId);
    expect(reconciled).toMatchObject({
      paused: true,
      reason: "user-paused",
      work: [{ id: work.id, status: "cancelled" }],
    });
    expect(scheduleRequiresReconcile(reconciled)).toBe(false);
  });

  it("automatically retires a scheduler item after the original receipt is resolved as orphaned", async () => {
    const { directory, sessionId, store } = await fixture();
    const work = queued();
    const later = queued();
    store.update(sessionId, (state) => state.work.push(work, later));
    originalReceipt(directory, sessionId, work);
    dispatch(store, sessionId);
    dispatchManagedCommand(directory, work.requestId);
    expect(store.recoverScheduleDispatch(sessionId, identity(work))).toBe("unknown");
    finishManagedCommand(directory, work.requestId, {
      accepted: false,
      controlOutcome: "unknown",
      recovery: "orphaned-claude-command",
    });

    expect(store.next(sessionId)).toBeNull();
    expect(store.read(sessionId)).toMatchObject({
      paused: true,
      reason: "scheduled-input-unconfirmed",
      work: [{ id: work.id, status: "cancelled", outcomeUnconfirmed: true }, later],
    });
    expect(replayManagedCommand(directory, work.requestId, work.requestId)).toMatchObject({
      controlOutcome: "unknown",
    });
  });

  it("recognizes an accepted dispatch without pausing its running turn", async () => {
    const { directory, sessionId, store } = await fixture();
    const work = queued();
    const later = queued();
    store.update(sessionId, (state) => state.work.push(work, later));
    originalReceipt(directory, sessionId, work);
    dispatch(store, sessionId);
    dispatchManagedCommand(directory, work.requestId);
    finishManagedCommand(directory, work.requestId, { accepted: true, controlOutcome: "accepted" });

    expect(store.recoverScheduleDispatch(sessionId, identity(work))).toBe("dispatched");
    expect(store.read(sessionId)).toMatchObject({
      paused: false,
      work: [{ id: work.id, status: "dispatched" }, later],
    });
    expect(store.next(sessionId)).toBeNull();
    store.complete(sessionId, work.requestId, { success: true, usage: null });
    expect(store.next(sessionId)).toEqual(later);
  });
});

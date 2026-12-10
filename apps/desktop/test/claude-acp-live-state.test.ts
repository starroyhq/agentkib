import { ClaudeManagedContextUsage } from "../../../packages/backend/src/agents/claude/claude-managed-context-usage";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ClaudeManagedRunnerProcess,
  ClaudeRunnerState,
} from "../../../packages/backend/src/agents/claude/claude-managed-runner";
import {
  ClaudeManagedReadOwner,
  supportsClaudeVersion,
} from "../../../packages/backend/src/agents/claude/claude-managed-read";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  readPendingManagedCommands,
} from "../../../packages/backend/src/managed-ledger";
import { claudeNativeControlFingerprint } from "../../../packages/backend/src/agents/claude/claude-send-admission";
import { controlReceiptFingerprint } from "../../../packages/backend/src/sessions/control-receipts";
import type { Commands } from "../../../packages/backend/src/commands";
import type { SessionReaders } from "../../../packages/backend/src/session-readers";
import type { BackendStore } from "../../../packages/backend/src/store";
import {
  AcpCompactionState,
  AntigravityAcp,
  acpCompatibility,
  verifyAcpControlIdentity,
} from "../../../packages/backend/src/agents/antigravity/antigravity-acp";
import { AntigravityManagedRunner } from "../../../packages/backend/src/agents/antigravity/antigravity-managed-runner";
import { parseAntigravityReplay } from "../../../packages/backend/src/agents/antigravity/antigravity-replay";
import { parseAcpJson, stringifyAcpJson } from "../../../packages/backend/src/acp-json";

const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  vi.restoreAllMocks();
});

function claude() {
  const state = new ClaudeRunnerState("session");
  state.initialized = true;
  state.begin("hello", randomUUID());
  return state;
}
function assistant(
  state: ClaudeRunnerState,
  usage: Record<string, unknown>,
  model = "native-model",
  parent: string | null = null,
) {
  state.frame({
    type: "assistant",
    parent_tool_use_id: parent,
    message: { model, usage, content: [] },
  });
}
function result(
  state: ClaudeRunnerState,
  modelUsage: Record<string, unknown> = { "native-model": { contextWindow: 1000 } },
) {
  state.frame({
    type: "result",
    subtype: "success",
    usage: { input_tokens: 9000000, output_tokens: 8000000 },
    modelUsage,
  });
}
const compact = (id: string, status: string, patch: Record<string, unknown> = {}) => ({
  sessionUpdate: "compaction_update",
  compactionId: id,
  status,
  ...patch,
});
const chunk = (id: string, text: string) => ({
  sessionUpdate: "compaction_summary_chunk",
  compactionId: id,
  content: { type: "text", text },
});

describe("Claude native context and lifecycle", () => {
  it("U307 keeps the whole last complete sample through an incomplete same-runner sample", () => {
    const state = claude();
    state.contextReading = new ClaudeManagedContextUsage();
    assistant(state, { input_tokens: 400 });
    result(state);
    const last = state.snapshot().usage;
    state.begin("next", randomUUID());
    assistant(state, { input_tokens: 120 });
    result(state, {});
    expect(state.snapshot().usage).toMatchObject({
      state: "stale",
      usedTokens: 400,
      contextWindow: 1000,
      updatedAt: last.updatedAt,
    });
    expect(state.snapshot().usage).not.toHaveProperty("percent");
  });

  it("U307 does not borrow a window across a compaction boundary", () => {
    const state = claude();
    state.contextReading = new ClaudeManagedContextUsage();
    assistant(state, { input_tokens: 400 });
    result(state);
    const last = state.snapshot().usage;
    expect(last).toMatchObject({ state: "ready", usedTokens: 400, contextWindow: 1000 });
    state.begin("next", randomUUID());
    state.frame({ type: "system", subtype: "status", status: "compacting" });
    state.frame({
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { pre_tokens: 400 },
    });
    assistant(state, { input_tokens: 120 });
    result(state, {});
    expect(state.snapshot().usage).toMatchObject({
      state: "stale",
      usedTokens: 400,
      contextWindow: 1000,
      updatedAt: last.updatedAt,
    });
    expect(state.snapshot().usage).not.toHaveProperty("percent");
  });

  it("U307 retains the last ordinary report during an advisor-only report", () => {
    const state = claude();
    state.contextReading = new ClaudeManagedContextUsage();
    assistant(state, { input_tokens: 400 });
    result(state);
    const last = state.snapshot().usage;
    state.begin("next", randomUUID());
    assistant(
      state,
      { iterations: [{ type: "advisor_message", input_tokens: 5 }] },
      "advisor-model",
    );
    result(state, {});
    expect(state.snapshot().usage).toMatchObject({
      state: "stale",
      usedTokens: 400,
      contextWindow: 1000,
      updatedAt: last.updatedAt,
    });
  });

  it("U307 retains the last ordinary report during a different compaction model", () => {
    const state = claude();
    state.contextReading = new ClaudeManagedContextUsage();
    assistant(state, { input_tokens: 400 });
    result(state);
    const last = state.snapshot().usage;
    state.begin("next", randomUUID());
    state.frame({ type: "system", subtype: "status", status: "compacting" });
    assistant(state, { input_tokens: 17 }, "compactor-model");
    result(state, { "compactor-model": { contextWindow: 500 } });
    expect(state.snapshot().usage).toMatchObject({
      state: "stale",
      usedTokens: 400,
      contextWindow: 1000,
      updatedAt: last.updatedAt,
    });
  });

  it.each([0, 2])(
    "U307 presents explicit post-compaction used tokens %i before the next complete report",
    (postTokens) => {
      const state = claude();
      state.contextReading = new ClaudeManagedContextUsage();
      assistant(state, { input_tokens: 400 });
      result(state);
      state.snapshot();
      state.begin("next", randomUUID());
      state.frame({ type: "system", subtype: "status", status: "compacting" });
      state.frame({
        type: "system",
        subtype: "compact_boundary",
        parent_tool_use_id: "child",
        compact_metadata: { post_tokens: 17 },
      });
      expect(state.snapshot()).toMatchObject({
        activity: "compacting",
        usage: { usedTokens: 400 },
      });
      state.frame({
        type: "system",
        subtype: "compact_boundary",
        compact_metadata: { pre_tokens: 400, post_tokens: postTokens },
      });
      const expectCompactedUsage = () => {
        const { usage } = state.snapshot();
        expect(usage).toMatchObject({
          state: "stale",
          reason: "claude-post-compaction-usage",
          usedTokens: postTokens,
        });
        expect(usage).not.toHaveProperty("contextWindow");
        expect(usage).not.toHaveProperty("percent");
      };
      expectCompactedUsage();
      assistant(state, { input_tokens: 120 });
      result(state, {});
      expectCompactedUsage();
      state.begin("another ordinary request", randomUUID());
      assistant(state, { input_tokens: 200 });
      result(state, { "native-model": { contextWindow: 500 } });
      expect(state.snapshot().usage).toMatchObject({
        state: "ready",
        usedTokens: 200,
        contextWindow: 500,
      });
    },
  );

  it("U307 shows a verified post-compaction count after native init confirms a new model", () => {
    const state = claude();
    state.contextReading = new ClaudeManagedContextUsage();
    assistant(state, { input_tokens: 400 });
    result(state);
    expect(state.snapshot().usage.state).toBe("ready");
    state.begin("next", randomUUID());
    state.frame({ type: "system", subtype: "init", model: "new-model" });
    expect(state.snapshot().usage).toMatchObject({ available: false, state: "unavailable" });
    state.frame({
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { post_tokens: 2 },
    });
    const { usage } = state.snapshot();
    expect(usage).toMatchObject({ state: "stale", usedTokens: 2 });
    expect(usage).not.toHaveProperty("contextWindow");
  });

  it("tracks real Worker activity separately from heartbeats and tool wait updates", () => {
    const state = claude();
    const initial = state.workerObservation();
    state.frame({ type: "keep_alive" });
    state.frame({ type: "tool_progress", tool_use_id: "shell" });
    expect(state.workerObservation()).toEqual(initial);
    expect(initial.commands).toEqual([]);
    state.frame({
      type: "stream_event",
      event: {
        type: "content_block_delta",
        delta: { type: "thinking_delta", thinking: "private" },
      },
    });
    expect(state.workerObservation().workerProgress).not.toEqual(initial.workerProgress);
    expect(JSON.stringify(state.workerObservation())).not.toContain("private");

    const call = { type: "tool_use", id: "shell", name: "Bash" };
    state.foregroundBashContract = true;
    state.frame({
      type: "stream_event",
      event: { type: "content_block_start", content_block: call },
    });
    expect(state.workerObservation().commands).toEqual([{ id: "shell" }]);
    state.frame({
      type: "system",
      subtype: "task_started",
      task_type: "local_bash",
      task_id: "command",
      tool_use_id: "shell",
      is_backgrounded: false,
    });
    const active = state.workerObservation();
    expect(active.commands).toEqual([{ id: "shell", startedAt: expect.any(Number) }]);
    state.frame({ type: "assistant", message: { content: [call] } });
    state.frame({ type: "tool_progress", tool_use_id: "shell" });
    expect(state.workerObservation()).toEqual(active);
    state.frame({
      type: "system",
      subtype: "task_notification",
      task_id: "command",
      tool_use_id: "shell",
      status: "completed",
    });
    expect(state.workerObservation().commands).toEqual([{ id: "shell" }]);
    state.frame({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "shell", content: "done" }] },
    });
    expect(state.workerObservation().commands).toEqual([]);
    expect(state.workerObservation().workerProgress).not.toEqual(active.workerProgress);
    expect(state.snapshot()).not.toHaveProperty("commands");
  });

  it("starts a new report generation when the runner state is rebuilt", () => {
    const prior = claude();
    const priorGeneration = prior.snapshot().usage.reportGeneration!;
    expect(Number.isSafeInteger(priorGeneration)).toBe(true);
    expect(priorGeneration).toBeGreaterThan(0);
    expect(prior.snapshot().usage.state).toBe("unavailable");
    assistant(prior, { input_tokens: 800 });
    assistant(prior, { input_tokens: 800 });
    result(prior);
    expect(prior.snapshot().usage).toMatchObject({
      reportGeneration: priorGeneration,
      reportId: 2,
      percent: 80,
    });

    const restored = claude();
    const restoredGeneration = restored.snapshot().usage.reportGeneration!;
    expect(restoredGeneration).toBeGreaterThan(priorGeneration);
    expect(restored.usageReportId).toBe(0);
    assistant(restored, { input_tokens: 50 });
    result(restored);
    expect(restored.snapshot().usage).toMatchObject({
      reportGeneration: restoredGeneration,
      reportId: 1,
      percent: 5,
      state: "ready",
    });
    const checkpoint = restored.checkpoint();
    restored.begin("next", randomUUID());
    restored.frame({ type: "system", subtype: "status", status: "compacting" });
    restored.restoreUndispatched(checkpoint);
    expect(restored.snapshot().usage).toMatchObject({
      reportGeneration: restoredGeneration,
      reportId: 1,
      state: "pending",
    });
  });

  it("uses latest main-loop input including caches, never output or result totals", () => {
    const state = claude();
    state.frame({
      type: "stream_event",
      parent_tool_use_id: null,
      event: {
        type: "message_start",
        message: {
          model: "native-model",
          usage: {
            input_tokens: 10,
            cache_read_input_tokens: 20,
            cache_creation_input_tokens: 30,
            output_tokens: 900,
          },
        },
      },
    });
    expect(state.snapshot().usage).toMatchObject({ usedTokens: 60, state: "pending" });
    assistant(state, {
      input_tokens: 100,
      cache_read_input_tokens: 200,
      cache_creation_input_tokens: 300,
      output_tokens: 9000,
    });
    assistant(state, { input_tokens: 999 }, "subagent-model", "parent-tool");
    result(state);
    expect(state.snapshot().usage).toMatchObject({
      usedTokens: 600,
      contextWindow: 1000,
      percent: 60,
      state: "ready",
      reportId: 2,
    });
    expect(state.snapshot().usage.totalTokens).toBeUndefined();
  });
  it("requires an exact native model window and does not infer aliases", () => {
    const state = claude();
    assistant(state, { input_tokens: 70 });
    result(state, { alias: { contextWindow: 200000 } });
    expect(state.snapshot().usage).toMatchObject({ usedTokens: 70, state: "pending" });
    expect(state.snapshot().usage.percent).toBeUndefined();
    state.begin("next", randomUUID());
    assistant(state, { input_tokens: 90 }, "other-model");
    result(state);
    expect(state.snapshot().usage.contextWindow).toBeUndefined();
  });
  it("uses the final ordinary iteration instead of auxiliary aggregate counters", () => {
    const state = claude();
    assistant(state, {
      input_tokens: 9000,
      iterations: [
        { type: "message", input_tokens: 20, cache_read_input_tokens: 30 },
        { type: "compaction", input_tokens: 8000 },
        { type: "advisor_message", input_tokens: 1000 },
      ],
    });
    result(state);
    expect(state.snapshot().usage.usedTokens).toBe(50);
  });
  it.each([undefined, -1, 1.2, Number.MAX_SAFE_INTEGER + 1, "10"])(
    "does not fabricate a context value from invalid input %s",
    (input) => {
      const state = claude();
      assistant(state, { input_tokens: input });
      result(state);
      expect(state.snapshot().usage.available).toBe(false);
      expect(state.snapshot().usage.usedTokens).toBeUndefined();
    },
  );
  it("keeps configuration separate from compaction and awaits a new API report", () => {
    const state = claude();
    assistant(state, { input_tokens: 400 });
    result(state);
    state.begin("next", randomUUID());
    expect(state.snapshot().usage.state).toBe("pending");
    state.frame({
      type: "autocompact_state",
      value: { enabled: true, effective_window: 200, threshold: 150 },
    });
    expect(state.snapshot().activity).toBeNull();
    state.frame({ type: "system", subtype: "status", status: "compacting" });
    expect(state.snapshot()).toMatchObject({
      activity: "compacting",
      status: "running",
      stopEnabled: true,
    });
    expect(() => state.begin("blocked")).toThrow("session-compacting");
    assistant(state, { input_tokens: 1 });
    expect(state.snapshot().usage).toMatchObject({
      state: "pending",
      reason: "context-report-pending",
      usedTokens: 400,
      reportId: 1,
    });
    expect(state.snapshot().usage.percent).toBeUndefined();
    state.frame({ type: "system", subtype: "status", status: null, compact_result: "success" });
    state.frame({
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { pre_tokens: 400, post_tokens: 2 },
    });
    expect(state.snapshot()).toMatchObject({
      activity: null,
      status: "running",
      usage: { state: "stale", usedTokens: 2, reportId: 2 },
    });
    expect(state.snapshot().usage.percent).toBeUndefined();
    assistant(state, { input_tokens: 120 });
    expect(state.snapshot().usage).toMatchObject({ state: "pending", usedTokens: 120 });
    expect(state.snapshot().usage).not.toHaveProperty("contextWindow");
    result(state);
    expect(state.snapshot().usage).toMatchObject({ state: "ready", usedTokens: 120, percent: 12 });
    state.fail("offline");
    expect(state.snapshot().usage).toMatchObject({ state: "stale", usedTokens: 120 });
    expect(state.snapshot().usage.percent).toBeUndefined();
  });
  it.each(["status", "boundary", "result"])(
    "retains the ordinary reading without accepting compaction usage when it ends through %s",
    (terminal) => {
      const state = claude();
      assistant(state, { input_tokens: 400 });
      result(state);
      state.begin("next", randomUUID());
      state.frame({ type: "system", subtype: "status", status: "compacting" });
      assistant(state, {
        input_tokens: 7,
        cache_read_input_tokens: 11,
        cache_creation_input_tokens: 13,
      });
      expect(state.snapshot().usage).toMatchObject({
        state: "pending",
        usedTokens: 400,
        contextWindow: 1000,
        reportId: 1,
      });
      expect(state.snapshot().usage.percent).toBeUndefined();
      if (terminal === "result") result(state);
      else
        state.frame(
          terminal === "boundary"
            ? { type: "system", subtype: "compact_boundary" }
            : { type: "system", subtype: "status", status: null },
        );
      expect(state.snapshot().usage).toMatchObject({
        state: "stale",
        reason: "compaction-completed",
        usedTokens: 400,
        reportId: 1,
      });
      expect(state.snapshot().usage.percent).toBeUndefined();
    },
  );
  it("does not use a window without an ordinary report and accepts a confirmed zero", () => {
    const state = claude();
    state.frame({ type: "system", subtype: "status", status: "compacting" });
    assistant(state, { input_tokens: 30 });
    expect(state.snapshot().usage).toMatchObject({
      state: "unavailable",
      reason: "context-report-pending",
    });
    expect(state.snapshot().usage).not.toHaveProperty("usedTokens");
    expect(state.snapshot().usage.contextWindow).toBeUndefined();
    result(state);
    expect(state.snapshot().usage).toMatchObject({ state: "unavailable" });
    expect(state.snapshot().usage).not.toHaveProperty("contextWindow");
    expect(state.snapshot().usage.percent).toBeUndefined();
    state.begin("without a report", randomUUID());
    result(state);
    expect(state.snapshot().usage.state).toBe("unavailable");
    expect(state.snapshot().usage.percent).toBeUndefined();
    state.begin("ordinary request", randomUUID());
    assistant(state, { input_tokens: 0 });
    expect(state.snapshot().usage).toMatchObject({ state: "pending", usedTokens: 0 });
    expect(state.snapshot().usage).not.toHaveProperty("contextWindow");
    result(state);
    expect(state.snapshot().usage).toMatchObject({
      state: "ready",
      usedTokens: 0,
      percent: 0,
      reportId: 1,
    });
  });
  it("excludes auxiliary reports and uses the last ordinary iteration after compaction", () => {
    const state = claude();
    assistant(state, { input_tokens: 100 });
    result(state);
    state.begin("next", randomUUID());
    state.frame({ type: "system", subtype: "status", status: "compacting" });
    assistant(state, { input_tokens: 25 });
    state.frame({ type: "system", subtype: "compact_boundary" });
    assistant(state, { input_tokens: 999 }, "native-model", "subagent");
    assistant(state, { input_tokens: 999 }, "<synthetic>");
    state.frame({
      type: "assistant",
      isUnmetered: true,
      message: { model: "native-model", usage: { input_tokens: 999 }, content: [] },
    });
    assistant(state, {
      input_tokens: 999,
      iterations: [
        { type: "advisor_message", input_tokens: 900 },
        { type: "compaction", input_tokens: 99 },
      ],
    });
    expect(state.snapshot().usage).toMatchObject({ state: "stale", usedTokens: 100, reportId: 1 });
    assistant(state, {
      input_tokens: 999,
      iterations: [
        { type: "message", input_tokens: 7 },
        { type: "compaction", input_tokens: 900 },
        { type: "fallback_message", input_tokens: 20, cache_read_input_tokens: 10 },
        { type: "advisor_message", input_tokens: 99 },
      ],
    });
    expect(state.snapshot().usage).toMatchObject({ state: "pending", usedTokens: 30, reportId: 2 });
    expect(state.snapshot().usage).not.toHaveProperty("contextWindow");
    result(state);
    expect(state.snapshot().usage).toMatchObject({ state: "ready", usedTokens: 30, reportId: 2 });
  });
  it("preserves valid approval and stop during compaction", () => {
    const state = claude();
    state.frame({ type: "system", subtype: "status", status: "compacting" });
    state.frame({
      type: "control_request",
      request_id: "approval",
      request: {
        subtype: "can_use_tool",
        tool_name: "Read",
        input: { file_path: "/workspace/file" },
      },
    });
    const live = state.snapshot();
    expect(
      state.approve("approval", live.turnId, "deny", live.revision).response.response.behavior,
    ).toBe("deny");
    state.assertCanStop(state.turnId, state.revision);
    expect(state.snapshot().activity).toBe("compacting");
  });
  it("restores an undispatched turn without losing incoming native compaction evidence", () => {
    const state = claude();
    assistant(state, { input_tokens: 200 });
    result(state);
    const checkpoint = state.checkpoint();
    state.begin("not dispatched", randomUUID());
    state.frame({ type: "system", subtype: "status", status: "compacting" });
    assistant(state, { input_tokens: 150 });
    const revision = state.revision;
    state.restoreUndispatched(checkpoint);
    expect(state.snapshot()).toMatchObject({
      status: "idle",
      turnId: checkpoint.turnId,
      activity: "compacting",
      sendEnabled: false,
      usage: { state: "pending", usedTokens: 200, reportId: 1 },
    });
    expect(state.revision).toBeGreaterThan(revision);
  });
  it("ends compaction waiting on a terminal result even without an explicit boundary", () => {
    const state = claude();
    assistant(state, { input_tokens: 100 });
    result(state);
    state.begin("next", randomUUID());
    state.frame({ type: "system", subtype: "status", status: "compacting" });
    result(state);
    expect(state.snapshot()).toMatchObject({
      activity: null,
      status: "idle",
      sendEnabled: true,
      usage: { state: "stale", usedTokens: 100 },
    });
  });
  it("revokes a prior ready report when a new main API starts without valid usage", () => {
    const state = claude();
    assistant(state, { input_tokens: 100 });
    result(state);
    state.begin("next", randomUUID());
    assistant(state, { input_tokens: 200 });
    state.frame({
      type: "stream_event",
      event: { type: "message_start", message: { model: "native-model" } },
    });
    expect(state.snapshot().usage).toMatchObject({ state: "pending", usedTokens: 200 });
    assistant(state, { input_tokens: -1 });
    expect(state.snapshot().usage).toMatchObject({
      state: "stale",
      usedTokens: 200,
      reason: "invalid-context-report",
    });
    expect(state.snapshot().usage.percent).toBeUndefined();
  });
  it.each([
    "2.1.263 (Claude Code)",
    "2.1.285 (Claude Code)",
    "2.1.286 (Claude Code)",
    "3.0.0 (Claude Code)",
  ])("tries a compatible version %s", (version) =>
    expect(supportsClaudeVersion(version)).toBe(true),
  );
  it.each([
    "2.1.262 (Claude Code)",
    "2.1.286-beta (Claude Code)",
    "2.1.286",
    "prefix 2.1.286 (Claude Code)",
  ])("rejects an invalid version %s", (version) =>
    expect(supportsClaudeVersion(version)).toBe(false),
  );
  it("keeps foreground Bash gated at its own minimum", () => {
    expect(supportsClaudeVersion("2.1.263 (Claude Code)", "2.1.285")).toBe(false);
    expect(supportsClaudeVersion("2.1.286 (Claude Code)", "2.1.285")).toBe(true);
  });
});

function claudeOwnerFixture(status = "idle") {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "agentkib-claude-live-")));
  const home = path.join(directory, "home"),
    workspace = path.join(directory, "workspace"),
    bin = path.join(directory, "bin");
  for (const target of [home, workspace, bin, path.join(directory, "claude-managed")])
    mkdirSync(target, { mode: 0o700 });
  const executable = path.join(bin, "claude");
  writeFileSync(executable, "#!/bin/sh\nexit 99\n", { mode: 0o700 });
  const id = randomUUID(),
    boot = randomUUID();
  writeFileSync(
    path.join(directory, "claude-managed", `${id}.json`),
    JSON.stringify({
      version: 1,
      id,
      workspaceId: "workspace",
      workspace,
      registeredWorkspace: workspace,
      home,
      nativeId: randomUUID(),
      title: "Synthetic",
      createdAt: new Date().toISOString(),
      adopted: false,
      released: false,
      fresh: true,
      fingerprint: null,
      completedRequests: [],
      snapshot: {
        status,
        activity: "compacting",
        revision: 3,
        turnId: null,
        sendEnabled: false,
        stopEnabled: false,
        approvals: [],
        questions: [],
        streamText: "",
        usage: {
          available: true,
          state: "ready",
          usedTokens: 100,
          contextWindow: 1000,
          reportGeneration: 99999,
        },
      },
    }),
    { mode: 0o600 },
  );
  const readOnlyProbes: Array<[string, string[]]> = [
    [executable, ["--version"]],
    [executable, ["agents", "--json"]],
    ["/bin/ps", ["-axo", "pid=,pgid=,lstart=,command="]],
  ];
  const run = vi.fn(async (command: string, args: string[]) => {
    const probe = readOnlyProbes.findIndex(
      ([allowedCommand, allowedArgs]) =>
        command === allowedCommand && JSON.stringify(args) === JSON.stringify(allowedArgs),
    );
    if (probe < 0) throw new Error("unexpected mutating Claude command");
    return {
      success: true,
      bytes: Buffer.from(probe === 0 ? "2.1.286 (Claude Code)\n" : probe === 1 ? "[]\n" : ""),
    };
  });
  const owner = new ClaudeManagedReadOwner(
    { workspacePath: () => workspace } as unknown as BackendStore,
    {} as SessionReaders,
    { run } as unknown as Commands,
    directory,
    { PATH: bin, CLAUDE_CONFIG_DIR: home },
    boot,
  );
  cleanups.push(() => {
    owner.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const request = (operation: string) => ({
    operation,
    sessionId: id,
    requestId: randomUUID(),
    deviceId: "agentkib-local-owner",
    runtimeBootId: boot,
    expectedRevision: 2,
    experimentalEnabled: true,
    ...(operation === "send" ? { text: "never dispatched" } : {}),
  });
  return { owner, id, boot, directory, run, request, readOnlyProbes };
}

describe.skipIf(!["darwin", "linux"].includes(process.platform))(
  "Claude offline owner fences",
  () => {
    it.each(["send", "release"])(
      "returns a correlated compaction rejection before revision checking for %s",
      async (operation) => {
        const f = claudeOwnerFixture();
        const request = f.request(operation);
        if (operation === "release") {
          delete (request as Record<string, unknown>).experimentalEnabled;
        }
        await expect(f.owner.request(request)).resolves.toMatchObject({
          accepted: false,
          completed: false,
          controlOutcome: "not-dispatched",
          requestId: request.requestId,
          sessionId: f.id,
          runtimeBootId: f.boot,
          reason: "session-compacting",
        });
        for (const [command, args] of f.run.mock.calls)
          expect(f.readOnlyProbes).toContainEqual([command, args]);
      },
    );
    it.each(["send", "release"])(
      "preserves compaction rejection and the original receipt for %s",
      async (operation) => {
        const f = claudeOwnerFixture();
        const prior = randomUUID();
        claimManagedCommand(
          f.directory,
          prior,
          f.id,
          "synthetic-fingerprint",
          "agentkib-local-owner",
          { operation: "send" },
        );
        dispatchManagedCommand(f.directory, prior);
        const request = f.request(operation);
        if (operation === "release")
          delete (request as Record<string, unknown>).experimentalEnabled;
        await expect(f.owner.request(request)).resolves.toMatchObject({
          controlOutcome: "not-dispatched",
          requestId: request.requestId,
          reason: operation === "release" ? "control-outcome-unconfirmed" : "session-compacting",
        });
        expect(readPendingManagedCommands(f.directory, f.id)).toContainEqual({
          requestId: prior,
          phase: "dispatched",
          evidence: { operation: "send" },
        });
      },
    );
    it("still validates the revision for a fresh request after an unknown result", async () => {
      const f = claudeOwnerFixture("outcome-unknown");
      const prior = f.request("send");
      const evidence = {
        operation: "send",
        executionMode: "claude-managed",
        runtimeBootId: randomUUID(),
      };
      claimManagedCommand(
        f.directory,
        prior.requestId,
        f.id,
        controlReceiptFingerprint(claudeNativeControlFingerprint(prior)),
        prior.deviceId,
        evidence,
      );
      dispatchManagedCommand(f.directory, prior.requestId);
      const send = vi.spyOn(ClaudeManagedRunnerProcess.prototype, "send");
      const request = f.request("send");
      await expect(f.owner.request(request)).resolves.toEqual({
        accepted: false,
        completed: false,
        controlOutcome: "not-dispatched",
        error: "send-admission-revision-unavailable",
        requestId: request.requestId,
        sessionId: f.id,
        runtimeBootId: f.boot,
      });
      await expect(f.owner.request(prior)).resolves.toMatchObject({
        accepted: false,
        completed: false,
        controlOutcome: "unknown",
        reason: "control-outcome-unconfirmed",
        requestId: prior.requestId,
      });
      expect(readPendingManagedCommands(f.directory, f.id)).toEqual([
        { requestId: prior.requestId, phase: "dispatched", evidence },
      ]);
      expect(send).not.toHaveBeenCalled();
    });
    it("keeps usage independent of control grants and marks a disconnected saved report stale", async () => {
      const f = claudeOwnerFixture();
      const capabilities = (await f.owner.request({
        operation: "capabilities",
        sessionId: f.id,
      })) as { features: Record<string, unknown> };
      expect(capabilities.features.usage).toEqual({ available: true });
      const usage = await f.owner.request({ operation: "usage", sessionId: f.id });
      expect(usage).toMatchObject({
        available: true,
        state: "stale",
        usedTokens: 100,
        contextWindow: 1000,
      });
      expect((usage as Record<string, unknown>).percent).toBeUndefined();
      expect((usage as Record<string, unknown>).reportGeneration).toBeUndefined();
    });
  },
);

describe("ACP native compatibility and compaction", () => {
  it.each(["1.5.14", "1.5.21", "2.0.0"])("accepts the verified CLI identity at %s", (version) =>
    expect(() =>
      verifyAcpControlIdentity({ agentInfo: { name: "Antigravity ACP Server", version } }),
    ).not.toThrow(),
  );
  it.each(["1.5.13", "1.5.14-beta", "x1.5.14", "1.5", "9007199254740992.0.0"])(
    "rejects unverified CLI version %s",
    (version) =>
      expect(() =>
        verifyAcpControlIdentity({ agentInfo: { name: "Antigravity ACP Server", version } }),
      ).toThrow(),
  );
  it("preserves protocol and identity gates independently of app version", () => {
    expect(() =>
      verifyAcpControlIdentity({ agentInfo: { name: "other", version: "1.5.14" } }),
    ).toThrow();
    expect(() =>
      verifyAcpControlIdentity({
        agentInfo: { name: "antigravity-acp", version: "agy_acp_server_2.0.0" },
      }),
    ).toThrow("Unverified");
    expect(() => acpCompatibility({ protocolVersion: 2n, agentCapabilities: {} })).toThrow(
      "requires ACP v1",
    );
    expect(
      acpCompatibility({ protocolVersion: 1n, agentCapabilities: { loadSession: true } }),
    ).toMatchObject({ loadSession: true, resumeSession: false });
  });
  it("preserves first receipt, chunks, terminal replacement and nullable patches", () => {
    const state = new AcpCompactionState();
    state.apply({ sessionUpdate: "agent_message_chunk" });
    state.apply(compact("one", "in_progress"));
    state.apply(chunk("one", "draft"));
    state.apply(compact("two", "completed", { summary: [{ type: "text", text: "second" }] }));
    state.apply(
      compact("one", "completed", {
        summary: [{ type: "text", text: "final" }],
        _meta: { native: true },
      }),
    );
    state.apply(compact("one", "completed"));
    expect(state.active).toBe(false);
    expect(state.snapshot().map((entry) => [entry.compactionId, entry.position])).toEqual([
      ["one", 1],
      ["two", 3],
    ]);
    expect(state.snapshot()[0]).toMatchObject({
      chunks: [],
      summary: [{ type: "text", text: "final" }],
      _meta: { native: true },
    });
    state.apply(compact("one", "completed", { summary: null, _meta: null }));
    expect(state.snapshot()[0]).toMatchObject({ summary: null, _meta: null });
    expect(() => state.apply(chunk("one", "late"))).toThrow("outside active");
  });
  it("does not infer completion from an unknown status or another compaction ID", () => {
    const state = new AcpCompactionState();
    state.apply(compact("one", "in_progress"));
    state.apply(compact("one", "future-status"));
    state.apply(compact("other", "completed"));
    expect(state.active).toBe(true);
    expect(state.snapshot()[0].status).toBe("future-status");
    state.apply(compact("one", "failed", { error: "native failure" }));
    state.apply(compact("one", "failed", { error: null }));
    expect(state.active).toBe(false);
    expect(state.snapshot()[0].error).toBeNull();
  });
  it("rejects orphan chunks, invalid phase fields and oversized summaries atomically", () => {
    const state = new AcpCompactionState();
    expect(() => state.apply(chunk("missing", "orphan"))).toThrow();
    expect(() =>
      state.apply(compact("one", "in_progress", { summary: [{ type: "text", text: "too soon" }] })),
    ).toThrow();
    expect(() => state.apply(compact("one", "completed", { error: "wrong phase" }))).toThrow();
    expect(() =>
      state.apply(
        compact("one", "completed", { summary: [{ type: "text", text: "x".repeat(1024 * 1024) }] }),
      ),
    ).toThrow("limit");
    expect(state.snapshot()).toEqual([]);
  });
  it("accepts terminal-first history without moving or duplicating transcript messages", () => {
    const replay = parseAntigravityReplay([
      {
        sessionUpdate: "agent_message_chunk",
        messageId: "message",
        content: { type: "text", text: "before " },
      },
      compact("history", "completed", { summary: [{ type: "text", text: "internal summary" }] }),
      compact("history", "completed", { summary: null }),
      {
        sessionUpdate: "agent_message_chunk",
        messageId: "message",
        content: { type: "text", text: "after" },
      },
    ]);
    expect(replay.events).toHaveLength(1);
    expect(replay.events[0].content).toBe("before after");
    expect(JSON.stringify(replay.turns)).not.toContain("internal summary");
  });
});

async function acpFixture(replayUpdates: Record<string, unknown>[] = []) {
  const reader = new PassThrough(),
    writer = new PassThrough();
  const client = new AntigravityAcp(reader, writer);
  const requests: Record<string, unknown>[] = [];
  const write = (frame: Record<string, unknown>) => reader.write(`${stringifyAcpJson(frame)}\n`);
  writer.on("data", (data) => {
    const request = parseAcpJson(data) as Record<string, unknown>;
    requests.push(request);
    if (request.method === "initialize")
      write({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          protocolVersion: 1n,
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.14" },
          agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
        },
      });
    if (request.method === "session/resume") {
      for (const update of replayUpdates)
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "session", update },
        });
      write({ jsonrpc: "2.0", id: request.id, result: {} });
    }
  });
  vi.spyOn(AntigravityAcp, "spawn").mockReturnValue(client);
  const runner = await AntigravityManagedRunner.connect(
    "/synthetic/acp",
    "/synthetic/workspace",
    "session",
    {},
  );
  cleanups.push(() => runner.close());
  const update = (value: Record<string, unknown>) =>
    write({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "session", update: value },
    });
  return { runner, client, requests, update, write };
}

describe("ACP offline managed stream", () => {
  it("reads command state and thought activity without treating ACP usage as model progress", async () => {
    const f = await acpFixture();
    const { runner } = f;
    await runner.send("hello", Number(runner.snapshot().revision));
    const initial = runner.workerObservation();
    const revision = runner.snapshot().revision as number;
    expect(initial.commands).toEqual([]);
    f.update({ sessionUpdate: "usage_update", used: 25n, size: 1000n });
    await vi.waitFor(() => expect(runner.snapshot().revision).toBeGreaterThan(revision));
    expect(runner.workerObservation()).toEqual(initial);

    f.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "private" } });
    await vi.waitFor(() =>
      expect(runner.workerObservation().workerProgress).not.toEqual(initial.workerProgress),
    );
    expect(JSON.stringify(runner.workerObservation())).not.toContain("private");
    f.update({
      sessionUpdate: "tool_call",
      toolCallId: "shell",
      status: "pending",
      kind: "execute",
    });
    await vi.waitFor(() =>
      expect(runner.workerObservation().commands).toMatchObject([{ id: "shell" }]),
    );
    f.update({ sessionUpdate: "tool_call_update", toolCallId: "shell", status: "in_progress" });
    await vi.waitFor(() =>
      expect(runner.workerObservation().commands).toEqual([
        { id: "shell", startedAt: expect.any(Number) },
      ]),
    );
    f.update({ sessionUpdate: "tool_call_update", toolCallId: "shell", status: "completed" });
    await vi.waitFor(() => expect(runner.workerObservation().commands).toEqual([]));
    expect(runner.snapshot()).not.toHaveProperty("commands");
  });

  it("starts a new report generation after disconnecting and reconnecting", async () => {
    const prior = await acpFixture();
    const priorGeneration = (prior.runner.snapshot().usage as Record<string, unknown>)
      .reportGeneration as number;
    expect(Number.isSafeInteger(priorGeneration)).toBe(true);
    expect(priorGeneration).toBeGreaterThan(0);
    expect(prior.runner.snapshot().usage).toMatchObject({ state: "unavailable" });
    prior.update({ sessionUpdate: "usage_update", used: 800n, size: 1000n });
    prior.update({ sessionUpdate: "usage_update", used: 800n, size: 1000n });
    await vi.waitFor(() =>
      expect(prior.runner.snapshot().usage).toMatchObject({
        reportGeneration: priorGeneration,
        reportId: 2,
        percent: 80,
      }),
    );
    prior.client.shutdown();
    await vi.waitFor(() => expect(prior.runner.snapshot().status).toBe("failed"));
    expect(prior.runner.snapshot().usage).toMatchObject({
      reportGeneration: priorGeneration,
      reportId: 2,
      state: "stale",
    });

    const restored = await acpFixture();
    const restoredGeneration = (restored.runner.snapshot().usage as Record<string, unknown>)
      .reportGeneration as number;
    expect(restoredGeneration).toBeGreaterThan(priorGeneration);
    expect((restored.runner.snapshot().usage as Record<string, unknown>).reportId).toBeUndefined();
    restored.update({ sessionUpdate: "usage_update", used: 50n, size: 1000n });
    await vi.waitFor(() =>
      expect(restored.runner.snapshot().usage).toMatchObject({
        reportGeneration: restoredGeneration,
        reportId: 1,
        percent: 5,
        state: "ready",
      }),
    );
    restored.update(compact("new-stage", "in_progress"));
    await vi.waitFor(() =>
      expect(restored.runner.snapshot().usage).toMatchObject({
        reportGeneration: restoredGeneration,
        reportId: 1,
        state: "pending",
      }),
    );
  });

  it("negotiates compaction, reports bigint context and keeps turn completion separate", async () => {
    const f = await acpFixture();
    expect(f.requests[0].params).toMatchObject({
      protocolVersion: 1n,
      clientCapabilities: { session: { compaction: {} } },
    });
    f.update({ sessionUpdate: "usage_update", used: 250n, size: 1000n });
    await vi.waitFor(() =>
      expect(f.runner.snapshot().usage).toMatchObject({
        state: "ready",
        usedTokens: 250,
        percent: 25,
      }),
    );
    await f.runner.send("hello", Number(f.runner.snapshot().revision));
    const prompt = f.requests.find((request) => request.method === "session/prompt")!;
    expect(f.runner.snapshot().usage).toMatchObject({ state: "pending", usedTokens: 250 });
    f.update(compact("one", "in_progress"));
    await vi.waitFor(() => expect(f.runner.snapshot().activity).toBe("compacting"));
    await expect(f.runner.send("blocked", Number(f.runner.snapshot().revision))).rejects.toThrow(
      "session-compacting",
    );
    f.write({
      jsonrpc: "2.0",
      id: 55n,
      method: "session/request_permission",
      params: {
        sessionId: "session",
        toolCall: {
          toolCallId: "read",
          kind: "read",
          title: "Read file",
          rawInput: { path: "/synthetic/file" },
        },
        options: [{ optionId: "native-allow", name: "Allow once", kind: "allow_once" }],
      },
    });
    await vi.waitFor(() =>
      expect((f.runner.snapshot().approvals as Record<string, unknown>[])[0]?.supported).toBe(true),
    );
    const approval = f.runner.snapshot();
    await f.runner.approve(
      "55",
      String(approval.turnId),
      "native-allow",
      Number(approval.revision),
    );
    expect(f.requests.at(-1)).toMatchObject({
      id: 55n,
      result: { outcome: { outcome: "selected", optionId: "native-allow" } },
    });
    const live = f.runner.snapshot();
    await f.runner.stop(String(live.turnId), Number(live.revision));
    expect(f.requests.at(-1)?.method).toBe("session/cancel");
    f.update(compact("one", "completed"));
    await vi.waitFor(() => expect(f.runner.snapshot().activity).toBeNull());
    expect(f.runner.snapshot().status).toBe("running");
    expect(f.runner.snapshot().usage).toMatchObject({ state: "stale", usedTokens: 250 });
    f.update({ sessionUpdate: "usage_update", used: 1n, size: 1000n });
    await vi.waitFor(() =>
      expect(f.runner.snapshot().revision).toBeGreaterThan(Number(live.revision) + 1),
    );
    expect(f.runner.snapshot().usage).toMatchObject({ state: "stale", usedTokens: 250 });
    f.update({
      sessionUpdate: "agent_message_chunk",
      messageId: "ordinary",
      content: { type: "text", text: "ordinary output" },
    });
    f.update({ sessionUpdate: "usage_update", used: 100n, size: 1000n });
    await vi.waitFor(() =>
      expect(f.runner.snapshot().usage).toMatchObject({ state: "ready", usedTokens: 100 }),
    );
    f.write({ jsonrpc: "2.0", id: prompt.id, result: { stopReason: "cancelled" } });
    await vi.waitFor(() => expect(f.runner.snapshot().status).toBe("idle"));
    f.runner.close();
    expect(f.runner.snapshot().usage).toMatchObject({ state: "stale", usedTokens: 100 });
    expect(f.runner.snapshot().sendEnabled).toBe(false);
  });
  it("retains pending candidates across consecutive compactions without ordinary output", async () => {
    const f = await acpFixture();
    f.update({ sessionUpdate: "usage_update", used: 250n, size: 1000n });
    await vi.waitFor(() =>
      expect(f.runner.snapshot().usage).toMatchObject({ state: "ready", reportId: 1 }),
    );
    f.update(compact("first", "in_progress"));
    f.update({ sessionUpdate: "usage_update", used: 100n, size: 1000n });
    await vi.waitFor(() =>
      expect(f.runner.snapshot()).toMatchObject({
        activity: "compacting",
        sendEnabled: false,
        usage: { state: "pending", usedTokens: 100, reportId: 2 },
      }),
    );
    expect((f.runner.snapshot().usage as Record<string, unknown>).percent).toBeUndefined();
    f.update(compact("first", "completed"));
    await vi.waitFor(() =>
      expect(f.runner.snapshot()).toMatchObject({
        activity: null,
        sendEnabled: true,
        usage: {
          state: "stale",
          reason: "compaction-completed",
          usedTokens: 100,
          reportId: 2,
        },
      }),
    );
    f.update(compact("second", "in_progress"));
    f.update({ sessionUpdate: "usage_update", used: 40n, size: 1000n });
    await vi.waitFor(() =>
      expect(f.runner.snapshot()).toMatchObject({
        activity: "compacting",
        sendEnabled: false,
        usage: { state: "pending", usedTokens: 40, reportId: 3 },
      }),
    );
    expect((f.runner.snapshot().usage as Record<string, unknown>).percent).toBeUndefined();
    f.update(compact("second", "completed"));
    await vi.waitFor(() =>
      expect(f.runner.snapshot()).toMatchObject({
        activity: null,
        sendEnabled: true,
        usage: {
          state: "stale",
          reason: "compaction-completed",
          usedTokens: 40,
          reportId: 3,
        },
      }),
    );
    expect((f.runner.snapshot().usage as Record<string, unknown>).percent).toBeUndefined();
    const completedRevision = Number(f.runner.snapshot().revision);
    f.update({ sessionUpdate: "usage_update", used: 1n, size: 1000n });
    await vi.waitFor(() => expect(f.runner.snapshot().revision).toBeGreaterThan(completedRevision));
    expect(f.runner.snapshot().usage).toMatchObject({
      state: "stale",
      usedTokens: 40,
      reportId: 3,
    });
    expect((f.runner.snapshot().usage as Record<string, unknown>).percent).toBeUndefined();
    f.update({
      sessionUpdate: "agent_message_chunk",
      messageId: "ordinary",
      content: { type: "text", text: "ordinary output" },
    });
    f.update({ sessionUpdate: "usage_update", used: 60n, size: 1000n });
    await vi.waitFor(() =>
      expect(f.runner.snapshot().usage).toMatchObject({
        state: "ready",
        usedTokens: 60,
        percent: 6,
        reportId: 4,
      }),
    );
  });
  it("keeps unsafe native counts unavailable without synthesizing zero", async () => {
    const f = await acpFixture();
    f.update({ sessionUpdate: "usage_update", used: 9007199254740992n, size: 1000n });
    await vi.waitFor(() =>
      expect(f.runner.snapshot().usage).toMatchObject({
        available: false,
        reason: "invalid-context-report",
      }),
    );
    expect((f.runner.snapshot().usage as Record<string, unknown>).usedTokens).toBeUndefined();
    expect(f.runner.snapshot().status).toBe("idle");
  });
  it("rechecks compaction at native prompt dispatch after an asynchronous gap", async () => {
    const f = await acpFixture();
    const prompt = f.client.prompt.bind(f.client);
    vi.spyOn(f.client, "prompt").mockImplementationOnce(async (session, text, beforeDispatch) => {
      f.update(compact("race", "in_progress"));
      await vi.waitFor(() => expect(f.runner.snapshot().activity).toBe("compacting"));
      return prompt(session, text, beforeDispatch);
    });
    const dispatch = vi.fn();
    await expect(
      f.runner.send("blocked", Number(f.runner.snapshot().revision), dispatch),
    ).rejects.toThrow("session-compacting");
    expect(dispatch).not.toHaveBeenCalled();
    expect(f.requests.some((request) => request.method === "session/prompt")).toBe(false);
    expect(f.runner.snapshot()).toMatchObject({
      status: "idle",
      activity: "compacting",
      sendEnabled: false,
    });
  });
  it("validates resume compactions without activating a historical execution lock", async () => {
    const f = await acpFixture([
      compact("old", "completed"),
      { sessionUpdate: "usage_update", used: 200n, size: 1000n },
      compact("current", "in_progress"),
      chunk("current", "draft"),
    ]);
    expect(f.runner.snapshot()).toMatchObject({
      status: "idle",
      activity: null,
      sendEnabled: true,
      usage: { state: "stale", usedTokens: 200 },
    });
    expect((f.runner.snapshot().usage as Record<string, unknown>).percent).toBeUndefined();
    f.update(compact("current", "in_progress"));
    await vi.waitFor(() =>
      expect(f.runner.snapshot()).toMatchObject({ activity: "compacting", sendEnabled: false }),
    );
  });
  it("revokes a prior model report until ordinary work and a new native usage report", async () => {
    const f = await acpFixture();
    f.update({ sessionUpdate: "usage_update", used: 200n, size: 1000n });
    await vi.waitFor(() => expect(f.runner.snapshot().usage).toMatchObject({ state: "ready" }));
    f.update({ sessionUpdate: "current_model_update", currentModelId: "other" });
    await vi.waitFor(() =>
      expect(f.runner.snapshot().usage).toMatchObject({
        state: "stale",
        reason: "model-context-changed",
      }),
    );
    f.update({ sessionUpdate: "usage_update", used: 1n, size: 2000n });
    f.update({
      sessionUpdate: "agent_message_chunk",
      messageId: "ordinary",
      content: { type: "text", text: "new model" },
    });
    f.update({ sessionUpdate: "usage_update", used: 50n, size: 2000n });
    await vi.waitFor(() =>
      expect(f.runner.snapshot().usage).toMatchObject({
        state: "ready",
        usedTokens: 50,
        contextWindow: 2000,
        percent: 2.5,
      }),
    );
  });
  it("retains a compaction candidate while awaiting ordinary context after a model change", async () => {
    const f = await acpFixture();
    f.update({ sessionUpdate: "usage_update", used: 200n, size: 1000n });
    await vi.waitFor(() =>
      expect(f.runner.snapshot().usage).toMatchObject({ state: "ready", reportId: 1 }),
    );
    f.update({ sessionUpdate: "current_model_update", currentModelId: "other" });
    await vi.waitFor(() =>
      expect(f.runner.snapshot().usage).toMatchObject({
        state: "stale",
        reason: "model-context-changed",
      }),
    );
    f.update(compact("new-model", "in_progress"));
    f.update({ sessionUpdate: "usage_update", used: 80n, size: 2000n });
    await vi.waitFor(() =>
      expect(f.runner.snapshot()).toMatchObject({
        activity: "compacting",
        sendEnabled: false,
        usage: { state: "pending", usedTokens: 80, contextWindow: 2000, reportId: 2 },
      }),
    );
    expect((f.runner.snapshot().usage as Record<string, unknown>).percent).toBeUndefined();
    f.update(compact("new-model", "completed"));
    await vi.waitFor(() =>
      expect(f.runner.snapshot()).toMatchObject({
        activity: null,
        sendEnabled: true,
        usage: {
          state: "stale",
          reason: "compaction-completed",
          usedTokens: 80,
          contextWindow: 2000,
          reportId: 2,
        },
      }),
    );
    expect((f.runner.snapshot().usage as Record<string, unknown>).percent).toBeUndefined();
  });
});

// The fixture replaces startup with its in-process ACP peer.
vi.mock(
  import("../../../packages/backend/src/agents/acp/native-launch"),
  async (importOriginal) => ({
    ...(await importOriginal()),
    prepareAntigravityControlLaunch: vi.fn(async () => ({})),
    prepareAntigravityLaunch: vi.fn(async () => ({})),
  }),
);

// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  appendFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { SessionActivity } from "@agentkib/runtime-protocol";
import { zstdCompressSync } from "node:zlib";
import { codexRollouts } from "../../../packages/backend/src/agents/codex/codex-rollout-files";
import {
  prepareClaudeActivities,
  withSessionActivities,
} from "../../../packages/backend/src/session-activities";
import { SessionSubagentSnapshots } from "../../../packages/backend/src/session-subagent-snapshots";
import {
  projectSubagentObservations,
  type SubagentParent,
  type SubagentObservation,
} from "../../../packages/backend/src/session-subagents";
import { createSessionSubagents } from "../../../packages/backend/src/sessions/providers";
import claudeActivity from "./fixtures/session-activities/claude.json";
import claudeNativeActivity from "./fixtures/session-activities/claude-2.1.337.json";
import codexActivity from "./fixtures/session-activities/codex.json";

const folders: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
function fixture(agent: "codex" | "claude-code" = "codex") {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "agentkib-subagents-")));
  folders.push(directory);
  const nativeId = randomUUID(),
    sessionId = "opaque-parent",
    transcript = path.join(directory, `${nativeId}.jsonl`);
  writeFileSync(transcript, "");
  return {
    directory,
    reader: createSessionSubagents("synthetic-salt"),
    parent: {
      sessionId,
      nativeId,
      workspace: directory,
      transcript,
      agent,
    } satisfies SubagentParent,
  };
}
const write = (file: string, rows: unknown[]) =>
  writeFileSync(file, rows.map((value) => JSON.stringify(value)).join("\n") + "\n");
const stamp = "2026-11-02T00:00:00Z";
function codexChild(
  f: ReturnType<typeof fixture>,
  body: unknown[] = [],
  parentId = f.parent.nativeId,
) {
  const nativeId = randomUUID(),
    transcript = path.join(f.directory, `${nativeId}.jsonl`);
  write(transcript, [
    {
      type: "session_meta",
      payload: {
        id: nativeId,
        cwd: f.directory,
        source: { subagent: { thread_spawn: { parent_thread_id: parentId } } },
      },
    },
    ...body,
  ]);
  return { nativeId, parentNativeId: parentId, transcript, name: "Reviewer" };
}
function claudeChild(f: ReturnType<typeof fixture>, agentId = "test-worker") {
  const folder = path.join(f.directory, f.parent.nativeId, "subagents");
  mkdirSync(folder, { recursive: true });
  const transcript = path.join(folder, `agent-${agentId}.jsonl`);
  write(transcript, [
    {
      type: "user",
      uuid: randomUUID(),
      sessionId: f.parent.nativeId,
      agentId,
      isSidechain: true,
      cwd: f.directory,
      timestamp: stamp,
      message: { role: "user", content: "Synthetic child task" },
    },
    {
      type: "assistant",
      uuid: randomUUID(),
      sessionId: f.parent.nativeId,
      agentId,
      isSidechain: true,
      cwd: f.directory,
      timestamp: stamp,
      message: { role: "assistant", content: [{ type: "text", text: "Synthetic child result" }] },
    },
  ]);
  return { agentId, transcript, folder };
}
describe("parent-scoped subagent reads", () => {
  it("projects a long Claude transcript without turning unfinished or duplicate children into results", async () => {
    const f = fixture("claude-code");
    for (const id of ["agent-known", "agent-failed", "agent-first-message", "agent-running"])
      claudeChild(f, id);
    const filler = Array.from({ length: 1_500 }, (_, i) => ({
      type: "assistant",
      message: {
        content: [{ type: "text", text: `Unrelated tool-heavy turn ${i} ${"x".repeat(1800)}` }],
      },
    }));
    write(f.parent.transcript, [
      ...claudeActivity.parent.slice(0, 3),
      ...filler,
      ...claudeActivity.parent.slice(3),
    ]);
    const observations: SubagentObservation[] = [
      { id: "toolu_agent_known", name: "Explore", status: "running" },
      {
        id: "toolu_agent_running",
        nativeAgentId: "agent-running",
        name: "Live review",
        status: "running",
      },
    ];
    const catalog = await f.reader.list(f.parent, [], observations);
    const live = withSessionActivities({}, catalog);
    expect(live.activities).toMatchObject([
      { kind: "subagent", title: "Live review", status: "running" },
      {
        kind: "subagent",
        title: "Review synthetic evidence",
        status: "completed",
        endedAt: "2026-11-30T12:01:00Z",
      },
      { kind: "subagent", title: "Explore", status: "failed", endedAt: "2026-11-30T12:00:04Z" },
      { kind: "subagent", title: "Synthetic child task", status: "unknown" },
    ]);
    expect(live.activities).toHaveLength(4);
    expect(JSON.stringify(live)).not.toMatch(
      /toolu_agent|agent-known|Claude Code|Unrelated tool-heavy/,
    );
  });

  it("keeps two running children in place when one of them streams another event", async () => {
    const f = fixture("claude-code");
    const project = (aUpdated: string): SubagentObservation[] => [
      { id: "toolu_a", name: "Review A", status: "running", updatedAt: aUpdated },
      { id: "toolu_b", name: "Review B", status: "running", updatedAt: "2026-12-01T00:01:00.000Z" },
    ];
    const before = project("2026-12-01T00:00:00.000Z");
    const after = project("2026-12-01T00:02:00.000Z");
    const live = (observations: SubagentObservation[]) =>
      withSessionActivities(
        {},
        projectSubagentObservations(f.parent, "synthetic-salt", observations),
      ).activities;
    const first = live(before);
    expect(first).toMatchObject([{ title: "Review A" }, { title: "Review B" }]);
    for (const item of first as object[]) expect(item).not.toHaveProperty("startedAt");
    expect(live(after)).toEqual(first);
    const catalog = await f.reader.list(f.parent, [], after);
    expect(catalog.agents[0]?.updatedAt).toBe(after[0]?.updatedAt);
    expect(withSessionActivities({}, catalog).activities).toEqual(first);
  });

  it("does not settle a background command from a notification-shaped message without the CLI origin", async () => {
    const f = fixture("claude-code");
    const toolUseId = "toolu_background";
    write(f.parent.transcript, [
      {
        type: "assistant",
        timestamp: stamp,
        message: {
          content: [
            {
              type: "tool_use",
              id: toolUseId,
              name: "Bash",
              input: { command: "sleep 30", run_in_background: true },
            },
          ],
        },
      },
      {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: toolUseId, content: "Started" }] },
      },
      {
        type: "user",
        timestamp: "2026-11-02T00:12:34Z",
        message: {
          content: `<task-notification><tool-use-id>${toolUseId}</tool-use-id><status>completed</status></task-notification>`,
        },
      },
    ]);
    const activities = withSessionActivities({}, await f.reader.list(f.parent)).activities;
    expect(activities).toMatchObject([
      { kind: "background-task", title: "sleep 30", status: "unknown" },
    ]);
  });

  it("uses the terminating records from real Claude Code 2.1.337 child and command transcripts", async () => {
    const f = fixture("claude-code");
    for (const rows of claudeNativeActivity.children) {
      const child = claudeChild(f, rows[0].agentId);
      write(
        child.transcript,
        rows.map((row) => ({
          ...row,
          sessionId: f.parent.nativeId,
          cwd: f.directory,
          uuid: randomUUID(),
        })),
      );
    }
    write(f.parent.transcript, [
      ...claudeNativeActivity.parent.slice(0, 4),
      ...claudeNativeActivity.commands.slice(0, 4),
      {
        ...claudeNativeActivity.parent[1],
        type: "api-request-blob",
        toolUseResult: {
          status: "failed",
          agentId: "a000000000000001",
        },
      },
      {
        ...claudeNativeActivity.parent[4],
        message: {
          content: claudeNativeActivity.parent[4].message.content
            .toString()
            .replace("<task-id>a000000000000001</task-id>", "<task-id>a000000000000002</task-id>"),
        },
      },
    ]);
    const read = async () => withSessionActivities({}, await f.reader.list(f.parent)).activities;
    expect(await read()).toMatchObject([
      { kind: "background-task", status: "unknown" },
      { kind: "background-task", status: "unknown" },
      { kind: "subagent", title: "Background review", status: "unknown" },
      { kind: "subagent", title: "Foreground review", status: "unknown" },
    ]);
    appendFileSync(
      f.parent.transcript,
      [...claudeNativeActivity.parent.slice(4), ...claudeNativeActivity.commands.slice(4)]
        .map((row) => JSON.stringify(row))
        .join("\n") + "\n",
    );
    expect(await read()).toMatchObject([
      { kind: "background-task", title: "sleep 1", status: "failed" },
      { kind: "background-task", title: "sleep 1", status: "completed" },
      { kind: "subagent", title: "Background review", status: "completed" },
      { kind: "subagent", title: "Foreground review", status: "completed" },
    ]);
  });

  it("sorts same-name Codex children by verified turn time and reads a missing title from the first prompt", async () => {
    const f = fixture();
    const recent = codexChild(f, codexActivity.failure);
    const older = codexChild(f, codexActivity.success);
    const duplicateLabel = codexChild(f, codexActivity.success);
    const candidates = [
      { ...older, name: "" },
      { ...recent, name: "Review the synthetic change." },
      { ...duplicateLabel, name: "Review the synthetic change." },
      { ...older, name: "An identical child from another discovery source" },
    ];
    const live = withSessionActivities({}, await f.reader.list(f.parent, candidates));
    expect(live.activities).toMatchObject([
      { title: "Review the synthetic change.", status: "failed", endedAt: "2026-01-01T12:02:00Z" },
      {
        title: "Review the synthetic change.",
        status: "completed",
        endedAt: "2026-01-01T12:01:00Z",
      },
      {
        title: "Review the synthetic change.",
        status: "completed",
        endedAt: "2026-01-01T12:01:00Z",
      },
    ]);
    const rows = live.activities as { id: string; childId?: string }[];
    expect(new Set(rows.map(({ id }) => id)).size).toBe(3);
    expect(rows.every(({ id, childId }) => id === childId)).toBe(true);
  });

  it("keeps a proven background command once, names its first shell clause, and retains cached evidence", async () => {
    const f = fixture("claude-code");
    const toolUseId = "toolu_background";
    const command = "printf 'one|two' 2>&1 && echo hidden second clause";
    const prepare = (runtimeBootId: string) => {
      const state = { sessionId: f.parent.sessionId, runtimeBootId };
      prepareClaudeActivities(state, {
        tasks: [
          {
            id: "task-private",
            kind: "command",
            toolUseId,
            startedAt: stamp,
            commandTitle: "printf 'one|two' 2>&1",
          },
        ],
        observations: [],
        sessionId: f.parent.sessionId,
        nativeId: f.parent.nativeId,
        identitySalt: () => "synthetic-salt",
      });
      return state;
    };
    const state = prepare("active-fixture");
    const beforeRecording = (withSessionActivities(state).activities as SessionActivity[])[0]!;
    expect(beforeRecording).not.toHaveProperty("startedAt");
    expect(withSessionActivities(prepare("another-boot")).activities).toEqual([beforeRecording]);

    write(f.parent.transcript, [
      {
        type: "assistant",
        timestamp: stamp,
        message: {
          content: [
            {
              type: "tool_use",
              id: toolUseId,
              name: "Bash",
              input: { command, run_in_background: true },
            },
          ],
        },
      },
      {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: toolUseId, content: "Started" }] },
      },
    ]);
    const snapshots = new SessionSubagentSnapshots(0);
    const running = await snapshots.read(f.parent.sessionId, state, () => f.reader.list(f.parent));
    const active = withSessionActivities(state, running).activities as { id: string }[];
    expect(active).toMatchObject([
      {
        id: beforeRecording.id,
        title: "printf 'one|two' 2>&1",
        status: "running",
        startedAt: stamp,
      },
    ]);

    const endedAt = "2026-11-02T00:12:34Z";
    appendFileSync(
      f.parent.transcript,
      JSON.stringify({
        type: "user",
        timestamp: endedAt,
        origin: { kind: "task-notification" },
        message: {
          content: `<task-notification><tool-use-id>${toolUseId}</tool-use-id><status>completed</status></task-notification>`,
        },
      }) + "\n",
    );
    const settled = await snapshots.read(f.parent.sessionId, state, () => f.reader.list(f.parent));
    expect(withSessionActivities(state, settled).activities).toMatchObject([
      {
        id: active[0]?.id,
        title: "printf 'one|two' 2>&1",
        status: "completed",
        startedAt: stamp,
        endedAt,
      },
    ]);
    expect(Object.keys(settled).sort()).toEqual(["agents", "sessionId", "truncated", "version"]);
  });

  it.each(["observation", "transcript"] as const)(
    "retains a child activity ID when %s evidence is no longer in the read window",
    async (evidence) => {
      const f = fixture("claude-code");
      const child = claudeChild(f, "matched-child");
      const call = "toolu_matched_child";
      const read = async (parent = f.parent) =>
        (
          withSessionActivities({}, await f.reader.list(parent)).activities as SessionActivity[]
        )[0]!;
      const nativeOnly = await read();
      const observations: SubagentObservation[] = [
        { id: call, nativeAgentId: child.agentId, name: "Review", status: "running" },
      ];
      if (evidence === "observation") {
        projectSubagentObservations(f.parent, "synthetic-salt", observations);
      } else {
        write(f.parent.transcript, [
          {
            type: "assistant",
            timestamp: stamp,
            message: {
              content: [
                {
                  type: "tool_use",
                  id: call,
                  name: "Agent",
                  input: { description: "Review" },
                },
              ],
            },
          },
          {
            type: "user",
            timestamp: stamp,
            message: { content: [{ type: "tool_result", tool_use_id: call }] },
            toolUseResult: { agentId: child.agentId, status: "completed" },
          },
        ]);
      }
      const identified = await read();
      expect(identified.id).not.toBe(nativeOnly.id);
      expect(identified.childId).toBe(nativeOnly.childId);
      write(f.parent.transcript, [
        { type: "user", timestamp: stamp, message: { content: "A later turn" } },
      ]);
      const after = await read();
      expect(after).toMatchObject({
        id: identified.id,
        childId: nativeOnly.childId,
        status: "unknown",
      });
      const other = await read({ ...f.parent, sessionId: "unrelated-parent" } as typeof f.parent);
      expect(other.id).toBe(other.childId);
    },
  );

  it("reads Codex child messages and confirms activity only in the resident parent's current turn", async () => {
    const f = fixture(),
      child = codexChild(f, [
        { type: "event_msg", payload: { type: "task_started", turn_id: "child-turn" } },
        {
          type: "event_msg",
          timestamp: stamp,
          payload: { type: "agent_message", message: "Synthetic Codex result" },
        },
      ]);
    write(f.parent.transcript, [
      { type: "event_msg", payload: { type: "task_started", turn_id: "parent-turn" } },
      {
        type: "response_item",
        payload: { type: "SubAgentActivity", kind: "started", agent_thread_id: child.nativeId },
      },
    ]);
    const parent = {
      ...f.parent,
      running: true,
      turnId: "parent-turn",
      connected: true,
      observerId: "connection-1",
    };
    const catalog = await f.reader.list(parent, [child]);
    expect(catalog.agents).toHaveLength(1);
    expect(catalog.agents[0]).toMatchObject({
      name: "Reviewer",
      status: "running",
      readable: true,
      agent: "codex",
    });
    const page = await f.reader.events(parent, catalog.agents[0].id, null, 50, [child]);
    expect(page.events.some((value) => value.content === "Synthetic Codex result")).toBe(true);
    expect(JSON.stringify(catalog)).not.toContain(child.nativeId);
    expect(JSON.stringify(catalog)).not.toContain(f.directory);
    expect(
      (await f.reader.list({ ...parent, running: false, connected: false }, [child])).agents[0]
        .status,
    ).toBe("unknown");
    expect(
      (
        await f.reader.list(
          { ...parent, turnId: "later-parent-turn", observerId: "connection-2" },
          [child],
        )
      ).agents[0].status,
    ).toBe("unknown");
  });
  it("keeps completed status on historical Codex children without claiming process liveness", async () => {
    const f = fixture(),
      child = codexChild(f, [
        { type: "event_msg", payload: { type: "task_complete", turn_id: "done" } },
      ]);
    expect((await f.reader.list(f.parent, [child])).agents[0].status).toBe("completed");
  });
  it("reports an explicitly failed Codex child turn separately from successful completion", async () => {
    const f = fixture(),
      child = codexChild(f, [
        {
          type: "event_msg",
          payload: {
            type: "task_complete",
            turn_id: "failed",
            error: { message: "Synthetic failed child", codexErrorInfo: "other" },
          },
        },
      ]);
    expect((await f.reader.list(f.parent, [child])).agents[0].status).toBe("failed");
  });
  it("verifies compressed Codex children from a bounded prefix and materializes only the selected history", async () => {
    const f = fixture(),
      child = codexChild(f, [
        {
          type: "event_msg",
          timestamp: stamp,
          payload: { type: "agent_message", message: "Synthetic compressed child" },
        },
        {
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "x".repeat(2 * 1024 * 1024) }],
          },
        },
      ]);
    const compressed = child.transcript + ".zst";
    writeFileSync(compressed, zstdCompressSync(readFileSync(child.transcript)));
    rmSync(child.transcript);
    child.transcript = compressed;
    const plain = vi.spyOn(codexRollouts, "plain");
    const catalog = await f.reader.list(f.parent, [child]);
    expect(catalog.agents).toHaveLength(1);
    expect(catalog.agents[0]).toMatchObject({ readable: true, status: "unknown" });
    expect(plain).not.toHaveBeenCalled();
    const page = await f.reader.events(f.parent, catalog.agents[0].id, null, 50, [child]);
    expect(plain).toHaveBeenCalledTimes(1);
    expect(page.events.some((value) => value.content === "Synthetic compressed child")).toBe(true);
  });
  it("keeps a proven background Codex child active after the parent goes idle or starts a new turn", async () => {
    const f = fixture(),
      child = codexChild(f, [
        { type: "event_msg", payload: { type: "task_started", turn_id: "child-turn" } },
      ]);
    write(f.parent.transcript, [
      { type: "event_msg", payload: { type: "task_started", turn_id: "parent-turn" } },
      {
        type: "response_item",
        payload: { type: "SubAgentActivity", kind: "started", agent_thread_id: child.nativeId },
      },
    ]);
    const parent = {
      ...f.parent,
      running: true,
      connected: true,
      observerId: "connection-1",
      turnId: "parent-turn",
    };
    expect((await f.reader.list(parent, [child])).agents[0].status).toBe("running");
    expect(
      (await f.reader.list({ ...parent, running: false, turnId: null }, [child])).agents[0].status,
    ).toBe("running");
    expect(
      (await f.reader.list({ ...parent, turnId: "new-parent-turn" }, [child])).agents[0].status,
    ).toBe("running");
    appendFileSync(
      child.transcript,
      JSON.stringify({
        type: "event_msg",
        payload: { type: "task_complete", turn_id: "child-turn" },
      }) + "\n",
    );
    expect((await f.reader.list({ ...parent, running: false }, [child])).agents[0].status).toBe(
      "completed",
    );
  });
  it("drops previously active Codex observations when the native connection changes", async () => {
    const f = fixture(),
      child = codexChild(f, [
        { type: "event_msg", payload: { type: "task_started", turn_id: "child-turn" } },
      ]);
    write(f.parent.transcript, [
      { type: "event_msg", payload: { type: "task_started", turn_id: "parent-turn" } },
      {
        type: "response_item",
        payload: { type: "SubAgentActivity", kind: "started", agent_thread_id: child.nativeId },
      },
    ]);
    const parent = {
      ...f.parent,
      running: true,
      connected: true,
      observerId: "connection-1",
      turnId: "parent-turn",
    };
    expect((await f.reader.list(parent, [child])).agents[0].status).toBe("running");
    expect(
      (await f.reader.list({ ...parent, running: false, observerId: "connection-2" }, [child]))
        .agents[0].status,
    ).toBe("unknown");
    expect((await f.reader.list({ ...parent, running: false }, [child])).agents[0].status).toBe(
      "unknown",
    );
  });
  it("forgets live evidence for Codex children that disappear from verified discovery", async () => {
    const f = fixture(),
      child = codexChild(f, [
        { type: "event_msg", payload: { type: "task_started", turn_id: "child-turn" } },
      ]);
    write(f.parent.transcript, [
      { type: "event_msg", payload: { type: "task_started", turn_id: "parent-turn" } },
      {
        type: "response_item",
        payload: { type: "SubAgentActivity", kind: "started", agent_thread_id: child.nativeId },
      },
    ]);
    const parent = {
      ...f.parent,
      connected: true,
      observerId: "connection-1",
      running: true,
      turnId: "parent-turn",
    };
    expect((await f.reader.list(parent, [child])).agents[0].status).toBe("running");
    expect((await f.reader.list({ ...parent, running: false }, [])).agents).toEqual([]);
    expect((await f.reader.list({ ...parent, running: false }, [child])).agents[0].status).toBe(
      "unknown",
    );
  });
  it("does not attach an old uncompleted Codex child to a later parent turn", async () => {
    const f = fixture(),
      child = codexChild(f, [
        { type: "event_msg", payload: { type: "task_started", turn_id: "child-turn" } },
      ]);
    write(f.parent.transcript, [
      { type: "event_msg", payload: { type: "task_started", turn_id: "old-turn" } },
      {
        type: "response_item",
        payload: { type: "SubAgentActivity", kind: "started", agent_thread_id: child.nativeId },
      },
      { type: "event_msg", payload: { type: "task_complete", turn_id: "old-turn" } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "current-turn" } },
    ]);
    expect(
      (
        await f.reader.list(
          {
            ...f.parent,
            connected: true,
            observerId: "new-connection",
            running: true,
            turnId: "current-turn",
          },
          [child],
        )
      ).agents[0].status,
    ).toBe("unknown");
  });
  it("reads explicit CollabAgentToolCall child state instead of the spawn call's completion", async () => {
    const f = fixture(),
      child = codexChild(f, [
        { type: "event_msg", payload: { type: "task_started", turn_id: "child-turn" } },
      ]);
    write(f.parent.transcript, [
      { type: "event_msg", payload: { type: "task_started", turn_id: "parent-turn" } },
      {
        type: "response_item",
        payload: {
          type: "CollabAgentToolCall",
          tool: "spawn_agent",
          status: "completed",
          agents_states: { [child.nativeId]: { status: "running" } },
        },
      },
    ]);
    const parent = {
      ...f.parent,
      running: true,
      connected: true,
      observerId: "connection-1",
      turnId: "parent-turn",
    };
    expect((await f.reader.list(parent, [child])).agents[0].status).toBe("running");
    appendFileSync(
      f.parent.transcript,
      JSON.stringify({
        type: "response_item",
        turn_id: "parent-turn",
        payload: {
          type: "CollabAgentToolCall",
          tool: "wait",
          status: "completed",
          agentsStates: { [child.nativeId]: { status: "completed" } },
        },
      }) + "\n",
    );
    expect((await f.reader.list(parent, [child])).agents[0].status).toBe("completed");
  });
  it("rejects Codex metadata whose verified header names another parent", async () => {
    const f = fixture(),
      child = codexChild(f, [], randomUUID());
    child.parentNativeId = f.parent.nativeId;
    expect((await f.reader.list(f.parent, [child])).agents).toEqual([]);
  });
  it("binds child ids and pagination cursors to their verified parent", async () => {
    const f = fixture(),
      child = codexChild(
        f,
        Array.from({ length: 6 }, (_, i) => ({
          type: "event_msg",
          timestamp: stamp,
          payload: { type: "agent_message", message: `Synthetic ${i}` },
        })),
      );
    const catalog = await f.reader.list(f.parent, [child]),
      id = catalog.agents[0].id;
    const page = await f.reader.events(f.parent, id, null, 2, [child]);
    expect(page.events).toHaveLength(2);
    expect(page.next_cursor).not.toBeNull();
    const another = { ...f.parent, sessionId: "other-parent" };
    const otherId = (await f.reader.list(another, [child])).agents[0].id;
    expect(otherId).not.toBe(id);
    await expect(f.reader.events(another, id, null, 2, [child])).rejects.toThrow(
      "subagent-unavailable",
    );
    await expect(f.reader.events(another, otherId, page.next_cursor, 2, [child])).rejects.toThrow(
      "TRANSCRIPT_CURSOR_INVALID",
    );
    expect((await f.reader.events(f.parent, id, page.next_cursor, 2, [child])).events).toHaveLength(
      2,
    );
  });
  it("uses Claude's native parent id, reads its independent transcript, and recognizes explicit completion", async () => {
    const f = fixture("claude-code"),
      child = claudeChild(f);
    write(f.parent.transcript, [
      {
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "spawn-1",
              name: "Agent",
              input: { description: "Review synthetic fixture" },
            },
          ],
        },
      },
      {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "spawn-1", content: "done" }] },
        toolUseResult: { agentId: child.agentId, status: "completed" },
      },
    ]);
    const catalog = await f.reader.list(f.parent);
    expect(catalog.agents).toHaveLength(1);
    expect(catalog.agents[0]).toMatchObject({
      name: "Review synthetic fixture",
      status: "completed",
      readable: true,
    });
    const page = await f.reader.events(f.parent, catalog.agents[0].id, null, 50);
    expect(page.events.map((value) => value.content)).toContain("Synthetic child result");
    expect(page.events.map((value) => value.content)).toContain("Synthetic child task");
  });
  it("never treats a background Claude dispatch or an unclosed file as a live worker", async () => {
    const f = fixture("claude-code"),
      child = claudeChild(f);
    write(f.parent.transcript, [
      {
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "spawn-1", content: "launched" }],
        },
        toolUseResult: { agentId: child.agentId, status: "async_launched" },
      },
    ]);
    expect((await f.reader.list(f.parent)).agents[0].status).toBe("unknown");
  });
  it("keeps a runtime child's opaque identity stable as its native file arrives", async () => {
    const f = fixture("claude-code");
    const observed: SubagentObservation[] = [
      {
        id: "spawn-1",
        name: "Runtime worker",
        status: "running",
        readable: true,
        nativeAgentId: "worker-1",
      },
    ];
    const initial = await f.reader.list(f.parent, [], observed);
    claudeChild(f, "worker-1");
    const after = await f.reader.list(f.parent, [], observed);
    expect(after.agents).toHaveLength(1);
    expect(after.agents[0]).toEqual(initial.agents[0]);
    expect(
      (await f.reader.events(f.parent, after.agents[0].id, null, 50, [], observed)).events,
    ).not.toEqual([]);
  });
  it("rejects linked Claude files and mismatched session identities", async () => {
    const f = fixture("claude-code"),
      child = claudeChild(f);
    write(child.transcript, [
      {
        type: "assistant",
        sessionId: "other-native-parent",
        agentId: child.agentId,
        isSidechain: true,
        message: { role: "assistant", content: "not authorized" },
      },
    ]);
    expect((await f.reader.list(f.parent)).agents).toEqual([]);
    const outside = path.join(f.directory, "outside.jsonl");
    write(outside, [{ sessionId: f.parent.nativeId, agentId: "linked", isSidechain: true }]);
    symlinkSync(outside, path.join(child.folder, "agent-linked.jsonl"));
    expect((await f.reader.list(f.parent)).agents).toEqual([]);
  });
  it("rejects symlinked subagent directories rather than following them", async () => {
    const f = fixture("claude-code"),
      outside = path.join(f.directory, "outside");
    mkdirSync(outside);
    const parentFolder = path.join(f.directory, f.parent.nativeId);
    mkdirSync(parentFolder);
    symlinkSync(outside, path.join(parentFolder, "subagents"));
    await expect(f.reader.list(f.parent)).rejects.toThrow("subagent-source-unsafe");
  });
  it("invalidates cached parsing when a previously read child completes", async () => {
    const f = fixture(),
      child = codexChild(f, [
        { type: "event_msg", payload: { type: "task_started", turn_id: "t" } },
      ]);
    expect((await f.reader.list(f.parent, [child])).agents[0].status).toBe("unknown");
    appendFileSync(
      child.transcript,
      JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "t" } }) +
        "\n",
    );
    expect((await f.reader.list(f.parent, [child])).agents[0].status).toBe("completed");
  });
  it("keeps a history epoch across appends and changes it after source truncation", async () => {
    const f = fixture(),
      child = codexChild(
        f,
        Array.from({ length: 8 }, (_, i) => ({
          type: "event_msg",
          timestamp: stamp,
          payload: { type: "agent_message", message: `Synthetic ${i}` },
        })),
      );
    const id = (await f.reader.list(f.parent, [child])).agents[0].id;
    const first = await f.reader.events(f.parent, id, null, 2, [child]);
    appendFileSync(
      child.transcript,
      JSON.stringify({
        type: "event_msg",
        timestamp: stamp,
        payload: { type: "agent_message", message: "Synthetic appended" },
      }) + "\n",
    );
    const appended = await f.reader.events(f.parent, id, null, 2, [child]);
    expect(appended.epoch).toBe(first.epoch);
    write(child.transcript, [
      {
        type: "session_meta",
        payload: {
          id: child.nativeId,
          cwd: f.directory,
          source: { subagent: { thread_spawn: { parent_thread_id: f.parent.nativeId } } },
        },
      },
      {
        type: "event_msg",
        timestamp: stamp,
        payload: { type: "agent_message", message: "Synthetic replaced" },
      },
    ]);
    const replaced = await f.reader.events(f.parent, id, null, 2, [child]);
    expect(replaced.epoch).not.toBe(first.epoch);
    await expect(f.reader.events(f.parent, id, first.next_cursor, 2, [child])).rejects.toThrow(
      "TRANSCRIPT_CURSOR_STALE",
    );
  });
  it("bounds discovery while reading only small metadata windows of large children", async () => {
    const f = fixture(),
      children = Array.from({ length: 129 }, () =>
        codexChild(f, [
          {
            type: "response_item",
            payload: {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "x".repeat(128 * 1024) }],
            },
          },
          { type: "event_msg", payload: { type: "task_complete", turn_id: "finished" } },
        ]),
      );
    const catalog = await f.reader.list(f.parent, children);
    expect(catalog.agents).toHaveLength(128);
    expect(catalog.truncated).toBe(true);
    expect(catalog.agents.every((value) => value.status === "completed" && value.readable)).toBe(
      true,
    );
    expect(JSON.stringify(catalog).length).toBeLessThan(40 * 1024);
    expect(await f.reader.list(f.parent, children)).toEqual(catalog);
  });
  it("never reads Claude children whose recorded working directory escapes the parent workspace", async () => {
    const f = fixture("claude-code"),
      child = claudeChild(f);
    write(child.transcript, [
      {
        type: "assistant",
        sessionId: f.parent.nativeId,
        agentId: child.agentId,
        isSidechain: true,
        cwd: path.dirname(f.directory),
        message: { role: "assistant", content: "Outside workspace" },
      },
    ]);
    expect((await f.reader.list(f.parent)).agents).toEqual([]);
  });
  it("projects nested runtime children without exposing private ids or depending on array order", () => {
    const f = fixture("claude-code"),
      observed: SubagentObservation[] = [
        {
          id: "spawn-child",
          parentId: "spawn-parent",
          name: "Nested",
          status: "running",
          nativeAgentId: "native-secret",
        },
        { id: "spawn-parent", name: "Parent", status: "waiting-input" },
      ];
    const projected = projectSubagentObservations(f.parent, "synthetic-salt", observed);
    expect(projected.agents[0].parentId).toBe(projected.agents[1].id);
    expect(JSON.stringify(projected)).not.toContain("native-secret");
    expect(JSON.stringify(projected)).not.toContain("spawn-parent");
  });
});

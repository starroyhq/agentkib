import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createConversationStore,
  mergeNativeCoverage,
  type SessionStreamEvent,
} from "@agentkib/conversation-state";
import { groupConversationEvents } from "../../../packages/conversation-state/src/conversation-groups";
import { codexTurnEndEvent } from "../../../packages/backend/src/agents/codex/codex-turn-end";
import { SessionStreamHub } from "../../../packages/backend/src/session-stream";
import { codexWorkerDispatchOutput } from "../../../packages/backend/src/agents/codex/codex-worker-dispatch-history";
import { Commands } from "../../../packages/backend/src/commands";
import { WorkerDispatchLedger } from "../../../packages/backend/src/orchestration/worker-dispatch-ledger";
import { workerDispatchProof } from "../../../packages/backend/src/orchestration/worker-dispatch-proof";
import { LeadRegistry, type Lane } from "../../../packages/backend/src/orchestration-registry";
import { MAX_PAGE_BYTES } from "../../../packages/backend/src/session-events";
import { SessionPaging } from "../../../packages/backend/src/session-paging";
import { SessionReaders } from "../../../packages/backend/src/session-readers";
import {
  snapshotHistoryFromNativePage,
  snapshotHistoryFromPage,
} from "../../../packages/backend/src/session-snapshot-history";

// Synthetic rollouts in the current Codex layout: response items carry the
// turn in `internal_chat_message_metadata_passthrough`, executed work is
// written as `event_msg/item_completed`. No real session content is used.
const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
const workspace = "/home/tester/work/project";
const context = { workspace, home: "/home/tester" };
const at = (second: number) => new Date(Date.UTC(2026, 9, 27, 8, 0, second)).toISOString();
const pass = (turn: string) => ({ internal_chat_message_metadata_passthrough: { turn_id: turn } });
let clock = 0;
const row = (type: string, payload: Record<string, unknown>) => ({
  timestamp: at(clock++),
  type,
  payload,
});
const user = (turn: string, text: string) =>
  row("response_item", {
    type: "message",
    role: "user",
    content: [{ type: "input_text", text }],
    ...pass(turn),
  });
const agent = (turn: string, text: string, phase: string) =>
  row("response_item", {
    type: "message",
    role: "assistant",
    phase,
    content: [{ type: "output_text", text }],
    ...pass(turn),
  });
const call = (turn: string, id: string, name: string, type = "custom_tool_call") =>
  row("response_item", {
    type,
    call_id: id,
    name,
    status: "completed",
    ...(type === "custom_tool_call" ? { input: "code" } : { arguments: "{}" }),
    ...pass(turn),
  });
const output = (turn: string, id: string, type = "custom_tool_call_output") =>
  row("response_item", { type, call_id: id, output: "ok", ...pass(turn) });
const item = (turn: string, value: Record<string, unknown>) =>
  row("event_msg", {
    type: "item_completed",
    thread_id: "thread",
    turn_id: turn,
    item: value,
    started_at_ms: 1_000,
    completed_at_ms: 1_250,
  });
const command = (id: string, script: string, exit = 0) => ({
  type: "CommandExecution",
  id,
  command: ["/bin/zsh", "-lc", script],
  cwd: workspace,
  parsed_cmd: [{ type: "unknown", cmd: script }],
  source: "unified_exec_startup",
  status: exit === 0 ? "completed" : "failed",
  aggregated_output: exit === 0 ? "ok\n" : "1 failed\n",
  exit_code: exit,
  duration: { secs: 1, nanos: 0 },
});
const patch = (id: string, file = "src/app.ts") => ({
  type: "FileChange",
  id,
  changes: {
    [`${workspace}/${file}`]: {
      type: "update",
      unified_diff: "@@ -1 +1,2 @@\n-a\n+b\n+c\n",
      move_path: null,
    },
  },
  status: "completed",
  stdout: "",
  stderr: "",
});
function rollout(rows: unknown[]): string {
  const directory = mkdtempSync(path.join(tmpdir(), "agentkib-codex-tools-"));
  directories.push(directory);
  const file = path.join(directory, "rollout.jsonl");
  const meta = {
    timestamp: at(0),
    type: "session_meta",
    payload: { id: "thread", cwd: workspace },
  };
  writeFileSync(file, [meta, ...rows].map((value) => JSON.stringify(value)).join("\n") + "\n");
  return file;
}
function read(
  file: string,
  limit = 100,
  cursor: string | null = null,
  paging = new SessionPaging(),
) {
  return paging.read(file, cursor, limit, "codex", {
    ...context,
    toolOutput: codexWorkerDispatchOutput,
  });
}
function turnRows(turn: string, duration = 127_000) {
  return [
    row("turn_context", { turn_id: turn }),
    row("event_msg", { type: "task_started", turn_id: turn }),
    user(turn, "Fix the failing test"),
    agent(turn, "Looking at the test.", "commentary"),
    call(turn, `exec-${turn}`, "exec"),
    item(turn, command(`cmd-${turn}`, "pnpm test", 1)),
    item(turn, patch(`patch-${turn}`)),
    output(turn, `exec-${turn}`),
    call(turn, `mcp-${turn}`, "js", "function_call"),
    item(turn, {
      type: "McpToolCall",
      id: `mcp-${turn}`,
      server: "docs",
      tool: "lookup",
      arguments: "{}",
      status: "completed",
      result: { content: [{ type: "text", text: "two hits" }], isError: false },
      duration: { secs: 0, nanos: 300_000_000 },
    }),
    output(turn, `mcp-${turn}`, "function_call_output"),
    item(turn, {
      type: "Reasoning",
      id: `reasoning-${turn}`,
      summary_text: "hidden",
      raw_content: "hidden",
    }),
    agent(turn, "Fixed.", "final_answer"),
    row("event_msg", {
      type: "task_complete",
      turn_id: turn,
      duration_ms: duration,
      last_agent_message: "Fixed.",
      error: null,
    }),
  ];
}

const dispatchRequestId = "b03ed6f8-9328-464e-98d6-dd39a32b77ba";
const dispatchProof = { requestId: dispatchRequestId, operation: "queue-add" as const };
const dispatchReply = JSON.stringify({
  ...dispatchProof,
  accepted: true,
  text: "private receipt detail",
});
const dispatchText = { type: "input_text", text: dispatchReply };
const dispatchCall = { name: "worker_send", namespace: "mcp__agentkib_workers" };
function workerCall(fields: Record<string, unknown> = {}, turn = "dispatch") {
  return row("response_item", {
    type: "function_call",
    call_id: "dispatch-call",
    ...dispatchCall,
    arguments: JSON.stringify({ requestId: dispatchRequestId, text: "private tool input" }),
    ...pass(turn),
    ...fields,
  });
}
function workerOutput(value: unknown, fields: Record<string, unknown> = {}) {
  return row("response_item", {
    type: "function_call_output",
    call_id: "dispatch-call",
    output: value,
    ...pass("dispatch"),
    ...fields,
  });
}

describe("Codex history tool details", () => {
  it("keeps native output plain when the reader has no provider adapter", () => {
    const file = rollout([workerCall(), workerOutput([dispatchText])]);
    const page = new SessionPaging().read(file, null, 100, "codex", context);
    expect(page.events).toHaveLength(1);
    expect(page.events[0]?.tool).toBeUndefined();
  });

  it("uses the Codex provider adapter when reading a verified rollout", async () => {
    const transcript = rollout([workerCall(), workerOutput([dispatchText])]);
    const home = path.dirname(transcript);
    const commands = new Commands();
    const readers = new SessionReaders(
      {
        get: () => undefined,
        id: () => "fixture",
        workspacePath: () => home,
        identitySalt: () => "fixture",
      },
      commands,
      { HOME: home, USERPROFILE: home, CODEX_HOME: home, PATH: "" },
      { profiles: async () => [] },
    );
    try {
      const events = await readers.workerEvidenceEvents(
        { provider: "codex", nativeId: "fixture", transcript, workspace: home },
        100,
      );
      expect(events.map((event) => workerDispatchProof({ ...event }))).toEqual([dispatchProof]);
    } finally {
      readers.close();
      commands.close();
    }
  });

  it.each([
    ["namespaced", dispatchCall, [dispatchText]],
    [
      "unprefixed namespace",
      { name: "worker_send", namespace: "agentkib_workers" },
      [dispatchText],
    ],
    ["flattened", { name: "mcp__agentkib_workers__worker_send", namespace: null }, dispatchReply],
  ])(
    "projects the %s worker receipt through the standard tool output across pages",
    (_format, identity, nativeOutput) => {
      const file = rollout([
        workerCall(identity),
        agent("dispatch", "Waiting for the tool.", "commentary"),
        workerOutput(nativeOutput),
        agent("dispatch", "Sent.", "final_answer"),
      ]);
      const paging = new SessionPaging();
      const first = read(file, 1, null, paging);
      expect(first.events[0]?.content).toBe("Sent.");
      expect(first.next_cursor).toBeTruthy();
      const second = read(file, 1, first.next_cursor, paging);
      expect(second.events[0]?.content).toBe("Waiting for the tool.");
      expect(second.next_cursor).toBeTruthy();
      const third = read(file, 1, second.next_cursor, paging);
      expect(third.events).toHaveLength(1);
      const tool = third.events[0]!;
      expect(tool).toMatchObject({
        kind: "tool-summary",
        tool_status: "completed",
        tool: {
          mcp: { server: "agentkib_workers", tool: "worker_send" },
          content: [{ type: "text", label: "output", text: expect.any(String) }],
        },
      });
      const [block] = tool.tool?.content ?? [];
      expect(block?.type === "text" && JSON.parse(block.text)).toEqual(dispatchProof);
      expect(workerDispatchProof({ ...tool })).toEqual(dispatchProof);
      expect(JSON.stringify(tool)).not.toContain("private");
    },
  );

  it.each([
    [
      "another MCP server",
      workerCall({ namespace: "mcp__agentkib_workers_extra" }),
      workerOutput([dispatchText]),
    ],
    ["the review tool", workerCall({ name: "worker_review" }), workerOutput([dispatchText])],
    ["a bare tool name", workerCall({ namespace: null }), workerOutput([dispatchText])],
    ["another call", workerCall(), workerOutput([dispatchText], { call_id: "different" })],
    ["another turn", workerCall({}, "old-turn"), workerOutput([dispatchText])],
    [
      "a custom-tool response",
      workerCall(),
      workerOutput([dispatchText], { type: "custom_tool_call_output" }),
    ],
    [
      "a preflight refusal",
      workerCall(),
      workerOutput([{ type: "input_text", text: '{"accepted":false}' }]),
    ],
    ["two output blocks", workerCall(), workerOutput([dispatchText, dispatchText])],
    [
      "oversized output",
      workerCall(),
      workerOutput([{ ...dispatchText, text: dispatchReply + " ".repeat(16 * 1024) }]),
    ],
    ["the call input by itself", workerCall(), null],
  ])("keeps a plain tool row for %s", (_reason, start, finish) => {
    const page = read(rollout(finish ? [start, finish] : [start]));
    expect(page.events).toHaveLength(1);
    const tool = page.events[0]!;
    expect(tool.kind).toBe("tool-summary");
    expect(tool.tool).toBeUndefined();
    expect(workerDispatchProof({ ...tool })).toBeUndefined();
  });

  it("rejects conflicting results for the same call", () => {
    const page = read(
      rollout([
        workerCall(),
        workerOutput([dispatchText]),
        workerOutput(
          JSON.stringify({ ...dispatchProof, requestId: "c08064e7-66e8-4303-bb7f-4d23910f821e" }),
        ),
      ]),
    );
    expect(page.events).toHaveLength(1);
    expect(page.events[0]?.tool).toBeUndefined();
  });

  it("only projects a dispatch card when Codex output proves the operation recorded in the ledger", () => {
    const refusal = {
      requestId: dispatchRequestId,
      accepted: false,
      status: "waiting-for-owner",
      reason: "codex-waiting-for-owner",
    };
    const file = rollout([
      workerCall(),
      workerOutput([dispatchText]),
      workerCall({ call_id: "refused-call" }, "next"),
      workerOutput(JSON.stringify(refusal), { call_id: "refused-call", ...pass("next") }),
      workerCall({ call_id: "wrong-operation" }, "later"),
      workerOutput(JSON.stringify({ ...refusal, operation: "send" }), {
        call_id: "wrong-operation",
        ...pass("later"),
      }),
    ]);
    const page = read(file);
    expect(page.events.map((event) => [event.turn_id, workerDispatchProof({ ...event })])).toEqual([
      ["dispatch", dispatchProof],
      ["next", undefined],
      ["later", { requestId: dispatchRequestId, operation: "send" }],
    ]);

    const dataDir = path.dirname(file);
    const lane: Lane = {
      id: "lane",
      name: "Worker 1",
      sessionId: "worker",
      workspaceId: "project",
      policyId: null,
      title: null,
      createdAt: at(0),
      reportedTurns: [],
      lastReport: null,
    };
    const registry = new LeadRegistry(dataDir, "fixture-boot");
    registry.registerWorkers(
      "lead",
      () => [lane],
      null,
      () => ({
        sessionId: "lead",
        deviceId: "desktop",
        createdAt: lane.createdAt,
        paused: false,
        reason: null,
        scope: { workspaceIds: [lane.workspaceId], policies: [], maxLanes: 1, maxAutoTurns: 1 },
      }),
    );
    const ledger = new WorkerDispatchLedger(registry);
    const request = { ...dispatchProof, text: "Fix it" };
    try {
      const record = ledger.registerTask(
        registry.get("lead")!,
        lane,
        request,
        "Fix it",
        request.text.length,
        undefined,
      );
      expect(record).toBeTypeOf("function");
      record!();
      ledger.initial(request, { controlOutcome: "accepted" }, "queued");
      const [dispatch, rejected, mismatched] = snapshotHistoryFromPage(page, dataDir, "lead").items;
      expect(dispatch).toMatchObject({
        turn_id: "dispatch",
        worker_dispatch: { dispatchId: dispatchRequestId, status: "queued" },
      });
      expect(rejected).toMatchObject({ turn_id: "next", kind: "tool-summary" });
      expect(rejected).not.toHaveProperty("worker_dispatch");
      expect(mismatched).toMatchObject({ turn_id: "later", kind: "tool-summary" });
      expect(mismatched).not.toHaveProperty("worker_dispatch");
    } finally {
      ledger.close();
    }
  });

  it.each([
    [
      "outputs from two other turns",
      ["turn-b", "turn-c"].map((turn) => workerOutput([dispatchText], pass(turn))),
    ],
    [
      "outputs from its own turn and another turn",
      [workerOutput([dispatchText], pass("other-turn")), workerOutput([dispatchText])],
    ],
    [
      "a matching output followed by an oversized output",
      [workerOutput([dispatchText]), workerOutput(dispatchReply + " ".repeat(16 * 1024))],
    ],
    [
      "an oversized output followed by a matching output",
      [workerOutput(dispatchReply + " ".repeat(16 * 1024)), workerOutput([dispatchText])],
    ],
  ])("keeps a plain tool row when the same call has %s", (_case, outputs) => {
    const page = read(rollout([workerCall(), ...outputs]));
    expect(page.events).toHaveLength(1);
    const tool = page.events[0]!;
    expect(tool.kind).toBe("tool-summary");
    expect(tool.tool).toBeUndefined();
    expect(workerDispatchProof({ ...tool })).toBeUndefined();
  });

  it("preserves a matching structured MCP item when a rollout output is also present", () => {
    const page = read(
      rollout([
        workerCall(),
        item("dispatch", {
          type: "McpToolCall",
          id: "dispatch-call",
          server: "agentkib_workers",
          tool: "worker_send",
          status: "completed",
          result: { content: [{ type: "text", text: "Native receipt detail" }] },
        }),
        workerOutput([dispatchText]),
      ]),
    );
    expect(page.events).toHaveLength(1);
    expect(page.events[0]?.tool?.content).toEqual([
      { type: "text", label: "output", text: "Native receipt detail" },
    ]);
  });

  it("shows code-mode work as items under their wrapper and keeps the turn duration", () => {
    const page = read(rollout(turnRows("t1")));
    expect(page.warnings).toEqual([]);
    expect(
      page.events.map((event) => [event.kind, event.tool_name, event.tool_status, event.content]),
    ).toEqual([
      ["user-message", null, null, "Fix the failing test"],
      ["agent-message", null, null, "Looking at the test."],
      ["tool-summary", "exec", "completed", null],
      ["tool-summary", "shell", "failed", null],
      ["tool-summary", "apply_patch", "completed", null],
      ["tool-summary", "lookup", "completed", null],
      ["agent-message", null, null, "Fixed."],
    ]);
    const [, , wrapper, shell, edit, mcp, final] = page.events;
    expect(wrapper!.tool).toEqual({ kind: "other", children: 2 });
    expect(shell).toMatchObject({ id: "codex-item:cmd-t1", turn_id: "t1", duration_ms: 1000 });
    expect(shell!.tool).toMatchObject({
      kind: "execute",
      title: "pnpm test",
      content: [{ type: "terminal", command: "pnpm test", output: "1 failed\n", exit_code: 1 }],
    });
    expect(edit!.tool).toMatchObject({
      kind: "edit",
      title: "src/app.ts",
      content: [{ type: "diff", path: "src/app.ts", added: 2, removed: 1 }],
    });
    expect(mcp!.tool).toMatchObject({
      title: "docs · lookup",
      mcp: { server: "docs", tool: "lookup" },
    });
    expect(mcp!.duration_ms).toBe(300);
    expect(final!.turn_meta).toEqual({
      outcome: "completed",
      duration_ms: 127_000,
      summary: {
        files: [{ path: "src/app.ts", added: 2, removed: 1 }],
        checks: [{ name: "pnpm test", status: "failed", exit_code: 1 }],
      },
    });
    expect(page.events.filter((event) => event.turn_meta)).toHaveLength(1);
    expect(JSON.stringify(page)).not.toContain("hidden");
  });

  it("does not guess a parent when two calls of the turn are open", () => {
    const turn = "t2";
    const page = read(
      rollout([
        user(turn, "Run both"),
        call(turn, "exec-a", "exec"),
        call(turn, "exec-b", "exec"),
        item(turn, command("cmd-a", "pnpm lint")),
        output(turn, "exec-a"),
        output(turn, "exec-b"),
        agent(turn, "Both done.", "final_answer"),
      ]),
    );
    const wrappers = page.events.filter((event) => event.tool_name === "exec");
    expect(wrappers).toHaveLength(2);
    expect(wrappers.every((event) => event.tool?.children === undefined)).toBe(true);
    expect(page.events.find((event) => event.id === "codex-item:cmd-a")?.tool?.title).toBe(
      "pnpm lint",
    );
  });

  it("keeps nesting and turn data across page boundaries", () => {
    const file = rollout(turnRows("t3", 9_000));
    const paging = new SessionPaging();
    const first = read(file, 2, null, paging);
    expect(first.events.map((event) => [event.kind, event.tool_name])).toEqual([
      ["tool-summary", "lookup"],
      ["agent-message", null],
    ]);
    expect(first.events.at(-1)?.turn_meta).toEqual({ outcome: "completed", duration_ms: 9_000 });
    const events = [...first.events];
    let cursor = first.next_cursor;
    while (cursor) {
      const next = read(file, 2, cursor, paging);
      events.unshift(...next.events);
      cursor = next.next_cursor;
    }
    expect(events.find((event) => event.tool_name === "exec")?.tool).toEqual({
      kind: "other",
      children: 2,
    });
    expect(events.filter((event) => event.kind === "tool-summary")).toHaveLength(4);
  });

  it("marks evidence from a clipped completed turn as partial on a fresh read and on reconnect", () => {
    const file = rollout(turnRows("t3-partial"));
    const first = read(file, 4);
    expect(first.next_cursor).not.toBeNull();
    const summary = first.events.at(-1)?.turn_meta?.summary;
    expect(summary).toEqual({
      files: [{ path: "src/app.ts", added: 2, removed: 1 }],
      checks: [{ name: "pnpm test", status: "failed", exit_code: 1 }],
      partial: true,
    });
    expect(read(file, 4).events.at(-1)?.turn_meta?.summary).toEqual(summary);
  });

  it("ends a failed turn with Codex's own error text, as the live view does", () => {
    const turn = "t-failed";
    const text =
      "unexpected status 401 Unauthorized: invalid key, url: http://127.0.0.1:1/v1/responses";
    const page = read(
      rollout([
        row("turn_context", { turn_id: turn }),
        row("event_msg", { type: "task_started", turn_id: turn }),
        user(turn, "Hello"),
        // The layout CLI 0.163.0 wrote while a local stub answered 401.
        row("event_msg", {
          type: "task_complete",
          turn_id: turn,
          last_agent_message: null,
          error: {
            message: text,
            codex_error_info: { http_connection_failed: { http_status_code: 401 } },
          },
          duration_ms: 783,
        }),
        ...turnRows("t-next", 1_000),
      ]),
    );
    const index = page.events.findIndex((event) => event.id === `codex-turn-error:${turn}`);
    expect(page.events[index]).toMatchObject({
      kind: "agent-message",
      turn_id: turn,
      content: text,
      cli_output: true,
      turn_meta: { outcome: "failed", duration_ms: 783 },
    });
    expect(page.events[index - 1]).toMatchObject({ kind: "user-message", content: "Hello" });
    expect(page.events[index - 1]?.turn_meta).toBeUndefined();
    // A turn that ends normally gets no error row.
    expect(page.events.filter((event) => event.id.startsWith("codex-turn-error:"))).toHaveLength(1);
  });

  it("keeps explicit empty turn outcomes across pages without changing adjacent message identity", () => {
    const file = rollout([
      user("earlier", "Earlier question"),
      agent("earlier", "Earlier answer", "final_answer"),
      ...[
        { turn: "completed", terminal: { type: "task_complete" } },
        { turn: "aborted", terminal: { type: "turn_aborted" } },
        { turn: "failed", terminal: { type: "task_complete", error: {} } },
      ].flatMap(({ turn, terminal }) => [
        row("event_msg", { type: "task_started", turn_id: turn }),
        row("event_msg", { ...terminal, turn_id: turn, duration_ms: 5 }),
      ]),
      row("event_msg", { type: "task_complete", turn_id: "unmatched" }),
    ]);
    const paging = new SessionPaging();
    const first = read(file, 1, null, paging);
    const events = [...first.events];
    let cursor = first.next_cursor;
    while (cursor) {
      const next = read(file, 1, cursor, paging);
      events.unshift(...next.events);
      cursor = next.next_cursor;
    }
    expect(events).toEqual(read(file).events);
    expect(events.slice(0, 2).map((event) => [event.content, event.turn_meta])).toEqual([
      ["Earlier question", undefined],
      ["Earlier answer", undefined],
    ]);
    expect(events.slice(2).map((event) => [event.id, event.content, event.turn_meta])).toEqual(
      ["completed", "aborted", "failed"].map((outcome) => [
        `codex-turn-end:${outcome}`,
        null,
        { outcome, duration_ms: 5 },
      ]),
    );
  });

  it("shows a Plan-mode reply without its plan tags, as the live view does", () => {
    const turn = "t-plan";
    // As CLI 0.163.0 wrote a Plan turn: the plan item, then the reply with the tags.
    const page = read(
      rollout([
        row("turn_context", { turn_id: turn }),
        row("event_msg", { type: "task_started", turn_id: turn }),
        user(turn, "Plan it"),
        item(turn, { type: "Plan", id: `${turn}-plan`, text: "1. Step one\n2. Step two\n" }),
        agent(
          turn,
          "Here is the plan.\n<proposed_plan>\n1. Step one\n2. Step two\n</proposed_plan>",
          "final_answer",
        ),
        row("event_msg", { type: "task_complete", turn_id: turn, duration_ms: 132 }),
      ]),
    );
    expect(page.events.map((event) => [event.kind, event.content])).toEqual([
      ["user-message", "Plan it"],
      ["agent-message", "Here is the plan.\n1. Step one\n2. Step two"],
    ]);
    expect(page.events.at(-1)?.turn_meta).toEqual({ outcome: "completed", duration_ms: 132 });
  });

  it("marks an aborted turn on its last item", () => {
    const turn = "t4";
    const page = read(
      rollout([
        user(turn, "Start"),
        call(turn, "exec-x", "exec"),
        item(turn, command("cmd-x", "sleep 100", 130)),
        row("event_msg", {
          type: "turn_aborted",
          turn_id: turn,
          reason: "interrupted",
          duration_ms: 4_200,
        }),
      ]),
    );
    const last = page.events.at(-1)!;
    expect(last.id).toBe("codex-item:cmd-x");
    expect(last.turn_meta).toEqual({ outcome: "aborted", duration_ms: 4_200 });
    // The wrapper's output was never written: the command stays a plain row.
    expect(page.events.find((event) => event.tool_name === "exec")?.tool).toBeUndefined();
  });

  it("keeps the earlier exec_command_end layout working", () => {
    const turn = "t5";
    const page = read(
      rollout([
        user(turn, "Old layout"),
        call(turn, "old-1", "shell", "function_call"),
        row("event_msg", {
          type: "exec_command_end",
          call_id: "old-1",
          exit_code: 0,
          duration: 0.5,
          success: true,
          ...pass(turn),
        }),
        output(turn, "old-1", "function_call_output"),
      ]),
    );
    const tools = page.events.filter((event) => event.kind === "tool-summary");
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      tool_name: "shell",
      tool_status: "completed",
      duration_ms: 500,
    });
    expect(tools[0]!.tool).toBeUndefined();
  });

  it("counts tool details against the page byte budget", () => {
    const turn = "t6";
    const rows: unknown[] = [user(turn, "Big change")];
    const body = Array.from({ length: 40 }, (_, line) => `+${"z".repeat(180)} ${line}`).join("\n");
    for (let index = 0; index < 120; index++) {
      const changes: Record<string, unknown> = {};
      for (let file = 0; file < 4; file++)
        changes[`${workspace}/src/f-${index}-${file}.ts`] = {
          type: "update",
          unified_diff: `@@ -1 +1,40 @@\n-a\n${body}\n`,
          move_path: null,
        };
      rows.push(
        item(turn, { type: "FileChange", id: `fc-${index}`, changes, status: "completed" }),
      );
    }
    const page = read(rollout(rows), 100);
    const bytes = page.events.reduce(
      (sum, event) => sum + JSON.stringify(event.tool ?? {}).length,
      0,
    );
    expect(page.events.length).toBeLessThan(100);
    expect(page.next_cursor).not.toBeNull();
    expect(bytes).toBeLessThanOrEqual(MAX_PAGE_BYTES);
  });
});

describe("Codex completion across native history replacement", () => {
  it.each([
    { mode: "codex-managed", body: "empty", proof: "stable scope" },
    { mode: "codex-managed", body: "reply", proof: "stable scope" },
    { mode: "codex-follower", body: "empty", proof: "matching native row" },
    { mode: "codex-follower", body: "reply", proof: "matching native row" },
  ])(
    "retains the $body turn in $mode with $proof until the rollout confirms it",
    async ({ mode, body }) => {
      vi.useFakeTimers();
      const sessionId = "session";
      const turnId = "completed-turn";
      const live = { sessionId, executionMode: mode, status: "idle", revision: 1 };
      const scope = mode === "codex-managed" ? "a".repeat(22) : undefined;
      const file = rollout([
        row("event_msg", { type: "task_started", turn_id: turnId }),
        user(turnId, "Run the task"),
        ...(body === "reply" ? [agent(turnId, "Working on it", "commentary")] : []),
      ]);
      const append = (record: unknown) => appendFileSync(file, `${JSON.stringify(record)}\n`);
      const client = createConversationStore(sessionId);
      const snapshots: SessionStreamEvent[] = [];
      const hub = new SessionStreamHub(
        "boot",
        async () => ({
          live: { ...live },
          ...snapshotHistoryFromNativePage({ ...read(file) }),
          blockSourceScope: scope,
        }),
        (event) => {
          client.dispatch(event as SessionStreamEvent);
          if (event.type === "snapshot") snapshots.push(event as SessionStreamEvent);
        },
      );
      const outcome = () => {
        const snapshot = snapshots.at(-1);
        const items = mergeNativeCoverage(read(file).events, {
          items: client.getSnapshot().items,
          authoritativeTurnIds: snapshot?.payload.authoritativeTurnIds ?? [],
          removedTurnIds: snapshot?.payload.removedTurnIds ?? [],
          removedItemIds: snapshot?.payload.removedItemIds ?? [],
        });
        return groupConversationEvents(items).filter((group) => group.turnId === turnId);
      };
      try {
        const { events } = await hub.subscribe(sessionId);
        for (const event of events) client.dispatch(event as SessionStreamEvent);
        const meta = { outcome: "completed", duration_ms: 312 } as const;
        const reply = read(file).events.find((event) => event.kind === "agent-message");
        const marker = codexTurnEndEvent(turnId, meta, at(clock));
        hub.publish(
          sessionId,
          "item-upsert",
          {
            ...(reply ? { ...reply, turn_meta: meta } : marker),
            ...(mode === "codex-follower" && { ephemeral: true }),
          },
          { ...live },
        );
        const completed = [
          {
            outcome: "completed",
            durationMs: 312,
            segments: expect.arrayContaining([
              expect.objectContaining({ kind: "process", outcome: "completed" }),
            ]),
          },
        ];
        expect(outcome()).toMatchObject(completed);

        // Prove the poll delivered a changed native snapshot before the final record was on disk.
        live.revision += 1;
        expect(read(file).events.every((event) => event.turn_meta === undefined)).toBe(true);
        await vi.advanceTimersByTimeAsync(250);
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0]?.payload.items).toEqual(
          expect.arrayContaining([expect.objectContaining({ id: marker.id, turn_meta: meta })]),
        );
        expect(outcome()).toMatchObject(completed);
        expect(snapshots[0]?.payload.removedItemIds).not.toContain(marker.id);

        append(row("event_msg", { type: "task_complete", turn_id: turnId, duration_ms: 312 }));
        const native = read(file);
        expect(
          native.events.filter((event) => event.turn_meta?.outcome === "completed"),
        ).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(250);
        expect(snapshots).toHaveLength(2);
        expect(outcome()).toMatchObject(completed);
        expect(
          client.getSnapshot().items.filter((item) => item.turn_meta?.outcome === "completed"),
        ).toHaveLength(1);
      } finally {
        hub.close();
        vi.useRealTimers();
      }
    },
  );
  it.each([
    { gap: "context_compacted", padding: 0, end: "task_complete" },
    { gap: "ContextCompaction", padding: 0, end: "task_complete" },
    { gap: "after reply", padding: 0, end: "task_complete" },
    { gap: "another turn", padding: 0, end: "task_complete" },
    { gap: "same ID carrier", padding: 102, end: "task_complete" },
    { gap: "none", padding: 97, end: "turn_aborted" },
    { gap: "none", padding: 98, end: "turn_aborted" },
    { gap: "none", padding: 102, end: "task_complete" },
  ] as const)(
    "reconciles $gap with $padding older rows and a later $end on the same open page",
    async ({ gap, padding, end }) => {
      vi.useFakeTimers();
      const sessionId = "session";
      const turnId = "terminal-turn";
      const live = { sessionId, executionMode: "codex-managed", status: "idle", revision: 1 };
      const meta = { outcome: "completed", duration_ms: 2312 } as const;
      const marker = codexTurnEndEvent(turnId, meta, null);
      const compaction = row("event_msg", { type: "context_compacted" });
      const standalone = gap === "same ID carrier";
      const scope = "a".repeat(22);
      const file = rollout([
        ...Array.from({ length: padding }, (_, i) => user(`old-${i}`, `Earlier prompt ${i}`)),
        row("event_msg", { type: "task_started", turn_id: turnId }),
        row("event_msg", { type: "user_message", turn_id: turnId, message: "Run the task" }),
        ...(gap === "context_compacted" ? [compaction] : []),
        ...(gap === "ContextCompaction"
          ? [item(turnId, { type: "ContextCompaction", id: "compact" })]
          : []),
        ...(gap === "another turn"
          ? [
              row("event_msg", {
                type: "user_message",
                turn_id: "another-turn",
                message: "Independent turn",
              }),
            ]
          : []),
        ...(!standalone
          ? [row("event_msg", { type: "agent_message", turn_id: turnId, message: "Progress" })]
          : []),
        ...(gap === "after reply" ? [compaction] : []),
      ]);
      const client = createConversationStore(sessionId);
      let standaloneEnd: ReturnType<typeof codexTurnEndEvent> | undefined;
      const nativePage = () => {
        const page = read(file);
        const events = page.events.map((event) =>
          gap === "none" && event.turn_id === turnId && event.kind === "agent-message"
            ? {
                ...event,
                id: "native-reply",
                block_identity: { scope, message: "b".repeat(22), index: 0, kind: "text" as const },
              }
            : event,
        );
        return { ...page, events: standaloneEnd ? [...events, standaloneEnd] : events };
      };
      let visible = nativePage().events;
      let snapshot: Extract<SessionStreamEvent, { type: "snapshot" }>["payload"] | undefined;
      const displayed = () => {
        visible = mergeNativeCoverage(visible, {
          items: client.getSnapshot().items,
          authoritativeTurnIds: snapshot?.authoritativeTurnIds ?? [],
          removedTurnIds: snapshot?.removedTurnIds ?? [],
          removedItemIds: snapshot?.removedItemIds ?? [],
          preserveItemsOutsideCoverage: snapshot?.preserveItemsOutsideCoverage,
          snapshotBlockSourceScope: scope,
        });
        return groupConversationEvents(visible).flatMap((group) =>
          group.turnId === turnId && group.outcome ? [[group.outcome, group.durationMs]] : [],
        );
      };
      const hub = new SessionStreamHub(
        "boot",
        async () => ({
          live: { ...live },
          ...snapshotHistoryFromNativePage({ ...nativePage() }),
          blockSourceScope: scope,
        }),
        (value) => {
          const event = value as SessionStreamEvent;
          client.dispatch(event);
          if (event.type === "snapshot") snapshot = event.payload;
        },
      );
      try {
        const { events } = await hub.subscribe(sessionId);
        for (const event of events) client.dispatch(event as SessionStreamEvent);
        const liveReply = visible.find(
          (event) => event.turn_id === turnId && event.kind === "agent-message",
        );
        const liveEnd = standalone
          ? marker
          : gap === "none" && liveReply
            ? { ...liveReply, turn_meta: meta }
            : {
                id: "live-reply-not-the-rollout-offset",
                kind: "agent-message",
                turn_id: turnId,
                content: "Progress",
                turn_meta: meta,
              };
        hub.publish(sessionId, "item-upsert", liveEnd, { ...live });
        expect(displayed()).toEqual([["completed", 2312]]);

        live.revision++;
        await vi.advanceTimersByTimeAsync(250);
        if (gap === "another turn") {
          expect(snapshot?.items?.map((entry) => entry.turn_id)).toEqual([
            turnId,
            "another-turn",
            turnId,
          ]);
          expect(snapshot?.items?.some((entry) => entry.id === marker.id)).toBe(false);
          return;
        }
        expect(snapshot?.preserveItemsOutsideCoverage).toBe(padding >= 98);
        expect(displayed()).toEqual([["completed", 2312]]);

        if (standalone) {
          standaloneEnd = codexTurnEndEvent(
            turnId,
            { outcome: "completed", duration_ms: 9531 },
            null,
          );
        } else {
          const terminal = row("event_msg", { type: end, turn_id: turnId, duration_ms: 9531 });
          appendFileSync(
            file,
            `${JSON.stringify(terminal)}
`,
          );
        }
        live.revision++;
        await vi.advanceTimersByTimeAsync(250);
        if (standalone) expect(snapshot?.removedItemIds).not.toContain(marker.id);
        else expect(snapshot?.removedItemIds).toContain(marker.id);
        expect(displayed()).toEqual([[end === "turn_aborted" ? "aborted" : "completed", 9531]]);
      } finally {
        hub.close();
        vi.useRealTimers();
      }
    },
  );
});

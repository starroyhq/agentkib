import { describe, expect, it } from "vitest";
import { parseAntigravityReplay } from "../../../packages/backend/src/agents/antigravity/antigravity-replay";
import { acpToolCall, codexItemTool } from "../../../packages/backend/src/conversation-tools";
import { workerDispatchRequestId } from "../../../packages/backend/src/orchestration/worker-dispatch-proof";

const requestId = "b03ed6f8-9328-464e-98d6-dd39a32b77ba";
const otherRequestId = "c08064e7-66e8-4303-bb7f-4d23910f821e";
const output = JSON.stringify({
  accepted: false,
  requestId,
  controlOutcome: "not-dispatched",
  operation: "queue-add",
});
const terminal = { kind: "tool-summary", tool_status: "failed" };
const outputBlock = { type: "text", label: "output", text: output };
const inputBlock = { type: "text", label: "input", text: output };

function detail(server: string, tool = "worker_send") {
  return { mcp: { server, tool }, content: [inputBlock, outputBlock] };
}

const codex = {
  ...terminal,
  id: "codex-tool",
  tool_name: "worker_send",
  tool: detail("agentkib_workers"),
};
const dsh = { ...terminal, id: "dsh-tool:example", tool_name: "worker_send", content: output };
const agy = {
  ...terminal,
  id: "antigravity-update-6-result",
  tool_name: "Run mcp_agentkib_workers_worker_send",
  content: output,
};

describe("workerDispatchRequestId", () => {
  it.each([
    ["Codex app-server", codex],
    [
      "managed Claude",
      {
        ...terminal,
        id: "claude-tool-use",
        tool_name: "mcp__agentkib_workers__worker_send",
        tool: detail("agentkib_workers"),
      },
    ],
    [
      "terminal Claude",
      {
        ...terminal,
        id: "claude-terminal-tool-use",
        tool_name: "mcp__agentkib-bridge__worker_send",
        tool: detail("agentkib-bridge"),
      },
    ],
    [
      "Devin ACP",
      {
        ...terminal,
        id: "devin-tool-example",
        tool_name: "mcp__agentkib_workers__worker_send",
        tool: detail("agentkib_workers"),
      },
    ],
    ["DSH", dsh],
    ["Antigravity ACP", agy],
    [
      "Antigravity ACP with two representations of its result",
      {
        ...agy,
        content: JSON.stringify({ rawOutput: JSON.parse(output), contentText: output }),
      },
    ],
    [
      "an accepted result",
      {
        ...dsh,
        tool_status: "completed",
        content: JSON.stringify({ accepted: true, requestId, operation: "queue-add" }),
      },
    ],
  ])("reads a terminal AgentKib result from %s", (_provider, event) => {
    expect(workerDispatchRequestId(event)).toBe(requestId);
  });

  it("reads the normalized Codex app-server and Devin ACP results", () => {
    const codexTool = codexItemTool({
      type: "mcpToolCall",
      server: "agentkib_workers",
      tool: "worker_send",
      status: "completed",
      result: { content: [{ type: "text", text: output }], isError: true },
    });
    const devinTool = acpToolCall(
      { kind: "other", rawInput: { requestId: otherRequestId } },
      {
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: output } }],
      },
      "mcp__agentkib_workers__worker_send",
    );
    for (const [id, tool] of [
      ["codex-tool", codexTool],
      ["devin-tool-example", devinTool],
    ] as const) {
      expect(
        workerDispatchRequestId({
          ...terminal,
          id,
          tool_name: tool?.name,
          tool_status: tool?.status,
          tool: tool?.detail,
        }),
      ).toBe(requestId);
    }
  });

  it("distinguishes an Antigravity replay result from a completed input row", () => {
    const { events } = parseAntigravityReplay([
      {
        sessionUpdate: "tool_call",
        toolCallId: "synthetic-call",
        title: agy.tool_name,
        status: "completed",
        rawInput: { requestId: otherRequestId },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "synthetic-call",
        status: "completed",
        rawOutput: { nativeWrapper: true },
        content: [{ type: "content", content: { type: "text", text: output } }],
      },
    ]);
    expect(events.map((event) => workerDispatchRequestId({ ...event }))).toEqual([
      undefined,
      requestId,
    ]);
  });

  it.each([
    ["an ordinary message", { ...dsh, kind: "message" }],
    ["a live preview", { ...dsh, ephemeral: true }],
    ["a running tool", { ...dsh, tool_status: "running" }],
    ["a pending tool", { ...dsh, tool_status: "pending" }],
    ["a review", { ...dsh, tool_name: "worker_review" }],
    ["an unrelated bare tool", { ...dsh, id: "local-tool-example" }],
    ["an unrelated Devin tool", { ...codex, id: "devin-tool-example", tool: detail("other") }],
    [
      "a Devin tool without an AgentKib MCP identity",
      { ...codex, id: "devin-tool-example", tool: { content: [outputBlock] } },
    ],
    ["an unrelated MCP server", { ...codex, tool: detail("other") }],
    ["an unrelated MCP tool", { ...codex, tool: detail("agentkib_workers", "worker_read") }],
    [
      "a matching name substring",
      { ...agy, tool_name: "Run mcp_other_agentkib_workers_worker_send" },
    ],
    ["an Antigravity tool input marked completed", { ...agy, id: "antigravity-update-6" }],
    [
      "a claimed result in a tool input",
      { ...codex, tool: { ...codex.tool, content: [inputBlock] } },
    ],
    [
      "a conflicting detail output",
      { ...codex, tool: { ...codex.tool, content: [outputBlock, outputBlock] } },
    ],
    [
      "a truncated detail output",
      { ...codex, tool: { ...codex.tool, content: [{ ...outputBlock, truncated: true }] } },
    ],
    ["a truncated result", { ...dsh, truncated: true }],
    ["an invalid UUID", { ...dsh, content: JSON.stringify({ requestId: "not-a-uuid" }) }],
    ["a nested acknowledgement", { ...dsh, content: JSON.stringify({ ack: { requestId } }) }],
    ["an arbitrary ACP wrapper", { ...agy, content: JSON.stringify({ content: { requestId } }) }],
    [
      "conflicting ACP representations",
      {
        ...agy,
        content: JSON.stringify({ rawOutput: { requestId: otherRequestId }, contentText: output }),
      },
    ],
  ])("rejects %s", (_reason, event) => {
    expect(workerDispatchRequestId(event)).toBeUndefined();
  });
});

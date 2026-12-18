import { describe, expect, it } from "vitest";
import { parseAntigravityReplay } from "../../../packages/backend/src/agents/antigravity/antigravity-replay";
import { dshConversationEvents } from "../../../packages/backend/src/agents/dsh/dsh-bridge";
import {
  acpToolCall,
  claudeToolDetail,
  claudeToolResult,
  codexItemTool,
} from "../../../packages/backend/src/conversation-tools";
import { workerDispatchProof } from "../../../packages/backend/src/orchestration/worker-dispatch-proof";
import { readDispatchProof as adapter } from "../../../packages/backend/src/sessions/providers";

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
const proof = { requestId, operation: "queue-add" };

function detail(server: string, tool = "worker_send") {
  return { mcp: { server, tool }, content: [inputBlock, outputBlock] };
}

const codex = {
  ...terminal,
  id: "codex-tool",
  tool_name: "worker_send",
  tool: detail("agentkib_workers"),
};
const agyTool = "Run mcp_agentkib_workers_worker_send";

function dshResult(preview: string, isError = true) {
  return dshConversationEvents([
    { seq: 1, time: null, kind: "tool-call", turn: 1, callId: "a", name: "worker_send" },
    {
      seq: 2,
      time: null,
      kind: "tool-result",
      turn: 1,
      callId: "a",
      preview,
      isError,
      truncated: false,
    },
  ])[0]!;
}

function agyReplay(rawOutput: unknown, contentText?: string) {
  return parseAntigravityReplay([
    {
      sessionUpdate: "tool_call",
      toolCallId: "synthetic-call",
      title: agyTool,
      status: "completed",
      rawInput: { requestId: otherRequestId },
    },
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "synthetic-call",
      status: "completed",
      rawOutput,
      ...(contentText && {
        content: [{ type: "content", content: { type: "text", text: contentText } }],
      }),
    },
  ]).events;
}

const dsh = dshResult(output);
const [agyInput, agy] = agyReplay(JSON.parse(output));

describe("workerDispatchProof", () => {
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
    ["Antigravity ACP", agy!],
    [
      "Antigravity ACP with two representations of its result",
      agyReplay(JSON.parse(output), output)[1]!,
    ],
    [
      "an accepted result",
      dshResult(JSON.stringify({ accepted: true, requestId, operation: "queue-add" }), false),
    ],
  ])("reads a terminal AgentKib result from %s", (_provider, event) => {
    expect(workerDispatchProof({ ...event }, adapter)).toEqual(proof);
  });

  it("requires the injected provider adapters for native tool rows", () => {
    expect(workerDispatchProof({ ...dsh })).toBeUndefined();
    expect(workerDispatchProof({ ...agy })).toBeUndefined();
  });

  it("keeps proof from normalized Codex, Devin and Claude results out of public tool details", () => {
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
    const claude = claudeToolDetail(
      "mcp__agentkib_workers__worker_send",
      {},
      claudeToolResult(undefined, [{ type: "text", text: output }]),
    );
    for (const [id, name, status, detail] of [
      ["codex-tool", codexTool?.name, codexTool?.status, codexTool?.detail],
      ["devin-tool-example", devinTool.name, devinTool.status, devinTool.detail],
      ["claude-tool-example", "mcp__agentkib_workers__worker_send", "failed", claude],
    ] as const) {
      const event = { ...terminal, id, tool_name: name, tool_status: status, tool: detail };
      expect(workerDispatchProof(event)).toEqual(proof);
      const publicEvent = JSON.stringify(event);
      expect(publicEvent).toContain("Not sent");
      expect(publicEvent).not.toContain(requestId);
      expect(workerDispatchProof(JSON.parse(publicEvent))).toBeUndefined();
      expect(workerDispatchProof({ ...event, ephemeral: true })).toBeUndefined();
    }
  });

  it("distinguishes an Antigravity replay result from a completed input row", () => {
    const events = agyReplay({ nativeWrapper: true }, output);
    expect(events.map((event) => workerDispatchProof({ ...event }, adapter))).toEqual([
      undefined,
      proof,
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
    ["an Antigravity tool input marked completed", agyInput],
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
    ["an invalid UUID", dshResult(JSON.stringify({ ...proof, requestId: "not-a-uuid" }))],
    ["a nested acknowledgement", dshResult(JSON.stringify({ ack: proof }))],
    ["an arbitrary ACP wrapper", agyReplay({ content: proof })[1]],
    ["conflicting ACP representations", agyReplay({ requestId: otherRequestId }, output)[1]],
    ["conflicting ACP operations", agyReplay({ ...proof, operation: "steer" }, output)[1]],
  ])("rejects %s", (_reason, event) => {
    expect(workerDispatchProof({ ...event }, adapter)).toBeUndefined();
  });
});
